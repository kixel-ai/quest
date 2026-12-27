// quest fmt: the dev shell's treefmt, run directly inside that shell and through nix develop outside it, or the
// [fmt] table quest.toml declares instead.

import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, win32 } from "node:path";

import { fmt } from "../src/ci/fmt";
import { nativeOs } from "../src/ci/manifest";
import { nixSystem } from "../src/ci/task-cache";
import { argumentBoundary } from "../src/commands/arguments";
import { initRepository, tempDir } from "./fixture";

// The stubs are shell scripts.
const posix = process.platform !== "win32";

const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

/** The variables of the stub dev shell's derivation, which a shell entered for it holds too. */
const TOOLCHAIN = {
	stdenv: "/nix/store/stdenv",
	buildInputs: "",
	nativeBuildInputs: "/nix/store/treefmt",
	shellHook: "hook",
};

/**
 * A repository holding `files`, and a PATH directory whose `nix develop <flake> --command` runs its command and whose
 * `treefmt` exits with $TREEFMT_EXIT, each logging its arguments and directory.
 */
function setup(
	files: Record<string, string>,
	treefmt = true,
): { dir: string; env: NodeJS.ProcessEnv; log: () => string[] } {
	const dir = initRepository(tempDir());
	for (const [path, text] of Object.entries(files)) writeFileSync(join(dir, path), text);
	const bin = tempDir();
	const log = join(bin, "log");
	const stub = (name: string, body: string) =>
		writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $* in $PWD" >> ${quote(log)}\n${body}\n`, {
			mode: 0o755,
		});
	stub(
		"nix",
		[
			'if [ "$1" = path-info ]; then echo /nix/store/shell.drv; exit 0; fi',
			// `nix develop` rewrites the name and outputs, which an entered shell then lacks.
			`if [ "$1 $2" = "derivation show" ]; then echo '${JSON.stringify({ version: 4, derivations: { shell: { env: { ...TOOLCHAIN, name: "nix-shell", outputs: "out dev", out: "/nix/store/out", dev: "/nix/store/dev" } } } })}'; exit 0; fi`,
			'[ "$1" = develop ] && [ "$3" = --command ] || exit 98',
			"shift 3",
			'exec "$@"',
		].join("\n"),
	);
	// biome-ignore lint/suspicious/noTemplateCurlyInString: a shell expansion
	if (treefmt) stub("treefmt", 'exit "${TREEFMT_EXIT:-0}"');
	return {
		dir,
		// Without treefmt, nothing else on PATH either, such as the dev shell's own.
		env: { PATH: treefmt ? `${bin}:${process.env.PATH}` : bin },
		log: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []),
	};
}

test.if(posix)(
	"treefmt runs where it is asked, directly in the repository's dev shell and through nix develop outside it",
	async () => {
		const { dir, env, log } = setup({ "flake.nix": "{}" });
		mkdirSync(join(dir, "sub"));
		expect(await fmt(join(dir, "sub"), ["--fail-on-change", "a.ts"], env)).toBe(0);
		// From where it runs, since treefmt reads paths from there.
		expect(log()).toEqual([
			`nix develop ${dir} --command treefmt --fail-on-change a.ts in ${join(dir, "sub")}`,
			`treefmt --fail-on-change a.ts in ${join(dir, "sub")}`,
		]);

		// Inside, after Nix confirms the entered shell's toolchain is the flake's.
		const inside = setup({ "flake.nix": "{}" });
		const shell = { ...inside.env, ...TOOLCHAIN, QUEST_DEV_SHELL: inside.dir };
		expect(await fmt(inside.dir, [], { ...shell, TREEFMT_EXIT: "3" })).toBe(3);
		expect(inside.log()).toEqual([
			`nix path-info --derivation ${inside.dir}#devShells.${nixSystem()}.default in ${inside.dir}`,
			expect.stringMatching(/^nix derivation show \/nix\/store\/shell\.drv in /),
			`treefmt  in ${inside.dir}`,
		]);
		// Another repository's dev shell holds another formatter, with no evaluation, and so does another flake's
		// entered here, such as `nix develop ../other`.
		expect(await fmt(inside.dir, [], { ...shell, QUEST_DEV_SHELL: tempDir() })).toBe(0);
		const throughNix = [expect.stringMatching(/^nix develop /), `treefmt  in ${inside.dir}`];
		expect(inside.log().slice(3)).toEqual(throughNix);
		expect(await fmt(inside.dir, [], { ...shell, nativeBuildInputs: "/nix/store/other-treefmt" })).toBe(0);
		expect(inside.log().slice(5)).toEqual([
			expect.stringMatching(/^nix path-info /),
			expect.stringMatching(/^nix derivation show /),
			...throughNix,
		]);
		// Without Nix, as the task runs host tools, the marker alone counts.
		const host = tempDir();
		writeFileSync(join(host, "treefmt"), "#!/bin/sh\nexit 4\n", { mode: 0o755 });
		expect(await fmt(inside.dir, [], { PATH: host, QUEST_DEV_SHELL: inside.dir })).toBe(4);
	},
);

test.if(posix)("treefmt needs flake.nix outside the dev shell, and treefmt inside it", async () => {
	const bare = setup({});
	await expect(fmt(bare.dir, [], bare.env)).rejects.toThrow(
		`quest fmt runs treefmt in the repository's Nix dev shell, but ${bare.dir} has no flake.nix; declare [fmt] in quest.toml to format without it`,
	);
	const shell = setup({ "flake.nix": "{}" }, false);
	await expect(fmt(shell.dir, [], { ...shell.env, ...TOOLCHAIN, QUEST_DEV_SHELL: shell.dir })).rejects.toThrow(
		"no treefmt on PATH in this repository's dev shell; build it with quest.lib.mkFlake, or declare [fmt] in quest.toml",
	);
	expect(shell.log().filter((line) => !line.startsWith("nix "))).toEqual([]);
});

test.if(posix)("quest.toml's [fmt] replaces treefmt, with its environment and the arguments", async () => {
	const out = join(tempDir(), "out");
	const task = (extra: string) =>
		`[fmt]\nrun = 'echo "$GREETING $# $1 $PWD" >> ${out}'\nenvironment = { GREETING = "hi" }\n${extra}`;
	const plain = setup({ "quest.toml": task("nix = false\n") });
	mkdirSync(join(plain.dir, "sub"));
	expect(await fmt(join(plain.dir, "sub"), ["a b", "c"], plain.env)).toBe(0);
	expect(plain.log()).toEqual([]);
	const nixed = setup({ "flake.nix": "{}", "quest.toml": task("") });
	expect(await fmt(nixed.dir, ["x"], nixed.env)).toBe(0);
	expect(nixed.log()).toEqual([
		`nix develop ${nixed.dir} --command env GREETING=hi bash -eo pipefail -c echo "$GREETING $# $1 $PWD" >> ${out} quest-fmt x in ${nixed.dir}`,
	]);
	// From the root, as quest test runs a test.
	expect(readFileSync(out, "utf8")).toBe(`hi 2 a b ${plain.dir}\nhi 1 x ${nixed.dir}\n`);

	const broken = setup({ "quest.toml": "[fmt]\nnix = false\n" });
	await expect(fmt(broken.dir, [], broken.env)).rejects.toThrow("quest.toml: [fmt]: missing `run`");
	// A [tests.fmt] is a test like any other, not a formatter.
	const tested = setup({ "quest.toml": '[tests.fmt]\ntier = "pr"\nrun = "exit 1"\nnix = false\n' }, false);
	await expect(fmt(tested.dir, [], tested.env)).rejects.toThrow("has no flake.nix; declare [fmt] in quest.toml");
	// As quest test --only refuses a test for another operating system.
	const elsewhere = setup({
		"quest.toml": task(`nix = false\nos = ["${nativeOs() === "windows" ? "linux" : "windows"}"]\n`),
	});
	await expect(fmt(elsewhere.dir, [], elsewhere.env)).rejects.toThrow("quest.toml: [fmt] runs only on");
	expect(elsewhere.log()).toEqual([]);
});

test.if(!posix)("on Windows, [fmt] runs in Git for Windows' Bash, past WSL's and without it on PATH", async () => {
	const dir = initRepository(tempDir());
	writeFileSync(
		join(dir, "quest.toml"),
		`[fmt]\nrun = 'echo "$GREETING $1 $(uname -o)" > out'\nenvironment = { GREETING = "hi" }\nnix = false\n`,
	);
	const wsl = join(tempDir(), "WindowsApps");
	mkdirSync(wsl);
	writeFileSync(join(wsl, "bash.exe"), "");
	const core = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
	const env = { SystemRoot: process.env.SystemRoot, Path: `${wsl};${win32.join(core, "..", "..", "..", "cmd")}` };
	expect(await fmt(dir, ["x"], env)).toBe(0);
	expect(readFileSync(join(dir, "out"), "utf8")).toBe("hi x Msys\n");
});

test.if(posix)("quest fmt --check detects formatter changes without touching the checkout", async () => {
	const { dir, env } = setup({
		"quest.toml": "[fmt]\nrun = 'printf changed > sub/file.ts'\nnix = false\n",
	});
	mkdirSync(join(dir, "sub"));
	writeFileSync(join(dir, "sub/file.ts"), "before\n");
	execFileSync("git", ["-C", dir, "add", "quest.toml", "sub/file.ts"]);
	execFileSync("git", ["-C", dir, "commit", "-qm", "fmt"]);
	expect(await fmt(join(dir, "sub"), ["--check"], env)).toBe(1);
	expect(readFileSync(join(dir, "sub/file.ts"), "utf8")).toBe("before\n");
});

test.if(posix)("quest fmt --check preserves modified binary files", async () => {
	const { dir, env } = setup({
		"quest.toml": "[fmt]\nrun = 'printf changed > sub/file.ts'\nnix = false\n",
	});
	mkdirSync(join(dir, "sub"));
	writeFileSync(join(dir, "sub/file.ts"), "before\n");
	writeFileSync(join(dir, "logo.png"), Buffer.from([0, 1, 2, 3]));
	execFileSync("git", ["-C", dir, "add", "."]);
	execFileSync("git", ["-C", dir, "commit", "-qm", "fmt"]);
	writeFileSync(join(dir, "logo.png"), Buffer.from([4, 5, 6, 7]));
	expect(await fmt(dir, ["--check"], env)).toBe(1);
	expect(readFileSync(join(dir, "logo.png"))).toEqual(Buffer.from([4, 5, 6, 7]));
});

test.if(posix)("quest fmt --check preserves staged deletions", async () => {
	const { dir, env } = setup({
		"quest.toml": "[fmt]\nrun = 'test ! -e removed.ts'\nnix = false\n",
		"removed.ts": "before\n",
	});
	execFileSync("git", ["-C", dir, "add", "."]);
	execFileSync("git", ["-C", dir, "commit", "-qm", "fmt"]);
	execFileSync("git", ["-C", dir, "rm", "-q", "removed.ts"]);
	expect(await fmt(dir, ["--check"], env)).toBe(0);
});

test.if(posix)("quest fmt --check preserves unstaged deletions", async () => {
	const { dir, env } = setup({
		"quest.toml": "[fmt]\nrun = 'test ! -e removed.ts'\nnix = false\n",
		"removed.ts": "before\n",
	});
	execFileSync("git", ["-C", dir, "add", "."]);
	execFileSync("git", ["-C", dir, "commit", "-qm", "fmt"]);
	execFileSync("git", ["-C", dir, "rm", "-q", "--cached", "removed.ts"]);
	// Restore the index entry while leaving the working-tree deletion unstaged.
	execFileSync("git", ["-C", dir, "restore", "--staged", "removed.ts"]);
	execFileSync("rm", [join(dir, "removed.ts")]);
	expect(await fmt(dir, ["--check"], env)).toBe(0);
});

test("every argument after fmt is the formatter's, even flags Quest also parses", () => {
	expect(argumentBoundary(["fmt", "--version", "--help"])).toEqual(["fmt", "--", "--version", "--help"]);
	expect(argumentBoundary(["--root", "r", "fmt"])).toEqual(["--root", "r", "fmt", "--"]);
	// A --root after fmt is the formatter's too.
	expect(argumentBoundary(["fmt", "--root", "packages/ui"])).toEqual(["fmt", "--", "--root", "packages/ui"]);
	expect(argumentBoundary(["fmt", "--", "-x"])).toEqual(["fmt", "--", "-x"]);
});

test("quest run keeps an explicit task argument separator", () => {
	expect(argumentBoundary(["run", "fast", "--", "packages/cli/src/main.ts"])).toEqual([
		"run",
		"fast",
		"--",
		"packages/cli/src/main.ts",
	]);
});
