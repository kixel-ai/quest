// quest.toml: its schema, the problems a malformed one reports, and the tests and setup steps a run picks from it.
import { expect, test } from "bun:test";
import { orchestratorDecisions } from "../src/manifest-decisions";
import {
	autoMergeOptOut,
	conventionalTitles,
	loadQuestManifest,
	parseQuestManifest,
	repoBranches,
} from "../src/manifest-parse";
import {
	chosenTasks,
	handedOver,
	pickTasks,
	planTasks,
	reachedPaths,
	redeclaredTasks,
	type TaskPick,
	unitMatches,
} from "../src/manifest-plan";
import type { Manifest, Platform } from "../src/manifest-types";

const manifest = (text: string): Manifest => {
	const parsed = parseQuestManifest(text);
	if (!parsed.ok) throw new Error(parsed.problems.join("\n"));
	return parsed.manifest;
};

const problems = (text: string): string[] => {
	const parsed = parseQuestManifest(text);
	return parsed.ok ? [] : parsed.problems;
};

test("a task takes its defaults and every declared field", () => {
	const parsed = manifest(`
[repo]
merge = "trunk"
stable = "release"
cache = ["devShells.default", "packages.default"]
invalidate_all = ["flake.lock"]
shell = ["nix/"]

[tests.lint]
tier = "pr"
run = "just lint"

[tests.test]
tier = "gate"
run = """
cargo test
"""
after = ["lint"]
paths = ["rs/"]
exclude = ["rs/**/*.md"]
inputs = ["test/vectors/"]
caches = ["mbx"]
os = ["linux"]
capabilities = ["kvm"]
cache = false
environment = { RUST_BACKTRACE = "1" }
pass = ["GITHUB_STEP_SUMMARY"]
junit = "target/junit.xml"
metrics = "target/metrics.json"

[tests.windows]
tier = "nightly"
run = "cargo build"
nix = false
`);
	expect(parsed.repo).toEqual({
		platforms: ["linux/aarch64", "linux/x86_64", "macos/aarch64", "windows/x86_64", "windows/aarch64"],
		primary: "linux/aarch64",
		include: [],
		merge: "trunk",
		stable: "release",
		cache: ["devShells.default", "packages.default"],
		taskCache: null,
		invalidateAll: ["flake.lock"],
		shell: ["nix/"],
		shellEnvCache: true,
		ci: true,
		autoMerge: true,
		decisions: "maintainer",
		review: "sized",
		conventionalTitles: null,
		toolchain: "nix",
	});
	expect(parsed.tasks.map((task) => task.name)).toEqual(["lint", "test", "windows"]);
	expect(parsed.tasks[0]).toEqual({
		platforms: ["linux/aarch64", "linux/x86_64", "macos/aarch64"],
		scoped: false,
		outputs: [],
		sourceFile: "quest.toml",
		name: "lint",
		kind: "test",
		tier: "pr",
		phase: "main",
		tags: [],
		run: "just lint",
		after: [],
		paths: null,
		exclude: [],
		inputs: [],
		caches: [],
		// Nix runs on Linux and macOS only.
		os: ["linux", "macos"],
		capabilities: [],
		toolchain: "nix",
		devShell: "default",
		workspace: null,
		excludeUnits: [],
		unitInputs: {},
		unitScope: "coarse",
		unitAfter: {},
		// test runs after it, and a reused pass would restore none of its files.
		cache: false,
		cpuFeatures: false,
		cpus: null,
		memory: null,
		releaseGate: true,
		environment: {},
		pass: [],
		ci: true,
		junit: null,
		metrics: null,
	});
	expect(parsed.tasks[1]).toMatchObject({
		run: "cargo test\n",
		after: ["lint"],
		paths: ["rs/"],
		exclude: ["rs/**/*.md"],
		inputs: ["test/vectors/"],
		caches: ["mbx"],
		os: ["linux"],
		capabilities: ["kvm"],
		cache: false,
		environment: { RUST_BACKTRACE: "1" },
		pass: ["GITHUB_STEP_SUMMARY"],
		junit: "target/junit.xml",
		metrics: "target/metrics.json",
	});
	// Without Nix a task runs everywhere by default.
	expect(parsed.tasks[2]!.os).toEqual(["linux", "macos", "windows"]);
	expect(parsed.tasks[2]!.devShell).toBeNull();
});

test("dev_shell names one flake attribute on a Nix test or setup step", () => {
	const parsed = manifest(`
[setup.build]
run = "build"
dev_shell = "_rust-1"
[tests.test]
tier = "gate"
after = ["build"]
run = "test"
dev_shell = "js"
`);
	expect(Object.fromEntries(parsed.tasks.map((task) => [task.name, task.devShell]))).toEqual({
		build: "_rust-1",
		test: "js",
	});
	for (const value of ["", "js.test", "js#test", "js task", "1", true])
		expect(problems(`[setup.a]\nrun="x"\ndev_shell=${JSON.stringify(value)}`)).toEqual([
			expect.stringContaining("[setup.a] dev_shell:"),
		]);
	expect(problems('[tests.a]\ntier="pr"\nrun="x"\nnix=false\ndev_shell="default"')).toEqual([
		expect.stringContaining("[tests.a] dev_shell:"),
	]);
});

test("a Nix task's pass is cached unless another task runs after it or it says otherwise; never one without Nix", () => {
	const parsed = manifest(`
[tests.build]
tier = "pr"
run = "x"

[tests.test]
tier = "pr"
run = "x"
after = ["build"]
workspace = "cargo"

[tests.kept]
tier = "pr"
run = "x"
cache = true

[tests.host]
tier = "pr"
run = "x"
nix = false
os = ["linux"]
after = ["kept"]

[tests.interop]
tier = "nightly"
run = "x"

[tests.bench]
tier = "pr"
run = "x"
metrics = "out/bench.json"
`);
	expect(parsed.tasks.map(({ name, cache, workspace }) => ({ name, cache, workspace }))).toEqual([
		{ name: "build", cache: false, workspace: null },
		{ name: "test", cache: "remote", workspace: "cargo" },
		{ name: "kept", cache: "remote", workspace: null },
		{ name: "host", cache: false, workspace: null },
		// A reused pass would skip a live suite's rerun or fresh metrics.
		{ name: "interop", cache: false, workspace: null },
		{ name: "bench", cache: false, workspace: null },
	]);
	expect(
		problems('[tests.a]\ntier = "pr"\nrun = "x"\nnix = false\ncache = true\nenvironment = { QUEST_UNITS = "a" }\n'),
	).toEqual([
		"quest.toml: [tests.a] environment: quest test sets `QUEST_UNITS` itself",
		"quest.toml: [tests.a] cache: nothing pins the host's own tools, so its result cannot be reused; pin them with Nix or mise",
	]);
});

test("unit_inputs selects a workspace task and its consumers outside paths, respecting exclusions", () => {
	const task = '[tests.t]\ntier = "pr"\nrun = "test"\n';
	const js = `${task}paths = []\nworkspace = "js"\nexclude = ["schemas/old/"]\n`;
	const parsed = manifest(
		js +
			`
[tests.t.unit_inputs]
"@s/a" = ["schemas/**/*.json"]
[tests.consumer]
tier = "pr"
run = "check"
after = ["t"]
paths = []
`,
	);
	const picked = (path: string) =>
		pickTasks(parsed, {
			tier: "pr",
			only: null,
			tags: null,
			changed: [path],
			base: null,
			platform: "linux/aarch64",
		}).map(({ name }) => name);
	expect(picked("schemas/a.json")).toEqual(["t", "consumer"]);
	expect(picked("schemas/old/a.json")).toEqual([]);
	expect(picked("schemas/a.txt")).toEqual([]);
	expect(problems(`${task}unit_inputs = {}`)).toEqual([
		"quest.toml: [tests.t] unit_inputs: applies only to a task with `workspace`",
	]);
	expect(problems(`${js}unit_inputs = []`).join()).toContain("expected a table");
	expect(problems(`${js}unit_inputs.a = "schema"`).join()).toContain("expected a list of strings");
	expect(problems(`${js}unit_inputs.a = ["../schema"]`).join()).toContain("segment");
});

const UNITS = '[tests.t]\ntier = "pr"\nrun = "test"\nworkspace = "cargo"\npaths = ["src/"]\n';

test("unit_after takes task names by unit, on a workspace task alone", () => {
	const [first, , t] = manifest(
		`${pr("gen")}${pr("lint")}${UNITS}[tests.t.unit_after]\na = ["gen"]\n"@s/b" = ["gen"]\n`,
	).tasks;
	expect({ ...t!.unitAfter }).toEqual({ a: ["gen"], "@s/b": ["gen"] });
	expect(t!.after).toEqual([]);
	// A reused pass would leave what the units read unwritten.
	expect(first!.cache).toBe(false);
	expect(problems(`${pr("t")}unit_after = {}\n`)).toEqual([
		"quest.toml: [tests.t] unit_after: applies only to a task with `workspace`",
	]);
	expect(problems(`${UNITS}unit_after = ["gen"]\n`)).toEqual([
		"quest.toml: [tests.t] unit_after: expected a table of task names by unit name",
	]);
	expect(problems(`${UNITS}unit_after.a = "gen"\n`)).toEqual([
		"quest.toml: [tests.t] unit_after a: expected a list of strings",
	]);
	expect(problems(`${UNITS}unit_after.a = []\n`)).toEqual([
		"quest.toml: [tests.t] unit_after a: expected at least one task",
	]);
	expect(problems(`${pr("gen")}${UNITS}unit_after.a = ["gen", "gen"]\n`)).toEqual([
		"quest.toml: [tests.t] unit_after a: `gen` is listed twice",
	]);
});

test("unit_after entries follow the rules of after", () => {
	const refused = (producer: string, consumer = "") =>
		problems(`${producer}${UNITS}${consumer}unit_after.a = ["gen"]\n`);
	const at = "quest.toml: [tests.t] unit_after a:";
	expect(refused("")).toEqual([`${at} no test or setup step is named \`gen\``]);
	expect(refused('[tests.gen]\ntier = "gate"\nrun = "x"\n')).toEqual([
		`${at} \`gen\` is a gate test, which a pr run must not pull in`,
	]);
	expect(refused(pr("gen"), 'phase = "fast"\n')).toEqual([
		`${at} \`gen\` is a main-phase test, which a fast-phase test cannot run after`,
	]);
	const elsewhere = pr("gen", 'platforms = ["linux/x86_64"]');
	expect(refused(elsewhere, 'platforms = ["linux/aarch64"]\n')).toEqual([
		`${at} \`gen\` does not run on linux/aarch64`,
	]);
	expect(refused(`${elsewhere}outputs = ["out/"]\n`, 'platforms = ["linux/aarch64"]\n')).toEqual([]);
	expect(problems(`${pr("gen")}[setup.s]\nrun = "x"\nworkspace = "js"\nunit_after.a = ["gen"]\n`)).toEqual([
		"quest.toml: [setup.s] unit_after a: `gen` is a test; a setup step runs after only other setup steps",
	]);
	expect(refused(pr("gen", 'after = ["t"]'))).toEqual(["quest.toml: [tests.gen] after: cycle `gen` -> `t` -> `gen`"]);
	expect(problems(`${UNITS}unit_after.a = ["t"]\n`)).toEqual(["quest.toml: [tests.t] unit_after: cycle `t` -> `t`"]);
	const nightly = (name: string, extra = "") => `[tests.${name}]\ntier = "nightly"\nrun = "x"\n${extra}`;
	expect(
		problems(
			`${nightly("soak", "release_gate = false\n")}${nightly("mid", 'workspace = "js"\nunit_after.a = ["soak"]\n')}${nightly("end", 'after = ["mid"]\n')}`,
		),
	).toEqual([
		"quest.toml: [tests.mid] unit_after: runs after `soak`, which sets `release_gate = false`, so a release-gate run would pull it in",
		"quest.toml: [tests.end] after: runs after `soak`, which sets `release_gate = false`, through `mid`, so a release-gate run would pull it in",
	]);
});

test("tasks ordered only for some units cannot share a report, and a mise producer keeps passes local", () => {
	const report = 'junit = "out/junit.xml"\n';
	const consumer = (key: string) => `${pr("gen", report)}${UNITS}${report}${key}\n`;
	expect(problems(consumer('after = ["gen"]'))).toEqual([]);
	expect(problems(consumer('unit_after.a = ["gen"]'))).toEqual([
		"quest.toml: [tests.t] junit: `gen` may run at the same time and also writes `out/junit.xml`",
	]);
	const cache = (toolchain: string) =>
		manifest(`${pr("gen", `toolchain = "${toolchain}"`)}${UNITS}unit_after.a = ["gen"]\n`).tasks[1]!.cache;
	expect([cache("nix"), cache("mise")]).toEqual(["remote", "local"]);
});

test("planning counts every unit_after producer, while only after reaches every unit", () => {
	const text = `${pr("gen", 'paths = ["rt/"]')}${pr("all", 'paths = ["all/"]')}${UNITS}after = ["all"]\nexclude = ["rt/doc"]\nunit_after.a = ["gen"]\n${pr("late", 'after = ["t"]\npaths = []')}`;
	const parsed = manifest(text);
	const [, , t] = parsed.tasks;
	const selection = { tier: "pr", only: null, tags: null, base: null, platform: "linux/aarch64" } as const;
	const names = (changed: string[]) => pickTasks(parsed, { ...selection, changed }).map(({ name }) => name);
	expect(names(["src/a"])).toEqual(["all", "gen", "t", "late"]);
	expect(names(["rt/x"])).toEqual(["gen", "all", "t", "late"]);
	expect([...chosenTasks(parsed, { ...selection, changed: ["src/a"] })]).toEqual(["t", "late"]);
	expect(() => pickTasks(parsed, { ...selection, changed: ["src/a"], skip: ["gen"] })).toThrow(
		"cannot skip gen: t runs after it",
	);

	const reached = reachedPaths(parsed.tasks, ["rt/x", "rt/doc", "all/x"], []);
	expect([...reached.all(t!)]).toEqual(["all/x", "rt/x"]);
	expect([...reached.viaProducers(t!)]).toEqual(["all/x"]);
	expect([...reached.viaProducers(t!, ["gen"])]).toEqual(["rt/x"]);

	const redeclared = (from: string, to: string) => {
		const { all, whole } = redeclaredTasks(manifest(text.replace(from, to)), ["quest.toml"], parsed)!;
		return { all: [...all].sort(), whole: [...whole].sort() };
	};
	expect(redeclared('paths = ["rt/"]', 'paths = ["rt2/"]')).toEqual({
		all: ["gen", "late", "t"],
		whole: ["gen", "late"],
	});
	expect(redeclared('unit_after.a = ["gen"]', 'unit_after.b = ["gen"]')).toEqual({
		all: ["late", "t"],
		whole: ["late", "t"],
	});
});

test("workspace commands reject explicit whole-workspace flags unless they reference the selection", () => {
	const check = (workspace: string, run: string) =>
		problems(`[tests.t]\ntier = "pr"\nworkspace = "${workspace}"\nrun = ${JSON.stringify(run)}\n`);
	for (const run of [
		"cargo test --workspace",
		"cd rs && cargo nextest run --all;",
		"cargo check --all $QUEST_BUN_FILTERS",
		"# $QUEST_CARGO_PACKAGES\ncargo test --workspace",
		"cargo test --all # $QUEST_UNITS",
		"timeout -k 2s 30s cargo test --workspace",
		"flock -n build.lock cargo check --all",
		"nice -n 10 cargo test --all",
		"env -u RUSTFLAGS cargo test --workspace",
	])
		expect(check("cargo", run), run).toEqual([expect.stringContaining("[tests.t] run: selects the whole workspace")]);
	for (const flag of ["--filter='*'", '--filter="*"', "--filter=*", "-F=*", "--workspaces"])
		expect(check("js", `bun run ${flag} test`), flag).toEqual([
			expect.stringContaining("[tests.t] run: selects the whole workspace"),
		]);
	for (const run of [
		"bun run --filter '*' test",
		"bun run -F '*' test",
		"bun run --workspaces quest",
		"bun run --filter='*' quest check",
		"env -u CI timeout 5 nice flock -w 2 a.lock bun -F='*' test # $QUEST_UNITS",
	])
		expect(check("js", run), run).toEqual([expect.stringContaining("[tests.t] run: selects the whole workspace")]);
	expect(check("js", "bun run --filter web test -- '*'")).toEqual([]);
	// What follows the script's name is the script's own.
	expect(check("js", "bun run quest --workspaces")).toEqual([]);
	for (const run of [
		"bash scripts/nextest.sh",
		"cargo test --all-features --all-targets",
		"cargo test -- --all",
		"timeout 5 cargo test -- --workspace",
		"nice env -u CI bash scripts/test.sh --all",
		"echo '#' && cargo test --all $QUEST_UNITS",
		"cargo test --workspace $QUEST_CARGO_PACKAGES",
		`cargo test --all \${QUEST_UNITS}`,
		"git fetch --all && bash scripts/nextest.sh # cargo test --workspace",
	])
		expect(check("cargo", run), run).toEqual([]);
	for (const run of [
		"bash scripts/test.sh",
		"bun run --filter='@org/*' test",
		`bun run --workspaces \${QUEST_BUN_FILTERS} test`,
		"bun run --filter=* test $QUEST_UNITS",
	])
		expect(check("js", run), run).toEqual([]);
});

test("empty paths select only explicit inputs and their consumers", () => {
	const parsed = manifest(
		pr("source", 'paths = []\ninputs = ["input"]') + pr("consumer", 'paths = []\nafter = ["source"]'),
	);
	const picked = (path: string) =>
		pickTasks(parsed, {
			tier: "pr",
			only: null,
			tags: null,
			changed: [path],
			base: null,
			platform: "linux/aarch64",
		}).map(({ name }) => name);
	expect(picked("input")).toEqual(["source", "consumer"]);
	expect(picked("other")).toEqual([]);
});

test("path lists must select files and literal inputs must survive the task's exclusions", () => {
	expect(problems(pr("a", "paths = []"))).toEqual([expect.stringContaining("[tests.a] paths: selects no files")]);
	expect(problems(pr("a", 'paths = []\nworkspace = "js"'))).toEqual([]);
	expect(problems(pr("a", 'paths = []\nworkspace = "js"\nunit_inputs.b = []'))).toEqual([
		"quest.toml: [tests.a] unit_inputs b: expected at least one pattern",
	]);
	expect(problems(pr("a", 'paths = ["src/a.ts"]\ninputs = ["docs/a.md"]\nexclude = ["src/", "**/*.md"]'))).toEqual([
		"quest.toml: [tests.a] paths: `src/a.ts` is excluded by `src/`",
		"quest.toml: [tests.a] inputs: `docs/a.md` is excluded by `**/*.md`",
	]);
	expect(problems(pr("a", 'paths = ["src/**/*.ts"]\nexclude = ["src/test/"]'))).toEqual([]);
});

test("pass cannot be overridden by environment or used on a host task", () => {
	expect(problems(pr("a", 'pass = ["Mode"]\nenvironment.MODE = "fixed"'))).toEqual([
		"quest.toml: [tests.a] pass: `Mode` is also set by `environment`",
	]);
	expect(problems(pr("a", 'nix = false\npass = ["MODE"]'))).toEqual([
		"quest.toml: [tests.a] pass: host tasks already receive the caller's environment",
	]);
	const setup = '[setup.gen]\nrun = "gen"\npass = ["MODE"]\n';
	expect(problems(setup)).toEqual([]);
	expect(problems(`${setup}toolchain = "host"`)).toEqual([
		"quest.toml: [setup.gen] pass: host tasks already receive the caller's environment",
	]);
});

test("a workspace test runs its selected units at once, so per-unit metrics are refused", () => {
	expect(
		manifest(
			'[tests.t]\ntier = "pr"\nrun = "bash scripts/test-crates.sh"\nworkspace = "cargo"\nexclude_units = ["*-fuzz"]\n',
		).tasks[0],
	).toMatchObject({ workspace: "cargo", excludeUnits: ["*-fuzz"] });
	expect(
		problems(
			'[tests.a]\ntier = "pr"\nrun = "cargo nextest run $QUEST_CARGO_PACKAGES"\nworkspace = "cargo"\nmetrics = "m.json"\n',
		),
	).toEqual([
		"quest.toml: [tests.a] metrics: a workspace task runs many units at once, so no metrics file can be one unit's",
	]);
	expect(problems('[tests.a]\ntier = "pr"\nrun = "x"\nexclude_units = ["a b"]\n')).toEqual([
		"quest.toml: [tests.a] exclude_units: `a b`: expected a unit name, with `*` and `?` wildcards",
		"quest.toml: [tests.a] exclude_units: applies only to a task with `workspace`",
	]);
	expect(problems('[tests.a]\ntier = "pr"\nrun = "x"\nworkspace = "go"\n')).toEqual([
		'quest.toml: [tests.a] workspace: expected "cargo" or "js"',
	]);
	const js = manifest(
		'[tests.t]\ntier = "pr"\nrun = "bun run $QUEST_BUN_FILTERS test"\nworkspace = "js"\npaths = ["packages/"]\nexclude_units = ["@kixel-ai/*"]\n',
	);
	expect(js.tasks[0]).toMatchObject({ workspace: "js", excludeUnits: ["@kixel-ai/*"] });
	// The lockfile and root manifest pick a JS workspace task though its paths leave them out; its units' digests
	// then tell which changed.
	const picked = (changed: string[]) =>
		pickTasks(js, { tier: "pr", only: null, tags: null, changed, base: null, platform: "linux/aarch64" }).map(
			({ name }) => name,
		);
	expect(picked(["bun.lock"])).toEqual(["t"]);
	expect(picked(["package.json"])).toEqual(["t"]);
	expect(picked(["Cargo.lock"])).toEqual([]);
	expect(
		problems('[tests.a]\ntier = "pr"\nrun = "x"\nnix = false\nenvironment = { QUEST_BUN_FILTERS = "a" }\n'),
	).toEqual(["quest.toml: [tests.a] environment: quest test sets `QUEST_BUN_FILTERS` itself"]);
	expect(unitMatches("@kixel-ai/*", "@kixel-ai/quest-core")).toBe(true);
	expect(unitMatches("*-fuzz", "moq-fuzz")).toBe(true);
	expect(unitMatches("*-fuzz", "moq-fuzzy")).toBe(false);
	expect(unitMatches("moq.?", "moq-a")).toBe(false);
});

test("ci = false strips CI per task or by [repo] default, and refuses a task that also asks for it", () => {
	const ci = (text: string) => manifest(text).tasks.map((task) => [task.name, task.ci]);
	const tasks = '[tests.a]\ntier = "pr"\nrun = "a"\n[tests.b]\ntier = "pr"\nrun = "b"\nci = false\n';
	expect(ci(tasks)).toEqual([
		["a", true],
		["b", false],
	]);
	expect(ci(`[repo]\nci = false\n${tasks.replace("ci = false", "ci = true")}`)).toEqual([
		["a", false],
		["b", true],
	]);
	// A task keeping CI over the repository's default may name it.
	expect(ci('[repo]\nci = false\n[tests.a]\ntier = "pr"\nrun = "a"\nci = true\npass = ["CI"]\n')).toEqual([
		["a", true],
	]);
	expect(problems('[repo]\nci = "no"\n')).toEqual(["quest.toml: [repo] ci: expected true or false"]);
	expect(problems('[tests.a]\ntier = "pr"\nrun = "a"\nci = 0\n')).toEqual([
		"quest.toml: [tests.a] ci: expected true or false",
	]);
	expect(
		problems('[tests.a]\ntier = "pr"\nrun = "a"\nci = false\npass = ["CI"]\nenvironment = { CI = "1" }\n'),
	).toEqual([
		"quest.toml: [tests.a] pass: names `CI`, which `ci = false` strips",
		"quest.toml: [tests.a] environment: sets `CI`, which `ci = false` strips",
		"quest.toml: [tests.a] pass: `CI` is also set by `environment`",
	]);
	expect(problems('[repo]\nci = false\n[setup.a]\nrun = "a"\npass = ["CI"]\n')).toEqual([
		"quest.toml: [setup.a] pass: names `CI`, which `[repo] ci = false` strips; set `ci = true` here to keep it",
	]);
});

test("an empty manifest has the default repo and no tasks", () => {
	expect(manifest("")).toEqual({
		repo: {
			platforms: ["linux/aarch64", "linux/x86_64", "macos/aarch64", "windows/x86_64", "windows/aarch64"],
			primary: "linux/aarch64",
			include: [],
			merge: "main",
			stable: "stable",
			cache: [],
			taskCache: null,
			invalidateAll: [],
			shell: [],
			shellEnvCache: true,
			ci: true,
			autoMerge: true,
			decisions: "maintainer",
			review: "sized",
			conventionalTitles: null,
			toolchain: "nix",
		},
		tasks: [],
		fmt: null,
		land: { generated: null, pruneEmptyEpics: true, landingChecks: [] },
		gate: { requireMemory: false },
	});
	expect(manifest("[repo]\nshell_env_cache = false\n").repo.shellEnvCache).toBe(false);
	expect(problems('[repo]\nshell_env_cache = "no"\n')).toEqual([
		"quest.toml: [repo] shell_env_cache: expected true or false",
	]);
});

test("invalid TOML is a problem that says why", () => {
	expect(problems("[repo]\nmerge = \n")).toEqual([
		"quest.toml: Missing value after '='; values must be on the same line",
	]);
	expect(problems(`a = ${"{b=".repeat(500_000)}1${"}".repeat(500_000)}`)).toEqual([
		"quest.toml: Tables or arrays are nested too deep",
	]);
});

test("a date is not a table", () => {
	expect(problems("fmt = 2026-01-01\n")).toEqual(["quest.toml: [fmt]: expected a table"]);
	expect(problems("land = 2026-01-01T00:00:00Z\n")).toEqual(["quest.toml: [land]: expected a table"]);
});

test("every malformed key and value is reported at once", () => {
	expect(
		problems(`
typo = 1
[repo]
merge = ""
branch = "main"
invalidate_all = ["/abs"]

[tests."bad name"]
tier = "pr"
run = "x"

[tests.a]
tier = "monthly"
run = ""
paths = "src/"
os = ["linux", "linux", "beos"]
nix = "yes"
environment = { QUEST_BASE = "x", "1X" = "y", N = 1 }
pass = ["QUEST_TIER", "A-B"]
junit = "out/*.xml"
metrics = "../metrics.json"
runs = "x"

[tests.b]
after = ["a"]
`),
	).toEqual([
		"quest.toml: top level: unknown key `typo`",
		"quest.toml: [repo]: unknown key `branch`",
		"quest.toml: [repo] merge: expected a non-empty string",
		"quest.toml: [repo] invalidate_all: `/abs`: it starts with /, but a pattern is a path from the repository root",
		"quest.toml: [tests.bad name]: a task name holds only letters, digits, `_`, and `-`",
		"quest.toml: [tests.a]: unknown key `runs`",
		"quest.toml: [tests.a] tier: expected one of pr, gate, nightly, release-gate, weekly",
		"quest.toml: [tests.a] run: expected a non-empty string",
		"quest.toml: [tests.a] nix: expected true or false",
		"quest.toml: [tests.a] os: `beos`: expected one of linux, macos, windows",
		"quest.toml: [tests.a] os: `linux` is listed twice",
		"quest.toml: [tests.a] environment: quest test sets `QUEST_BASE` itself",
		"quest.toml: [tests.a] environment: `1X` is not a variable name",
		"quest.toml: [tests.a] environment: `N` is not a string",
		"quest.toml: [tests.a] paths: expected a list of strings",
		"quest.toml: [tests.a] pass: `QUEST_TIER`: quest test sets `QUEST_TIER` itself",
		"quest.toml: [tests.a] pass: `A-B`: is not a variable name",
		"quest.toml: [tests.a] junit: expected a file path, not a pattern",
		"quest.toml: [tests.a] metrics: it has an empty, `.`, or `..` segment",
		"quest.toml: [tests.b]: missing `tier`",
		"quest.toml: [tests.b]: missing `run`",
		"quest.toml: [tests.b] after: `a` does not run on macos/aarch64",
	]);
});

test("a Nix task cannot run on Windows", () => {
	expect(problems(`[tests.a]\ntier = "pr"\nrun = "x"\nos = ["windows"]\n`)).toEqual([
		"quest.toml: [tests.a] os: Nix does not run on windows; set `nix = false` for a task that runs there",
	]);
	expect(problems(`[tests.a]\ntier = "pr"\nrun = "x"\nos = ["windows"]\nnix = false\n`)).toEqual([]);
});

test("after names a declared task of the same or an earlier tier that runs wherever the task does, without a cycle", () => {
	const task = (name: string, tier: string, after: string[], extra = "") =>
		`[tests.${name}]\ntier = "${tier}"\nrun = "x"\nafter = ${JSON.stringify(after)}\n${extra}`;
	expect(
		problems(
			[
				task("a", "pr", ["missing"]),
				task("b", "pr", ["c"]),
				task("c", "nightly", []),
				task("d", "pr", ["e"]),
				task("e", "pr", [], 'os = ["linux"]\n'),
				task("f", "pr", ["g"]),
				task("g", "pr", ["f"]),
				task("h", "pr", ["h"]),
			].join("\n"),
		),
	).toEqual([
		"quest.toml: [tests.a] after: no test or setup step is named `missing`",
		"quest.toml: [tests.b] after: `c` is a nightly test, which a pr run must not pull in",
		"quest.toml: [tests.d] after: `e` does not run on macos/aarch64",
		"quest.toml: [tests.f] after: cycle `f` -> `g` -> `f`",
		"quest.toml: [tests.h] after: cycle `h` -> `h`",
	]);
});

test("two tasks declare the same report file, without case, only when one runs after the other", () => {
	const reports = (after: string) =>
		problems(
			`[tests.a]\ntier = "pr"\nrun = "x"\njunit = "out.xml"\n` +
				`[tests.b]\ntier = "pr"\nrun = "x"\nafter = ${after}\n` +
				`[tests.c]\ntier = "pr"\nrun = "x"\nafter = ["b"]\nmetrics = "OUT.xml"\n`,
		);
	expect(reports("[]")).toEqual([
		"quest.toml: [tests.c] metrics: `a` may run at the same time and also writes `out.xml`",
	]);
	// c runs after b, which runs after a.
	expect(reports('["a"]')).toEqual([]);
	expect(problems(`[tests.a]\ntier = "pr"\nrun = "x"\njunit = "out"\nmetrics = "out"\n`)).toEqual([
		"quest.toml: [tests.a] metrics: is also the task's junit report",
	]);
});

const tasks = `
[repo]
invalidate_all = ["flake.lock"]

[tests.build]
tier = "pr"
run = "build"
paths = ["src/"]

[tests.test]
tier = "pr"
run = "test"
after = ["build"]
paths = ["src/", "test/"]
exclude = ["src/**/*.md"]
inputs = ["fixtures/"]

[tests.lint]
tier = "pr"
run = "lint"

[tests.docs]
tier = "pr"
run = "docs"
paths = ["docs/"]

[tests.e2e]
tier = "gate"
run = "e2e"
after = ["build"]
paths = ["e2e/"]
os = ["linux"]

[tests.bench]
tier = "nightly"
run = "bench"
`;

const pick = (overrides: Partial<TaskPick>): string[] =>
	pickTasks(manifest(tasks), {
		tier: "pr",
		only: null,
		tags: null,
		changed: [],
		base: null,
		platform: "linux/aarch64",
		...overrides,
	}).map((task) => task.name);

test("a change picks the tasks whose paths or inputs it touches and none it only excludes", () => {
	expect(pick({ changed: [] })).toEqual([]);
	// A task without paths, lint, takes any change.
	expect(pick({ changed: ["README.md"] })).toEqual(["lint"]);
	// test runs after build, which a pick of test runs too.
	expect(pick({ changed: ["test/a.ts"] })).toEqual(["build", "test", "lint"]);
	expect(pick({ changed: ["fixtures/x.json"] })).toEqual(["build", "test", "lint"]);
	expect(pick({ changed: ["src/a.ts"] })).toEqual(["build", "test", "lint"]);
	// test excludes src's Markdown, which build still reads.
	expect(pick({ changed: ["src/notes.md"] })).toEqual(["build", "lint"]);
});

test("only paths that affect a producer and survive each consumer's exclusions travel down a chain", () => {
	const chain = manifest(`
[tests.verify]
tier = "gate"
run = "verify"
after = ["bundle"]
paths = ["test/"]
exclude = ["src/**/*.md"]

[tests.bundle]
tier = "gate"
run = "bundle"
after = ["build"]
paths = ["bundle/"]
exclude = ["src/private/"]

[tests.build]
tier = "pr"
run = "build"
paths = ["src/"]
inputs = ["schema/"]

[tests.sibling]
tier = "gate"
run = "sibling"
after = ["build"]
paths = ["sibling/"]
`);
	const selected = (changed: string[]) =>
		pickTasks(chain, { tier: "gate", only: null, tags: null, changed, base: null, platform: "linux/aarch64" }).map(
			(task) => task.name,
		);
	expect(selected(["schema/config.json"])).toEqual(["build", "bundle", "verify", "sibling"]);
	expect(selected(["README.md"])).toEqual([]);
	expect(selected(["test/verify.ts"])).toEqual(["build", "bundle", "verify"]);
	expect(selected(["src/private/key.ts", "README.md"])).toEqual(["build", "sibling"]);
	expect(selected(["src/notes.md", "src/private/key.ts", "README.md"])).toEqual(["build", "bundle", "sibling"]);
});

test("a run of a tier also runs the tiers before it", () => {
	expect(pick({ tier: "gate", changed: ["src/a.ts"] })).toEqual(["build", "test", "lint", "e2e"]);
	expect(pick({ tier: "nightly", changed: null })).toEqual(["build", "test", "lint", "docs", "e2e", "bench"]);
	expect(pick({ tier: "release-gate", changed: null })).toEqual(["build", "test", "lint", "docs", "e2e", "bench"]);
});

test("an unknown tier or table is refused", () => {
	expect(problems('[tests.a]\ntier = "release"\nrun = "x"\n')).toEqual([
		"quest.toml: [tests.a] tier: expected one of pr, gate, nightly, release-gate, weekly",
	]);
	expect(problems('[tasks.a]\ntier = "pr"\nrun = "x"\n')).toEqual(["quest.toml: top level: unknown key `tasks`"]);
});

test("a change to [repo], to a manifest with no valid base, or to an invalidate_all path picks every task", () => {
	const every = ["build", "test", "lint", "docs"];
	expect(pick({ changed: ["quest.toml"] })).toEqual(every);
	expect(pick({ changed: ["flake.lock"], base: manifest(tasks) })).toEqual(every);
	const other = manifest(tasks);
	other.repo.merge = "trunk";
	expect(pick({ changed: ["quest.toml"], base: other })).toEqual(every);
});

const graph = `
[tests.verify]
tier = "pr"
run = "verify"
after = ["bundle"]
paths = ["test/"]
exclude = ["quest.toml"]

[tests.bundle]
tier = "pr"
run = "bundle"
after = ["install"]
paths = ["src/"]

[tests.lint]
tier = "pr"
run = "lint"
paths = ["src/"]
environment = { A = "1", B = "2" }

[tests.tree]
tier = "pr"
run = "tree"
paths = ["quest.toml"]

[setup.install]
run = "install"
inputs = ["bun.lock"]
`;

test.each<[string, (base: string) => string, string[]]>([
	["a comment", (text) => `# A comment.\n${text}`, []],
	["the order of a table's keys", (text) => text.replace('A = "1", B = "2"', 'B = "2", A = "1"'), []],
	["the [land] table", (text) => `${text}[land]\nprune_empty_epics = false\n`, []],
	["one test", (text) => text.replace('run = "lint"', 'run = "lint --all"'), ["lint"]],
	["one test's paths", (text) => text.replace('paths = ["test/"]', "paths = []"), ["install", "bundle", "verify"]],
	["a producer", (text) => text.replace('run = "bundle"', 'run = "x"'), ["install", "bundle", "verify"]],
	["a setup step", (text) => text.replace('run = "install"', 'run = "x"'), ["install", "bundle", "verify"]],
	["a new test", (text) => text.replace(/\[tests\.lint\][^{]*\{.*\}\n/, ""), ["lint"]],
	["a deleted test", (text) => `${text}[tests.gone]\ntier = "pr"\nrun = "gone"\npaths = ["gone/"]\n`, []],
	["a renamed test", (text) => text.replace("[tests.lint]", "[tests.format]"), ["lint"]],
	[
		"a deleted producer",
		(text) => text.replace('"install"]', '"install", "gen"]').concat('[setup.gen]\nrun = "gen"\n'),
		["install", "bundle", "verify"],
	],
])("a manifest that differs from its base by %s picks only the tasks that reaches", (_, edit, expected) => {
	const picked = pickTasks(manifest(graph), {
		tier: "pr",
		only: null,
		tags: null,
		changed: ["quest.toml"],
		base: manifest(edit(graph)),
		platform: "linux/aarch64",
	}).map((task) => task.name);
	// tree reads the manifest, so any change to it picks it.
	expect(picked.sort()).toEqual([...expected, "tree"].sort());
});

test("a change to the flake or a [repo] shell path picks every Nix task and what runs after it", () => {
	const shelled = `
[repo]
shell = ["nix/"]

[tests.check]
tier = "pr"
run = "check"
paths = ["src/"]
exclude = ["flake.nix", "nix/"]

[tests.host]
tier = "pr"
run = "host"
nix = false
paths = ["src/"]

[tests.generated]
tier = "pr"
run = "generated"
nix = false
os = ["linux"]
paths = ["src/"]
after = ["gen"]

[setup.gen]
run = "gen"
inputs = ["schema/"]
`;
	const selected = (changed: string[]) =>
		pickTasks(manifest(shelled), {
			tier: "pr",
			only: null,
			tags: null,
			changed,
			base: null,
			platform: "linux/aarch64",
		}).map((task) => task.name);
	// A Nix task's exclusions never hide the shell it runs in; a task without Nix reads it only through a Nix step.
	for (const path of ["flake.nix", "flake.lock", "nix/shell.nix"])
		expect(selected([path]), path).toEqual(["check", "gen", "generated"]);
	expect(selected(["other/flake.nix"])).toEqual([]);
	expect(selected(["package.json", "Cargo.toml", "pyproject.toml", "rust-toolchain.toml", ".github/test"])).toEqual([]);
	expect(selected(["src/a"])).toEqual(["check", "host", "gen", "generated"]);
});

test("a task runs only for the operating systems it lists", () => {
	expect(pick({ tier: "gate", changed: null, platform: "macos/aarch64" })).toEqual(["build", "test", "lint", "docs"]);
	expect(pick({ tier: "gate", changed: ["src/a.ts"], platform: "macos/aarch64" })).toEqual(["build", "test", "lint"]);
	expect(pick({ tier: "gate", changed: null, platform: "windows/x86_64" })).toEqual([]);
});

test("tags keep only the picked tests carrying any of them, before adding what they run after", () => {
	const tagged = manifest(`
[tests.lint]
tier = "pr"
tags = ["check"]
run = "lint"
paths = ["src/"]

[tests.unit]
tier = "pr"
tags = ["test", "slow"]
run = "unit"
after = ["build"]
paths = ["src/"]

[tests.build]
tier = "pr"
run = "build"
paths = ["build/"]

[tests.e2e]
tier = "gate"
tags = ["test"]
run = "e2e"
`);
	const picked = (over: Partial<TaskPick>) =>
		pickTasks(tagged, {
			tier: "pr",
			only: null,
			tags: null,
			changed: ["src/a"],
			base: null,
			platform: "linux/aarch64",
			...over,
		}).map((task) => task.name);
	expect(picked({})).toEqual(["lint", "build", "unit"]);
	expect(picked({ tags: ["check"] })).toEqual(["lint"]);
	// The untagged build still runs, as unit's prerequisite.
	expect(picked({ tags: ["test"] })).toEqual(["build", "unit"]);
	expect(picked({ tags: ["check", "slow"] })).toEqual(["lint", "build", "unit"]);
	expect(picked({ tier: "gate", tags: ["test"] })).toEqual(["build", "unit", "e2e"]);
	expect(picked({ tags: ["test"], only: ["lint", "e2e"] })).toEqual(["e2e"]);
	expect(() => picked({ tags: ["chek"] })).toThrow("quest.toml: no test is tagged chek");
});

test("skip drops a task and what only it needed, failing on a name it cannot honor", () => {
	const skippable = manifest(`
[setup.gen]
run = "gen"

[tests.build]
tier = "pr"
run = "build"
after = ["gen"]

[tests.unit]
tier = "pr"
run = "unit"
after = ["build"]

[tests.lint]
tier = "pr"
run = "lint"
paths = ["src/"]
`);
	const picked = (skip: string[], over: Partial<TaskPick> = {}) =>
		pickTasks(skippable, {
			tier: "pr",
			only: null,
			skip,
			tags: null,
			changed: null,
			base: null,
			platform: "linux/aarch64",
			...over,
		}).map((task) => task.name);
	expect(picked([])).toEqual(["gen", "build", "unit", "lint"]);
	expect(picked(["lint"])).toEqual(["gen", "build", "unit"]);
	expect(picked(["unit"])).toEqual(["gen", "build", "lint"]);
	expect(picked(["gen", "build", "unit"])).toEqual(["lint"]);
	expect(picked(["lint"], { changed: ["src/a"] })).toEqual(["gen", "build", "unit"]);
	expect(picked(["gen"], { only: ["lint"] })).toEqual(["lint"]);
	expect(() => picked(["build"])).toThrow("cannot skip build: unit runs after it");
	// Through a test between them too.
	expect(() => picked(["gen"], { only: ["unit"] })).toThrow("cannot skip gen: build runs after it");
	expect(() => picked(["lint"], { only: ["lint"] })).toThrow("cannot both request and skip lint");
	expect(() => picked(["lnt"])).toThrow("quest.toml declares no test or setup step named lnt");
});

test("tags are a non-empty list of distinct labels on a test, never a setup step", () => {
	expect(
		problems(`
[tests.a]
tier = "pr"
run = "a"
tags = []

[tests.b]
tier = "pr"
run = "b"
tags = ["x", "x", "not a tag"]

[tests.c]
tier = "pr"
run = "c"
tags = "check"

[setup.d]
run = "d"
tags = ["check"]
`),
	).toEqual([
		"quest.toml: [tests.a] tags: expected at least one tag",
		"quest.toml: [tests.b] tags: `not a tag`: expected letters, digits, `_`, `.`, or `-`",
		"quest.toml: [tests.b] tags: `x` is listed twice",
		"quest.toml: [tests.c] tags: expected a list of strings",
		"quest.toml: [setup.d]: unknown key `tags`",
	]);
});

test("only runs the named tasks whatever their tier or the change, with what they run after", () => {
	expect(pick({ only: ["e2e", "bench"] })).toEqual(["build", "e2e", "bench"]);
	expect(pick({ tier: "gate", only: ["build"], changed: ["src/a.ts"] })).toEqual(["build"]);
	expect(() => pick({ only: ["nope"] })).toThrow("quest.toml declares no test or setup step named nope");
	expect(() => pick({ only: ["e2e"], platform: "macos/aarch64" })).toThrow(
		"task e2e runs only on linux/aarch64, linux/x86_64",
	);
});

const setups = `
[tests.check]
tier = "pr"
run = "check"
after = ["types"]
paths = ["src/"]
exclude = ["schema/private/"]

[tests.unit]
tier = "gate"
run = "unit"
after = ["assets"]
paths = ["test/"]

[tests.lint]
tier = "pr"
run = "lint"
paths = ["lint/"]

[setup.types]
run = "types"
after = ["assets"]
inputs = ["schema/", "wrangler.jsonc"]
exclude = ["schema/README.md"]

[setup.assets]
run = "assets"
inputs = ["assets/"]
`;

test("a setup step takes no tier, paths, or cache and is never cached", () => {
	const parsed = manifest(setups);
	expect(parsed.tasks.map(({ name, kind, tier, paths, cache }) => ({ name, kind, tier, paths, cache }))).toEqual([
		{ name: "check", kind: "test", tier: "pr", paths: ["src/"], cache: "remote" },
		{ name: "unit", kind: "test", tier: "gate", paths: ["test/"], cache: "remote" },
		{ name: "lint", kind: "test", tier: "pr", paths: ["lint/"], cache: "remote" },
		{ name: "types", kind: "setup", tier: null, paths: [], cache: false },
		{ name: "assets", kind: "setup", tier: null, paths: [], cache: false },
	]);
	expect(problems('[setup.a]\ntier = "pr"\npaths = ["src/"]\ncache = true\nrun = "x"\n')).toEqual([
		"quest.toml: [setup.a]: unknown key `tier`",
		"quest.toml: [setup.a]: unknown key `paths`",
		"quest.toml: [setup.a]: unknown key `cache`",
	]);
});

test("tests and setup steps share one name space, and a setup step runs after only setup steps", () => {
	expect(problems('[tests.a]\ntier = "pr"\nrun = "x"\n[setup.a]\nrun = "y"\n')).toEqual([
		"quest.toml: [setup.a]: [tests.a] has the same name; a setup step needs its own",
	]);
	expect(problems('[tests.a]\ntier = "pr"\nrun = "x"\n[setup.b]\nrun = "y"\nafter = ["a"]\n')).toEqual([
		"quest.toml: [setup.b] after: `a` is a test; a setup step runs after only other setup steps",
	]);
	expect(problems('[setup.b]\nrun = "y"\nafter = ["b"]\n')).toEqual(["quest.toml: [setup.b] after: cycle `b` -> `b`"]);
});

test("a setup step runs only for the tests after it, and its inputs select only them", () => {
	const selected = (changed: string[] | null, tier: TaskPick["tier"] = "pr") =>
		pickTasks(manifest(setups), { tier, only: null, tags: null, changed, base: null, platform: "linux/aarch64" }).map(
			(task) => task.name,
		);
	// types runs after assets, so check, which runs after types, inherits both steps' inputs; unit is a gate test.
	expect(selected(["assets/logo.svg"])).toEqual(["assets", "types", "check"]);
	expect(selected(["assets/logo.svg"], "gate")).toEqual(["assets", "types", "check", "unit"]);
	// A step's input reaches no test that does not run after it.
	expect(selected(["schema/a.json"], "gate")).toEqual(["assets", "types", "check"]);
	expect(selected(["schema/a.json"])).toEqual(["assets", "types", "check"]);
	expect(selected(["wrangler.jsonc"], "gate")).toEqual(["assets", "types", "check"]);
	// The step's own exclusion and its consumer's both hold.
	expect(selected(["schema/README.md"])).toEqual([]);
	expect(selected(["schema/private/key.json"])).toEqual([]);
	// Every test of the tier, with the steps they run after, and no step on its own.
	expect(selected(null)).toEqual(["assets", "types", "check", "lint"]);
	expect(selected(["lint/a.ts"])).toEqual(["lint"]);
	// --only may name a step.
	expect(
		pickTasks(manifest(setups), {
			tier: "pr",
			only: ["types"],
			tags: null,
			changed: [],
			base: null,
			platform: "linux/aarch64",
		}).map((task) => task.name),
	).toEqual(["assets", "types"]);
});

test("[fmt] replaces treefmt with a script, its Nix, operating systems, and environment", () => {
	expect(manifest('[fmt]\nrun = "prettier --write ."\n').fmt).toEqual({
		run: "prettier --write .",
		toolchain: "nix",
		os: ["linux", "macos"],
		environment: {},
	});
	expect(manifest('[fmt]\nrun = "x"\nnix = false\nos = ["windows"]\nenvironment = { A = "1" }\n').fmt).toEqual({
		run: "x",
		toolchain: "host",
		os: ["windows"],
		environment: { A: "1" },
	});
	expect(problems('[fmt]\ntier = "pr"\n')).toEqual([
		"quest.toml: [fmt]: unknown key `tier`",
		"quest.toml: [fmt]: missing `run`",
	]);
	// quest fmt sets none of the variables quest test reserves.
	expect(manifest('[fmt]\nrun = "x"\nenvironment = { QUEST_TIER = "x" }\n').fmt?.environment).toEqual({
		QUEST_TIER: "x",
	});
	expect(problems("fmt = 1\n")).toEqual(["quest.toml: [fmt]: expected a table"]);
});

test("[repo] task_cache accepts public or private and rejects other values", () => {
	expect(manifest('[repo]\ntask_cache = "public"\n').repo.taskCache).toBe("public");
	expect(manifest('[repo]\ntask_cache = "private"\n').repo.taskCache).toBe("private");
	expect(problems('[repo]\ntask_cache = "internal"\n')).toEqual([
		'quest.toml: [repo] task_cache: expected "public" or "private"',
	]);
});

test("[repo] stable names the branch main promotes into", () => {
	expect(manifest('[repo]\nstable = "lts"\n').repo.stable).toBe("lts");
});

const tiers = manifest(`
[tests.lint]
tier = "pr"
run = "x"

[tests.e2e]
tier = "gate"
run = "x"

[tests.interop]
tier = "nightly"
run = "x"

[tests.soak]
tier = "nightly"
run = "x"
release_gate = false

[tests.package]
tier = "release-gate"
run = "x"

[tests.corpus]
tier = "weekly"
run = "x"

[tests.fuzz]
tier = "weekly"
run = "x"
after = ["corpus"]
`);

const byTier = (tier: TaskPick["tier"]) =>
	pickTasks(tiers, { tier, only: null, tags: null, changed: null, base: null, platform: "linux/aarch64" }).map(
		(task) => task.name,
	);

test("a weekly run runs only weekly tests, with what they run after, and no other tier's run includes them", () => {
	expect(byTier("pr")).toEqual(["lint"]);
	expect(byTier("gate")).toEqual(["lint", "e2e"]);
	expect(byTier("nightly")).toEqual(["lint", "e2e", "interop", "soak"]);
	expect(byTier("weekly")).toEqual(["corpus", "fuzz"]);
	// A weekly test runs after only weekly tests and setup steps, and no other test runs after a weekly one: either
	// would pull a test into a run its tier leaves out.
	expect(
		problems('[tests.b]\ntier = "gate"\nrun = "x"\n[tests.w]\ntier = "weekly"\nrun = "x"\nafter = ["b"]\n'),
	).toEqual(["quest.toml: [tests.w] after: `b` is a gate test, which a weekly run must not pull in"]);
	expect(
		problems('[tests.w]\ntier = "weekly"\nrun = "x"\n[tests.n]\ntier = "release-gate"\nrun = "x"\nafter = ["w"]\n'),
	).toEqual(["quest.toml: [tests.n] after: `w` is a weekly test, which a release-gate run must not pull in"]);
});

test("a release-gate run skips a signal-only nightly test, which no release-gating test may run after", () => {
	expect(byTier("release-gate")).toEqual(["lint", "e2e", "interop", "package"]);
	expect(tiers.tasks.map(({ name, releaseGate }) => ({ name, releaseGate }))).toEqual([
		{ name: "lint", releaseGate: true },
		{ name: "e2e", releaseGate: true },
		{ name: "interop", releaseGate: true },
		{ name: "soak", releaseGate: false },
		{ name: "package", releaseGate: true },
		{ name: "corpus", releaseGate: false },
		{ name: "fuzz", releaseGate: false },
	]);
	expect(
		problems(`
[tests.soak]
tier = "nightly"
run = "x"
release_gate = false

[tests.build]
tier = "nightly"
run = "x"
after = ["soak"]
release_gate = true

[tests.package]
tier = "release-gate"
run = "x"
after = ["build"]

[tests.chaos]
tier = "nightly"
run = "x"
after = ["soak"]
release_gate = false

[tests.gate]
tier = "gate"
run = "x"
release_gate = false

[tests.e2e]
tier = "gate"
run = "x"
after = ["soak"]

[setup.gen]
run = "x"
release_gate = false

[tests.bad]
tier = "nightly"
run = "x"
release_gate = "no"
`),
	).toEqual([
		"quest.toml: [tests.gate] release_gate: applies only to a nightly test: pr, gate, and release-gate tests always gate a release, and weekly tests never do",
		"quest.toml: [tests.bad] release_gate: expected true or false",
		"quest.toml: [setup.gen]: unknown key `release_gate`",
		"quest.toml: [tests.e2e] after: `soak` is a nightly test, which a gate run must not pull in",
		"quest.toml: [tests.build] after: runs after `soak`, which sets `release_gate = false`, so a release-gate run would pull it in",
		"quest.toml: [tests.package] after: runs after `soak`, which sets `release_gate = false`, through `build`, so a release-gate run would pull it in",
	]);
});

test("a deterministic nightly or release-gate test may reuse a pass, but a weekly test never does", () => {
	const parsed = manifest(`
[tests.interop]
tier = "nightly"
run = "x"

[tests.matrix]
tier = "nightly"
run = "x"
cache = true

[tests.package]
tier = "release-gate"
run = "x"

[tests.bench]
tier = "release-gate"
run = "x"
metrics = "out/bench.json"

[tests.fuzz]
tier = "weekly"
run = "x"
`);
	expect(parsed.tasks.map(({ name, cache }) => ({ name, cache }))).toEqual([
		{ name: "interop", cache: false },
		{ name: "matrix", cache: "remote" },
		{ name: "package", cache: "remote" },
		{ name: "bench", cache: false },
		{ name: "fuzz", cache: false },
	]);
	expect(problems('[tests.fuzz]\ntier = "weekly"\nrun = "x"\ncache = true\n')).toEqual([
		"quest.toml: [tests.fuzz] cache: a weekly test must run again on the same code, so its result cannot be reused",
	]);
});

test("regeneration triggers and explicit remote cache settings are checked across included manifests", () => {
	const root = '[repo]\ninclude = ["ci/quest.toml"]\n[land.generated]\npaths = ["out"]\ncommand = ["gen"]\n';
	const tasks = `${pr("rs", 'workspace = "cargo"')}${pr("lint")}[setup.gen]\nrun = "gen"\n`;
	expect(
		load({
			"quest.toml": `${root}on_failure_units = ["rs", "rs:crate", "lint", "check-hashes", "external:pkg"]`,
			"ci/quest.toml": tasks,
		}).ok,
	).toBe(true);
	expect(
		load({
			"quest.toml": `${root}on_failure_units = ["lintt", "gen", "lint:pkg", "rs:"]`,
			"ci/quest.toml": tasks + pr("shared", 'cache = "remote"'),
		}),
	).toEqual({
		ok: false,
		problems: [
			'ci/quest.toml: [tests.shared] cache: cache = "remote" requires [repo] task_cache = "public" or "private"',
			"quest.toml: [land.generated] on_failure_units: no test is named `lintt`. Did you mean `lint`?",
			"quest.toml: [land.generated] on_failure_units: no test is named `gen`",
			"quest.toml: [land.generated] on_failure_units: `lint:pkg` names a member but `lint` has no workspace",
			"quest.toml: [land.generated] on_failure_units: `rs:` needs a member name after the colon",
		],
	});
});

test("queue-only units still require valid separators and cannot be one typo from a test", () => {
	const triggers = (unit: string) =>
		`[land.generated]\npaths = ["out"]\ncommand = ["gen"]\non_failure_units = ["${unit}"]\n`;
	for (const unit of ["rs:a:b", "rs:", ":pkg", "rs: ", "lint ", "rs:a b"])
		expect(problems(triggers(unit)), unit).toHaveLength(1);
	for (const unit of ["lintt", "lnt", "link", "lnit:pkg"])
		expect(problems(pr("lint") + triggers(unit)), unit).toEqual([expect.stringContaining("Did you mean `lint`?")]);
	expect(problems(pr("lint") + pr("link") + triggers("link"))).toEqual([]);
	const hybrid = pr("js") + pr("js-check") + pr("test-1");
	for (const unit of ["rs", "rs:crate", "rs-check", "test-2", "test-12"])
		expect(problems(hybrid + triggers(unit)), unit).toEqual([]);
});

test("[land.generated] names exact paths and an argv, and every malformed one is refused", () => {
	expect(manifest("").land).toEqual({ generated: null, pruneEmptyEpics: true, landingChecks: [] });
	expect(
		manifest('[land.generated]\npaths = ["nix", "src/gen.rs"]\ncommand = ["nix", "run", ".#regen"]\n').land,
	).toEqual({
		generated: { paths: ["nix", "src/gen.rs"], command: ["nix", "run", ".#regen"], onFailureUnits: [] },
		pruneEmptyEpics: true,
		landingChecks: [],
	});
	// An empty argument is an argument; only the program must be named.
	expect(
		manifest('[land.generated]\npaths = ["nix"]\ncommand = ["sh", "-c", "x", ""]\n').land.generated?.command,
	).toEqual(["sh", "-c", "x", ""]);
	expect(
		manifest(
			pr("test", 'workspace = "js"') +
				pr("tsc") +
				'[land.generated]\npaths = ["nix"]\ncommand = ["sh"]\non_failure_units = ["test:packages/land", "tsc"]\n',
		).land.generated?.onFailureUnits,
	).toEqual(["test:packages/land", "tsc"]);
	expect(
		problems(
			'[land.generated]\npaths = ["nix/", "*.lock", "../x", "/abs", "a/.git/b", "nix", "nix/hashes", ""]\ncommand = []\nextra = 1\n',
		),
	).toEqual([
		"quest.toml: [land.generated]: unknown key `extra`",
		"quest.toml: [land.generated] paths: `nix/`: expected a file or directory path, not a pattern",
		"quest.toml: [land.generated] paths: `*.lock`: expected a file or directory path, not a pattern",
		"quest.toml: [land.generated] paths: `../x`: it has an empty, `.`, or `..` segment",
		"quest.toml: [land.generated] paths: `/abs`: it starts with /, but a pattern is a path from the repository root",
		"quest.toml: [land.generated] paths: `a/.git/b`: names Git's own metadata",
		"quest.toml: [land.generated] paths: ``: it is empty",
		"quest.toml: [land.generated] paths: `nix/hashes` lies under another listed path",
		"quest.toml: [land.generated] command: expected a non-empty list of strings, the command's argv",
	]);
	expect(
		problems('[land.generated]\npaths = ["nix"]\ncommand = ["sh"]\non_failure_units = ["", "tsc", "tsc"]\n'),
	).toEqual([
		"quest.toml: [land.generated] on_failure_units: ``: expected a non-empty string",
		"quest.toml: [land.generated] on_failure_units: `tsc` is listed twice",
	]);
	expect(problems("[land.generated]\n")).toEqual([
		"quest.toml: [land.generated]: missing `paths`",
		"quest.toml: [land.generated]: missing `command`",
	]);
	expect(problems('[land.generated]\npaths = []\ncommand = [" "]\n')).toEqual([
		"quest.toml: [land.generated] paths: names no path",
		"quest.toml: [land.generated] command: names no program",
	]);
	expect(problems("[land]\nother = 1\n")).toEqual(["quest.toml: [land]: unknown key `other`"]);
	expect(problems("land = 1\n")).toEqual(["quest.toml: [land]: expected a table"]);
});

test("[land.landing_checks] name a push workflow, its artifact, and the report in it, and every malformed one is refused", () => {
	expect(
		manifest(
			'[land.landing_checks.kuic]\nworkflow = "kuic-landing.yml"\nartifact = "kuic-landing"\nfile = "out/landing.json"\n\n[land.landing_checks.size]\nworkflow = "size.yaml"\nartifact = "size"\nfile = "size.json"\n',
		).land.landingChecks,
	).toEqual([
		{ name: "kuic", workflow: "kuic-landing.yml", artifact: "kuic-landing", file: "out/landing.json" },
		{ name: "size", workflow: "size.yaml", artifact: "size", file: "size.json" },
	]);
	expect(
		problems(
			'[land.landing_checks.Kuic_Check]\nworkflow = ".github/workflows/kuic.yml"\nartifact = "a/b"\nfile = "out/*.json"\nextra = 1\n',
		),
	).toEqual([
		"quest.toml: [land.landing_checks.Kuic_Check]: expected a lowercase kebab-case name",
		"quest.toml: [land.landing_checks.Kuic_Check]: unknown key `extra`",
		"quest.toml: [land.landing_checks.Kuic_Check] workflow: expected a workflow file name under .github/workflows/, such as `landing.yml`",
		"quest.toml: [land.landing_checks.Kuic_Check] artifact: is not a name an artifact can take",
		"quest.toml: [land.landing_checks.Kuic_Check] file: expected a file path, not a pattern",
	]);
	expect(problems("[land.landing_checks.kuic]\n")).toEqual([
		"quest.toml: [land.landing_checks.kuic]: missing `workflow`",
		"quest.toml: [land.landing_checks.kuic]: missing `artifact`",
		"quest.toml: [land.landing_checks.kuic]: missing `file`",
	]);
	expect(problems("[land]\nlanding_checks = 1\n")).toEqual([
		"quest.toml: [land.landing_checks]: expected a table of `[land.landing_checks.<name>]` tables",
	]);
	expect(problems("[land.landing_checks]\nkuic = 1\n")).toEqual([
		"quest.toml: [land.landing_checks.kuic]: expected a table",
	]);
});

test("[land] prune_empty_epics is a boolean, on unless set to false", () => {
	expect(manifest("[land]\nprune_empty_epics = true\n").land.pruneEmptyEpics).toBe(true);
	expect(manifest("[land]\nprune_empty_epics = false\n").land.pruneEmptyEpics).toBe(false);
	expect(problems('[land]\nprune_empty_epics = "yes"\n')).toEqual([
		"quest.toml: [land] prune_empty_epics: expected true or false",
	]);
});

test("a test's phase is main unless it sets fast, and a fast test runs after only fast tests and setup steps", () => {
	const parsed = manifest(`
[tests.format]
tier = "pr"
run = "x"
phase = "fast"
after = ["types"]

[tests.lint]
tier = "gate"
run = "x"
phase = "fast"
after = ["format"]

[tests.build]
tier = "gate"
run = "x"
after = ["lint"]

[setup.types]
run = "x"
`);
	expect(parsed.tasks.map(({ name, phase }) => ({ name, phase }))).toEqual([
		{ name: "format", phase: "fast" },
		{ name: "lint", phase: "fast" },
		{ name: "build", phase: "main" },
		{ name: "types", phase: null },
	]);
	expect(problems('[tests.a]\ntier = "pr"\nrun = "x"\nphase = "slow"\n')).toEqual([
		"quest.toml: [tests.a] phase: expected one of fast, main",
	]);
	expect(problems('[setup.a]\nrun = "x"\nphase = "fast"\n')).toEqual(["quest.toml: [setup.a]: unknown key `phase`"]);
	expect(
		problems('[tests.a]\ntier = "pr"\nrun = "x"\n[tests.b]\ntier = "pr"\nrun = "x"\nphase = "fast"\nafter = ["a"]\n'),
	).toEqual(["quest.toml: [tests.b] after: `a` is a main-phase test, which a fast-phase test cannot run after"]);
});

test("cpu_features opts a Nix task into keying on the host's CPU, and a task without Nix cannot", () => {
	const opted = manifest('[tests.a]\ntier = "pr"\nrun = "x"\ncpu_features = true\n[setup.b]\nrun = "x"\n');
	expect(opted.tasks.map(({ name, cpuFeatures }) => ({ name, cpuFeatures }))).toEqual([
		{ name: "a", cpuFeatures: true },
		{ name: "b", cpuFeatures: false },
	]);
	expect(problems('[tests.a]\ntier = "pr"\nrun = "x"\nnix = false\ncpu_features = true\n')).toEqual([
		"quest.toml: [tests.a] cpu_features: a host task has no digest to name the host's CPU features in",
	]);
	expect(problems('[tests.a]\ntier = "pr"\nrun = "x"\ncpu_features = "yes"\n')).toEqual([
		"quest.toml: [tests.a] cpu_features: expected true or false",
	]);
});

const optOut = (text: string | null) => autoMergeOptOut(() => (text === null ? null : { kind: "file", text }));
const delegates = (text: string | null) => orchestratorDecisions(() => (text === null ? null : { kind: "file", text }));

test("[repo] auto_merge = false opts a base out of landing without a pick, as does a manifest nothing can read", () => {
	expect(optOut(null)).toBeNull();
	expect(optOut('[repo]\nmerge = "main"\n')).toBeNull();
	expect(optOut("[repo]\nauto_merge = true\n")).toBeNull();
	expect(optOut("[repo]\nauto_merge = false\n")).toContain("auto_merge = false");
	expect(optOut("[repo\n")).not.toBeNull();
	expect(problems('[repo]\nauto_merge = "no"\n')).toHaveLength(1);
});

test("conventional titles follow the base's release-plz config unless quest.toml says, failing closed on what it cannot read", () => {
	const policy = (files: Record<string, string | null>) =>
		conventionalTitles((path) => {
			const text = files[path];
			return text === undefined ? null : text === null ? { kind: "link" } : { kind: "file", text };
		});
	const on = "[repo]\nconventional_titles = true\n";
	const off = "[repo]\nconventional_titles = false\n";
	expect(policy({})).toBeNull();
	expect(policy({ "quest.toml": '[repo]\nmerge = "main"\n' })).toBeNull();
	expect(policy({ "quest.toml": "" })).toBeNull();
	expect(policy({ "quest.toml": on })).toBe("[repo] conventional_titles in quest.toml");
	for (const config of ["release-plz.toml", ".release-plz.toml"]) {
		expect(policy({ [config]: "" })).toBe(config);
		expect(policy({ [config]: "", "quest.toml": '[tests.a]\ntier = "pr"\n' })).toBe(config);
		expect(policy({ [config]: "", "quest.toml": on })).toContain("quest.toml");
		expect(policy({ [config]: "", "quest.toml": off })).toBeNull();
	}
	expect(policy({ "crates/a/release-plz.toml": "" })).toBeNull();
	for (const invalid of [
		'[repo]\nconventional_titles = "no"\n',
		"[repo]\nconventional_titles = 0\n",
		"[repo\n",
		"repo = 1\n",
		null,
	])
		expect(policy({ "quest.toml": invalid })).toBe("the invalid [repo] conventional_titles in quest.toml");
	expect(manifest(on).repo.conventionalTitles).toBe(true);
	expect(manifest(off).repo.conventionalTitles).toBe(false);
	expect(manifest("").repo.conventionalTitles).toBeNull();
	expect(problems('[repo]\nconventional_titles = "no"\n')).toHaveLength(1);
});

test('[repo] decisions = "orchestrator" opts a base into orchestrator decisions, failing closed on missing or invalid manifests', () => {
	expect(delegates(null)).toBe(false);
	expect(delegates('[repo]\nmerge = "main"\n')).toBe(false);
	expect(delegates('[repo]\ndecisions = "maintainer"\n')).toBe(false);
	expect(delegates('[repo]\ndecisions = "orchestrator"\n')).toBe(true);
	expect(delegates("[repo\n")).toBe(false);
	expect(manifest('[repo]\ndecisions = "orchestrator"\n').repo.decisions).toBe("orchestrator");
	expect(problems('[repo]\ndecisions = "bot"\n')).toEqual([
		'quest.toml: [repo] decisions: expected "maintainer" or "orchestrator"',
	]);
});

test("[repo] review is sized unless guarded, and refuses anything else", () => {
	expect(manifest("").repo.review).toBe("sized");
	expect(manifest('[repo]\nreview = "sized"\n').repo.review).toBe("sized");
	expect(manifest('[repo]\nreview = "guarded"\n').repo.review).toBe("guarded");
	expect(problems('[repo]\nreview = "strict"\n')).toEqual(['quest.toml: [repo] review: expected "sized" or "guarded"']);
});

test("toolchain names what pins a task's tools, with nix as its shorthand and [repo] as its default", () => {
	const toolchains = (text: string) =>
		Object.fromEntries(manifest(text).tasks.map(({ name, toolchain }) => [name, toolchain]));
	const table = (name: string, extra: string) => `[tests.${name}]\ntier = "pr"\nrun = "x"\n${extra}\n`;
	const each = [
		table("unset", ""),
		table("mise", 'toolchain = "mise"'),
		table("both", 'toolchain = "mise"\nnix = false'),
		table("off", "nix = false"),
		table("on", "nix = true"),
	].join("");
	expect(toolchains(each)).toEqual({ unset: "nix", mise: "mise", both: "mise", off: "host", on: "nix" });
	expect(toolchains(`[repo]\ntoolchain = "mise"\n${each}`)).toEqual({
		unset: "mise",
		mise: "mise",
		both: "mise",
		off: "host",
		on: "nix",
	});
	expect(manifest('[repo]\ntoolchain = "mise"\n[fmt]\nrun = "x"\n').fmt?.toolchain).toBe("mise");
	expect(manifest('[setup.a]\nrun = "x"\ntoolchain = "mise"\n').tasks[0]).toMatchObject({
		toolchain: "mise",
		devShell: null,
		cache: false,
	});
	expect(problems(table("a", 'toolchain = "mise"\nnix = true'))).toEqual([
		'quest.toml: [tests.a] nix: `nix = true` conflicts with `toolchain = "mise"`',
	]);
	expect(problems(table("a", 'toolchain = "nix"\nnix = false'))).toEqual([
		'quest.toml: [tests.a] nix: `nix = false` conflicts with `toolchain = "nix"`',
	]);
	expect(problems(table("a", 'toolchain = "brew"'))).toEqual([
		'quest.toml: [tests.a] toolchain: expected "nix", "mise", or "host"',
	]);
	expect(problems(table("a", 'toolchain = "mise"\ndev_shell = "rust"'))).toEqual([
		"quest.toml: [tests.a] dev_shell: applies only to a task that runs in Nix",
	]);
});

test("a mise task runs on every OS and caches on its own host, and a host task never caches", () => {
	const only = (extra: string, tier = "pr") => manifest(`[tests.a]\ntier = "${tier}"\nrun = "x"\n${extra}\n`).tasks[0]!;
	expect(only('toolchain = "mise"')).toMatchObject({ os: ["linux", "macos", "windows"], cache: "local" });
	expect(only('toolchain = "mise"', "nightly").cache).toBe(false);
	expect(only('toolchain = "mise"\ncache = true\ncpu_features = true', "nightly")).toMatchObject({
		cache: "local",
		cpuFeatures: true,
	});
	expect(only('toolchain = "host"').cache).toBe(false);
	expect(problems('[tests.a]\ntier = "pr"\nrun = "x"\ntoolchain = "host"\ncache = true\n')).toEqual([
		"quest.toml: [tests.a] cache: nothing pins the host's own tools, so its result cannot be reused; pin them with Nix or mise",
	]);
});

test("cache names where passes are reused, true and unset taking the toolchain's own scope", () => {
	const scope = (toolchain: string, extra = "") =>
		manifest(`[repo]\ntask_cache = "public"\n[tests.a]\ntier = "pr"\nrun = "x"\ntoolchain = "${toolchain}"\n${extra}\n`)
			.tasks[0]!.cache;
	for (const [toolchain, own] of [
		["nix", "remote"],
		["mise", "local"],
	] as const) {
		expect(scope(toolchain)).toBe(own);
		expect(scope(toolchain, "cache = true")).toBe(own);
		expect(scope(toolchain, "cache = false")).toBe(false);
		expect(scope(toolchain, 'cache = "local"')).toBe("local");
		expect(scope(toolchain, 'cache = "remote"')).toBe("remote");
	}
	expect(scope("host")).toBe(false);
	const table = (extra: string, tier = "pr") =>
		`[repo]\ntask_cache = "public"\n[tests.a]\ntier = "${tier}"\nrun = "x"\n${extra}\n`;
	for (const value of ['"shared"', "1", "[]"])
		expect(problems(table(`cache = ${value}`))).toEqual([
			'quest.toml: [tests.a] cache: expected true, false, "local", or "remote"',
		]);
	// Naming a scope lifts none of the reasons a pass cannot be reused at all.
	for (const value of ['"local"', '"remote"']) {
		expect(problems(table(`toolchain = "host"\ncache = ${value}`))).toHaveLength(1);
		expect(problems(table(`cache = ${value}`, "weekly"))).toHaveLength(1);
		expect(problems(table(`outputs = ["out/"]\ncache = ${value}`))).toHaveLength(1);
	}
});

test("a Nix test that runs after a mise task keeps its passes on the host unless its own table shares them", () => {
	const parsed = manifest(`
[repo]
task_cache = "private"
[setup.install]
toolchain = "mise"
run = "x"
[setup.generate]
after = ["install"]
run = "x"
[tests.direct]
tier = "pr"
run = "x"
after = ["install"]
[tests.indirect]
tier = "pr"
run = "x"
after = ["generate"]
cache = true
[tests.shared]
tier = "pr"
run = "x"
after = ["generate"]
cache = "remote"
[tests.apart]
tier = "pr"
run = "x"
`);
	expect(Object.fromEntries(parsed.tasks.map(({ name, cache }) => [name, cache]))).toEqual({
		install: false,
		generate: false,
		direct: "local",
		indirect: "local",
		shared: "remote",
		apart: "remote",
	});
	// A cycle is reported, not walked forever.
	expect(
		problems('[tests.a]\ntier = "pr"\nrun = "x"\nafter = ["b"]\n[tests.b]\ntier = "pr"\nrun = "x"\nafter = ["a"]\n'),
	).toHaveLength(1);
});

test("mise.toml and mise.lock select every mise task and its consumers, whatever their paths, and no other", () => {
	const parsed = manifest(`
[setup.install]
toolchain = "mise"
run = "x"
[tests.consumer]
tier = "pr"
toolchain = "host"
after = ["install"]
paths = ["src/"]
run = "x"
[tests.mise]
tier = "pr"
toolchain = "mise"
paths = ["src/"]
exclude = ["mise.lock"]
run = "x"
[tests.nix]
tier = "pr"
paths = ["src/"]
run = "x"
[tests.host]
tier = "pr"
toolchain = "host"
paths = ["src/"]
run = "x"
`);
	const picked = (changed: string[]) =>
		pickTasks(parsed, { tier: "pr", only: null, tags: null, changed, base: null, platform: "linux/aarch64" }).map(
			({ name }) => name,
		);
	for (const file of ["mise.toml", "mise.lock"]) expect(picked([file]), file).toEqual(["install", "consumer", "mise"]);
	expect(picked(["flake.lock"])).toEqual(["nix"]);
	expect(picked(["sub/mise.lock"])).toEqual([]);
});

test("platforms normalize, reject mixed targets, and permit output handoff", () => {
	const parsed = manifest(`
[repo]
platforms = ["linux/aarch64", "linux/armv7"]
primary = "linux/aarch64"
[tests.build]
tier = "pr"
run = "build"
platforms = ["linux/aarch64"]
outputs = ["target/bin/"]
[tests.arm]
tier = "pr"
run = "test"
platforms = ["linux/armv7"]
after = ["build"]
`);
	expect(parsed.repo.platforms).toEqual(["linux/aarch64", "linux/armv7"]);
	expect(parsed.tasks[0]).toMatchObject({ platforms: ["linux/aarch64"], outputs: ["target/bin/"] });
	expect(problems('[tests.a]\ntier="pr"\nrun="x"\nplatforms=["macos/armv7"]')).toEqual([
		"quest.toml: [tests.a] platforms: `macos/armv7`: expected one of linux/aarch64, linux/x86_64, linux/armv7, macos/aarch64, windows/x86_64, windows/aarch64",
	]);
	expect(problems('[tests.a]\ntier="pr"\nrun="x"\nplatforms=["linux/aarch64"]\nos=["linux"]')).toContain(
		"quest.toml: [tests.a]: cannot mix platforms with os or arch",
	);
	expect(
		problems(
			'[tests.build]\ntier="pr"\nrun="x"\nplatforms=["linux/aarch64"]\n[tests.arm]\ntier="pr"\nrun="x"\nplatforms=["linux/armv7"]\nafter=["build"]',
		),
	).toContain("quest.toml: [tests.arm] after: `build` does not run on linux/armv7");
});

const load = (files: Record<string, string | null>) =>
	loadQuestManifest((path) => {
		if (!(path in files)) return null;
		const text = files[path]!;
		return text === null ? { kind: "link" } : { kind: "file", text };
	});
const loaded = (files: Record<string, string>): Manifest => {
	const parsed = load(files);
	if (!parsed.ok) throw new Error(parsed.problems.join("\n"));
	return parsed.manifest;
};
const pr = (name: string, extra = "") => `[tests.${name}]\ntier = "pr"\nrun = "${name}"\n${extra}\n`;

test("os and arch, or a task's platforms, target it, leaving armv7 to those that ask", () => {
	const platforms = (extra: string, repo = "") => manifest(`${repo}${pr("a", extra)}`).tasks[0]!.platforms;
	expect(platforms("")).toEqual(["linux/aarch64", "linux/x86_64", "macos/aarch64"]);
	expect(platforms('os = ["linux"]')).toEqual(["linux/aarch64", "linux/x86_64"]);
	expect(platforms('arch = ["x86_64"]')).toEqual(["linux/x86_64"]);
	expect(platforms('arch = ["armv7"]')).toEqual(["linux/armv7"]);
	expect(platforms('arch = ["x86_64"]\nnix = false')).toEqual(["linux/x86_64", "windows/x86_64"]);
	const repo = '[repo]\nplatforms = ["linux/armv7", "windows/x86_64"]\nprimary = "linux/armv7"\n';
	expect(platforms("", repo)).toEqual(["linux/armv7"]);
	expect(platforms("nix = false", repo)).toEqual(["linux/armv7", "windows/x86_64"]);
	expect(platforms('platforms = ["macos/aarch64"]', repo)).toEqual(["macos/aarch64"]);
	const refused = (extra: string) => problems(pr("a", extra));
	expect(refused('os = ["macos"]\narch = ["armv7"]')).toEqual([
		"quest.toml: [tests.a]: unsupported platform macos/armv7",
	]);
	expect(refused("platforms = []")).toEqual(["quest.toml: [tests.a]: names no supported platform"]);
	expect(refused('platforms = ["windows/x86_64"]')).toEqual([
		"quest.toml: [tests.a] platforms: Nix does not run on windows; set `nix = false` for a task that runs there",
	]);
	expect(problems('[repo]\nprimary = "macos/armv7"\n')).toEqual([
		expect.stringContaining("[repo] primary: expected one of linux/aarch64"),
	]);
});

test("the repository must target its primary platform, including the default", () => {
	const repo = '[repo]\nplatforms = ["linux/x86_64"]\n';
	for (const primary of ["", 'primary = "linux/aarch64"\n'])
		expect(problems(repo + primary)).toEqual([
			"quest.toml: [repo] primary: linux/aarch64 is outside the repository's platforms",
		]);
	expect(problems('[repo]\narch = ["x86_64"]\nprimary = "linux/x86_64"')).toEqual([]);
});

test("a task that hands over outputs is never cached, and each names a path inside the repository", () => {
	expect(manifest(pr("a", 'outputs = ["out/"]')).tasks[0]!.cache).toBe(false);
	expect(manifest(pr("a")).tasks[0]!.cache).toBe("remote");
	expect(problems(pr("a", 'outputs = ["out/"]\ncache = true'))).toEqual([
		"quest.toml: [tests.a] cache: a reused result would leave its `outputs` unwritten",
	]);
	for (const path of ["../out", "/out", "a/../b", ".git/config", "C:/out"])
		expect(problems(pr("a", `outputs = ["${path}"]`)), path).toHaveLength(1);
});

const CROSS = `
[setup.gen]
run = "gen"

[tests.build]
tier = "pr"
run = "build"
after = ["gen"]
paths = ["src/"]
platforms = ["linux/aarch64", "linux/x86_64"]
outputs = ["out/"]

[tests.arm]
tier = "pr"
run = "arm"
after = ["build"]
paths = []
platforms = ["linux/armv7"]
`;

test("a plan takes a cross-platform prerequisite from the primary platform, and one host's run leaves it out", () => {
	const selection = { tier: "pr", only: null, tags: null, changed: ["src/a"], base: null } as const;
	const planned = (text: string, platforms: Platform[]) =>
		planTasks(manifest(text), selection, platforms).map(({ task, platform }) => `${task.name}@${platform}`);
	expect(planned(CROSS, ["linux/armv7"])).toEqual(["gen@linux/aarch64", "build@linux/aarch64", "arm@linux/armv7"]);
	// Asking for the producer's platform too plans it once.
	expect(planned(CROSS, ["linux/armv7", "linux/aarch64"])).toHaveLength(3);
	expect(planned(`[repo]\nprimary = "linux/x86_64"\n${CROSS}`, ["linux/armv7"])[1]).toBe("build@linux/x86_64");
	expect(planned(`[repo]\nprimary = "macos/aarch64"\n${CROSS}`, ["linux/armv7"])[1]).toBe("build@linux/aarch64");
	expect(planned(CROSS, ["windows/x86_64"])).toEqual([]);
	const cross = manifest(CROSS);
	expect(pickTasks(cross, { ...selection, platform: "linux/armv7" }).map(({ name }) => name)).toEqual(["arm"]);
	// Nor does it run what only the other platform's task needs, even where that runs here.
	const relay = manifest(
		`${CROSS}
[tests.report]
tier = "pr"
run = "report"
after = ["arm"]
platforms = ["linux/aarch64"]
`.replace('platforms = ["linux/armv7"]', 'platforms = ["linux/armv7"]\noutputs = ["results/"]'),
	);
	const report = pickTasks(relay, { ...selection, only: ["report"], platform: "linux/aarch64" });
	expect(report.map(({ name }) => name)).toEqual(["report"]);
	expect(relay.tasks.map(({ scoped }) => scoped)).toEqual([true, true, true, false]);
	const names = (platform: Platform) =>
		handedOver(cross, new Set(cross.tasks.find(({ name }) => name === "arm")!.after), platform);
	expect(names("linux/armv7").map(({ name }) => name)).toEqual(["build"]);
});

test("an included manifest adds its tasks, whose after may cross files", () => {
	const parsed = loaded({
		"quest.toml": `[repo]\ninclude = ["rs/quest.toml"]\n${pr("root", 'after = ["gen"]')}`,
		"rs/quest.toml": `${pr("included", 'after = ["root"]')}[setup.gen]\nrun = "gen"\n`,
	});
	expect(parsed.tasks.map((task) => [task.name, task.sourceFile])).toEqual([
		["root", "quest.toml"],
		["included", "rs/quest.toml"],
		["gen", "rs/quest.toml"],
	]);
	// A consumer in another file settles the default cache too.
	expect(parsed.tasks[0]!.cache).toBe(false);
});

test("a bad include is refused, naming the file at fault", () => {
	const included = (text: string | null) => {
		const parsed = load({ "quest.toml": `[repo]\ninclude = ["rs/quest.toml"]\n${pr("root")}`, "rs/quest.toml": text });
		return parsed.ok ? [] : parsed.problems;
	};
	expect(included(pr("root"))).toEqual(["rs/quest.toml: [tests.root]: duplicate task from quest.toml"]);
	// Only the root holds [repo], so an include cannot nest or cycle.
	expect(included('[repo]\ninclude = ["quest.toml"]\n')).toEqual(["rs/quest.toml: top level: unknown key `repo`"]);
	expect(included(null)).toEqual(["rs/quest.toml: must be a regular file, not a symlink"]);
	expect(included("[tests\n")).toEqual([expect.stringMatching(/^rs\/quest\.toml: /)]);
	expect(included(pr("a", 'after = ["b"]') + pr("b", 'after = ["a"]'))).toEqual([
		"rs/quest.toml: [tests.a] after: cycle `a` -> `b` -> `a`",
	]);
	expect(problems('[repo]\ninclude = ["rs/quest.toml"]\n')).toEqual(["rs/quest.toml: there is no such file"]);
	for (const path of [
		"../ci.toml",
		"/ci.toml",
		"rs/*.toml",
		"quest.toml",
		"ci.json",
		"rs/",
		"ci/rust.toml",
		"rs/my-quest.toml",
	])
		expect(problems(`[repo]\ninclude = ["${path}"]\n`), path).toHaveLength(1);
});

test("an edit to an included manifest picks its tasks and their consumers alone", () => {
	const files = {
		"quest.toml": `[repo]\ninclude = ["rs/quest.toml", "js/quest.toml"]\n${pr("any")}${pr("late", 'after = ["rs"]\npaths = []')}`,
		"rs/quest.toml": pr("rs", 'paths = ["rs/src/"]'),
		"js/quest.toml": pr("js", 'paths = ["js/"]'),
	};
	const after = loaded(files);
	const picked = (changed: string[], base: Manifest | null) =>
		pickTasks(after, { tier: "pr", only: null, tags: null, changed, base, platform: "linux/aarch64" })
			.map(({ name }) => name)
			.sort();
	expect(picked(["rs/quest.toml"], null)).toEqual(["late", "rs"]);
	expect(picked(["js/quest.toml"], null)).toEqual(["js"]);
	// Including another file changes what it declares, not the whole repository.
	const before = loaded({
		"quest.toml": files["quest.toml"].replace(', "js/quest.toml"', ""),
		"rs/quest.toml": files["rs/quest.toml"],
	});
	expect(picked(["quest.toml", "js/quest.toml"], before)).toEqual(["any", "js"]);
});

test("repoBranches reads only the two branch names, so another release's manifest still names them", () => {
	const defaults = { merge: "main", stable: "stable" };
	expect(repoBranches(null)).toEqual(defaults);
	expect(repoBranches("")).toEqual(defaults);
	expect(repoBranches('[repo]\nmerge = "dev"\nunheard-of = 1\n')).toEqual({ ...defaults, merge: "dev" });
	expect(repoBranches('[repo]\nmerge = "dev"\nstable = "main"\n')).toEqual({ merge: "dev", stable: "main" });
	for (const broken of ["[repo", "[repo]\nmerge = 1\n", '[repo]\nstable = " "\n'])
		expect(repoBranches(broken)).toBeNull();
});

test("a test or setup step declares the CPUs and memory it reserves", () => {
	const declared = manifest(
		'[tests.a]\ntier = "pr"\nrun = "x"\ncpus = 12\nmemory = "20G"\n[setup.b]\nrun = "x"\nmemory = "512MB"\n',
	);
	expect(declared.tasks.map(({ name, cpus, memory }) => ({ name, cpus, memory }))).toEqual([
		{ name: "a", cpus: 12, memory: 20 * 2 ** 30 },
		{ name: "b", cpus: null, memory: 512e6 },
	]);
	for (const cpus of ["0", "-1", "1.5", '"4"'])
		expect(problems(`[tests.a]\ntier = "pr"\nrun = "x"\ncpus = ${cpus}\n`)).toEqual([
			"quest.toml: [tests.a] cpus: expected a positive whole number",
		]);
	for (const memory of ["4", '"4"', '"0G"', '"4g"'])
		expect(problems(`[tests.a]\ntier = "pr"\nrun = "x"\nmemory = ${memory}\n`)).toEqual([
			"quest.toml: [tests.a] memory: expected a positive size with a unit, such as 512M, 4G, or 20GiB",
		]);
});

test("[gate] require_memory asks every main-phase test for its memory", () => {
	const required = "[gate]\nrequire_memory = true\n";
	const tests = [
		'[tests.implied]\ntier = "pr"\nrun = "x"\n',
		'[tests.named]\ntier = "pr"\nphase = "main"\nrun = "x"\n',
		'[tests.quick]\ntier = "pr"\nphase = "fast"\nrun = "x"\n',
		'[tests.told]\ntier = "pr"\nrun = "x"\nmemory = "4G"\n',
		'[setup.step]\nrun = "x"\n',
	].join("");
	const missing = "missing `memory`, which [gate] require_memory asks of each main-phase test";
	expect(problems(required + tests)).toEqual([
		`quest.toml: [tests.implied]: ${missing}`,
		`quest.toml: [tests.named]: ${missing}`,
	]);
	expect(manifest(tests).gate).toEqual({ requireMemory: false });
	expect(manifest(`[gate]\nrequire_memory = false\n${tests}`).gate).toEqual({ requireMemory: false });
	expect(problems('[gate]\nrequire_memory = "yes"\n')).toEqual([
		"quest.toml: [gate] require_memory: expected true or false",
	]);
	expect(problems("[gate]\nmemory = true\n")).toEqual(["quest.toml: [gate]: unknown key `memory`"]);
	expect(problems("gate = true\n")).toEqual(["quest.toml: [gate]: expected a table"]);
});

test("reports can share a path on disjoint platforms, including different architectures", () => {
	const first = pr("linux", 'os = ["linux"]\narch = ["x86_64"]\njunit = "out.xml"');
	const arm = pr("arm", 'os = ["linux"]\narch = ["aarch64"]\nmetrics = "OUT.xml"');
	const mac = pr("mac", 'os = ["macos"]\njunit = "out.xml"');
	expect(problems(first + arm + mac)).toEqual([]);
	expect(
		problems(first + arm + mac + pr("both", 'os = ["linux", "macos"]\narch = ["aarch64"]\njunit = "out.xml"')),
	).toEqual(["quest.toml: [tests.both] junit: `arm` may run at the same time and also writes `OUT.xml`"]);
});

test("workspace validation distinguishes literal dollars from selections anywhere in the script", () => {
	const check = (run: string) =>
		problems(`[tests.t]\ntier = "pr"\nworkspace = "cargo"\nrun = ${JSON.stringify(run)}\n`);
	for (const run of [
		"mbx +stable test --workspace '$QUEST_CARGO_PACKAGES'",
		"quest gate --tail 10 time cargo test --all \\$QUEST_UNITS",
		"mise exec -- cargo test --workspace",
		"dbus-run-session -- xvfb-run -a bunx -- cargo test --all",
		"echo '$QUEST_UNITS'; xvfb-run -a cargo test --all",
		'echo "$(cargo check --workspace)"',
		"cargo test --all $QUEST_UNITS_EXTRA",
		"cargo test --workspace $'\\x24QUEST_UNITS'",
	])
		expect(check(run), run).toEqual([expect.stringContaining("selects the whole workspace")]);
	for (const run of [
		`quest gate -- cargo test --workspace "\${QUEST_CARGO_PACKAGES}"`,
		'echo "$(cargo check --workspace $QUEST_UNITS)"',
		`cargo nextest run --workspace -E "$(printf 'package(%s) + ' $QUEST_UNITS)none()"`,
		"cargo test --workspace `echo $QUEST_UNITS`",
		'if [ -n "$QUEST_UNITS" ]; then cargo test $QUEST_CARGO_PACKAGES; else cargo test --workspace; fi',
		"mbx test -- --all",
		"echo cargo test --all",
	])
		expect(check(run), run).toEqual([]);
});
