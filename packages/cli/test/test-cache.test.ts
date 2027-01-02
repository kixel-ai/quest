// `quest test`'s cached passes on one host: what keys them, what replays, and what is never recorded.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./fixture";
import { cachedPasses, posix, ran, repository, runIn, task, write } from "./test-shared";

test("a report setup error closes the task cache it already opened", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"quest.toml": task("check", "echo checked"),
	});
	const env = { XDG_CACHE_HOME: tempDir() };
	const report = join(tempDir(), "report");
	mkdirSync(report);
	await expect(runIn(dir, { all: true, cache: true, report }, env)).rejects.toThrow("already exists");
	expect(() => rmSync(join(env.XDG_CACHE_HOME, "quest"), { recursive: true, force: true })).not.toThrow();
});

test.if(posix)("a task setting cpu_features replays a pass only on hosts with the same CPU features", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"quest.toml":
			'[tests.keyed]\ntier = "pr"\nrun = "echo keyed"\ncpu_features = true\n' +
			'[tests.plain]\ntier = "pr"\nrun = "echo plain"\n',
	});
	const env = { XDG_CACHE_HOME: tempDir() };
	let features = ["avx2", "sse4_2"];
	const go = async () => {
		const out = await runIn(dir, { all: true, cache: true }, env, undefined, () => features);
		expect(out.code, out.stderr).toBe(0);
		return ran(out);
	};
	expect(await go()).toEqual(["keyed | keyed", "plain | plain"]);
	expect(await go()).toEqual([]);
	// A host lacking one feature runs the opted-in task again, and still replays the other.
	features = ["sse4_2"];
	expect(await go()).toEqual(["keyed | keyed"]);
	expect(await go()).toEqual([]);
	features = ["avx2", "sse4_2"];
	expect(await go()).toEqual([]);
});

test.if(posix)("a pass is not recorded if Git starts or stops tracking an input while the task runs", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"quest.toml": `[tests.stage]
tier = "pr"
paths = ["src/"]
run = "if git ls-files --error-unmatch src/a 2>/dev/null; then git rm --cached src/a; else git add src/a; fi"
`,
	});
	write(dir, { "src/a": "" });
	const env = { XDG_CACHE_HOME: tempDir() };
	for (const state of ["add", "remove", "add again"]) {
		const out = await runIn(dir, { all: true, cache: true }, env);
		expect(out.stderr, state).toContain("quest: stage is not cached, since its inputs changed while it ran");
	}
});

test.if(posix)("the package-cli task invalidates a pass when only its Nix derivation changes", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"nix/package.nix": "{}",
		"quest.toml": readFileSync(new URL("../../../quest.toml", import.meta.url), "utf8"),
	});
	const env = { XDG_CACHE_HOME: tempDir() };
	const go = () => runIn(dir, { tier: "gate", only: ["package-cli"], all: true, cache: true }, env);
	expect((await go()).stdout).toBe("package-cli | built\n");
	expect((await go()).stderr).toContain("cached (hit) package-cli");
	write(dir, { "nix/package.nix": "{ changed = true; }" });
	expect((await go()).stdout).toBe("package-cli | built\n");
});

test.if(posix)("a pass whose inputs changed while the task ran is not recorded", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"quest.toml": '[tests.edit]\ntier = "pr"\nrun = "echo ran; date +%N >> src/a"\npaths = ["src/"]\n',
		"src/a": "",
	});
	const env = { XDG_CACHE_HOME: tempDir() };
	const first = await runIn(dir, { all: true, cache: true }, env);
	expect(first.stderr).toContain("quest: edit is not cached, since its inputs changed while it ran\n");
	expect((await runIn(dir, { all: true, cache: true }, env)).stdout).toBe("edit | ran\n");
});

test.if(posix)("a cache miss keeps setup behind a cached prerequisite test", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"quest.toml": [
			'[tests.check]\ntier = "pr"\nrun = "cat out/generated"\nafter = ["gen"]\ncache = true\npaths = []\n',
			'[tests.integration]\ntier = "pr"\nrun = "cat out/generated input"\nafter = ["check"]\npaths = ["input"]\n',
			'[setup.gen]\nrun = "mkdir -p out; echo generated > out/generated"\n',
		].join(""),
		input: "first\n",
		".gitignore": "out/\n",
	});
	const env = { XDG_CACHE_HOME: tempDir() };
	const go = () => runIn(dir, { all: true, cache: true }, env);
	expect((await go()).code).toBe(0);
	rmSync(join(dir, "out"), { recursive: true });

	write(dir, { input: "second\n" });
	const miss = await go();
	expect(miss.code).toBe(0);
	expect(ran(miss)).toEqual(["integration | generated", "integration | second"]);
	expect(miss.stderr).toContain("quest: cached (hit) check\n");
});

test.if(posix)(
	"a cached task and what it runs after see only the variables their digests key, and others keep the caller's",
	async () => {
		const show = (name: string) =>
			`echo "${name} flags=$RUSTFLAGS profile=\${NEXTEST_PROFILE-unset} secret=\${SECRET-unset} token=\${TOKEN-unset} home=$HOME tmp=\${TMPDIR-unset}"`;
		const dir = repository({
			"flake.nix": "{}",
			"quest.toml": [
				`[tests.build]\ntier = "pr"\nrun = '${show("build")}'\n`,
				`[tests.test]\ntier = "pr"\nrun = '${show("test")}'\nafter = ["build"]\npass = ["TOKEN"]\ninputs = ["Cargo.toml"]\n`,
				`[tests.lint]\ntier = "pr"\nrun = '${show("lint")}'\ncache = false\n`,
			].join(""),
		});
		const home = tempDir();
		const tmp = tempDir();
		const env = { XDG_CACHE_HOME: tempDir(), HOME: home, TMPDIR: tmp, SECRET: "hidden", TOKEN: "t" };
		const go = (extra: NodeJS.ProcessEnv = {}) => runIn(dir, { all: true, cache: true }, { ...env, ...extra });
		// Every task gets the caller's TMPDIR, not the one the capture's `nix develop` session removed, and the uncached
		// one runs in the captured shell over the caller's whole environment, entering the shell no second time.
		const first = await go();
		expect(ran(first)).toEqual([
			`build | build flags=--cfg=shell profile=unset secret=unset token=unset home=${home} tmp=${tmp}`,
			`lint  | lint flags=--cfg=shell profile=unset secret=hidden token=t home=${home} tmp=${tmp}`,
			`test  | test flags=--cfg=shell profile=unset secret=unset token=t home=${home} tmp=${tmp}`,
		]);
		expect(first.log.filter((line) => line.startsWith("nix develop "))).toEqual([expect.stringContaining("quest-env")]);
		// Neither a variable the digest leaves out, a carried or passed one, nor a keyed one equal to the dev shell's,
		// as an entered shell's own is, changes the digest, so the pass holds.
		const other = { SECRET: "other", HOME: "/home/other", TOKEN: "u", RUSTFLAGS: "--cfg=shell" };
		expect(ran(await go(other))).toEqual([
			`build | build flags=--cfg=shell profile=unset secret=unset token=unset home=/home/other tmp=${tmp}`,
			`lint  | lint flags=--cfg=shell profile=unset secret=other token=u home=/home/other tmp=${tmp}`,
		]);
		// A keyed one misses the pass recorded without it, and reaches both, even over the dev shell's own value.
		for (const [name, value, flags, profile] of [
			["NEXTEST_PROFILE", "ci", "--cfg=shell", "ci"],
			["RUSTFLAGS", "-D warnings", "-D warnings", "unset"],
			["CI", "true", "--cfg=shell", "unset"],
		] as const) {
			const keyed = (task: string, secret: string, token: string) =>
				`${task.padEnd(5)} | ${task} flags=${flags} profile=${profile} secret=${secret} token=${token} home=${home} tmp=${tmp}`;
			const lint = `lint  | lint flags=--cfg=shell profile=${profile} secret=hidden token=t home=${home} tmp=${tmp}`;
			expect(ran(await go({ [name]: value }))).toEqual([
				keyed("build", "unset", "unset"),
				lint,
				keyed("test", "unset", "t"),
			]);
			expect((await go({ [name]: value })).stderr).toContain("quest: cached (hit) test\n");
		}
		// So does a flag the dev shell's hook reads from a file no digest names.
		write(dir, { ".git/stub-rustflags": "-W unused" });
		expect(ran(await go())).toContain(
			`test  | test flags=-W unused profile=unset secret=unset token=t home=${home} tmp=${tmp}`,
		);
		rmSync(join(dir, ".git", "stub-rustflags"));
		// So does a Cargo configuration in the Cargo home the dev shell's hook sets, which Cargo reads, while one in the
		// caller's home, which that Cargo home hides, changes nothing.
		const config = join(dir, ".git", "cargo-home", "config.toml");
		write(dir, { ".git/cargo-home/config.toml": "[build]\nrustflags = []\n" });
		expect(ran(await go())).toContain(
			`test  | test flags=--cfg=shell profile=unset secret=unset token=t home=${home} tmp=${tmp}`,
		);
		write(home, { ".cargo/config.toml": "[build]\nrustflags = []\n" });
		expect((await go()).stderr).toContain("quest: cached (hit) test\n");
		// One that cannot be read leaves the task uncached.
		chmodSync(config, 0o000);
		expect((await go()).stderr).toContain(
			"quest: test is not cached, since it cannot fingerprint the Cargo configuration at home:config.toml\n",
		);
	},
);

test.if(posix)("a task with ci = false never sees CI and shares its pass across CI and other hosts", async () => {
	// Each script names its task, so no two tasks share a digest.
	const task = (name: string, rest: string) =>
		`[tests.${name}]\ntier = "pr"\nrun = 'echo "${name} ci=\${CI-unset}"'\n${rest}`;
	const dir = repository({
		"flake.nix": "{}",
		"quest.toml": [
			task("portable", "ci = false\n"),
			task("sensitive", ""),
			task("lint", "cache = false\nci = false\n"),
		].join(""),
	});
	const env = { XDG_CACHE_HOME: tempDir() };
	const go = (extra: NodeJS.ProcessEnv = {}) => runIn(dir, { all: true, cache: true }, { ...env, ...extra });
	// On a runner, neither the cached nor the uncached opted-out task sees CI, while the default task does.
	expect(ran(await go({ CI: "true" }))).toEqual([
		"lint      | lint ci=unset",
		"portable  | portable ci=unset",
		"sensitive | sensitive ci=true",
	]);
	// On a host, the opted-out task reuses the runner's pass, and the default task misses it.
	const host = await go();
	expect(ran(host)).toEqual(["lint      | lint ci=unset", "sensitive | sensitive ci=unset"]);
	expect(host.stderr).toContain("quest: cached (hit) portable\n");
	expect((await go({ CI: "true" })).stderr).toContain("quest: cached (hit) portable\n");
});

test.if(posix)("a cached task sees the caller's user-bus address, which its digest leaves out", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"quest.toml": `[tests.build]\ntier = "pr"\nrun = 'echo "bus=\${DBUS_SESSION_BUS_ADDRESS-unset}"'\n`,
	});
	const env = { XDG_CACHE_HOME: tempDir() };
	const go = (address: string) => runIn(dir, { all: true, cache: true }, { ...env, DBUS_SESSION_BUS_ADDRESS: address });
	expect(ran(await go("unix:path=/tmp/one"))).toEqual(["build | bus=unix:path=/tmp/one"]);
	expect((await go("unix:path=/tmp/two")).stderr).toContain("quest: cached (hit) build\n");
});

test.if(posix)("a pass is not recorded when what a task it runs after reads changes as it runs", async () => {
	const home = tempDir();
	const dir = repository({
		"flake.nix": "{}",
		"quest.toml": [
			`[tests.build]\ntier = "pr"\nrun = "echo built"\nenvironment = { CARGO_HOME = "${home}" }\n`,
			`[tests.test]\ntier = "pr"\nrun = "echo tested; echo '[build]' > ${home}/config.toml"\nafter = ["build"]\n`,
		].join(""),
	});
	const env = { XDG_CACHE_HOME: tempDir() };
	const go = () => runIn(dir, { all: true, cache: true }, env);
	// test's own inputs hold, but build's Cargo configuration, which build's digest and so test's names, changed.
	expect((await go()).stderr).toContain("quest: test is not cached, since its inputs changed while it ran\n");
	expect((await go()).stderr).toContain("quest: test passed in");
	expect((await go()).stderr).toContain("quest: cached (hit) test\n");
});

test.if(posix)(
	"a Cargo configuration the repository ignores, or in a passed Cargo home, is in the digest",
	async () => {
		const home = tempDir();
		const dir = repository({
			"flake.nix": "{}",
			".gitignore": ".cargo/\n",
			"quest.toml": `[tests.test]\ntier = "pr"\nrun = "echo tested"\npass = ["CARGO_HOME"]\n`,
		});
		const env = { XDG_CACHE_HOME: tempDir(), CARGO_HOME: home };
		const go = async () => (await runIn(dir, { all: true, cache: true }, env)).stdout;
		expect(await go()).toBe("test | tested\n");
		expect(await go()).toBe("");
		write(dir, { ".cargo/config.toml": "[build]\n" });
		expect(await go()).toBe("test | tested\n");
		write(home, { "config.toml": "[build]\n" });
		expect(await go()).toBe("test | tested\n");
		expect(await go()).toBe("");
	},
);

test.if(posix)(
	"terminal JUnit failures fail an exit-zero task without caching it or running its consumer",
	async () => {
		const failed = ["failure", "error", "rerunFailure", "rerunError"];
		const xml = `<testsuite>${failed.map((tag) => `<testcase name="case-${tag}"><${tag}/></testcase>`).join("")}</testsuite>`;
		const retry =
			'<testsuite><testcase name="retried"><flakyFailure/><flakyError/></testcase>' +
			'<testcase name="skipped"><skipped/></testcase>' +
			'<testcase name="nested"><system-out><failure/></system-out></testcase></testsuite>';
		const dir = repository({
			"flake.nix": "{}",
			"quest.toml": [
				`[tests.broken]\ntier = "pr"\nrun = '''echo ran; mkdir -p out; echo '${xml}' > out/broken.xml'''\njunit = "out/broken.xml"\ncache = true\n`,
				task("consumer", "echo consumed", 'after = ["broken"]\nos = ["linux", "macos"]'),
				task("retried", `mkdir -p out; echo '${retry}' > out/retried.xml`, 'junit = "out/retried.xml"'),
				task("nonzero", "mkdir -p out; echo '<testsuite/>' > out/nonzero.xml; exit 7", 'junit = "out/nonzero.xml"'),
			].join(""),
			".gitignore": "out/\n",
		});
		const env = { XDG_CACHE_HOME: tempDir() };
		const report = join(tempDir(), "report");
		const options = { all: true, cache: true };
		const out = await runIn(dir, { ...options, report }, env);
		expect(out.code, out.stderr).toBe(1);
		const verdict = out.stderr.split("\n").find((line) => line.startsWith("quest: broken failed"));
		for (const tag of failed) expect(verdict).toContain(`case-${tag}`);
		expect(out.stderr).toContain("quest: consumer skipped, since broken did not pass");
		expect(out.stderr).toContain("quest: retried passed");
		expect(out.stderr).toContain("quest: nonzero failed in 0.0s: exit 7");
		expect(readFileSync(join(report, "broken", "junit.xml"), "utf8")).toBe(`${xml}\n`);
		expect(readFileSync(join(report, "nonzero", "junit.xml"), "utf8")).toBe("<testsuite/>\n");
		expect(cachedPasses(env)).toEqual([]);
		const repeat = await runIn(dir, options, env);
		expect(repeat.code, repeat.stderr).toBe(1);
		expect(repeat.stdout).toContain("| ran\n");
		expect(repeat.stderr).toContain("quest: consumer skipped, since broken did not pass");
	},
);

test.if(posix)("a cached pass with a terminal JUnit failure is a miss", async () => {
	const green = "<testsuite/>\n";
	const dir = repository({
		"flake.nix": "{}",
		"quest.toml": `[tests.test]\ntier = "pr"\nrun = '''echo ran; mkdir -p out; echo '<testsuite/>' > out/test.xml'''\njunit = "out/test.xml"\n`,
		".gitignore": "out/\n",
	});
	const env = { XDG_CACHE_HOME: tempDir() };
	const go = (report?: string) => runIn(dir, { all: true, cache: true, report }, env);
	expect((await go()).stdout).toBe("test | ran\n");
	expect((await go()).stderr).toContain("quest: cached (hit) test\n");
	const path = join(env.XDG_CACHE_HOME, "quest", "tasks.sqlite");
	const database = new Database(path);
	const row = database.query<{ key: string; value: string }, []>("SELECT key, value FROM entries").get()!;
	const pass = JSON.parse(row.value);
	const failed = '<testsuite><testcase name="broken"><failure/></testcase></testsuite>';
	pass.reports[0].base64 = Buffer.from(failed).toString("base64");
	database.query("UPDATE entries SET value = ? WHERE key = ?").run(JSON.stringify(pass), row.key);
	database.close();

	const report = join(tempDir(), "report");
	const rerun = await go(report);
	expect(rerun.code, rerun.stderr).toBe(0);
	expect(rerun.stdout).toBe("test | ran\n");
	expect(readFileSync(join(report, "test", "junit.xml"), "utf8")).toBe(green);
	expect((await go()).stderr).toContain("quest: cached (hit) test\n");
});
