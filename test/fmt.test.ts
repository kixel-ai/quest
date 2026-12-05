// quest fmt: the dev shell's treefmt, run directly inside that shell and through nix develop outside it, or the
// [fmt] table quest.toml declares instead.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "bun:test";

import { fmt } from "../packages/cli/src/fmt";
import { nativeOs } from "../packages/cli/src/test";
import { argumentBoundary } from "../packages/cli/src/main";
import { initRepository, tempDir } from "./fixture";

// The stubs are shell scripts.
const posix = process.platform !== "win32";

const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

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
	stub("nix", '[ "$1" = develop ] && [ "$3" = --command ] || exit 98\nshift 3\nexec "$@"');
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
	() => {
		const { dir, env, log } = setup({ "flake.nix": "{}" });
		mkdirSync(join(dir, "sub"));
		expect(fmt(join(dir, "sub"), ["--fail-on-change", "a.ts"], env)).toBe(0);
		// From where it runs, since treefmt reads paths from there.
		expect(log()).toEqual([
			`nix develop ${dir} --command treefmt --fail-on-change a.ts in ${join(dir, "sub")}`,
			`treefmt --fail-on-change a.ts in ${join(dir, "sub")}`,
		]);

		const inside = setup({ "flake.nix": "{}" });
		expect(fmt(inside.dir, [], { ...inside.env, QUEST_DEV_SHELL: inside.dir, TREEFMT_EXIT: "3" })).toBe(3);
		expect(inside.log()).toEqual([`treefmt  in ${inside.dir}`]);
		// Another repository's dev shell holds another formatter.
		expect(fmt(inside.dir, [], { ...inside.env, QUEST_DEV_SHELL: tempDir() })).toBe(0);
		expect(inside.log()[1]).toMatch(/^nix develop /);
	},
);

test.if(posix)("treefmt needs flake.nix outside the dev shell, and treefmt inside it", () => {
	const bare = setup({});
	expect(() => fmt(bare.dir, [], bare.env)).toThrow(
		`quest fmt runs treefmt in the repository's Nix dev shell, but ${bare.dir} has no flake.nix; declare [fmt] in quest.toml to format without it`,
	);
	const shell = setup({ "flake.nix": "{}" }, false);
	expect(() => fmt(shell.dir, [], { ...shell.env, QUEST_DEV_SHELL: shell.dir })).toThrow(
		"no treefmt on PATH in this repository's dev shell; build it with quest.lib.mkFlake, or declare [fmt] in quest.toml",
	);
	expect(shell.log()).toEqual([]);
});

test.if(posix)("quest.toml's [fmt] replaces treefmt, with its environment and the arguments", () => {
	const out = join(tempDir(), "out");
	const task = (extra: string) =>
		`[fmt]\nrun = 'echo "$GREETING $# $1 $PWD" >> ${out}'\nenvironment = { GREETING = "hi" }\n${extra}`;
	const plain = setup({ "quest.toml": task("nix = false\n") });
	mkdirSync(join(plain.dir, "sub"));
	expect(fmt(join(plain.dir, "sub"), ["a b", "c"], plain.env)).toBe(0);
	expect(plain.log()).toEqual([]);
	const nixed = setup({ "flake.nix": "{}", "quest.toml": task("") });
	expect(fmt(nixed.dir, ["x"], nixed.env)).toBe(0);
	expect(nixed.log()).toEqual([
		`nix develop ${nixed.dir} --command env GREETING=hi bash -eo pipefail -c echo "$GREETING $# $1 $PWD" >> ${out} quest-fmt x in ${nixed.dir}`,
	]);
	// From the root, as quest test runs a test.
	expect(readFileSync(out, "utf8")).toBe(`hi 2 a b ${plain.dir}\nhi 1 x ${nixed.dir}\n`);

	const broken = setup({ "quest.toml": "[fmt]\nnix = false\n" });
	expect(() => fmt(broken.dir, [], broken.env)).toThrow("quest.toml: [fmt]: missing `run`");
	// A [tests.fmt] is a test like any other, not a formatter.
	const tested = setup({ "quest.toml": '[tests.fmt]\ntier = "pr"\nrun = "exit 1"\nnix = false\n' }, false);
	expect(() => fmt(tested.dir, [], tested.env)).toThrow("has no flake.nix; declare [fmt] in quest.toml");
	// As quest test --only refuses a test for another operating system.
	const elsewhere = setup({
		"quest.toml": task(`nix = false\nos = ["${nativeOs() === "windows" ? "linux" : "windows"}"]\n`),
	});
	expect(() => fmt(elsewhere.dir, [], elsewhere.env)).toThrow("quest.toml: [fmt] runs only on");
	expect(elsewhere.log()).toEqual([]);
});

test("every argument after fmt is the formatter's, even flags Quest also parses", () => {
	expect(argumentBoundary(["fmt", "--version", "--help"])).toEqual(["fmt", "--", "--version", "--help"]);
	expect(argumentBoundary(["--root", "r", "fmt"])).toEqual(["--root", "r", "fmt", "--"]);
	// A --root after fmt is the formatter's too.
	expect(argumentBoundary(["fmt", "--root", "packages/ui"])).toEqual(["fmt", "--", "--root", "packages/ui"]);
	expect(argumentBoundary(["fmt", "--", "-x"])).toEqual(["fmt", "--", "-x"]);
});
