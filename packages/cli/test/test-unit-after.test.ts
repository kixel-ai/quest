// `quest test` with `unit_after`: the producers only some of a workspace task's units run after.

import { expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestOptions, testOutput } from "../src/ci/test";
import { described, tempDir } from "./fixture";
import { jsFiles } from "./js-fixture";
import { cachedPasses, metadata, posix, ran, repository, runIn, task, write } from "./test-shared";

/** Crates `a`, `b`, `c` after `a`, and `d` after `c`, of which `a`, and so `c` and `d`, run after `gen`. */
const CRATES = { a: {}, b: {}, c: { deps: ["a"] }, d: { deps: ["c"] } };
const GEN = '[tests.gen]\ntier = "pr"\nrun = "echo gen"\npaths = ["rt/"]\n';
const RS = `[tests.rs]
tier = "pr"
workspace = "cargo"
run = 'echo "$QUEST_UNITS"'
paths = ["a/", "b/", "c/", "d/"]
[tests.rs.unit_after]
a = ["gen"]
`;

function cargo(manifest: string, files: Record<string, string> = {}): string {
	const crates = Object.keys(CRATES).flatMap((name) => [
		[`${name}/Cargo.toml`, ""],
		[`${name}/src/lib.rs`, ""],
	]);
	const dir = repository({
		"flake.nix": "{}",
		"Cargo.toml": "",
		"Cargo.lock": "",
		"rt/in": "1",
		...Object.fromEntries(crates),
		"quest.toml": manifest,
		...files,
	});
	writeFileSync(join(dir, ".git", "stub-metadata.json"), metadata(dir, CRATES));
	return dir;
}

/** Packages `a`, `b`, and `c` after `a`, each running `script`, of which `a` and so `c` run after `gen`. */
function js(gen: string, script: string, extra = ""): string {
	return repository({
		"flake.nix": "{}",
		...jsFiles(
			{
				"packages/a": { name: "a" },
				"packages/b": { name: "b" },
				"packages/c": { name: "c", dependencies: { a: "workspace:*" } },
			},
			{},
		),
		".gitignore": "out/\n",
		"rt/in": "1",
		"quest.toml": `${gen}[tests.js]\ntier = "pr"\nworkspace = "js"\nrun = ${JSON.stringify(script)}\npaths = ["packages/"]\n${extra}[tests.js.unit_after]\na = ["gen"]\n`,
	});
}

const units = (...names: string[]): Partial<TestOptions> => ({ units: new Set(names) });

test.if(posix)(
	"a change runs a unit_after producer only for the crates that inherit it, and it selects those",
	async () => {
		const changes = async (path: string, text = "changed") => {
			const dir = cargo(`${GEN}${RS}`);
			write(dir, { [path]: text });
			return runIn(dir);
		};
		const unrelated = await changes("b/src/lib.rs");
		expect(ran(unrelated), unrelated.stderr).toEqual(["rs | b"]);
		expect(unrelated.stderr).not.toContain("gen");
		expect(ran(await changes("d/src/lib.rs"))).toEqual(["gen | gen", "rs  | d"]);
		expect(ran(await changes("a/src/lib.rs"))).toEqual(["gen | gen", "rs  | a c d"]);
		// The producer's own files, or its declaration, reach its crates alone.
		expect(ran(await changes("rt/in"))).toEqual(["gen | gen", "rs  | a c d"]);
		const redeclared = `${GEN}environment = { A = "1" }\n${RS}`;
		expect(ran(await changes("quest.toml", redeclared))).toEqual(["gen | gen", "rs  | a c d"]);
		// The consumer's own declaration reaches every crate.
		expect(ran(await changes("quest.toml", `${GEN}${RS.replace("a = [", "b = [")}`))).toEqual([
			"gen | gen",
			"rs  | a b c d",
		]);
	},
);

test.if(posix)("each selection of crates runs exactly the producers its dependency closure names", async () => {
	const names = ["a", "b", "c", "d"];
	const dir = cargo(
		`[setup.base]\nrun = "echo base"\n[setup.gen]\nrun = "echo gen"\nafter = ["base"]\n[setup.other]\nrun = "echo other"\n${RS}b = ["other"]\nc = ["other", "gen"]\n`,
	);
	/** The producers of each crate, worked out by hand. */
	const expected: Record<string, string[]> = {
		a: ["base", "gen"],
		b: ["other"],
		c: ["base", "gen", "other"],
		d: ["base", "gen", "other"],
	};
	await Promise.all(
		Array.from({ length: 2 ** names.length - 1 }, async (_, index) => {
			const selected = names.filter((_, bit) => ((index + 1) >> bit) & 1);
			const out = await runIn(dir, units(...selected));
			expect(out.code, out.stderr).toBe(0);
			const lines = ran(out).map((line) => line.split("|").map((part) => part.trim()));
			const producers = [...new Set(selected.flatMap((name) => expected[name]!))].sort();
			expect(lines).toEqual([...producers.map((name) => [name, name]), ["rs", selected.join(" ")]]);
		}),
	);
});

test.if(posix)("only the crates that inherit a unit_after producer key on it, and their passes replay", async () => {
	const dir = cargo(`${GEN}${RS}`);
	const env = { XDG_CACHE_HOME: tempDir() };
	const go = (...names: string[]) => runIn(dir, { cache: true, ...units(...names) }, env);
	const after = async (name: string) => {
		const out = await runIn(dir, { explainKey: "rs", ...units(name) }, env);
		expect(out.code, out.stderr).toBe(0);
		return out.stdout.split("\n").filter((line) => /^rs (digest|after) /.test(line));
	};
	expect(ran(await go("b"))).toEqual(["rs | b"]);
	expect(ran(await go("d"))).toEqual(["gen | gen", "rs  | d"]);
	// The uncached producer runs again, while the pass keyed on what it reads replays.
	const again = await go("d");
	expect(ran(again)).toEqual(["gen | gen"]);
	expect(again.stderr).toContain("cached (hit) rs:d");
	expect(
		cachedPasses(env)
			.map((pass) => pass.crate)
			.sort(),
	).toEqual(["b", "d"]);
	const [b, d] = [await after("b"), await after("d")];
	write(dir, { "rt/in": "2" });
	expect(ran(await go("b"))).toEqual([]);
	expect(ran(await go("d"))).toEqual(["gen | gen", "rs  | d"]);
	expect(await after("b")).toEqual(b);
	const changed = await after("d");
	expect(changed).toHaveLength(2);
	for (const [index, line] of changed.entries()) expect(line).not.toBe(d[index]!);
	// An input the producer reads that changes as the crate runs leaves its pass unrecorded.
	write(dir, { "quest.toml": `${GEN}${RS.replace("run = 'echo", "run = 'echo x >> rt/in; echo")}` });
	expect((await go("d")).stderr).toContain("rs:d is not cached, since its inputs changed while it ran");
	expect((await go("b")).stderr).not.toContain("is not cached");
});

test.if(posix)("a JS package waits for, keys on, and is skipped by only the producers it inherits", async () => {
	// `gen` passes only once `b` has run beside it, which would never happen were `b` to wait.
	const waits =
		"for _ in $(seq 600); do [ -e out/b ] && { echo made > out/gen; exit 0; }; sleep 0.1; done; echo b never ran; exit 1";
	const dir = js(
		`[tests.gen]\ntier = "pr"\nrun = ${JSON.stringify(waits)}\npaths = ["rt/"]\n`,
		'mkdir -p out; touch "out/$QUEST_UNITS"; [ "$QUEST_UNITS" = b ] || cat out/gen; echo "$QUEST_UNITS"',
	);
	const env = { XDG_CACHE_HOME: tempDir() };
	const go = () => runIn(dir, { all: true, cache: true }, env);
	const first = await go();
	expect(first.code, first.stdout + first.stderr).toBe(0);
	expect(ran(first)).toEqual(["js  | a", "js  | b", "js  | c", "js  | made", "js  | made"]);
	expect(ran(await go())).toEqual([]);
	write(dir, { "rt/in": "2" });
	const changed = await go();
	expect(ran(changed)).toEqual(["js  | a", "js  | c", "js  | made", "js  | made"]);
	expect(changed.stderr).toContain("cached (hit) js:b");

	const failing = js(task("gen", "exit 1"), 'echo "$QUEST_UNITS"');
	const failed = await runIn(failing, { all: true });
	expect(failed.code).toBe(1);
	expect(ran(failed)).toEqual(["js  | b"]);
	for (const name of ["a", "c"]) expect(failed.stderr).toContain(`js:${name} skipped, since gen did not pass`);
	// One run with one report waits for what any of its packages needs.
	const reported = js(task("gen", "exit 1"), "exit 9", 'junit = "out/junit.xml"\n');
	expect((await runIn(reported, { all: true })).stderr).toContain("js:b skipped, since gen did not pass");
});

test.if(posix)("a unit_after setup step runs only when a package that inherits it misses", async () => {
	const dir = js('[setup.gen]\nrun = "echo gen"\n', 'echo "$QUEST_UNITS"');
	const env = { XDG_CACHE_HOME: tempDir() };
	const go = () => runIn(dir, { all: true, cache: true }, env);
	expect(ran(await go())).toEqual(["gen | gen", "js  | a", "js  | b", "js  | c"]);
	write(dir, { "packages/b/x": "1" });
	expect(ran(await go())).toEqual(["js  | b"]);
	write(dir, { "packages/c/x": "1" });
	expect(ran(await go())).toEqual(["gen | gen", "js  | c"]);
});

test.if(posix)("another platform's unit_after outputs are needed only by the crates that inherit them", async () => {
	const dir = cargo(`${GEN}platforms = ["windows/x86_64"]\nnix = false\noutputs = ["out/gen"]\n${RS}`);
	const missing = "rs runs after gen, which runs only on windows/x86_64: copy its output out/gen here from there first";
	const env = { XDG_CACHE_HOME: tempDir() };
	const go = (...names: string[]) => runIn(dir, { cache: true, ...units(...names) }, env);
	expect(ran(await go("b"))).toEqual(["rs | b"]);
	expect(ran(await go("b"))).toEqual([]);
	await expect(go("d")).rejects.toThrow(missing);
	mkdirSync(join(dir, "out"));
	writeFileSync(join(dir, "out", "gen"), "");
	const placed = await go("d");
	expect(ran(placed)).toEqual(["rs | d"]);
	expect(placed.stderr).toContain("it reads what gen wrote on another platform");
	// What an unneeded producer itself runs after is as little missed.
	rmSync(join(dir, "out"), { recursive: true });
	const chained = cargo(
		`${GEN.replace("gen]", "far]")}platforms = ["windows/x86_64"]\nnix = false\noutputs = ["out/gen"]\n${GEN}after = ["far"]\n${RS}`,
	);
	expect(ran(await runIn(chained, units("b")))).toEqual(["rs | b"]);
	await expect(runIn(chained, units("d"))).rejects.toThrow("gen runs after far, which runs only on windows/x86_64");
});

test.if(posix)("unit_after names known units, and its producers take units only when run for themselves", async () => {
	await expect(runIn(cargo(`${GEN}${RS}typo = ["gen"]\n`), units("b"))).rejects.toThrow(
		"quest.toml: rs unit_after names unknown unit typo",
	);
	const dir = cargo(`${GEN.replace("echo gen", "echo $QUEST_UNITS")}workspace = "cargo"\n${RS}`);
	const go = (options: Partial<TestOptions>) => runIn(dir, options);
	const scoped = (name: string, unit: string) => new Map([[name, new Set([unit])]]);
	const both = ["rs", "gen"];
	expect(ran(await go({ ...units("b"), only: both }))).toEqual(["gen | b", "rs  | b"]);
	await expect(go({ ...units("d"), only: both })).rejects.toThrow(
		"cannot select units of gen: another requested task needs it in full",
	);
	expect(ran(await go({ ...units("d"), only: ["rs"] }))).toEqual(["gen | a b c d", "rs  | d"]);
	expect(ran(await go({ all: true, only: ["rs"], taskUnits: scoped("rs", "b") }))).toEqual(["rs | b"]);
	await expect(go({ all: true, only: ["rs"], taskUnits: scoped("gen", "b") })).rejects.toThrow(
		"cannot select units of gen: another selected task needs it in full",
	);
	const neither = new Map([...scoped("rs", "b"), ...scoped("gen", "b")]);
	await expect(go({ all: true, only: ["rs"], taskUnits: neither })).rejects.toThrow(
		"cannot select units of gen: this run does not select it; name it with --only",
	);
	expect(ran(await go({ all: true, only: both, taskUnits: neither }))).toEqual(["gen | b", "rs  | b"]);
});

test.if(posix)("--json lists each producer any crate may need, reading no workspace", async () => {
	const dir = cargo(`${GEN}[setup.dep]\nrun = "dep"\n${RS.replace('paths = ["a/"', 'after = ["dep"]\npaths = ["a/"')}`);
	write(dir, { "b/src/lib.rs": "changed" });
	const out = await runIn(dir, { json: true, platforms: ["linux/x86_64"] });
	expect(out.log).toEqual([]);
	const { include } = described(testOutput, JSON.parse(out.stdout));
	expect(include.map(({ task, after }: { task: string; after: string[] }) => [task, after])).toEqual([
		["dep", []],
		["gen", []],
		["rs", ["dep", "gen"]],
	]);
});
