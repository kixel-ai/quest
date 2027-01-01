// `quest test` picking and running tasks: phases, fail-fast, reports, the manifest, and JS workspaces.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { readJunit } from "@kixel-ai/quest-core/ci-reports";
import { REFERENCE_LINE } from "@kixel-ai/quest-core/init";
import { waitFor } from "@kixel-ai/quest-test-support/stubs";
import { resolveBase } from "../src/ci/changed";
import { gate } from "../src/ci/gate";
import { manifestProblems, nativeOs } from "../src/ci/manifest";
import { nixSystem } from "../src/ci/task-cache";
import { nativeArch, test as questTest, type TestOptions, targetPlatforms, testOutput } from "../src/ci/test";
import { main } from "../src/main";
import { which } from "../src/sys/program";
import { scopeUnit } from "../src/sys/supervise";
import { hostLogsPass } from "../src/telemetry/host-logs";
import { reportProblem } from "../src/telemetry/reports";
import { CACHED_FLAKE, described, INTERRUPTS, onTerminal, tempDir } from "./fixture";
import { admittedEnv, testHost } from "./gate-shared";
import { jsFiles } from "./js-fixture";
import {
	cachedKeys,
	cachedPasses,
	entered,
	metadata,
	openGate,
	posix,
	quote,
	ran,
	remoteFixture,
	repository,
	runIn,
	SH,
	shellFiles,
	shellLookup,
	stubs,
	task,
	write,
} from "./test-shared";

/**
 * Waits for the process `pid` to exit or become a zombie. A gate's SIGKILL returns before the kernel finishes
 * tearing the process down, so a single `ps` straight after it can still see the process running. The wall-clock
 * bound only catches a process nothing killed, so a loaded host never reaches it.
 */
async function terminated(pid: string): Promise<void> {
	await waitFor(
		() => {
			const ps = spawnSync("ps", ["-p", pid, "-o", "stat="], { encoding: "utf8" });
			expect(ps.status !== 0 || ps.stdout.trim().startsWith("Z")).toBe(true);
		},
		{ timeout: 30_000 },
	);
}

/** A PATH directory whose `quest` runs this checkout's CLI, for the real gate. */
function realQuest(): string {
	const bin = tempDir();
	const entry = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
	const config = fileURLToPath(new URL("../../../bunfig.toml", import.meta.url));
	writeFileSync(
		join(bin, "quest"),
		`#!/bin/sh\nexec ${quote(process.execPath)} --config=${quote(config)} ${quote(entry)} "$@"\n`,
		{ mode: 0o755 },
	);
	return bin;
}

test.if(posix)("a task starts once those it runs after pass, and independent tasks start at once", async () => {
	const dir = repository({
		"quest.toml": [
			task("build", "touch built; echo built"),
			task("test", "test -f built; echo tested", 'after = ["build"]'),
			task("lint", "echo linted"),
		].join(""),
	});
	const out = await runIn(dir, { all: true });
	expect(out.code, out.stderr).toBe(0);
	expect(out.stdout.split("\n").sort()).toEqual(["", "build | built", "lint  | linted", "test  | tested"]);
	const events = out.stderr.split("\n").filter((line) => / (started|passed)/.test(line));
	// build and lint start together; test waits for build.
	expect(events.slice(0, 2)).toEqual(["quest: build started", "quest: lint started"]);
	expect(events.indexOf("quest: test started")).toBeGreaterThan(events.indexOf("quest: build passed in 0.0s"));
	expect(out.stderr).toContain("quest: 3 passed\n");
	expect(out.stderr).toContain(
		`quest: suite-result v1 {"suite":"build","status":"passed","os":"${nativeOs()}","arch":"${nativeArch()}"}\n`,
	);
	expect(out.stderr).toContain(
		`quest: suite-result v1 {"suite":"test","status":"passed","os":"${nativeOs()}","arch":"${nativeArch()}"}\n`,
	);
});

test.if(posix)("a failed task skips those after it while the others finish, and fails the run", async () => {
	const dir = repository({
		"quest.toml": [
			task("build", "exit 3"),
			task("test", "echo never", 'after = ["build"]'),
			task("e2e", "echo never", 'after = ["test"]'),
			task("lint", "echo linted"),
		].join(""),
	});
	const out = await runIn(dir, { all: true });
	expect(out.code).toBe(1);
	expect(out.stdout).toBe("lint  | linted\n");
	expect(out.stderr).toContain("quest: build failed in 0.0s: exit 3\n");
	expect(out.stderr).toContain("quest: test skipped, since build did not pass\n");
	expect(out.stderr).toContain("quest: e2e skipped, since test did not pass\n");
	expect(out.stderr).toContain("quest: 1 passed, 1 failed, 2 skipped\n");
});

test.if(posix)("a failed task gets a bounded trailing digest without passing sibling output", async () => {
	const dir = repository({
		"quest.toml": [
			task("broken", 'i=0; while [ "$i" -lt 50 ]; do echo "broken-$i"; i=$((i+1)); done; exit 3'),
			task("passing", "echo sibling-output"),
		].join(""),
	});
	const out = await runIn(dir, { all: true });
	expect(out.code).toBe(1);
	const digest = out.stderr.match(/quest: failure digest\n([\s\S]*?)quest: end failure digest/)?.[1] ?? "";
	expect(digest).toContain("broken-49");
	expect(digest).toContain("quest: exit 3");
	expect(digest).not.toContain("sibling-output");
	expect(digest.split("\n").filter(Boolean).length).toBeLessThanOrEqual(42);
});

test.if(posix)("the failure digest explains exit-zero report failures after nonempty stdout", async () => {
	const dir = repository({
		"quest.toml": [
			task("missing", "echo finished", 'junit = "missing.xml"'),
			task(
				"failed",
				`echo finished; echo '<testsuite name="suite"><testcase name="broken"><failure/></testcase></testsuite>' > cases.xml`,
				'junit = "cases.xml"',
			),
		].join(""),
	});
	const out = await runIn(dir, { all: true });
	expect(out.code).toBe(1);
	const digest = out.stderr.match(/quest: failure digest\n([\s\S]*?)quest: end failure digest/)?.[1];
	expect(digest).toContain("missing | finished\nmissing | quest: it did not write missing.xml");
	expect(digest).toContain('failed  | finished\nfailed  | quest: cases.xml records failed testcases: "broken"');
});

test.if(posix)("a failure digest omits output from a cancelled sibling", async () => {
	const dir = repository({
		"quest.toml": [task("slow", "echo cancelled-sibling-output; exec sleep 300"), task("broken", "exit 3")].join(""),
	});
	const out = await runIn(dir, { all: true, failFast: true });
	expect(out.code).toBe(1);
	const digest = out.stderr.match(/quest: failure digest\n([\s\S]*?)quest: end failure digest/)?.[1] ?? "";
	expect(digest).not.toContain("cancelled-sibling-output");
});

test.if(posix)("a failure digest keeps the tail of an oversized diagnostic line", async () => {
	const dir = repository({
		"quest.toml": [
			task(
				"broken",
				`printf 'diagnostic-start'; printf '%*s' 10000 '' | tr ' ' x; printf ' diagnostic-end\\n'; exit 3`,
			),
		].join(""),
	});
	const out = await runIn(dir, { all: true });
	expect(out.code).toBe(1);
	const digest = out.stderr.match(/quest: failure digest\n([\s\S]*?)quest: end failure digest/)?.[1] ?? "";
	expect(digest).toContain("diagnostic-end");
	expect(digest).not.toContain("diagnostic-start");
});

test.if(posix)("fail-fast stops the running tasks and starts no more", async () => {
	const dir = repository({
		"quest.toml": [
			task("slow", "exec sleep 300"),
			task("broken", "exit 1"),
			task("after", "echo never", 'after = ["broken", "slow"]'),
		].join(""),
	});
	const out = await runIn(dir, { all: true, failFast: true });
	expect(out.code).toBe(1);
	expect(out.stderr).toContain("quest: slow cancelled in 0.0s: exit 143\n");
	expect(out.stderr).toContain("quest: 1 failed, 1 cancelled, 1 skipped\n");
});

/** A fast test running `format` after a setup step of its own, and a main one running after another. */
const phased = (format: string, build: string, tier = "pr") =>
	[
		`[tests.format]\ntier = "${tier}"\nphase = "fast"\nrun = ${JSON.stringify(format)}\nnix = false\nafter = ["fmt-setup"]\n`,
		`[tests.build]\ntier = "${tier}"\nrun = ${JSON.stringify(build)}\nnix = false\nafter = ["build-setup"]\n`,
		'[setup.fmt-setup]\nrun = "echo fmt-setup"\nnix = false\n',
		'[setup.build-setup]\nrun = "echo build-setup"\nnix = false\n',
	].join("");

for (const tier of ["pr", "gate"] as const)
	test.if(posix)(`a ${tier} run's failing fast phase starts no main-phase task`, async () => {
		const dir = repository({ "quest.toml": phased("exit 1", "echo never") });
		const out = await runIn(dir, { tier, all: true });
		expect(out.code).toBe(1);
		expect(out.stdout).toBe("fmt-setup   | fmt-setup\n");
		expect(out.stderr).toContain("quest: build-setup skipped, since format did not pass\n");
		expect(out.stderr).toContain("quest: build skipped, since format did not pass\n");
		expect(out.stderr).toContain("quest: 1 passed, 1 failed, 2 skipped\n");
	});

test.if(posix)("a passing fast phase finishes before any main-phase task starts", async () => {
	// Without the barrier, build would start alongside format and find no mark.
	const dir = repository({
		".gitignore": "done\n",
		"quest.toml": phased("sleep 0.2; touch done", "test -e done"),
	});
	const out = await runIn(dir, { tier: "gate", all: true });
	expect(out.code, out.stderr).toBe(0);
	expect(out.stderr).toContain("quest: 4 passed\n");
});

for (const tier of ["nightly", "release-gate", "weekly"] as const)
	test.if(posix)(`a ${tier} run starts its main-phase tasks whatever the fast phase does`, async () => {
		const dir = repository({ "quest.toml": phased("exit 1", "echo built", tier === "weekly" ? "weekly" : "pr") });
		const out = await runIn(dir, { tier, all: true });
		expect(out.code).toBe(1);
		expect(out.stdout).toContain("build       | built\n");
		expect(out.stderr).not.toContain("skipped");
	});

test.if(posix)("--no-phases starts both phases at once, and --fail-fast still stops the main one", async () => {
	// format fails only once build has started, which waits for nothing; with phases, the run would never end.
	const dir = repository({
		".gitignore": "started\n",
		"quest.toml": phased("while [ ! -e started ]; do sleep 0.01; done; exit 1", "touch started; exec sleep 300"),
	});
	const out = await runIn(dir, { tier: "gate", all: true, phases: false, failFast: true });
	expect(out.code).toBe(1);
	expect(out.stderr).toContain("quest: format failed");
	expect(out.stderr).toContain("quest: build cancelled in 0.0s: exit 143\n");
	expect(out.stderr).not.toContain("skipped");
});

test.if(posix)(
	"a fast cache hit starts the main phase at once, and neither phase's digest reads the other's",
	async () => {
		const dir = repository({
			"flake.nix": "{}",
			"fmt/a": "1",
			"src/a": "1",
			"quest.toml":
				// Declared first, so the scan reaches build before format's hit replays.
				'[tests.build]\ntier = "pr"\nrun = "echo built"\npaths = ["src/"]\n' +
				'[tests.format]\ntier = "pr"\nphase = "fast"\nrun = "echo formatted"\npaths = ["fmt/"]\n',
		});
		const env = { XDG_CACHE_HOME: tempDir() };
		const go = () => runIn(dir, { tier: "gate", all: true, cache: true }, env);
		expect(ran(await go())).toEqual(["build  | built", "format | formatted"]);
		expect(ran(await go())).toEqual([]);
		write(dir, { "src/a": "2" });
		const main = await go();
		expect(main.code, main.stderr).toBe(0);
		expect(ran(main)).toEqual(["build  | built"]);
		write(dir, { "fmt/a": "2" });
		expect(ran(await go())).toEqual(["format | formatted"]);
	},
);

// The real gate, on a host with room for both. broken fails only once slow runs, which then ignores the first
// signal, so only fail-fast's second one, after its grace, ends the run.
test.if(posix)("fail-fast stops a task that ignores SIGTERM under an enclosing gate", async () => {
	const fifo = join(tempDir(), "started");
	execFileSync("mkfifo", [fifo]);
	const dir = repository({
		"quest.toml": [
			task("slow", `trap '' TERM; echo "$$" > ${quote(fifo)}; sleep 300 & wait`),
			task("broken", `read -r pid < ${quote(fifo)}; echo "$pid" > .git/slow; exit 1`),
		].join(""),
	});
	const env = { ...process.env, ...admittedEnv() };
	const options = { all: true, failFast: true, grace: 100 };
	const roomy: typeof gate = (command, options) => gate(command, { ...options, host: testHost() });
	const out = await runIn(dir, options, env, undefined, undefined, undefined, roomy);
	expect(out.code, out.stderr).toBe(1);
	await terminated(readFileSync(join(dir, ".git", "slow"), "utf8").trim());
});

// The terminal interrupts only the outer gate, which passes it to its command's session, and so does each gate below.
// A job-control shell gives `quest test` a group of its own in that session.
test.if(process.platform === "linux")("terminal Ctrl-C reaches tasks under an outer gate's scope", async () => {
	const dir = repository({
		"quest.toml": task("task", `exec ${quote(process.execPath)} leaf.js`),
		"leaf.js": INTERRUPTS,
	});
	const bin = realQuest();
	const owner = join(tempDir(), "owner.ts");
	const source = (path: string) => JSON.stringify(fileURLToPath(new URL(path, import.meta.url)));
	writeFileSync(
		owner,
		`import { interrupts } from ${source("../src/sys/interrupt.ts")};
		import { scopeUnit, supervise } from ${source("../src/sys/supervise.ts")};
		process.exit(await supervise(process.argv.slice(2), process.env, interrupts(), { unit: scopeUnit() }));`,
	);
	const command = [
		process.execPath,
		`--config=${fileURLToPath(new URL("../../../bunfig.toml", import.meta.url))}`,
		owner,
		...["bash", "-c", 'set -m; "$@"; exit $?', "bash"],
		join(bin, "quest"),
		...["--root", dir, "test", "--tier", "pr", "--all", "--no-cache"],
	];
	const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...admittedEnv() };
	const result = await onTerminal(command, "\x03", env);
	expect(result.output).toContain("interrupts=1");
	expect(result.code).toBe(130);
});

test.if(posix)("tasks get the tier, the merge base, and their environment inside the shell", async () => {
	const dir = repository({
		"quest.toml": task(
			"env",
			'echo "$QUEST_TIER $QUEST_BASE $FOO $PATH $(greet)"',
			`environment = { FOO = "it's", PATH = "/elsewhere", BASH_ENV = "setup.sh" }`,
		),
		// The task's Bash reads it as it starts.
		"setup.sh": "greet() { echo hello; }\n",
	});
	const base = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	write(dir, { "new.txt": "untracked" });
	// The gate still finds its programs on the caller's PATH; the task sees its own.
	const out = await runIn(dir, { tier: "gate" });
	expect(out.stdout).toBe(`env | gate ${base} it's /elsewhere hello\n`);
	expect(out.stderr).toContain(`quest: base origin/main (${base.slice(0, 12)}), 1 changed paths\n`);
	// Setting the environment starts no other Bash, which would run an inherited BASH_ENV a second time, in or
	// out of the dev shell.
	const counter = join(tempDir(), "count");
	const startup = join(tempDir(), "startup.sh");
	writeFileSync(startup, `echo ran >> ${quote(counter)}\n`);
	const once = repository({
		"flake.nix": "{}",
		"quest.toml": `${task("plain", 'echo "$FOO"', 'environment = { FOO = "bar" }')}[tests.nixed]\ntier = "pr"\nrun = 'echo "$FOO"'\nenvironment = { FOO = "baz" }\n`,
	});
	const inherited = await runIn(once, { all: true }, { BASH_ENV: startup });
	expect(inherited.stdout.split("\n").sort()).toEqual(["", "nixed | baz", "plain | bar"]);
	expect(inherited.log).toContain(`nix develop ${once} --command env FOO=baz bash -eo pipefail -c echo "$FOO"`);
	expect(readFileSync(counter, "utf8")).toBe("ran\nran\n");
	// --all sets no base, even one a run around this one set.
	expect((await runIn(dir, { all: true }, { QUEST_BASE: "outer" })).stdout).toBe("env | pr  it's /elsewhere hello\n");
});

/** The variables of a Windows host with a default Git for Windows, whose Bash and `env` are not on PATH, but WSL's is. */
function windowsHost(): NodeJS.ProcessEnv {
	const wsl = join(tempDir(), "WindowsApps");
	mkdirSync(wsl);
	writeFileSync(join(wsl, "bash.exe"), "");
	const core = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
	const path = [wsl, win32.join(core, "..", "..", "..", "cmd")];
	const { PATH: _, ...env } = Object.fromEntries(
		Object.entries(process.env).map(([name, value]) => [name.toUpperCase() === "PATH" ? "PATH" : name, value]),
	);
	return { ...env, PATH: path.join(win32.delimiter) };
}

test.if(!posix)("a Windows task's environment reaches its Bash alone, with neither it nor env on PATH", async () => {
	const dir = repository({
		"quest.toml":
			task(
				"env",
				'echo "$FOO|$QUEST_WORKERS|$PATH|$(greet)"',
				`environment = { FOO = "it's", QUEST_WORKERS = "7", PATH = 'C:\\elsewhere', BASH_ENV = "setup.sh" }`,
			) + task("plain", 'echo "$FOO|$QUEST_WORKERS|$(uname -o)"'),
		"setup.sh": "greet() { echo hello; }\n",
	});
	const env = { ...windowsHost(), QUEST_WORKERS: "1" };
	const out = await runIn(dir, { all: true }, env, undefined, undefined, undefined, gate);
	expect(out.code, out.stderr).toBe(0);
	const [own, plain] = ran(out);
	expect(own).toMatch(/^env {3}\| it's\|7\|\S*\/c\/elsewhere\|hello$/);
	expect(plain).toBe("plain | |1|Msys");
});

test.if(!posix)("a JS report's Windows paths belong to the packages holding them", async () => {
	const suite = (path: string) => `<testsuite name="${path}"><testcase name="t"/></testsuite>`;
	const dir = repository({
		...jsFiles({ "packages/a": { name: "@s/a" }, "packages/b": { name: "b" } }, {}),
		"packages/a/src/index.ts": "",
		"packages/b/src/index.ts": "",
		"suites.xml": `<testsuites>${suite("packages\\a\\x.test.ts")}${suite(".\\packages\\b\\y.test.ts")}</testsuites>`,
		".gitignore": "out.xml\n",
		"quest.toml": task("test", 'echo "$(< suites.xml)" > out.xml', 'workspace = "js"\njunit = "out.xml"'),
	});
	const report = join(tempDir(), "report");
	const go = () => runIn(dir, { all: true, report }, windowsHost(), undefined, undefined, undefined, gate);
	const out = await go();
	expect(out.code, out.stderr).toBe(0);
	const suites = readdirSync(join(report, "test"))
		.sort()
		.map((name) => readJunit(readFileSync(join(report, "test", name, "junit.xml"), "utf8")).map((each) => each.suite));
	expect(suites).toEqual([["packages\\a\\x.test.ts"], [".\\packages\\b\\y.test.ts"]]);
	rmSync(report, { recursive: true });
	write(dir, { "suites.xml": `<testsuites>${suite("shared\\z.test.ts")}</testsuites>` });
	expect((await go()).stderr).toContain("outside the packages it was asked to run");
});

test.if(!posix)("a Windows pass that rewrites a tracked executable script unchanged is cached", async () => {
	const dir = repository({
		"mise.toml": "[tools]\n",
		"mise.lock": "",
		"run.sh": "echo ran\n",
		"quest.toml":
			'[tests.a]\ntier = "pr"\ntoolchain = "mise"\nrun = \'text=$(< run.sh); echo "$text" > run.sh; source ./run.sh\'\npaths = ["run.sh"]\n',
	});
	const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" });
	git("update-index", "--chmod=+x", "run.sh");
	git("commit", "-q", "-m", "executable");
	git("config", "core.autocrlf", "true");
	const mise = which("mise", process.env)!;
	const host = windowsHost();
	const env = { ...host, PATH: `${host.PATH};${win32.dirname(mise)}`, XDG_CACHE_HOME: tempDir() };
	const go = () =>
		runIn(dir, { all: true, cache: true, remoteCache: false }, env, undefined, undefined, undefined, gate);
	const first = await go();
	expect(first.code, first.stderr).toBe(0);
	expect(first.stderr).not.toContain("is not cached");
	expect(ran(first)).toEqual(["a | ran"]);
	const second = await go();
	expect(second.stderr).toContain("quest: a passed, cached (hit)\n");
	expect(ran(second)).toEqual([]);
});

test.if(posix)("the base is --base, else QUEST_LAND_BASE, else origin and [repo] merge", async () => {
	const dir = repository({
		"quest.toml": `[repo]\nmerge = "trunk"\n${task("a", "echo a", 'paths = ["a/"]')}${task("b", "echo b", 'paths = ["b/"]')}`,
	});
	execFileSync("git", ["-C", dir, "update-ref", "refs/remotes/origin/trunk", "HEAD"], { stdio: "ignore" });
	write(dir, { "a/x": "1" });
	execFileSync("git", ["-C", dir, "add", "-A"], { stdio: "ignore" });
	execFileSync("git", ["-C", dir, "commit", "-q", "-m", "a"], { stdio: "ignore" });
	execFileSync("git", ["-C", dir, "tag", "after-a"], { stdio: "ignore" });
	write(dir, { "b/x": "1" });
	// origin/trunk is before both changes.
	expect((await runIn(dir)).stdout.split("\n").sort()).toEqual(["", "a | a", "b | b"]);
	expect((await runIn(dir, {}, { QUEST_LAND_BASE: "after-a" })).stdout).toBe("b | b\n");
	expect((await runIn(dir, { base: "after-a" }, { QUEST_LAND_BASE: "origin/trunk" })).stdout).toBe("b | b\n");
	const missing = runIn(dir, { base: "nowhere" });
	await expect(missing).rejects.toThrow("cannot find the merge base of nowhere and HEAD");
});

test.if(posix)("the base falls back as quest changed's does offline, never asking gh", async () => {
	const dir = repository({ "quest.toml": `[repo]\nmerge = "trunk"\n${task("a", "echo a")}` });
	const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" });
	for (const name of ["trunk", "dev", "stable"]) git("update-ref", `refs/remotes/origin/${name}`, "HEAD");
	git("remote", "add", "origin", dir);
	const bin = tempDir();
	const asked = join(bin, "asked");
	writeFileSync(join(bin, "gh"), `${SH}\n: > ${quote(asked)}\n`, { mode: 0o755 });
	const based = async (ref: string, env: NodeJS.ProcessEnv = {}) => {
		const PATH = `${stubs().bin}:${bin}:${process.env.PATH}`;
		expect((await runIn(dir, {}, { PATH, ...env })).stderr).toContain(`quest: base ${ref} (`);
		expect(resolveBase(dir, undefined, { PATH, ...env }, { merge: () => "trunk", lookupPr: false })).toBe(ref);
	};
	await based("origin/trunk");
	await based("origin/dev", { GITHUB_BASE_REF: "dev" });
	await based("HEAD", { GITHUB_BASE_REF: "dev", QUEST_LAND_BASE: "HEAD" });
	git("branch", "--set-upstream-to=origin/stable");
	await based("origin/stable");
	await based("origin/dev", { GITHUB_BASE_REF: "dev" });
	expect(existsSync(asked)).toBe(false);
});

test.if(posix)(
	"a quest.toml change runs only the tasks it declares anew, or every one without a valid base",
	async () => {
		const a = task("a", "echo a", 'paths = ["a/"]');
		const b = task("b", "echo b", 'paths = ["b/"]');
		const c = task("c", "echo c", 'paths = ["c/"]\nafter = ["b"]');
		const dir = repository({ "quest.toml": a + b + c });
		write(dir, { "quest.toml": a + b.replace("echo b", "echo new") + c });
		expect(ran(await runIn(dir))).toEqual(["b | new", "c | c"]);
		write(dir, { "quest.toml": `${a}${b}${c}${task("d", "echo d", 'paths = ["d/"]')}` });
		expect(ran(await runIn(dir))).toEqual(["d | d"]);
		write(dir, { "quest.toml": a + b });
		expect((await runIn(dir)).stderr).toContain("quest: no task to run\n");
		// A base manifest that no longer parses, like one the base lacks, leaves nothing to compare with.
		for (const base of ["[tests.a]\n", null]) {
			if (base === null) rmSync(join(dir, "quest.toml"));
			else write(dir, { "quest.toml": base });
			execFileSync("git", ["-C", dir, "commit", "-qam", "broken"], { stdio: "ignore" });
			write(dir, { "quest.toml": a + b });
			expect(ran(await runIn(dir, { base: "HEAD" }))).toEqual(["a | a", "b | b"]);
			execFileSync("git", ["-C", dir, "add", "-A"], { stdio: "ignore" });
		}
	},
);

test.if(posix)("query prints one matrix entry per task and platform and runs nothing", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"quest.toml": [
			'[tests.build]\ntier = "pr"\nrun = "touch ran"\ncaches = ["mbx"]\n',
			'[tests.test]\ntier = "gate"\ntags = ["test"]\nrun = "touch ran"\nafter = ["build"]\nos = ["linux"]\ncapabilities = ["kvm"]\n',
		].join(""),
	});
	const out = await runIn(dir, { tier: "gate", all: true, json: true, platforms: ["linux/aarch64", "macos/aarch64"] });
	expect(out.code).toBe(0);
	expect(described(testOutput, JSON.parse(out.stdout))).toEqual({
		include: [
			{
				task: "build",
				os: "linux",
				arch: "aarch64",
				platform: "linux/aarch64",
				primary: true,
				scoped: false,
				tier: "pr",
				tags: [],
				after: [],
				toolchain: "nix",
				capabilities: [],
				caches: ["mbx"],
				outputs: [],
			},
			{
				task: "test",
				os: "linux",
				arch: "aarch64",
				platform: "linux/aarch64",
				primary: true,
				scoped: true,
				tier: "gate",
				tags: ["test"],
				after: ["build"],
				toolchain: "nix",
				capabilities: ["kvm"],
				caches: [],
				outputs: [],
			},
			{
				task: "build",
				os: "macos",
				arch: "aarch64",
				platform: "macos/aarch64",
				primary: false,
				scoped: false,
				tier: "pr",
				tags: [],
				after: [],
				toolchain: "nix",
				capabilities: [],
				caches: ["mbx"],
				outputs: [],
			},
		],
	});
	expect(existsSync(join(dir, "ran"))).toBe(false);
	expect(out.log).toEqual([]);
	const tagged = await runIn(dir, {
		tier: "gate",
		all: true,
		json: true,
		platforms: ["linux/aarch64", "macos/aarch64"],
		tags: ["test"],
	});
	expect(JSON.parse(tagged.stdout).include.map(({ task }: { task: string }) => task)).toEqual(["build", "test"]);
});

test.if(posix)("query picks each platform's tasks and what they run after on its own", async () => {
	const dir = repository({
		"quest.toml": [
			task("build", "true", 'paths = ["build/"]\nos = ["linux", "macos"]'),
			task("test", "true", 'paths = ["test/"]\nafter = ["build"]\nos = ["linux"]'),
		].join(""),
	});
	write(dir, { "test/a": "" });
	const out = await runIn(dir, { json: true, platforms: ["linux/aarch64", "macos/aarch64"] });
	// No change picks a macOS task, so the Linux test's build stays on Linux.
	expect(JSON.parse(out.stdout).include.map(({ task, os }: { task: string; os: string }) => `${task}/${os}`)).toEqual([
		"build/linux",
		"test/linux",
	]);
	const only = await runIn(dir, { json: true, platforms: ["linux/aarch64", "macos/aarch64"], only: ["test"] });
	expect(JSON.parse(only.stdout).include).toHaveLength(2);
});

test.if(posix)("a Nix task enters the dev shell unless already in this repository's, and needs flake.nix", async () => {
	const nixTask = '[tests.nixed]\ntier = "pr"\nrun = "echo shell=$IN_NIX_SHELL"\n';
	const dir = repository({
		"flake.nix": "{}",
		"quest.toml": nixTask + task("plain", "echo shell=$IN_NIX_SHELL"),
	});
	const outside = await runIn(dir, { all: true });
	expect(outside.code, outside.stderr).toBe(0);
	expect(outside.stdout.split("\n").sort()).toEqual(["", "nixed | shell=impure", "plain | shell="]);
	expect(outside.log).toContain(`nix develop ${dir} --command bash -eo pipefail -c echo shell=$IN_NIX_SHELL`);
	// Inside this repository's dev shell, Nix only confirms its toolchain, and no task enters the shell.
	const nixCalls = (out: { log: string[] }) => out.log.filter((line) => line.startsWith("nix "));
	const inside = await runIn(dir, { all: true }, entered(dir));
	expect(inside.code).toBe(0);
	expect(nixCalls(inside)).toEqual([
		`nix path-info --derivation ${dir}#devShells.${nixSystem()}.default`,
		"nix derivation show /nix/store/stub-shell.drv",
	]);
	// Another repository's dev shell has the wrong toolchain, and so does another flake's entered from this one, such
	// as `nix develop ../other`, or this one's entered before its toolchain changed.
	const other = await runIn(dir, { all: true }, entered(tempDir()));
	expect(nixCalls(other)).toEqual([expect.stringMatching(/^nix develop /)]);
	const stale = await runIn(dir, { all: true }, entered(dir, "/nix/store/other-shell.drv"));
	expect(nixCalls(stale).slice(2)).toEqual([expect.stringMatching(/^nix develop /)]);
	// A shell entered with no toolchain to compare, such as one older than the check, gets nix develop too.
	const older = await runIn(dir, { all: true }, { IN_NIX_SHELL: "impure", QUEST_DEV_SHELL: dir });
	expect(nixCalls(older).slice(2)).toEqual([expect.stringMatching(/^nix develop /)]);

	const bare = repository({ "quest.toml": nixTask + task("plain", "echo plain") });
	await expect(runIn(bare, { all: true })).rejects.toThrow(
		"quest.toml: nixed run in the Nix dev shell, but there is no flake.nix",
	);
	symlinkSync("missing.nix", join(bare, "flake.nix"));
	await expect(runIn(bare, { all: true })).rejects.toThrow(
		"quest.toml: nixed run in the Nix dev shell, but flake.nix is a symlink, not a regular file",
	);
	rmSync(join(bare, "flake.nix"));
	// A run that picks only tasks without Nix needs neither the flake nor nix.
	const plain = await runIn(bare, { only: ["plain"] });
	expect(plain.code).toBe(0);
	expect(plain.stdout).toBe("plain | plain\n");
});

test.if(posix)("only --json accepts tasks for another platform", async () => {
	const here = nativeOs();
	const other = here === "linux" ? "macos" : "linux";
	const dir = repository({ "quest.toml": task("port", "touch ran", `os = ["${other}"]`) });
	await expect(runIn(dir, { all: true, os: [other] })).rejects.toThrow(
		`quest test executes only this host's (${here}/${nativeArch()}) tasks, not ${other}'s; --json lists any platform's`,
	);
	await expect(runIn(dir, { all: true, os: [here, other] })).rejects.toThrow(`not ${other}'s`);
	expect(existsSync(join(dir, "ran"))).toBe(false);
	const query = await runIn(dir, { all: true, os: [other], json: true });
	expect(query.code).toBe(0);
	expect([...new Set(JSON.parse(query.stdout).include.map(({ os }: { os: string }) => os))]).toEqual([other]);
});

test.if(posix)("a run targets its own platform, or armv7 where a probe shows the host executes it", () => {
	const bin = tempDir();
	const arm64 = { platform: "linux", arch: "arm64", env: { PATH: bin } } as const;
	const run = (options: Partial<TestOptions>, host: Parameters<typeof targetPlatforms>[1] = arm64) =>
		targetPlatforms({ json: false, ...options }, host);
	expect(run({})).toEqual(["linux/aarch64"]);
	expect(run({ os: ["linux"] })).toEqual(["linux/aarch64"]);
	expect(run({ arch: ["aarch64"] })).toEqual(["linux/aarch64"]);
	expect(run({}, { ...arm64, platform: "win32", arch: "x64" })).toEqual(["windows/x86_64"]);
	expect(() => run({ arch: ["x86_64"] })).toThrow("not x86_64's");
	expect(() => run({ platforms: ["linux/aarch64", "linux/armv7"] })).toThrow("not linux/armv7's");
	expect(() => run({}, { ...arm64, platform: "darwin", arch: "x64" })).toThrow("does not support macos/x86_64");
	const armv7: Partial<TestOptions> = { platforms: ["linux/armv7"] };
	expect(() => run(armv7)).toThrow("setarch");
	const probe = (status: number) =>
		writeFileSync(join(bin, "setarch"), `${SH}\n[ "$*" = "linux32 true" ] && exit ${status}\nexit 9\n`, {
			mode: 0o755,
		});
	probe(1);
	expect(() => run(armv7)).toThrow("this host cannot execute linux/armv7");
	probe(0);
	expect(run(armv7)).toEqual(["linux/armv7"]);
	expect(run({ os: ["linux"], arch: ["armv7"] })).toEqual(["linux/armv7"]);
	expect(() => run(armv7, { ...arm64, arch: "x64" })).toThrow("not linux/armv7's");
	// A query names any platform and probes nothing.
	expect(run({ json: true, os: ["linux"] })).toEqual(["linux/aarch64", "linux/x86_64", "linux/armv7"]);
	expect(() => run({ json: true, os: ["macos"], arch: ["armv7"] })).toThrow("no supported platform");
});

test.if(posix)("a task after another platform's needs that one's outputs in place, and is never cached", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"quest.toml": [
			task("build", "touch built", 'platforms = ["windows/x86_64"]\noutputs = ["out/bin", "out/*.txt"]'),
			'[tests.use]\ntier = "pr"\ntoolchain = "nix"\nrun = "cat out/bin"\nafter = ["build"]\ncache = true\n',
		].join(""),
	});
	writeFileSync(join(dir, ".git", "stub-hook"), `touch ${join(dir, "shell-entered")}\n`);
	const env = { XDG_CACHE_HOME: tempDir() };
	await expect(runIn(dir, { all: true, cache: true }, env)).rejects.toThrow(
		"use runs after build, which runs only on windows/x86_64: copy its output out/bin here from there first\nuse runs",
	);
	// The cross-platform output check must run before dev-shell capture or Cargo metadata.
	expect(existsSync(join(dir, "shell-entered"))).toBe(false);
	write(dir, { "out/bin": "made there", "out/a.txt": "" });
	for (const _ of [1, 2]) {
		const run = await runIn(dir, { all: true, cache: true }, env);
		expect(run.code, run.stderr).toBe(0);
		expect(run.stdout).toBe("use | made there\n");
		expect(run.stderr).toContain("use is not cached, since it reads what build wrote on another platform");
	}
	expect(existsSync(join(dir, "built"))).toBe(false);
});

test.if(posix)("an included manifest edit does not select its package alongside a changed sibling", async () => {
	const dir = repository({
		"package.json": '{"workspaces":["a","b"]}',
		"bun.lock": '{"lockfileVersion":1,"workspaces":{"":{},"a":{"name":"a"},"b":{"name":"b"}},"packages":{}}',
		"a/package.json": '{"name":"a"}',
		"b/package.json": '{"name":"b"}',
		"quest.toml": `[repo]\ninclude = ["a/quest.toml"]\n${task("js", 'echo "$QUEST_UNITS"', 'workspace = "js"')}`,
		"a/quest.toml": task("other", "echo other"),
	});
	write(dir, { "a/quest.toml": task("other", "echo edited"), "b/x.ts": "" });
	expect(ran(await runIn(dir, { only: ["js"] }))).toEqual(["js | b"]);
});

test.if(posix)("a workspace task that hands over outputs runs every unit, whatever changed", async () => {
	const dir = repository({
		"package.json": '{"workspaces":["a","b"]}',
		"bun.lock": '{"lockfileVersion":1,"workspaces":{"":{},"a":{"name":"a"},"b":{"name":"b"}},"packages":{}}',
		"a/package.json": '{"name":"a"}',
		"b/package.json": '{"name":"b"}',
		"quest.toml": task("js", 'echo "$QUEST_PLATFORM $QUEST_UNITS"', 'workspace = "js"\noutputs = ["out/"]'),
	});
	write(dir, { "a/x.ts": "" });
	const out = await runIn(dir, { only: ["js"] });
	const here = targetPlatforms({ json: false }, process)[0];
	expect(out.stdout.trim().split("\n").sort(), out.stderr).toEqual([`js | ${here} a`, `js | ${here} b`]);
});

test.if(posix)(
	"an included manifest's tasks run, an edit to one picks only its own, and a link to one is refused",
	async () => {
		const dir = repository({
			"quest.toml": `[repo]\ninclude = ["rs/quest.toml"]\n${task("any", "echo any")}`,
			"rs/quest.toml": task("rs", "echo rs", 'paths = ["src/"]'),
		});
		expect(ran(await runIn(dir, { all: true }))).toEqual(["any | any", "rs  | rs"]);
		write(dir, { "rs/quest.toml": task("rs", "echo edited", 'paths = ["src/"]') });
		expect(ran(await runIn(dir))).toEqual(["rs | edited"]);
		// Neither the file nor a directory above it may be a link.
		renameSync(join(dir, "rs"), join(dir, "real"));
		symlinkSync("real", join(dir, "rs"));
		await expect(runIn(dir, { all: true })).rejects.toThrow("rs/quest.toml: must be a regular file, not a symlink");
	},
);

const METRICS = JSON.stringify({
	units: { latency: "ns" },
	samples: [{ metrics: { bench: { latency: { value: 1 } } } }],
});

test.if(posix)("a task's reports are checked and copied, and a stale one never counts", async () => {
	const dir = repository({
		"quest.toml": [
			task(
				"good",
				`echo '<testsuites/>' > out/good.xml; echo '${METRICS}' > out/good.json`,
				'junit = "out/good.xml"\nmetrics = "out/good.json"',
			),
			task("lazy", "true", 'junit = "out/lazy.xml"'),
			task(
				"bad",
				"echo '[1]' > out/bad.json; echo '<testsuites/>' > out/bad.xml",
				'metrics = "out/bad.json"\njunit = "out/bad.xml"',
			),
			// A malformed report fails the run, not the task, so a task after it still runs.
			task("after", "echo after", 'after = ["bad"]'),
		].join(""),
		// An earlier run's report, which lazy must not pass off as its own.
		"out/lazy.xml": "<stale/>",
	});
	// A report directory already in use, such as the checkout itself, is refused before anything runs.
	await expect(runIn(dir, { all: true, report: dir })).rejects.toThrow(`--report ${dir} already exists`);
	const report = join(tempDir(), "report");
	const out = await runIn(dir, { all: true, report });
	expect(out.code).toBe(1);
	expect(out.stderr).toContain("quest: lazy failed in 0.0s: it did not write out/lazy.xml\n");
	expect(out.stderr).toContain("quest: bad left out out/bad.json is malformed: it is not an object\n");
	expect(out.stderr).toContain("quest: bad passed in 0.0s\n");
	expect(out.stdout).toContain("after | after\n");
	expect(out.stderr).toContain(
		"quest: 1 malformed report left out:\n  bad: out/bad.json is malformed: it is not an object\n",
	);
	expect(readFileSync(join(report, "good", "junit.xml"), "utf8")).toBe("<testsuites/>\n");
	expect(readFileSync(join(report, "good", "metrics.json"), "utf8")).toBe(`${METRICS}\n`);
	expect(readFileSync(join(report, "bad", "junit.xml"), "utf8")).toBe("<testsuites/>\n");
	expect(existsSync(join(report, "bad", "metrics.json"))).toBe(false);
	expect(existsSync(join(report, "lazy"))).toBe(false);
});

test("a report Kixel Quest's reader would refuse is named", () => {
	const problem = (name: "junit.xml" | "metrics.json", text: string | Uint8Array) =>
		reportProblem(name, typeof text === "string" ? Buffer.from(text) : text);
	const sample = (metrics: unknown, extra = {}) =>
		JSON.stringify({ units: { latency: "ns" }, samples: [{ metrics, ...extra }] });
	const latency = (metric: unknown) => sample({ bench: { latency: metric } });
	const nextest = [
		`\ufeff<?xml version="1.0"?>`,
		`<!-- nextest -->`,
		`<testsuites><testsuite name="a"><testcase name="x"><failure/></testcase></testsuite></testsuites>`,
		``,
	].join("\n");
	for (const [name, text] of [
		["junit.xml", nextest],
		["junit.xml", "<testsuites/>"],
		["metrics.json", METRICS],
		["metrics.json", latency({ value: 2, lower_value: 1, upper_value: 3 })],
		["metrics.json", sample({ bench: { latency: { value: 1 } } }, { commit: "a".repeat(40) })],
	] as const)
		expect(problem(name, text), text).toBeNull();
	const refused: [string, "junit.xml" | "metrics.json", string | Uint8Array][] = [
		["it is not UTF-8", "junit.xml", Buffer.from([0xff, 0xfe, ...Buffer.from("<testsuites/>", "utf16le")])],
		["its root is report, not testsuites or testsuite", "junit.xml", "<report/>"],
		["a testcase has no name", "junit.xml", "<testsuite><testcase/></testsuite>"],
		["a testcase is outside a testsuite", "junit.xml", '<testsuites><testcase name="x"/></testsuites>'],
		[
			"a testcase is outside a testsuite",
			"junit.xml",
			'<testsuite><testcase name="a"><failure/><testcase name="b"/></testcase></testsuite>',
		],
		["it declares a DTD", "junit.xml", '<!DOCTYPE x [<!ENTITY a "b">]><testsuites/>'],
		["it is not JSON", "metrics.json", '{"units": {'],
		["it is not an object", "metrics.json", "[1]"],
		['the file has an unknown field "ms"', "metrics.json", '{"ms": 1}'],
		["units is not an object", "metrics.json", '{"samples": []}'],
		["samples is not a non-empty list", "metrics.json", '{"units": {}, "samples": []}'],
		["measure latency's unit is not a string", "metrics.json", '{"units": {"latency": 1}, "samples": [{}]}'],
		["sample 0's commit is not a full commit ID", "metrics.json", sample({}, { commit: "abc" })],
		["sample 0's bench size has no unit", "metrics.json", sample({ bench: { size: { value: 1 } } })],
		["sample 0's bench latency's value is not a finite number", "metrics.json", latency({ value: null })],
		["sample 0's bench latency's value is outside its bounds", "metrics.json", latency({ value: 1, lower_value: 2 })],
		[`sample 0's bench latency has an unknown field "unit"`, "metrics.json", latency({ value: 1, unit: "ns" })],
	];
	for (const [why, name, text] of refused) expect(problem(name, text), why).toBe(why);
	// A truncated file is not well formed.
	expect(problem("junit.xml", "<testsuites><testsuite>")).toMatch(/Missing closing tag/);
});

// The real CLI and the real gate, admitted at once so a loaded host does not hold the test.
test.if(posix)("quest test runs a fixture repository's quest.toml end to end", async () => {
	const dir = repository({
		"quest.toml": [
			'[repo]\ninvalidate_all = ["shared/"]\n',
			task("build", "mkdir -p out; echo built > out/build", 'paths = ["src/"]'),
			task(
				"test",
				"cat out/build; echo '<testsuites/>' > out/junit.xml",
				'after = ["build"]\npaths = ["test/"]\njunit = "out/junit.xml"',
			),
			task("docs", "echo docs", 'paths = ["docs/"]'),
			task("nightly", "echo nightly", 'tier = "nightly"').replace('tier = "pr"\n', ""),
		].join(""),
	});
	write(dir, { "test/a.ts": "" });
	const bin = realQuest();
	const report = join(tempDir(), "report");
	const { PATH, XDG_STATE_HOME } = process.env;
	Object.assign(process.env, { PATH: `${bin}:${PATH}`, ...admittedEnv() });
	let stdout = "";
	let stderr = "";
	try {
		const code = await main(["--root", dir, "test", "--tier", "gate", "--os", nativeOs(), "--report", report], {
			stdout: (text) => {
				stdout += text;
			},
			stderr: (text) => {
				stderr += text;
			},
		});
		expect(code, stderr).toBe(0);
	} finally {
		Object.assign(process.env, { PATH, XDG_STATE_HOME });
		delete process.env.QUEST_GATE_LEASE;
	}
	// test/ picks test, which pulls in build; docs and the nightly task stay out.
	expect(stdout).toBe("test  | built\n");
	expect(stderr).toContain("quest: 2 passed\n");
	expect(readFileSync(join(report, "test", "junit.xml"), "utf8")).toBe("<testsuites/>\n");
});

test.if(posix)("a scoped quest test fails when a producer changes the input a downstream check reads", () => {
	const dir = repository({
		".gitignore": "out/\n",
		"src/value": "original\n",
		"test/expected": "original\n",
		"quest.toml": [
			task("build", "mkdir -p out; cp src/value out/value", 'paths = ["src/"]'),
			task("bundle", "cp out/value out/bundle", 'paths = ["bundle/"]\nafter = ["build"]'),
			task("verify", "cmp out/bundle test/expected", 'paths = ["test/"]\nafter = ["bundle"]'),
			task("sibling", "echo sibling", 'paths = ["other/"]\nafter = ["build"]'),
		].join(""),
	});
	const bin = realQuest();
	const scoped = () =>
		spawnSync(join(bin, "quest"), ["--root", dir, "test", "--tier", "gate", "--base", "HEAD"], {
			encoding: "utf8",
			env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...admittedEnv() },
		});

	write(dir, { "src/value": "changed\n" });
	const producer = scoped();
	expect(producer.status, producer.stderr).toBe(1);
	expect(readFileSync(join(dir, "out", "bundle"), "utf8")).toBe("changed\n");
	expect(producer.stderr).toContain("verify failed");

	write(dir, { "src/value": "original\n", "README.md": "unrelated\n" });
	const unrelated = scoped();
	expect(unrelated.status, unrelated.stderr).toBe(0);
	expect(unrelated.stderr).not.toContain(" started");

	rmSync(join(dir, "README.md"));
	write(dir, { "test/expected": "changed\n" });
	const consumer = scoped();
	expect(consumer.status, consumer.stderr).toBe(1);
	const started = consumer.stderr.split("\n").filter((line) => line.endsWith(" started"));
	expect(started).toEqual(["quest: build started", "quest: bundle started", "quest: verify started"]);
});

/** The public key of Kixel Quest's cache. */
const KEY = "nix.kixel.quest-2:VxG5pPqlpBKsAoH+pudaBvTehL5DRBbkMtblKZnK8qY=";

/** What `quest check` reports for this quest.toml beside this flake.nix, or none. */
const manifestProblemsOf = (manifest: string, flake: string | null) =>
	manifestProblems((path) => {
		if (path === "quest.toml") return { kind: "file", text: manifest };
		return path === "flake.nix" && flake !== null ? { kind: "file", text: flake } : null;
	});

test("quest.toml needs flake.nix and Kixel Quest's cache only for the features it declares", () => {
	const nixTask = '[tests.a]\ntier = "pr"\nrun = "x"\n';
	const nixFmt = '[fmt]\nrun = "x"\n';
	const shell = '[repo]\nshell = ["nix/"]\n';
	const cache = '[repo]\ncache = ["packages.default"]\n';
	const taskCache = '[repo]\ntask_cache = "public"\n';
	for (const manifest of [
		"[repo]\nauto_merge = false\n",
		`${nixFmt}nix = false\n`,
		task("a", "true"),
		`${taskCache}${task("a", "true")}`,
	])
		expect(manifestProblemsOf(manifest, null), manifest).toEqual([]);

	const off = (names: string) => `; set nix = false on ${names} to run without Nix`;
	for (const [manifest, features, fix] of [
		[nixTask, "a", off("a")],
		[nixFmt, "[fmt]", off("[fmt]")],
		[shell, "[repo] shell", ""],
		[cache, "[repo] cache", ""],
		[`${shell}${nixTask}${task("b", "true")}${nixFmt}`, "a, [fmt], [repo] shell", off("a, [fmt]")],
	] as const)
		expect(manifestProblemsOf(manifest, null), manifest).toEqual([
			`quest.toml: Nix is needed by ${features}, but there is no flake.nix at its root${fix}`,
		]);

	for (const manifest of [nixTask, nixFmt, shell, task("a", "true")])
		expect(manifestProblemsOf(manifest, "{ }"), manifest).toEqual([]);
	for (const [manifest, feature] of [
		[cache, "[repo] cache"],
		[`${taskCache}${nixTask}`, "[repo] task_cache"],
		[`${taskCache}${nixFmt}`, "[repo] task_cache"],
		[`${taskCache}shell = ["nix/"]\n`, "[repo] task_cache"],
	] as const) {
		expect(manifestProblemsOf(manifest, "{ }"), manifest).toEqual([
			`quest.toml: ${feature} uses Kixel Quest's Nix cache, so flake.nix's nixConfig must list https://nix.kixel.quest in extra-substituters`,
		]);
		expect(manifestProblemsOf(manifest, CACHED_FLAKE), manifest).toEqual([]);
	}
});

test("a repository with [repo] cache substitutes from Kixel Quest's cache in nixConfig", () => {
	const problems = (flake: string) => manifestProblemsOf('[repo]\ncache = ["packages.default"]\n', flake);
	const missing = [
		"quest.toml: [repo] cache uses Kixel Quest's Nix cache, so flake.nix's nixConfig must list https://nix.kixel.quest in extra-substituters",
	];
	const untrusted = [
		`quest.toml: [repo] cache uses Kixel Quest's Nix cache, so flake.nix's nixConfig must list ${KEY} in extra-trusted-public-keys`,
	];
	expect(problems(CACHED_FLAKE)).toEqual([]);
	// Each lists the cache, and none trusts its key.
	for (const flake of [
		'{ nixConfig.extra-substituters = [ "https://cache.nixos.org" "https://nix.kixel.quest/" ]; }',
		'{ nixConfig = { substituters = [\n # the shared cache\n "https://nix.kixel.quest"\n ]; }; }',
		'{ nixConfig = { "extra-substituters" = [ "https://nix.kixel.quest" ]; extra-trusted-public-keys = [ "k:v" ]; }; }',
		// A space-separated string, as Nix also reads a list setting.
		'{ nixConfig.extra-substituters = "https://cache.nixos.org https://nix.kixel.quest"; }',
		// Strings holding comment and brace characters, and values with their own `;`, before and after it.
		[
			// biome-ignore lint/suspicious/noTemplateCurlyInString: shell or Nix syntax the test runs or parses
			'{ inputs.a.url = "github:o/r#x"; excludes = [ "vendor/*" ]; hook = \'\'echo "${pkgs.x}" }\'\';',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: shell or Nix syntax the test runs or parses
			'  outputs = inputs: with inputs; let a = 1; in { b = "${a}"; };',
			'  nixConfig = { extra-substituters = [ "https://nix.kixel.quest" ]; };',
			'  other = [ "*/generated" ]; }',
		].join("\n"),
		// A `with` whose `;` is inside a bracket, before it.
		'{ outputs = p: { devShells.x = with p; mkShell { }; }; nixConfig.extra-substituters = [ "https://nix.kixel.quest" ]; }',
	])
		expect(problems(flake), flake).toEqual(untrusted);
	const listed = 'nixConfig.extra-substituters = [ "https://nix.kixel.quest" ];';
	for (const keys of [
		`nixConfig.trusted-public-keys = [ "cache.nixos.org-1:x" "${KEY}" ];`,
		`nixConfig = { "extra-trusted-public-keys" = "cache.nixos.org-1:x ${KEY}"; };`,
	])
		expect(problems(`{ ${listed} ${keys} }`), keys).toEqual([]);
	for (const keys of [
		`# nixConfig.extra-trusted-public-keys = [ "${KEY}" ];`,
		'nixConfig.extra-trusted-public-keys = [ "nix.kixel.quest-1:VxG5pPqlpBKsAoH+pudaBvTehL5DRBbkMtblKZnK8qY=" ];',
		`outputs = _: { nixConfig.extra-trusted-public-keys = [ "${KEY}" ]; };`,
		`nixConfig.extra-substituters2 = [ "${KEY}" ];`,
	])
		expect(problems(`{ ${listed} ${keys} }`), keys).toEqual(untrusted);
	// Nix applies the base setting after extra-<setting>, replacing what it added.
	expect(
		problems(
			`{ ${listed} nixConfig.extra-trusted-public-keys = [ "${KEY}" ]; nixConfig.trusted-public-keys = [ "cache.nixos.org-1:x" ]; }`,
		),
	).toEqual([
		`quest.toml: [repo] cache uses Kixel Quest's Nix cache, so flake.nix's nixConfig must list ${KEY} in trusted-public-keys`,
	]);
	expect(
		problems(
			'{ nixConfig = { substituters = [ "https://cache.nixos.org" ]; extra-substituters = [ "https://nix.kixel.quest" ]; }; }',
		),
	).toEqual([
		"quest.toml: [repo] cache uses Kixel Quest's Nix cache, so flake.nix's nixConfig must list https://nix.kixel.quest in substituters",
	]);
	for (const flake of [
		"{ outputs = _: { }; }",
		'{\n  # nixConfig.extra-substituters = [ "https://nix.kixel.quest" ];\n}',
		'{ nixConfig = { extra-substituters = [ "https://cache.nixos.org" ]; }; shellHook = "https://nix.kixel.quest"; }',
		'{ nixConfig = { extra-trusted-public-keys = [ "https://nix.kixel.quest" ]; }; }',
		'{ nixConfig.extra-substituters = [ "https://nix.kixel.quest.example" ]; }',
		'{ /* nixConfig.extra-substituters = [ "https://nix.kixel.quest" ]; */ }',
		// Nix reads only the top-level nixConfig, not one in outputs or a let.
		'{ outputs = _: { nixConfig.extra-substituters = [ "https://nix.kixel.quest" ]; }; }',
		'{ outputs = _: let a = 1; nixConfig = { extra-substituters = [ "https://nix.kixel.quest" ]; }; in { }; }',
		// A path whose component reads as `in`.
		'{ outputs = _: let dir = ./in/default.nix; nixConfig.extra-substituters = [ "https://nix.kixel.quest" ]; in { }; }',
		// An interpolated path whose text after an interpolation reads as `in`.
		// biome-ignore lint/suspicious/noTemplateCurlyInString: shell or Nix syntax the test runs or parses
		'{ outputs = _: let dir = ./profiles/${"local"}-in; nixConfig.extra-substituters = [ "https://nix.kixel.quest" ]; in { }; }',
		// biome-ignore lint/suspicious/noTemplateCurlyInString: shell or Nix syntax the test runs or parses
		'{ outputs = _: let dir = ./${"x"}/in; nixConfig.extra-substituters = [ "https://nix.kixel.quest" ]; in { }; }',
	])
		expect(problems(flake), flake).toEqual(missing);
});

test.if(posix)("quest check reports a malformed quest.toml, and Nix tasks without flake.nix", async () => {
	const dir = tempDir();
	mkdirSync(join(dir, ".git"));
	write(dir, { "AGENTS.md": `${REFERENCE_LINE}\n`, "quest/README.md": "# Quests\n\n## Goal\n\nWork.\n" });
	// Without --no-stubs, which skips quest.toml, a repository's stubs must be current too.
	expect(await main(["--root", dir, "init"], { stdout: () => {}, stderr: () => {} })).toBe(0);
	const check = async (root = dir, ...flags: string[]) => {
		let stderr = "";
		const code = await main(["--root", root, "check", ...flags], {
			stdout: () => {},
			stderr: (text) => {
				stderr += text;
			},
		});
		return { code, stderr };
	};
	write(dir, { "quest.toml": '[tests.a]\ntier = "pr"\n' });
	expect(await check()).toEqual({ code: 1, stderr: "quest: quest.toml: [tests.a]: missing `run`\n" });
	// A binary built from the merge queue's base passes --no-stubs, and may predate the PR's quest.toml format.
	expect(await check(dir, "--no-stubs")).toMatchObject({ code: 0, stderr: "" });
	write(dir, { "quest.toml": '[repo]\ntask_cache = "public"\n[tests.a]\ntier = "pr"\nrun = "x"\n' });
	expect(await check()).toEqual({
		code: 1,
		stderr:
			"quest: quest.toml: Nix is needed by a, but there is no flake.nix at its root; set nix = false on a to run without Nix\n",
	});
	// A dangling flake symlink is no flake, and a commit holds any symlink only as its target's path.
	symlinkSync("missing.nix", join(dir, "flake.nix"));
	expect(await check()).toEqual({
		code: 1,
		stderr:
			"quest: quest.toml: Nix is needed by a, but flake.nix is a symlink, not a regular file at its root; set nix = false on a to run without Nix\n",
	});
	rmSync(join(dir, "flake.nix"));
	write(dir, { "flake.nix": "{}" });
	expect(await check()).toEqual({
		code: 1,
		stderr:
			"quest: quest.toml: [repo] task_cache uses Kixel Quest's Nix cache, so flake.nix's nixConfig must list https://nix.kixel.quest in extra-substituters\n",
	});
	write(dir, { "flake.nix": CACHED_FLAKE });
	expect((await check()).code).toBe(0);
	// A commit holds a symlink as its target's path, so quest pr land could not read one; neither does quest check.
	write(dir, { "ci/tasks.toml": '[tests.a]\ntier = "pr"\nrun = "x"\n' });
	rmSync(join(dir, "quest.toml"));
	symlinkSync("ci/tasks.toml", join(dir, "quest.toml"));
	expect(await check()).toEqual({
		code: 1,
		stderr: "quest: quest.toml: must be a regular file, not a symlink\n",
	});
	// quest pr land checks quest.toml at a checkout's root without Quest's marker in AGENTS.md, and so does quest check.
	rmSync(join(dir, "quest.toml"));
	write(dir, {
		"quest.toml": '[repo]\ntask_cache = "public"\n[tests.a]\ntier = "pr"\nrun = "x"\n',
		"flake.nix": "{}",
		"AGENTS.md": "# Agents\n",
	});
	expect((await check()).stderr).toContain("flake.nix's nixConfig must list https://nix.kixel.quest");
	// A tree nested in a checkout, such as an example, has no quest.toml of its own.
	const nested = join(dir, "example");
	write(nested, {
		"quest/README.md": "# Quests\n\n## Goal\n\nWork.\n",
		"quest.toml": '[repo]\ntask_cache = "public"\n[tests.a]\ntier = "pr"\nrun = "x"\n',
		"flake.nix": "{}",
	});
	expect(await check(nested)).toMatchObject({ code: 0, stderr: "" });
	rmSync(nested, { recursive: true });
	// A source outside any checkout, as a flake's checks.quest sees the Nix store's copy, is still the repository's.
	rmSync(join(dir, ".git"), { recursive: true });
	expect((await check()).stderr).toContain("flake.nix's nixConfig must list https://nix.kixel.quest");
});

test.if(posix)("a task keys both the working bytes and whether Git tracks them", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"quest.toml": '[tests.read]\ntier = "pr"\nrun = "cat src/a"\npaths = ["src/"]\n',
	});
	const env = { XDG_CACHE_HOME: tempDir() };
	const go = () => runIn(dir, { all: true, cache: true }, env);
	write(dir, { "src/a": "one\n" });
	expect((await go()).stdout).toBe("read | one\n");
	expect((await go()).stderr).toContain("cached (hit) read");
	write(dir, { "src/a": "two\n" });
	expect((await go()).stdout).toBe("read | two\n");
	execFileSync("git", ["-C", dir, "add", "src/a"]);
	expect((await go()).stdout).toBe("read | two\n");
	write(dir, { "src/a": "three\n" });
	expect((await go()).stdout).toBe("read | three\n");
	execFileSync("git", ["-C", dir, "add", "src/a"]);
	expect((await go()).stderr).toContain("cached (hit) read");
	execFileSync("git", ["-C", dir, "rm", "--cached", "src/a"]);
	expect((await go()).stdout).toBe("read | three\n");
});

test.if(posix)(
	"unit_inputs follows Cargo dependencies and preserves exact batches across selection modes",
	async () => {
		const dir = repository({
			"flake.nix": "{}",
			"Cargo.toml": "",
			"Cargo.lock": "",
			"a/Cargo.toml": "",
			"b/Cargo.toml": "",
			"c/Cargo.toml": "",
			"schema/a.json": "{}",
			"quest.toml": `[tests.rs]
tier = "pr"
workspace = "cargo"
run = 'echo "$QUEST_UNITS"'
paths = ["**/*.rs"]
[tests.rs.unit_inputs]
a = ["schema/*.json"]
`,
		});
		writeFileSync(join(dir, ".git", "stub-metadata.json"), metadata(dir, { a: {}, b: {}, c: { deps: ["a"] } }));
		const env = { XDG_CACHE_HOME: tempDir() };
		const go = (options: Partial<TestOptions>) => runIn(dir, { cache: true, ...options }, env);
		expect(ran(await go({ all: true }))).toEqual(["rs | a b c"]);
		const explicit = (...names: string[]) => go({ units: new Set(names) });
		expect(ran(await explicit("c", "a"))).toEqual(["rs | a c"]);
		expect(ran(await explicit("a", "c"))).toEqual([]);
		expect(ran(await explicit("c"))).toEqual(["rs | c"]);
		expect(ran(await explicit("b"))).toEqual(["rs | b"]);
		write(dir, { "schema/a.json": "changed" });
		expect(ran(await go({}))).toEqual(["rs | a c"]);
		expect(ran(await explicit("c", "a"))).toEqual([]);
		expect(ran(await explicit("c"))).toEqual(["rs | c"]);
		expect(ran(await explicit("b"))).toEqual([]);
		expect(ran(await go({ all: true }))).toEqual(["rs | a b c"]);
	},
);

test.if(posix)(
	"dev-shell lookup reuses a verified derivation only for the same tracked shell inputs and repository",
	async () => {
		const dir = repository(shellFiles);
		const { env, calls } = shellLookup();
		expect(await calls(dir)).toBe(2);
		write(dir, { "src/a": "dirty", "package.json": '{"name":"new"}' });
		expect(await calls(dir)).toBe(0);
		expect(await calls(repository(shellFiles))).toBe(2);
		for (const name of ["NIX_CONFIG", "NIX_USER_CONF_FILES", "QUEST_NO_SHELL_ENV_CACHE"])
			expect(await calls(dir, { [name]: "1" }), name).toBe(1);
		for (const options of [{ cache: false }, { localCache: false }])
			expect(await calls(dir, entered(dir, env.STUB_SHELL), options)).toBe(1);
		write(dir, { "quest.toml": shellFiles["quest.toml"].replace("[repo]", "[repo]\nshell_env_cache = false") });
		expect(await calls(dir)).toBe(1);
	},
);

/** `--explain-key` output as each line's hash or reason by its unit and part. */
const explained = (out: { stdout: string }) =>
	Object.fromEntries(
		out.stdout
			.trimEnd()
			.split("\n")
			.map((line) => {
				const [unit, part, ...rest] = line.split(" ");
				return [`${unit} ${part}`, rest.join(" ")];
			}),
	);

test.if(posix)(
	"explain-key names the part of the key that changed, running nothing and printing no value",
	async () => {
		const dir = repository({
			"flake.nix": "{}",
			"quest.toml": `[setup.gen]\nrun = "echo generated"\ninputs = ["schema"]\n
[tests.later]\ntier = "pr"\nrun = "echo later"\nafter = ["gen"]\npaths = ["src/"]\n
[tests.test]\ntier = "pr"\nrun = "echo tested"\npaths = ["src/"]\npass = ["CARGO_HOME"]\nenvironment = { MODE = "hidden-mode" }\n`,
			"src/a": "hidden-a",
			schema: "hidden-schema",
		});
		const home = tempDir();
		write(home, { "config.toml": "[net]\nretry = 2\n" });
		const base: NodeJS.ProcessEnv = { XDG_CACHE_HOME: tempDir(), CARGO_HOME: home, NEXTEST_PROFILE: "hidden-one" };
		const explain = async (env = base, name = "test") => {
			const out = await runIn(dir, { all: true, explainKey: name }, env);
			expect(out.code, out.stderr).toBe(0);
			expect(out.stderr).not.toContain(" started\n");
			expect(out.stdout + out.stderr).not.toMatch(/hidden|retry|echo/);
			return explained(out);
		};
		const first = await explain();
		expect(existsSync(join(base.XDG_CACHE_HOME!, "quest", "tasks.sqlite"))).toBe(false);
		expect(Object.keys(first)).toEqual(
			[
				...["digest", "version", "system", "cpu", "shell", "run", "environment", "environment:MODE"],
				...["variables", "variables:NEXTEST_PROFILE", "variables:RUSTFLAGS"],
				...["cargoConfig", "cargoConfig:home:config.toml", "junit", "metrics", "unit", "files", "after"],
			].map((part) => `test ${part}`),
		);
		expect(first["test cpu"]).toBe("unset");

		// A real run records its pass under the digest explained.
		const run = await runIn(dir, { only: ["test"], all: true, cache: true }, base);
		expect(run.code, run.stderr).toBe(0);
		expect(cachedKeys(base)).toEqual([first["test digest"]!]);

		const changed = (next: Record<string, string>, from = first) =>
			[...new Set([...Object.keys(from), ...Object.keys(next)])].filter((part) => from[part] !== next[part]);
		expect(changed(await explain())).toEqual([]);
		expect(changed(await explain({ ...base, NEXTEST_PROFILE: "hidden-two" }))).toEqual([
			"test digest",
			"test variables",
			"test variables:NEXTEST_PROFILE",
		]);
		for (const [root, path, text, restored, parts] of [
			[dir, "src/a", "hidden-b", "hidden-a", ["files"]],
			[
				home,
				"config.toml",
				"[net]\nretry = 3\n",
				"[net]\nretry = 2\n",
				["cargoConfig", "cargoConfig:home:config.toml"],
			],
		] as const) {
			write(root, { [path]: text });
			expect(changed(await explain())).toEqual(["digest", ...parts].map((part) => `test ${part}`));
			write(root, { [path]: restored });
		}
		const later = await explain(base, "later");
		write(dir, { schema: "hidden-new" });
		expect(changed(await explain(base, "later"), later)).toEqual(["later digest", "later after"]);
		expect(changed(await explain())).toEqual([]);
		write(dir, { ".cargo/config.toml": '[env]\nTOKEN = "hidden-token"\n' });
		expect(changed(await explain())).toEqual(["test digest", "test cargoConfig", "test cargoConfig:repo:config.toml"]);
	},
);

test.if(posix)("explain-key distinguishes Cargo includes without exposing settings or host paths", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"quest.toml": '[tests.test]\ntier = "pr"\nrun = "echo cargo"\npaths = ["src/"]\npass = ["CARGO_HOME"]\n',
	});
	const home = tempDir();
	write(home, {
		config: 'include = ["config.toml"]',
		"config.toml": 'include = [{ path = "host %:one.toml", optional = true }]',
	});
	const env = { XDG_CACHE_HOME: tempDir(), CARGO_HOME: home };
	const explain = async () => {
		const out = await runIn(dir, { all: true, explainKey: "test" }, env);
		expect(out.code, out.stderr).toBe(0);
		for (const value of [dir, home, "hidden", "TOKEN"]) expect(out.stdout + out.stderr).not.toContain(value);
		const lines = out.stdout
			.trim()
			.split("\n")
			.filter((line) => line.includes("cargoConfig:"));
		for (const line of lines) expect(line.split(/\s+/)).toHaveLength(3);
		expect(lines.map((line) => line.split(" ")[1])).toEqual([
			"cargoConfig:home:config",
			"cargoConfig:home:config:include:config.toml",
			"cargoConfig:home:config:include:host%20%25%3Aone.toml",
			"cargoConfig:home:config.toml",
			"cargoConfig:home:config.toml:include:host%20%25%3Aone.toml",
		]);
		return explained(out);
	};
	const keys = [await explain()];
	for (const text of ["", '[env]\nTOKEN = "hidden"', '[env]\nTOKEN = "hidden2"']) {
		write(home, { "host %:one.toml": text });
		keys.push(await explain());
	}
	for (const part of Object.keys(keys[0]!)) {
		const changes = part === "test digest" || part === "test cargoConfig" || part.endsWith("one.toml");
		expect(new Set(keys.map((key) => key[part])).size, part).toBe(changes ? keys.length : 1);
	}
});

test.if(posix)("explain-key isolates Cargo home changes from standalone Rust tasks", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"src/main.rs": "fn main() {}\n",
		"quest.toml": [
			'[tests.format]\ntier = "pr"\nrun = "rustfmt --check src/main.rs"\npaths = ["**/*.rs"]',
			'[tests.compile]\ntier = "pr"\nrun = "rustc src/main.rs"\npaths = ["src/"]',
			'[tests.build]\ntier = "pr"\nrun = "cargo build"\npaths = ["src/"]',
			'[tests.mbx]\ntier = "pr"\nrun = "mbx test"\npaths = ["src/"]',
			'[tests.wrapper]\ntier = "pr"\nrun = "just test"\npaths = ["src/"]',
		].join("\n"),
	});
	// Let Cargo use each host's ~/.cargo instead of the stub dev shell's own Cargo home.
	write(dir, { ".git/stub-hook": "unset CARGO_HOME" });
	const host = (retry: number) => {
		const home = tempDir();
		write(home, { ".cargo/config.toml": `[net]\nretry = ${retry}\n` });
		return { HOME: home, XDG_CACHE_HOME: tempDir() };
	};
	const hosts = [host(1), host(9)];
	const compare = async (name: string, usesCargo: boolean) => {
		const keys = [];
		for (const env of hosts) {
			const out = await runIn(dir, { all: true, explainKey: name }, env);
			expect(out.code, out.stderr).toBe(0);
			const key = explained(out);
			expect(key[`${name} digest`]).toMatch(/^[0-9a-f]{64}$/);
			if (usesCargo) expect(key[`${name} cargoConfig:home:config.toml`]).toBeDefined();
			else expect(out.stdout).not.toContain("cargoConfig");
			keys.push(key[`${name} digest`]);
		}
		expect(keys[0] !== keys[1], name).toBe(usesCargo);
	};
	for (const name of ["format", "compile", "wrapper"]) await compare(name, false);
	for (const name of ["build", "mbx"]) await compare(name, true);
	// A nested fixture manifest does not make a non-Cargo repository a Cargo repository.
	write(dir, { "native/Cargo.toml": "" });
	await compare("wrapper", false);
	// A root manifest does make the same Rust source a Cargo signal.
	write(dir, { "Cargo.toml": "" });
	await compare("wrapper", true);
});

test.if(posix)("explain-key gives a Cargo selection one key, with each crate's digest", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"Cargo.toml": "",
		"Cargo.lock": "",
		"a/Cargo.toml": "",
		"b/Cargo.toml": "",
		"quest.toml": `[tests.rs]\ntier = "pr"\nworkspace = "cargo"\nrun = "echo ran"\n`,
	});
	writeFileSync(join(dir, ".git", "stub-metadata.json"), metadata(dir, { a: {}, b: {} }));
	const digests = async (options: Partial<TestOptions>) => {
		const env = { XDG_CACHE_HOME: tempDir() };
		const out = await runIn(dir, { explainKey: "rs", ...options }, env);
		expect(out.code, out.stderr).toBe(0);
		const { "rs digest": batch, ...rest } = explained(out);
		const units = Object.entries(rest).filter(([part]) => part.endsWith(" digest"));
		expect(batch).toMatch(/^[0-9a-f]{64}$/);
		expect((await runIn(dir, { cache: true, ...options }, env)).code).toBe(0);
		expect(cachedKeys(env).sort()).toEqual(units.map(([, hash]) => hash).sort());
		return units.map(([part]) => part);
	};
	expect(await digests({ all: true })).toEqual(["rs:a digest", "rs:b digest"]);
	expect(await digests({ units: new Set(["b"]) })).toEqual(["rs:b digest"]);
});

test.if(posix)("explain-key says why a task is uncached, and refuses an unknown one", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"quest.toml": [
			'[setup.gen]\nrun = "echo ran"\n',
			'[setup.both]\nrun = "echo ran"\nenvironment = { CARGO_RESOLVER_LOCKFILE_PATH = "x" }\n',
			task("host", "echo ran"),
			'[tests.off]\ntier = "pr"\nrun = "echo ran"\ncache = false\n',
			'[tests.night]\ntier = "nightly"\nrun = "echo ran"\n',
			'[tests.week]\ntier = "weekly"\nrun = "echo ran"\n',
			'[tests.bench]\ntier = "pr"\nrun = "echo ran"\nmetrics = "bench.json"\n',
			'[tests.first]\ntier = "pr"\nrun = "echo ran"\n',
			'[tests.second]\ntier = "pr"\nrun = "echo ran"\nafter = ["first"]\n',
			'[tests.behind]\ntier = "pr"\nrun = "echo ran"\nafter = ["host"]\n',
			'[tests.locked]\ntier = "pr"\nrun = "echo ran"\nenvironment = { CARGO_RESOLVER_LOCKFILE_PATH = "x" }\n',
		].join("\n"),
	});
	const env = { XDG_CACHE_HOME: tempDir() };
	for (const [name, reason, keyed] of [
		["gen", "it is a setup step, which is never cached", true],
		["host", "it runs on the host's own tools, which nothing pins", false],
		["off", "it sets cache = false", true],
		["night", "it is a nightly test that does not set cache = true", true],
		["week", "it is a weekly test, which is never cached", true],
		["bench", "it declares metrics and does not set cache = true", true],
		["first", "second runs after it and it does not set cache = true", true],
		["behind", "it runs after host, whose inputs no digest names", false],
		["locked", "it uses a Cargo lockfile override", false],
	] as const) {
		const out = await runIn(dir, { all: true, explainKey: name }, env);
		expect(out.code, out.stderr).toBe(0);
		expect(out.stderr).not.toContain(" started\n");
		const lines = explained(out);
		expect(lines[`${name} uncached`]).toBe(reason);
		// Its digest still enters those of the tasks after it.
		expect(`${name} digest` in lines, name).toBe(keyed);
	}
	const both = await runIn(dir, { all: true, explainKey: "both" }, env);
	expect(both.stdout).toBe(
		"both uncached it is a setup step, which is never cached\nboth uncached it uses a Cargo lockfile override\n",
	);
	await expect(runIn(dir, { all: true, explainKey: "nope" }, env)).rejects.toThrow(
		"declares no test or setup step named nope",
	);

	const cli = async (...args: string[]) => {
		let stderr = "";
		const code = await main(["--root", dir, "test", "--explain-key", "off", ...args], {
			stdout: () => {},
			stderr: (text) => {
				stderr += text;
			},
		});
		return { code, stderr };
	};
	for (const args of [["--json"], ["--only", "off"], ["--no-cache"]]) {
		const out = await cli(...args);
		expect(out.code).not.toBe(0);
		expect(out.stderr).toContain("cannot be used with");
	}
});

test.if(posix)("a relative path in a Cargo config ties a cache pass to its checkout", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"quest.toml": '[tests.test]\ntier = "pr"\nrun = "echo tested"\npass = ["CARGO_HOME"]\n',
		".cargo/config.toml": '[target.x86_64-unknown-linux-gnu]\nlinker = "../toolchain/cc"\n',
	});
	const [first, second] = [join(tempDir(), "repo"), join(tempDir(), "repo")];
	for (const checkout of [first, second]) execFileSync("git", ["clone", "-q", dir, checkout]);
	const env = { XDG_CACHE_HOME: tempDir(), CARGO_HOME: tempDir() };
	const go = (checkout: string) => runIn(checkout, { all: true, cache: true }, env);
	expect(ran(await go(first))).toEqual(["test | tested"]);
	expect(ran(await go(second))).toEqual(["test | tested"]);
	expect((await go(first)).stderr).toContain("quest: cached (hit) test\n");
});

test.if(posix)("a Cargo pass is not recorded when the lockfile changes as it runs", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"Cargo.toml": '[workspace]\nmembers = ["a"]\n',
		"a/Cargo.toml": "",
		"a/src/lib.rs": "",
		"Cargo.lock": "version = 4\n",
		"quest.toml": `[tests.test]\ntier = "pr"\nrun = 'echo "# updated" >> Cargo.lock'\nworkspace = "cargo"\n`,
	});
	const file = join(dir, ".git", "stub-metadata.json");
	writeFileSync(file, metadata(dir, { a: {} }));
	const out = await runIn(dir, { all: true, cache: true }, { XDG_CACHE_HOME: tempDir(), STUB_METADATA: file });
	expect(out.code, out.stderr).toBe(0);
	expect(out.stderr).toContain("quest: test:a is not cached, since its inputs changed while it ran\n");
});

test.if(posix)(
	"a hit replays its reports byte for byte, and a pass with a malformed one is never recorded",
	async () => {
		const dir = repository({
			"flake.nix": "{}",
			// A JUnit report with a byte order mark and a CRLF, and a malformed one in another task.
			"quest.toml": [
				`[tests.test]\ntier = "pr"\nrun = '''mkdir -p out; printf '\\357\\273\\277<testsuites>\\r\\n</testsuites>' > out/junit.xml'''\njunit = "out/junit.xml"\n`,
				`[tests.bad]\ntier = "pr"\nrun = '''mkdir -p out; echo bad; echo '<report/>' > out/bad.xml'''\njunit = "out/bad.xml"\n`,
			].join(""),
			".gitignore": "out/\n",
		});
		const env = { XDG_CACHE_HOME: tempDir() };
		const bytes = Buffer.from("\ufeff<testsuites>\r\n</testsuites>");
		expect((await runIn(dir, { all: true, cache: true }, env)).code).toBe(1);
		expect(readFileSync(join(dir, "out", "junit.xml"))).toEqual(bytes);
		const report = join(tempDir(), "report");
		const second = await runIn(dir, { all: true, cache: true, report }, env);
		expect(second.stderr).toContain("quest: cached (hit) test\n");
		expect(second.stdout).toBe("bad  | bad\n");
		expect(readFileSync(join(dir, "out", "junit.xml"))).toEqual(bytes);
		expect(readFileSync(join(report, "test", "junit.xml"))).toEqual(bytes);
		expect(existsSync(join(report, "bad"))).toBe(false);
	},
);

/** The task queued in the run's own ledger. Only hosts that can measure a tree also open a profile. */
function gateFiles(state: string) {
	const files = [expect.stringMatching(/^gate-v1-.*\.sqlite$/)];
	const scope = scopeUnit();
	if (scope) files.unshift(expect.stringMatching(/^cpu-profiles-v1-.*\.sqlite$/));
	if (process.platform === "win32" || scope) files.push(expect.stringMatching(/^profiles-v1-.*\.sqlite$/));
	const found = readdirSync(join(state, "quest", "gate")).filter((file) => file.endsWith(".sqlite"));
	expect(found.sort()).toEqual(files);
}

test.if(process.platform === "win32")(
	"an opted-in Windows run gates its tasks through its own entry, not a quest.exe on PATH, and uploads their runs",
	async () => {
		const dir = repository({ "quest.toml": task("lint-app", "echo done") });
		const state = tempDir();
		write(state, { "quest/config.json": '{"telemetry":{"hostMetrics":true}}' });
		const entry = fileURLToPath(new URL("gate-entry.ts", import.meta.url));
		const result = spawnSync(
			process.execPath,
			["--no-env-file", entry, "test", "--tier", "pr", "--all", "--no-cache", "--root", dir],
			{
				env: {
					...process.env,
					XDG_CONFIG_HOME: state,
					XDG_STATE_HOME: state,
					QUEST_GATE_PRIORITY: "1",
				},
				encoding: "utf8",
			},
		);
		expect(result.status, result.stderr).toBe(0);
		gateFiles(state);
		const posted: unknown[] = [];
		await hostLogsPass({
			env: {
				XDG_CONFIG_HOME: state,
				XDG_STATE_HOME: state,
				QUEST_INGEST_URL: "https://ingest.example",
				QUEST_INGEST_TOKEN: "host-token",
			},
			host: "fixture",
			now: Date.now,
			fetch: (async (input: string | URL | Request, init?: RequestInit) => {
				if (String(input).endsWith("/ingest/repositories")) return Response.json({ repositories: [] });
				posted.push(JSON.parse(String(init?.body)));
				return new Response(null, { status: 204 });
			}) as typeof fetch,
		});
		expect(posted).toEqual([
			expect.objectContaining({
				host: "fixture",
				gateRuns: [expect.objectContaining({ task: "lint-app", exit: 0 })],
				admitWaits: [],
			}),
		]);
	},
);

test.if(posix)("an opted-in run attributes its task through its own gate even with an older Quest on PATH", () => {
	const dir = repository({ "quest.toml": task("lint-app", "echo done") });
	const state = tempDir();
	write(state, { "quest/config.json": '{"telemetry":{"hostMetrics":true}}' });
	const old = tempDir();
	writeFileSync(join(old, "quest"), "#!/bin/sh\nexit 99\n", { mode: 0o755 });
	// Its gate admits against an idle host, so a busy one cannot hold the task until the suite times out.
	const entry = fileURLToPath(new URL("gate-entry.ts", import.meta.url));
	const result = spawnSync(
		process.execPath,
		["--no-env-file", entry, "test", "--tier", "pr", "--all", "--no-cache", "--root", dir],
		{
			env: {
				...process.env,
				PATH: `${old}:${process.env.PATH}`,
				XDG_CONFIG_HOME: state,
				XDG_STATE_HOME: state,
				QUEST_GATE_PRIORITY: "1",
			},
			encoding: "utf8",
		},
	);
	expect(result.status, result.stderr).toBe(0);
	// The task's gate queued in the run's own ledger, not the host's.
	gateFiles(state);
	const logs = join(state, "quest", "host-runs");
	const records = readdirSync(logs).flatMap((file) => readFileSync(join(logs, file), "utf8").trim().split("\n"));
	expect(records.map((line) => JSON.parse(line))).toEqual([
		expect.objectContaining({
			kind: "gate",
			command: "bash",
			task: "lint-app",
			crate: null,
			exit: 0,
		}),
	]);
});

/** A JS workspace of `@s/a`, `b` with a lock package of its own, and `c`, which depends on `@s/a`. */
const jsWorkspaceFiles = (padVersion = "1.0.0") =>
	jsFiles(
		{
			"packages/a": { name: "@s/a" },
			"packages/b": { name: "b", dependencies: { "left-pad": padVersion } },
			"packages/c": { name: "c", dependencies: { "@s/a": "workspace:*" } },
		},
		{ "left-pad": { resolution: `left-pad@${padVersion}` } },
	);

test.if(posix)("explicit units skip the diff and run only the named packages with their setup", async () => {
	const dir = repository({
		...jsWorkspaceFiles(),
		"quest.toml":
			'[repo]\nmerge = "missing"\n[setup.prep]\nrun = "echo prep"\nnix = false\n' +
			task("js", 'echo "$QUEST_BUN_FILTERS"', 'workspace = "js"\nexclude_units = ["b"]\nafter = ["prep"]') +
			task("lint", "exit 1"),
	});
	const cli = async (...args: string[]) => {
		let stdout = "";
		let stderr = "";
		const code = await main(["--root", dir, "test", ...args], {
			stdout: (text) => {
				stdout += text;
			},
			stderr: (text) => {
				stderr += text;
			},
		});
		return { code, stdout, stderr };
	};
	const previous = process.env.PATH;
	process.env.PATH = `${stubs().bin}:${previous}`;
	try {
		const js = (...args: string[]) => cli("--only", "js", ...args);
		const both = await js("--unit", "c", "--unit", "@s/a", "--unit", "c");
		expect(both.code, both.stderr).toBe(0);
		expect(ran(both)).toEqual(["js   | --filter=@s/a", "js   | --filter=c", "prep | prep"]);
		expect(ran(await js("--unit", "@s/a"))).toEqual(["js   | --filter=@s/a", "prep | prep"]);
		const empty = await js("--units-empty");
		expect(empty).toMatchObject({ code: 0, stdout: "", stderr: "quest: no unit to run\n" });
		for (const name of ["typo", "b"]) {
			const bad = await js("--unit", "c", "--unit", name);
			expect(bad.code).not.toBe(0);
			expect(bad.stderr).toContain(name);
			expect(bad.stdout).toBe("");
		}
		expect((await cli("--unit", "c")).stderr).toContain("lint");
		for (const flags of [["--all"], ["--base", "main"], ["--units-empty"], ["--json"], ["--unit", "js:c"]]) {
			const conflict = await js("--unit", "c", ...flags);
			const flag = flags[0]!;
			expect(conflict.code).not.toBe(0);
			expect(conflict.stderr).toContain(flag);
		}
	} finally {
		process.env.PATH = previous;
	}
});

/** A Cargo workspace test over crates `a` and `b`, a setup step before it, and two tests outside the workspace. */
function scopedRepository(): string {
	const dir = repository({
		"flake.nix": "{}",
		"Cargo.toml": "",
		"Cargo.lock": "",
		"a/Cargo.toml": "",
		"b/Cargo.toml": "",
		"quest.toml": `[setup.prep]\nrun = "echo prep"\n
[tests.rs]\ntier = "pr"\nworkspace = "cargo"\nafter = ["prep"]\nenvironment = { MODE = "declared" }
run = 'echo $QUEST_UNITS $MODE $FILTER'\n
[tests.app]\ntier = "pr"\nafter = ["prep"]\nrun = 'echo app $MODE $FILTER'\n
[tests.lint]\ntier = "pr"\nrun = "echo lint"\nci = false\n`,
	});
	writeFileSync(join(dir, ".git", "stub-metadata.json"), metadata(dir, { a: {}, b: {} }));
	return dir;
}

/** Runs the CLI in `dir` with stub programs and a cache of its own. */
function scopedCli(dir: string) {
	const { bin, log } = stubs();
	const cache = tempDir();
	return async (...args: string[]) => {
		const previous = { PATH: process.env.PATH, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME };
		Object.assign(process.env, { PATH: `${bin}:${previous.PATH}`, XDG_CACHE_HOME: cache });
		let stdout = "";
		let stderr = "";
		try {
			const code = await main(["--root", dir, "test", ...args], {
				stdout: (text) => {
					stdout += text;
				},
				stderr: (text) => {
					stderr += text;
				},
			});
			return { code, stdout, stderr, log };
		} finally {
			process.env.PATH = previous.PATH;
			if (previous.XDG_CACHE_HOME === undefined) delete process.env.XDG_CACHE_HOME;
			else process.env.XDG_CACHE_HOME = previous.XDG_CACHE_HOME;
		}
	};
}

test.if(posix)("scoped units narrow one task while the rest of the run keeps its selection", async () => {
	const dir = scopedRepository();
	const cli = scopedCli(dir);
	const all = await cli("--no-cache", "--all", "--unit", "rs:b");
	expect(all.code, all.stderr).toBe(0);
	expect(ran(all)).toEqual(["app  | app", "lint | lint", "prep | prep", "rs   | b declared"]);
	const only = await cli("--no-cache", "--only", "rs", "--only", "app", "--unit", "rs:b", "--base", "main");
	expect(ran(only), only.stderr).toEqual(["app  | app", "prep | prep", "rs   | b declared"]);

	for (const [args, message] of [
		[["--unit", "nope:a"], "cannot select units of nope: quest.toml declares no test"],
		[["--unit", "rs:nope"], "--unit nope: unknown or excluded unit of rs"],
		[["--unit", "app:a"], "cannot select units of app: it has no workspace"],
		[["--only", "app", "--unit", "rs:a"], "cannot select units of rs: this run does not select it"],
		[["--unit", "rs:"], "expected <name> or <task>:<name>"],
		[["--unit", ":a"], "expected <name> or <task>:<name>"],
	] as const) {
		const bad = await cli("--no-cache", ...(args[0] === "--only" ? [] : ["--all"]), ...args);
		expect(bad.code, message).not.toBe(0);
		expect(bad.stderr).toContain(message);
		expect(bad.stdout).toBe("");
	}
	const manifest = readFileSync(join(dir, "quest.toml"), "utf8");
	write(dir, { "quest.toml": `${manifest}\n[tests.e2e]\ntier = "pr"\nrun = "echo e2e"\nafter = ["rs"]\n` });
	expect((await cli("--no-cache", "--all", "--unit", "rs:a")).stderr).toContain(
		"cannot select units of rs: another selected task needs it in full",
	);
});

test.if(posix)("a scoped variable reaches one task's process and digest, never a sibling's", async () => {
	const dir = scopedRepository();
	const cli = scopedCli(dir);
	const go = (...args: string[]) => cli("--no-remote-cache", "--all", "--unit", "rs:a", ...args);
	expect(ran(await go())).toEqual(["app  | app", "lint | lint", "prep | prep", "rs   | a declared"]);
	const scoped = ["--env", "rs:FILTER=x:y=z", "--env", "rs:MODE=given"];
	const changed = await go(...scoped);
	expect(ran(changed), changed.stderr).toEqual(["prep | prep", "rs   | a given x:y=z"]);
	expect(changed.stderr).toContain("quest: cached (hit) app\n");
	expect(ran(await go(...scoped))).toEqual([]);
	expect(ran(await go())).toEqual([]);

	const explain = async (task: string, ...args: string[]) => {
		const out = await cli("--explain-key", task, "--all", ...args);
		expect(out.code, out.stderr).toBe(0);
		expect(out.stdout + out.stderr).not.toContain("hidden");
		return explained(out);
	};
	const hidden = ["--env", "rs:FILTER=hidden"];
	const [before, after] = [await explain("rs"), await explain("rs", ...hidden)];
	const parts = Object.keys(after).filter((part) => before[part] !== after[part]);
	expect(parts).toEqual(["rs digest", "rs environment", "rs environment:FILTER", "rs:a digest", "rs:b digest"]);
	expect(await explain("app", ...hidden)).toEqual(await explain("app"));

	for (const [args, message] of [
		[["--env", "nope:A=hidden"], "--env nope: quest.toml declares no such test or setup step"],
		[["--env", "rs:QUEST_UNITS=hidden"], "quest test sets `QUEST_UNITS` itself"],
		[["--env", "lint:CI=hidden"], "`ci = false` strips `CI`"],
		[["--env", "A=hidden"], "--env expects <task>:<NAME>=<VALUE>"],
		[["--env", ":A=hidden"], "--env expects <task>:<NAME>=<VALUE>"],
		[["--env", "rs:1A=hidden"], "--env expects <task>:<NAME>=<VALUE>"],
		[["--env", "rs:A=hidden", "--env", "rs:A=hidden"], "--env sets rs:A twice"],
		[["--env", "rs:A=1", "--json"], "cannot be used with"],
	] as const) {
		const bad = await cli("--all", ...args);
		expect(bad.code, message).not.toBe(0);
		expect(bad.stderr).toContain(message);
		expect(bad.stderr).not.toContain("hidden");
	}
});

test.if(posix)("skip leaves a task out of a run and of a query", async () => {
	const cli = scopedCli(scopedRepository());
	const run = await cli("--no-cache", "--all", "--skip", "rs", "--skip", "lint");
	expect(ran(run), run.stderr).toEqual(["app  | app", "prep | prep"]);
	const query = await cli(
		"--all",
		"--skip",
		"rs",
		"--json",
		"--platform",
		"linux/x86_64",
		"--platform",
		"macos/aarch64",
	);
	const { include } = described(testOutput, JSON.parse(query.stdout));
	const names = include.map(({ task, os }: { task: string; os: string }) => `${os} ${task}`);
	expect(names).toEqual(["linux", "macos"].flatMap((os) => ["prep", "app", "lint"].map((task) => `${os} ${task}`)));
	for (const [args, message] of [
		[["--skip", "nope"], "declares no test or setup step named nope"],
		[["--skip", "prep"], "cannot skip prep: rs runs after it"],
		[["--skip", "rs", "--only", "rs"], "cannot both request and skip rs"],
	] as const)
		for (const mode of [[], ["--json"]]) {
			const bad = await cli("--all", ...mode, ...args);
			expect(bad.code).toBe(2);
			expect(bad.stderr).toContain(message);
			expect(bad.stdout).toBe("");
		}
});

test.if(posix)("unit_inputs selects and invalidates just the JS package and its dependents", async () => {
	const manifest = `[tests.js]
tier = "pr"
workspace = "js"
run = 'echo "$QUEST_UNITS"'
paths = ["packages/"]
[tests.js.unit_inputs]
"@s/a" = ["schemas/*.json"]
`;
	const dir = repository({
		"flake.nix": "{}",
		...jsWorkspaceFiles(),
		"schemas/a.json": "{}",
		"quest.toml": manifest,
	});
	const env = { XDG_CACHE_HOME: tempDir() };
	const all = () => runIn(dir, { all: true, cache: true }, env);
	expect(ran(await all())).toEqual(["js | @s/a", "js | b", "js | c"]);
	write(dir, { "schemas/a.json": "changed" });
	expect(ran(await runIn(dir))).toEqual(["js | @s/a", "js | c"]);
	expect(ran(await all())).toEqual(["js | @s/a", "js | c"]);
	expect((await all()).stderr).toContain("3 passed (3 cached)");
	write(dir, { "quest.toml": `${manifest}typo = ["fixtures/"]\n` });
	await expect(runIn(dir, { units: new Set(["b"]) })).rejects.toThrow(/unit_inputs.*typo/);
});

test.if(posix)("unit_inputs covers sources and lock resolutions behind a second JS dev-dependency", async () => {
	const libs = (version: string) =>
		jsFiles(
			{
				"packages/doc": { name: "doc", devDependencies: { api: "workspace:*" } },
				"packages/api": { name: "api", devDependencies: { "@s/lib": "workspace:*" } },
				"packages/lib": { name: "@s/lib", dependencies: { format: "^1" } },
				"packages/other": { name: "other" },
			},
			{ format: { resolution: `format@${version}` } },
		);
	const task = `[tests.js]
tier = "pr"
workspace = "js"
run = 'echo "$QUEST_UNITS"'
exclude_units = ["api", "@s/lib"]
`;
	const dir = repository({
		"flake.nix": "{}",
		...libs("1.0.0"),
		"packages/lib/src/api.ts": "v1",
		"quest.toml": task,
	});
	const env = { XDG_CACHE_HOME: tempDir() };
	const all = () => runIn(dir, { all: true, cache: true }, env);
	expect(ran(await all())).toEqual(["js | doc", "js | other"]);
	// Without the declaration, neither the library nor its locked dependency reaches doc.
	write(dir, { "packages/lib/src/api.ts": "v2", ...libs("1.0.1") });
	expect(ran(await all())).toEqual([]);
	write(dir, { "quest.toml": `${task}unit_inputs.doc = ["packages/lib/src/"]\n` });
	expect(ran(await all())).toEqual(["js | doc"]);
	write(dir, { "packages/lib/src/api.ts": "v3" });
	expect(ran(await all())).toEqual(["js | doc"]);
	write(dir, libs("1.0.2"));
	expect(ran(await all())).toEqual(["js | doc"]);
	expect((await all()).stderr).toContain("2 passed (2 cached)");
});

test.if(posix)(
	"a JS workspace task runs each missed package at once in a run of its own, and reruns only the packages a change reaches",
	async () => {
		const dir = repository({
			"flake.nix": "{}",
			...jsWorkspaceFiles(),
			"packages/a/src/index.ts": "export const a = 1;\n",
			"packages/b/src/index.ts": "",
			"packages/c/src/index.ts": 'import { util } from "../../../shared/util";\n',
			"shared/util.ts": 'export { deep as util } from "./deep";\n',
			"shared/deep.ts": "export const deep = 1;\n",
			"README.md": "docs",
			"quest.toml": `[tests.test]\ntier = "pr"\nrun = 'echo "testing $QUEST_UNITS: $QUEST_BUN_FILTERS"'\nworkspace = "js"\n`,
		});
		const env = { XDG_CACHE_HOME: tempDir() };
		const go = () => runIn(dir, { all: true, cache: true }, env);

		const first = await go();
		expect(first.code, first.stderr).toBe(0);
		const all = ["test | testing @s/a: --filter=@s/a", "test | testing b: --filter=b", "test | testing c: --filter=c"];
		expect(ran(first)).toEqual(all);
		for (const unit of ["@s/a", "b", "c"]) expect(first.stderr).toContain(`quest: test (${unit}) started\n`);
		expect(ran(await go())).toEqual([]);

		// An edit reruns its package and those depending on it.
		write(dir, { "packages/b/src/index.ts": "export const b = 1;\n" });
		expect(ran(await go())).toEqual(["test | testing b: --filter=b"]);
		write(dir, { "packages/a/src/index.ts": "export const a = 2;\n" });
		expect(ran(await go())).toEqual(["test | testing @s/a: --filter=@s/a", "test | testing c: --filter=c"]);
		// A cross-tree import, and what it imports in turn, reach the importing package alone.
		write(dir, { "shared/deep.ts": "export const deep = 2;\n" });
		expect(ran(await go())).toEqual(["test | testing c: --filter=c"]);
		// A package's own bench/ reaches it, and none of its dependents.
		write(dir, { "packages/a/bench/x.ts": "" });
		expect(ran(await go())).toEqual(["test | testing @s/a: --filter=@s/a"]);
		// A file no package reads reruns nothing.
		write(dir, { "README.md": "more docs" });
		expect(ran(await go())).toEqual([]);
		// Bumping b's locked package reruns b alone.
		write(dir, jsWorkspaceFiles("1.0.1"));
		expect(ran(await go())).toEqual(["test | testing b: --filter=b"]);
		// The root package.json, which every package reads, reruns them all.
		write(dir, {
			"package.json": readFileSync(join(dir, "package.json"), "utf8").replace('"root"', '"renamed"'),
		});
		expect(ran(await go())).toEqual(all);
	},
);

test.if(posix)(
	"a JS package's test entry files rerun it alone, and the helpers beside them its dependents too",
	async () => {
		const manifest = `[tests.js]\ntier = "pr"\nrun = 'echo "$QUEST_UNITS"'\nworkspace = "js"\n`;
		const dir = repository({
			"flake.nix": "{}",
			...jsWorkspaceFiles(),
			"packages/a/test/x.test.ts": 'import "./helper";\n',
			"packages/a/test/helper.ts": 'import "./deep";\n',
			"packages/a/test/deep.ts": "",
			// b, which does not depend on a, imports its helper by path.
			"packages/b/test/b.test.ts": 'import "../../a/test/helper";\n',
			"packages/c/src/index.ts": "",
			"quest.toml": manifest,
		});
		const env = { XDG_CACHE_HOME: tempDir() };
		const go = () => runIn(dir, { all: true, cache: true }, env);
		const digests = async () => {
			const out = await runIn(dir, { all: true, explainKey: "js" }, env);
			expect(out.code, out.stderr).toBe(0);
			const parts = explained(out);
			return Object.fromEntries(["@s/a", "b", "c"].map((name) => [name, parts[`js:${name} digest`]!]));
		};
		/** The packages whose key an edit changed and which reran, having also been those a diff selects. */
		const edit = async (change: () => void) => {
			execFileSync("git", ["-C", dir, "add", "-A"]);
			execFileSync("git", ["-C", dir, "commit", "--allow-empty", "-qm", "base"]);
			const before = await digests();
			change();
			const after = await digests();
			const moved = Object.keys(before).filter((name) => before[name] !== after[name]);
			const rerun = moved.map((name) => `js | ${name}`);
			expect(ran(await runIn(dir, { base: "HEAD" }))).toEqual(rerun);
			expect(ran(await go())).toEqual(rerun);
			return moved;
		};
		expect(ran(await go())).toEqual(["js | @s/a", "js | b", "js | c"]);
		const tests = join(dir, "packages/a/test");
		expect(await edit(() => write(tests, { "x.test.ts": "// edited\n" }))).toEqual(["@s/a"]);
		expect(await edit(() => write(tests, { "y.test.ts": "" }))).toEqual(["@s/a"]);
		expect(await edit(() => renameSync(join(tests, "y.test.ts"), join(tests, "z.test.ts")))).toEqual(["@s/a"]);
		expect(await edit(() => rmSync(join(tests, "x.test.ts")))).toEqual(["@s/a"]);
		expect(await edit(() => write(tests, { "deep.ts": "// edited\n" }))).toEqual(["@s/a", "b", "c"]);
		// Declaring the entry files a dependent reads reaches it again.
		write(dir, { "quest.toml": `${manifest}unit_inputs.c = ["packages/a/test/*.test.ts"]\n` });
		expect(ran(await go())).toEqual(["js | c"]);
		expect(await edit(() => write(tests, { "z.test.ts": "// again\n" }))).toEqual(["@s/a", "c"]);
	},
);

test.if(posix)("each exclude_units pattern must match a workspace member before exclusions", async () => {
	const dir = repository({
		...jsWorkspaceFiles(),
		"quest.toml": task("js", "true", 'workspace = "js"\nexclude_units = ["@s/*", "@s/a", "missing-*"]'),
	});
	await expect(runIn(dir, { all: true })).rejects.toThrow(
		"quest.toml: js exclude_units pattern `missing-*` matches no workspace member",
	);
});

test.if(posix)(
	"a change selects the packages it reaches, --only included, unless --all takes them all, less the excluded ones",
	async () => {
		const dir = repository({
			"flake.nix": "{}",
			...jsWorkspaceFiles(),
			"packages/a/src/index.ts": "",
			"packages/b/src/index.ts": "",
			"packages/c/src/index.ts": "",
			"quest.toml":
				'[tests.test]\ntier = "pr"\nrun = \'echo "$QUEST_UNITS"\'\nworkspace = "js"\nexclude_units = ["b"]\n',
		});
		expect((await runIn(dir)).stderr).toContain("quest: no task to run\n");
		expect(ran(await runIn(dir, { only: ["test"], all: true }))).toEqual(["test | @s/a", "test | c"]);
		write(dir, { "packages/c/src/index.ts": "export {};\n" });
		const leaf = await runIn(dir);
		expect(leaf.stderr).toContain("quest: test selects 1 of 2 packages\n");
		expect(ran(leaf)).toEqual(["test | c"]);
		const only = await runIn(dir, { only: ["test"] });
		expect(only.stderr).toContain("quest: test selects 1 of 2 packages\n");
		expect(ran(only)).toEqual(["test | c"]);
		// An excluded package's edit selects nothing.
		execFileSync("git", ["-C", dir, "checkout", "--", "."], { stdio: "ignore" });
		write(dir, { "packages/b/src/index.ts": "export {};\n" });
		expect((await runIn(dir)).stderr).toContain("quest: test selects 0 of 2 packages\nquest: no unit to run\n");
		// The lockfile reaches only the packages whose locked packages it changes, here the excluded b.
		execFileSync("git", ["-C", dir, "checkout", "--", "."], { stdio: "ignore" });
		write(dir, jsWorkspaceFiles("1.0.1"));
		expect((await runIn(dir)).stderr).toContain("quest: test selects 0 of 2 packages\nquest: no unit to run\n");
	},
);

test.if(posix)(
	"a JS batch's JUnit report is split by package directory, under escaped scoped names, and a failed batch caches nothing",
	async () => {
		const dir = repository({
			"flake.nix": "{}",
			...jsWorkspaceFiles(),
			"packages/a/src/index.ts": "",
			"packages/b/src/index.ts": "",
			"packages/c/src/index.ts": "",
			// c has no tests, so the report names no suite of it.
			"run.sh": `echo "testing $QUEST_UNITS"\nmkdir -p out\nprintf '<testsuites>%s%s</testsuites>' "$(for u in $QUEST_UNITS; do case $u in @s/a) d=a ;; b) d=b ;; *) continue ;; esac; printf '<testsuite name="packages/%s/x.test.ts"><testcase name="t"/></testsuite>' "$d"; done)" "$(cat extra.xml 2>/dev/null)" > out/junit.xml\nexit "$(cat status 2>/dev/null || echo 0)"\n`,
			".gitignore": "out/\nextra.xml\nstatus\n",
			"quest.toml": '[tests.test]\ntier = "pr"\nrun = "bash run.sh"\nworkspace = "js"\njunit = "out/junit.xml"\n',
		});
		const env = { XDG_CACHE_HOME: tempDir() };
		const go = (report?: string) => runIn(dir, { all: true, cache: true, report }, env);
		const reportOf = (report: string, segment: string) =>
			readJunit(readFileSync(join(report, "test", segment, "junit.xml"), "utf8")).map(({ suite }) => suite);

		// A testsuite outside the batch's packages fails every package and caches none.
		write(dir, { "extra.xml": '<testsuite name="shared/y.test.ts"><testcase name="t"/></testsuite>' });
		const stranger = await go();
		expect(stranger.code).toBe(1);
		expect(stranger.stderr).toContain(
			'quest: test:@s/a failed in 0.0s: its JUnit report has tests of "shared/y.test.ts", outside the packages it was asked to run',
		);
		expect(cachedPasses(env)).toEqual([]);

		// Cargo's nextest setup-script prefix is never exempted in JS workspaces.
		write(dir, {
			"extra.xml": '<testsuite name="@setup-script:emitter-replay"><testcase name="setup"/></testsuite>',
		});
		const jsSetup = await go();
		expect(jsSetup.code).toBe(1);
		expect(jsSetup.stderr).toContain(
			'quest: test:@s/a failed in 0.0s: its JUnit report has tests of "@setup-script:emitter-replay", outside the packages it was asked to run',
		);
		expect(cachedPasses(env)).toEqual([]);

		// A nonzero batch caches none of its packages, though each still gets its share under --report.
		rmSync(join(dir, "extra.xml"));
		write(dir, { status: "3" });
		const failedReport = join(tempDir(), "report");
		const failed = await go(failedReport);
		expect(failed.stderr).toContain("quest: test:b failed in 0.0s: exit 3");
		expect(reportOf(failedReport, "%40s%2Fa")).toEqual(["packages/a/x.test.ts"]);
		expect(cachedPasses(env)).toEqual([]);

		// A passing batch records each package under its own digest with its own share.
		rmSync(join(dir, "status"));
		const report = join(tempDir(), "report");
		const passed = await go(report);
		expect(passed.code, passed.stderr).toBe(0);
		expect(reportOf(report, "%40s%2Fa")).toEqual(["packages/a/x.test.ts"]);
		expect(reportOf(report, "b")).toEqual(["packages/b/x.test.ts"]);
		expect(reportOf(report, "c")).toEqual([]);
		expect(
			cachedPasses(env)
				.map((pass) => pass.crate)
				.sort(),
		).toEqual(["@s/a", "b", "c"]);
		expect(ran(await go())).toEqual([]);
	},
);

test.if(posix)("a package whose locked packages change while it runs records no pass", async () => {
	const env = { XDG_CACHE_HOME: tempDir() };
	const passes = join(env.XDG_CACHE_HOME, "quest", "tasks.sqlite");
	const dir = repository({
		"flake.nix": "{}",
		...jsWorkspaceFiles(),
		"packages/a/src/index.ts": "",
		"packages/b/src/index.ts": "",
		"packages/c/src/index.ts": "",
		// An install meanwhile, which bumps b's lock package without touching any manifest, from b's own run. It
		// waits for the passes of @s/a and c, whose own checks would otherwise read bun.lock as sed replaces it.
		"run.sh": [
			'[ "$QUEST_UNITS" = b ] || exit 0',
			`while [ "$(bun -e 'import { Database } from "bun:sqlite"; const d = new Database(process.argv.at(-1)); console.log(d.query("SELECT COUNT(*) AS count FROM entries").get()?.count ?? 0); d.close()' ${quote(passes)} 2>/dev/null)" -lt 2 ]; do sleep 0.01; done`,
			"sed -i.bak s/left-pad@1.0.0/left-pad@1.0.1/g bun.lock && rm bun.lock.bak",
			"",
		].join("\n"),
		"quest.toml": '[tests.test]\ntier = "pr"\nrun = "bash run.sh"\nworkspace = "js"\n',
	});
	const out = await runIn(dir, { all: true, cache: true }, env);
	expect(out.code, out.stderr).toBe(0);
	expect(out.stderr).toContain("quest: test:b is not cached, since its locked packages changed while it ran\n");
	expect(
		cachedPasses(env)
			.map((pass) => pass.crate)
			.sort(),
	).toEqual(["@s/a", "c"]);
});

test.if(posix)(
	"a failing JS package costs its passing siblings nothing, and a cancelled one records no pass",
	async () => {
		const dir = repository({
			"flake.nix": "{}",
			...jsWorkspaceFiles(),
			"packages/a/src/index.ts": "",
			"packages/b/src/index.ts": "",
			"packages/c/src/index.ts": "",
			// b fails while broken; under --fail-fast, @s/a is still running when it does.
			"run.sh": [
				'echo "testing $QUEST_UNITS"',
				'if [ "$QUEST_UNITS" = b ] && [ -e broken ]; then touch b-failed; exit 3; fi',
				'if [ "$QUEST_UNITS" = @s/a ] && [ -e hang ]; then while [ ! -e b-failed ]; do sleep 0.01; done; exec sleep 300; fi',
				"",
			].join("\n"),
			".gitignore": "broken\nhang\nb-failed\n",
			"quest.toml": '[tests.test]\ntier = "pr"\nrun = "bash run.sh"\nworkspace = "js"\n',
		});
		const env = { XDG_CACHE_HOME: tempDir() };
		const go = (options: Partial<TestOptions> = {}) => runIn(dir, { all: true, cache: true, ...options }, env);
		const crates = () =>
			cachedPasses(env)
				.map((pass) => pass.crate)
				.sort();

		write(dir, { broken: "", hang: "" });
		const stopped = await go({ failFast: true });
		expect(stopped.code).toBe(1);
		expect(stopped.stderr).toContain("quest: test:b failed in 0.0s: exit 3\n");
		expect(stopped.stderr).toContain("quest: test:@s/a cancelled in 0.0s: exit 143\n");
		expect(crates()).not.toContain("@s/a");
		expect(crates()).not.toContain("b");

		rmSync(join(dir, "hang"));
		rmSync(join(dir, "b-failed"));
		const failed = await go();
		expect(failed.code).toBe(1);
		expect(crates()).toEqual(["@s/a", "c"]);

		// Only the failed package runs again.
		rmSync(join(dir, "broken"));
		const fixed = await go();
		expect(fixed.code, fixed.stderr).toBe(0);
		expect(ran(fixed)).toEqual(["test | testing b"]);
		expect(crates()).toEqual(["@s/a", "b", "c"]);
	},
);

test.if(posix)("a nested package's testsuites never pass for the package holding it", async () => {
	const dir = repository({
		"flake.nix": "{}",
		...jsFiles(
			{ "packages/a": { name: "a" }, "packages/a/nested": { name: "n" } },
			{},
			{ workspaces: ["packages/**"] },
		),
		"packages/a/src/index.ts": "",
		"run.sh": `mkdir -p out\nprintf '<testsuites><testsuite name="packages/a/nested/x.test.ts"><testcase name="t"/></testsuite></testsuites>' > out/junit.xml\n`,
		".gitignore": "out/\n",
		"quest.toml":
			'[tests.test]\ntier = "pr"\nrun = "bash run.sh"\nworkspace = "js"\nexclude_units = ["n"]\njunit = "out/junit.xml"\n',
	});
	const out = await runIn(dir, { all: true });
	expect(out.code).toBe(1);
	expect(out.stderr).toContain('quest: test:a failed in 0.0s: its JUnit report has tests of "n", outside the packages');
});

test.if(posix)("a protected OIDC run publishes passes and a second host replays them, warming its disk", async () => {
	const { dir, producer, reader, calls, fetch, passes } = remoteFixture("private");
	const first = await runIn(
		dir,
		{ all: true, cache: true },
		{ XDG_CACHE_HOME: tempDir(), ...producer, ...reader },
		fetch,
	);
	expect(first.code, first.stderr).toBe(0);
	expect(first.stdout).toContain("ran");
	expect(calls.map((c) => c.op)).toEqual(["lookup", "upload"]);
	expect([...passes.values()][0]).toMatchObject({
		task: "check",
		crate: null,
	});

	const consumer = { XDG_CACHE_HOME: tempDir(), ...reader };
	const report = join(tempDir(), "report");
	const second = await runIn(dir, { all: true, cache: true, report }, consumer, fetch);
	expect(second.code, second.stderr).toBe(0);
	expect(second.stdout).toBe("");
	expect(second.stderr).toContain("quest: cached (hit) check\n");
	expect(readFileSync(join(dir, "out/junit.xml"), "utf8")).toContain('testcase name="t"');
	expect(readFileSync(join(report, "check/junit.xml"), "utf8")).toContain('testcase name="t"');
	// --no-remote-cache reuses the warmed local copy without hitting the network.
	const count = calls.length;
	const third = await runIn(dir, { all: true, cache: true, remoteCache: false }, consumer, fetch);
	expect(third.stderr).toContain("quest: cached (hit) check\n");
	expect(calls).toHaveLength(count);
});

test.if(posix)(
	"dev-shell env cache hits across rotating secrets and sessions, merges live credentials and mbx shim, invalidates on drvPath, recovers from corruption, and honors opt-outs",
	async () => {
		const dir = repository({
			"flake.nix": "{}",
			"src/a": "1",
			"quest.toml": [
				"[tests.check]\n",
				'tier = "pr"\n',
				'paths = ["src/"]\n',
				// biome-ignore lint/suspicious/noTemplateCurlyInString: shell or Nix syntax the test runs or parses
				"run = 'echo \"gh=$GH_TOKEN aws=$AWS_ACCESS_KEY_ID sock=$SSH_AUTH_SOCK claude=$CLAUDE_CODE_SESSION_ID codex=$CODEX_THREAD_ID first=${PATH%%:*} flags=$RUSTFLAGS nix=$IN_NIX_SHELL\"'\n",
			].join(""),
		});
		// Share one stub bin dir across invocations so stable PATH matches across separate sessions.
		const { bin, log } = stubs();
		const cacheHome = tempDir();
		const stablePath = `${bin}:${process.env.PATH}`;
		const invoke = async (options: Partial<TestOptions>, extraEnv: NodeJS.ProcessEnv) => {
			rmSync(log, { force: true });
			let stdout = "";
			let stderr = "";
			const code = await questTest(
				{
					root: dir,
					tier: "pr",
					all: true,
					only: null,
					tags: null,
					base: undefined,
					failFast: false,
					phases: true,
					json: false,
					report: undefined,
					cache: true,
					...options,
				},
				{
					stdout: (text) => {
						stdout += text;
					},
					stderr: (text) => {
						stderr += text;
					},
					env: {
						PATH: stablePath,
						XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
						XDG_CACHE_HOME: cacheHome,
						...extraEnv,
					},
					gate: openGate,
					now: () => 0,
				},
			);
			const logged = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
			return { code, stdout, stderr, log: logged };
		};

		// First run: dev-shell env cache miss captures via `nix develop` once.
		const first = await invoke(
			{},
			{
				GH_TOKEN: "gh_secret_session_1",
				GITHUB_TOKEN: "github_secret_1",
				AWS_ACCESS_KEY_ID: "AKIA_SESSION_1",
				AWS_SECRET_ACCESS_KEY: "aws_secret_1",
				SSH_AUTH_SOCK: "/tmp/ssh-1.sock",
				CLAUDE_CODE_SESSION_ID: "fixture-claude-session-one",
				CODEX_THREAD_ID: "fixture-codex-session-one",
				MBX_CARGO_SHIM_DIR: "/shim-one",
				PATH: `/shim-one:${stablePath}`,
			},
		);
		expect(first.code, first.stderr).toBe(0);
		expect(first.log.filter((line) => line.startsWith("nix develop "))).toHaveLength(1);
		expect(first.stdout).toBe(
			"check | gh=gh_secret_session_1 aws=AKIA_SESSION_1 sock=/tmp/ssh-1.sock claude=fixture-claude-session-one codex=fixture-codex-session-one first=/shim-one flags=shell nix=impure\n",
		);

		// Persisted cache directory is 0700, file is 0600, and holds zero secret/session values or names.
		const entryPath = join(cacheHome, "quest", "dev-shell-env.sqlite");
		expect(statSync(join(cacheHome, "quest")).mode & 0o777).toBe(0o700);
		expect(statSync(entryPath).mode & 0o777).toBe(0o600);
		const entryDatabase = new Database(entryPath);
		const entryRow = entryDatabase.query<{ key: string; value: string }, []>("SELECT key, value FROM entries").get()!;
		const persisted = entryRow.value;
		entryDatabase.close();
		for (const secret of [
			"gh_secret_session_1",
			"github_secret_1",
			"AKIA_SESSION_1",
			"aws_secret_1",
			"/tmp/ssh-1.sock",
			"fixture-claude-session-one",
			"fixture-codex-session-one",
			"/shim-one",
			"GH_TOKEN",
			"GITHUB_TOKEN",
			"AWS_ACCESS_KEY_ID",
			"AWS_SECRET_ACCESS_KEY",
			"SSH_AUTH_SOCK",
			"CLAUDE_CODE_SESSION_ID",
			"CODEX_THREAD_ID",
			"ANTIGRAVITY_CONVERSATION_ID",
			"MBX_CARGO_SHIM_DIR",
		])
			expect(persisted).not.toContain(secret);

		// Second run: separate session with rotated secrets, session IDs, and mbx shim hits the dev-shell env cache
		// (0 `nix develop` invocations) while merging every live value at runtime.
		write(dir, { "src/a": "2" });
		const second = await invoke(
			{},
			{
				GH_TOKEN: "gh_secret_session_2",
				GITHUB_TOKEN: "github_secret_2",
				AWS_ACCESS_KEY_ID: "AKIA_SESSION_2",
				AWS_SECRET_ACCESS_KEY: "aws_secret_2",
				SSH_AUTH_SOCK: "/tmp/ssh-2.sock",
				CLAUDE_CODE_SESSION_ID: "fixture-claude-session-two",
				CODEX_THREAD_ID: "fixture-codex-session-two",
				MBX_CARGO_SHIM_DIR: "/shim-two",
				PATH: `/shim-two:${stablePath}`,
			},
		);
		expect(second.code, second.stderr).toBe(0);
		expect(second.log.filter((line) => line.startsWith("nix develop "))).toHaveLength(0);
		expect(second.stdout).toBe(
			"check | gh=gh_secret_session_2 aws=AKIA_SESSION_2 sock=/tmp/ssh-2.sock claude=fixture-claude-session-two codex=fixture-codex-session-two first=/shim-two flags=shell nix=impure\n",
		);

		rmSync(join(dir, ".git/stub-nix-root"));
		const collected = await invoke({}, {});
		expect(collected.code, collected.stderr).toBe(0);
		expect(collected.log.filter((line) => line.startsWith("nix develop "))).toHaveLength(1);
		expect(existsSync(join(dir, ".git/stub-nix-root"))).toBe(true);

		// Changing drvPath automatically invalidates the dev-shell env cache and recaptures.
		const changedDrv = await invoke({}, { STUB_SHELL: "/nix/store/new-shell.drv" });
		expect(changedDrv.code, changedDrv.stderr).toBe(0);
		expect(changedDrv.log.filter((line) => line.startsWith("nix develop "))).toHaveLength(1);

		// Corrupting the cached entry triggers clean recapture on the original drvPath.
		const corruptDatabase = new Database(entryPath);
		corruptDatabase.query("UPDATE entries SET value = ? WHERE key = ?").run("{corrupt", entryRow.key);
		corruptDatabase.close();
		const recovered = await invoke({}, { GH_TOKEN: "gh_recovered" });
		expect(recovered.code, recovered.stderr).toBe(0);
		expect(recovered.log.filter((line) => line.startsWith("nix develop "))).toHaveLength(1);
		const recoveredDatabase = new Database(entryPath);
		expect(
			JSON.parse(recoveredDatabase.query<{ value: string }, []>("SELECT value FROM entries").get()!.value),
		).toHaveProperty("version");
		recoveredDatabase.close();

		// QUEST_NO_SHELL_ENV_CACHE=1 bypasses the dev-shell env cache so a hook reading an untracked file refreshes.
		write(dir, { ".git/stub-rustflags": "-W unused", ".git/stub-hook": 'export GH_TOKEN="from-hook:$GH_TOKEN"\n' });
		const envOptOut = await invoke({}, { QUEST_NO_SHELL_ENV_CACHE: "1", GH_TOKEN: "gh_optout" });
		expect(envOptOut.code, envOptOut.stderr).toBe(0);
		expect(envOptOut.log.filter((line) => line.startsWith("nix develop "))).toHaveLength(1);
		expect(envOptOut.stdout).toContain("flags=-W unused");
		expect(envOptOut.stdout).toContain("gh=from-hook:gh_optout");

		// --no-cache bypasses both task and dev-shell env caches without touching the env cache directory.
		const freshCache = tempDir();
		const noCache = await invoke({ cache: false }, { XDG_CACHE_HOME: freshCache });
		expect(noCache.code, noCache.stderr).toBe(0);
		expect(existsSync(join(freshCache, "quest", "dev-shell-env.sqlite"))).toBe(false);

		// [repo] shell_env_cache = false also opts out cleanly without an env var.
		write(dir, {
			".git/stub-rustflags": "-W manifest-optout",
			"quest.toml": [
				"[repo]\nshell_env_cache = false\n",
				"[tests.check]\n",
				'tier = "pr"\n',
				'paths = ["src/"]\n',
				"run = 'echo \"flags=$RUSTFLAGS\"'\n",
			].join(""),
		});
		const manifestOptOut = await invoke({}, {});
		expect(manifestOptOut.code, manifestOptOut.stderr).toBe(0);
		expect(manifestOptOut.log.filter((line) => line.startsWith("nix develop "))).toHaveLength(1);
		expect(manifestOptOut.stdout).toBe("check | flags=-W manifest-optout\n");
	},
);
