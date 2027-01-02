// Launch a program that receives credentials by absolute path, never from the
// directory it runs in, on POSIX and native Windows alike.

import { spawnSync } from "node:child_process";
import { accessSync, constants, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";

// The full Bun ambient types augment Node's globals, including the fetch API the CLI mocks in tests.
declare const Bun: {
	semver: { order(a: string, b: string): -1 | 0 | 1 };
	spawn<In extends "pipe" | "ignore" | Blob>(
		command: string[],
		options: {
			argv0?: string;
			cwd?: string;
			env: NodeJS.ProcessEnv;
			stdin: In;
			stdout: "pipe";
			stderr: "pipe";
			detached: boolean;
			windowsHide: true;
		},
	): {
		pid: number;
		stdin: In extends "pipe" ? { end(): void } : null;
		stdout: ReadableStream<Uint8Array> & { text(): Promise<string> };
		stderr: ReadableStream<Uint8Array> & { text(): Promise<string> };
		exited: Promise<number>;
		exitCode: number | null;
		// Bun reports an unnamed signal, such as Linux's real-time 34, by number.
		signalCode: NodeJS.Signals | number | null;
		kill(signal?: NodeJS.Signals): void;
	};
};

/** Spawn with piped output and an exit promise that also settles for children that exit during spawn. */
export function spawnPiped<In extends "pipe" | "ignore" | Blob>(
	command: string[],
	options: { argv0?: string; cwd?: string; env: NodeJS.ProcessEnv; stdin: In; detached: boolean },
) {
	return Bun.spawn(command, { ...options, stdout: "pipe", stderr: "pipe", windowsHide: true });
}

/** Invoke the current Quest, whether it is compiled, a Bun bundle, or running from source. */
export function questExecutable(entry: string[]): [string, ...string[]] {
	const [script = "", executable = process.execPath] = entry;
	if (/^(\/\$bunfs\/|[A-Za-z]:[\\/]~BUN[\\/])/.test(script)) return [executable];
	// Source imports the bundled Markdown as text, even when the child starts in another repository. This package's
	// config applies whichever of the checkout's scripts is the entry.
	const config = script.endsWith(".ts")
		? [`--config=${fileURLToPath(new URL("../../bunfig.toml", import.meta.url))}`]
		: [];
	return [executable, "--no-env-file", ...config, script];
}

/** Arguments ready for `spawn` or `execFileSync`. */
interface Command {
	file: string;
	args: string[];
	/** Set when `args` are already quoted for cmd.exe, which Node must then pass unchanged. */
	windowsVerbatimArguments: boolean;
}

/** A variable, matched case-insensitively on Windows as Windows itself matches `Path`. */
function variable(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
	if (platform !== "win32") return env[name];
	return Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1];
}

/** A PATH entry's directory: Windows accepts an entry in quotes, such as one holding spaces. */
const directory = (entry: string, platform: NodeJS.Platform) =>
	platform === "win32" ? entry.replace(/^"(.*)"$/, "$1") : entry;

/** PATH's entries naming absolute directories, as written. */
function absoluteEntries(value: string, platform: NodeJS.Platform): string[] {
	const path = platform === "win32" ? win32 : posix;
	return value.split(path.delimiter).filter((entry) => path.isAbsolute(directory(entry, platform)));
}

/** Extensions Windows can start: programs, and batch files such as npm's `.cmd` shims. */
const LAUNCHABLE = /^\.(com|exe|bat|cmd)$/i;
const BATCH = /\.(bat|cmd)$/i;

function launchable(path: string, platform: NodeJS.Platform): boolean {
	try {
		if (!statSync(path).isFile()) return false;
		if (platform !== "win32") accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/**
 * An executable on PATH, as an absolute path with symlinks resolved, trying
 * PATHEXT's launchable extensions on Windows. Relative PATH entries are
 * skipped, and so is the current directory, which Windows searches before
 * PATH: a checkout could otherwise supply its own `claude` and receive a key.
 * On Windows, `codex` behind an unreadable PATH entry is its newest release.
 */
export function which(name: string, env: NodeJS.ProcessEnv): string | undefined {
	const found = pathProgram(name, env);
	return found === undefined ? undefined : realpathSync(found);
}

/** `which`, preserving the directory the shell searches before resolving symlinks. */
export function pathProgram(name: string, env: NodeJS.ProcessEnv): string | undefined {
	const found = findProgram(name, env, pathExtensions(env));
	if (found !== undefined || name !== "codex" || refusedEntry(name, env) === undefined) return found;
	return codexRelease(env);
}

/** The extensions to try after a program's name: PATHEXT's launchable ones on Windows. */
const pathExtensions = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string[] =>
	platform === "win32"
		? (variable(env, "PATHEXT", "win32") ?? ".COM;.EXE;.BAT;.CMD").split(";").filter((ext) => LAUNCHABLE.test(ext))
		: [""];

/**
 * What a file Windows refuses to open fails with, unlike an absent one. An OpenSSH session gets
 * ERROR_UNTRUSTED_MOUNT_POINT through a junction its user made, which Bun calls EUNKNOWN and Node UNKNOWN.
 */
const REFUSED = new Set(["EACCES", "EPERM", "EUNKNOWN", "UNKNOWN"]);

/** Actionable setup guidance for OpenSSH-refused Windows PATH junctions. */
const CODEX_PATH_REMEDY =
	"OpenSSH sessions cannot follow a user-created junction (EnforceRedirectionTrust); " +
	"place an upgrade-safe non-junction launcher or package-manager shim (such as `npm install -g @openai/codex` " +
	"or `pnpm add -g @openai/codex`) ahead of it on PATH instead of pinning a versioned releases directory";

/** The first PATH entry Windows refused to look for `name` in, and the error's code. */
function refusedEntry(
	name: string,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform = process.platform,
	stat: typeof statSync = statSync,
): { entry: string; code: string } | undefined {
	if (platform !== "win32") return undefined;
	for (const candidate of candidates(name, env, pathExtensions(env, "win32"), "win32")) {
		try {
			stat(candidate);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code ?? "";
			if (REFUSED.has(code)) return { entry: win32.dirname(candidate), code };
		}
	}
	return undefined;
}

/** Where Codex's Windows installer keeps releases: in CODEX_HOME if it was set then, else in the user's `.codex`. */
function codexReleases(env: NodeJS.ProcessEnv): string[] {
	const profile = variable(env, "USERPROFILE", "win32") ?? homedir();
	return (
		[variable(env, "CODEX_HOME", "win32") ?? "", profile && `${profile}\\.codex`]
			// `\\dir` and `C:dir` are relative to the working directory's drive or to a drive's working directory.
			.filter((home) => /^([a-z]:[\\/]|\\\\)/i.test(home))
			.map((home) => win32.join(home, "packages\\standalone\\releases"))
	);
}

/**
 * The names of Codex's release directories matching `arch`, newest first, such as `0.180.0-x86_64-pc-windows-msvc`.
 * Others, such as another architecture or one still being installed, are left out.
 * @internal
 */
export function newestReleases(names: string[], arch: NodeJS.Architecture = process.arch): string[] {
	const target = arch === "x64" ? "x86_64" : arch === "arm64" ? "aarch64" : null;
	const parseRelease = (name: string) => {
		const match = /^(\d+\.\d+\.\d+(?:-[a-z]+(?:\.\d+)*)?)(?:-(x86_64|aarch64)-pc-windows-msvc)?$/.exec(name);
		if (!match) return undefined;
		const [, version, releaseArch] = match;
		if (releaseArch !== undefined && releaseArch !== target) return undefined;
		return version;
	};
	return names
		.flatMap((name) => {
			const found = parseRelease(name);
			return found === undefined ? [] : [{ name, version: found }];
		})
		.sort((a, b) => Bun.semver.order(b.version, a.version))
		.map(({ name }) => name);
}

/**
 * The newest release Codex's Windows installer left, as a resolved absolute path in no checkout.
 * @internal
 */
export function codexRelease(
	env: NodeJS.ProcessEnv,
	{
		arch = process.arch,
		readdir = readdirSync,
		stat = statSync,
		realpath = realpathSync,
		lstat = lstatSync,
	}: {
		arch?: NodeJS.Architecture;
		readdir?: typeof readdirSync;
		stat?: typeof statSync;
		realpath?: typeof realpathSync;
		lstat?: typeof lstatSync;
	} = {},
): string | undefined {
	const isLaunchable = (file: string) => {
		try {
			return stat(file).isFile();
		} catch {
			return false;
		}
	};
	for (const releases of codexReleases(env)) {
		let names: string[];
		try {
			names = readdir(releases) as string[];
		} catch {
			continue;
		}
		for (const name of newestReleases(names, arch)) {
			const program = win32.join(releases, name, "bin\\codex.exe");
			if (!isLaunchable(program)) continue;
			let real: string;
			try {
				real = realpath(program);
			} catch {
				continue;
			}
			if (!inCheckout(real, lstat)) return real;
		}
	}
	return undefined;
}

/** A Windows PATH issue that stops OpenSSH from opening Codex without the transition release fallback. */
export type CodexPathDiagnostic =
	| { kind: "refused"; entry: string; code: string; message: string }
	| { kind: "junction"; entry: string; link: string; target?: string; message: string };

/** Walk every Windows path prefix from the root down to `target`, returning the first symlink or junction. */
function firstReparseSegment(
	target: string,
	lstat: typeof lstatSync,
): { link: string } | { refused: { entry: string; code: string } } | undefined {
	const normalized = win32.normalize(target);
	const { root } = win32.parse(normalized);
	if (!root) return undefined;
	const rest = normalized.slice(root.length).split("\\").filter(Boolean);
	let current = root;
	for (const segment of rest) {
		current = current === root ? `${root}${segment}` : `${current}\\${segment}`;
		try {
			if (lstat(current).isSymbolicLink()) return { link: current };
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code ?? "";
			if (REFUSED.has(code)) return { refused: { entry: win32.dirname(normalized), code } };
		}
	}
	return undefined;
}

/**
 * Diagnose whether Codex's Windows PATH entry is refused (`EnforceRedirectionTrust` / `EUNKNOWN`) or traverses a
 * junction/symlink that OpenSSH refuses to follow. Returns undefined outside Windows, when Codex is absent without a
 * refusal, or when a non-junction Codex launcher comes first on PATH.
 */
export function codexPathDiagnostic(
	env: NodeJS.ProcessEnv,
	{
		platform = process.platform,
		stat = statSync,
		lstat = lstatSync,
		realpath = realpathSync,
	}: {
		platform?: NodeJS.Platform;
		stat?: typeof statSync;
		lstat?: typeof lstatSync;
		realpath?: typeof realpathSync;
	} = {},
): CodexPathDiagnostic | undefined {
	if (platform !== "win32") return undefined;
	for (const candidate of candidates("codex", env, pathExtensions(env, "win32"), "win32")) {
		const entry = win32.dirname(candidate);
		try {
			if (!stat(candidate).isFile()) continue;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code ?? "";
			if (REFUSED.has(code)) {
				return {
					kind: "refused",
					entry,
					code,
					message: `Windows refused to open Codex on PATH at ${entry} (${code}). ${CODEX_PATH_REMEDY}.`,
				};
			}
			continue;
		}
		const found = firstReparseSegment(candidate, lstat);
		if (found && "refused" in found) {
			return {
				kind: "refused",
				entry: found.refused.entry,
				code: found.refused.code,
				message: `Windows refused to open Codex on PATH at ${found.refused.entry} (${found.refused.code}). ${CODEX_PATH_REMEDY}.`,
			};
		}
		if (found && "link" in found) {
			let target: string | undefined;
			try {
				target = realpath(candidate);
			} catch {
				// Target unreadable; the link path itself is still actionable.
			}
			const leads = target ? ` (leads to ${target})` : "";
			return {
				kind: "junction",
				entry,
				link: found.link,
				...(target !== undefined && { target }),
				message: `Codex on PATH at ${entry} traverses junction/link ${found.link}${leads}. ${CODEX_PATH_REMEDY}.`,
			};
		}
		// A readable, non-junction Codex launcher came first on PATH.
		return undefined;
	}
	return undefined;
}

/** Whether `path` lies in a Git checkout, whose author could have supplied it, or in a directory that hides whether it does. */
function inCheckout(path: string, lstat: typeof lstatSync = lstatSync): boolean {
	for (let dir = win32.dirname(path); ; dir = win32.dirname(dir)) {
		try {
			if (lstat(win32.join(dir, ".git"), { throwIfNoEntry: false }) !== undefined) return true;
		} catch {
			return true;
		}
		if (dir === win32.dirname(dir)) return false;
	}
}

/** The executable on PATH, keeping its link so a service follows upgrades behind the link. */
export function pathExecutable(name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
	return findProgram(name, env, [platform === "win32" ? ".exe" : ""], platform);
}

function findProgram(
	name: string,
	env: NodeJS.ProcessEnv,
	extensions: string[],
	platform: NodeJS.Platform = process.platform,
	accept: (path: string) => boolean = () => true,
): string | undefined {
	for (const candidate of candidates(name, env, extensions, platform))
		if (accept(candidate) && launchable(candidate, platform)) return candidate;
	return undefined;
}

/** Every path `name` could have on PATH, in the order they are tried. */
function* candidates(name: string, env: NodeJS.ProcessEnv, extensions: string[], platform: NodeJS.Platform) {
	const path = platform === "win32" ? win32 : posix;
	for (const entry of absoluteEntries(variable(env, "PATH", platform) ?? "", platform))
		for (const ext of extensions) yield path.join(directory(entry, platform), name + ext);
}

const NPM_HEADER = "@ECHO off\nGOTO start\n:find_dp0\nSET dp0=%~dp0\nEXIT /b\n:start\nSETLOCAL\nCALL :find_dp0\n";
const NPM_PATHEXT = String.raw`SET PATHEXT=%PATHEXT:;\.JS;=;%`;
const NPM_END_LOCAL = String.raw`endLocal & goto #_undefined_# 2>NUL \|\| title %COMSPEC% & `;
const NPM_NODE = new RegExp(
	String.raw`^IF EXIST "%dp0%\\node\.exe" \(\nSET "_prog=%dp0%\\node\.exe"\n\) ELSE \(\nSET "_prog=node"` +
		String.raw`(?:\n${NPM_PATHEXT}\n\)\n${NPM_END_LOCAL}|\n\)\n${NPM_END_LOCAL}${NPM_PATHEXT} & )` +
		String.raw`"%_prog%" +"%dp0%\\([^"%]+)" +%\*$`,
	"i",
);
const NPM_EXE = /^"%dp0%\\([^"%]+)" +%\*$/i;
const PNPM_NODE_PATH =
	/^@IF NOT DEFINED NODE_PATH \(\n@SET "NODE_PATH=([^"%]+)"\n\) ELSE \(\n@SET "NODE_PATH=\1;%NODE_PATH%"\n\)\n/i;
const PNPM_NODE =
	/^@IF EXIST "%~dp0\\node\.exe" \(\n"%~dp0\\node\.exe" +(?:(--preserve-symlinks) +)?"([^"%]+|%~dp0\\[^"%]+)" +%\*\n\) ELSE \(\n@SET PATHEXT=%PATHEXT:;\.JS;=;%\nnode +\1 *"\2" +%\*\n\)$/i;
const PNPM_PINNED_NODE = /^@"([^"%]+\\node\.exe)" +(?:(--preserve-symlinks) +)?"([^"%]+|%~dp0\\[^"%]+)" +%\*$/i;
const PNPM_EXE = /^@"([^"%]+|%~dp0\\[^"%]+)" +%\*$/i;

/** Resolve a native reviewer or a cmd-shim target without executing batch code. */
export function directProgram(
	program: string,
	args: string[],
	env: NodeJS.ProcessEnv,
): { file: string; args: string[]; env: NodeJS.ProcessEnv } {
	if (process.platform !== "win32" || !BATCH.test(program)) return { file: program, args, env };
	const unsupported = () =>
		new Error(`${program} is not a supported npm or pnpm reviewer shim; use the reviewer's native installer`);
	if (!/\.cmd$/i.test(program)) throw unsupported();
	const text = readFileSync(program, "utf8")
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean)
		.join("\n");
	const dir = win32.dirname(program);
	let target: string | undefined;
	let node: string | undefined;
	let nodeFlag: string | undefined;
	if (text.startsWith(NPM_HEADER)) {
		const body = text.slice(NPM_HEADER.length);
		const script = NPM_NODE.exec(body);
		if (script) node = win32.join(dir, "node.exe");
		const path = script?.[1] ?? NPM_EXE.exec(body)?.[1];
		if (path !== undefined && !win32.isAbsolute(path)) target = win32.resolve(dir, path);
	} else if (text.startsWith("@SETLOCAL\n")) {
		let body = text.slice("@SETLOCAL\n".length);
		const nodePath = PNPM_NODE_PATH.exec(body);
		if (nodePath) {
			const old = variable(env, "NODE_PATH", "win32");
			env = Object.fromEntries(Object.entries(env).filter(([name]) => name.toUpperCase() !== "NODE_PATH"));
			env.NODE_PATH = [nodePath[1], old].filter(Boolean).join(";");
			body = body.slice(nodePath[0].length);
		}
		const script = PNPM_NODE.exec(body);
		const pinned = PNPM_PINNED_NODE.exec(body);
		node = script ? win32.join(dir, "node.exe") : pinned?.[1];
		nodeFlag = script?.[1] ?? pinned?.[2];
		const path = script?.[2] ?? pinned?.[3] ?? PNPM_EXE.exec(body)?.[1];
		target = path?.startsWith("%~dp0\\") ? win32.resolve(dir, path.slice(6)) : path;
		if (target !== undefined && !win32.isAbsolute(target)) throw unsupported();
		if (pinned && (!win32.isAbsolute(node!) || !launchable(node!, "win32"))) throw unsupported();
	}
	if (target === undefined || !launchable(target, "win32")) throw unsupported();
	if (node === undefined) {
		if (!/\.exe$/i.test(target)) throw unsupported();
		return { file: target, args, env };
	}
	if (!launchable(node, "win32")) {
		const found = findProgram("node", env, [".exe"]);
		node = found === undefined ? undefined : realpathSync(found);
	}
	if (node === undefined)
		throw new Error(`${program} needs node.exe; install Node.js or use the reviewer's native installer`);
	return { file: node, args: [...(nodeFlag === undefined ? [] : [nodeFlag]), target, ...args], env };
}

/** `which`, or an error saying why the program was not found. */
export function requireProgram(name: string, env: NodeJS.ProcessEnv): string {
	const found = which(name, env);
	if (found === undefined) throw new Error(whyMissing(name, env));
	return found;
}

/** Why `which` finds no `name`: it is not on PATH, or Windows refused to look there. */
export function whyMissing(
	name: string,
	env: NodeJS.ProcessEnv,
	{ platform = process.platform, stat = statSync }: { platform?: NodeJS.Platform; stat?: typeof statSync } = {},
): string {
	const refused = refusedEntry(name, env, platform, stat);
	const missing = `${name} is not installed: no ${name} on PATH`;
	if (refused === undefined) return missing;
	const why = `Windows refused to open PATH's ${refused.entry} (${refused.code})`;
	// Windows refuses every name behind a junction alike, so this entry need not be where the program is.
	if (name !== "codex") return `${missing}, though ${why}`;
	return (
		`codex cannot be read: ${why}, and no release outside a checkout is in ` +
		`${codexReleases(env).join(" or ") || "an absolute home directory"}. ${CODEX_PATH_REMEDY}`
	);
}

/** Whether `path` is a Windows launcher that starts WSL's Bash, whose Linux tools and paths no Windows task can use. */
function startsWsl(path: string, env: NodeJS.ProcessEnv): boolean {
	const dir = win32.dirname(win32.normalize(path)).toLowerCase();
	const system = win32.normalize(system32(env, "bash.exe")).toLowerCase();
	return (
		dir === win32.dirname(system) ||
		dir === win32.join(win32.dirname(system), "..", "sysnative") ||
		win32.basename(dir) === "windowsapps"
	);
}

/**
 * The Bash that runs tasks: the one on PATH, except that on Windows WSL's launchers do not count. Git for Windows puts
 * only its `cmd` directory on PATH by default, so its Bash is then found from its `git.exe`. Its `bin\bash.exe` comes
 * first, since that one also puts the installation's Unix tools on PATH.
 */
export function resolveBash(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
	if (platform !== "win32") return requireProgram("bash", env);
	const onPath = findProgram("bash", env, [".exe"], platform, (path) => !startsWsl(path, env));
	if (onPath !== undefined) return realpathSync(onPath);
	const install = "install Git for Windows (https://gitforwindows.org), whose Bash runs tasks on Windows";
	const git = pathExecutable("git", env, platform);
	if (git === undefined) throw new Error(`bash is not installed: no bash.exe but WSL's or git.exe on PATH; ${install}`);
	const beside = (dir: string) =>
		["bin\\bash.exe", "usr\\bin\\bash.exe"]
			.map((path) => win32.join(dir, path))
			.find((path) => launchable(path, platform));
	const target = realpathSync(git);
	let found = beside(win32.join(win32.dirname(target), ".."));
	if (found === undefined) {
		// A package manager's shim, or the git.exe beside Git's own libraries, sits elsewhere, while Git's commands always
		// live in <installation>\<mingw64 or similar>\libexec\git-core.
		const result = spawnSync(target, ["--exec-path"], { env, encoding: "utf8", windowsHide: true });
		if (result.error) throw result.error;
		const core = result.stdout.trim();
		if (result.status === 0 && /^[a-z]:[\\/]/i.test(core)) found = beside(win32.join(core, "..", "..", ".."));
	}
	if (found === undefined)
		throw new Error(`bash is not installed: ${target} belongs to no Git with a Bash; ${install}`);
	return realpathSync(found);
}

/** A file in Windows' System32, found from SystemRoot rather than searched for. */
export function system32(env: NodeJS.ProcessEnv, file: string): string {
	const root = variable(env, "SYSTEMROOT", "win32") ?? "C:\\Windows";
	if (!win32.isAbsolute(root)) throw new Error(`SystemRoot is not an absolute path: ${root}`);
	return win32.join(root, "System32", file);
}

/** Run an inline script with the copy of Windows PowerShell that ships with Windows. */
export function encodedPowerShell(env: NodeJS.ProcessEnv, script: string): [string, ...string[]] {
	return [
		system32(env, "WindowsPowerShell\\v1.0\\powershell.exe"),
		"-NoProfile",
		"-NonInteractive",
		"-EncodedCommand",
		Buffer.from(script, "utf16le").toString("base64"),
	];
}

/** Characters cmd.exe treats specially outside quotes, each escaped with `^`. */
const META = /([()\][%!^"`<>&|;, *?])/g;

/**
 * Quote `arg` for a batch file's `%*`: the C runtime's quoting, then `^`
 * before every metacharacter twice, since cmd.exe parses the line once for
 * `/c` and again where the batch file expands `%*`. The approach follows
 * cross-spawn. A line break ends the command and `%` expands a variable
 * before any escape applies, so neither is accepted.
 */
export function batchArgument(arg: string): string {
	if (/[\r\n\0%]/.test(arg)) throw new Error(`cannot pass a line break or % to a Windows batch file: ${arg}`);
	const quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`;
	return quoted.replace(META, "^$1").replace(META, "^$1");
}

/**
 * How to run `program` with `args`. On Windows a batch file, such as the
 * `.cmd` shim npm installs, runs through System32's cmd.exe, since Windows
 * starts only programs and Node refuses to start a batch file without a shell.
 */
export function programCommand(
	program: string,
	args: string[],
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform = process.platform,
): Command {
	if (platform !== "win32" || !BATCH.test(program)) return { file: program, args, windowsVerbatimArguments: false };
	if (/[\r\n\0%"]/.test(program)) throw new Error(`cannot run a Windows batch file from this path: ${program}`);
	const line = [`"${program}"`, ...args.map(batchArgument)].join(" ");
	// /d skips AutoRun commands, /v:off keeps `!` literal, and /s takes the quoted line as is.
	return {
		file: system32(env, "cmd.exe"),
		args: ["/d", "/v:off", "/s", "/c", `"${line}"`],
		windowsVerbatimArguments: true,
	};
}

/**
 * The environment to run a program with: PATH keeps only its absolute
 * directories, and on Windows NoDefaultCurrentDirectoryInExePath stops the
 * implicit search of the working directory. Neither cmd.exe nor the program
 * then finds a program it starts by name in its working directory: npm's
 * shim runs `node` that way when no node.exe sits beside it, and a worktree
 * could otherwise supply its own.
 */
export function programEnvironment(
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
	const path = platform === "win32" ? win32 : posix;
	const result = Object.fromEntries(
		Object.entries(env).map(([name, value]) =>
			value !== undefined && (platform === "win32" ? name.toUpperCase() : name) === "PATH"
				? [name, absoluteEntries(value, platform).join(path.delimiter)]
				: [name, value],
		),
	);
	return platform === "win32" ? { ...result, NoDefaultCurrentDirectoryInExePath: "1" } : result;
}

/**
 * Deliberately exclude HOME, Git configuration, agents, tokens, and systemd
 * credentials. PATH keeps only its absolute directories: these commands run in
 * a PR's checkout, which could otherwise supply its own `git` or `sh`.
 */
export function commandEnvironment(): NodeJS.ProcessEnv {
	return { ...programEnvironment({ PATH: process.env.PATH }), LANG: "C.UTF-8" };
}

/** Whether process `pid` exists, including one this user may not signal. */
export function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * Signal `pid`, ignoring a process that has already exited. Windows has no
 * signals: there the process and its descendants, such as the agent a batch
 * shim started, are terminated at once. A failure to end a process that is
 * still running throws on both.
 */
export function signalProcess(pid: number, signal: NodeJS.Signals, env: NodeJS.ProcessEnv = process.env): void {
	if (process.platform === "win32") {
		const result = spawnSync(system32(env, "taskkill.exe"), ["/pid", String(pid), "/t", "/f"], { stdio: "ignore" });
		if (result.status === 0 || !alive(pid)) return;
		throw new Error(
			`taskkill could not end process ${pid}: ${result.error?.message ?? `exit code ${result.status ?? result.signal}`}`,
		);
	}
	try {
		process.kill(pid, signal);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
	}
}
