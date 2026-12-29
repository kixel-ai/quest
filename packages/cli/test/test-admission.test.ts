// quest test's scheduling: how it admits its tasks through the host's gate line, shares workers among them, and tells
// an entered dev shell that holds a task's own.

import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { availableParallelism, hostname } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { COMMAND_MEMORY, gate, LIGHT_MEMORY, Line, thisHost } from "../src/ci/gate";
import { nativeOs } from "../src/ci/manifest";
import { inDevShell, test as questTest, type TestOptions, workerShare } from "../src/ci/test";
import { canceller } from "../src/sys/interrupt";
import { initRepository, tempDir } from "./fixture";
import { STALLED, until } from "./gate-shared";
import { jsFiles } from "./js-fixture";

// The tasks and the stub Nix are shell scripts.
const posix = process.platform !== "win32";

// A host with room for every task here, whatever runs the tests.
const real = Object.getOwnPropertyDescriptors(thisHost);
beforeEach(() => {
	const memory = () => ({ total: Infinity, available: Infinity });
	Object.defineProperties(thisHost, {
		slots: { value: 8, configurable: true },
		memory: { value: memory, writable: true, configurable: true },
		pressure: { value: () => null, writable: true, configurable: true },
		memoryPressure: { value: () => null, writable: true, configurable: true },
	});
});
afterEach(() => void Object.defineProperties(thisHost, real));

function write(dir: string, files: Record<string, string>): void {
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), text);
	}
}

function repository(files: Record<string, string>): string {
	const dir = initRepository(tempDir());
	write(dir, { ".gitignore": "out/\n", ...files, "out/.keep": "" });
	execFileSync("git", ["-C", dir, "add", "-A"], { stdio: "ignore" });
	execFileSync("git", ["-C", dir, "commit", "-q", "-m", "base"], { stdio: "ignore" });
	return dir;
}

const task = (name: string, run: string, extra = "") =>
	`[tests.${name}]\ntier = "gate"\nnix = false\nrun = ${JSON.stringify(run)}\n${extra}\n`;

/** Run every gate task of `dir`, gated in a line of the run's own unless `env` says it is already admitted. */
async function run(dir: string, env: NodeJS.ProcessEnv = {}, options: Partial<TestOptions> = {}, gated?: typeof gate) {
	const state = tempDir();
	let [stdout, stderr] = ["", ""];
	const code = await questTest(
		{
			root: dir,
			tier: "gate",
			all: true,
			only: null,
			tags: null,
			base: undefined,
			os: [nativeOs()],
			failFast: false,
			phases: false,
			json: false,
			report: undefined,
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
			env: {
				PATH: process.env.PATH,
				XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
				XDG_STATE_HOME: state,
				...env,
			},
			now: () => 0,
			gate: gated,
		},
	);
	const line = new Line("commands", { env: { XDG_STATE_HOME: state } });
	const started = [...stderr.matchAll(/^quest: (.*) started$/gm)].map(([, name]) => name);
	return { code, stdout, stderr, started, tickets: line.tickets() };
}

/** A script that ends only once the scripts of all `names` run at once. */
const together = (name: string, names: string[]) =>
	`touch out/${name}; while ! { ${names.map((each) => `[ -e out/${each} ]`).join(" && ")}; }; do sleep 0.01; done`;

test.if(posix)("a run holds one waiting ticket at a time, however many tasks are ready", async () => {
	const names = ["a", "b", "c", "d"];
	const dir = repository({ "quest.toml": names.map((name) => task(name, `echo ${name}`)).join("") });
	const state = tempDir();
	const line = new Line("commands", { env: { XDG_STATE_HOME: state } });
	const waiting: number[] = [];
	// Room for one command at a time, as each still grows into its memory.
	thisHost.memory = () => {
		waiting.push(line.tickets().filter(({ admitted }) => admitted === undefined).length);
		return { total: 64 * 2 ** 30, available: COMMAND_MEMORY };
	};
	const out = await run(dir, { XDG_STATE_HOME: state });
	expect(out.code, out.stderr).toBe(0);
	expect(out.started).toEqual(names);
	expect(new Set(waiting)).toEqual(new Set([1]));
	expect(line.tickets()).toEqual([]);
});

test.if(posix)("a saturated host runs one of the run's tasks at a time", async () => {
	const dir = repository({
		"quest.toml": task("a", "while ! [ -e out/held ]; do sleep 0.01; done") + task("b", "echo b"),
	});
	// Read only for a task beside another, so the first runs until the second was held.
	thisHost.pressure = () => {
		write(dir, { "out/held": "" });
		return STALLED;
	};
	const out = await run(dir);
	expect(out.code, out.stderr).toBe(0);
	expect(out.stderr).toContain("b | quest gate: waiting for CPU pressure to ease (0 waiting ahead, 1 running)\n");
	expect(out.stderr.indexOf("quest: b started")).toBeGreaterThan(out.stderr.indexOf("quest: a passed"));
});

test.if(posix)("fast checks reserve little, so they run together, ahead of the builds", async () => {
	const fast = ["lint", "types", "format"];
	const dir = repository({
		"quest.toml": [
			task("build", "echo built"),
			...fast.map((name) => task(name, together(name, fast), 'phase = "fast"')),
		].join(""),
	});
	// Less than one build's memory until the checks end, which never happens unless all of them were admitted.
	thisHost.memory = () => ({ total: 64 * 2 ** 30, available: 3 * LIGHT_MEMORY });
	const checks = await run(dir, {}, { only: fast });
	expect(checks.code, checks.stderr).toBe(0);
	thisHost.memory = () => ({ total: 64 * 2 ** 30, available: COMMAND_MEMORY });
	const all = await run(dir);
	expect(all.code, all.stderr).toBe(0);
	expect(all.started).toEqual([...fast, "build"]);
});

test.if(posix)(
	"a small package's suite asks for room first, then the largest, then the builds declared ahead of them",
	async () => {
		const dir = repository({
			...jsFiles({ "packages/small": { name: "small" }, "packages/large": { name: "large" } }, {}),
			"packages/small/a.test.ts": "",
			...Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`packages/large/${i}.test.ts`, ""])),
			"quest.toml": task("build", "true") + task("unit", "true", 'workspace = "js"'),
		});
		const out = await run(dir, { QUEST_GATE_ADMITTED: "1" });
		expect(out.code, out.stderr).toBe(0);
		expect(out.started).toEqual(["unit (small)", "unit (large)", "build"]);
	},
);

test.if(posix)("a failure stops the tasks still waiting for room, leaving no ticket", async () => {
	const dir = repository({
		"quest.toml": task("broken", "exit 3") + task("next", "echo never") + task("last", "echo never"),
	});
	let polls = 0;
	// Only the first task ever finds room.
	thisHost.memory = () => ({ total: 64 * 2 ** 30, available: polls++ === 0 ? COMMAND_MEMORY : 0 });
	const out = await run(dir, {}, { failFast: true });
	expect(out.code).toBe(1);
	expect(out.stdout).toBe("");
	expect(out.started).toEqual(["broken"]);
	expect(out.stderr).toContain("quest: broken failed in 0.0s: exit 3\n");
	expect(out.stderr).toContain("next   | quest gate: waiting for free memory (0 waiting ahead, 1 running)\n");
	expect(out.stderr).toContain("quest: 1 failed, 2 cancelled\n");
	expect(out.tickets).toEqual([]);
});

const nested = { QUEST_GATE_ADMITTED: "1" };

for (const [full, reason] of [
	["slots", "a free slot"],
	["memory", "free memory"],
	["memoryPressure", "free memory"],
] as const)
	test.if(posix)(
		`inside a gate on a host with no other room (${full}), tasks take turns on its admission`,
		async () => {
			const names = ["a", "b", "c"];
			const state = tempDir();
			const line = new Line("commands", { env: { XDG_STATE_HOME: state } });
			const outer = line.take();
			line.admit(outer);
			// Each ends only once the next waits for room.
			const dir = repository({
				"quest.toml": names
					.map((name, i) => task(name, i === 2 ? "true" : `while ! [ -e out/held${i} ]; do sleep 0.01; done`))
					.join(""),
			});
			const held = new Set<number>();
			const probe =
				<T>(value: T) =>
				() => {
					for (const { number, admitted } of line.tickets()) if (admitted === undefined) held.add(number);
					if (held.size > 0) write(dir, { [`out/held${held.size - 1}`]: "" });
					return value;
				};
			const probes = {
				slots: { get: probe(1) },
				memory: { value: probe({ total: 64 * 2 ** 30, available: 0 }) },
				memoryPressure: { value: probe(STALLED) },
			};
			Object.defineProperty(thisHost, full, { ...probes[full], configurable: true });
			const out = await run(dir, { ...nested, XDG_STATE_HOME: state });
			expect(out.code, out.stderr).toBe(0);
			expect(out.started).toEqual(names);
			expect(out.stderr).not.toContain("a | quest gate");
			for (const name of ["b", "c"]) expect(out.stderr).toContain(`${name} | quest gate: waiting for ${reason}`);
			expect(line.tickets().map(({ number }) => number)).toEqual([outer]);
		},
	);

test("inside a gate, a task that ends before it starts leaves the admission to the next", async () => {
	const names = ["a", "b", "c"];
	const dir = repository({ "quest.toml": names.map((name) => task(name, "true")).join("") });
	const scope = "/slice/quest-gate-outer.scope";
	const envs: NodeJS.ProcessEnv[] = [];
	let queued = false;
	const out = await run(dir, { ...nested, QUEST_GATE_SCOPE: scope }, {}, async (_command, options) => {
		const { env, inherit, admitted } = options!.run!;
		const call = envs.push(env);
		if (call === 2) throw new Error("no ticket");
		if (call === 3) {
			const handed = new Promise((resolve) => inherit!.addEventListener("abort", resolve));
			queued = true;
			await handed;
		}
		admitted();
		if (call === 1) await until(() => queued);
		return 0;
	});
	expect(out.code).toBe(1);
	expect(out.started).toEqual(["a", "c"]);
	expect(out.stderr).toContain("quest: 2 passed, 1 failed\n");
	expect(envs.map((env) => env.QUEST_GATE_ADMITTED)).toEqual(["1", undefined, undefined]);
	expect(envs.map((env) => env.QUEST_GATE_SCOPE)).toEqual([scope, scope, scope]);
});

/** Run `command` as a task beside another inside a gate, returning its status and every timer's delay. */
async function beside(inherit: AbortSignal | undefined, cancel = canceller()) {
	const state = tempDir();
	const timers = spyOn(globalThis, "setTimeout");
	try {
		const code = await gate(["true"], {
			run: {
				cwd: state,
				env: { PATH: process.env.PATH, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_STATE_HOME: state },
				cancel,
				inherit,
				output: () => {},
				say: () => {},
				admitted: () => ({}),
				tree: () => null,
			},
		});
		const { directory } = new Line("commands", { env: { XDG_STATE_HOME: state } });
		return { code, delays: timers.mock.calls.map(([, delay]) => delay), tickets: readdirSync(directory) };
	} finally {
		timers.mockRestore();
	}
}

test.if(posix)("a task beside another inside a gate has no deadline of its own", async () => {
	const deadline = 55 * 60_000;
	expect((await beside(undefined)).delays).toContain(deadline);
	const inside = await beside(new AbortController().signal);
	expect(inside).toMatchObject({ code: 0, tickets: [] });
	expect(inside.delays).not.toContain(deadline);
});

test.if(posix)("a task cancelled before it asks for room never waits, even handed the admission", async () => {
	thisHost.memory = () => ({ total: 64 * 2 ** 30, available: 0 });
	for (const inherit of [new AbortController().signal, AbortSignal.abort()]) {
		const cancel = canceller();
		cancel.stop("SIGTERM");
		expect(await beside(inherit, cancel)).toMatchObject({ code: 143, tickets: [] });
	}
});

test.if(posix)("inside a gate, a task that keeps getting killed is noticed", async () => {
	const dir = repository({ "quest.toml": task("big", "exit 137") });
	const env = { ...nested, XDG_STATE_HOME: tempDir() };
	expect((await run(dir, env)).stderr).not.toContain("SIGKILL");
	const again = await run(dir, env);
	expect(again.code).toBe(1);
	expect(again.stderr).toContain("big | quest gate: this command failed again, now killed by SIGKILL");
	expect((await run(dir, { ...env, CI: "true" })).stderr).not.toContain("SIGKILL");
});

test("host workers are shared by weight, from one to the limit each", () => {
	const batches = [84, 28, 18, 4, 4, 1].map((weight) => ({ weight }));
	expect(batches.map((own) => workerShare(32, own, batches))).toEqual([19, 6, 4, 1, 1, 1]);
	expect(workerShare(32, batches[0]!, [batches[0]!])).toBe(32);
	expect(workerShare(1, batches[5]!, batches)).toBe(1);
});

test.if(posix)(
	"a run shares CPUs with other admitted commands, ignoring waiters and honoring an explicit budget",
	async () => {
		const dir = repository({ "quest.toml": task("one", "echo $QUEST_WORKERS") });
		const env = { XDG_STATE_HOME: tempDir() };
		const line = new Line("commands", { env });
		// Use a live external owner, with two commands running and a third still queued.
		const owner = { host: hostname(), pid: process.ppid };
		for (const number of [1, 2, 3])
			writeFileSync(
				join(line.directory, String(number)),
				JSON.stringify({ owner, admitted: number === 3 ? undefined : Date.now() }),
			);
		const host = await run(dir, env);
		expect(host.code, host.stderr).toBe(0);
		expect(host.stdout).toBe(`one | ${Math.max(1, Math.floor(availableParallelism() / 3))}\n`);
		const nestedState = tempDir();
		const nestedLine = new Line("commands", { env: { XDG_STATE_HOME: nestedState } });
		writeFileSync(join(nestedLine.directory, "1"), JSON.stringify({ owner, admitted: Date.now() }));
		const nested = await run(dir, { XDG_STATE_HOME: nestedState, QUEST_GATE_ADMITTED: "1" });
		expect(nested.code, nested.stderr).toBe(0);
		expect(nested.stdout).toBe(`one | ${availableParallelism()}\n`);
		const pinned = await run(dir, { ...env, QUEST_WORKERS: "40" });
		expect(pinned.stdout).toBe("one | 40\n");
	},
);

test.if(posix)("a run divides its own admitted batches only once", async () => {
	const names = ["a", "b", "c"];
	const dir = repository({
		"quest.toml": names.map((name) => task(name, `echo $QUEST_WORKERS; ${together(name, names)}`)).join(""),
	});
	const out = await run(dir);
	expect(out.code, out.stderr).toBe(0);
	const share = Math.max(1, Math.floor(availableParallelism() / names.length));
	expect(out.stdout.trim().split("\n").sort()).toEqual(names.map((name) => `${name} | ${share}`));
});

test.if(posix)("the JS suite cap applies only to an automatic worker budget", async () => {
	const dir = repository({
		...jsFiles({ "packages/a": { name: "a" } }, {}),
		"quest.toml": task("unit", "echo $QUEST_WORKERS", 'workspace = "js"'),
	});
	expect((await run(dir)).stdout).toBe(`unit | ${Math.min(24, availableParallelism())}\n`);
	expect((await run(dir, { QUEST_WORKERS: "40" })).stdout).toBe("unit | 40\n");
});

test.if(posix)("each task gets its share of the workers, and all of them once it runs alone", async () => {
	const names = ["a", "b", "c"];
	const dir = repository({
		"quest.toml":
			names.map((name) => task(name, `echo $QUEST_WORKERS; ${together(name, names)}`)).join("") +
			task("alone", "echo $QUEST_WORKERS", 'after = ["a", "b", "c"]') +
			task("pinned", "echo $QUEST_WORKERS", 'after = ["alone"]\nenvironment = { QUEST_WORKERS = "2" }'),
	});
	const admitted = { QUEST_GATE_ADMITTED: "1" };
	const out = await run(dir, { ...admitted, QUEST_WORKERS: "12" });
	expect(out.code, out.stderr).toBe(0);
	expect(out.stdout.split("\n").sort()).toEqual(
		["", "a      | 4", "alone  | 12", "b      | 4", "c      | 4", "pinned | 2"].sort(),
	);
	const host = await run(dir, admitted, { only: ["alone"] });
	expect(host.stdout).toContain(`alone | ${availableParallelism()}\n`);
	await expect(run(dir, { ...admitted, QUEST_WORKERS: "all" })).rejects.toThrow(
		"QUEST_WORKERS must be a positive integer",
	);
});

/**
 * A PATH holding a `nix` that shows one derivation exporting `exported`, and the environment of a shell entered in
 * `top` that exports `holds`, with the `bin` of each package `holds` lists first on it.
 */
function shell(top: string, exported: Record<string, string>, holds: Record<string, string>): NodeJS.ProcessEnv {
	const bin = tempDir();
	const shown = JSON.stringify({ derivations: { shell: { env: { name: "nix-shell", out: "/out", ...exported } } } });
	writeFileSync(join(bin, "nix"), `#!/bin/sh\ncat <<'EOF'\n${shown}\nEOF\n`, { mode: 0o755 });
	const packages = `${holds.nativeBuildInputs ?? ""}`.split(" ").filter(Boolean);
	const path = [...packages.map((each) => join(each, "bin")), bin, process.env.PATH].join(delimiter);
	return { ...holds, PATH: path, QUEST_DEV_SHELL: top };
}

/** A package directory whose `bin` holds `tools`. */
function pkg(...tools: string[]): string {
	const dir = realpathSync(tempDir());
	write(dir, Object.fromEntries(tools.map((tool) => [`bin/${tool}`, dir])));
	return dir;
}

test.if(posix)("an entered shell that holds all of a task's own counts as it, and no other does", () => {
	const top = tempDir();
	const [bun, lint, server] = [pkg("bun"), pkg("lint"), pkg("server")];
	const wants = { stdenv: "/stdenv", nativeBuildInputs: `${bun} ${lint}`, shellHook: "root\n", TZDIR: "/zones" };
	const superset = { ...wants, nativeBuildInputs: `${server} ${bun} ${lint}`, shellHook: "root\ninstall\n" };
	const inside = (holds: Record<string, string>, at = top) =>
		inDevShell(shell(at, wants, holds), top, { name: "js", drv: "/js.drv" });

	expect(inside(wants)).toBe(true);
	expect(inside(superset)).toBe(true);
	expect(inside(superset, tempDir())).toBe(false);
	const { TZDIR: _, ...unset } = superset;
	expect(inside(unset)).toBe(false);
	expect(inside({ ...superset, TZDIR: "/other" })).toBe(false);
	expect(inside({ ...superset, stdenv: "/other" })).toBe(false);
	expect(inside({ ...superset, shellHook: "install\n" })).toBe(false);
	expect(inside({ ...superset, nativeBuildInputs: `${server} ${bun}` })).toBe(false);
	// Another package's version of a tool comes first on its PATH.
	expect(inside({ ...superset, nativeBuildInputs: `${pkg("bun")} ${bun} ${lint}` })).toBe(false);
	// A tool the shell lists but whose directory a later PATH change dropped.
	const env = shell(top, wants, superset);
	env.PATH = env
		.PATH!.split(delimiter)
		.filter((dir) => dir !== join(lint, "bin"))
		.join(delimiter);
	expect(inDevShell(env, top, { name: "js", drv: "/js.drv" })).toBe(false);
});
