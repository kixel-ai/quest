// quest test: picking tasks from a change, running them in their order through the gate and the Nix dev shell,
// and collecting their reports.

import { expect, test, vi } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	chmodSync,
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
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	argvName,
	HOST_METRICS_LIMITS,
	parseHostLogEntry,
	parseTaskLookup,
	parseTaskUpload,
	REFERENCE_LINE,
	readJunit,
	type TaskResult,
	type TaskUnit,
	type TaskVisibility,
	unitNameSegment,
} from "@kixel-ai/quest-core";
import { waitFor } from "@kixel-ai/quest-test-support/stubs";
import { group, scope } from "../src/ci/gate";
import { gateLifetime } from "../src/ci/gate-lifetime";
import { DEV_SHELL_ENV_SCHEMA_VERSION, nixSystem } from "../src/ci/task-cache";
import { manifestProblems, nativeOs, test as questTest, type TestOptions } from "../src/ci/test";
import { main } from "../src/main";
import { interrupts } from "../src/sys/interrupt";
import { pathExecutable } from "../src/sys/program";
import { writeObject } from "../src/sys/user-config";
import { hostLogsPass } from "../src/telemetry/host-logs";
import { reportProblem } from "../src/telemetry/reports";
import { CACHED_FLAKE, initRepository, onTerminal, pipeReceipt, tempDir } from "./fixture";
import { jsFiles } from "./js-fixture";

// The stubs are shell scripts.
const posix = process.platform !== "win32";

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

const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

/** A repository on main holding `files`, with `origin/main` at that commit. */
function repository(files: Record<string, string>): string {
	const dir = initRepository(tempDir());
	write(dir, files);
	execFileSync("git", ["-C", dir, "add", "-A"], { stdio: "ignore" });
	execFileSync("git", ["-C", dir, "commit", "-q", "-m", "base"], { stdio: "ignore" });
	execFileSync("git", ["-C", dir, "update-ref", "refs/remotes/origin/main", "HEAD"], { stdio: "ignore" });
	return dir;
}

function write(dir: string, files: Record<string, string>): void {
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), text);
	}
}

/**
 * A shebang for stub scripts whose environment a test asserts: the `sh` on `PATH`, such as the dev shell's, rather than
 * `/bin/sh`, which on NixOS-WSL is a wrapper that exports the system's session variables (such as `TERM`) and runs Bash
 * outside POSIX mode, so it also reads `BASH_ENV`.
 */
const SH = `#!${pathExecutable("sh", process.env, process.platform) ?? "/bin/sh"}`;

/**
 * A PATH directory with a `quest` whose gate runs its command at once, a `nix` whose `develop <flake> --command`
 * runs its command in a dev shell exporting `RUSTFLAGS=shell` (or what `.git/stub-rustflags` holds), a session
 * `TMPDIR`, `QUEST_DEV_SHELL` and `out` in the checkout, a Cargo home of its own in the repository's `.git/cargo-home`
 * (or the directory `.git/stub-state` names), and `STUB_METADATA` (unless set, the
 * repository's `.git/stub-metadata.json`), whose hook prints a line before the capture of its environment, whose
 * `path-info --derivation` prints the derivation `$STUB_SHELL` of the shell it enters, and whose `derivation show`
 * prints the toolchain `entered` holds for that derivation, and a `cargo` whose `metadata` prints the file
 * `$STUB_METADATA` names, each logging its arguments.
 */
function stubs(): { bin: string; log: string } {
	const bin = tempDir();
	const log = join(bin, "log");
	const script = (body: string) => `${SH}\necho "$(basename "$0") $*" >> ${quote(log)}\n${body}\n`;
	writeFileSync(join(bin, "quest"), script('[ "$1" = gate ] || exit 99\nshift\nexec "$@"'), { mode: 0o755 });
	writeFileSync(
		join(bin, "nix"),
		script(
			[
				// An opted-in run asks for Nix's JSON log, which the repository's `.git/stub-nix-log` holds.
				// biome-ignore lint/suspicious/noTemplateCurlyInString: shell or Nix syntax the test runs or parses
				'if [ "$2" = --log-format ]; then sub=$1; shift 3; set -- "$sub" "$@"; repo=$2; [ "$1" = path-info ] && repo=${3%%#*}; cat "$repo/.git/stub-nix-log" >&2 2>/dev/null; fi',
				'if [ "$1" = path-info ]; then',
				'  if [ -n "$STUB_READ" ] && [ ! -f "$STUB_READ" ]; then echo "missing $STUB_READ" >&2; exit 1; fi',
				'  if [ -n "$STUB_PROBE" ] && [ -e "$STUB_PROBE" ]; then echo /nix/store/other.drv; exit 0; fi',
				'  case "$3" in',
				// biome-ignore lint/suspicious/noTemplateCurlyInString: shell or Nix syntax the test runs or parses
				'    *.default) echo "${STUB_SHELL:-/nix/store/stub-shell.drv}" ;;',
				'    *.missing) echo "does not provide attribute" >&2; exit 1 ;;',
				// biome-ignore lint/suspicious/noTemplateCurlyInString: shell or Nix syntax the test runs or parses
				'    *) name=${3##*.}; cat "$PWD/.git/$name.drv" 2>/dev/null || echo "${STUB_SHELLS:-/nix/store}/$name.drv" ;;',
				"  esac; exit 0",
				"fi",
				'if [ "$1" = build ]; then echo built; exit 0; fi',
				'if [ "$1 $2" = "flake check" ]; then exit 0; fi',
				'if [ "$1 $2" = "config show" ]; then echo x86_64-linux; exit 0; fi',
				// A shell's toolchain is its derivation's path, as `entered` holds it.
				`if [ "$1 $2" = "derivation show" ]; then printf '{"version":4,"derivations":{"shell":{"env":{"name":"nix-shell","outputs":"out","out":"/nix/store/stub-out","stdenv":"/nix/store/stub-stdenv","buildInputs":"","nativeBuildInputs":"%s","shellHook":"hook"}}}}\\n' "$3"; exit 0; fi`,
				'[ "$1" = develop ] && [ "$3" = --command ] || exit 98',
				// biome-ignore lint/suspicious/noTemplateCurlyInString: shell or Nix syntax the test runs or parses
				'case "$2" in *#devShells.*.*) export STUB_NAME="${2##*.}"; root=${2%%#*}; shift 2; set -- develop "$root" "$@" ;; esac',
				// Its state lives in the repository unless `.git/stub-state` names a directory every checkout shares.
				'state=$(cat "$2/.git/stub-state" 2>/dev/null || echo "$2/.git")',
				// biome-ignore lint/suspicious/noTemplateCurlyInString: shell or Nix syntax the test runs or parses
				'export STUB_METADATA="${STUB_METADATA:-$state/stub-metadata.json}"',
				'export NIX_GCROOT="$state/stub-nix-root"; : > "$NIX_GCROOT"',
				// A dev shell that sets a flag of its own, and points its root and output at the checkout, as Quest's stock
				// hook and `nix develop` do.
				'export CARGO_HOME="$state/cargo-home" QUEST_DEV_SHELL="$PWD" out="$PWD/outputs/out"',
				// Its flags come from a file the repository does not track, as a hook may read them.
				'flags=$(cat "$2/.git/stub-rustflags" 2>/dev/null || echo shell)',
				'if [ -f "$2/.git/stub-hook" ]; then export shellHook="$(cat "$2/.git/stub-hook")"; . "$2/.git/stub-hook"; fi',
				"shift 3",
				'case "$*" in *quest-env*) echo "shell hook says hi" ;; esac',
				'IN_NIX_SHELL=impure RUSTFLAGS="$flags" TMPDIR=/nix-shell.session exec "$@"',
			].join("\n"),
		),
		{ mode: 0o755 },
	);
	writeFileSync(
		join(bin, "cargo"),
		script('[ "$1" = metadata ] || exit 97\necho "shell hook says hi"\ncat "$STUB_METADATA"'),
		{
			mode: 0o755,
		},
	);
	return { bin, log };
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

/** The variables of the dev shell entered for the repository at `dir`, with the toolchain of the derivation `drv`. */
const entered = (dir: string, drv = "/nix/store/stub-shell.drv"): NodeJS.ProcessEnv => ({
	IN_NIX_SHELL: "impure",
	QUEST_DEV_SHELL: dir,
	stdenv: "/nix/store/stub-stdenv",
	buildInputs: "",
	nativeBuildInputs: drv,
	shellHook: "hook",
});

const task = (name: string, script: string, extra = "") =>
	`[tests.${name}]\ntier = "pr"\nrun = ${JSON.stringify(script)}\nnix = false\n${extra}\n`;

async function runIn(
	dir: string,
	options: Partial<TestOptions> = {},
	env: NodeJS.ProcessEnv = {},
	entry?: string[],
	/** Where the run makes its scratch directories, as `TMPDIR` names it, for the run alone. */
	scratch?: string,
	remoteFetch?: typeof globalThis.fetch,
	cpuFeatures?: () => string[],
	now = () => 0,
): Promise<{ code: number; stdout: string; stderr: string; log: string[] }> {
	const { bin, log } = stubs();
	let stdout = "";
	let stderr = "";
	const saved = process.env.TMPDIR;
	if (scratch !== undefined) process.env.TMPDIR = scratch;
	const code = await questTest(
		{
			root: dir,
			tier: "pr",
			all: false,
			only: null,
			tags: null,
			base: undefined,
			os: [nativeOs()],
			failFast: false,
			phases: true,
			query: false,
			report: undefined,
			// The cache's own tests turn it on, with a cache directory of their own.
			cache: false,
			...options,
		},
		{
			stdout: (text) => {
				stdout += text;
			},
			stderr: (text) => {
				stderr += text;
			},
			// The test's own config home, since Bun's homedir() ignores the HOME packages/test-support sets: the host's
			// config, such as its host metrics consent, would change the commands a run starts.
			env: { PATH: `${bin}:${process.env.PATH}`, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, ...env },
			now,
			entry,
			fetch: remoteFetch,
			cpuFeatures,
		},
	).finally(() => {
		if (saved === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = saved;
	});
	const logged = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
	return { code, stdout, stderr, log: logged };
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
	// Every task runs through the gate.
	expect(out.log.filter((line) => line.startsWith("quest gate "))).toHaveLength(3);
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
	expect(out.stderr).toContain("quest: slow cancelled in 0.0s: exit SIGTERM\n");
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
	expect(out.stderr).toContain("quest: build cancelled in 0.0s: exit SIGTERM\n");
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

// Under an enclosing gate, whose group owner signals its whole process group, a task's own gate passes on no
// signal it receives: fail-fast must still reach the command. The real gate, admitted at once.
test.if(posix)("fail-fast stops a task's command under an enclosing gate", async () => {
	// broken fails only once slow's gate runs its command, which the gate's signal handling then covers.
	const fifo = join(tempDir(), "started");
	execFileSync("mkfifo", [fifo]);
	const dir = repository({
		"quest.toml": [
			task("slow", `echo > ${quote(fifo)}; exec sleep 300`),
			task("broken", `read -r _ < ${quote(fifo)}; exit 1`),
		].join(""),
	});
	const out = await runIn(
		dir,
		{ all: true, failFast: true },
		{ PATH: `${realQuest()}:${process.env.PATH}`, QUEST_GATE_ADMITTED: "1", QUEST_GATE_GROUP: "1" },
	);
	expect(out.code).toBe(1);
	expect(out.stderr).toContain("quest: slow cancelled in 0.0s: exit 143\n");
});

test.if(process.platform === "linux")("fail-fast stops a detached descendant in an enclosed task", async () => {
	const fifo = join(tempDir(), "started");
	execFileSync("mkfifo", [fifo]);
	const dir = repository({
		"quest.toml": [
			task("slow", `trap 'exit 0' TERM; setsid ${quote(process.execPath)} leaf.js & wait`),
			task("broken", `read -r _ < ${quote(fifo)}; exit 1`),
		].join(""),
		"leaf.js": `const fs = require('node:fs');
			process.on('SIGTERM', () => fs.writeFileSync('.git/received', String(process.pid)));
			fs.writeFileSync(${JSON.stringify(fifo)}, 'ready\\n');
			setInterval(() => {}, 1000);`,
	});
	const bin = realQuest();
	const command = [join(bin, "quest"), "--root", dir, "test", "--tier", "pr", "--all", "--no-cache", "--fail-fast"];
	// The suite's timeout catches a hang; a fixed abort here races the nested gate's startup and cancel grace.
	const cancel = { signal: new AbortController().signal, kill: new AbortController().signal };
	const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, QUEST_GATE_ADMITTED: "1" };
	const status = await scope(`quest-gate-${randomUUID()}.scope`)(command, env, cancel);
	expect(status).toBe(1);
	await terminated(readFileSync(join(dir, ".git/received"), "utf8"));
});

// The task's shell and its child keep the nested gate's token open, so only the follow-up signal stops them. Run
// inside a Linux Quest scope, the run also takes the scope's path, which arms the same follow-up.
test.if(posix)("fail-fast stops a task that ignores SIGTERM under a process-group gate", async () => {
	const fifo = join(tempDir(), "started");
	execFileSync("mkfifo", [fifo]);
	const dir = repository({
		"quest.toml": [
			task("slow", `trap '' TERM; echo ready > ${quote(fifo)}; sleep 300 & wait`),
			task("broken", `read -r _ < ${quote(fifo)}; exit 1`),
		].join(""),
	});
	const bin = realQuest();
	const command = [join(bin, "quest"), "--root", dir, "test", "--tier", "pr", "--all", "--no-cache", "--fail-fast"];
	const cancel = { signal: new AbortController().signal, kill: new AbortController().signal };
	const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, QUEST_GATE_ADMITTED: "1" };
	expect(await group(command, env, cancel)).toBe(1);
});

// The outer gate's scope owner interrupts the detached task gates, since the terminal reaches only its foreground
// group. Under a job-control shell, which gives `quest test` a foreground group of its own, `quest test` relays it.
for (const [via, shell] of [
	["", []],
	[" through a job-control shell", ["bash", "-c", 'set -m; "$@"; exit $?', "bash"]],
] as const) {
	test.if(process.platform === "linux")(`terminal Ctrl-C reaches tasks under an outer gate's scope${via}`, async () => {
		const dir = repository({
			"quest.toml": task("task", `exec ${quote(process.execPath)} leaf.js`),
			"leaf.js": `let signals = 0;
				process.on('SIGINT', () => signals++);
				console.log('ready');
				setTimeout(() => console.log('interrupts=' + signals), 1000);`,
		});
		const bin = realQuest();
		const owner = join(tempDir(), "owner.ts");
		const source = (path: string) => JSON.stringify(fileURLToPath(new URL(path, import.meta.url)));
		writeFileSync(
			owner,
			`import { scope } from ${source("../src/ci/gate.ts")};
			import { interrupts } from ${source("../src/sys/interrupt.ts")};
			const [unit, ...command] = process.argv.slice(2);
			process.exit(await scope(unit)(command, process.env, interrupts()));`,
		);
		const command = [
			process.execPath,
			`--config=${fileURLToPath(new URL("../../../bunfig.toml", import.meta.url))}`,
			owner,
			`quest-gate-${randomUUID()}.scope`,
			...shell,
			join(bin, "quest"),
			"--root",
			dir,
			"test",
			"--tier",
			"pr",
			"--all",
			"--no-cache",
		];
		const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, QUEST_GATE_ADMITTED: "1" };
		const result = await onTerminal(command, "\x03", env);
		expect(result.output).toContain("interrupts=1");
		expect(result.code).toBe(130);
	});
}

test.if(posix)("expiry of an enclosing process group gate kills a stubborn quest test task", async () => {
	const ready = join(tempDir(), "pid");
	const receipt = pipeReceipt(ready);
	const dir = repository({
		"quest.toml": task("stubborn", `trap '' TERM; echo "$$" > ${quote(ready)}; exec sleep 300`),
	});
	const quest = join(realQuest(), "quest");
	const cancel = interrupts();
	vi.useFakeTimers();
	const lifetime = gateLifetime(cancel, { alive: () => true, close() {} });
	const env = { ...process.env, QUEST_GATE_ADMITTED: "1" };
	const result = group([quest, "--root", dir, "test", "--tier", "pr", "--all", "--no-cache"], env, cancel);
	try {
		lifetime.start(1_000);
		const pid = (await receipt).trim();
		vi.advanceTimersByTime(3_000);
		await result;
		// The wait needs real timers.
		vi.useRealTimers();
		await terminated(pid);
	} finally {
		cancel.force();
		await result;
		lifetime.close();
		cancel.close();
		vi.useRealTimers();
	}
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

test.if(posix)("query prints one matrix entry per task and operating system and runs nothing", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"quest.toml": [
			'[tests.build]\ntier = "pr"\nrun = "touch ran"\ncaches = ["mbx"]\n',
			'[tests.test]\ntier = "gate"\ntags = ["test"]\nrun = "touch ran"\nafter = ["build"]\nos = ["linux"]\ncapabilities = ["kvm"]\n',
		].join(""),
	});
	const out = await runIn(dir, { tier: "gate", all: true, query: true, os: ["linux", "macos"] });
	expect(out.code).toBe(0);
	expect(JSON.parse(out.stdout)).toEqual({
		include: [
			{
				task: "build",
				os: "linux",
				tier: "pr",
				tags: [],
				after: [],
				nix: true,
				capabilities: [],
				caches: ["mbx"],
			},
			{
				task: "test",
				os: "linux",
				tier: "gate",
				tags: ["test"],
				after: ["build"],
				nix: true,
				capabilities: ["kvm"],
				caches: [],
			},
			{
				task: "build",
				os: "macos",
				tier: "pr",
				tags: [],
				after: [],
				nix: true,
				capabilities: [],
				caches: ["mbx"],
			},
		],
	});
	expect(existsSync(join(dir, "ran"))).toBe(false);
	expect(out.log).toEqual([]);
	const tagged = await runIn(dir, { tier: "gate", all: true, query: true, os: ["linux", "macos"], tags: ["test"] });
	expect(JSON.parse(tagged.stdout).include.map(({ task }: { task: string }) => task)).toEqual(["build", "test"]);
});

test.if(posix)("query picks each operating system's tasks and what they run after on its own", async () => {
	const dir = repository({
		"quest.toml": [
			task("build", "true", 'paths = ["build/"]\nos = ["linux", "macos"]'),
			task("test", "true", 'paths = ["test/"]\nafter = ["build"]\nos = ["linux"]'),
		].join(""),
	});
	write(dir, { "test/a": "" });
	const out = await runIn(dir, { query: true, os: ["linux", "macos"] });
	// No change picks a macOS task, so the Linux test's build stays on Linux.
	expect(JSON.parse(out.stdout).include.map(({ task, os }: { task: string; os: string }) => `${task}/${os}`)).toEqual([
		"build/linux",
		"test/linux",
	]);
	const only = await runIn(dir, { query: true, os: ["linux", "macos"], only: ["test"] });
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

test.if(posix)("inside nix develop, mbx's Cargo shim goes back in front of the dev shell's tools", async () => {
	const dir = repository({
		"flake.nix": "{}",
		// biome-ignore lint/suspicious/noTemplateCurlyInString: shell or Nix syntax the test runs or parses
		"quest.toml": '[tests.nixed]\ntier = "pr"\nrun = "echo first=${PATH%%:*}"\nenvironment = { A = "1" }\n',
	});
	// The launcher runs an inherited BASH_ENV no second time before the task's own Bash.
	const counter = join(tempDir(), "count");
	const startup = join(tempDir(), "startup.sh");
	writeFileSync(startup, `echo ran >> ${quote(counter)}\n`);
	const out = await runIn(dir, { all: true }, { MBX_CARGO_SHIM_DIR: "/shim", BASH_ENV: startup });
	expect(out.code, out.stderr).toBe(0);
	expect(out.stdout).toBe("nixed | first=/shim\n");
	expect(readFileSync(counter, "utf8")).toBe("ran\n");
	// Without it, the command is the shell's own.
	const plain = await runIn(dir, { all: true });
	expect(plain.log).toContain(`nix develop ${dir} --command env A=1 bash -eo pipefail -c echo first=\${PATH%%:*}`);
});

test.if(posix)("only --query accepts tasks for another operating system", async () => {
	const here = nativeOs();
	const other = here === "linux" ? "macos" : "linux";
	const dir = repository({ "quest.toml": task("port", "touch ran", `os = ["${other}"]`) });
	await expect(runIn(dir, { all: true, os: [other] })).rejects.toThrow(
		`quest test executes only this host's (${here}) tasks, not ${other}'s; --query lists any operating system's`,
	);
	await expect(runIn(dir, { all: true, os: [here, other] })).rejects.toThrow(`not ${other}'s`);
	expect(existsSync(join(dir, "ran"))).toBe(false);
	const query = await runIn(dir, { all: true, os: [other], query: true });
	expect(query.code).toBe(0);
	expect(JSON.parse(query.stdout).include).toEqual([expect.objectContaining({ task: "port", os: other })]);
});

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
	expect(problem("junit.xml", "<testsuites><testsuite>")).toMatch(/unclosed tag/);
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
	const previous = { PATH: process.env.PATH, admitted: process.env.QUEST_GATE_ADMITTED };
	process.env.PATH = `${bin}:${process.env.PATH}`;
	process.env.QUEST_GATE_ADMITTED = "1";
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
		process.env.PATH = previous.PATH;
		if (previous.admitted === undefined) delete process.env.QUEST_GATE_ADMITTED;
		else process.env.QUEST_GATE_ADMITTED = previous.admitted;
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
			env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, QUEST_GATE_ADMITTED: "1" },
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

test("a repository with quest.toml and flake.nix substitutes from Kixel Quest's cache in nixConfig", () => {
	const problems = (flake: string | null) =>
		manifestProblems((path) => {
			if (path === "quest.toml") return { kind: "file", text: task("a", "true") };
			return path === "flake.nix" && flake !== null ? { kind: "file", text: flake } : null;
		});
	const missing = [
		"quest.toml: the repository opts into Kixel Quest, so flake.nix's nixConfig must list https://nix.kixel.quest in extra-substituters",
	];
	const untrusted = [
		`quest.toml: the repository opts into Kixel Quest, so flake.nix's nixConfig must list ${KEY} in extra-trusted-public-keys`,
	];
	// Even a manifest whose every task sets nix = false opts into Kixel Quest, which needs Nix.
	expect(problems(null)).toEqual([
		"quest.toml: the repository opts into Kixel Quest, which needs Nix, but there is no flake.nix at its root",
	]);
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
		`quest.toml: the repository opts into Kixel Quest, so flake.nix's nixConfig must list ${KEY} in trusted-public-keys`,
	]);
	expect(
		problems(
			'{ nixConfig = { substituters = [ "https://cache.nixos.org" ]; extra-substituters = [ "https://nix.kixel.quest" ]; }; }',
		),
	).toEqual([
		"quest.toml: the repository opts into Kixel Quest, so flake.nix's nixConfig must list https://nix.kixel.quest in substituters",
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
	write(dir, { "quest.toml": '[tests.a]\ntier = "pr"\nrun = "x"\n' });
	expect(await check()).toEqual({
		code: 1,
		stderr:
			"quest: quest.toml: the repository opts into Kixel Quest, which needs Nix, but there is no flake.nix at its root\n",
	});
	// A dangling flake symlink is no flake, and a commit holds any symlink only as its target's path.
	symlinkSync("missing.nix", join(dir, "flake.nix"));
	expect(await check()).toEqual({
		code: 1,
		stderr:
			"quest: quest.toml: the repository opts into Kixel Quest, which needs Nix, but flake.nix is a symlink, not a regular file at its root\n",
	});
	rmSync(join(dir, "flake.nix"));
	write(dir, { "flake.nix": "{}" });
	expect(await check()).toEqual({
		code: 1,
		stderr:
			"quest: quest.toml: the repository opts into Kixel Quest, so flake.nix's nixConfig must list https://nix.kixel.quest in extra-substituters\n",
	});
	write(dir, { "flake.nix": CACHED_FLAKE });
	expect((await check()).code).toBe(0);
	// A commit holds a symlink as its target's path, so quest merge could not read one; neither does quest check.
	write(dir, { "ci/tasks.toml": '[tests.a]\ntier = "pr"\nrun = "x"\n' });
	rmSync(join(dir, "quest.toml"));
	symlinkSync("ci/tasks.toml", join(dir, "quest.toml"));
	expect(await check()).toEqual({
		code: 1,
		stderr: "quest: quest.toml: must be a regular file, not a symlink\n",
	});
	// quest merge checks quest.toml at a checkout's root without Quest's marker in AGENTS.md, and so does quest check.
	rmSync(join(dir, "quest.toml"));
	write(dir, { "quest.toml": '[tests.a]\ntier = "pr"\nrun = "x"\n', "flake.nix": "{}", "AGENTS.md": "# Agents\n" });
	expect((await check()).stderr).toContain("flake.nix's nixConfig must list https://nix.kixel.quest");
	// A tree nested in a checkout, such as an example, has no quest.toml of its own.
	const nested = join(dir, "example");
	write(nested, {
		"quest/README.md": "# Quests\n\n## Goal\n\nWork.\n",
		"quest.toml": '[tests.a]\ntier = "pr"\nrun = "x"\n',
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
		const out = await runIn(dir, { all: true, cache: true }, env, undefined, undefined, undefined, () => features);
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
	const { env, state, entry } = optedIn();
	const first = await runIn(dir, { all: true, cache: true }, env, entry);
	expect(savingsLog(state)[0]!.units).toContainEqual(
		expect.objectContaining({ unit: "edit", passed: true, digest: null, lookedUpAt: instant }),
	);
	expect(first.stderr).toContain("quest: edit is not cached, since its inputs changed while it ran\n");
	expect((await runIn(dir, { all: true, cache: true }, env, entry)).stdout).toBe("edit | ran\n");
});

/** `cargo metadata` output for a workspace at `top` of crates in their own directories, each with its dependencies. */
function metadata(
	top: string,
	crates: Record<string, { deps?: string[]; dev?: string[]; registry?: Record<string, string> }>,
): string {
	const id = (name: string) => `path+file://${top}/${name}#${name}@0.1.0`;
	const registry = "registry+https://github.com/rust-lang/crates.io-index";
	const packages: unknown[] = [];
	const nodes: unknown[] = [];
	for (const [name, spec] of Object.entries(crates)) {
		packages.push({
			id: id(name),
			name,
			version: "0.1.0",
			source: null,
			manifest_path: `${top}/${name}/Cargo.toml`,
		});
		const deps = [
			...(spec.deps ?? []).map((dep) => ({ pkg: id(dep), dep_kinds: [{ kind: null }] })),
			...(spec.dev ?? []).map((dep) => ({ pkg: id(dep), dep_kinds: [{ kind: "dev" }] })),
		];
		for (const [dep, version] of Object.entries(spec.registry ?? {})) {
			const pkg = `${registry}#${dep}@${version}`;
			packages.push({
				id: pkg,
				name: dep,
				version,
				source: registry,
				manifest_path: `/registry/${dep}/Cargo.toml`,
			});
			nodes.push({ id: pkg, features: ["default"], deps: [] });
			deps.push({ pkg, dep_kinds: [{ kind: null }] });
		}
		nodes.push({ id: id(name), features: [], deps });
	}
	return JSON.stringify({
		packages,
		workspace_members: Object.keys(crates).map(id),
		workspace_root: top,
		resolve: { nodes, root: null },
	});
}

const ran = (out: { stdout: string }) => out.stdout.split("\n").filter(Boolean).sort();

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

test.if(posix)("named shells run uncached tasks outside an entered default shell", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"quest.toml": [
			'[tests.job]\ntier="pr"\ndev_shell="server"\ncache=false\nrun="echo $STUB_NAME"\n',
			'[tests.web]\ntier="pr"\nrun="echo ok"\n',
		].join(""),
	});
	for (const cache of [true, false]) {
		const out = await runIn(dir, { all: true, cache }, { XDG_CACHE_HOME: tempDir(), ...entered(dir) });
		expect(ran(out)).toEqual(["job | server", "web | ok"]);
		expect(out.log).toContain(
			`nix develop ${dir}#devShells.${nixSystem()}.server --command bash -eo pipefail -c echo $STUB_NAME`,
		);
	}
});

test.if(posix)("Cargo metadata comes from the workspace task's named shell", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"Cargo.toml": "[workspace]",
		"Cargo.lock": "",
		"a/Cargo.toml": "",
		"b/Cargo.toml": "",
		"quest.toml": ["one", "two"]
			.map(
				(name) =>
					`[tests.${name}]\ntier="pr"\nworkspace="cargo"\ndev_shell="${name}"\nrun="echo $QUEST_UNITS $STUB_NAME"\n`,
			)
			.join(""),
	});
	write(dir, {
		".git/stub-hook": 'export STUB_METADATA="$PWD/.git/$STUB_NAME.json"',
		".git/one.json": metadata(dir, { a: {} }),
		".git/two.json": metadata(dir, { b: {} }),
	});
	for (const cache of [true, false]) {
		const out = await runIn(dir, { all: true, cache }, { XDG_CACHE_HOME: tempDir() });
		expect(ran(out)).toEqual(["one | a one", "two | b two"]);
	}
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
		// A change to the manifest reaches every crate, still less the excluded ones.
		execFileSync("git", ["-C", dir, "checkout", "--", "."], { stdio: "ignore" });
		write(dir, { "quest.toml": `${readFileSync(join(dir, "quest.toml"), "utf8")}\n` });
		expect(ran(await runIn(dir, {}, env))).toEqual([`test | a b c ${id("a")} ${id("b")} ${id("c")}`]);
		// So does a change to the dev shell, whose tools build every crate.
		execFileSync("git", ["-C", dir, "checkout", "--", "."], { stdio: "ignore" });
		write(dir, { "flake.nix": "{ }" });
		expect(ran(await runIn(dir, {}, env))).toEqual([`test | a b c ${id("a")} ${id("b")} ${id("c")}`]);
	},
);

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

test.if(posix)("a Cargo.lock change selects only the crates whose resolved packages it changes", async () => {
	const lock = (rand: string, extra = "") =>
		`version = 4\n${extra}\n` +
		[
			'name = "a"\nversion = "0.1.0"\ndependencies = ["rand"]',
			'name = "b"\nversion = "0.1.0"\ndependencies = ["serde"]',
			'name = "c"\nversion = "0.1.0"\ndependencies = ["a"]',
			`name = "rand"\nversion = "${rand}"\nsource = "registry+https://github.com/rust-lang/crates.io-index"`,
			'name = "serde"\nversion = "1.0.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"',
		]
			.map((entry) => `\n[[package]]\n${entry}\n`)
			.join("");
	const dir = repository({
		"flake.nix": "{}",
		"Cargo.toml": '[workspace]\nmembers = ["a", "b", "c"]\n',
		"a/Cargo.toml": "",
		"b/Cargo.toml": "",
		"c/Cargo.toml": "",
		"Cargo.lock": lock("0.8.0"),
		"quest.toml": `[tests.test]\ntier = "pr"\nrun = 'echo "testing $QUEST_UNITS"'\nworkspace = "cargo"\n`,
	});
	const file = join(dir, ".git", "stub-metadata.json");
	const crates = (rand: string) => ({
		a: { registry: { rand } },
		b: { registry: { serde: "1.0.0" } },
		c: { deps: ["a"] },
	});
	const go = () => runIn(dir, {}, { XDG_CACHE_HOME: tempDir(), STUB_METADATA: file });

	// Bumping a's registry package selects a and its dependent c, not b.
	writeFileSync(file, metadata(dir, crates("0.8.5")));
	write(dir, { "Cargo.lock": lock("0.8.5") });
	const bumped = await go();
	expect(bumped.stderr).toContain("quest: test selects 2 of 3 crates\n");
	expect(ran(bumped)).toEqual(["test | testing a c"]);
	// A table outside the packages, such as an unused patch, can change any crate's build.
	write(dir, { "Cargo.lock": lock("0.8.5", '\n[[patch.unused]]\nname = "x"\nversion = "1.0.0"\n') });
	expect(ran(await go())).toEqual(["test | testing a b c"]);
	// So can a lockfile no structured diff reads.
	write(dir, { "Cargo.lock": "# changed" });
	expect(ran(await go())).toEqual(["test | testing a b c"]);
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
		const cache = join(env.XDG_CACHE_HOME, "quest", "tasks");
		const missing = readdirSync(cache).find((name) => {
			if (!/^[0-9a-f]{64}$/.test(name)) return false;
			return JSON.parse(readFileSync(join(cache, name), "utf8")).crate === "b";
		});
		rmSync(join(cache, missing!));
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
		chmodSync(join(env.XDG_CACHE_HOME, "quest", "tasks"), 0o777);
		await expect(go()).rejects.toThrow("must belong to this user and be writable by no one else");
	},
);

// Keep the same Nix executable across invocations. runIn normally creates fresh stubs with every call.
function shellLookup() {
	const { bin, log } = stubs();
	const drv = join(bin, "shell.drv");
	writeFileSync(drv, "");
	const env = { XDG_CACHE_HOME: tempDir(), STUB_SHELL: drv, PATH: `${bin}:${process.env.PATH}` };
	const calls = async (dir: string, extra: NodeJS.ProcessEnv = {}, options: Partial<TestOptions> = {}) => {
		writeFileSync(log, "");
		const out = await runIn(dir, { all: true, cache: true, ...options }, { ...env, ...extra });
		expect(out.code, out.stderr).toBe(0);
		return readFileSync(log, "utf8")
			.split("\n")
			.filter((line) => line.startsWith("nix path-info")).length;
	};
	return { env, calls };
}

const shellFiles = {
	"flake.nix": "{}",
	"flake.lock": "{}",
	"nix/tool.nix": "{}",
	"package.json": "{}",
	"src/a": "1",
	"quest.toml": '[repo]\nshell = ["nix/"]\n[tests.check]\ntier = "pr"\nrun = "true"\npaths = ["src/"]\n',
};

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

test.if(posix)("dev-shell lookup verifies and keys tracked relative path inputs, including submodules", async () => {
	const lock = (path: string) => JSON.stringify({ nodes: { dep: { parent: [], locked: { type: "path", path } } } });
	const dir = repository({
		...shellFiles,
		"quest.toml": shellFiles["quest.toml"].replace('"nix/"', '"dep/"'),
		"flake.lock": lock("./dep"),
	});
	const inner = repository({ "tool.nix": "1" });
	execFileSync("git", ["-C", dir, "-c", "protocol.file.allow=always", "submodule", "add", "-q", inner, "dep"]);
	const { calls } = shellLookup();
	const lookup = () => calls(dir, { STUB_READ: "dep/tool.nix" });
	expect(await lookup()).toBe(2);
	write(dir, { "src/a": "dirty" });
	expect(await lookup()).toBe(0);
	for (const value of ["2", "3"]) {
		write(dir, { "dep/tool.nix": value });
		expect(await lookup()).toBe(2);
		expect(await lookup()).toBe(0);
	}
	write(dir, { "flake.nix": "different store path" });
	for (const extra of [{ STUB_PROBE: "src/a" }, { STUB_READ: "src/a" }]) {
		expect(await calls(dir, extra)).toBe(2);
		expect(await calls(dir, extra)).toBe(2);
	}
	write(dir, { "flake.lock": lock("./src"), "quest.toml": shellFiles["quest.toml"] });
	expect(await calls(dir, { STUB_READ: "src/a" })).toBe(2);
	expect(await calls(dir)).toBe(0);
	write(dir, { "src/a": "changed" });
	expect(await calls(dir)).toBe(2);
	// A probe inside a path input sees files no key covers, so its shell stays live.
	write(dir, { "src/a": "builtins.pathExists ../optional" });
	expect(await calls(dir)).toBe(1);
	expect(await calls(dir)).toBe(1);
	write(dir, { "untracked/file": "" });
	for (const path of ["../outside", inner, "./untracked", "./missing"]) {
		write(dir, { "flake.lock": lock(path) });
		expect(await calls(dir), path).toBe(1);
		expect(await calls(dir), path).toBe(1);
	}
});

test.if(posix)("dev-shell lookup keeps each named shell's verified derivation apart", async () => {
	const dir = repository({
		...shellFiles,
		"quest.toml": `${shellFiles["quest.toml"]}[tests.rust]\ntier = "pr"\nrun = "true"\npaths = ["src/"]\ndev_shell = "rust"\n`,
	});
	const { env, calls } = shellLookup();
	const shells = dirname(env.STUB_SHELL);
	writeFileSync(join(shells, "rust.drv"), "");
	// Each shell is looked up and verified against the filtered flake once, then both hit.
	expect(await calls(dir, { STUB_SHELLS: shells })).toBe(4);
	expect(await calls(dir, { STUB_SHELLS: shells })).toBe(0);
});

test.if(posix)(
	"dev-shell lookup diagnoses undeclared reads and probes, including a probe absent on the first run",
	async () => {
		const dir = repository({
			...shellFiles,
			"flake.nix": "builtins.pathExists ./optional",
			"missing.lock": "tracked",
		});
		const { calls } = shellLookup();
		const run = () => calls(dir, { STUB_PROBE: "optional" });
		expect(await run()).toBe(2);
		write(dir, { optional: "tracked" });
		execFileSync("git", ["-C", dir, "add", "optional"]);
		await expect(run()).rejects.toThrow(/\[repo\] shell/);
		write(dir, { "flake.nix": "builtins.readFile ./missing.lock" });
		await expect(calls(dir, { STUB_READ: "missing.lock" })).rejects.toThrow(/\[repo\] shell[\s\S]*missing.lock/);
		write(dir, { "quest.toml": shellFiles["quest.toml"].replace('"nix/"', '"nix/", "missing.lock"') });
		expect(await calls(dir, { STUB_READ: "missing.lock" })).toBe(2);
		expect(await calls(dir)).toBe(0);
	},
);

test.if(posix)(
	"a change to the flake picks every Nix test, and only a new shell or the test's own files miss its pass",
	async () => {
		const dir = repository({
			"flake.nix": "{}\n",
			"flake.lock": "{}\n",
			"nix/shell.nix": "{}\n",
			"package.json": "{}\n",
			"quest.toml": [
				'[repo]\ninvalidate_all = ["package.json"]\nshell = ["nix/"]\n',
				'[tests.check]\ntier = "pr"\nrun = "echo checked"\npaths = ["src/"]\n',
				'[tests.format]\ntier = "pr"\nrun = "echo formatted"\npaths = ["**/*.nix"]\n',
				task("host", "echo host", 'paths = ["src/"]'),
			].join(""),
			"src/a": "1",
		});
		const env = { XDG_CACHE_HOME: tempDir() };
		const go = (extra: NodeJS.ProcessEnv = {}) => runIn(dir, { cache: true }, { ...env, ...extra });
		const cached = (out: { stderr: string }) =>
			out.stderr
				.split("\n")
				.filter((line) => line.startsWith("quest: cached (hit) "))
				.sort();
		expect(ran(await runIn(dir, { all: true, cache: true }, env))).toEqual([
			"check  | checked",
			"format | formatted",
			"host   | host",
		]);
		// The shell's derivation is unchanged, so check takes its pass while format, whose paths name the files, reruns.
		for (const [path, text] of [
			["flake.nix", "# a comment\n{}\n"],
			["flake.lock", '{"nodes": {}}\n'],
			["nix/shell.nix", "# a comment\n{}\n"],
		]) {
			write(dir, { [path!]: text! });
			const out = await go();
			expect(ran(out), path).toEqual(path === "flake.lock" ? [] : ["format | formatted"]);
			expect(cached(out), path).toEqual(
				path === "flake.lock"
					? ["quest: cached (hit) check", "quest: cached (hit) format"]
					: ["quest: cached (hit) check"],
			);
		}
		// A change to the shell's derivation misses every Nix test's pass, and still leaves the task without Nix alone.
		expect(ran(await go({ STUB_SHELL: "/nix/store/other-shell.drv" }))).toEqual([
			"check  | checked",
			"format | formatted",
		]);
		// An invalidate_all file is in every digest.
		execFileSync("git", ["-C", dir, "checkout", "-q", "--", "."]);
		write(dir, { "package.json": '{"name": "a"}\n' });
		expect(ran(await go())).toEqual(["check  | checked", "format | formatted", "host   | host"]);
	},
);

test.if(posix)("setup runs only for cache misses and explicit requests", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"quest.toml": [
			'[tests.check]\ntier = "pr"\nrun = "cat out/gen src/check"\nafter = ["gen"]\npaths = ["src/check"]\n',
			'[tests.other]\ntier = "pr"\nrun = "cat out/gen"\nafter = ["gen"]\npaths = ["src/other"]\n',
			'[tests.alone]\ntier = "pr"\nrun = "echo alone"\npaths = ["src/alone"]\n',
			'[setup.prepare]\nrun = "mkdir -p out; echo prepared"\n',
			'[setup.gen]\nrun = "cat schema/a > out/gen; echo generated"\ninputs = ["schema/"]\nafter = ["prepare"]\n',
		].join(""),
		"src/check": "first\n",
		"src/other": "other\n",
		"schema/a": "one\n",
		".gitignore": "out/\n",
	});
	const env = { XDG_CACHE_HOME: tempDir() };
	const go = (only: string[] | null = null) => runIn(dir, { all: true, cache: true, only }, env);
	expect((await go()).code).toBe(0);
	rmSync(join(dir, "out"), { recursive: true });

	const warm = await go();
	expect(warm.code).toBe(0);
	expect(ran(warm)).toEqual([]);
	expect(warm.stderr).toContain("quest: 3 passed (3 cached)\n");
	expect(existsSync(join(dir, "out"))).toBe(false);

	// Only check misses. Its command reads the output of both steps through the setup chain.
	write(dir, { "src/check": "second\n" });
	const miss = await go(["check", "other"]);
	expect(miss.code).toBe(0);
	expect(ran(miss)).toEqual(["check   | one", "check   | second", "gen     | generated", "prepare | prepared"]);
	expect(miss.stderr).toContain("quest: cached (hit) other\n");
	rmSync(join(dir, "out"), { recursive: true });

	const explicit = await go(["check", "gen"]);
	expect(explicit.code).toBe(0);
	expect(ran(explicit)).toEqual(["gen     | generated", "prepare | prepared"]);
	expect(explicit.stderr).toContain("quest: cached (hit) check\n");

	// A cached consumer still waits for a retained prerequisite through a setup it can skip.
	const ancestor = await go(["check", "prepare"]);
	expect(ancestor.code).toBe(0);
	expect(ran(ancestor)).toEqual(["prepare | prepared"]);
	expect(ancestor.stderr).toMatch(/quest: prepare passed[^\n]*\nquest: check passed, cached/);

	// A change to a setup input invalidates both consumers' passes.
	write(dir, { "schema/a": "two\n" });
	const changed = await go();
	expect(changed.code).toBe(0);
	expect(ran(changed)).toEqual([
		"check   | second",
		"check   | two",
		"gen     | generated",
		"other   | two",
		"prepare | prepared",
	]);
	expect(changed.stderr).toContain("quest: cached (hit) alone\n");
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
				`[tests.test]\ntier = "pr"\nrun = '${show("test")}'\nafter = ["build"]\npass = ["TOKEN"]\n`,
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
			`build | build flags=shell profile=unset secret=unset token=unset home=${home} tmp=${tmp}`,
			`lint  | lint flags=shell profile=unset secret=hidden token=t home=${home} tmp=${tmp}`,
			`test  | test flags=shell profile=unset secret=unset token=t home=${home} tmp=${tmp}`,
		]);
		expect(first.log.filter((line) => line.startsWith("nix develop "))).toEqual([expect.stringContaining("quest-env")]);
		// Neither a variable the digest leaves out, a carried or passed one, nor a keyed one equal to the dev shell's,
		// as an entered shell's own is, changes the digest, so the pass holds.
		const other = { SECRET: "other", HOME: "/home/other", TOKEN: "u", RUSTFLAGS: "shell" };
		expect(ran(await go(other))).toEqual([
			`build | build flags=shell profile=unset secret=unset token=unset home=/home/other tmp=${tmp}`,
			`lint  | lint flags=shell profile=unset secret=other token=u home=/home/other tmp=${tmp}`,
		]);
		// A keyed one misses the pass recorded without it, and reaches both, even over the dev shell's own value.
		for (const [name, value, flags, profile] of [
			["NEXTEST_PROFILE", "ci", "shell", "ci"],
			["RUSTFLAGS", "-D warnings", "-D warnings", "unset"],
			["CI", "true", "shell", "unset"],
		] as const) {
			const keyed = (task: string, secret: string, token: string) =>
				`${task.padEnd(5)} | ${task} flags=${flags} profile=${profile} secret=${secret} token=${token} home=${home} tmp=${tmp}`;
			const lint = `lint  | lint flags=shell profile=${profile} secret=hidden token=t home=${home} tmp=${tmp}`;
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
			`test  | test flags=shell profile=unset secret=unset token=t home=${home} tmp=${tmp}`,
		);
		write(home, { ".cargo/config.toml": "[build]\nrustflags = []\n" });
		expect((await go()).stderr).toContain("quest: cached (hit) test\n");
		// One that cannot be read leaves the task uncached.
		chmodSync(config, 0o000);
		expect((await go()).stderr).toContain(
			`quest: test is not cached, since it cannot read the Cargo configuration ${config}\n`,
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
	// The same ancestor config a level further away has different provenance.
	execFileSync("git", ["clone", "-q", dir, join(second, "nested")]);
	rmSync(join(second, ".cargo"), { recursive: true });
	expect(ran(await go(join(second, "nested"), secondHome))).toEqual(["test | tested"]);
	write(secondHome, { config: "[net]\nretry = 4\n" });
	expect(ran(await go(join(second, "nested"), secondHome))).toEqual(["test | tested"]);
	// Cargo versions disagree on whether to load the same ancestor config again via a symlinked home.
	const ancestorCargo = join(otherParent, ".cargo");
	const alias = join(tempDir(), "home");
	symlinkSync(ancestorCargo, alias);
	write(secondHome, { config: "[net]\nretry = 3\n" });
	expect(ran(await go(join(second, "nested"), secondHome))).toEqual(["test | tested"]);
	expect(ran(await go(join(second, "nested"), ancestorCargo))).toEqual(["test | tested"]);
	expect(ran(await go(join(second, "nested"), alias))).toEqual(["test | tested"]);
	expect((await go(join(second, "nested"), alias)).stderr).toContain("quest: cached (hit) test\n");
});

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
			expect(out.log.filter((line) => line.startsWith("quest gate"))).toEqual([]);
			expect(out.stdout + out.stderr).not.toMatch(/hidden|retry|echo/);
			return explained(out);
		};
		const first = await explain();
		expect(existsSync(join(base.XDG_CACHE_HOME!, "quest", "tasks"))).toBe(false);
		expect(Object.keys(first)).toEqual(
			[
				...["digest", "version", "system", "cpu", "shell", "run", "environment"],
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
		["host", "it runs without Nix, which pins none of its tools", false],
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
		expect(out.log.filter((line) => line.startsWith("quest gate"))).toEqual([]);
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
	for (const args of [["--query"], ["--only", "off"], ["--no-cache"]]) {
		const out = await cli(...args);
		expect(out.code).not.toBe(0);
		expect(out.stderr).toContain("cannot be used with");
	}
});

test.if(posix)("path-free link arguments in a Cargo config keep cache passes portable across checkouts", async () => {
	// moq-dev/moq's Android flags: library names and operand-free linker switches name no file.
	const android =
		'[target.\'cfg(target_os = "android")\']\nrustflags = ["-C", "link-arg=-lc++abi", "-C", "link-arg=-Wl,--no-undefined"]\n';
	const dir = repository({
		"flake.nix": "{}",
		"quest.toml": '[tests.test]\ntier = "pr"\nrun = "echo tested"\npass = ["CARGO_HOME"]\n',
		".cargo/config.toml": android,
	});
	const first = join(tempDir(), "repo");
	const second = join(tempDir(), "nested", "repo");
	for (const checkout of [first, second]) execFileSync("git", ["clone", "-q", dir, checkout]);
	const cache = tempDir();
	const home = tempDir();
	const go = (checkout: string) =>
		runIn(checkout, { all: true, cache: true }, { XDG_CACHE_HOME: cache, CARGO_HOME: home });
	expect(ran(await go(first))).toEqual(["test | tested"]);
	expect((await go(second)).stderr).toContain("quest: cached (hit) test\n");
	// Editing the config still invalidates the pass.
	write(second, {
		".cargo/config.toml": android.replace("--no-undefined", "--as-needed"),
	});
	expect(ran(await go(second))).toEqual(["test | tested"]);
});

test.if(posix)("relative Cargo paths can tie a cache pass to the checkout or the config location", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"quest.toml": '[tests.test]\ntier = "pr"\nrun = "echo tested"\npass = ["CARGO_HOME"]\n',
		".cargo/config.toml": '[target.x86_64-unknown-linux-gnu]\nlinker = "../toolchain/cc"\n',
	});
	const firstParent = tempDir();
	const secondParent = tempDir();
	const first = join(firstParent, "repo");
	const second = join(secondParent, "repo");
	for (const checkout of [first, second]) execFileSync("git", ["clone", "-q", dir, checkout]);
	const firstHome = tempDir();
	const secondHome = tempDir();
	const cache = tempDir();
	const go = (checkout: string, home: string) =>
		runIn(checkout, { all: true, cache: true }, { XDG_CACHE_HOME: cache, CARGO_HOME: home });
	expect(ran(await go(first, firstHome))).toEqual(["test | tested"]);
	expect(ran(await go(second, secondHome))).toEqual(["test | tested"]);
	for (const checkout of [first, second]) rmSync(join(checkout, ".cargo/config.toml"));
	for (const [firstConfig, secondConfig, name, text] of [
		[first, second, ".cargo/config.toml", '[build]\nrustflags = ["-C", "link-arg=-Tmemory.x"]\n'],
		[first, second, ".cargo/config.toml", '[build]\nrustflags = ["-C", "link-arg=-Wl,--version-script=exports.map"]\n'],
		[first, second, ".cargo/config.toml", '[build]\nrustflags = ["-Clink-arg=-l:libfoo.a"]\n'],
		[first, second, ".cargo/config.toml", '[build]\nrustflags = ["--cfg", "@flags"]\n'],
		[
			first,
			second,
			".cargo/config.toml",
			'[alias]\ndocs = ["rustdoc", "--lib", "--", "--html-in-header", "header.html"]\n',
		],
		[first, second, ".cargo/config.toml", '[alias]\ndocs = "rustdoc --lib -- --html-in-header header.html"\n'],
		[firstParent, secondParent, ".cargo/config.toml", '[source.local]\ndirectory = "vendor"\n'],
		[firstHome, secondHome, "config.toml", '[env]\nSDK = { value = "sdk", relative = true }\n'],
	] as const) {
		write(firstConfig, { [name]: text });
		write(secondConfig, { [name]: text });
		expect(ran(await go(first, firstHome))).toEqual(["test | tested"]);
		expect(ran(await go(second, secondHome))).toEqual(["test | tested"]);
		expect((await go(first, firstHome)).stderr).toContain("quest: cached (hit) test\n");
		rmSync(join(firstConfig, name));
		rmSync(join(secondConfig, name));
	}
});

test.if(posix)("a Cargo config that includes other files leaves the task uncached", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"quest.toml": '[tests.test]\ntier = "pr"\nrun = "echo tested"\n',
		".cargo/config.toml": 'include = ["../outside.toml"]\n',
	});
	const env = { XDG_CACHE_HOME: tempDir() };
	const out = await runIn(dir, { all: true, cache: true }, env);
	expect(out.stderr).toContain("includes other files");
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

for (const source of ["caller environment", "task environment", "Cargo config"] as const) {
	test.if(posix)(`a Cargo lockfile override from the ${source} leaves an ordinary task uncached`, async () => {
		const dir = repository({
			"flake.nix": "{}",
			".gitignore": "generated/\n",
			"quest.toml":
				'[tests.test]\ntier = "pr"\n' +
				(source === "Cargo config"
					? 'run = "cat generated/Cargo.lock"\n'
					: `run = 'cat "$CARGO_RESOLVER_LOCKFILE_PATH"'\n`) +
				(source === "task environment"
					? 'environment = { CARGO_RESOLVER_LOCKFILE_PATH = "generated/Cargo.lock" }\n'
					: ""),
			...(source === "Cargo config"
				? { ".cargo/config.toml": '[resolver]\nlockfile-path = "generated/Cargo.lock"\n' }
				: {}),
		});
		const env = {
			XDG_CACHE_HOME: tempDir(),
			...(source === "caller environment" ? { CARGO_RESOLVER_LOCKFILE_PATH: "generated/Cargo.lock" } : {}),
		};
		const go = () => runIn(dir, { all: true, cache: true }, env);
		write(dir, { "generated/Cargo.lock": "version = 3\n" });
		const first = await go();
		expect(first.code, first.stderr).toBe(0);
		expect(ran(first)).toEqual(["test | version = 3"]);

		write(dir, { "generated/Cargo.lock": "version = 4\n" });
		const second = await go();
		expect(second.code, second.stderr).toBe(0);
		expect(ran(second)).toEqual(["test | version = 4"]);
		expect(second.stderr).toContain("quest: test is not cached, since it uses a Cargo lockfile override\n");
	});
}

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
		const { env, state, entry } = optedIn();
		const bytes = Buffer.from("\ufeff<testsuites>\r\n</testsuites>");
		expect((await runIn(dir, { all: true, cache: true }, env, entry)).code).toBe(1);
		expect(savingsLog(state)[0]!.units).toContainEqual(
			expect.objectContaining({ unit: "bad", passed: true, digest: null, lookedUpAt: instant }),
		);
		expect(readFileSync(join(dir, "out", "junit.xml"))).toEqual(bytes);
		const report = join(tempDir(), "report");
		const second = await runIn(dir, { all: true, cache: true, report }, env, entry);
		expect(second.stderr).toContain("quest: cached (hit) test\n");
		expect(second.stdout).toBe("bad  | bad\n");
		expect(readFileSync(join(dir, "out", "junit.xml"))).toEqual(bytes);
		expect(readFileSync(join(report, "test", "junit.xml"))).toEqual(bytes);
		expect(existsSync(join(report, "bad"))).toBe(false);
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
	const cache = join(env.XDG_CACHE_HOME, "quest", "tasks");
	const entries = readdirSync(cache);
	expect(entries).toHaveLength(1);
	const path = join(cache, entries[0]!);
	const pass = JSON.parse(readFileSync(path, "utf8"));
	const failed = '<testsuite><testcase name="broken"><failure/></testcase></testsuite>';
	pass.reports[0].base64 = Buffer.from(failed).toString("base64");
	writeFileSync(path, JSON.stringify(pass));

	const report = join(tempDir(), "report");
	const rerun = await go(report);
	expect(rerun.code, rerun.stderr).toBe(0);
	expect(rerun.stdout).toBe("test | ran\n");
	expect(readFileSync(join(report, "test", "junit.xml"), "utf8")).toBe(green);
	expect((await go()).stderr).toContain("quest: cached (hit) test\n");
});

test.if(process.platform === "win32")(
	"an opted-in Windows run gates its tasks through its own entry, not a quest.exe on PATH, and uploads its savings",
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
					QUEST_GATE_ADMITTED: undefined,
					QUEST_GATE_PRIORITY: "1",
				},
				encoding: "utf8",
			},
		);
		expect(result.status, result.stderr).toBe(0);
		expect(readdirSync(join(state, "ledger"))).not.toEqual([]);
		const units = [expect.objectContaining({ unit: "lint-app", outcome: "ran", passed: true })];
		expect(savingsLog(state)).toEqual([expect.objectContaining({ kind: "run", units })]);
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
				spec: expect.objectContaining({ os: "win32" }),
				cacheSavings: [expect.objectContaining({ units })],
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
				QUEST_GATE_ADMITTED: undefined,
				QUEST_GATE_PRIORITY: "1",
			},
			encoding: "utf8",
		},
	);
	expect(result.status, result.stderr).toBe(0);
	// The task's gate admitted it through the entry's ledger, not the host's.
	expect(readdirSync(join(state, "ledger"))).not.toEqual([]);
	const logs = join(state, "quest", "host-runs");
	const records = readdirSync(logs).flatMap((file) => readFileSync(join(logs, file), "utf8").trim().split("\n"));
	expect(records.map((line) => JSON.parse(line))).toEqual([
		expect.objectContaining({
			kind: "gate",
			command: "echo",
			task: "lint-app",
			crate: null,
			exit: 0,
		}),
	]);
	// The run's log holds what its own gate measured, as the gate's log does.
	const [{ cpuMs, peakMemBytes }] = records.map((line) => JSON.parse(line));
	expect(savingsLog(state)).toEqual([
		expect.objectContaining({
			kind: "run",
			repository: null,
			units: [expect.objectContaining({ unit: "lint-app", outcome: "ran", cpuMs, peakMemBytes })],
		}),
	]);
});

/**
 * An opted-in host's state and config directory, and a Quest of this run's own (`entry`) whose gate writes fixed
 * measures to its `--metrics-out` and runs its command, as the real gate on Linux does.
 */
function optedIn(enabled = true): { state: string; entry: string[]; env: NodeJS.ProcessEnv } {
	const state = tempDir();
	write(state, { "quest/config.json": JSON.stringify({ telemetry: { hostMetrics: enabled } }) });
	const bin = tempDir();
	const measures = '{"cpuMs":1500,"peakMemBytes":4096,"ioReadBytes":10,"ioWriteBytes":20}';
	writeFileSync(
		join(bin, "quest"),
		[
			"#!/bin/sh",
			'[ "$1" = gate ] || exit 99',
			"shift",
			`if [ "$1" = --metrics-out ]; then printf '%s\\n' ${quote(measures)} > "$2"; shift 2; fi`,
			// The command, as the real gate names it for its logs.
			`printf '%s\\n' "$@" > ${quote(join(bin, "gated"))}`,
			'exec "$@"',
		].join("\n"),
		{ mode: 0o755 },
	);
	// Stands in for Bun, which runs the entry script after Quest's `--no-env-file`.
	writeFileSync(join(bin, "bun"), '#!/bin/sh\nshift\nexec "$@"\n', { mode: 0o755 });
	return {
		state,
		entry: [join(bin, "quest"), join(bin, "bun")],
		env: { XDG_CONFIG_HOME: state, XDG_STATE_HOME: state, XDG_CACHE_HOME: tempDir() },
	};
}

function savingsLog(state: string): Record<string, unknown>[] {
	const dir = join(state, "quest", "cache-savings");
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((file) => file.endsWith(".jsonl"))
		.flatMap((file) => readFileSync(join(dir, file), "utf8").split("\n").filter(Boolean))
		.map((line) => JSON.parse(line));
}

function cachedKeys(env: NodeJS.ProcessEnv): string[] {
	return readdirSync(join(env.XDG_CACHE_HOME!, "quest", "tasks")).filter((name) => /^[0-9a-f]{64}$/.test(name));
}

function cachedPasses(env: NodeJS.ProcessEnv): Record<string, unknown>[] {
	const dir = join(env.XDG_CACHE_HOME!, "quest", "tasks");
	return cachedKeys(env).map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")));
}

const instant = new Date(0).toISOString();
const key = expect.stringMatching(/^[a-f0-9]{64}$/);

test.if(posix)("failed and cancelled units retain their lookup keys", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"quest.toml": '[tests.slow]\ntier = "pr"\nrun = "exec sleep 300"\n[tests.broken]\ntier = "pr"\nrun = "exit 1"\n',
	});
	const { state, entry, env } = optedIn();
	const out = await runIn(dir, { all: true, cache: true, failFast: true }, env, entry);
	expect(out.stderr).toContain("1 failed, 1 cancelled");
	expect(savingsLog(state)[0]!.units).toEqual(
		["slow", "broken"].map((unit) =>
			expect.objectContaining({ unit, digest: key, passed: false, lookedUpAt: instant, finishedAt: instant }),
		),
	);
});

test.if(posix)(
	"only reusable passes name a digest, with lookup before prerequisites and finish at batch close",
	async () => {
		const dir = repository({
			"flake.nix": "{}",
			"Cargo.toml": '[workspace]\nmembers = ["a", "b"]\n',
			"a/Cargo.toml": "",
			"b/Cargo.toml": "",
			"Cargo.lock": "",
			"quest.toml": `[tests.prepare]
tier = "pr"
run = "true"
cache = false
[tests.test]
tier = "pr"
workspace = "cargo"
after = ["prepare"]
run = "true"
`,
		});
		writeFileSync(join(dir, ".git", "stub-metadata.json"), metadata(dir, { a: {}, b: {} }));
		const { state, entry, env } = optedIn();
		let clock = 0;
		const go = () =>
			runIn(dir, { all: true, cache: true }, env, entry, undefined, undefined, undefined, () => (clock += 1000));
		const first = await go();
		expect(first.code, first.stderr).toBe(0);
		const second = await go();
		expect(second.code, second.stderr).toBe(0);
		const [ran, hit] = savingsLog(state).map((value) => parseHostLogEntry(value, 0));
		if (ran?.kind !== "run" || hit?.kind !== "run") throw new Error("expected two runs");
		const [prepare, a, b] = ran.units;
		expect(prepare).toMatchObject({ unit: "prepare", digest: null, lookedUpAt: null, passed: true });
		expect(a!.digest).not.toBe(b!.digest);
		for (const unit of [a!, b!]) {
			expect(unit.digest).toEqual(key);
			expect(unit).toMatchObject({ passed: true, finishedAt: a!.finishedAt });
			expect(Date.parse(unit.lookedUpAt!)).toBeLessThan(Date.parse(prepare!.finishedAt!) - prepare!.seconds! * 1000);
			expect(Date.parse(unit.finishedAt!)).toBeGreaterThan(Date.parse(prepare!.finishedAt!));
			const pass = JSON.parse(readFileSync(join(env.XDG_CACHE_HOME!, "quest", "tasks", unit.digest!), "utf8"));
			expect(pass.crate).toBe(unit.crate);
			expect(hit.units.find((each) => each.unit === unit.unit)).toMatchObject({
				outcome: "hit-local",
				digest: unit.digest,
				passed: null,
				finishedAt: null,
			});
		}
	},
);

test.if(posix)("a complete Cargo task retains its baseline when the outcome list is full", async () => {
	const manifest = [
		task("test", "bash a/check.sh", 'workspace = "cargo"\npaths = ["a/"]'),
		...Array.from({ length: HOST_METRICS_LIMITS.units - 2 }, (_, i) =>
			task(`skip-${i}`, "exit 99", 'paths = ["other/"]'),
		),
	].join("");
	const dir = repository({
		"Cargo.toml": '[workspace]\nmembers = ["a", "b"]\n',
		"a/Cargo.toml": "",
		"b/Cargo.toml": "",
		"quest.toml": manifest,
	});
	const file = join(dir, ".git", "stub-metadata.json");
	// b depends on a, so a change to a selects both.
	writeFileSync(file, metadata(dir, { a: {}, b: { deps: ["a"] } }));
	const { state, entry, env } = optedIn();
	const go = () => runIn(dir, { failFast: true }, { ...env, STUB_METADATA: file }, entry);
	write(dir, { "a/check.sh": "false" });
	const incomplete = await go();
	expect(incomplete.code, incomplete.stderr).toBe(1);
	write(dir, { "a/check.sh": "true" });
	const complete = await go();
	expect(complete.code, complete.stderr).toBe(0);
	const [failed, passed] = savingsLog(state).map((value) => parseHostLogEntry(value, 0));
	if (failed?.kind !== "run" || passed?.kind !== "run") throw new Error("expected both logged runs");
	expect(failed).not.toHaveProperty("cargoBaselines");
	expect(passed.units).toHaveLength(HOST_METRICS_LIMITS.units);
	// The batch's one run is split evenly between its crates.
	expect(passed.units.slice(0, 2)).toMatchObject([
		{ unit: "test:a", outcome: "ran", cpuMs: 750 },
		{ unit: "test:b", outcome: "ran", cpuMs: 750 },
	]);
	expect(passed.cargoBaselines).toEqual([{ task: "test", cpuMs: 1500, seconds: 0 }]);
});

test.if(posix)("an opted-in run records its measures with each pass and logs what each hit saved", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"quest.toml": `[tests.test]\ntier = "pr"\nrun = "echo ran"\n`,
	});
	const { state, entry, env } = optedIn();
	const first = await runIn(dir, { all: true, cache: true }, env, entry);
	expect(first.code, first.stderr).toBe(0);
	expect(cachedPasses(env)).toEqual([
		expect.objectContaining({
			task: "test",
			resources: { provenance: "local", cpuMs: 1500, peakMemBytes: 4096, ioReadBytes: 10, ioWriteBytes: 20 },
		}),
	]);
	const second = await runIn(dir, { all: true, cache: true }, env, entry);
	expect(second.stderr).toContain("quest: cached (hit) test\n");
	const [ran, hit] = savingsLog(state);
	const [digest] = cachedKeys(env);
	expect(digest).toEqual(key);
	expect(ran).toMatchObject({ units: [{ digest, passed: true, lookedUpAt: instant, finishedAt: instant }] });
	expect(hit).toMatchObject({ units: [{ digest, passed: null, lookedUpAt: instant, finishedAt: null }] });
	expect(ran).toMatchObject({
		kind: "run",
		tier: "pr",
		devShellEvalMs: 0,
		devShellCaptureMs: 0,
		nix: { substituters: {}, builds: 0 },
		units: [{ unit: "test", outcome: "ran", seconds: 0, cpuMs: 1500, peakMemBytes: 4096, savedSeconds: null }],
	});
	expect(hit).toMatchObject({
		units: [
			{
				unit: "test",
				outcome: "hit-local",
				baselineProvenance: "local",
				seconds: null,
				savedSeconds: 0,
				savedCpuMs: 1500,
				savedPeakMemBytes: 4096,
			},
		],
	});
	expect(statSync(join(state, "quest", "cache-savings")).mode & 0o777).toBe(0o700);
});

test.if(posix)("a pass survives a mid-run opt-out and re-enable", async () => {
	const { state, entry, env } = optedIn();
	// The task gets no HOME of the test's: Quest carries only the env runIn passes, which names none.
	const setup = [`HOME=${quote(join(state, "home"))}`, quote(join(realQuest(), "quest")), "setup"].join(" ");
	const commands = [`${setup} --no-host-metrics`, `${setup} --host-metrics`];
	const dir = repository({
		"flake.nix": "{}",
		"quest.toml": `[tests.test]\ntier = "pr"\nrun = ${JSON.stringify(commands.join("; "))}\n`,
	});
	const first = await runIn(dir, { all: true, cache: true }, env, entry);
	expect(first.code, first.stderr).toBe(0);
	expect(cachedPasses(env)).toEqual([{ task: "test", crate: null, seconds: 0, reports: [] }]);
	expect(savingsLog(state)).toEqual([]);

	const second = await runIn(dir, { all: true, cache: true }, env, entry);
	expect(second.code, second.stderr).toBe(0);
	expect(second.stderr).toContain("quest: cached (hit) test\n");
});

test.if(posix)(
	"an opted-out run measures and logs nothing, and an opted-in hit on its pass saves no estimate",
	async () => {
		const dir = repository({
			"flake.nix": "{}",
			"quest.toml": `[tests.test]\ntier = "pr"\nrun = "echo ran"\n`,
		});
		const off = optedIn(false);
		const first = await runIn(dir, { all: true, cache: true }, off.env, off.entry);
		expect(first.code, first.stderr).toBe(0);
		expect(first.log.some((line) => line.includes("--log-format"))).toBe(false);
		expect(cachedPasses(off.env)).toEqual([{ task: "test", crate: null, seconds: 0, reports: [] }]);
		expect(savingsLog(off.state)).toEqual([]);

		const on = optedIn();
		const second = await runIn(
			dir,
			{ all: true, cache: true },
			{ ...on.env, XDG_CACHE_HOME: off.env.XDG_CACHE_HOME },
			on.entry,
		);
		expect(second.stderr).toContain("quest: cached (hit) test\n");
		expect(savingsLog(on.state)).toMatchObject([
			{
				units: [
					{
						outcome: "hit-local",
						baselineProvenance: null,
						savedSeconds: null,
						savedCpuMs: null,
						savedPeakMemBytes: null,
					},
				],
			},
		]);
	},
);

test.if(posix)("an opted-in run logs the tasks its diff skipped, even when none is left to run", async () => {
	const dir = repository({
		"quest.toml": [task("docs", "echo docs", 'paths = ["docs/"]'), task("app", "echo app", 'paths = ["src/"]')].join(
			"",
		),
	});
	const { state, entry, env } = optedIn();
	expect((await runIn(dir, {}, env, entry)).stderr).toContain("quest: no task to run\n");
	write(dir, { "src/main.ts": "" });
	expect((await runIn(dir, {}, env, entry)).stdout).toBe("app | app\n");
	const [none, one] = savingsLog(state);
	expect(none!.units).toEqual([
		expect.objectContaining({
			unit: "docs",
			outcome: "skipped-diff",
			digest: null,
			passed: null,
			lookedUpAt: null,
			finishedAt: null,
		}),
		expect.objectContaining({ unit: "app", outcome: "skipped-diff" }),
	]);
	expect(none).toMatchObject({ devShellEvalMs: null, devShellCaptureMs: null, nix: null });
	expect(one!.units).toEqual([
		expect.objectContaining({
			unit: "app",
			outcome: "ran",
			cpuMs: 1500,
			digest: null,
			passed: true,
			lookedUpAt: null,
			finishedAt: instant,
		}),
		expect.objectContaining({ unit: "docs", outcome: "skipped-diff" }),
	]);
	// --all picks no diff to skip by.
	await runIn(dir, { all: true }, env, entry);
	expect(savingsLog(state)[2]!.units).toEqual([
		expect.objectContaining({ unit: "docs", outcome: "ran" }),
		expect.objectContaining({ unit: "app", outcome: "ran" }),
	]);
});

test.if(posix)(
	"an opted-in run tallies what Nix substituted for its dev shell, naming only public caches",
	async () => {
		const dir = repository({
			"flake.nix": '{ nixConfig.extra-substituters = [ "https://nix.example.com" ]; }',
			"flake.lock": "{}",
			"quest.toml": `[tests.test]\ntier = "pr"\nrun = "echo ran"\n`,
		});
		const { state, entry, env } = optedIn();
		writeFileSync(
			join(dir, ".git", "stub-nix-log"),
			[
				{
					action: "start",
					id: 1,
					parent: 0,
					type: 108,
					level: 0,
					text: "",
					fields: ["/nix/store/a", "https://nix.example.com"],
				},
				{
					action: "start",
					id: 2,
					parent: 1,
					type: 101,
					level: 4,
					text: "downloading",
					fields: ["https://nix.example.com/nar/a"],
				},
				{ action: "result", id: 2, type: 105, fields: [700, 700, 0, 0] },
				{
					action: "start",
					id: 3,
					parent: 0,
					type: 108,
					level: 0,
					text: "",
					fields: ["/nix/store/b", "http://192.168.1.5:5000"],
				},
			]
				.map((event) => `@nix ${JSON.stringify(event)}\n`)
				.join(""),
		);
		const out = await runIn(dir, { all: true, cache: true }, env, entry);
		expect(out.code, out.stderr).toBe(0);
		expect(out.log.filter((line) => /^nix (path-info|develop) --log-format internal-json /.test(line))).toHaveLength(3);
		// Only the real checkout logs these substitutions, once at evaluation and once at capture.
		expect(savingsLog(state)[0]!.nix).toEqual({
			substituters: {
				"nix.example.com": { paths: 2, downloadBytes: 1400 },
				peer: { paths: 2, downloadBytes: 0 },
			},
			builds: 0,
		});
	},
);

test.if(posix)("an opted-in task run through nix develop prints Nix's log as text and tallies it", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"quest.toml": `[tests.test]\ntier = "pr"\nrun = "echo ran >&2"\n`,
	});
	const { state, entry, env } = optedIn();
	writeFileSync(
		join(dir, ".git", "stub-nix-log"),
		[
			{ action: "msg", level: 3, msg: "these 1 paths will be fetched (0.1 MiB download):\n  /nix/store/a" },
			{ action: "msg", level: 5, msg: "evaluating file" },
			{
				action: "start",
				id: 1,
				parent: 0,
				type: 108,
				level: 0,
				text: "",
				fields: ["/nix/store/a", "https://cache.nixos.org"],
			},
			{ action: "start", id: 2, parent: 1, type: 101, level: 4, text: "downloading", fields: [] },
			{ action: "result", id: 2, type: 105, fields: [40, 100, 0, 0] },
			{ action: "result", id: 2, type: 105, fields: [100, 100, 0, 0] },
		]
			.map((event) => `@nix ${JSON.stringify(event)}\n`)
			.join(""),
	);
	const out = await runIn(dir, { all: true }, env, entry);
	expect(out.code, out.stderr).toBe(0);
	expect(out.stderr).toContain(
		"test | these 1 paths will be fetched (0.1 MiB download):\ntest |   /nix/store/a\ntest | ran\n",
	);
	expect(out.stderr).not.toContain("@nix");
	expect(out.stderr).not.toContain("evaluating file");
	// The gate still sees through `nix develop` to the task's own command.
	const gated = readFileSync(join(dirname(entry[0]!), "gated"), "utf8")
		.trimEnd()
		.split("\n");
	expect(gated.slice(1, 3)).toEqual(["develop", "--log-format"]);
	expect(argvName(gated, () => true)).toBe("echo");
	expect(savingsLog(state)[0]).toMatchObject({
		devShellEvalMs: null,
		nix: { substituters: { "cache.nixos.org": { paths: 1, downloadBytes: 100 } }, builds: 0 },
	});
});

test.if(posix)("a failing task keeps its result when the metrics scratch directory cannot be made", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"quest.toml": `[tests.test]\ntier = "pr"\nrun = "echo broke >&2; exit 3"\n`,
	});
	const { entry, env } = optedIn();
	const result = await runIn(dir, { all: true }, env, entry, join(tempDir(), "missing"));
	expect(result.code, result.stderr).toBe(1);
	expect(result.stderr).toContain("quest: test failed");
});

test.if(posix && process.getuid?.() !== 0)(
	"a failing task keeps its result when the metrics scratch directory cannot be removed",
	async () => {
		const dir = repository({
			"flake.nix": "{}",
			"quest.toml": `[tests.test]\ntier = "pr"\nrun = "echo broke >&2; exit 3"\n`,
		});
		const { entry, env } = optedIn();
		// The gate locks the scratch directory it was given, so removing it fails after the task ends.
		const gate = readFileSync(entry[0]!, "utf8").replace("; shift 2; fi", '; chmod 555 "$(dirname "$2")"; shift 2; fi');
		writeFileSync(entry[0]!, gate);
		const tmp = tempDir();
		try {
			const result = await runIn(dir, { all: true }, env, entry, tmp);
			expect(result.code, result.stderr).toBe(1);
			expect(result.stderr).toContain("quest: test failed");
		} finally {
			for (const each of readdirSync(tmp)) chmodSync(join(tmp, each), 0o755);
		}
	},
);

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
		for (const flag of ["--all", "--units-empty", "--query"]) {
			const conflict = await js("--unit", "c", flag);
			expect(conflict.code).not.toBe(0);
			expect(conflict.stderr).toContain(flag);
		}
	} finally {
		process.env.PATH = previous;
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

test.if(posix)("a bun.lock change selects only the packages whose locked packages it changes", async () => {
	const files = (pad: string) =>
		jsFiles(
			{
				"packages/a": { name: "a", dependencies: { "left-pad": "^1.0.0" } },
				"packages/c": { name: "c", dependencies: { a: "workspace:*" } },
				"packages/d": { name: "d", dependencies: { "is-odd": "^1.0.0" } },
			},
			{ "left-pad": { resolution: `left-pad@${pad}` }, "is-odd": { resolution: "is-odd@1.0.0" } },
		);
	const dir = repository({
		"flake.nix": "{}",
		...files("1.0.0"),
		"quest.toml": `[tests.test]\ntier = "pr"\nrun = 'echo "$QUEST_UNITS"'\nworkspace = "js"\n`,
	});
	// Bumping a's locked package within its range selects a and its dependent c, not d.
	write(dir, files("1.0.1"));
	const bumped = await runIn(dir);
	expect(bumped.stderr).toContain("quest: test selects 2 of 3 packages\n");
	expect(ran(bumped)).toEqual(["test | a", "test | c"]);
	// An override, which can change any package's install, selects them all.
	const text = readFileSync(join(dir, "bun.lock"), "utf8");
	write(dir, {
		"bun.lock": text.replace('"lockfileVersion": 1,', '"lockfileVersion": 1,\n  "overrides": { "is-odd": "1.0.0" },'),
	});
	expect(ran(await runIn(dir))).toEqual(["test | a", "test | c", "test | d"]);
});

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

test.if(posix)("an opted-in JS workspace run logs each scoped package's savings", async () => {
	const long = `@kixel-ai/${"p".repeat(80)}`;
	const dir = repository({
		...jsFiles({ "packages/a": { name: long }, "packages/b": { name: "b" } }, {}),
		"packages/a/src/index.ts": "",
		"packages/b/src/index.ts": "",
		"quest.toml": task("test", 'echo "$QUEST_UNITS"', 'workspace = "js"'),
	});
	const { state, entry, env } = optedIn();
	write(dir, { "packages/a/src/index.ts": "export {};\n" });
	const out = await runIn(dir, {}, env, entry);
	expect(out.code, out.stderr).toBe(0);
	const [run] = savingsLog(state).map((value) => parseHostLogEntry(value, 0));
	if (run?.kind !== "run") throw new Error("expected a logged run");
	expect(run.units).toMatchObject([
		{ unit: `test:${long}`, task: "test", crate: long, outcome: "ran" },
		{ unit: "test:b", task: "test", crate: "b", outcome: "skipped-diff" },
	]);
});

test.if(posix)("a package whose locked packages change while it runs records no pass", async () => {
	const dir = repository({
		"flake.nix": "{}",
		...jsWorkspaceFiles(),
		"packages/a/src/index.ts": "",
		"packages/b/src/index.ts": "",
		"packages/c/src/index.ts": "",
		// An install meanwhile, which bumps b's lock package without touching any manifest, from b's own run.
		"quest.toml":
			'[tests.test]\ntier = "pr"\nworkspace = "js"\nrun = "[ \\"$QUEST_UNITS\\" != b ] || { sed -i.bak s/left-pad@1.0.0/left-pad@1.0.1/g bun.lock && rm bun.lock.bak; }"\n',
	});
	const env = { XDG_CACHE_HOME: tempDir() };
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
		expect(stopped.stderr).toContain("quest: test:@s/a cancelled in 0.0s: exit SIGTERM\n");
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

const TASK_STORAGE = "https://s3.us-east-005.backblazeb2.com";
const OIDC_REQUEST = "https://oidc.example/token";

function oidcJwt(claims: Record<string, unknown>): string {
	const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
	return `${encode({ alg: "RS256", kid: "k1" })}.${encode(claims)}.sig`;
}

function remoteFixture(
	visibility: TaskVisibility | null,
	extraFiles: Record<string, string> = {},
	repo = "Kixel-AI/Fixture",
) {
	const repoHeader = visibility === null ? "" : `[repo]\ntask_cache = ${JSON.stringify(visibility)}\n\n`;
	const dir = repository({
		"flake.nix": "{}",
		"quest.toml": `${repoHeader}[tests.check]
tier = "pr"
run = '''
test -z "$QUEST_TASK_CACHE_TOKEN"
test -z "$ACTIONS_ID_TOKEN_REQUEST_URL"
test -z "$ACTIONS_ID_TOKEN_REQUEST_TOKEN"
mkdir -p out
printf '<testsuites><testsuite name="s"><testcase name="t"/></testsuite></testsuites>' > out/junit.xml
echo ran
'''
junit = "out/junit.xml"
`,
		".gitignore": "out/\n",
		...extraFiles,
	});
	execFileSync("git", ["-C", dir, "remote", "add", "origin", `git@github.com:${repo}.git`]);
	const head = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	const passes = new Map<string, TaskResult>();
	const calls: { op: string; auth: string | null; visibility?: string }[] = [];
	const claims: Record<string, unknown> = {
		repository: repo,
		repository_visibility: visibility ?? "public",
		sha: head,
		ref: "refs/heads/stable",
		ref_protected: "true",
		event_name: "push",
		exp: Math.floor(Date.now() / 1000) + 600,
	};
	let lookupStatus: number | null = null;
	let uploadStatus: number | null = null;

	const remoteFetch = (async (input: string | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		const auth = new Headers(init?.headers).get("authorization");
		if (url.origin === new URL(OIDC_REQUEST).origin) {
			expect(url.searchParams.get("audience")).toBe("kixel.quest");
			expect(auth).toBe("Bearer request-token");
			return Response.json({ value: oidcJwt(claims) });
		}
		if (url.origin === "https://kixel.quest" && url.pathname === "/tasks/lookup") {
			const asked = parseTaskLookup(JSON.parse(String(init?.body)));
			calls.push({ op: "lookup", auth, visibility: asked.visibility });
			if (lookupStatus !== null) return Response.json({ error: "lookup failed" }, { status: lookupStatus });
			const bucket = asked.visibility ?? "public";
			if (bucket === "private" && auth === null) return Response.json({ error: "not allowed" }, { status: 404 });
			const results = asked.units.map((unit) => {
				const segment = encodeURIComponent(unitNameSegment(unit.crate ?? "-"));
				const path = `/tasks-${bucket}/${asked.repository}/${asked.os}/${asked.arch}/${unit.task}/${segment}/${unit.digest}.json`;
				const stored = passes.get(path);
				return stored === undefined ? null : { seconds: stored.seconds, url: `${TASK_STORAGE}${path}?versionId=v1` };
			});
			return Response.json({ results });
		}
		if (url.origin === "https://kixel.quest" && url.pathname === "/tasks/upload") {
			const sent = parseTaskUpload(JSON.parse(String(init?.body)));
			calls.push({ op: "upload", auth, visibility: sent.visibility });
			if (auth === "Bearer org-read-token") return Response.json({ error: "read only" }, { status: 403 });
			if (uploadStatus !== null) return Response.json({ error: "upload failed" }, { status: uploadStatus });
			const segment = encodeURIComponent(unitNameSegment(sent.result.crate ?? "-"));
			const path = `/tasks-${sent.visibility}/${sent.repository}/${sent.os}/${sent.arch}/${sent.result.task}/${segment}/${sent.digest}.json`;
			passes.set(path, structuredClone(sent.result));
			return Response.json({ stored: true });
		}
		if (url.origin === TASK_STORAGE) {
			calls.push({ op: "download", auth });
			const stored = passes.get(url.pathname);
			if (stored === undefined) return new Response(null, { status: 404 });
			return Response.json(stored);
		}
		throw new Error(`unexpected fetch: ${url}`);
	}) as typeof globalThis.fetch;

	return {
		dir,
		passes,
		calls,
		claims,
		fetch: remoteFetch,
		producer: { ACTIONS_ID_TOKEN_REQUEST_URL: OIDC_REQUEST, ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token" },
		reader: { QUEST_TASK_CACHE_TOKEN: "org-read-token" },
		setLookupStatus: (status: number | null) => {
			lookupStatus = status;
		},
		setUploadStatus: (status: number | null) => {
			uploadStatus = status;
		},
	};
}

test.if(posix)(
	"a protected OIDC run publishes passes and a second host replays them with remote provenance and disk warming",
	async () => {
		const { dir, producer, reader, calls, fetch, passes } = remoteFixture("private");
		const { env: producerMetrics, entry: producerEntry } = optedIn();
		const first = await runIn(
			dir,
			{ all: true, cache: true },
			{ ...producerMetrics, ...producer, ...reader },
			producerEntry,
			undefined,
			fetch,
		);
		expect(first.code, first.stderr).toBe(0);
		expect(first.stdout).toContain("ran");
		expect(calls.map((c) => c.op)).toEqual(["lookup", "upload"]);
		expect([...passes.values()][0]).toMatchObject({
			task: "check",
			crate: null,
			resources: { provenance: "local", cpuMs: 1500, peakMemBytes: 4096 },
		});

		const { state: consumerState, env: consumerMetrics, entry: consumerEntry } = optedIn();
		const report = join(tempDir(), "report");
		const second = await runIn(
			dir,
			{ all: true, cache: true, report },
			{ ...consumerMetrics, ...reader },
			consumerEntry,
			undefined,
			fetch,
		);
		expect(second.code, second.stderr).toBe(0);
		expect(second.stdout).toBe("");
		expect(second.stderr).toContain("quest: cached (hit) check\n");
		expect(readFileSync(join(dir, "out/junit.xml"), "utf8")).toContain('testcase name="t"');
		expect(readFileSync(join(report, "check/junit.xml"), "utf8")).toContain('testcase name="t"');
		expect(cachedPasses(consumerMetrics)[0]).toMatchObject({ resources: { provenance: "remote" } });
		expect(savingsLog(consumerState)[0]).toMatchObject({
			units: [
				{
					unit: "check",
					outcome: "hit-remote",
					digest: cachedKeys(consumerMetrics)[0],
					lookedUpAt: instant,
					passed: null,
					finishedAt: null,
					baselineProvenance: "remote",
					savedCpuMs: 1500,
				},
			],
		});

		// --no-remote-cache reuses the warmed local copy without hitting the network and keeps remote provenance.
		const count = calls.length;
		const third = await runIn(
			dir,
			{ all: true, cache: true, remoteCache: false },
			{ ...consumerMetrics, ...reader },
			consumerEntry,
			undefined,
			fetch,
		);
		expect(third.stderr).toContain("quest: cached (hit) check\n");
		expect(calls).toHaveLength(count);
		expect(savingsLog(consumerState)[1]).toMatchObject({
			units: [{ unit: "check", outcome: "hit-local", baselineProvenance: "remote", savedCpuMs: 1500 }],
		});
	},
);

test.if(posix)("a queue candidate's OIDC token reads and records private passes only on a protected push", async () => {
	const { dir, producer, calls, claims, fetch, passes } = remoteFixture("private");
	const run = () =>
		runIn(dir, { all: true, cache: true }, { XDG_CACHE_HOME: tempDir(), ...producer }, undefined, undefined, fetch);
	for (const refused of [
		{ ref: "refs/heads/quest-queue/main/candidate", ref_protected: "false" },
		{ ref: "refs/heads/quest-queue/release/candidate", ref_protected: "true" },
	]) {
		Object.assign(claims, refused);
		const out = await run();
		expect(out.code, out.stderr).toBe(0);
		expect(out.stdout).toContain("ran");
		expect(calls).toEqual([]);
	}
	for (const base of ["main", "nightly", "stable"]) {
		Object.assign(claims, { ref: `refs/heads/quest-queue/${base}/candidate`, ref_protected: "true" });
		passes.clear();
		calls.length = 0;
		const recorded = await run();
		expect(recorded.code, recorded.stderr).toBe(0);
		const replayed = await run();
		expect(replayed.stderr).toContain("quest: cached (hit) check\n");
		expect(calls.map((c) => c.op)).toEqual(["lookup", "upload", "lookup", "download"]);
	}
});

test.if(posix)(
	"remote upload omits resources if host-metrics consent is withdrawn and re-enabled during the run",
	async () => {
		const { env: metricsEnv, entry } = optedIn();
		const configFile = join(metricsEnv.XDG_CONFIG_HOME!, "quest", "config.json");
		// Rewriting via a new temp file + rename changes the file inode/ctime, matching `quest setup`'s consent replacement.
		const { dir, producer, fetch, passes } = remoteFixture("public", {
			"quest.toml": `[repo]
task_cache = "public"

[tests.check]
tier = "pr"
pass = ["REWRITE_CONFIG"]
run = '''
tmp="$REWRITE_CONFIG.tmp"
printf '{"telemetry":{"hostMetrics":false}}' > "$tmp" && mv "$tmp" "$REWRITE_CONFIG"
printf '{"telemetry":{"hostMetrics":true}}' > "$tmp" && mv "$tmp" "$REWRITE_CONFIG"
mkdir -p out
printf '<testsuites><testsuite name="s"><testcase name="t"/></testsuite></testsuites>' > out/junit.xml
'''
junit = "out/junit.xml"
`,
		});
		const first = await runIn(
			dir,
			{ all: true, cache: true },
			{ ...metricsEnv, ...producer, REWRITE_CONFIG: configFile },
			entry,
			undefined,
			fetch,
		);
		expect(first.code, first.stderr).toBe(0);
		expect([...passes.values()]).toHaveLength(1);
		expect([...passes.values()][0]?.resources).toBeUndefined();

		const { state: receiverState, env: receiverEnv, entry: receiverEntry } = optedIn();
		const second = await runIn(dir, { all: true, cache: true }, receiverEnv, receiverEntry, undefined, fetch);
		expect(second.stderr).toContain("quest: cached (hit) check\n");
		expect(cachedPasses(receiverEnv)[0]?.resources).toBeUndefined();
		expect(savingsLog(receiverState)[0]).toMatchObject({
			units: [{ unit: "check", outcome: "hit-remote", baselineProvenance: null, savedSeconds: null }],
		});
	},
);

test.if(posix)("scoped npm packages round-trip through remote lookup and upload", async () => {
	const { dir, producer, fetch, calls, passes } = remoteFixture("public", {
		...jsFiles({ "packages/a": { name: "@s/a" } }, {}),
		"packages/a/src/index.ts": "",
		"quest.toml": `[repo]
task_cache = "public"

[tests.test]
tier = "pr"
workspace = "js"
run = 'echo "ran $QUEST_UNITS"'
`,
	});
	const first = await runIn(
		dir,
		{ all: true, cache: true },
		{ XDG_CACHE_HOME: tempDir(), ...producer },
		undefined,
		undefined,
		fetch,
	);
	expect(first.code, first.stderr).toBe(0);
	expect([...passes.keys()][0]).toContain("/%2540s%252Fa/");
	const second = await runIn(
		dir,
		{ all: true, cache: true },
		{ XDG_CACHE_HOME: tempDir() },
		undefined,
		undefined,
		fetch,
	);
	expect(second.code, second.stderr).toBe(0);
	expect(second.stderr).toContain("quest: cached (hit) test:@s/a\n");
	expect(calls.map((c) => c.op)).toEqual(["lookup", "upload", "lookup", "download"]);
});

test.if(posix)(
	"opt-in and visibility keep unconfigured checkouts on disk, route org tokens on public repos to tasks-public, and isolate private buckets",
	async () => {
		// Unconfigured repo: no remote calls even when OIDC and org tokens are present in the environment.
		const unconfigured = remoteFixture(null);
		const unconfiguredOut = await runIn(
			unconfigured.dir,
			{ all: true, cache: true },
			{ XDG_CACHE_HOME: tempDir(), ...unconfigured.producer, ...unconfigured.reader },
			undefined,
			undefined,
			unconfigured.fetch,
		);
		expect(unconfiguredOut.code, unconfiguredOut.stderr).toBe(0);
		expect(unconfigured.calls).toEqual([]);

		// Public repo with org token in shell profile: sends visibility "public" (never "private") and reads anonymously when unset.
		const pub = remoteFixture("public");
		const withOrg = await runIn(
			pub.dir,
			{ all: true, cache: true },
			{ XDG_CACHE_HOME: tempDir(), ...pub.reader },
			undefined,
			undefined,
			pub.fetch,
		);
		expect(withOrg.code, withOrg.stderr).toBe(0);
		expect(pub.calls).toEqual([{ op: "lookup", auth: "Bearer org-read-token", visibility: "public" }]);

		// Public repo returning JSON 404 (e.g. fork owner not allowlisted on Kixel Quest) treats lookup as miss.
		pub.setLookupStatus(404);
		const forkOut = await runIn(
			pub.dir,
			{ all: true, cache: true },
			{ XDG_CACHE_HOME: tempDir() },
			undefined,
			undefined,
			pub.fetch,
		);
		expect(forkOut.code, forkOut.stderr).toBe(0);
		expect(forkOut.stderr).toContain("quest: skipping the Kixel Quest task cache, since it does not serve");

		// The same owner under a protected Actions OIDC token gets HTTP 403 JSON: still a miss, and nothing is uploaded.
		pub.setLookupStatus(403);
		const forkOidcBefore = pub.calls.length;
		const forkOidc = await runIn(
			pub.dir,
			{ all: true, cache: true },
			{ XDG_CACHE_HOME: tempDir(), ...pub.producer },
			undefined,
			undefined,
			pub.fetch,
		);
		expect(forkOidc.code, forkOidc.stderr).toBe(0);
		expect(forkOidc.stdout).toContain("ran");
		expect(forkOidc.stderr).toContain("quest: skipping the Kixel Quest task cache, since it does not serve");
		expect(pub.calls.slice(forkOidcBefore).map((call) => call.op)).toEqual(["lookup"]);

		// OIDC visibility mismatch (public quest.toml on a private fork) skips remote cleanly without anonymous leakage.
		pub.setLookupStatus(null);
		pub.claims.repository_visibility = "private";
		const mismatchBefore = pub.calls.length;
		const mismatch = await runIn(
			pub.dir,
			{ all: true, cache: true },
			{ XDG_CACHE_HOME: tempDir(), ...pub.producer },
			undefined,
			undefined,
			pub.fetch,
		);
		expect(mismatch.code, mismatch.stderr).toBe(0);
		expect(mismatch.stderr).toContain("skipping the Kixel Quest task cache");
		expect(pub.calls).toHaveLength(mismatchBefore);

		// Private repo without token skips remote lookup cleanly and keeps disk caching working.
		const priv = remoteFixture("private");
		const localOnly = { XDG_CACHE_HOME: tempDir() };
		const first = await runIn(priv.dir, { all: true, cache: true }, localOnly, undefined, undefined, priv.fetch);
		expect(first.code, first.stderr).toBe(0);
		expect(priv.calls).toEqual([]);
		const second = await runIn(priv.dir, { all: true, cache: true }, localOnly, undefined, undefined, priv.fetch);
		expect(second.stderr).toContain("quest: cached (hit) check\n");
		expect(priv.calls).toEqual([]);
	},
);

test.if(posix)("--no-local-cache ignores pre-populated local disk entries and stays read-only", async () => {
	const { dir, producer, reader, calls, fetch } = remoteFixture("private");
	// One stub PATH across runs, since the dev shell's environment entry is keyed by it.
	const { bin, log } = stubs();
	const sharedDisk = {
		PATH: `${bin}:${process.env.PATH}`,
		XDG_CACHE_HOME: tempDir(),
		XDG_CONFIG_HOME: tempDir(),
	};
	const captures = () => {
		const count = readFileSync(log, "utf8")
			.split("\n")
			.filter((line) => line.startsWith("nix develop ")).length;
		writeFileSync(log, "");
		return count;
	};
	// Populate the same-user disk caches, task passes and the dev shell's environment, without the remote cache.
	expect(
		(await runIn(dir, { all: true, cache: true, remoteCache: false }, sharedDisk, undefined, undefined, fetch)).code,
	).toBe(0);
	expect(cachedPasses(sharedDisk)).toHaveLength(1);
	const envCache = join(sharedDisk.XDG_CACHE_HOME, "quest", "dev-shell-env");
	const planted = readdirSync(envCache);
	expect(planted).toHaveLength(1);
	expect(captures()).toBe(1);

	// Remote-only mode ignores those local disk entries and does not upload even with protected OIDC.
	const metrics = optedIn();
	const out = await runIn(
		dir,
		{ all: true, cache: true, localCache: false },
		{ ...sharedDisk, ...producer, ...reader, XDG_CONFIG_HOME: metrics.state, XDG_STATE_HOME: metrics.state },
		metrics.entry,
		undefined,
		fetch,
	);
	expect(out.code, out.stderr).toBe(0);
	expect(savingsLog(metrics.state)[0]).toMatchObject({
		units: [{ digest: key, lookedUpAt: instant, passed: true, finishedAt: instant }],
	});
	expect(out.stdout).toContain("ran");
	expect(calls.map((c) => c.op)).toEqual(["lookup"]);
	// The dev shell is captured afresh rather than read from the planted environment entry, which stays as it was.
	expect(captures()).toBe(1);
	expect(readdirSync(envCache)).toEqual(planted);

	// Nor does a remote-only run leave an environment entry behind for a later run to trust.
	const freshDisk = { ...sharedDisk, XDG_CACHE_HOME: tempDir(), XDG_CONFIG_HOME: tempDir() };
	const fresh = await runIn(
		dir,
		{ all: true, cache: true, localCache: false },
		{ ...freshDisk, ...reader },
		undefined,
		undefined,
		fetch,
	);
	expect(fresh.code, fresh.stderr).toBe(0);
	expect(captures()).toBe(1);
	expect(existsSync(join(freshDisk.XDG_CACHE_HOME, "quest", "dev-shell-env"))).toBe(false);
});

test.if(posix)(
	"corrupt remote passes rerun, refused uploads stay uncached on disk, and an unavailable cache warns once without leaking signed URLs",
	async () => {
		const { dir, producer, reader, calls, fetch, passes, setLookupStatus, setUploadStatus } = remoteFixture("private");
		const host = () => ({ XDG_CACHE_HOME: tempDir(), XDG_CONFIG_HOME: tempDir() });
		expect(
			(await runIn(dir, { all: true, cache: true }, { ...host(), ...producer }, undefined, undefined, fetch)).code,
		).toBe(0);
		// Corrupt the stored remote pass by removing its declared report -> consumer reruns as a miss.
		for (const pass of passes.values()) pass.reports = [];
		const rerun = await runIn(dir, { all: true, cache: true }, { ...host(), ...reader }, undefined, undefined, fetch);
		expect(rerun.code, rerun.stderr).toBe(0);
		expect(rerun.stdout).toContain("ran");
		expect(calls.map((c) => c.op)).toEqual(["lookup", "upload", "lookup", "download"]);

		// A refused upload aborts and leaves local disk empty so a retry can publish.
		setUploadStatus(401);
		const refusedHost = { ...host(), ...producer };
		await expect(runIn(dir, { all: true, cache: true }, refusedHost, undefined, undefined, fetch)).rejects.toThrow(
			"upload failed (HTTP 401)",
		);
		expect(cachedPasses(refusedHost)).toEqual([]);

		// An unavailable upload warns once and still writes the pass to local disk.
		const warning = "quest: skipping the Kixel Quest task cache for the rest of this run";
		setUploadStatus(503);
		const failedHost = { ...host(), ...producer };
		const failed = await runIn(dir, { all: true, cache: true }, failedHost, undefined, undefined, fetch);
		expect(failed.code, failed.stderr).toBe(0);
		expect(failed.stderr.split(warning)).toHaveLength(2);
		expect(failed.stderr).toContain("upload failed (HTTP 503)");
		expect(cachedPasses(failedHost)).toHaveLength(1);

		// An unavailable lookup runs the task locally, and the writer then skips uploading to it.
		setUploadStatus(null);
		setLookupStatus(503);
		const lookupBefore = calls.length;
		const downHost = { ...host(), ...producer };
		const down = await runIn(dir, { all: true, cache: true }, downHost, undefined, undefined, fetch);
		expect(down.code, down.stderr).toBe(0);
		expect(down.stdout).toContain("ran");
		expect(down.stderr.split(warning)).toHaveLength(2);
		expect(calls.slice(lookupBefore).map((c) => c.op)).toEqual(["lookup"]);
		expect(cachedPasses(downHost)).toHaveLength(1);

		// A download transport failure misses, and its warning hides the signed URL.
		setLookupStatus(null);
		const broken = (async (input: string | URL, init?: RequestInit) => {
			if (String(input).startsWith(TASK_STORAGE)) throw new Error(`${input}&X-Amz-Signature=secret timed out`);
			return fetch(input, init);
		}) as typeof globalThis.fetch;
		const missed = await runIn(dir, { all: true, cache: true }, { ...host(), ...reader }, undefined, undefined, broken);
		expect(missed.code, missed.stderr).toBe(0);
		expect(missed.stdout).toContain("ran");
		expect(missed.stderr).toContain(`${warning}: Kixel Quest task cache download did not complete`);
		expect(missed.stderr).not.toContain("X-Amz-Signature=secret");
	},
);

test.if(posix)(
	"task subprocesses never see cache tokens or Actions OIDC request variables, whether or not a cache is in use",
	async () => {
		const { dir, producer, reader, fetch } = remoteFixture("public", {
			"quest.toml": `[repo]
task_cache = "public"

[tests.keyed]
tier = "pr"
pass = ["QUEST_TASK_CACHE_TOKEN", "QUEST_TASK_CACHE_URL_TOKEN", "QUEST_TASK_CACHE_URL_WRITE_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_TOKEN"]
run = 'test -z "$QUEST_TASK_CACHE_TOKEN$QUEST_TASK_CACHE_URL_TOKEN$QUEST_TASK_CACHE_URL_WRITE_TOKEN"; test -z "$ACTIONS_ID_TOKEN_REQUEST_TOKEN"; echo keyed'

[tests.uncached]
tier = "pr"
nix = false
run = 'test -z "$QUEST_TASK_CACHE_TOKEN"; printf "oidc=%s\\n" "$ACTIONS_ID_TOKEN_REQUEST_TOKEN"'
`,
		});
		const env = { ...producer, ...reader, QUEST_TASK_CACHE_URL_TOKEN: "r", QUEST_TASK_CACHE_URL_WRITE_TOKEN: "w" };
		// Active remote caching strips OIDC from both keyed and uncached tasks.
		const active = await runIn(
			dir,
			{ all: true, cache: true },
			{ ...env, XDG_CACHE_HOME: tempDir() },
			undefined,
			undefined,
			fetch,
		);
		expect(active.code, active.stderr).toBe(0);
		expect(active.stdout).toContain("uncached | oidc=\n");

		// With --no-remote-cache, both keyed and uncached tasks still lose OIDC.
		const diskOnly = await runIn(
			dir,
			{ all: true, cache: true, remoteCache: false },
			{ ...env, XDG_CACHE_HOME: tempDir() },
			undefined,
			undefined,
			fetch,
		);
		expect(diskOnly.code, diskOnly.stderr).toBe(0);
		expect(diskOnly.stdout).toContain("keyed    | keyed\n");
		expect(diskOnly.stdout).toContain("uncached | oidc=\n");

		// With --no-cache, caching is off completely, and tasks still lose cache tokens and OIDC.
		const uncachedOnly = await runIn(
			dir,
			{ all: true, only: ["uncached"], cache: false },
			{ ...env, XDG_CACHE_HOME: tempDir() },
			undefined,
			undefined,
			fetch,
		);
		expect(uncachedOnly.code, uncachedOnly.stderr).toBe(0);
		expect(uncachedOnly.stdout).toContain("uncached | oidc=\n");
	},
);

const HOST_CACHE = "http://127.0.0.1:8123";

/**
 * A loopback or tailnet cache server at `base` in front of `inner`: it stores passes itself, answers hits with its own
 * `tasks/pass/` URLs (or, with `presign`, Kixel Quest storage URLs), and refuses uploads without the write token.
 */
function hostCache(inner: typeof globalThis.fetch, base = HOST_CACHE, presign = false) {
	const passes = new Map<string, TaskResult>();
	const calls: { op: string; url: string; auth: string | null; visibility?: string }[] = [];
	let status: number | null = null;
	const objectPath = (lookup: { repository: string; os: string; arch: string }, visibility: string, unit: TaskUnit) =>
		`/tasks-${visibility}/${lookup.repository}/${lookup.os}/${lookup.arch}/${unit.task}/${encodeURIComponent(unitNameSegment(unit.crate ?? "-"))}/${unit.digest}.json`;
	const prefix = new URL(base).pathname.replace(/\/+$/, "");
	const origin = new URL(base).origin;
	const fetch = (async (input: string | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		const auth = new Headers(init?.headers).get("authorization");
		const stored = url.origin === TASK_STORAGE ? url.pathname : url.pathname.slice(`${prefix}/tasks/pass`.length);
		if (url.origin === origin && url.pathname === `${prefix}/tasks/lookup`) {
			const asked = parseTaskLookup(JSON.parse(String(init?.body)));
			calls.push({ op: "lookup", url: url.href, auth, visibility: asked.visibility });
			if (status !== null) return Response.json({ error: "refused" }, { status });
			if (auth === null && asked.visibility === "private") return Response.json({}, { status: 401 });
			const results = asked.units.map((unit) => {
				const path = objectPath(asked, asked.visibility!, unit);
				const pass = passes.get(path);
				if (pass === undefined) return null;
				return {
					seconds: pass.seconds,
					url: presign ? `${TASK_STORAGE}${path}?sig=1` : `${origin}${prefix}/tasks/pass${path}`,
				};
			});
			return Response.json({ results });
		}
		if (url.origin === origin && url.pathname === `${prefix}/tasks/upload`) {
			const sent = parseTaskUpload(JSON.parse(String(init?.body)));
			calls.push({ op: "upload", url: url.href, auth, visibility: sent.visibility });
			if (auth !== "Bearer w") return Response.json({ error: "read only" }, { status: 403 });
			passes.set(
				objectPath(sent, sent.visibility, { ...sent.result, digest: sent.digest }),
				structuredClone(sent.result),
			);
			return Response.json({ stored: true });
		}
		if ((url.origin === origin || (presign && url.origin === TASK_STORAGE)) && passes.has(stored)) {
			calls.push({ op: "download", url: url.origin, auth });
			return Response.json(passes.get(stored));
		}
		if (url.origin === origin) throw new Error(`unexpected fetch: ${url}`);
		return inner(input, init);
	}) as typeof globalThis.fetch;
	return {
		fetch,
		calls,
		passes,
		setStatus: (next: number | null) => {
			status = next;
		},
	};
}

test.if(posix)(
	"a loopback cache server takes writer uploads, serves its own passes with its token, and read tokens only look up",
	async () => {
		const { dir, calls: kixel, fetch: inner } = remoteFixture("private");
		const server = hostCache(inner);
		const host = (extra: NodeJS.ProcessEnv) => ({
			XDG_CACHE_HOME: tempDir(),
			QUEST_TASK_CACHE_URL: HOST_CACHE,
			...extra,
		});
		const run = (env: NodeJS.ProcessEnv, options: Partial<TestOptions> = {}) =>
			runIn(dir, { all: true, cache: true, ...options }, env, undefined, undefined, server.fetch);
		const ops = () => server.calls.map((call) => `${call.op} ${call.auth}`);

		// No token reads nothing private; a read token misses and uploads nothing.
		expect((await run(host({}))).stdout).toContain("ran");
		expect(server.calls).toEqual([]);
		// Nor does a fallback, which never gets a host token, and the skip names it.
		const skipped = await run(
			host({ QUEST_TASK_CACHE_URL_TOKEN: "r", QUEST_TASK_CACHE_FALLBACK_URL: "https://cache.example" }),
		);
		expect(skipped.stderr).toContain(
			"quest: skipping the fallback task cache at https://cache.example, since this run has no credential to read it with\n",
		);
		server.calls.length = 0;
		expect((await run(host({ QUEST_TASK_CACHE_URL_TOKEN: "r" }))).stdout).toContain("ran");
		expect(ops()).toEqual(["lookup Bearer r"]);
		// A write token stays read-only under --no-local-cache.
		expect((await run(host({ QUEST_TASK_CACHE_URL_WRITE_TOKEN: "w" }), { localCache: false })).stdout).toContain("ran");
		expect(ops().slice(1)).toEqual(["lookup Bearer w"]);

		const writer = await run(host({ QUEST_TASK_CACHE_URL_TOKEN: "r", QUEST_TASK_CACHE_URL_WRITE_TOKEN: "w" }));
		expect(writer.code, writer.stderr).toBe(0);
		expect(ops().slice(2)).toEqual(["lookup Bearer w", "upload Bearer w"]);
		expect(server.calls.every((call) => call.visibility === "private")).toBe(true);

		const reader = await run(host({ QUEST_TASK_CACHE_URL_TOKEN: "r" }));
		expect(reader.code, reader.stderr).toBe(0);
		expect(reader.stderr).toContain("quest: cached (hit) check\n");
		expect(server.calls.slice(4)).toEqual([
			{ op: "lookup", url: `${HOST_CACHE}/tasks/lookup`, auth: "Bearer r", visibility: "private" },
			{ op: "download", url: HOST_CACHE, auth: "Bearer r" },
		]);
		// Kixel Quest never sees a request or a host token.
		expect(kixel).toEqual([]);
	},
);

test.if(posix)(
	"task-cache.json configures the host cache, is reread each run, and any variable replaces it whole",
	async () => {
		const { dir, calls: kixel, fetch: inner } = remoteFixture("private");
		const server = hostCache(inner);
		const config = tempDir();
		const file = join(config, "quest", "task-cache.json");
		const run = (env: NodeJS.ProcessEnv = {}, options: Partial<TestOptions> = {}) =>
			runIn(
				dir,
				{ all: true, cache: true, ...options },
				{ XDG_CACHE_HOME: tempDir(), XDG_CONFIG_HOME: config, ...env },
				undefined,
				undefined,
				server.fetch,
			);
		const ops = () => server.calls.splice(0).map((call) => `${call.op} ${call.auth}`);

		// The read token alone looks up; replacing the file rotates it on the next run.
		writeObject(file, { url: HOST_CACHE, read_token: "r" });
		expect((await run()).code).toBe(0);
		writeObject(file, { url: HOST_CACHE, read_token: "r2" });
		expect((await run()).code).toBe(0);
		expect(ops()).toEqual(["lookup Bearer r", "lookup Bearer r2"]);

		// With a write token it publishes, and a read-only run reads with the read token.
		writeObject(file, {
			url: HOST_CACHE,
			fallback_url: "https://cache.example",
			read_token: "r",
			write_token: "w",
		});
		expect((await run({}, { localCache: false })).code).toBe(0);
		expect(ops()).toEqual(["lookup Bearer r"]);
		const writer = await run({ QUEST_TASK_CACHE_URL: " " });
		expect(writer.code, writer.stderr).toBe(0);
		expect(ops()).toEqual(["lookup Bearer w", "upload Bearer w"]);
		// The file's fallback gets no host token, so this private repository skips it.
		expect(writer.stderr).toContain("skipping the fallback task cache at https://cache.example");

		// Any variable makes the environment the only source: no file token, fallback, or write access.
		const url = await run({ QUEST_TASK_CACHE_URL: HOST_CACHE });
		expect(ops()).toEqual([]);
		const reader = await run({ QUEST_TASK_CACHE_URL: HOST_CACHE, QUEST_TASK_CACHE_URL_TOKEN: "r9" });
		expect(ops()).toEqual(["lookup Bearer r9", "download Bearer r9"]);
		for (const { stderr } of [url, reader]) expect(stderr).not.toContain("fallback");
		expect(kixel).toEqual([]);

		// Invalid files fail loud without repeating a token.
		const refused = async (value: object, message: string) => {
			writeObject(file, value);
			const error = await run().then(
				() => null,
				(error: Error) => error.message,
			);
			expect(error).toContain(message);
			expect(error).not.toContain("s3cret");
		};
		await refused({ url: HOST_CACHE, token: "s3cret" }, `${file} must hold {"url"`);
		await refused({ read_token: "s3cret" }, `${file} must hold {"url"`);
		await refused([], `${file} must hold {"url"`);
		await refused({ url: HOST_CACHE, write_token: "" }, `${file}: write_token must be a non-empty string`);
		await refused({ url: HOST_CACHE, read_token: "s3cret!" }, `${file}: read_token must be a base64url bearer token`);
		await refused({ url: "http://cache.example" }, `${file}: url must use HTTPS, or HTTP to a loopback`);
		await refused(
			{ url: HOST_CACHE, fallback_url: `${HOST_CACHE}/` },
			`${file}: fallback_url names the same server as ${file}: url`,
		);
		writeObject(file, { url: HOST_CACHE, read_token: "s3cret" });
		chmodSync(file, 0o644);
		await expect(run()).rejects.toThrow(`${file} is accessible by other users`);
	},
);

test.if(posix)(
	"a primary cache miss falls back read-only, and presigned storage URLs never get the host token",
	async () => {
		const { dir, producer, reader, calls: kixel, fetch: inner } = remoteFixture("public");
		const server = hostCache(inner, "http://[fd7a:115c:a1e0::7]/cache/");
		const fallback = {
			QUEST_TASK_CACHE_URL: "http://[fd7a:115c:a1e0::7]/cache/",
			QUEST_TASK_CACHE_URL_WRITE_TOKEN: "w",
			QUEST_TASK_CACHE_FALLBACK_URL: "https://kixel.quest",
			...reader,
		};
		const run = (env: NodeJS.ProcessEnv) =>
			runIn(dir, { all: true, cache: true }, { XDG_CACHE_HOME: tempDir(), ...env }, undefined, undefined, server.fetch);
		// A protected Actions run publishes to Kixel Quest.
		expect((await run(producer)).code).toBe(0);
		expect(kixel.map((call) => call.op)).toEqual(["lookup", "upload"]);

		// The host server misses; Kixel Quest's hit replays with its org token and is not copied back.
		const hit = await run(fallback);
		expect(hit.code, hit.stderr).toBe(0);
		expect(hit.stderr).toContain("quest: cached (hit) check\n");
		expect(server.calls.map((call) => `${call.op} ${call.url} ${call.auth}`)).toEqual([
			"lookup http://[fd7a:115c:a1e0::7]/cache/tasks/lookup Bearer w",
		]);
		expect(kixel.slice(2)).toEqual([
			{ op: "lookup", auth: "Bearer org-read-token", visibility: "public" },
			{ op: "download", auth: null },
		]);

		// An unavailable host server falls back to Kixel Quest's hit with one warning.
		server.setStatus(503);
		const fellBack = await run(fallback);
		expect(fellBack.code, fellBack.stderr).toBe(0);
		expect(fellBack.stderr).toContain("quest: cached (hit) check\n");
		expect(fellBack.stderr).toContain(
			"quest: skipping the task cache at http://[fd7a:115c:a1e0::7]/cache for the rest of this run",
		);
		server.setStatus(null);

		// Kixel Quest's hits must be its presigned storage objects, never its own origin.
		const ownUrls = (async (input: string | URL, init?: RequestInit) => {
			const response = await server.fetch(input, init);
			if (String(input) !== "https://kixel.quest/tasks/lookup") return response;
			return new Response((await response.text()).replaceAll(TASK_STORAGE, "https://kixel.quest/tasks/pass"), response);
		}) as typeof globalThis.fetch;
		await expect(
			runIn(dir, { all: true, cache: true }, { XDG_CACHE_HOME: tempDir(), ...reader }, undefined, undefined, ownUrls),
		).rejects.toThrow("Kixel Quest task cache returned a download URL outside its task storage");

		// A host server answering with presigned storage URLs gets no token sent to storage.
		const presigning = hostCache(inner, "http://100.100.1.2:9000", true);
		const writer = await runIn(
			dir,
			{ all: true, cache: true },
			{
				XDG_CACHE_HOME: tempDir(),
				QUEST_TASK_CACHE_URL: "http://100.100.1.2:9000",
				QUEST_TASK_CACHE_URL_WRITE_TOKEN: "w",
			},
			undefined,
			undefined,
			presigning.fetch,
		);
		expect(writer.code, writer.stderr).toBe(0);
		const replay = await runIn(
			dir,
			{ all: true, cache: true },
			{
				XDG_CACHE_HOME: tempDir(),
				QUEST_TASK_CACHE_URL: "http://100.100.1.2:9000",
				QUEST_TASK_CACHE_URL_TOKEN: "r",
			},
			undefined,
			undefined,
			presigning.fetch,
		);
		expect(replay.stderr).toContain("quest: cached (hit) check\n");
		expect(presigning.calls.at(-1)).toEqual({ op: "download", url: TASK_STORAGE, auth: null });
	},
);

test.if(posix)(
	"cache server URLs refuse plain public HTTP, refusals fail loud, and unavailable servers degrade",
	async () => {
		const { dir, fetch: inner } = remoteFixture("public");
		const server = hostCache(inner, "https://cache.example");
		const run = (env: NodeJS.ProcessEnv) =>
			runIn(dir, { all: true, cache: true }, { XDG_CACHE_HOME: tempDir(), ...env }, undefined, undefined, server.fetch);
		for (const url of ["http://cache.example", "http://100.128.0.1", "http://[fd7a:115c:a1e1::1]", "http://localhost"])
			await expect(run({ QUEST_TASK_CACHE_URL: url })).rejects.toThrow(
				"QUEST_TASK_CACHE_URL must use HTTPS, or HTTP to a loopback or Tailscale address",
			);
		await expect(
			run({ QUEST_TASK_CACHE_URL: "https://kixel.quest/", QUEST_TASK_CACHE_FALLBACK_URL: "https://kixel.quest" }),
		).rejects.toThrow("QUEST_TASK_CACHE_FALLBACK_URL names the same server");

		// An HTTPS host server works anonymously for a public repository, and its refusals stop the run.
		expect((await run({ QUEST_TASK_CACHE_URL: "https://cache.example" })).code).toBe(0);
		expect(server.calls.map((call) => `${call.op} ${call.auth}`)).toEqual(["lookup null"]);
		for (const status of [401, 403, 404]) {
			server.setStatus(status);
			await expect(run({ QUEST_TASK_CACHE_URL: "https://cache.example" })).rejects.toThrow(
				`task cache at https://cache.example lookup failed (HTTP ${status}); use --no-remote-cache`,
			);
		}
		// A redirect is a misconfigured URL, not an outage.
		const redirecting = (async () =>
			new Response(null, {
				status: 302,
				headers: { location: "https://elsewhere.example/" },
			})) as unknown as typeof globalThis.fetch;
		await expect(
			runIn(
				dir,
				{ all: true, cache: true },
				{ XDG_CACHE_HOME: tempDir(), QUEST_TASK_CACHE_URL: "https://cache.example" },
				undefined,
				undefined,
				redirecting,
			),
		).rejects.toThrow("task cache at https://cache.example lookup answered a redirect (HTTP 302)");
		// An unavailable one warns and runs the task locally.
		for (const status of [502, 503]) {
			server.setStatus(status);
			const down = await run({ QUEST_TASK_CACHE_URL: "https://cache.example" });
			expect(down.code, down.stderr).toBe(0);
			expect(down.stdout).toContain("ran");
			expect(down.stderr).toContain(
				`quest: skipping the task cache at https://cache.example for the rest of this run: task cache at https://cache.example lookup failed (HTTP ${status})`,
			);
		}
		// A hit outside the server's base path is refused, before its token is sent there.
		server.setStatus(null);
		const based = hostCache(inner, "https://cache.example/cache");
		const env = { QUEST_TASK_CACHE_URL: "https://cache.example/cache", QUEST_TASK_CACHE_URL_WRITE_TOKEN: "w" };
		const call = (fetch: typeof globalThis.fetch) =>
			runIn(dir, { all: true, cache: true }, { XDG_CACHE_HOME: tempDir(), ...env }, undefined, undefined, fetch);
		expect((await call(based.fetch)).code).toBe(0);
		const escaping = (async (input: string | URL, init?: RequestInit) => {
			const response = await based.fetch(input, init);
			if (!String(input).endsWith("/tasks/lookup")) return response;
			return new Response((await response.text()).replaceAll("/cache/tasks/pass/", "/other/"), response);
		}) as typeof globalThis.fetch;
		await expect(call(escaping)).rejects.toThrow("returned a download URL outside its task storage");
		expect(based.calls.map((c) => c.op)).toEqual(["lookup", "upload", "lookup"]);

		// A fallback's refusal stops the run too.
		server.setStatus(null);
		const withFallback = {
			QUEST_TASK_CACHE_URL: "https://cache.example",
			QUEST_TASK_CACHE_FALLBACK_URL: "https://kixel.quest",
		};
		const answering = (status: number | null, primaryDown: boolean) =>
			(async (input: string | URL, init?: RequestInit) => {
				const url = new URL(String(input));
				if (url.origin === "https://cache.example" && primaryDown) throw new Error("connection refused");
				if (url.origin === "https://kixel.quest" && status !== null)
					return Response.json({ error: "down" }, { status });
				return server.fetch(input, init);
			}) as typeof globalThis.fetch;
		const fallbackRun = (fetch: typeof globalThis.fetch) =>
			runIn(
				dir,
				{ all: true, cache: true },
				{ XDG_CACHE_HOME: tempDir(), ...withFallback },
				undefined,
				undefined,
				fetch,
			);
		await expect(fallbackRun(answering(403, false))).rejects.toThrow("Kixel Quest task cache lookup failed (HTTP 403)");

		// An unavailable primary falls back, and with every server unavailable the run warns once per server and runs
		// locally.
		const primaryWarning = "quest: skipping the task cache at https://cache.example for the rest of this run";
		const fallbackWarning = "quest: skipping the Kixel Quest task cache for the rest of this run";
		const fellBack = await fallbackRun(answering(null, true));
		expect(fellBack.code, fellBack.stderr).toBe(0);
		expect(fellBack.stderr.split(primaryWarning)).toHaveLength(2);
		expect(fellBack.stderr).not.toContain(fallbackWarning);
		const allDown = await fallbackRun(answering(503, true));
		expect(allDown.code, allDown.stderr).toBe(0);
		expect(allDown.stdout).toContain("ran");
		expect(allDown.stderr.split(primaryWarning)).toHaveLength(2);
		expect(allDown.stderr.split(fallbackWarning)).toHaveLength(2);
	},
);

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
					os: [nativeOs()],
					failFast: false,
					phases: true,
					query: false,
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
		const envCacheDir = join(cacheHome, "quest", "dev-shell-env");
		expect(statSync(envCacheDir).mode & 0o777).toBe(0o700);
		const entries = readdirSync(envCacheDir).filter((name) => /^[0-9a-f]{64}$/.test(name));
		expect(entries).toHaveLength(1);
		const entryPath = join(envCacheDir, entries[0]!);
		expect(statSync(entryPath).mode & 0o777).toBe(0o600);
		const persisted = readFileSync(entryPath, "utf8");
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
		writeFileSync(entryPath, "{corrupt");
		const recovered = await invoke({}, { GH_TOKEN: "gh_recovered" });
		expect(recovered.code, recovered.stderr).toBe(0);
		expect(recovered.log.filter((line) => line.startsWith("nix develop "))).toHaveLength(1);
		expect(JSON.parse(readFileSync(entryPath, "utf8"))).toHaveProperty("version");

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
		expect(existsSync(join(freshCache, "quest", "dev-shell-env"))).toBe(false);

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

test.if(posix)("a keyed shell preserves live-only hook exports and rechecks the stock mbx shim", async () => {
	const stockHook = readFileSync(new URL("../../../nix/mbx-shell-hook.sh", import.meta.url), "utf8");
	const dir = repository({
		"flake.nix": "{}",
		"src/a": "1",
		"quest.toml":
			'[tests.check]\ntier = "pr"\npaths = ["src/"]\nrun = \'printf "%s:%s\\n" "$(cargo)" "$AWS_REGION"\'\n',
	});
	const { bin, log } = stubs();
	const cacheHome = tempDir();
	const shim = join(dir, ".git/mbx/cargo");
	writeFileSync(join(bin, "cargo"), "#!/bin/sh\necho toolchain\n", { mode: 0o755 });
	writeFileSync(join(bin, "mbx"), `#!/bin/sh\nprintf 'mbx shim: %s\\n' ${quote(shim)}\nexit 1\n`, { mode: 0o755 });
	const env = { PATH: `${bin}:${process.env.PATH}`, XDG_CACHE_HOME: cacheHome };
	const run = async (change: string, extraEnv: NodeJS.ProcessEnv = {}) => {
		write(dir, { "src/a": change });
		writeFileSync(log, "");
		const out = await runIn(dir, { all: true, cache: true }, { ...env, ...extraEnv });
		const captures = readFileSync(log, "utf8")
			.split("\n")
			.filter((line) => line.startsWith("nix develop ")).length;
		expect(out.code, out.stderr).toBe(0);
		return { stdout: out.stdout, captures };
	};
	write(dir, { ".git/stub-hook": stockHook });
	expect(await run("initial")).toEqual({ stdout: "check | toolchain:\n", captures: 1 });

	write(dir, { ".git/mbx/cargo": "#!/bin/sh\necho shim\n" });
	chmodSync(shim, 0o755);
	expect(await run("installed")).toEqual({ stdout: "check | shim:\n", captures: 1 });
	expect(await run("warm")).toEqual({ stdout: "check | shim:\n", captures: 0 });

	rmSync(shim);
	expect(await run("removed")).toEqual({ stdout: "check | toolchain:\n", captures: 1 });

	const freshCache = tempDir();
	write(dir, { ".git/stub-hook": 'export AWS_REGION="hook-$AWS_REGION"\n' });
	expect(await run("live", { XDG_CACHE_HOME: freshCache, AWS_REGION: "caller" })).toEqual({
		stdout: "check | toolchain:hook-caller\n",
		captures: 2,
	});
	// The shell is marked live, with nothing of the hook's, so a later run enters it live at once.
	const [marker] = readdirSync(join(freshCache, "quest/dev-shell-env"));
	expect(JSON.parse(readFileSync(join(freshCache, "quest/dev-shell-env", marker!), "utf8"))).toEqual({
		version: DEV_SHELL_ENV_SCHEMA_VERSION,
		kind: "live",
	});
	expect(await run("again", { XDG_CACHE_HOME: freshCache, AWS_REGION: "later" })).toEqual({
		stdout: "check | toolchain:hook-later\n",
		captures: 1,
	});
});

test.if(posix)(
	"every checkout of a dev shell shares its captured environment unless the shell names the checkout",
	async () => {
		const state = tempDir();
		const cache = { XDG_CACHE_HOME: tempDir() };
		const checkout = (hook = "") => {
			const dir = repository({
				"flake.nix": "{}",
				"quest.toml":
					// biome-ignore lint/suspicious/noTemplateCurlyInString: shell or Nix syntax the test runs or parses
					'[tests.where]\ntier = "pr"\ncache = false\nrun = \'echo "root=$QUEST_DEV_SHELL out=$out foo=${FOO-unset} last=${PATH##*:}"\'\n' +
					// A cached task, so the run captures the shell.
					'[tests.keyed]\ntier = "pr"\nrun = "true"\n',
			});
			write(dir, { ".git/stub-state": state, ".git/stub-hook": hook });
			return dir;
		};
		const run = async (dir: string, shell: string) => {
			const out = await runIn(dir, { all: true, cache: true }, { ...cache, STUB_SHELL: shell });
			expect(out.code, out.stderr).toBe(0);
			return { stdout: out.stdout, captures: out.log.filter((line) => line.startsWith("nix develop ")).length };
		};
		const tail = process.env.PATH!.split(":").at(-1)!;
		const where = (dir: string, foo = "unset", last = tail) =>
			`where | root=${dir} out=${dir}/outputs/out foo=${foo} last=${last}\n`;
		// The stock root and output point at whichever checkout applies the shell, which the first captured alone, and a
		// task the cache keys none of runs in it without entering the shell.
		const [a, b] = [checkout(), checkout()];
		expect(await run(a, "/nix/store/shared.drv")).toEqual({ stdout: where(a), captures: 1 });
		expect(await run(b, "/nix/store/shared.drv")).toEqual({ stdout: where(b), captures: 0 });
		// A hook pointing anything else at its checkout keeps the capture to that checkout.
		const rooted = 'export FOO="$PWD/x"\n';
		const [c, d] = [checkout(rooted), checkout(rooted)];
		expect(await run(c, "/nix/store/rooted.drv")).toEqual({ stdout: where(c, `${c}/x`), captures: 1 });
		expect(await run(d, "/nix/store/rooted.drv")).toEqual({ stdout: where(d, `${d}/x`), captures: 1 });
		// So does one that rewrites the caller's PATH rather than only putting its tools in front of it.
		const appended = 'export PATH="$PATH:/appended"\n';
		const [e, f] = [checkout(appended), checkout(appended)];
		expect(await run(e, "/nix/store/appended.drv")).toEqual({
			stdout: where(e, "unset", "/appended"),
			captures: 1,
		});
		expect(await run(f, "/nix/store/appended.drv")).toEqual({
			stdout: where(f, "unset", "/appended"),
			captures: 1,
		});
	},
);

test.if(posix)("a Cargo selection replays from the remote cache only when every crate in it hits", async () => {
	const { dir, producer, fetch, passes } = remoteFixture("public", {
		"Cargo.toml": '[workspace]\nmembers = ["a", "b"]\n',
		"a/Cargo.toml": "",
		"a/src/lib.rs": "",
		"b/Cargo.toml": "",
		"b/src/lib.rs": "",
		"Cargo.lock": "version = 4\n",
		"quest.toml": `[repo]\ntask_cache = "public"\n\n[tests.test]\ntier = "pr"\nrun = 'echo "testing $QUEST_UNITS"'\nworkspace = "cargo"\n`,
	});
	const file = join(dir, ".git", "stub-metadata.json");
	writeFileSync(file, metadata(dir, { a: {}, b: {} }));
	const go = (extra: NodeJS.ProcessEnv) =>
		runIn(
			dir,
			{ all: true, cache: true },
			{ STUB_METADATA: file, XDG_CACHE_HOME: tempDir(), ...extra },
			undefined,
			undefined,
			fetch,
		);

	const first = await go(producer);
	expect(first.code, first.stderr).toBe(0);
	expect(ran(first)).toEqual(["test | testing a b"]);
	expect(passes.size).toBe(2);

	// Another host takes the whole selection under the keys the producer uploaded.
	const second = await go({});
	expect(second.code, second.stderr).toBe(0);
	expect(ran(second)).toEqual([]);
	expect(second.stderr).toContain("quest: 2 passed (2 cached)\n");

	// One crate's pass alone cannot replay part of a selection Cargo builds together.
	passes.delete([...passes.keys()].find((path) => path.includes("/test/b/"))!);
	const third = await go({});
	expect(third.code, third.stderr).toBe(0);
	expect(ran(third)).toEqual(["test | testing a b"]);
});
