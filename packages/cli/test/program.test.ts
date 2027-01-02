// Finding the Bash that runs tasks, Git for Windows' on Windows and never WSL's launchers, and Codex on Windows behind a
// PATH entry an OpenSSH session cannot open.

import { expect, mock, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { mkdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import {
	codexPathDiagnostic,
	codexRelease,
	newestReleases,
	pathProgram,
	requireProgram,
	resolveBash,
	which,
	whyMissing,
} from "../src/sys/program";
import { onTestEnd, tempDir } from "./fixture";

const windows = process.platform === "win32";

/** Writes an empty program at each of `paths` under `dir`, which is enough to be found. */
function programs(dir: string, ...paths: string[]): void {
	for (const path of paths) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), "");
	}
}

/** A host whose SystemRoot and WindowsApps hold WSL's launchers, and the PATH entries that find them first. */
function wslHost(): { root: string; wsl: string[]; env: (...path: string[]) => NodeJS.ProcessEnv } {
	const root = realpathSync(tempDir());
	const systemRoot = join(root, "Windows");
	programs(root, "Windows/System32/bash.exe", "Windows/Sysnative/bash.exe", "Apps/WindowsApps/bash.exe");
	// Windows itself writes System32 in either case, and installers add trailing separators.
	const wsl = [`${systemRoot}\\system32\\`, `${systemRoot}\\Sysnative`, `"${join(root, "Apps", "WindowsApps")}"`];
	return { root, wsl, env: (...path) => ({ SystemRoot: systemRoot, Path: [...wsl, ...path].join(win32.delimiter) }) };
}

test.if(windows)("Bash on Windows is the first on PATH that does not start WSL", () => {
	const { root, env } = wslHost();
	programs(root, "msys/bash.exe", "Git/cmd/git.exe", "Git/bin/bash.exe");
	expect(resolveBash(env(join(root, "msys"), join(root, "Git", "cmd")))).toBe(join(root, "msys", "bash.exe"));
});

test.if(windows)("without another Bash on PATH, Windows gets the one installed with git.exe", () => {
	const { root, env } = wslHost();
	programs(root, "Git/cmd/git.exe", "Git/bin/bash.exe", "Git/usr/bin/bash.exe");
	const path = env(join(root, "Git", "cmd"));
	expect(resolveBash(path)).toBe(join(root, "Git", "bin", "bash.exe"));
	rmSync(join(root, "Git", "bin"), { recursive: true });
	expect(resolveBash(path)).toBe(join(root, "Git", "usr", "bin", "bash.exe"));
});

test.if(windows)("a git.exe elsewhere, such as a shim, names its installation", () => {
	const root = realpathSync(tempDir());
	programs(root, "Git/bin/bash.exe");
	// The real Git, run from a directory with no Bash near it, names the installation GIT_EXEC_PATH sets.
	const core = win32.normalize(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim());
	const from = (installation: string) =>
		resolveBash({
			SystemRoot: process.env.SystemRoot,
			Path: [core, win32.join(core, "..", "..", "bin")].join(win32.delimiter),
			GIT_EXEC_PATH: join(root, installation, "mingw64", "libexec", "git-core"),
		});
	expect(from("Git")).toBe(join(root, "Git", "bin", "bash.exe"));
	expect(() => from("None")).toThrow("belongs to no Git with a Bash; install Git for Windows");
});

test.if(windows)("Windows with only WSL's Bash names Git for Windows as the fix", () => {
	const { env } = wslHost();
	expect(() => resolveBash(env())).toThrow(
		"bash is not installed: no bash.exe but WSL's or git.exe on PATH; install Git for Windows",
	);
});

test.if(!windows)("elsewhere Bash is the one on PATH", () => {
	expect(resolveBash(process.env)).toBe(requireProgram("bash", process.env));
	expect(() => resolveBash({ PATH: tempDir() })).toThrow("bash is not installed: no bash on PATH");
});

test("Codex's releases are filtered by architecture and tried newest first, without directories that are not one", () => {
	const x64 = (version: string) => `${version}-x86_64-pc-windows-msvc`;
	const arm64 = (version: string) => `${version}-aarch64-pc-windows-msvc`;
	const names = [
		x64("0.99.0"),
		".staging-0.200.0",
		x64("0.180.0-alpha.10"),
		x64("0.180.0"),
		x64("0.180.0-alpha.9"),
		"0.179.1",
		"latest",
		"0.999",
		`..\\${x64("9.0.0")}`,
		arm64("0.181.0"),
		"0.300.0-x86_64-unknown-linux-musl",
	];
	expect(newestReleases(names, "x64")).toEqual([
		x64("0.180.0"),
		x64("0.180.0-alpha.10"),
		x64("0.180.0-alpha.9"),
		"0.179.1",
		x64("0.99.0"),
	]);
	expect(newestReleases(names, "arm64")).toEqual([arm64("0.181.0"), "0.179.1"]);
	expect(newestReleases(names, "riscv64" as NodeJS.Architecture)).toEqual(["0.179.1"]);
});

test("codexRelease filters by arch and skips a release whose realpathSync throws without crashing", () => {
	const releasesDir = "C:\\Users\\alice\\.codex\\packages\\standalone\\releases";
	const env = { USERPROFILE: "C:\\Users\\alice" };
	const entries = [
		"0.182.0-aarch64-pc-windows-msvc",
		"0.181.0-x86_64-pc-windows-msvc",
		"0.180.0-x86_64-pc-windows-msvc",
	];
	const badExe = `${releasesDir}\\0.181.0-x86_64-pc-windows-msvc\\bin\\codex.exe`;
	const goodExe = `${releasesDir}\\0.180.0-x86_64-pc-windows-msvc\\bin\\codex.exe`;
	const armExe = `${releasesDir}\\0.182.0-aarch64-pc-windows-msvc\\bin\\codex.exe`;
	const existing = new Set([badExe, goodExe, armExe]);
	const fakeReaddir = ((dir: fs.PathLike) => {
		if (String(dir) === releasesDir) return entries;
		throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
	}) as typeof fs.readdirSync;
	const fakeStat = ((path: fs.PathLike) => {
		if (existing.has(String(path))) return { isFile: () => true } as fs.Stats;
		throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
	}) as typeof fs.statSync;
	const fakeRealpath = ((path: fs.PathLike) => {
		if (String(path) === badExe) throw Object.assign(new Error("EUNKNOWN"), { code: "EUNKNOWN" });
		return String(path);
	}) as unknown as typeof fs.realpathSync;
	const fakeLstat = (() => undefined) as unknown as typeof fs.lstatSync;

	// x64 skips the newer aarch64 release AND skips 0.181.0 whose realpathSync threw, landing cleanly on 0.180.0.
	expect(
		codexRelease(env, {
			arch: "x64",
			readdir: fakeReaddir,
			stat: fakeStat,
			realpath: fakeRealpath,
			lstat: fakeLstat,
		}),
	).toBe(goodExe);
	// arm64 picks the matching aarch64 release.
	expect(
		codexRelease(env, {
			arch: "arm64",
			readdir: fakeReaddir,
			stat: fakeStat,
			realpath: fakeRealpath,
			lstat: fakeLstat,
		}),
	).toBe(armExe);
});

test("codexPathDiagnostic detects refused and junction-backed Windows PATH entries without flagging non-junction shims", () => {
	const junctionDir = "C:\\Users\\alice\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin";
	const junctionExe = `${junctionDir}\\codex.exe`;
	const npmDir = "C:\\Users\\alice\\AppData\\Roaming\\npm";
	const npmCmd = `${npmDir}\\codex.cmd`;
	const releaseTarget =
		"C:\\Users\\alice\\.codex\\packages\\standalone\\releases\\0.180.0-x86_64-pc-windows-msvc\\bin\\codex.exe";

	// Outside Windows, PATH symlinks are normal and produce no diagnostic.
	expect(codexPathDiagnostic({ PATH: "/usr/local/bin" }, { platform: "darwin" })).toBeUndefined();

	// Refused PATH entry (OpenSSH EnforceRedirectionTrust / EUNKNOWN) reports actionable upgrade-safe remedy.
	const refusedStat = ((path: fs.PathLike) => {
		const lower = String(path).toLowerCase();
		if (lower.startsWith(`${junctionDir.toLowerCase()}\\`))
			throw Object.assign(new Error("EUNKNOWN"), { code: "EUNKNOWN" });
		if (lower === npmCmd.toLowerCase()) return { isFile: () => true } as fs.Stats;
		throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
	}) as typeof fs.statSync;
	const refusedDiag = codexPathDiagnostic(
		{ Path: `${junctionDir};${npmDir}` },
		{ platform: "win32", stat: refusedStat },
	);
	expect(refusedDiag).toMatchObject({ kind: "refused", entry: junctionDir, code: "EUNKNOWN" });
	expect(refusedDiag?.message).toContain("EnforceRedirectionTrust");
	expect(refusedDiag?.message).toContain("npm install -g @openai/codex");
	expect(refusedDiag?.message).toContain("instead of pinning a versioned releases directory");

	// `whyMissing` carries the same upgrade-safe remedy rather than telling users to pin a versioned release dir.
	const missingMsg = whyMissing(
		"codex",
		{ UserProfile: "C:\\Users\\alice", Path: junctionDir },
		{ platform: "win32", stat: refusedStat },
	);
	expect(missingMsg).toContain(`Windows refused to open PATH's ${junctionDir} (EUNKNOWN)`);
	expect(missingMsg).toContain("instead of pinning a versioned releases directory");

	// Locally in a desktop session, stat succeeds through the junction, and lstat flags the junction segment.
	const desktopStat = ((path: fs.PathLike) => {
		const lower = String(path).toLowerCase();
		if (lower === junctionExe.toLowerCase() || lower === npmCmd.toLowerCase())
			return { isFile: () => true } as fs.Stats;
		throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
	}) as typeof fs.statSync;
	const desktopLstat = ((path: fs.PathLike) =>
		({
			isSymbolicLink: () => String(path).toLowerCase() === junctionDir.toLowerCase(),
		}) as fs.Stats) as typeof fs.lstatSync;
	const desktopRealpath = ((path: fs.PathLike) =>
		String(path).toLowerCase() === junctionExe.toLowerCase()
			? releaseTarget
			: String(path)) as unknown as typeof fs.realpathSync;

	const junctionDiag = codexPathDiagnostic(
		{ Path: `${junctionDir};${npmDir}` },
		{ platform: "win32", stat: desktopStat, lstat: desktopLstat, realpath: desktopRealpath },
	);
	expect(junctionDiag).toMatchObject({
		kind: "junction",
		entry: junctionDir,
		link: junctionDir,
		target: releaseTarget,
	});
	expect(junctionDiag?.message).toContain("traverses junction/link");
	expect(junctionDiag?.message).toContain(releaseTarget);

	// Placing the non-junction shim AHEAD of the junction on PATH resolves cleanly with no warning.
	expect(
		codexPathDiagnostic(
			{ Path: `${npmDir};${junctionDir}` },
			{ platform: "win32", stat: desktopStat, lstat: desktopLstat, realpath: desktopRealpath },
		),
	).toBeUndefined();

	// Missing Codex with no refused entry produces no PATH diagnostic.
	expect(
		codexPathDiagnostic(
			{ Path: "C:\\Windows\\System32" },
			{ platform: "win32", stat: desktopStat, lstat: desktopLstat },
		),
	).toBeUndefined();
});

const RELEASES = ".codex/packages/standalone/releases";
const releaseArch = process.arch === "arm64" ? "aarch64" : "x86_64";
const release = (version: string) => `${RELEASES}/${version}-${releaseArch}-pc-windows-msvc`;

/** What Bun calls the error through a junction an OpenSSH session cannot follow, as the junction guard test shows. */
const UNTRUSTED = "EUNKNOWN";

// The directories whose files cannot be read, and the code each fails with. An ACL would not do: Git Bash turns on an
// administrator's backup privilege, as on GitHub's runners, which opens a file whatever its ACL denies. Bun applies a
// module mock to the modules that already imported `node:fs`, which a spy on its exports does not reach.
const refusals = new Map<string, string>();
const realFs = { ...fs };
mock.module("node:fs", () => ({
	...realFs,
	default: realFs,
	statSync: (...args: Parameters<typeof realFs.statSync>) => {
		const code = refusals.get(dirname(String(args[0])));
		if (code !== undefined) throw Object.assign(new Error(`${code}: refused, stat '${args[0]}'`), { code });
		return realFs.statSync(...args);
	},
}));

/** A Windows home holding `releases` of Codex, whose PATH entry for it Windows refuses to open with `code`. */
function refusedHost(releases: string[], code = UNTRUSTED) {
	const root = realpathSync(tempDir());
	const home = join(root, "home");
	const refused = join(root, "refused");
	programs(home, ...releases.map((version) => `${release(version)}/bin/codex.exe`));
	programs(refused, "codex.exe");
	refusals.set(refused, code);
	onTestEnd(async () => void refusals.delete(refused));
	// The program is there, and only the refusal keeps it from being found.
	expect(realFs.statSync(join(refused, "codex.exe")).isFile()).toBe(true);
	expect(() => statSync(join(refused, "codex.exe"))).toThrow(code);
	const env = (userProfile = home, ...path: string[]): NodeJS.ProcessEnv => ({
		UserProfile: userProfile,
		Path: [refused, ...path].join(win32.delimiter),
	});
	return { root, home, refused, env };
}

const CODES = [UNTRUSTED, "UNKNOWN", "EACCES", "EPERM"];

test.if(windows).each(CODES)(
	"Codex behind a PATH entry failing with %s is its newest release that can start",
	(code) => {
		const { home, env } = refusedHost(["0.99.0", "0.180.0"], code);
		// An interrupted installation leaves a release without its program.
		mkdirSync(join(home, release("0.181.0"), "bin"), { recursive: true });
		const newest = join(home, release("0.180.0"), "bin", "codex.exe");
		expect(which("codex", env())).toBe(newest);
		expect(pathProgram("codex", env())).toBe(newest);
		expect(requireProgram("codex", env())).toBe(newest);
		// Only Codex has releases to look for.
		expect(which("claude", env())).toBeUndefined();
	},
);

test.if(windows)("a linked Codex release resolves to the program it leads to", () => {
	const { root, home, env } = refusedHost(["0.180.0"]);
	programs(root, "store/bin/codex.exe");
	symlinkSync(join(root, "store"), join(home, release("0.181.0")), "junction");
	expect(which("codex", env())).toBe(join(root, "store", "bin", "codex.exe"));
});

test.if(windows)("a Codex that PATH can open, or that is not on PATH, never comes from the releases", () => {
	const { root, home, env } = refusedHost(["0.180.0"]);
	programs(root, "other/codex.EXE");
	expect(which("codex", env(home, join(root, "other")))).toBe(join(root, "other", "codex.EXE"));
	const absent = { UserProfile: home, Path: tempDir() };
	expect(which("codex", absent)).toBeUndefined();
	expect(() => requireProgram("codex", absent)).toThrow("codex is not installed: no codex on PATH");
});

test.if(windows)("Codex's releases are looked for in CODEX_HOME, then in the user's home", () => {
	const { root, home, env } = refusedHost(["0.180.0"]);
	const codexHome = join(root, "codex home");
	const inHome = join(home, release("0.180.0"), "bin", "codex.exe");
	expect(which("codex", { ...env(), CODEX_HOME: codexHome })).toBe(inHome);
	expect(which("codex", { ...env(), CODEX_HOME: "" })).toBe(inHome);
	const moved = release("0.179.0").replace(".codex/", "");
	programs(codexHome, `${moved}/bin/codex.exe`);
	expect(which("codex", { ...env(), CODEX_HOME: codexHome })).toBe(join(codexHome, moved, "bin", "codex.exe"));
	// The same directory, relative to its drive, and one in a checkout.
	expect(which("codex", { ...env(), CODEX_HOME: codexHome.slice(2) })).toBe(inHome);
	mkdirSync(join(codexHome, ".git"));
	expect(which("codex", { ...env(), CODEX_HOME: codexHome })).toBe(inHome);
});

test.if(windows)("no Codex release comes from a relative home", () => {
	const { home, env } = refusedHost(["0.180.0"]);
	const cwd = process.cwd();
	process.chdir(home);
	onTestEnd(async () => process.chdir(cwd));
	const drive = home.slice(0, 2);
	// Each of these leads to the home above from the working directory or its drive.
	for (const relative of [
		"",
		".",
		"..\\home",
		drive,
		`${drive}.`,
		home.slice(2),
		home.slice(2).replaceAll("\\", "/"),
	]) {
		expect(which("codex", env(relative))).toBeUndefined();
		expect(() => requireProgram("codex", env(relative))).toThrow("codex cannot be read");
	}
	expect(which("codex", env(home))).toBe(join(home, release("0.180.0"), "bin", "codex.exe"));
});

test.if(windows)("no Codex release comes from a checkout, directly or through a link", () => {
	const { root, home, env } = refusedHost(["0.179.0"]);
	// A worktree's .git is a file, a clone's a directory.
	programs(root, "worktree/.git", `worktree/home/${release("0.180.0")}/bin/codex.exe`, "clone/codex/bin/codex.exe");
	mkdirSync(join(root, "clone", ".git"));
	expect(which("codex", env(join(root, "worktree", "home")))).toBeUndefined();
	symlinkSync(join(root, "clone", "codex"), join(home, release("0.180.0")), "junction");
	expect(which("codex", env())).toBe(join(home, release("0.179.0"), "bin", "codex.exe"));
	rmSync(join(home, release("0.179.0")), { recursive: true });
	expect(which("codex", env())).toBeUndefined();
});

test.if(windows).each(CODES)("without a release, the error names the PATH entry that failed with %s", (code) => {
	const { home, refused, env } = refusedHost([], code);
	expect(() => requireProgram("codex", env())).toThrow(
		`codex cannot be read: Windows refused to open PATH's ${refused} (${code}), and no release outside a checkout is in ` +
			`${join(home, RELEASES)}. OpenSSH sessions cannot follow a user-created junction (EnforceRedirectionTrust); ` +
			"place an upgrade-safe non-junction launcher or package-manager shim (such as `npm install -g @openai/codex` " +
			"or `pnpm add -g @openai/codex`) ahead of it on PATH instead of pinning a versioned releases directory",
	);
});

test.if(windows)("Codex is found under the junction guard OpenSSH sessions run with", () => {
	const root = realpathSync(tempDir());
	const current = `${release("0.180.0")}/bin`;
	programs(join(root, "home"), `${current}/codex.exe`);
	// Windows trusts a junction an administrator made, so the child makes this one under a token without those rights,
	// which its thread drops before turning on the guard for its process.
	const script = `
		import { dlopen, ptr } from "bun:ffi";
		import { statSync, symlinkSync } from "node:fs";
		import { which, whyMissing } from ${JSON.stringify(fileURLToPath(new URL("../src/sys/program.ts", import.meta.url)))};
		const kernel = dlopen("kernel32.dll", {
			SetProcessMitigationPolicy: { args: ["i32", "ptr", "usize"], returns: "i32" },
		}).symbols;
		const advapi = dlopen("advapi32.dll", {
			OpenProcessToken: { args: ["ptr", "u32", "ptr"], returns: "i32" },
			CreateRestrictedToken: { args: ["ptr", "u32", "u32", "ptr", "u32", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
			ImpersonateLoggedOnUser: { args: ["ptr"], returns: "i32" },
			RevertToSelf: { args: [], returns: "i32" },
		}).symbols;
		const check = (ok, what) => { if (!ok) throw new Error(what + " failed"); };
		const env = { USERPROFILE: ${JSON.stringify(join(root, "home"))}, PATH: ${JSON.stringify(join(root, "bin"))} };
		const [token, limited] = [new BigUint64Array(1), new BigUint64Array(1)];
		// This process's own token with TOKEN_ALL_ACCESS, then a copy limited by LUA_TOKEN.
		check(advapi.OpenProcessToken(-1, 0xf01ff, ptr(token)), "OpenProcessToken");
		check(advapi.CreateRestrictedToken(Number(token[0]), 4, 0, null, 0, null, 0, null, ptr(limited)), "CreateRestrictedToken");
		check(advapi.ImpersonateLoggedOnUser(Number(limited[0])), "ImpersonateLoggedOnUser");
		try {
			symlinkSync(${JSON.stringify(join(root, "home", current))}, env.PATH, "junction");
		} finally {
			check(advapi.RevertToSelf(), "RevertToSelf");
		}
		const read = () => {
			try { return statSync(env.PATH + "\\\\codex.exe").isFile(); } catch (error) { return error.code; }
		};
		const before = read();
		// ProcessRedirectionTrustPolicy, set to EnforceRedirectionTrust.
		check(kernel.SetProcessMitigationPolicy(16, ptr(new Uint32Array([1])), 4), "SetProcessMitigationPolicy");
		console.log(JSON.stringify([before, read(), which("codex", env), whyMissing("claude", env)]));
	`;
	const child = spawnSync(process.execPath, ["--no-env-file", "-e", script], { encoding: "utf8", windowsHide: true });
	expect(child.stderr).toBe("");
	expect(JSON.parse(child.stdout)).toEqual([
		true,
		UNTRUSTED,
		join(root, "home", current, "codex.exe"),
		`claude is not installed: no claude on PATH, though Windows refused to open PATH's ${join(root, "bin")} (${UNTRUSTED})`,
	]);
});
