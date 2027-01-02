// Session-native Windows readiness for Codex's MXC sandbox.
//
// Codex's MXC sandbox cannot start commands inside a Windows OpenSSH session (exit 66), even though it works in the
// host's interactive desktop/worker session where dispatched tasks actually run. An interactive Windows session
// publishes a local readiness record under the user's private state directory (`$XDG_STATE_HOME/quest/readiness`),
// bound to the host, Windows user, OS/arch, review directory, and the exact Codex binary path, target, version,
// mtime, and size. An OpenSSH `quest admit --probe` consumes that record ONLY to satisfy the MXC sandbox check while
// still verifying live binary presence, fingerprint match, route/gateway rules, and `codex login status`. Actual
// `quest review` runs always execute `codexSandbox` live and never consume this record.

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

/** How often interactive Windows `quest` runs trigger a background readiness refresh. */
export const WINDOWS_SESSION_REFRESH_INTERVAL_MS = 30 * 60_000;

/** Minimum gap between background refresh attempts so a host without Codex does not respawn on every command. */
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
}

/** Read an environment variable, case-insensitively on Windows. */
function envValue(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
	if (platform !== "win32") return env[name];
	const upper = name.toUpperCase();
	return Object.entries(env).find(([key]) => key.toUpperCase() === upper)?.[1];
}

/** Whether `env` represents an SSH session (OpenSSH sets SSH_CONNECTION, SSH_CLIENT, or SSH_TTY). */
export function isSshSession(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): boolean {
	return ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"].some((name) => {
		const value = envValue(env, name, platform);
		return value !== undefined && value.trim() !== "";
	});
}

/** Whether `env` is Windows Session 0 (`SESSIONNAME=Services`), which cannot start MXC either. */
export function isServiceSession(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): boolean {
	if (platform !== "win32") return false;
	return envValue(env, "SESSIONNAME", platform)?.trim().toLowerCase() === "services";
}

/** Whether `env` is an interactive (non-SSH, non-Session-0) Windows desktop/worker session. */
export function isInteractiveWindowsSession(
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform = process.platform,
): boolean {
	return platform === "win32" && !isSshSession(env, platform) && !isServiceSession(env, platform);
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

/** Current OS user identity for binding readiness records, normalized to lowercase, or null when unknown. */
export function windowsSessionUser(
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform = process.platform,
	override?: string,
): string | null {
	if (override !== undefined) {
		const trimmed = override.trim();
		return trimmed === "" ? null : trimmed.toLowerCase();
	}
	const username = envValue(env, "USERNAME", platform)?.trim() || safeUsername();
	if (!username) return null;
	const domain = envValue(env, "USERDOMAIN", platform)?.trim();
	if (domain && domain.toLowerCase() !== username.toLowerCase()) return `${domain}\\${username}`.toLowerCase();
	return username.toLowerCase();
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
	} catch {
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
	if (record.user.trim().toLowerCase() !== expectedUser) return false;
	if (record.arch.trim() !== expectedArch) return false;
	const expectedReviewDir = normalizeReviewDir(env, platform);
	const recordedReviewDir = record.reviewDir === null ? null : normalizeWindowsPath(record.reviewDir);
	if (recordedReviewDir !== expectedReviewDir) return false;
	if (!Number.isSafeInteger(record.publishedAt) || !Number.isSafeInteger(record.expiresAt)) return false;
	if (record.publishedAt > now) return false;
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
	if (normalizeWindowsPath(codex.executable) !== normalizeWindowsPath(fingerprint.executable)) return null;
	if (normalizeWindowsPath(codex.target) !== normalizeWindowsPath(fingerprint.target)) return null;
	if (!Number.isFinite(codex.mtimeMs) || codex.mtimeMs !== fingerprint.mtimeMs) return null;
	if (codex.size !== fingerprint.size) return null;
	const shim = normalizeWindowsPath(fingerprint.executable) !== normalizeWindowsPath(fingerprint.target);
	if (shim) {
		if (codex.executableMtimeMs === undefined || codex.executableMtimeMs !== fingerprint.executableMtimeMs) return null;
	} else if (codex.executableMtimeMs !== undefined) {
		return null;
	}
	return { record, expiresAt: record.expiresAt };
}

/**
 * Publish a session-native Windows readiness record after `codexSandbox` succeeded in an interactive Windows session.
 * Refuses to write from SSH or Session 0, or into a symlinked directory/file.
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
	}: WindowsSessionContext = {},
): WindowsSessionReadiness {
	if (platform !== "win32") throw new Error("--publish is only supported in an interactive Windows desktop session");
	if (!isInteractiveWindowsSession(env, platform))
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
 * Fast stat-only stamp for `cachedReadiness`'s 5-minute cache on Windows SSH, so updating/deleting the published
 * session record or upgrading/uninstalling Codex invalidates the short probe cache immediately.
 */
export function windowsSshCacheStamp(
	env: NodeJS.ProcessEnv,
	{
		platform = process.platform,
		host = hostname(),
		user,
		resolveExecutable,
		resolveTarget,
		stat = statSync,
	}: WindowsSessionContext & {
		resolveExecutable?: (env: NodeJS.ProcessEnv) => string | undefined;
		resolveTarget?: (executable: string, env: NodeJS.ProcessEnv) => string | null;
		stat?: typeof statSync;
	} = {},
): unknown {
	const recordPath = windowsReadinessPath(env, { platform, host, user });
	const recordStat = recordPath === null ? null : safeLocalStat(recordPath, "file");
	const binary = statCodexBinary(env, { platform, resolveExecutable, resolveTarget, stat });
	return [
		recordStat === null ? null : [Math.trunc(recordStat.mtimeMs), recordStat.size],
		binary === null
			? null
			: [
					normalizeWindowsPath(binary.executable),
					normalizeWindowsPath(binary.target),
					binary.mtimeMs,
					binary.size,
					binary.executableMtimeMs ?? null,
				],
	];
}

/**
 * Trigger a throttled background `quest admit --probe --publish` on interactive Windows `quest` runs whenever the
 * session-native readiness record is missing or older than {@link WINDOWS_SESSION_REFRESH_INTERVAL_MS}. Fast O(1)
 * check; never throws and never runs over SSH or Session 0.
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
		refreshIntervalMs = WINDOWS_SESSION_REFRESH_INTERVAL_MS,
		cooldownMs = WINDOWS_SESSION_REFRESH_COOLDOWN_MS,
		launcher,
	}: WindowsSessionContext & {
		refreshIntervalMs?: number;
		cooldownMs?: number;
		launcher?: (command: [string, ...string[]], childEnv: NodeJS.ProcessEnv) => void;
	} = {},
): boolean {
	if (!isInteractiveWindowsSession(env, platform)) return false;
	if (envValue(env, PUBLISHING_ENV, platform) === "1") return false;
	const context: WindowsSessionContext = { platform, host, user, arch, now };
	const loaded = loadVerifiedRecord(env, context);
	if (
		loaded !== null &&
		matchesIdentityAndFreshness(loaded.record, env, context) &&
		now - loaded.record.publishedAt < refreshIntervalMs
	) {
		return false;
	}
	const stamp = refreshStampPath(env, context);
	if (stamp === null) return false;
	const stampStat = safeLocalStat(stamp, "file");
	if (stampStat !== null && stampStat.size <= 64) {
		let stampedAt = stampStat.mtimeMs;
		try {
			const parsed = Number(readFileSync(stamp, "utf8").trim());
			if (Number.isFinite(parsed)) stampedAt = parsed;
		} catch {
			// Fall back to mtime.
		}
		const age = now - stampedAt;
		if (age >= 0 && age < cooldownMs) return false;
	}
	try {
		privateDirectory(logDirectory("readiness", env));
		writeFileSync(stamp, `${Math.trunc(now)}\n`, { mode: 0o600 });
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
