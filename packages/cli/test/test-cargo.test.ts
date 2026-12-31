// `quest test` on Cargo workspaces: crate selection, batches, and what their passes key.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readJunit } from "@kixel-ai/quest-core/ci-reports";
import type { TaskResult } from "@kixel-ai/quest-protocol/task-cache";
import { nixSystem } from "../src/ci/task-cache";
import type { TestOptions } from "../src/ci/test";
import { tempDir } from "./fixture";
import { cachedPasses, entered, metadata, posix, ran, repository, runIn, stubs, task, write } from "./test-shared";

test.if(posix)("named shells isolate passes and capture, including through setup chains", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"quest.toml": `
[setup.gen]
dev_shell = "rust"
run = "echo $STUB_NAME"
[setup.mid]
dev_shell = "js"
after = ["gen"]
run = "echo $STUB_NAME"
[tests.app]
tier = "pr"
dev_shell = "js"
after = ["mid"]
run = "echo $STUB_NAME"
[tests.web]
tier = "pr"
dev_shell = "js"
run = "echo $STUB_NAME"
[tests.bad]
tier = "gate"
dev_shell = "missing"
run = "false"
`,
	});
	// Each run has a new stub PATH. Keep the captured state outside the checkout so the delta is shareable.
	write(dir, { ".git/stub-state": tempDir() });
	const env = { XDG_CACHE_HOME: tempDir() };
	const go = (options: Partial<TestOptions> = {}) => runIn(dir, { all: true, cache: true, ...options }, env);
	const first = await go();
	const all = ["app | js", "gen | rust", "mid | js", "web | js"];
	expect(ran(first)).toEqual(all);
	expect(first.log.filter((line) => line.startsWith("nix path-info")).sort()).toEqual(
		["js", "rust"].map((name) => `nix path-info --derivation ${dir}#devShells.${nixSystem()}.${name}`),
	);
	expect(first.log.filter((line) => line.startsWith("nix develop"))).toHaveLength(2);
	const warm = await go();
	expect(ran(warm)).toEqual([]);
	expect(warm.log.some((line) => line.startsWith("nix develop"))).toBeFalse();
	write(dir, { ".git/rust.drv": "/nix/store/new-rust.drv" });
	const changed = await go();
	expect(ran(changed)).toEqual(all.slice(0, 3));
	expect(changed.stderr).toContain("cached (hit) web");
	expect(changed.log.filter((line) => line.startsWith("nix develop"))).toEqual([
		expect.stringContaining(`#devShells.${nixSystem()}.rust --command`),
	]);
	await expect(go({ only: ["bad"] })).rejects.toThrow(`devShells.${nixSystem()}.missing`);
});

test.if(posix)("explicit units and unit_inputs resolve against each task's named-shell workspace", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"Cargo.toml": "[workspace]",
		"Cargo.lock": "",
		"a/Cargo.toml": "",
		"b/Cargo.toml": "",
		"schema/b.json": "{}",
		"quest.toml": `${["one", "two"]
			.map(
				(name) =>
					`[tests.${name}]\ntier="pr"\nworkspace="cargo"\ndev_shell="${name}"\npaths=["**/*.rs"]\nrun="echo $QUEST_UNITS $STUB_NAME"\n`,
			)
			.join("")}[tests.two.unit_inputs]\nb = ["schema/*.json"]\n`,
	});
	// Only the "two" shell's Cargo sees crate b, so validating either flag against another shell's crates fails.
	write(dir, {
		".git/stub-hook": 'export STUB_METADATA="$PWD/.git/$STUB_NAME.json"',
		".git/one.json": metadata(dir, { a: {} }),
		".git/two.json": metadata(dir, { a: {}, b: {} }),
	});
	const env = { XDG_CACHE_HOME: tempDir() };
	const go = (units: string[], only?: string[]) =>
		runIn(dir, { cache: true, units: new Set(units), ...(only ? { only } : {}) }, env);
	expect(ran(await go(["a"]))).toEqual(["one | a one", "two | a two"]);
	expect(ran(await go(["b"], ["two"]))).toEqual(["two | b two"]);
	await expect(go(["b"])).rejects.toThrow("--unit b: unknown or excluded unit of one");
	expect(ran(await go(["b"], ["two"]))).toEqual([]);
	write(dir, { "schema/b.json": "changed" });
	expect(ran(await go(["b"], ["two"]))).toEqual(["two | b two"]);
	expect(ran(await go(["a"]))).toEqual([]);
});

// Set QUEST_TEST_CARGO_PATH to a PATH with real Cargo, rustc, and cargo-nextest to exercise feature unification.
test.if(posix && Boolean(process.env.QUEST_TEST_CARGO_PATH))(
	"a cached Cargo pass cannot hide a failure caused by unified features",
	async () => {
		const first = "#[test] fn without_extra() { assert!(!probe_core::EXTRA); }\n";
		const second = "#[test] fn with_extra() { assert!(probe_core::EXTRA); }\n";
		const crate = (name: string) => `[package]\nname = "probe-${name}"\nversion = "0.1.0"\nedition = "2021"\n`;
		const dir = repository({
			"flake.nix": "{}",
			".gitignore": "target/\n",
			"Cargo.toml": '[workspace]\nresolver = "2"\nmembers = ["core", "first", "second"]\n',
			"Cargo.lock":
				'version = 4\n[[package]]\nname = "probe-core"\nversion = "0.1.0"\n' +
				'[[package]]\nname = "probe-first"\nversion = "0.1.0"\ndependencies = ["probe-core"]\n' +
				'[[package]]\nname = "probe-second"\nversion = "0.1.0"\ndependencies = ["probe-core"]\n',
			"core/Cargo.toml": `${crate("core")}[features]\nextra = []\n`,
			"core/src/lib.rs": 'pub const EXTRA: bool = cfg!(feature = "extra");\n',
			"first/Cargo.toml": `${crate("first")}[dependencies]\nprobe-core = { path = "../core" }\n`,
			"first/src/lib.rs": first,
			"second/Cargo.toml": `${crate("second")}[dependencies]\nprobe-core = { path = "../core", features = ["extra"] }\n`,
			"second/src/lib.rs": second,
			".config/nextest.toml": '[profile.default.junit]\npath = "junit.xml"\n',
			"quest.toml":
				'[tests.rs]\ntier = "pr"\nworkspace = "cargo"\npaths = ["core/", "first/", "second/"]\n' +
				'junit = "target/nextest/default/junit.xml"\n' +
				"run = 'cargo nextest run --locked $QUEST_CARGO_PACKAGES'\n",
		});
		const { bin } = stubs();
		rmSync(join(bin, "cargo"));
		const env = {
			...entered(dir),
			PATH: `${bin}:${process.env.QUEST_TEST_CARGO_PATH}`,
			CARGO_HOME: join(dir, ".git", "cargo-home"),
			CARGO_NET_OFFLINE: "true",
			XDG_CACHE_HOME: tempDir(),
			RUSTFLAGS: "",
		};
		const go = (cache = true) => runIn(dir, { base: "HEAD", cache }, env);

		write(dir, { "first/src/lib.rs": `${first}// edited\n` });
		const cold = await go();
		expect(cold.code, cold.stderr).toBe(0);
		expect(cold.stderr).toContain("quest: ran rs:probe-first");
		const warm = await go();
		expect(warm.code, warm.stderr).toBe(0);
		expect(warm.stderr).toContain("quest: cached (hit) rs:probe-first");

		write(dir, { "second/src/lib.rs": `${second}// edited\n` });
		const uncached = await go(false);
		expect(uncached.code, uncached.stderr).toBe(1);
		expect(uncached.stderr).toContain("assertion failed: !probe_core::EXTRA");
		const cached = await go();
		expect(cached.code, cached.stderr).toBe(1);
		expect(cached.stderr).toContain("assertion failed: !probe_core::EXTRA");
	},
);

test.if(posix)("a Cargo workspace task reuses only an unchanged package selection and build inputs", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"Cargo.toml": '[workspace]\nmembers = ["a", "b", "c"]\n\n[workspace.dependencies]\nserde = "1"\n',
		"a/Cargo.toml": "",
		"a/src/lib.rs": "",
		"b/Cargo.toml": "",
		"b/src/lib.rs": "",
		"c/Cargo.toml": "",
		"Cargo.lock": "version = 4\n",
		"README.md": "docs",
		"quest.toml": `[tests.test]\ntier = "pr"\nrun = 'echo "testing $QUEST_UNITS"'\nworkspace = "cargo"\n`,
	});
	const crates = { a: {}, b: { registry: { rand: "0.8.0" } }, c: { deps: ["a"] } };
	const file = join(dir, ".git", "stub-metadata.json");
	writeFileSync(file, metadata(dir, crates));
	const env = { XDG_CACHE_HOME: tempDir(), STUB_METADATA: file };
	const go = (all = true, extra: NodeJS.ProcessEnv = {}) =>
		runIn(dir, { all, base: "HEAD", cache: true }, { ...env, ...extra });

	const first = await go();
	expect(first.code, first.stderr).toBe(0);
	expect(ran(first)).toEqual(["test | testing a b c"]);
	expect(first.stderr).toContain("quest: test (a, b, c) started\n");
	expect(first.stderr).toContain("quest: ran test:a (0.0s)\nquest: ran test:b (0.0s)\nquest: ran test:c (0.0s)\n");
	// Cargo runs once in the dev shell's captured environment, whose hook may print first.
	expect(first.log.filter((line) => line.startsWith("nix develop"))).toEqual([expect.stringContaining("quest-env")]);
	expect(first.log).toContain("cargo metadata --locked --all-features --format-version 1");

	// An unchanged tree takes every pass, without running the task.
	const second = await go();
	expect(ran(second)).toEqual([]);
	expect(second.stderr).toContain("quest: test:a passed, cached (hit)\n");
	expect(second.stderr).toContain(
		"quest: cached (hit) test:a\nquest: cached (hit) test:b\nquest: cached (hit) test:c\n",
	);
	expect(second.stderr).toContain("quest: 3 passed (3 cached)\n");

	// A diff runs its selection as a batch, even with passes from the wider build.
	write(dir, { "b/src/lib.rs": "fn b() {}" });
	expect(ran(await go(false))).toEqual(["test | testing b"]);
	expect(ran(await go(false))).toEqual([]);
	// The same selected crate still hits after an unrelated source edit, even though the wide build would miss.
	write(dir, { "a/src/lib.rs": "fn a() {}" });
	execFileSync("git", ["-C", dir, "add", "a/src/lib.rs"]);
	execFileSync("git", ["-C", dir, "commit", "-qm", "edit a"]);
	expect(ran(await go(false))).toEqual([]);
	expect(ran(await go())).toEqual(["test | testing a b c"]);

	// The root manifest, lockfile, shared config, and toolchain can affect the entire build.
	write(dir, { "Cargo.toml": '[workspace]\nmembers = ["a", "b", "c"]\n\n[workspace.dependencies]\nserde = "2"\n' });
	expect(ran(await go())).toEqual(["test | testing a b c"]);
	write(dir, { "Cargo.lock": "version = 4\n# a new resolution\n" });
	expect(ran(await go())).toEqual(["test | testing a b c"]);
	write(dir, { ".config/nextest.toml": "[profile.ci]\n" });
	expect(ran(await go())).toEqual(["test | testing a b c"]);
	expect(ran(await go(true, { STUB_SHELL: "/nix/store/other-shell.drv" }))).toEqual(["test | testing a b c"]);

	// Inside the entered dev shell, cargo and each keyed crate still run in the captured environment of the shell the
	// digests name, entering it once; without the cache both run directly.
	const inShell = entered(dir);
	const develops = (out: { log: string[] }) => out.log.filter((line) => line.startsWith("nix develop"));
	write(dir, { "b/src/lib.rs": "fn b() { 1 }" });
	const inside = await go(true, inShell);
	expect(ran(inside)).toEqual(["test | testing a b c"]);
	expect(develops(inside)).toEqual([expect.stringContaining("quest-env")]);
	const uncached = await runIn(dir, { all: true, cache: false }, { ...env, ...inShell });
	expect(ran(uncached)).toEqual(["test | testing a b c"]);
	expect(develops(uncached)).toEqual([]);
});

test.if(posix)(
	"a change selects the crates it reaches, --only included, unless --all or a workspace-wide change takes them all",
	async () => {
		const dir = repository({
			"flake.nix": "{}",
			"Cargo.toml": '[workspace]\nmembers = ["a", "b", "c", "c-fuzz"]\n',
			"a/src/lib.rs": "",
			"b/src/lib.rs": "",
			"c/src/lib.rs": "",
			"c-fuzz/src/lib.rs": "",
			"quest.toml":
				'[tests.test]\ntier = "pr"\nrun = \'echo "$QUEST_UNITS" "$QUEST_CARGO_PACKAGES"\'\nworkspace = "cargo"\nexclude_units = ["*-fuzz"]\n',
		});
		const file = join(dir, ".git", "stub-metadata.json");
		writeFileSync(file, metadata(dir, { a: {}, b: {}, c: { deps: ["a"] }, "c-fuzz": { deps: ["c"] } }));
		const env = { STUB_METADATA: file };
		const id = (name: string) => `-p path+file://${dir}/${name}#${name}@0.1.0`;

		// A clean checkout selects nothing, and --only --all takes every crate but the excluded ones.
		expect((await runIn(dir, {}, env)).stderr).toContain("quest: no task to run\n");
		const only = await runIn(dir, { only: ["test"], all: true }, env);
		expect(ran(only)).toEqual([`test | a b c ${id("a")} ${id("b")} ${id("c")}`]);

		// A leaf's edit selects it alone; a base crate's, the crates that depend on it too.
		write(dir, { "b/src/lib.rs": "fn b() {}" });
		const leaf = await runIn(dir, {}, env);
		expect(leaf.stderr).toContain("quest: test selects 1 of 3 crates\n");
		expect(ran(leaf)).toEqual([`test | b ${id("b")}`]);
		// --only runs the test whatever its tier, but the change still picks its crates.
		expect(ran(await runIn(dir, { only: ["test"] }, env))).toEqual([`test | b ${id("b")}`]);
		write(dir, { "a/src/lib.rs": "fn a() {}" });
		expect(ran(await runIn(dir, {}, env))).toEqual([`test | a b c ${id("a")} ${id("b")} ${id("c")}`]);
		// A change no crate reads selects none of them.
		execFileSync("git", ["-C", dir, "checkout", "--", "."], { stdio: "ignore" });
		write(dir, { "README.md": "docs" });
		expect((await runIn(dir, {}, env)).stderr).toContain("quest: test selects 0 of 3 crates\nquest: no unit to run\n");
		// A change to the test's own declaration or to [repo] reaches every crate, still less the excluded ones, and one to
		// another test's or a comment reaches none.
		execFileSync("git", ["-C", dir, "checkout", "--", "."], { stdio: "ignore" });
		const declared = readFileSync(join(dir, "quest.toml"), "utf8");
		for (const text of [`${declared}environment = { A = "1" }\n`, `[repo]\nmerge = "main"\nci = false\n${declared}`]) {
			write(dir, { "quest.toml": text });
			expect(ran(await runIn(dir, {}, env))).toEqual([`test | a b c ${id("a")} ${id("b")} ${id("c")}`]);
		}
		for (const text of [`# A comment.\n${declared}`, `${declared}[tests.other]\ntier = "gate"\nrun = "true"\n`]) {
			write(dir, { "quest.toml": text });
			expect((await runIn(dir, {}, env)).stderr).toContain("quest: test selects 0 of 3 crates\n");
		}
		// So does a change to the dev shell, whose tools build every crate.
		execFileSync("git", ["-C", dir, "checkout", "--", "."], { stdio: "ignore" });
		write(dir, { "flake.nix": "{ }" });
		expect(ran(await runIn(dir, {}, env))).toEqual([`test | a b c ${id("a")} ${id("b")} ${id("c")}`]);
	},
);

test.if(posix)("planning and crate selection follow tracked Cargo includes, links and submodules", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"Cargo.toml": '[workspace]\nmembers = ["a", "b"]\n',
		"a/Cargo.toml": "",
		"b/Cargo.toml": "",
		".cargo/config.toml":
			'include = ["required.toml", { path = "optional.toml", optional = true }, "host.toml", "current/local.toml", "../sub/build.toml"]',
		".cargo/required.toml": 'include = ["../nested.toml"]',
		".cargo/optional.toml": "",
		"nested.toml": "",
		"macos.toml": "",
		"first/local.toml": "",
		"second/local.toml": "",
		"quest.toml": '[tests.test]\ntier = "pr"\nworkspace = "cargo"\npaths = ["**/*.rs"]\nrun = "echo $QUEST_UNITS"\n',
	});
	write(dir, { ".git/stub-metadata.json": metadata(dir, { a: {}, b: {} }) });
	const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" });
	const link = (name: string, target: string) => symlinkSync(target, join(dir, ".cargo", name));
	link("host.toml", "variant.toml");
	link("variant.toml", "../macos.toml");
	link("current", "../first");
	const sub = repository({ "build.toml": "" });
	git("-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "sub");
	git("add", "-A");
	git("commit", "-qm", "links");
	const check = async (path: string) => {
		const plan = await runIn(dir, { base: "HEAD", json: true });
		expect(JSON.parse(plan.stdout).include, path).toContainEqual(expect.objectContaining({ task: "test" }));
		const out = await runIn(dir, { base: "HEAD" });
		expect(ran(out), path + out.stderr).toEqual(["test | a b"]);
		git("restore", "--", path);
	};
	write(dir, { "unrelated.toml": "" });
	expect(JSON.parse((await runIn(dir, { base: "HEAD", json: true })).stdout).include).toEqual([]);
	rmSync(join(dir, "unrelated.toml"));
	for (const path of [
		"nested.toml",
		"macos.toml",
		"first/local.toml",
		".cargo/required.toml",
		".cargo/optional.toml",
	]) {
		write(dir, { [path]: "[net]\nretry=2" });
		await check(path);
		rmSync(join(dir, path));
		await check(path);
	}
	write(dir, { ".cargo/required.toml": "bad [" });
	await check(".cargo/required.toml");
	rmSync(join(dir, ".cargo/current"));
	link("current", "../second");
	await check(".cargo/current");
	write(dir, { "sub/build.toml": "[net]\nretry=3" });
	git(
		"-C",
		"sub",
		"-c",
		"user.name=Test",
		"-c",
		"user.email=test@example.com",
		"-c",
		"commit.gpgsign=false",
		"commit",
		"-qam",
		"bump",
	);
	await check("sub");
});

test.if(posix)("a change reaching a workspace task through a task it runs after takes every crate", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"Cargo.toml": '[workspace]\nmembers = ["a", "b"]\n',
		"a/src/lib.rs": "",
		"b/src/lib.rs": "",
		"proto/x.proto": "",
		"quest.toml":
			'[setup.codegen]\ninputs = ["proto/"]\nrun = "true"\n\n' +
			'[tests.test]\ntier = "pr"\nrun = \'echo "$QUEST_UNITS"\'\nworkspace = "cargo"\npaths = ["a/**", "b/**"]\nafter = ["codegen"]\nexclude = ["proto/README.md"]\n',
	});
	const file = join(dir, ".git", "stub-metadata.json");
	writeFileSync(file, metadata(dir, { a: {}, b: {} }));
	const env = { STUB_METADATA: file };
	write(dir, { "proto/x.proto": "message X {}" });
	expect(ran(await runIn(dir, {}, env))).toEqual(["test    | a b"]);
	// A crate's own edit still selects it alone.
	execFileSync("git", ["-C", dir, "checkout", "--", "."], { stdio: "ignore" });
	write(dir, { "b/src/lib.rs": "fn b() {}" });
	expect(ran(await runIn(dir, {}, env))).toEqual(["test    | b"]);
	// Nor does a producer's input the task excludes widen it.
	write(dir, { "proto/README.md": "docs" });
	expect(ran(await runIn(dir, {}, env))).toEqual(["test    | b"]);
	// The root lockfile picks the task though its paths leave it out.
	execFileSync("git", ["-C", dir, "checkout", "--", "."], { stdio: "ignore" });
	rmSync(join(dir, "proto", "README.md"));
	write(dir, { "Cargo.lock": "# changed" });
	expect(ran(await runIn(dir, {}, env))).toEqual(["test    | a b"]);
});

test.if(posix)(
	"a batch's JUnit report is split into each crate's pass, and refused when it names another crate",
	async () => {
		const dir = repository({
			"flake.nix": "{}",
			"Cargo.toml": '[workspace]\nmembers = ["a", "b", "c"]\n',
			"Cargo.lock": "version = 4\n",
			"a/Cargo.toml": "",
			"b/Cargo.toml": "",
			"c/Cargo.toml": "",
			"a/src/lib.rs": "",
			"b/src/lib.rs": "",
			"c/src/lib.rs": "",
			// c has no tests, so the report names no suite of it.
			"run.sh": `echo "testing $QUEST_UNITS"\nmkdir -p out\nunits=\${QUEST_UNITS% c}\nprintf '<testsuites>%s%s</testsuites>' "$(for u in $units; do printf '<testsuite name="%s::it"><testcase name="t"/></testsuite>' "$u"; done)" "$(cat extra.xml 2>/dev/null)" > out/junit.xml\nexit "$(cat status 2>/dev/null || echo 0)"\n`,
			".gitignore": "out/\nextra.xml\nstatus\n",
			"quest.toml":
				'[tests.test]\ntier = "pr"\nrun = "bash run.sh"\nworkspace = "cargo"\njunit = "out/junit.xml"\npaths = ["a/", "b/", "c/"]\n',
		});
		const file = join(dir, ".git", "stub-metadata.json");
		writeFileSync(file, metadata(dir, { a: {}, b: {}, c: {} }));
		const env = { XDG_CACHE_HOME: tempDir(), STUB_METADATA: file };
		const go = (report?: string) => runIn(dir, { all: true, cache: true, report }, env);
		const reportOf = (report: string, crate: string) =>
			readJunit(readFileSync(join(report, "test", crate, "junit.xml"), "utf8")).map(
				({ suite, name }) => `${suite} ${name}`,
			);

		// A report naming a crate the batch did not run fails every crate of it and caches none.
		write(dir, { "extra.xml": '<testsuite name="z"><testcase name="t"/></testsuite>' });
		const stranger = await go();
		expect(stranger.code).toBe(1);
		expect(stranger.stderr).toContain(
			'quest: test:a failed in 0.0s: its JUnit report has tests of "z", which it was not asked to run',
		);
		expect(cachedPasses(env)).toEqual([]);

		// A failing testcase in an exit-zero batch caches nothing either.
		write(dir, { "extra.xml": '<testsuite name="b"><testcase name="u"><failure/></testcase></testsuite>' });
		const failing = await go();
		expect(failing.code).toBe(1);
		expect(failing.stderr).toContain('quest: test:a failed in 0.0s: out/junit.xml records failed testcases: "u"');
		expect(cachedPasses(env)).toEqual([]);

		// A malformed report caches nothing and fails the run.
		write(dir, { "extra.xml": "<testsuite" });
		expect((await go()).code).toBe(1);
		expect(cachedPasses(env)).toEqual([]);

		// A passing batch records each crate under its own digest with its own share of the report.
		rmSync(join(dir, "extra.xml"));
		const report = join(tempDir(), "report");
		const passed = await go(report);
		expect(passed.code, passed.stderr).toBe(0);
		expect(reportOf(report, "a")).toEqual(["a::it t"]);
		expect(reportOf(report, "b")).toEqual(["b::it t"]);
		expect(reportOf(report, "c")).toEqual([]);
		expect(
			cachedPasses(env)
				.map((pass) => pass.crate)
				.sort(),
		).toEqual(["a", "b", "c"]);

		// A complete hit replays each crate's own report.
		const later = join(tempDir(), "report");
		const warm = await go(later);
		expect(ran(warm)).toEqual([]);
		expect(warm.stderr).toContain("quest: 3 passed (3 cached)");
		expect(reportOf(later, "a")).toEqual(["a::it t"]);
		expect(reportOf(later, "b")).toEqual(["b::it t"]);

		// Losing one cache entry must not shrink Cargo's package selection.
		const cache = join(env.XDG_CACHE_HOME, "quest", "tasks.sqlite");
		const missing = new Database(cache);
		const row = missing
			.query<{ key: string; value: string }, []>("SELECT key, value FROM entries")
			.all()
			.find(({ value }) => JSON.parse(value).crate === "b");
		missing.query("DELETE FROM entries WHERE key = ?").run(row!.key);
		missing.close();
		const partial = await go();
		expect(ran(partial)).toEqual(["test | testing a b c"]);
		expect(partial.stderr).not.toContain("cached (hit)");
		// A failed batch caches none of its crates.
		write(dir, { "b/src/lib.rs": "fn b() { 1 }", status: "100" });
		const nonzero = await go();
		expect(nonzero.stderr).toContain("quest: test:b failed in 0.0s: exit 100");
		expect(cachedPasses(env)).toHaveLength(3);
	},
);

test.if(posix)(
	"nextest @setup-script:<id> suites are batch metadata in Cargo workspaces, excluded from crate caches, and written to <task>/junit.xml",
	async () => {
		const dir = repository({
			"flake.nix": "{}",
			"Cargo.toml": '[workspace]\nmembers = ["a", "c"]\n',
			"Cargo.lock": "version = 4\n",
			"a/Cargo.toml": "",
			"c/Cargo.toml": "",
			"a/src/lib.rs": "",
			"c/src/lib.rs": "",
			"run.sh": `echo "testing $QUEST_UNITS"\nmkdir -p out\nprintf '<testsuites>%s%s</testsuites>' "$(for u in $QUEST_UNITS; do [ "$u" = a ] && printf '<testsuite name="%s::it"><testcase name="t"/></testsuite>' "$u"; done)" "$(cat extra.xml 2>/dev/null)" > out/junit.xml\nexit "$(cat status 2>/dev/null || echo 0)"\n`,
			".gitignore": "out/\nextra.xml\nstatus\n",
			"quest.toml":
				'[tests.test]\ntier = "pr"\nrun = "bash run.sh"\nworkspace = "cargo"\njunit = "out/junit.xml"\npaths = ["a/", "c/"]\n',
		});
		const file = join(dir, ".git", "stub-metadata.json");
		writeFileSync(file, metadata(dir, { a: {}, c: {} }));
		const run = (env: NodeJS.ProcessEnv, report?: string) => runIn(dir, { all: true, cache: true, report }, env);
		const freshEnv = () => ({ XDG_CACHE_HOME: tempDir(), STUB_METADATA: file });
		const reportOf = (report: string, ...segments: string[]) =>
			readJunit(readFileSync(join(report, "test", ...segments, "junit.xml"), "utf8")).map(
				({ suite, name, status }) => `${suite} ${name} ${status}`,
			);

		// Passing setup scripts (including an id containing `::`) pass the batch, go to <dir>/<task>/junit.xml,
		// and stay out of per-crate reports and caches.
		write(dir, {
			"extra.xml":
				'<testsuite name="@setup-script:emitter-replay"><testcase name="setup"/></testsuite>' +
				'<testsuite name="@setup-script:prep::v1"><testcase name="prep"/></testsuite>',
		});
		const passEnv = freshEnv();
		const passReport = join(tempDir(), "report");
		const passed = await run(passEnv, passReport);
		expect(passed.code, passed.stderr).toBe(0);
		expect(reportOf(passReport, "a")).toEqual(["a::it t passed"]);
		expect(reportOf(passReport, "c")).toEqual([]);
		expect(reportOf(passReport)).toEqual([
			"@setup-script:emitter-replay setup passed",
			"@setup-script:prep::v1 prep passed",
		]);
		const cached = cachedPasses(passEnv);
		expect(cached.map((pass) => pass.crate).sort()).toEqual(["a", "c"]);
		for (const pass of cached) {
			const reports = pass.reports as TaskResult["reports"];
			const xml = Buffer.from(reports.find((r) => r.name === "junit.xml")!.base64, "base64").toString("utf8");
			expect(xml).not.toContain("@setup-script:");
		}
		// Cache hit replays only per-crate reports and does not fabricate a task-level setup-script report.
		const hitReport = join(tempDir(), "report");
		const warm = await run(passEnv, hitReport);
		expect(warm.code, warm.stderr).toBe(0);
		expect(ran(warm)).toEqual([]);
		expect(reportOf(hitReport, "a")).toEqual(["a::it t passed"]);
		expect(existsSync(join(hitReport, "test", "junit.xml"))).toBe(false);

		// A failing setup script on a non-zero exit fails the batch, caches nothing, and writes to <task>/junit.xml.
		write(dir, {
			"extra.xml":
				'<testsuite name="@setup-script:emitter-replay"><testcase name="setup"><failure message="boom"/></testcase></testsuite>',
			status: "100",
		});
		const nzEnv = freshEnv();
		const nzReport = join(tempDir(), "report");
		const nz = await run(nzEnv, nzReport);
		expect(nz.code).toBe(1);
		expect(nz.stderr).toContain("quest: test:a failed in 0.0s: exit 100");
		expect(cachedPasses(nzEnv)).toEqual([]);
		expect(reportOf(nzReport)).toEqual(["@setup-script:emitter-replay setup failed"]);
		expect(reportOf(nzReport, "a")).toEqual(["a::it t passed"]);

		// A failing setup script on an exit-zero wrapper still fails the batch, caches nothing, and writes to <task>/junit.xml.
		rmSync(join(dir, "status"));
		const ezEnv = freshEnv();
		const ezReport = join(tempDir(), "report");
		const ez = await run(ezEnv, ezReport);
		expect(ez.code).toBe(1);
		expect(ez.stderr).toContain('quest: test:a failed in 0.0s: out/junit.xml records failed testcases: "setup"');
		expect(cachedPasses(ezEnv)).toEqual([]);
		expect(reportOf(ezReport)).toEqual(["@setup-script:emitter-replay setup failed"]);

		// An unselected crate alongside a valid setup script is still rejected as a stranger and caches nothing.
		write(dir, {
			"extra.xml":
				'<testsuite name="@setup-script:emitter-replay"><testcase name="setup"/></testsuite>' +
				'<testsuite name="z::it"><testcase name="t"/></testsuite>',
		});
		const strangerEnv = freshEnv();
		const strangerReport = join(tempDir(), "report");
		const stranger = await run(strangerEnv, strangerReport);
		expect(stranger.code).toBe(1);
		expect(stranger.stderr).toContain(
			'quest: test:a failed in 0.0s: its JUnit report has tests of "z", which it was not asked to run',
		);
		expect(cachedPasses(strangerEnv)).toEqual([]);
		expect(existsSync(join(strangerReport, "test", "junit.xml"))).toBe(false);

		// An empty `@setup-script:` suite name is rejected as a stranger.
		write(dir, { "extra.xml": '<testsuite name="@setup-script:"><testcase name="setup"/></testsuite>' });
		const emptyEnv = freshEnv();
		const empty = await run(emptyEnv);
		expect(empty.code).toBe(1);
		expect(empty.stderr).toContain(
			'quest: test:a failed in 0.0s: its JUnit report has tests of "@setup-script:", which it was not asked to run',
		);
		expect(cachedPasses(emptyEnv)).toEqual([]);
	},
);

test.if(posix)(
	"a pass is reused for the same inputs, except under cache = false, --no-cache, or a change to what it runs after",
	async () => {
		const dir = repository({
			"flake.nix": "{}",
			"quest.toml": [
				'[tests.build]\ntier = "pr"\nrun = "mkdir -p out; echo built > out/build"\npaths = ["src/"]\n',
				`[tests.test]\ntier = "pr"\nrun = "cat out/build; echo '<testsuites/>' > out/junit.xml"\nafter = ["build"]\npaths = ["test/"]\njunit = "out/junit.xml"\n`,
				'[tests.lint]\ntier = "pr"\nrun = "echo linted"\ncache = false\n',
				task("plain", "echo plain"),
			].join(""),
			"src/a": "1",
			"test/a": "1",
			".gitignore": "out/\n",
		});
		const env = { XDG_CACHE_HOME: tempDir() };
		const go = (options: Partial<TestOptions> = {}) => runIn(dir, { all: true, cache: true, ...options }, env);
		expect(ran(await go())).toEqual(["lint  | linted", "plain | plain", "test  | built"]);
		// build, which test runs after, lint, and the task without Nix run again; test's pass holds, with its report.
		const report = join(tempDir(), "report");
		const second = await go({ report });
		expect(ran(second)).toEqual(["lint  | linted", "plain | plain"]);
		expect(second.stderr).toContain("quest: cached (hit) test\n");
		expect(readFileSync(join(report, "test", "junit.xml"), "utf8")).toBe("<testsuites/>\n");
		// A change only build reads reruns test, which may read what build wrote.
		write(dir, { "src/a": "2" });
		expect(ran(await go())).toContain("test  | built");
		expect(ran(await go({ cache: false }))).toContain("test  | built");
		// Inside the dev shell, the cached task and the build it reads still run in the captured environment of the
		// shell the digests name, entering it once, while lint, which no digest keys, runs directly.
		write(dir, { "src/a": "3" });
		const inside = await runIn(dir, { all: true, cache: true }, { ...env, ...entered(dir) });
		expect(ran(inside)).toContain("test  | built");
		expect(inside.log.filter((line) => line.startsWith("nix develop"))).toEqual([expect.stringContaining("quest-env")]);

		// A hit writes its recorded report where the task declares it, over whatever an earlier run left there.
		writeFileSync(join(dir, "out", "junit.xml"), "<stale/>");
		expect((await go()).stderr).toContain("quest: cached (hit) test\n");
		expect(readFileSync(join(dir, "out", "junit.xml"), "utf8")).toBe("<testsuites/>\n");

		// A cache another user can write is refused, since every pass in it is trusted.
		chmodSync(join(env.XDG_CACHE_HOME, "quest"), 0o777);
		await expect(go()).rejects.toThrow("must belong to this user and be writable by no one else");
	},
);

test.if(posix)("Cargo config cache keys travel across checkouts and distinguish precedence", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"quest.toml": '[tests.test]\ntier = "pr"\nrun = "echo tested"\npass = ["CARGO_HOME"]\n',
		".cargo/config.toml": '[build]\nrustflags = ["-D", "warnings"]\n',
	});
	const parent = tempDir();
	const otherParent = join(tempDir(), "nested");
	mkdirSync(otherParent);
	const first = join(parent, "repo");
	const second = join(otherParent, "repo");
	for (const checkout of [first, second]) execFileSync("git", ["clone", "-q", dir, checkout]);
	const firstHome = tempDir();
	const secondHome = tempDir();
	for (const root of [parent, otherParent]) write(root, { ".cargo/config": "[net]\nretry = 2\n" });
	for (const home of [firstHome, secondHome]) write(home, { config: "[net]\nretry = 3\n" });

	const cache = tempDir();
	const go = (checkout: string, home: string) =>
		runIn(checkout, { all: true, cache: true }, { XDG_CACHE_HOME: cache, CARGO_HOME: home });
	expect(ran(await go(first, firstHome))).toEqual(["test | tested"]);
	expect((await go(second, secondHome)).stderr).toContain("quest: cached (hit) test\n");
	// The same texts in different origins reverse the precedence of their settings.
	write(otherParent, { ".cargo/config": "[net]\nretry = 3\n" });
	write(secondHome, { config: "[net]\nretry = 2\n" });
	expect(ran(await go(second, secondHome))).toEqual(["test | tested"]);
});

test.if(posix)("optional Cargo includes share passes across checkouts only for matching contents", async () => {
	const checkout = () =>
		repository({
			"flake.nix": "{}",
			"quest.toml": '[tests.test]\ntier = "pr"\nrun = "echo cargo"\npaths = ["src/"]\n',
			".gitignore": ".cargo/host.toml\n.cargo/macos.toml\n",
			".cargo/config.toml": 'include = [{ path = "host.toml", optional = true }]\n',
		});
	const first = checkout();
	const second = checkout();
	const env = { XDG_CACHE_HOME: tempDir() };
	const go = async (dir: string) => ran(await runIn(dir, { all: true, cache: true }, env));
	expect(await go(first)).toEqual(["test | cargo"]);
	expect(await go(second)).toEqual([]);
	for (const dir of [first, second]) {
		symlinkSync("macos.toml", join(dir, ".cargo/host.toml"));
		write(dir, { ".cargo/macos.toml": "[net]\nretry = 2\n" });
	}
	expect(await go(first)).toEqual(["test | cargo"]);
	expect(await go(second)).toEqual([]);
	write(second, { ".cargo/macos.toml": "[net]\nretry = 3\n" });
	expect(await go(second)).toEqual(["test | cargo"]);
	expect(await go(first)).toEqual([]);
});

test.if(posix)("changing a gitignored Cargo include during a run prevents a cache write", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"quest.toml": '[tests.test]\ntier = "pr"\nrun = "echo cargo && echo changed=true > .cargo/host.toml"\n',
		".gitignore": ".cargo/host.toml\n",
		".cargo/config.toml": 'include = ["host.toml"]\n',
	});
	const env = { XDG_CACHE_HOME: tempDir() };
	const go = () => runIn(dir, { all: true, cache: true }, env);
	write(dir, { ".cargo/host.toml": "" });
	const first = await go();
	expect(first.stderr).toContain("test is not cached, since its inputs changed while it ran");
	write(dir, { ".cargo/host.toml": "" });
	expect(ran(await go())).toEqual(["test | cargo"]);
	expect(ran(await go())).toEqual(["test | cargo"]);
	expect(ran(await go())).toEqual([]);
});

test.if(posix)("a missing required Cargo include leaves the task uncached", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"quest.toml": '[tests.test]\ntier = "pr"\nrun = "echo tested"\n',
		".cargo/config.toml": 'include = ["../missing.toml"]\n',
	});
	const env = { XDG_CACHE_HOME: tempDir() };
	const out = await runIn(dir, { all: true, cache: true }, env);
	expect(out.stderr).toContain("missing required Cargo include repo:config.toml:include:missing.toml");
	expect(ran(await runIn(dir, { all: true, cache: true }, env))).toEqual(["test | tested"]);
});

test.if(posix)("a Cargo lockfile override runs the selected batch uncached", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"Cargo.toml": '[workspace]\nmembers = ["a"]\n',
		"a/Cargo.toml": "",
		"generated/Cargo.lock": "version = 4\n",
		"quest.toml": `[tests.test]\ntier = "pr"\nrun = 'echo "testing $QUEST_UNITS"'\nworkspace = "cargo"\n`,
	});
	write(dir, { ".git/stub-metadata.json": metadata(dir, { a: {} }) });
	const cache = { XDG_CACHE_HOME: tempDir() };
	const go = (env: NodeJS.ProcessEnv = {}) => runIn(dir, { all: true, cache: true }, { ...cache, ...env });

	const configured = await go({ CARGO_RESOLVER_LOCKFILE_PATH: "generated/Cargo.lock" });
	expect(configured.code, configured.stderr).toBe(0);
	expect(configured.stderr).toContain("quest: test:a is not cached, since it uses a Cargo lockfile override\n");
	expect(ran(configured)).toEqual(["test | testing a"]);

	write(dir, { ".cargo/config.toml": '[resolver]\nlockfile-path = "generated/Cargo.lock"\n' });
	const fromFile = await go();
	expect(fromFile.code, fromFile.stderr).toBe(0);
	expect(fromFile.stderr).toContain("quest: test:a is not cached, since it uses a Cargo lockfile override\n");
	expect(ran(fromFile)).toEqual(["test | testing a"]);
});

test.if(posix)("a Cargo lockfile override leaves a task outside the workspace uncached", async () => {
	const dir = repository({
		"flake.nix": "{}",
		".gitignore": "generated/\n",
		"quest.toml": `[tests.test]\ntier = "pr"\nrun = 'cat "$CARGO_RESOLVER_LOCKFILE_PATH"'\ninputs = ["Cargo.lock"]\n`,
	});
	const env = { XDG_CACHE_HOME: tempDir(), CARGO_RESOLVER_LOCKFILE_PATH: "generated/Cargo.lock" };
	for (const version of ["version = 3", "version = 4"]) {
		write(dir, { "generated/Cargo.lock": `${version}\n` });
		const out = await runIn(dir, { all: true, cache: true }, env);
		expect(out.code, out.stderr).toBe(0);
		expect(ran(out)).toEqual([`test | ${version}`]);
		expect(out.stderr).toContain("quest: test is not cached, since it uses a Cargo lockfile override\n");
	}
});

test.if(posix)("a Cargo resolver variable other than the lockfile override is keyed", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"quest.toml": `[tests.test]\ntier = "pr"\nrun = 'echo "$CARGO_RESOLVER_INCOMPATIBLE_RUST_VERSIONS"'\n`,
	});
	const cache = { XDG_CACHE_HOME: tempDir() };
	const go = (value: string) =>
		runIn(dir, { all: true, cache: true }, { ...cache, CARGO_RESOLVER_INCOMPATIBLE_RUST_VERSIONS: value });

	expect(ran(await go("allow"))).toEqual(["test | allow"]);
	expect((await go("allow")).stderr).toContain("quest: cached (hit) test\n");
	const changed = await go("fallback");
	expect(changed.code, changed.stderr).toBe(0);
	expect(ran(changed)).toEqual(["test | fallback"]);
});

test.if(posix)("a crate that may build a path crate cargo metadata lists nowhere is never cached", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"Cargo.toml": '[workspace]\nmembers = ["a"]\n',
		"a/Cargo.toml": "",
		"quest.toml": `[tests.test]\ntier = "pr"\nrun = 'echo "testing $QUEST_UNITS"'\nworkspace = "cargo"\n`,
	});
	// a declares b, which a task's --features may enable while Cargo, building with every feature of the workspace's
	// own crates only, resolves no b.
	const output = JSON.parse(metadata(dir, { a: {} }));
	output.packages[0].dependencies = [{ name: "b", kind: null, optional: true, path: `${dir}/b` }];
	const file = join(dir, ".git", "stub-metadata.json");
	writeFileSync(file, JSON.stringify(output));
	const env = { XDG_CACHE_HOME: tempDir(), STUB_METADATA: file };
	const first = await runIn(dir, { all: true, cache: true }, env);
	expect(first.stderr).toContain(
		"quest: test:a is not cached, since cargo metadata lists no crate at b, a path dependency it may build\n",
	);
	expect(ran(await runIn(dir, { all: true, cache: true }, env))).toEqual(["test | testing a"]);
});

test.if(posix)("a pass is not recorded when a file it reads appears or comes back as it runs", async () => {
	const dir = repository({
		"flake.nix": "{}",
		// A file whose name holds a newline, which the task cache cannot hash, appears as the task runs, and so does one
		// outside what the task reads.
		"quest.toml": `[tests.odd]\ntier = "pr"\nrun = '''echo ran; touch other "src/$(printf 'a\\nb')"'''\npaths = ["src/"]\n`,
		"src/a": "",
		"src/b": "",
	});
	const env = { XDG_CACHE_HOME: tempDir() };
	const first = await runIn(dir, { all: true, cache: true }, env);
	expect(first.code, first.stderr).toBe(0);
	expect(first.stderr).toContain("quest: odd is not cached, since its inputs changed while it ran\n");
	rmSync(join(dir, "src", "a\nb"));
	// A file the task does not read appearing leaves its pass recorded.
	write(dir, { "quest.toml": `[tests.odd]\ntier = "pr"\nrun = "echo ran; touch elsewhere"\npaths = ["src/"]\n` });
	expect((await runIn(dir, { all: true, cache: true }, env)).stdout).toBe("odd | ran\n");
	expect((await runIn(dir, { all: true, cache: true }, env)).stdout).toBe("");
	// A tracked file missing as the run starts, then restored, is an input the digest never named.
	rmSync(join(dir, "src", "b"));
	write(dir, {
		"quest.toml": `[tests.odd]\ntier = "pr"\nrun = "echo ran; git checkout -- src/b"\npaths = ["src/"]\n`,
	});
	const restored = await runIn(dir, { all: true, cache: true }, env);
	expect(restored.stderr).toContain("quest: odd is not cached, since its inputs changed while it ran\n");
	// So is a file added and staged as it runs, which Git no longer lists as untracked.
	write(dir, {
		"quest.toml": `[tests.odd]\ntier = "pr"\nrun = "echo ran; touch src/c; git add src/c"\npaths = ["src/"]\n`,
	});
	const staged = await runIn(dir, { all: true, cache: true }, env);
	expect(staged.stderr).toContain("quest: odd is not cached, since its inputs changed while it ran\n");
	rmSync(join(dir, "src", "c"));
	execFileSync("git", ["-C", dir, "rm", "-q", "--cached", "src/c"]);
	// A file rewritten with the same bytes, as a generator may, is unchanged.
	write(dir, {
		"quest.toml": `[tests.odd]\ntier = "pr"\nrun = "echo ran; cp src/a src/a.new; mv src/a.new src/a"\npaths = ["src/"]\n`,
	});
	expect((await runIn(dir, { all: true, cache: true }, env)).stderr).toContain("quest: odd passed in");
	expect((await runIn(dir, { all: true, cache: true }, env)).stdout).toBe("");
});

test.if(posix)("a missing required include leaves only the tasks that may run Cargo uncached", async () => {
	const dir = repository({
		"flake.nix": "{}",
		".cargo/config.toml": 'include = ["other.toml"]\n',
		"docs/a": "",
		"src/a": "",
		"quest.toml":
			'[tests.docs]\ntier = "pr"\nrun = "echo docs"\npaths = ["docs/"]\n' +
			'[tests.lint]\ntier = "pr"\nrun = "echo cargo"\npaths = ["src/"]\n',
	});
	const env = { XDG_CACHE_HOME: tempDir() };
	const go = () => runIn(dir, { all: true, cache: true }, env);
	expect(ran(await go())).toEqual(["docs | docs", "lint | cargo"]);
	const again = await go();
	expect(ran(again)).toEqual(["lint | cargo"]);
	expect(again.stderr).toContain("cached (hit) docs");
	expect(again.stderr).toContain(
		"lint is not cached, since missing required Cargo include repo:config.toml:include:.cargo/other.toml",
	);
});
