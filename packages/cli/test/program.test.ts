// Finding the Bash that runs tasks: Git for Windows' on Windows, never WSL's launchers.

import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, win32 } from "node:path";
import { requireProgram, resolveBash } from "../src/sys/program";
import { tempDir } from "./fixture";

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
