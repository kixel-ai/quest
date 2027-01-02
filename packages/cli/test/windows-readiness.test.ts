// Session-native Windows readiness publishing, freshness, anti-forgery, and SSH/fleet admission behavior.

import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { stubEnv, unstubAllEnvs } from "@kixel-ai/quest-test-support/stubs";
import { main } from "../src/main";
import { rankFleet } from "../src/pr/fleet";
import { ReviewerUnavailableError } from "../src/review/errors";
import { cachedReadiness, READINESS_TTL_MS } from "../src/review/host";
import { prepare } from "../src/review/runner";
import {
	type CodexFingerprint,
	clearWindowsSessionReadiness,
	isInteractiveWindowsSession,
	isServiceSession,
	isSshSession,
	maybeRefreshWindowsReadiness,
	readWindowsSessionReadiness,
	WINDOWS_SESSION_READINESS_TTL_MS,
	WINDOWS_SESSION_REFRESH_COOLDOWN_MS,
	WINDOWS_SESSION_REFRESH_INTERVAL_MS,
	windowsReadinessPath,
	windowsSessionUser,
	writeWindowsSessionReadiness,
} from "../src/review/windows-readiness";
import { tempDir } from "./fixture";
import { all, probed, starts, tree } from "./next-fixture";
import { fakes, inProcess, only, setup } from "./review-fakes";

afterEach(() => {
	unstubAllEnvs();
});

const HOST = "WIN-WORKER";
const ARCH = "x86_64";
const BASE_NOW = 1_750_000_000_000;

function winEnv(stateDir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
	return {
		XDG_STATE_HOME: stateDir,
		USERNAME: "alice",
		USERDOMAIN: "WIN-WORKER",
		SESSIONNAME: "Console",
		...extra,
	};
}

function sampleFingerprint(dir: string, version = "codex-cli 0.180.0"): CodexFingerprint {
	const exe = join(dir, "codex.exe");
	writeFileSync(exe, "binary-v1");
	return {
		executable: exe,
		target: exe,
		version,
		mtimeMs: 1_749_999_000_000,
		size: 9,
	};
}

test("Windows session classification separates interactive desktop, OpenSSH, Session 0, and unverified sessions", () => {
	expect(isSshSession({ SSH_CONNECTION: "10.0.0.1 1234 10.0.0.2 22" }, "win32")).toBe(true);
	expect(isSshSession({ ssh_client: "10.0.0.1 1234 22" }, "win32")).toBe(true);
	expect(isSshSession({ SSH_TTY: "/dev/pts/0" }, "win32")).toBe(true);
	expect(isSshSession({ SSH_CONNECTION: "" }, "win32")).toBe(false);
	expect(isSshSession({}, "win32")).toBe(false);

	expect(isServiceSession({ SESSIONNAME: "Services" }, "win32")).toBe(true);
	expect(isServiceSession({ sessionname: "services" }, "win32")).toBe(true);
	expect(isServiceSession({}, "win32", 0)).toBe(true);
	expect(isServiceSession({ SESSIONNAME: "Console" }, "win32", 0)).toBe(true);
	expect(isServiceSession({ SESSIONNAME: "Console" }, "win32", 1)).toBe(false);
	expect(isServiceSession({ SESSIONNAME: "Services" }, "linux")).toBe(false);

	// Verified interactive session IDs (> 0) pass even when a logon daemon omitted SESSIONNAME.
	expect(isInteractiveWindowsSession({}, "win32", 1)).toBe(true);
	expect(isInteractiveWindowsSession({ SESSIONNAME: "Console" }, "win32", 1)).toBe(true);
	// Session 0 is rejected unconditionally, even if SESSIONNAME was forged.
	expect(isInteractiveWindowsSession({ SESSIONNAME: "Console" }, "win32", 0)).toBe(false);
	expect(isInteractiveWindowsSession({}, "win32", 0)).toBe(false);
	// Without a verified OS session ID, absent SESSIONNAME fails closed (services/tasks leave it unset).
	expect(isInteractiveWindowsSession({}, "win32", null)).toBe(false);
	expect(isInteractiveWindowsSession({ SESSIONNAME: "Console" }, "win32", null)).toBe(true);
	expect(isInteractiveWindowsSession({ SESSIONNAME: "RDP-Tcp#0" }, "win32", null)).toBe(true);
	expect(isInteractiveWindowsSession({ SSH_CONNECTION: "1 2 3 4", SESSIONNAME: "Console" }, "win32", 1)).toBe(false);
	expect(isInteractiveWindowsSession({ SESSIONNAME: "Services" }, "win32", 1)).toBe(false);
	expect(isInteractiveWindowsSession({ SESSIONNAME: "Console" }, "darwin", 1)).toBe(false);

	// User identity ignores USERDOMAIN so workgroup desktop (WIN-WORKER) and OpenSSH (WORKGROUP) match.
	// On native Windows, windowsSessionUser prefers os.userInfo().username over env.USERNAME when override is omitted.
	const expectedUser = process.platform === "win32" ? userInfo().username.trim().toLowerCase() : "alice";
	expect(windowsSessionUser({ USERNAME: "Alice", USERDOMAIN: "WIN-WORKER" }, "win32")).toBe(expectedUser);
	expect(windowsSessionUser({ USERNAME: "alice", USERDOMAIN: "WORKGROUP" }, "win32")).toBe(expectedUser);
	expect(windowsSessionUser({}, "win32", "DOMAIN\\Alice")).toBe("alice");
});

test("readWindowsSessionReadiness accepts fresh matching records across USERDOMAIN drift and rejects every stale, forged, or mismatched one", () => {
	const root = tempDir();
	const state = join(root, "state");
	const env = winEnv(state);
	const sshWorkgroupEnv = winEnv(state, { USERDOMAIN: "WORKGROUP", SSH_CONNECTION: "10.0.0.1 1234 10.0.0.2 22" });
	const fp = sampleFingerprint(root);
	const ctx = { platform: "win32" as const, host: HOST, user: "alice", arch: ARCH, now: BASE_NOW, sessionId: 1 };

	const written = writeWindowsSessionReadiness(env, fp, ctx);
	expect(written.version).toBe(1);
	expect(written.user).toBe("alice");
	expect(written.expiresAt).toBe(BASE_NOW + WINDOWS_SESSION_READINESS_TTL_MS);

	const recordPath = windowsReadinessPath(env, ctx)!;
	expect(recordPath).toBe(windowsReadinessPath(sshWorkgroupEnv, ctx));
	expect(existsSync(recordPath)).toBe(true);

	// Valid well past the 5-minute READINESS_TTL_MS (idle Windows host for 2 hours), even when OpenSSH has USERDOMAIN=WORKGROUP.
	expect(WINDOWS_SESSION_READINESS_TTL_MS).toBeGreaterThan(READINESS_TTL_MS);
	const twoHoursLater = BASE_NOW + 2 * 60 * 60_000;
	expect(readWindowsSessionReadiness(sshWorkgroupEnv, fp, { ...ctx, now: twoHoursLater })).toMatchObject({
		expiresAt: BASE_NOW + WINDOWS_SESSION_READINESS_TTL_MS,
	});
	expect(
		readWindowsSessionReadiness(sshWorkgroupEnv, fp, { ...ctx, now: BASE_NOW + WINDOWS_SESSION_READINESS_TTL_MS - 1 }),
	).not.toBeNull();

	// Expired at exact TTL boundary or past it.
	expect(
		readWindowsSessionReadiness(sshWorkgroupEnv, fp, { ...ctx, now: BASE_NOW + WINDOWS_SESSION_READINESS_TTL_MS }),
	).toBeNull();

	// Future-dated publishedAt (clock rollback or forged future timestamp).
	expect(readWindowsSessionReadiness(sshWorkgroupEnv, fp, { ...ctx, now: BASE_NOW - 1 })).toBeNull();

	// Mismatched host, user, arch, platform, reviewDir, version, executable, target, mtime, size.
	expect(
		readWindowsSessionReadiness(sshWorkgroupEnv, fp, { ...ctx, host: "OTHER-HOST", now: twoHoursLater }),
	).toBeNull();
	expect(
		readWindowsSessionReadiness(winEnv(state, { USERNAME: "bob" }), fp, {
			...ctx,
			user: "bob",
			now: twoHoursLater,
		}),
	).toBeNull();
	expect(readWindowsSessionReadiness(sshWorkgroupEnv, fp, { ...ctx, arch: "aarch64", now: twoHoursLater })).toBeNull();
	expect(
		readWindowsSessionReadiness(sshWorkgroupEnv, fp, { ...ctx, platform: "linux", now: twoHoursLater }),
	).toBeNull();
	expect(
		readWindowsSessionReadiness(winEnv(state, { QUEST_REVIEW_DIR: "C:\\reviews" }), fp, { ...ctx, now: twoHoursLater }),
	).toBeNull();
	expect(
		readWindowsSessionReadiness(
			sshWorkgroupEnv,
			{ ...fp, version: "codex-cli 0.181.0" },
			{ ...ctx, now: twoHoursLater },
		),
	).toBeNull();
	expect(
		readWindowsSessionReadiness(sshWorkgroupEnv, { ...fp, mtimeMs: fp.mtimeMs + 1 }, { ...ctx, now: twoHoursLater }),
	).toBeNull();
	expect(
		readWindowsSessionReadiness(sshWorkgroupEnv, { ...fp, size: fp.size + 1 }, { ...ctx, now: twoHoursLater }),
	).toBeNull();
	expect(
		readWindowsSessionReadiness(
			sshWorkgroupEnv,
			{ ...fp, executable: join(root, "other.exe") },
			{ ...ctx, now: twoHoursLater },
		),
	).toBeNull();

	// Forged JSON mutations: each must count as no record (null).
	const mutate = (patch: (raw: Record<string, unknown>) => unknown) => {
		const copy = JSON.parse(JSON.stringify(written)) as Record<string, unknown>;
		writeFileSync(recordPath, JSON.stringify(patch(copy)));
		expect(readWindowsSessionReadiness(sshWorkgroupEnv, fp, { ...ctx, now: BASE_NOW + 1000 })).toBeNull();
	};
	mutate((r) => ({ ...r, expiresAt: BASE_NOW + WINDOWS_SESSION_READINESS_TTL_MS * 10 })); // forged long TTL
	mutate((r) => ({ ...r, expiresAt: BASE_NOW })); // expiresAt <= publishedAt
	mutate((r) => ({ ...r, publishedAt: BASE_NOW + 5_000, expiresAt: BASE_NOW + 10_000 })); // future publishedAt
	mutate((r) => ({ ...r, extraField: true })); // strict schema rejects unknown keys
	mutate((r) => ({ ...r, version: 2 }));
	mutate((r) => ({ ...r, os: "linux" }));
	mutate((r) => ({ ...r, session: { kind: "ssh", name: null } }));
	mutate((r) => ({ ...r, host: "OTHER-HOST" })); // swapped file from another host
	mutate((r) => ({ ...r, user: "bob" })); // swapped file from another user
	mutate((r) => ({
		...r,
		harnesses: { codex: { ...(r.harnesses as Record<string, object>).codex, state: "unsupported" } },
	}));
	mutate((r) => ({
		...r,
		harnesses: { codex: { ...(r.harnesses as Record<string, object>).codex, sandbox: "none" } },
	}));

	// Malformed JSON and oversized file (> 64 KiB).
	writeFileSync(recordPath, "{truncated");
	expect(readWindowsSessionReadiness(sshWorkgroupEnv, fp, { ...ctx, now: BASE_NOW + 1000 })).toBeNull();
	writeFileSync(recordPath, " ".repeat(70 * 1024));
	expect(readWindowsSessionReadiness(sshWorkgroupEnv, fp, { ...ctx, now: BASE_NOW + 1000 })).toBeNull();

	// Restore valid record, then test symlink and permissive-mode rejections (POSIX permissions check).
	writeWindowsSessionReadiness(env, fp, ctx);
	if (process.platform !== "win32") {
		chmodSync(recordPath, 0o666);
		expect(readWindowsSessionReadiness(sshWorkgroupEnv, fp, { ...ctx, now: BASE_NOW + 1000 })).toBeNull();
		chmodSync(recordPath, 0o600);
		expect(readWindowsSessionReadiness(sshWorkgroupEnv, fp, { ...ctx, now: BASE_NOW + 1000 })).not.toBeNull();

		// Symlinked record file is rejected on read AND refused on write.
		const targetFile = join(root, "forged.json");
		writeFileSync(targetFile, readFileSync(recordPath, "utf8"));
		rmSync(recordPath);
		symlinkSync(targetFile, recordPath);
		expect(readWindowsSessionReadiness(sshWorkgroupEnv, fp, { ...ctx, now: BASE_NOW + 1000 })).toBeNull();
		expect(() => writeWindowsSessionReadiness(env, fp, ctx)).toThrow("non-regular file");
		// Clearing never unlinks a symlink target or follows symlinks.
		clearWindowsSessionReadiness(env, ctx);
		expect(existsSync(targetFile)).toBe(true);
	}
});

test("shim-backed Codex fingerprint tracks both shim mtime and resolved target mtime/size", () => {
	const root = tempDir();
	const state = join(root, "state");
	const env = winEnv(state);
	const shimFp: CodexFingerprint = {
		executable: "C:\\Users\\alice\\AppData\\Roaming\\npm\\codex.cmd",
		target: "C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js",
		version: "codex-cli 0.180.0",
		mtimeMs: 1_749_999_000_000,
		size: 4096,
		executableMtimeMs: 1_749_998_000_000,
	};
	const ctx = { platform: "win32" as const, host: HOST, arch: ARCH, now: BASE_NOW, sessionId: 1 };
	writeWindowsSessionReadiness(env, shimFp, ctx);
	expect(readWindowsSessionReadiness(env, shimFp, { ...ctx, now: BASE_NOW + 10_000 })).not.toBeNull();
	expect(
		readWindowsSessionReadiness(
			env,
			{ ...shimFp, executableMtimeMs: shimFp.executableMtimeMs! + 1000 },
			{ ...ctx, now: BASE_NOW + 10_000 },
		),
	).toBeNull();
	expect(
		readWindowsSessionReadiness(env, { ...shimFp, target: "C:\\other\\codex.js" }, { ...ctx, now: BASE_NOW + 10_000 }),
	).toBeNull();
});

test("publishing refuses non-Windows, SSH, Session 0, and unverified sessions, and CLI rejects --publish without --probe", async () => {
	const root = tempDir();
	const state = join(root, "state");
	const fp = sampleFingerprint(root);
	expect(() => writeWindowsSessionReadiness(winEnv(state), fp, { platform: "darwin", host: HOST })).toThrow(
		"--publish is only supported in an interactive Windows desktop session",
	);
	expect(() =>
		writeWindowsSessionReadiness(winEnv(state, { SSH_CONNECTION: "1 2 3 4" }), fp, {
			platform: "win32",
			host: HOST,
			sessionId: 1,
		}),
	).toThrow("cannot publish Windows session readiness from an SSH or non-interactive session");
	expect(() =>
		writeWindowsSessionReadiness(winEnv(state, { SESSIONNAME: "Services" }), fp, {
			platform: "win32",
			host: HOST,
			sessionId: 1,
		}),
	).toThrow("cannot publish Windows session readiness from an SSH or non-interactive session");
	expect(() =>
		writeWindowsSessionReadiness(winEnv(state, { SESSIONNAME: "Console" }), fp, {
			platform: "win32",
			host: HOST,
			sessionId: 0,
		}),
	).toThrow("cannot publish Windows session readiness from an SSH or non-interactive session");
	expect(() =>
		writeWindowsSessionReadiness(winEnv(state, { SESSIONNAME: undefined }), fp, {
			platform: "win32",
			host: HOST,
			sessionId: null,
		}),
	).toThrow("cannot publish Windows session readiness from an SSH or non-interactive session");

	const stderr: string[] = [];
	const code = await main(["admit", "--publish"], {
		stdout: () => {},
		stderr: (line) => stderr.push(line),
	});
	expect(code).toBe(2);
	expect(stderr.join("")).toContain("--publish requires --probe");
});

fakes(
	"end-to-end Windows desktop publish, no-MXC SSH probes across USERDOMAIN drift, live invalidation, local isolation, and un-reprovisioned compatibility",
	async () => {
		const s = setup();
		const home = dirname(s.repo);
		const state = join(home, "state");
		only(s, "claude", "codex");
		const codexBin = join(s.bin, "codex");
		const baseEnv: NodeJS.ProcessEnv = {
			...process.env,
			SSH_CONNECTION: undefined,
			SSH_CLIENT: undefined,
			SSH_TTY: undefined,
			XDG_STATE_HOME: state,
			XDG_RUNTIME_DIR: join(home, "run"),
			USERNAME: "alice",
		};
		const common = {
			platform: "win32" as const,
			host: HOST,
			arch: ARCH,
			transport: inProcess,
			resolveExecutable: () => codexBin,
		};
		// Deliberately give desktop and OpenSSH different USERDOMAIN values (real Win32-OpenSSH workgroup behavior)
		// without injecting `user:` so user resolution is tested end to end.
		const desktopEnv = { ...baseEnv, USERDOMAIN: HOST, SESSIONNAME: "Console" };
		const sshEnv = { ...baseEnv, USERDOMAIN: "WORKGROUP", SSH_CONNECTION: "10.0.0.1 40000 10.0.0.2 22" };

		// 1. Expand-step compatibility: an un-reprovisioned Windows host (no published record) probed over SSH reports
		//    `unsupported` (never `missing`), NEVER launches codexSandbox over SSH, and fleet.ts still admits it.
		stubEnv("FAKE_SANDBOX", "broken");
		const unprovisioned = await cachedReadiness(sshEnv, { ...common, now: BASE_NOW });
		expect(unprovisioned.codex).toEqual({
			state: "unsupported",
			error: expect.stringContaining("quest admit --probe --publish"),
		});
		expect(s.probes()).toHaveLength(0);
		// Missing Codex over SSH still reports `missing`, never `unsupported`.
		const missingCodex = await cachedReadiness(sshEnv, {
			...common,
			refresh: true,
			now: BASE_NOW,
			resolveExecutable: () => undefined,
		});
		expect(missingCodex.codex?.state).toBe("missing");
		expect(s.probes()).toHaveLength(0);
		const [unprovisionedPlacement] = rankFleet(starts(tree({ "m.md": "" }, "M")), [
			probed("win-old", { os: "windows", reviewers: { ...all, ...unprovisioned } }),
		]);
		expect(unprovisionedPlacement!.fleet!.ranked.map((r) => r.host)).toEqual(["win-old"]);

		// 2. Interactive Windows desktop publishes session-native readiness (live codexSandbox runs and passes).
		stubEnv("FAKE_SANDBOX", undefined);
		const published = await cachedReadiness(desktopEnv, {
			...common,
			publish: true,
			refresh: true,
			sessionId: 1,
			now: BASE_NOW,
		});
		expect(published.codex).toEqual({ state: "ready" });
		const desktopProbeCount = s.probes().length;
		expect(desktopProbeCount).toBeGreaterThan(0);

		// 3. Idle for 2 hours (> 5-min READINESS_TTL_MS): SSH probe with USERDOMAIN=WORKGROUP and broken SSH MXC
		//    reports `codex: ready` without running codexSandbox over SSH, and fleet.ts admits it cleanly.
		stubEnv("FAKE_SANDBOX", "broken");
		const idleNow = BASE_NOW + 2 * 60 * 60_000;
		const sshReady = await cachedReadiness(sshEnv, { ...common, now: idleNow });
		expect(sshReady.codex).toEqual({ state: "ready" });
		expect(s.probes()).toHaveLength(desktopProbeCount);
		const [provisionedPlacement] = rankFleet(starts(tree({ "m.md": "" }, "M")), [
			probed("win-new", { os: "windows", reviewers: { ...all, ...sshReady } }),
		]);
		expect(provisionedPlacement!.fleet!.ranked.map((r) => r.host)).toEqual(["win-new"]);

		// 4. Local placement inside Windows OpenSSH (`sessionReadiness: false`, as `fleet.ts` uses for `local`) does NOT
		//    inherit the desktop's readiness record and excludes `local` for M+ work.
		const localSsh = await cachedReadiness(sshEnv, { ...common, sessionReadiness: false, now: idleNow });
		expect(localSsh.codex?.state).toBe("unsupported");
		const probesAfterLocal = s.probes().length;
		expect(probesAfterLocal).toBeGreaterThan(desktopProbeCount);
		const [localPlacement] = rankFleet(starts(tree({ "m.md": "" }, "M")), [
			probed("local", { os: "windows", reviewers: { ...all, ...localSsh } }),
		]);
		expect(localPlacement!.fleet!.ranked).toEqual([]);

		// 5. Actual `prepare("codex", ...)` (as `quest review` runs it) NEVER skips `codexSandbox` even with a published record.
		await expect(prepare("codex", s.repo, sshEnv, { transport: inProcess })).rejects.toBeInstanceOf(
			ReviewerUnavailableError,
		);
		const probesAfterReview = s.probes().length;

		// 6. Ordinary SSH probes (NO `refresh: true`!) immediately observe logout and Codex version/mtime upgrades
		//    without waiting 5 minutes and without launching codexSandbox over SSH.
		stubEnv("FAKE_LOGGED_OUT", "1");
		const loggedOut = await cachedReadiness(sshEnv, { ...common, now: idleNow + 1000 });
		expect(loggedOut.codex).toEqual({
			state: "logged-out",
			error: expect.stringContaining("codex is not logged in"),
		});
		expect(s.probes()).toHaveLength(probesAfterReview);
		stubEnv("FAKE_LOGGED_OUT", undefined);

		// Restoring login is observed immediately on the next ordinary SSH probe.
		expect((await cachedReadiness(sshEnv, { ...common, now: idleNow + 2000 })).codex).toEqual({ state: "ready" });

		// Version change (even with identical file mtime/size, as with a stable launcher) invalidates immediately!
		stubEnv("FAKE_CODEX_VERSION", "codex-cli 0.181.0");
		const afterVersionUpgrade = await cachedReadiness(sshEnv, { ...common, now: idleNow + 3000 });
		expect(afterVersionUpgrade.codex?.state).toBe("unsupported");
		expect(s.probes()).toHaveLength(probesAfterReview);
		stubEnv("FAKE_CODEX_VERSION", undefined);

		// Binary mtime change invalidates immediately on an ordinary SSH probe too.
		expect((await cachedReadiness(sshEnv, { ...common, now: idleNow + 4000 })).codex).toEqual({ state: "ready" });
		const bumped = new Date(idleNow + 5000);
		utimesSync(codexBin, bumped, bumped);
		expect((await cachedReadiness(sshEnv, { ...common, now: idleNow + 5000 })).codex?.state).toBe("unsupported");
		expect(s.probes()).toHaveLength(probesAfterReview);

		// 7. Re-publish after upgrade, and verify expiry is enforced immediately even inside the 5-min cache window.
		stubEnv("FAKE_SANDBOX", undefined);
		const republishNow = idleNow + 6000;
		expect(
			(await cachedReadiness(desktopEnv, { ...common, publish: true, sessionId: 1, now: republishNow })).codex,
		).toEqual({ state: "ready" });
		stubEnv("FAKE_SANDBOX", "broken");
		const nearExpiry = republishNow + WINDOWS_SESSION_READINESS_TTL_MS - 60_000;
		expect((await cachedReadiness(sshEnv, { ...common, now: nearExpiry })).codex).toEqual({ state: "ready" });
		expect((await cachedReadiness(sshEnv, { ...common, now: nearExpiry + 61_000 })).codex?.state).toBe("unsupported");

		// 8. Passive/non-desktop or logged-out probes NEVER delete a valid desktop record; only explicit `--publish`
		//    from a verified desktop session clears it when Codex is unsupported or missing.
		stubEnv("FAKE_SANDBOX", undefined);
		expect(
			(await cachedReadiness(desktopEnv, { ...common, publish: true, sessionId: 1, now: republishNow })).codex,
		).toEqual({ state: "ready" });
		const recordPath = windowsReadinessPath(desktopEnv, common)!;
		expect(existsSync(recordPath)).toBe(true);

		// Passive probe in Session 0 or logged-out desktop profile leaves the valid desktop record intact.
		stubEnv("FAKE_SANDBOX", "broken");
		await cachedReadiness(
			{ ...baseEnv, USERDOMAIN: HOST, SESSIONNAME: undefined },
			{ ...common, refresh: true, sessionId: 0, now: republishNow + 500 },
		);
		expect(existsSync(recordPath)).toBe(true);
		stubEnv("FAKE_SANDBOX", undefined);
		stubEnv("FAKE_LOGGED_OUT", "1");
		await cachedReadiness(
			{ ...desktopEnv, CODEX_HOME: join(home, "other-codex") },
			{ ...common, refresh: true, sessionId: 1, now: republishNow + 600 },
		);
		expect(existsSync(recordPath)).toBe(true);
		// Explicit --publish when only logged out warns but keeps the valid MXC sandbox record.
		const logoutWarnings: string[] = [];
		await cachedReadiness(desktopEnv, {
			...common,
			publish: true,
			sessionId: 1,
			now: republishNow + 700,
			warn: (line) => logoutWarnings.push(line),
		});
		expect(logoutWarnings).toEqual([expect.stringContaining("codex is logged-out")]);
		expect(existsSync(recordPath)).toBe(true);
		stubEnv("FAKE_LOGGED_OUT", undefined);

		// Explicit --publish when live codexSandbox fails DOES clear the stale record and warns.
		const warnings: string[] = [];
		stubEnv("FAKE_SANDBOX", "broken");
		const brokenDesktop = await cachedReadiness(desktopEnv, {
			...common,
			publish: true,
			sessionId: 1,
			now: republishNow + 1000,
			warn: (line) => warnings.push(line),
		});
		expect(brokenDesktop.codex?.state).toBe("unsupported");
		expect(warnings).toEqual([
			expect.stringContaining("did not publish Windows session readiness: codex is unsupported"),
		]);
		expect(existsSync(recordPath)).toBe(false);
	},
);

test("maybeRefreshWindowsReadiness refreshes immediately on Codex install/upgrade and throttles unchanged runs", () => {
	const root = tempDir();
	const state = join(root, "state");
	const env = winEnv(state);
	const exe = join(root, "codex.exe");
	writeFileSync(exe, "binary-v1");
	const mtime1 = new Date(1_749_999_000_000);
	utimesSync(exe, mtime1, mtime1);
	const fp: CodexFingerprint = {
		executable: exe,
		target: exe,
		version: "codex-cli 0.180.0",
		mtimeMs: 1_749_999_000_000,
		size: 9,
	};
	const launched: { command: string[]; env: NodeJS.ProcessEnv }[] = [];
	const launcher = (command: [string, ...string[]], childEnv: NodeJS.ProcessEnv) =>
		launched.push({ command, env: childEnv });
	const entry = ["C:\\quest\\quest.exe", "C:\\quest\\quest.exe"];
	let installedExe: string | undefined = exe;
	const ctx = {
		platform: "win32" as const,
		host: HOST,
		arch: ARCH,
		sessionId: 1,
		resolveExecutable: () => installedExe,
		launcher,
	};

	// Never runs outside Windows, over SSH, in Session 0, in an unverified session, or recursively.
	expect(maybeRefreshWindowsReadiness(env, entry, { ...ctx, platform: "darwin", now: BASE_NOW })).toBe(false);
	expect(
		maybeRefreshWindowsReadiness(winEnv(state, { SSH_CONNECTION: "1 2 3 4" }), entry, { ...ctx, now: BASE_NOW }),
	).toBe(false);
	expect(maybeRefreshWindowsReadiness(env, entry, { ...ctx, sessionId: 0, now: BASE_NOW })).toBe(false);
	expect(
		maybeRefreshWindowsReadiness(winEnv(state, { SESSIONNAME: undefined }), entry, {
			...ctx,
			sessionId: null,
			now: BASE_NOW,
		}),
	).toBe(false);
	expect(
		maybeRefreshWindowsReadiness(winEnv(state, { QUEST_READINESS_PUBLISHING: "1" }), entry, { ...ctx, now: BASE_NOW }),
	).toBe(false);
	expect(launched).toHaveLength(0);

	// Absent Codex does not launch or burn a cooldown stamp; installing Codex immediately triggers refresh.
	installedExe = undefined;
	expect(maybeRefreshWindowsReadiness(env, entry, { ...ctx, now: BASE_NOW })).toBe(false);
	expect(launched).toHaveLength(0);
	installedExe = exe;
	expect(maybeRefreshWindowsReadiness(env, entry, { ...ctx, now: BASE_NOW + 1000 })).toBe(true);
	expect(launched).toHaveLength(1);
	expect(launched[0]!.command.slice(-3)).toEqual(["admit", "--probe", "--publish"]);
	expect(launched[0]!.env.QUEST_READINESS_PUBLISHING).toBe("1");

	// Within cooldown for the same unchanged binary, does not respawn even if no record was written yet.
	expect(
		maybeRefreshWindowsReadiness(env, entry, {
			...ctx,
			now: BASE_NOW + 1000 + WINDOWS_SESSION_REFRESH_COOLDOWN_MS - 1,
		}),
	).toBe(false);
	expect(launched).toHaveLength(1);

	// Once a fresh matching record exists, skips refresh until WINDOWS_SESSION_REFRESH_INTERVAL_MS elapses.
	writeWindowsSessionReadiness(env, fp, {
		platform: "win32",
		host: HOST,
		arch: ARCH,
		sessionId: 1,
		now: BASE_NOW + 2000,
	});
	expect(
		maybeRefreshWindowsReadiness(env, entry, {
			...ctx,
			now: BASE_NOW + 2000 + WINDOWS_SESSION_REFRESH_INTERVAL_MS - 1,
		}),
	).toBe(false);
	expect(launched).toHaveLength(1);

	// Upgrading Codex (changed binary mtime/size) triggers refresh IMMEDIATELY, bypassing both refresh interval and cooldown!
	writeFileSync(exe, "binary-v2-upgraded");
	const mtime2 = new Date(1_750_000_003_000);
	utimesSync(exe, mtime2, mtime2);
	expect(maybeRefreshWindowsReadiness(env, entry, { ...ctx, now: BASE_NOW + 3000 })).toBe(true);
	expect(launched).toHaveLength(2);

	// Past refresh interval for an unchanged matching record, triggers another background refresh.
	writeWindowsSessionReadiness(
		env,
		{ ...fp, version: "codex-cli 0.181.0", mtimeMs: 1_750_000_003_000, size: 18 },
		{ platform: "win32", host: HOST, arch: ARCH, sessionId: 1, now: BASE_NOW + 4000 },
	);
	expect(
		maybeRefreshWindowsReadiness(env, entry, {
			...ctx,
			now: BASE_NOW + 4000 + WINDOWS_SESSION_REFRESH_INTERVAL_MS + 1,
		}),
	).toBe(true);
	expect(launched).toHaveLength(3);
});

test("codex --version timeout surfaces as unavailable over SSH and preserves a valid record on --publish", async () => {
	const root = tempDir();
	const state = join(root, "state");
	const codexBin = join(root, "codex.exe");
	writeFileSync(codexBin, "binary-v1");
	const desktopEnv = winEnv(state, { SESSIONNAME: "Console" });
	const sshEnv = winEnv(state, { SSH_CONNECTION: "10.0.0.1 1234 10.0.0.2 22", USERDOMAIN: "WORKGROUP" });
	const fp: CodexFingerprint = {
		version: "codex-cli 0.180.0",
		executable: codexBin,
		target: codexBin,
		mtimeMs: Math.trunc(statSync(codexBin).mtimeMs),
		size: 9,
	};
	const ctx = { platform: "win32" as const, host: HOST, user: "alice", arch: ARCH, sessionId: 1, now: BASE_NOW };
	writeWindowsSessionReadiness(desktopEnv, fp, ctx);
	const recordPath = windowsReadinessPath(desktopEnv, ctx)!;
	expect(existsSync(recordPath)).toBe(true);

	const abortingTransport: NonNullable<NonNullable<Parameters<typeof cachedReadiness>[1]>["transport"]> = async (
		_command,
		_cwd,
		_env,
		_input,
		options,
	) => {
		const aborted = new Error("aborted");
		Object.defineProperty(options?.signal, "aborted", { value: true });
		throw aborted;
	};

	const sshResult = await cachedReadiness(sshEnv, {
		platform: "win32",
		host: HOST,
		user: "alice",
		arch: ARCH,
		now: BASE_NOW + 1000,
		transport: abortingTransport,
		resolveExecutable: () => codexBin,
		resolveTarget: () => codexBin,
		checked: async (harness) => ({ harness, state: "ready" as const }),
	});
	expect(sshResult.codex?.state).toBe("unavailable");

	const warnings: string[] = [];
	const publishResult = await cachedReadiness(desktopEnv, {
		platform: "win32",
		host: HOST,
		user: "alice",
		arch: ARCH,
		sessionId: 1,
		now: BASE_NOW + 2000,
		publish: true,
		warn: (message) => warnings.push(message),
		transport: abortingTransport,
		resolveExecutable: () => codexBin,
		resolveTarget: () => codexBin,
		checked: async (harness) => ({ harness, state: "ready" as const }),
	});
	expect(publishResult.codex?.state).toBe("ready");
	expect(existsSync(recordPath)).toBe(true);
	expect(warnings).toContainEqual(
		expect.stringContaining(
			"did not publish Windows session readiness: could not fingerprint the installed codex binary",
		),
	);
});
