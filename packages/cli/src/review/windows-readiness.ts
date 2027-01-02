// Session-native Windows readiness for Codex's MXC sandbox.
//
// Codex's MXC sandbox cannot start commands inside a Windows OpenSSH session (exit 66), even though it works in the
// host's interactive desktop/worker session where dispatched tasks actually run. An interactive Windows session
// publishes a local readiness record under the user's private state directory (`$XDG_STATE_HOME/quest/readiness`),
// bound to the host, Windows username, OS/arch, review directory, and the exact Codex binary path, target, version,
// mtime, and size. An OpenSSH `quest admit --probe` consumes that record ONLY to satisfy the MXC sandbox check while
// still verifying live binary presence, fingerprint match, route/gateway rules, and `codex login status`. Actual
// `quest review` runs and local `quest next` probes always execute `codexSandbox` live and never consume this record.

import { dlopen, ptr } from "bun:ffi";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, rmSync, type Stats, statSync, writeFileSync } from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { join, win32 } from "node:path";

import { type Infer, parse, s } from "@kixel-ai/quest-protocol/schema";
import { logDirectory } from "../pr/waits";
import { directProgram, programEnvironment, questExecutable, which } from "../sys/program";
import { privateDirectory, save } from "../sys/state-io";
import { codexEnvironment } from "./harness";
import { run, type Transport } from "./process";

/**
 * How long a published interactive Windows session readiness record stays valid: 6 hours, comfortably longer than
 * the recommended hourly logon/periodic refresh so idle Windows hosts are not falsely excluded after 5 minutes, while
 * bounding staleness if the desktop session stops refreshing.
 */
export const WINDOWS_SESSION_READINESS_TTL_MS = 6 * 60 * 60_000;

/**
 * How often interactive Windows `quest` runs re-publish an unchanged Codex installation in the background (5 minutes,
 * matching `READINESS_TTL_MS`). Binary installation, upgrade, or metadata changes bypass this interval immediately.
 */
export const WINDOWS_SESSION_REFRESH_INTERVAL_MS = 5 * 60_000;

/** Minimum gap between failed background refresh attempts for the same unchanged binary signature. */
export const WINDOWS_SESSION_REFRESH_COOLDOWN_MS = 5 * 60_000;

/** Upper bound on a readiness file before reading, preventing oversized/corrupt files from stalling probes. */
const MAX_RECORD_BYTES = 64 * 1024;

/** Maximum accepted length for a `codex --version` output line. */
const MAX_VERSION_LENGTH = 200;

/** Guard environment variable so background `--publish` never spawns itself recursively. */
const PUBLISHING_ENV = "QUEST_READINESS_PUBLISHING";

const codexReadinessRecord = s.object({
	state: s.literal("ready"),
	sandbox: s.literal("mxc"),
	executable: s.string(),
	target: s.string(),
	version: s.string(),
	mtimeMs: s.number(),
	size: s.whole,
	executableMtimeMs: s.optional(s.number()),
});

/** On-disk schema for a published interactive Windows session readiness record (`windows-session-v1-*.json`). */
export const windowsSessionReadinessSchema = s.object({
	version: s.literal(1),
	os: s.literal("windows"),
	arch: s.string(),
	host: s.string(),
	user: s.string(),
	session: s.object({
		kind: s.literal("interactive"),
		name: s.nullable(s.string()),
	}),
	reviewDir: s.nullable(s.string()),
	publishedAt: s.number(),
	expiresAt: s.number(),
	harnesses: s.object({
		codex: codexReadinessRecord,
	}),
});

export type WindowsSessionReadiness = Infer<typeof windowsSessionReadinessSchema>;

/** Live identity of the installed `codex` binary (and its resolved shim target, if any). */
export interface CodexFingerprint {
	executable: string;
	target: string;
	version: string;
	mtimeMs: number;
	size: number;
	executableMtimeMs?: number;
}

/** Injectable host/environment facts for deterministic cross-platform unit tests. */
export interface WindowsSessionContext {
	platform?: NodeJS.Platform;
	host?: string;
	user?: string;
	arch?: string;
	now?: number;
	ttlMs?: number;
	/** Native Windows Terminal Services session ID (`0` = Session 0 service/task, `>= 1` = interactive logon, `null` = unavailable). */
	sessionId?: number | null;
}

/** Read an environment variable, case-insensitively on Windows. */
function envValue(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
	if (platform !== "win32") return env[name];
	const upper = name.toUpperCase();
	return Object.entries(env).find(([key]) => key.toUpperCase() === upper)?.[1];
}

/** Query the current Windows process's Terminal Services session ID (`0` for Session 0, `>= 1` for interactive logons). */
function nativeWindowsSessionId(): number | null {
	if (process.platform !== "win32") return null;
	try {
		const kernel = dlopen("kernel32.dll", {
			ProcessIdToSessionId: { args: ["u32", "ptr"], returns: "i32" },
		});
		try {
			const session = new Uint32Array(1);
			return kernel.symbols.ProcessIdToSessionId(process.pid, ptr(session)) ? (session[0] ?? null) : null;
		} finally {
			kernel.close();
		}
	} catch {
		return null;
	}
}

/** Resolve the Windows session ID: injected value, else native kernel32 query on Windows, else null. */
function resolveSessionId(platform: NodeJS.Platform, sessionId?: number | null): number | null {
	if (sessionId !== undefined) return sessionId;
	return platform === "win32" && process.platform === "win32" ? nativeWindowsSessionId() : null;
}

/** Whether `env` represents an SSH session (OpenSSH sets SSH_CONNECTION, SSH_CLIENT, or SSH_TTY). */
export function isSshSession(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): boolean {
	return ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"].some((name) => {
		const value = envValue(env, name, platform);
		return value !== undefined && value.trim() !== "";
	});
}

/** Whether the current Windows process is in Session 0 (service / non-interactive scheduled task). */
export function isServiceSession(
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform = process.platform,
	sessionId?: number | null,
): boolean {
	if (platform !== "win32") return false;
	if (resolveSessionId(platform, sessionId) === 0) return true;
	return envValue(env, "SESSIONNAME", platform)?.trim().toLowerCase() === "services";
}

/**
 * Whether `env` is a verified interactive (non-SSH, non-Session-0) Windows desktop/worker session.
 * When the OS session ID is available, requires `sessionId > 0` (rejecting Session 0 even if `SESSIONNAME` is forged,
 * while accepting logon-started desktop daemons whose `SESSIONNAME` was cleared). When unavailable, fails closed unless
 * `SESSIONNAME` explicitly names a non-`Services` desktop session (e.g. `Console` or `RDP-Tcp#0`).
 */
export function isInteractiveWindowsSession(
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform = process.platform,
	sessionId?: number | null,
): boolean {
	if (platform !== "win32" || isSshSession(env, platform)) return false;
	if (envValue(env, "SESSIONNAME", platform)?.trim().toLowerCase() === "services") return false;
	const id = resolveSessionId(platform, sessionId);
	if (id !== null) return id > 0;
	const name = envValue(env, "SESSIONNAME", platform)?.trim();
	return name !== undefined && name !== "";
}

/** Canonical host architecture matching `localHost().arch`. */
export function normalizedArch(arch: string = process.arch): string {
	return arch === "x64" ? "x86_64" : arch === "arm64" ? "aarch64" : arch;
}

/** Normalize a Windows path for case-insensitive comparison. */
function normalizeWindowsPath(path: string): string {
	const normalized = win32.normalize(path).replace(/\\+$/, "");
	return (normalized === "" ? path : normalized).toLowerCase();
}

/** Normalized `QUEST_REVIEW_DIR` for comparison, or null when unset. */
function normalizeReviewDir(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | null {
	const dir = envValue(env, "QUEST_REVIEW_DIR", platform)?.trim();
	return dir ? normalizeWindowsPath(dir) : null;
}

/** Strip any leading `DOMAIN\` prefix and normalize a Windows account name to lowercase. */
function canonicalUsername(raw: string | null | undefined): string | null {
	if (raw === undefined || raw === null) return null;
	const trimmed = raw.trim();
	if (trimmed === "") return null;
	const slash = trimmed.lastIndexOf("\\");
	const account = (slash >= 0 ? trimmed.slice(slash + 1) : trimmed).trim();
	return account === "" ? null : account.toLowerCase();
}

/**
 * Current OS account name for binding readiness records, independent of `USERDOMAIN` (Win32-OpenSSH often reports
 * `USERDOMAIN=WORKGROUP` while the desktop session reports the machine name; host is bound separately and `%USERPROFILE%`
 * already isolates user state directories). On native Windows, prefers the OS token's `userInfo().username`.
 */
export function windowsSessionUser(
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform = process.platform,
	override?: string,
): string | null {
	if (override !== undefined) return canonicalUsername(override);
	if (platform === "win32" && process.platform === "win32") {
		return canonicalUsername(safeUsername()) ?? canonicalUsername(envValue(env, "USERNAME", platform));
	}
	return canonicalUsername(envValue(env, "USERNAME", platform)) ?? canonicalUsername(safeUsername());
}

function safeUsername(): string | null {
	try {
		const name = userInfo().username.trim();
		return name === "" ? null : name;
	} catch {
		return null;
	}
}

/** Short key scoping the filename to `(host, user)` so shared state directories never collide. */
function identityKey(host: string, user: string): string {
	return createHash("sha256")
		.update(JSON.stringify([host.toLowerCase(), user.toLowerCase()]))
		.digest("hex")
		.slice(0, 16);
}

/** Path of the published Windows session readiness record for `(host, user)`, or null if identity is incomplete. */
export function windowsReadinessPath(
	env: NodeJS.ProcessEnv,
	{ platform = process.platform, host = hostname(), user }: WindowsSessionContext = {},
): string | null {
	const trimmedHost = host.trim();
	const resolvedUser = windowsSessionUser(env, platform, user);
	if (trimmedHost === "" || resolvedUser === null) return null;
	return join(logDirectory("readiness", env), `windows-session-v1-${identityKey(trimmedHost, resolvedUser)}.json`);
}

function refreshStampPath(
	env: NodeJS.ProcessEnv,
	{ platform = process.platform, host = hostname(), user }: WindowsSessionContext = {},
): string | null {
	const trimmedHost = host.trim();
	const resolvedUser = windowsSessionUser(env, platform, user);
	if (trimmedHost === "" || resolvedUser === null) return null;
	return join(
		logDirectory("readiness", env),
		`windows-session-refresh-${identityKey(trimmedHost, resolvedUser)}.stamp`,
	);
}

/** Read `codex --version` through `transport`; returns null if Codex fails or prints nothing usable. */
async function codexVersion(
	transport: Transport,
	cwd: string,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
	signal?: AbortSignal,
): Promise<string | null> {
	const lines: string[] = [];
	try {
		const ran = await transport(["codex", "--version"], cwd, codexEnvironment(env, [], platform), "", {
			reader: {
				line(line) {
					const trimmed = line.trim();
					if (trimmed !== "" && lines.length < 4) lines.push(trimmed);
				},
				reply: () => ({}),
			},
			signal,
		});
		if (ran.code !== 0) return null;
	} catch (error) {
		if (signal?.aborted) throw error;
		return null;
	}
	const version = lines[0]?.trim() ?? "";
	return version !== "" && version.length <= MAX_VERSION_LENGTH ? version : null;
}

/** Resolve the executable and underlying target (for npm/pnpm `.cmd` shims) plus mtime/size without running Codex. */
export function statCodexBinary(
	env: NodeJS.ProcessEnv,
	{
		platform = process.platform,
		resolveExecutable = (e: NodeJS.ProcessEnv) => which("codex", e),
		resolveTarget,
		stat = statSync,
	}: {
		platform?: NodeJS.Platform;
		resolveExecutable?: (env: NodeJS.ProcessEnv) => string | undefined;
		resolveTarget?: (executable: string, env: NodeJS.ProcessEnv) => string | null;
		stat?: typeof statSync;
	} = {},
): Omit<CodexFingerprint, "version"> | null {
	let executable: string | undefined;
	try {
		executable = resolveExecutable(env);
	} catch {
		return null;
	}
	if (executable === undefined || executable.trim() === "") return null;
	let target: string | null = executable;
	if (resolveTarget !== undefined) {
		target = resolveTarget(executable, env);
	} else if (platform === "win32" && /\.(bat|cmd)$/i.test(executable)) {
		try {
			const resolved = directProgram(executable, [], programEnvironment(env, platform));
			target = resolved.args.length > 0 ? (resolved.args.at(-1) ?? null) : resolved.file;
		} catch {
			return null;
		}
	}
	if (target === null || target.trim() === "") return null;
	try {
		const targetStat = stat(target);
		if (!targetStat.isFile()) return null;
		const mtimeMs = Math.trunc(targetStat.mtimeMs);
		const size = targetStat.size;
		if (!Number.isFinite(mtimeMs) || !Number.isSafeInteger(size) || size < 0) return null;
		if (normalizeWindowsPath(target) !== normalizeWindowsPath(executable)) {
			const execStat = stat(executable);
			if (!execStat.isFile()) return null;
			const executableMtimeMs = Math.trunc(execStat.mtimeMs);
			if (!Number.isFinite(executableMtimeMs)) return null;
			return { executable, target, mtimeMs, size, executableMtimeMs };
		}
		return { executable, target, mtimeMs, size };
	} catch {
		return null;
	}
}

/** Collect the live Codex binary fingerprint (`executable`, `target`, `mtimeMs`, `size`, and `codex --version`). */
export async function probeCodexFingerprint(
	env: NodeJS.ProcessEnv,
	cwd: string,
	{
		transport = run,
		signal,
		platform = process.platform,
		resolveExecutable,
		resolveTarget,
		stat,
	}: {
		transport?: Transport;
		signal?: AbortSignal;
		platform?: NodeJS.Platform;
		resolveExecutable?: (env: NodeJS.ProcessEnv) => string | undefined;
		resolveTarget?: (executable: string, env: NodeJS.ProcessEnv) => string | null;
		stat?: typeof statSync;
	} = {},
): Promise<CodexFingerprint | null> {
	const binary = statCodexBinary(env, { platform, resolveExecutable, resolveTarget, stat });
	if (binary === null) return null;
	const version = await codexVersion(transport, cwd, env, platform, signal);
	if (version === null) return null;
	return { ...binary, version };
}

/** Stable signature for comparing live `statCodexBinary` metadata against a published record or cooldown stamp. */
function binarySignature(binary: Omit<CodexFingerprint, "version">): string {
	return JSON.stringify([
		normalizeWindowsPath(binary.executable),
		normalizeWindowsPath(binary.target),
		binary.mtimeMs,
		binary.size,
		binary.executableMtimeMs ?? null,
	]);
}

/** Whether a published record's binary metadata still matches the live installed Codex binary. */
function matchesBinaryStat(
	codex: WindowsSessionReadiness["harnesses"]["codex"],
	binary: Omit<CodexFingerprint, "version">,
): boolean {
	if (normalizeWindowsPath(codex.executable) !== normalizeWindowsPath(binary.executable)) return false;
	if (normalizeWindowsPath(codex.target) !== normalizeWindowsPath(binary.target)) return false;
	if (!Number.isFinite(codex.mtimeMs) || codex.mtimeMs !== binary.mtimeMs) return false;
	if (codex.size !== binary.size) return false;
	const shim = normalizeWindowsPath(binary.executable) !== normalizeWindowsPath(binary.target);
	if (shim) return codex.executableMtimeMs !== undefined && codex.executableMtimeMs === binary.executableMtimeMs;
	return codex.executableMtimeMs === undefined;
}

/** Verify a local state directory or file is not a symlink and, on POSIX, is owned by this user and not group/world-writable. */
function safeLocalStat(path: string, expected: "dir" | "file"): Stats | null {
	let st: Stats;
	try {
		st = lstatSync(path);
	} catch {
		return null;
	}
	if (st.isSymbolicLink()) return null;
	if (expected === "dir" ? !st.isDirectory() : !st.isFile()) return null;
	const uid = process.getuid?.();
	if (uid !== undefined) {
		if (st.uid !== uid) return null;
		if ((st.mode & 0o022) !== 0) return null;
	}
	return st;
}

/** Read and strictly parse the session-native readiness file if safe and structurally valid; null on any fault. */
function loadVerifiedRecord(
	env: NodeJS.ProcessEnv,
	context: WindowsSessionContext,
): { path: string; record: WindowsSessionReadiness } | null {
	const dir = logDirectory("readiness", env);
	if (safeLocalStat(dir, "dir") === null) return null;
	const path = windowsReadinessPath(env, context);
	if (path === null) return null;
	const st = safeLocalStat(path, "file");
	if (st === null || st.size <= 0 || st.size > MAX_RECORD_BYTES) return null;
	try {
		const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
		const record = parse(windowsSessionReadinessSchema, raw, "windows session readiness", { strict: true });
		return { path, record };
	} catch {
		return null;
	}
}

/** Validate host/user/OS/arch/session/reviewDir and strict freshness bounds (no future dates or forged long TTLs). */
function matchesIdentityAndFreshness(
	record: WindowsSessionReadiness,
	env: NodeJS.ProcessEnv,
	{
		platform = process.platform,
		host = hostname(),
		user,
		arch = normalizedArch(),
		now = Date.now(),
		ttlMs = WINDOWS_SESSION_READINESS_TTL_MS,
	}: WindowsSessionContext,
): boolean {
	if (platform !== "win32") return false;
	const expectedHost = host.trim().toLowerCase();
	const expectedUser = windowsSessionUser(env, platform, user);
	const expectedArch = normalizedArch(arch).trim();
	if (expectedHost === "" || expectedUser === null || expectedArch === "") return false;
	if (record.version !== 1 || record.os !== "windows" || record.session.kind !== "interactive") return false;
	if (record.host.trim().toLowerCase() !== expectedHost) return false;
	if (canonicalUsername(record.user) !== expectedUser) return false;
	if (record.arch.trim() !== expectedArch) return false;
	const expectedReviewDir = normalizeReviewDir(env, platform);
	const recordedReviewDir = record.reviewDir === null ? null : normalizeWindowsPath(record.reviewDir);
	if (recordedReviewDir !== expectedReviewDir) return false;
	if (!Number.isSafeInteger(record.publishedAt) || !Number.isSafeInteger(record.expiresAt)) return false;
	if (record.publishedAt < 0 || record.publishedAt > now) return false;
	if (now - record.publishedAt >= ttlMs) return false;
	if (record.expiresAt <= record.publishedAt) return false;
	if (record.expiresAt > record.publishedAt + ttlMs) return false;
	if (now >= record.expiresAt) return false;
	return true;
}

/**
 * Read a published interactive Windows session readiness record and verify it against the current host, user, OS/arch,
 * review directory, freshness window, and live Codex binary fingerprint. Any unreadable, symlinked, corrupt, expired,
 * future-dated, overlong-TTL, or mismatched record returns null (counts as no record).
 */
export function readWindowsSessionReadiness(
	env: NodeJS.ProcessEnv,
	fingerprint: CodexFingerprint,
	context: WindowsSessionContext = {},
): { record: WindowsSessionReadiness; expiresAt: number } | null {
	const loaded = loadVerifiedRecord(env, context);
	if (loaded === null) return null;
	const { record } = loaded;
	if (!matchesIdentityAndFreshness(record, env, context)) return null;
	const codex = record.harnesses.codex;
	if (codex.state !== "ready" || codex.sandbox !== "mxc") return null;
	if (codex.version.trim() === "" || codex.version !== fingerprint.version) return null;
	if (!matchesBinaryStat(codex, fingerprint)) return null;
	return { record, expiresAt: record.expiresAt };
}

/**
 * Publish a session-native Windows readiness record after `codexSandbox` succeeded in an interactive Windows session.
 * Refuses to write from SSH, Session 0, or an unverified session, or into a symlinked directory/file.
 */
export function writeWindowsSessionReadiness(
	env: NodeJS.ProcessEnv,
	fingerprint: CodexFingerprint,
	{
		platform = process.platform,
		host = hostname(),
		user,
		arch = normalizedArch(),
		now = Date.now(),
		ttlMs = WINDOWS_SESSION_READINESS_TTL_MS,
		sessionId,
	}: WindowsSessionContext = {},
): WindowsSessionReadiness {
	if (platform !== "win32") throw new Error("--publish is only supported in an interactive Windows desktop session");
	if (!isInteractiveWindowsSession(env, platform, sessionId))
		throw new Error(
			"cannot publish Windows session readiness from an SSH or non-interactive session; " +
				"run `quest admit --probe --publish` in an interactive Windows desktop session",
		);
	const resolvedHost = host.trim();
	const resolvedUser = windowsSessionUser(env, platform, user);
	const resolvedArch = normalizedArch(arch).trim();
	if (resolvedHost === "" || resolvedUser === null || resolvedArch === "")
		throw new Error("cannot publish Windows session readiness: host, user, or arch is unknown");
	const dir = privateDirectory(logDirectory("readiness", env));
	const path = join(dir, `windows-session-v1-${identityKey(resolvedHost, resolvedUser)}.json`);
	try {
		const existing = lstatSync(path);
		if (existing.isSymbolicLink() || !existing.isFile())
			throw new Error(`refusing to overwrite non-regular file at ${path}`);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const publishedAt = Math.trunc(now);
	const sessionName = envValue(env, "SESSIONNAME", platform)?.trim() || null;
	const record: WindowsSessionReadiness = {
		version: 1,
		os: "windows",
		arch: resolvedArch,
		host: resolvedHost,
		user: resolvedUser,
		session: { kind: "interactive", name: sessionName },
		reviewDir: normalizeReviewDir(env, platform),
		publishedAt,
		expiresAt: publishedAt + ttlMs,
		harnesses: {
			codex: {
				state: "ready",
				sandbox: "mxc",
				executable: fingerprint.executable,
				target: fingerprint.target,
				version: fingerprint.version,
				mtimeMs: fingerprint.mtimeMs,
				size: fingerprint.size,
				...(fingerprint.executableMtimeMs !== undefined && { executableMtimeMs: fingerprint.executableMtimeMs }),
			},
		},
	};
	save(path, record);
	return record;
}

/** Remove a stale session-native readiness file if it is a regular file (never follows symlinks). */
export function clearWindowsSessionReadiness(env: NodeJS.ProcessEnv, context: WindowsSessionContext = {}): void {
	const path = windowsReadinessPath(env, context);
	if (path === null) return;
	try {
		const st = lstatSync(path);
		if (st.isFile() && !st.isSymbolicLink()) rmSync(path, { force: true });
	} catch {
		// Already absent or unreadable.
	}
}

/**
 * Trigger a background `quest admit --probe --publish` on interactive Windows `quest` runs whenever Codex is installed
 * and the session-native readiness record is missing, mismatched with the live Codex binary (installed, upgraded, or
 * switched launcher), or older than {@link WINDOWS_SESSION_REFRESH_INTERVAL_MS}. Binary changes bypass the attempt
 * cooldown immediately so upgrades publish on the very next interactive run. Never throws and never runs over SSH,
 * Session 0, or an unverified session.
 */
export function maybeRefreshWindowsReadiness(
	env: NodeJS.ProcessEnv,
	entry: string[],
	{
		platform = process.platform,
		host = hostname(),
		user,
		arch = normalizedArch(),
		now = Date.now(),
		sessionId,
		refreshIntervalMs = WINDOWS_SESSION_REFRESH_INTERVAL_MS,
		cooldownMs = WINDOWS_SESSION_REFRESH_COOLDOWN_MS,
		resolveExecutable,
		resolveTarget,
		stat = statSync,
		launcher,
	}: WindowsSessionContext & {
		refreshIntervalMs?: number;
		cooldownMs?: number;
		resolveExecutable?: (env: NodeJS.ProcessEnv) => string | undefined;
		resolveTarget?: (executable: string, env: NodeJS.ProcessEnv) => string | null;
		stat?: typeof statSync;
		launcher?: (command: [string, ...string[]], childEnv: NodeJS.ProcessEnv) => void;
	} = {},
): boolean {
	if (!isInteractiveWindowsSession(env, platform, sessionId)) return false;
	if (envValue(env, PUBLISHING_ENV, platform) === "1") return false;
	const binary = statCodexBinary(env, { platform, resolveExecutable, resolveTarget, stat });
	if (binary === null) return false;
	const signature = binarySignature(binary);
	const context: WindowsSessionContext = { platform, host, user, arch, now, sessionId };
	const loaded = loadVerifiedRecord(env, context);
	if (
		loaded !== null &&
		matchesIdentityAndFreshness(loaded.record, env, context) &&
		matchesBinaryStat(loaded.record.harnesses.codex, binary) &&
		now - loaded.record.publishedAt < refreshIntervalMs
	) {
		return false;
	}
	const stamp = refreshStampPath(env, context);
	if (stamp === null) return false;
	const stampStat = safeLocalStat(stamp, "file");
	if (stampStat !== null && stampStat.size <= 4096) {
		try {
			const parsed = JSON.parse(readFileSync(stamp, "utf8")) as { at?: unknown; signature?: unknown };
			if (
				typeof parsed.at === "number" &&
				Number.isFinite(parsed.at) &&
				parsed.signature === signature &&
				now - parsed.at >= 0 &&
				now - parsed.at < cooldownMs
			) {
				return false;
			}
		} catch {
			// Malformed stamp: proceed with refresh.
		}
	}
	try {
		privateDirectory(logDirectory("readiness", env));
		writeFileSync(stamp, `${JSON.stringify({ at: Math.trunc(now), signature })}\n`, { mode: 0o600 });
	} catch {
		return false;
	}
	const self = questExecutable(entry);
	const childEnv = { ...env, [PUBLISHING_ENV]: "1" };
	const command: [string, ...string[]] = [self[0], ...self.slice(1), "admit", "--probe", "--publish"];
	if (launcher !== undefined) {
		launcher(command, childEnv);
		return true;
	}
	try {
		const child = spawn(command[0], command.slice(1), {
			cwd: homedir(),
			env: childEnv,
			detached: true,
			stdio: "ignore",
			windowsHide: true,
		});
		child.once("error", () => {});
		child.unref();
		return true;
	} catch {
		return false;
	}
}
