// quest fmt: the dev shell's treefmt, run directly inside that shell and through nix develop outside it, or the
// [fmt] table quest.toml declares instead.

import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, win32 } from "node:path";

import { fmt } from "../src/ci/fmt";
import { nativeOs } from "../src/ci/manifest";
import { nixSystem } from "../src/ci/task-cache";
import { argumentBoundary } from "../src/commands/arguments";
import { which } from "../src/sys/program";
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

/** A committed repository whose dev shell's treefmt runs `body`, logging as {@link setup}'s stubs do. */
function treefmtRepository(body: string, files: Record<string, string> = {}) {
	const made = setup({ "flake.nix": "{}", ...files });
	const bin = made.env.PATH!.split(":")[0]!;
	writeFileSync(join(bin, "treefmt"), `#!/bin/sh\necho "treefmt $* in $PWD" >> ${quote(join(bin, "log"))}\n${body}\n`);
	mkdirSync(join(made.dir, "sub"));
	writeFileSync(join(made.dir, "sub/file.ts"), "before\n");
	const git = (...args: string[]) => execFileSync("git", ["-C", made.dir, ...args]);
	git("add", ".");
	git("commit", "-qm", "fmt");
	return { ...made, git };
}

const WRITES = 'printf changed > "$(git rev-parse --show-toplevel)/sub/file.ts"';

test.if(posix)("quest fmt --check detects treefmt's changes without touching the checkout", async () => {
	const { dir, env, log, git } = treefmtRepository(WRITES);
	expect(await fmt(join(dir, "sub"), ["--check"], env)).toBe(1);
	expect(readFileSync(join(dir, "sub/file.ts"), "utf8")).toBe("before\n");
	// treefmt has no --check of its own.
	expect(log().at(-1)).toMatch(/^treefmt {2}in .*quest-fmt-[^/]+\/sub$/);
	expect(
		git("worktree", "list", "--porcelain")
			.toString()
			.match(/^worktree /gm),
	).toHaveLength(1);
	const clean = treefmtRepository("exit 0");
	expect(await fmt(clean.dir, ["--check"], clean.env)).toBe(0);
	const failing = treefmtRepository("exit 3");
	expect(await fmt(failing.dir, ["--check"], failing.env)).toBe(3);
});

test.if(posix)(
	"quest fmt --check maps the checkout's absolute paths, its root included, into the worktree",
	async () => {
		const { dir, env, log } = treefmtRepository("exit 0");
		expect(await fmt(dir, ["--check", dir, join(dir, "sub"), "sub"], env)).toBe(0);
		const [, isolated] = / in (.*)$/.exec(log().at(-1)!)!;
		expect(isolated).not.toBe(dir);
		expect(log().at(-1)).toBe(`treefmt ${isolated} ${isolated}/sub sub in ${isolated}`);
		for (const outside of [tempDir(), join(dir, "..")])
			await expect(fmt(dir, ["--check", outside], env)).rejects.toThrow("cannot isolate a path outside");
		// A name that only starts with dots is inside.
		expect(await fmt(dir, ["--check", join(dir, "..name")], env)).toBe(0);
	},
);

test.if(posix)("quest fmt --check claims a dev shell for the worktree only inside the checkout's own", async () => {
	const { dir, env, log } = treefmtRepository("exit 0");
	const other = tempDir();
	const nix = () => log().filter((line) => line.startsWith("nix develop"));
	// Outside any shell, or inside another checkout's, treefmt comes from this flake's.
	for (const marker of [undefined, other]) {
		const before = nix().length;
		expect(await fmt(dir, ["--check"], { ...env, QUEST_DEV_SHELL: marker })).toBe(0);
		expect(nix().length).toBe(before + 1);
	}
	const entered = nix().length;
	expect(await fmt(dir, ["--check"], { ...env, ...TOOLCHAIN, QUEST_DEV_SHELL: dir })).toBe(0);
	expect(nix().length).toBe(entered);

	// Without Nix, a host's treefmt never stands in for the shell's unless the task says it is in one.
	const host = tempDir();
	for (const [name, body] of [
		["treefmt", "exit 0"],
		["git", `exec ${quote(which("git", process.env)!)} "$@"`],
	] as const)
		writeFileSync(join(host, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	await expect(fmt(dir, ["--check"], { PATH: host })).rejects.toThrow("nix is not installed");
	await expect(fmt(dir, ["--check"], { PATH: host, QUEST_DEV_SHELL: other })).rejects.toThrow("nix is not installed");
	expect(await fmt(dir, ["--check"], { PATH: host, QUEST_DEV_SHELL: dir })).toBe(0);
});

test.if(posix)("quest fmt --check preserves modified binary files", async () => {
	const { dir, env, git } = treefmtRepository(WRITES);
	writeFileSync(join(dir, "logo.png"), Buffer.from([0, 1, 2, 3]));
	git("add", ".");
	git("commit", "-qm", "logo");
	writeFileSync(join(dir, "logo.png"), Buffer.from([4, 5, 6, 7]));
	expect(await fmt(dir, ["--check"], env)).toBe(1);
	expect(readFileSync(join(dir, "logo.png"))).toEqual(Buffer.from([4, 5, 6, 7]));
});

test.if(posix)("quest fmt --check hides staged and unstaged deletions from the formatter", async () => {
	for (const staged of [true, false]) {
		const { dir, env, git } = treefmtRepository("test ! -e removed.ts", { "removed.ts": "before\n" });
		if (staged) git("rm", "-q", "removed.ts");
		else rmSync(join(dir, "removed.ts"));
		expect(await fmt(dir, ["--check"], env)).toBe(0);
	}
});

test.if(posix)("[fmt] gets --check itself, in the checkout beside its ignored files", async () => {
	const { dir, env } = setup({
		".gitignore": "node_modules/\n",
		"quest.toml": `[fmt]\nrun = 'printf "%s|" "$@" "$PWD" > node_modules/seen; exit 4'\nnix = false\n`,
	});
	mkdirSync(join(dir, "node_modules"));
	expect(await fmt(dir, ["--check", dir], env)).toBe(4);
	expect(readFileSync(join(dir, "node_modules/seen"), "utf8")).toBe(`--check|${dir}|${dir}|`);
	// Nothing was committed, so no worktree could have been made.
	expect(() => execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { stdio: "ignore" })).toThrow();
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
