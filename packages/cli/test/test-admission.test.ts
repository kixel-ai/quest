// quest test's scheduling: how it admits its tasks through the host's lease ledger, shares workers among them, and tells
// an entered dev shell that holds a task's own.

import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { probe } from "../src/ci/admission";
import { COMMAND_CPUS, COMMAND_MEMORY, gate, LIGHT_MEMORY, thisHost } from "../src/ci/gate";
import { LeaseLedger } from "../src/ci/lease-ledger";
import { nativeOs } from "../src/ci/manifest";
import { test as questTest, type TestOptions } from "../src/ci/test-exec";
import { inDevShell } from "../src/ci/test-runtime";
import { workerShare } from "../src/ci/test-workers";
import { canceller } from "../src/sys/interrupt";
import { startTime } from "../src/sys/supervise";
import { initRepository, tempDir } from "./fixture";
import { admittedEnv, hold, ids, queue, STALLED, stateOf, testLedger } from "./gate-shared";
import { jsFiles } from "./js-fixture";
import { stubs } from "./test-shared";

// The tasks and the stub Nix are shell scripts.
const posix = process.platform !== "win32";

// A host with room for every task here, whatever runs the tests.
const real = Object.getOwnPropertyDescriptors(thisHost);
beforeEach(() => {
	const memory = () => ({ total: Infinity, available: Infinity });
	Object.defineProperties(thisHost, {
		cpuBudget: { value: 8 * COMMAND_CPUS, configurable: true },
		idleFloor: { value: true, configurable: true },
		memory: { value: memory, writable: true, configurable: true },
		pressure: { value: () => null, writable: true, configurable: true },
		cpuTicks: { value: undefined, configurable: true },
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

/** Run every gate task of `dir`, gated in a ledger of the run's own unless `env` says it is already admitted. */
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
			cpus: thisHost.cpuBudget,
		},
	);
	const started = [...stderr.matchAll(/^quest: (.*) started$/gm)].map(([, name]) => name);
	return { code, stdout, stderr, started, leases: ids(testLedger(undefined, state)) };
}

/** A script that ends only once the scripts of all `names` run at once. */
const together = (name: string, names: string[]) =>
	`touch out/${name}; while ! { ${names.map((each) => `[ -e out/${each} ]`).join(" && ")}; }; do sleep 0.01; done`;

test.if(posix)("a run holds one waiting heavy lease at a time, however many tasks are ready", async () => {
	const names = ["a", "b", "c", "d"];
	const dir = repository({ "quest.toml": names.map((name) => task(name, `echo ${name}`)).join("") });
	const state = tempDir();
	const ledger = testLedger(undefined, state);
	const waiting: number[] = [];
	// Room for one command at a time.
	thisHost.memory = () => {
		waiting.push(ledger.leases().filter((lease) => lease.state === "queued").length);
		return { total: 64 * 2 ** 30, available: COMMAND_MEMORY };
	};
	const out = await run(dir, { XDG_STATE_HOME: state });
	expect(out.code, out.stderr).toBe(0);
	expect(out.started).toEqual(names);
	expect(Math.max(...waiting)).toBe(1);
	expect(ids(ledger)).toEqual([]);
});

for (const declared of [true, false])
	test.if(posix)(
		`a light check ready from the start passes a ${declared ? "declared" : "profiled"} heavy check`,
		async () => {
			const fast = 'phase = "fast"';
			const dir = repository({
				"quest.toml": task("large", "true", declared ? `${fast}\nmemory = "2G"` : fast) + task("small", "true", fast),
			});
			const ledger = testLedger();
			let available = LIGHT_MEMORY;
			thisHost.memory = () => ({ total: 64 * 2 ** 30, available });
			let waiting = false;
			const out = await run(dir, { XDG_STATE_HOME: stateOf(ledger) }, {}, (command, options) => {
				if (options!.profileKey === "task:large") {
					// Raise the reservation at sizing if the manifest did not. The next poll always fits,
					// so a regression reports the wrong order instead of waiting forever.
					const result = gate(command, declared ? options : { ...options, memory: 2 * LIGHT_MEMORY });
					setImmediate(() => {
						available = Infinity;
					});
					return result;
				}
				waiting = ledger.leases().some((lease) => lease.state === "queued" && !lease.light);
				return gate(command, options);
			});
			expect(out.code, out.stderr).toBe(0);
			expect(waiting).toBe(true);
			expect(out.started).toEqual(["small", "large"]);
			expect(ids(ledger)).toEqual([]);
		},
	);

test.if(posix)("a newly ready quick check backfills beside a waiting build and can cancel it", async () => {
	const fast = 'phase = "fast"\nafter = ["prepare"]';
	const dir = repository({
		"quest.toml":
			task("prepare", "true", 'phase = "fast"') +
			task("build", "true") +
			task("next", "true") +
			task("wide", "true", `${fast}\ncpus = 2`) +
			task("big", "true", `${fast}\nmemory = "2G"`) +
			task("profiled", "true", fast) +
			task("another", "true", fast) +
			task("lint", "echo $QUEST_WORKERS; exit 3", fast) +
			task("fmt", "true", fast),
	});
	const ledger = testLedger();
	// Only one light check fits in memory. The build is in admit() when prepare releases the checks.
	Object.defineProperty(thisHost, "cpuBudget", { value: COMMAND_CPUS, configurable: true });
	thisHost.memory = () => ({ total: 64 * 2 ** 30, available: LIGHT_MEMORY });
	const requests: string[] = [];
	const out = await run(dir, { XDG_STATE_HOME: stateOf(ledger) }, { failFast: true }, (command, options) => {
		requests.push(options!.profileKey!);
		if (options!.profileKey === "task:profiled" || options!.profileKey === "task:another")
			return gate(command, { ...options, memory: LIGHT_MEMORY + 1 });
		if (options!.profileKey === "task:lint") expect(ledger.leases()).toMatchObject([{ state: "queued", light: false }]);
		return gate(command, options);
	});
	expect(out.code, out.stderr).toBe(1);
	expect(requests).toEqual(["task:prepare", "task:build", "task:profiled", "task:another", "task:lint", "task:fmt"]);
	expect(out.started).toEqual(["prepare", "lint"]);
	// Build needs all four CPUs. The two eligible checks share them even though build is ahead.
	expect(out.stdout).toMatch(/lint +\| 2\n/);
	expect(out.stderr).toContain("quest: lint failed in 0.0s: exit 3");
	expect(ids(ledger)).toEqual([]);
});

test.if(posix)("a quick check sized above the light limit waits before taking a second heavy lease", async () => {
	const dir = repository({
		"quest.toml":
			task("prepare", "true", 'phase = "fast"') +
			task("build", "true") +
			task("lint", "true", 'phase = "fast"\nafter = ["prepare"]'),
	});
	const ledger = testLedger();
	let held: string[] | undefined;
	const out = await run(dir, { XDG_STATE_HOME: stateOf(ledger) }, {}, async (command, options) => {
		if (options!.profileKey === "task:lint") {
			// Simulate a peak that raises the gate's reservation after the scheduler sent the check.
			const result = gate(command, { ...options, memory: LIGHT_MEMORY + 1 });
			held = ids(ledger);
			return result;
		}
		if (options!.profileKey === "task:build") await new Promise<void>((resolve) => setImmediate(resolve));
		options!.run!.admitted();
		return 0;
	});
	expect(out.code, out.stderr).toBe(0);
	expect(held).toEqual([]);
	expect(out.started).toEqual(["prepare", "build", "lint"]);
});

test.each(["heavy", "quick"])(
	"when %s is admitted first, the other waiter still counts toward workers",
	async (first) => {
		const dir = repository({
			"quest.toml":
				task("prepare", "true", 'phase = "fast"') +
				task("heavy", "true") +
				task("next", "true") +
				task("quick", "true", 'phase = "fast"\nafter = ["prepare"]'),
		});
		const requests: string[] = [];
		const shares = new Map<string, string | undefined>();
		const out = await run(dir, { QUEST_WORKERS: "18" }, {}, async (_, options) => {
			const name = options!.profileKey!.slice("task:".length);
			requests.push(name);
			// Let prepare finish and quick ask before admitting either waiter.
			if (name === "heavy" || (name === "quick" && first === "heavy"))
				await new Promise<void>((resolve) => setImmediate(resolve));
			shares.set(name, options!.run!.admitted().QUEST_WORKERS);
			return 0;
		});
		expect(out.code, out.stderr).toBe(0);
		expect(requests).toEqual(["prepare", "heavy", "quick", "next"]);
		// Once heavy is admitted while only quick remains waiting, next claims the heavy waiter slot immediately.
		expect(out.started).toEqual(
			first === "heavy" ? ["prepare", "heavy", "next", "quick"] : ["prepare", "quick", "heavy", "next"],
		);
		// 18 workers divided by the two builds' weights of 4 and the quick check's 1.
		expect(shares.get(first)).toBe(first === "heavy" ? "8" : "2");
	},
);

// A cached task keeps only some of the caller's environment.
for (const cache of [false, true])
	test.if(posix)(
		`${cache ? "a cached" : "an uncached"} task has the default deadline unless its run is bounded`,
		async () => {
			// Only a Nix task is keyed.
			const manifest = task("slow", "true", 'paths = ["quest.toml"]');
			const dir = repository({
				"flake.nix": "{}",
				"quest.toml": cache ? manifest.replace("nix = false\n", "") : manifest,
			});
			const PATH = `${stubs().bin}${delimiter}${process.env.PATH}`;
			const attempt = (env: NodeJS.ProcessEnv = {}) => run(dir, { PATH, XDG_CACHE_HOME: tempDir(), ...env }, { cache });
			const armed = spyOn(globalThis, "setTimeout");
			const standard = () => armed.mock.calls.some(([, delay]) => delay === 55 * 60_000);
			try {
				const bounded = await attempt({ QUEST_GATE_BOUNDED: "1" });
				expect([bounded.code, bounded.started], bounded.stderr).toEqual([0, ["slow"]]);
				expect(standard()).toBe(false);
				const alone = await attempt();
				expect([alone.code, alone.started], alone.stderr).toEqual([0, ["slow"]]);
				expect(standard()).toBe(true);
			} finally {
				armed.mockRestore();
			}
		},
	);

test("only a just recipe inside a lease gets one notice before its tasks start", async () => {
	const dir = repository({ "quest.toml": task("a", "true") + task("b", "true") });
	const inside = admittedEnv();
	const notices = async (env: NodeJS.ProcessEnv, query: Partial<TestOptions> = {}) => {
		const out = await run(dir, env, query, async (_, options) => {
			options!.run!.admitted();
			return 0;
		});
		expect(out.code, out.stderr).toBe(0);
		return out.stderr.split("\n").filter((line) => line.includes("quest gate just"));
	};
	const just = { ...inside, QUEST_GATE_COMMAND: "just" };
	expect(await notices(just, { json: true })).toEqual([]);
	expect(await notices(just, { explainKey: "a" })).toEqual([]);
	expect(await notices(just)).toEqual([
		expect.stringMatching(/before cache lookups.*only runs .*quest test.*already gates each task/),
	]);
	expect(await notices({ ...inside, QUEST_GATE_COMMAND: "git" })).toEqual([]);
	expect(await notices({ QUEST_GATE_COMMAND: "just" })).toEqual([]);
	expect(await notices(inside)).toEqual([]);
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
		const keys: (string | undefined)[] = [];
		const out = await run(dir, { ...admittedEnv(), XDG_CONFIG_HOME: tempDir() }, {}, (command, options) => {
			expect(options?.run?.env.QUEST_RUN_TASK).toBeUndefined();
			keys.push(options?.profileKey);
			return gate(command, options);
		});
		expect(out.code, out.stderr).toBe(0);
		expect(out.started).toEqual(["unit (small)", "unit (large)", "build"]);
		expect(keys).toEqual(["task:unit:small", "task:unit:large", "task:build"]);
	},
);

test.if(posix)("a failure stops the tasks still waiting for room, leaving no lease", async () => {
	const dir = repository({
		"quest.toml": task("broken", "sleep 0.3; exit 3") + task("next", "echo never") + task("last", "echo never"),
	});
	// Only the first task ever finds room.
	thisHost.memory = () => ({ total: 64 * 2 ** 30, available: COMMAND_MEMORY });
	const out = await run(dir, {}, { failFast: true });
	expect(out.code).toBe(1);
	expect(out.stdout).toBe("");
	expect(out.started).toEqual(["broken"]);
	expect(out.stderr).toContain("quest: broken failed in 0.0s: exit 3\n");
	expect(out.stderr).toContain("next   | quest gate: waiting for free memory (0 waiting ahead, 1 running)\n");
	expect(out.stderr).toContain("quest: 1 failed, 2 cancelled\n");
	expect(out.leases).toEqual([]);
});

for (const [full, reason] of [
	["cpuBudget", "free CPUs"],
	["memory", "free memory"],
	["memoryPressure", "free memory"],
] as const)
	test.if(posix)(
		`inside a gate on a host with no other room (${full}), tasks take turns on its reservation`,
		async () => {
			const names = ["a", "b", "c"];
			const state = tempDir();
			const ledger = testLedger(undefined, state);
			const outer = hold(ledger);
			// Each ends only once the next waits for room.
			const dir = repository({
				"quest.toml": names
					.map((name, i) => task(name, i === 2 ? "true" : `while ! [ -e out/held${i} ]; do sleep 0.01; done`))
					.join(""),
			});
			const held = new Set<string>();
			const probe =
				<T>(value: T) =>
				() => {
					for (const { id, state } of ledger.leases()) if (state === "queued") held.add(id);
					if (held.size > 0) write(dir, { [`out/held${held.size - 1}`]: "" });
					return value;
				};
			const probes = {
				cpuBudget: { get: probe(COMMAND_CPUS) },
				memory: { value: probe({ total: 64 * 2 ** 30, available: 0 }) },
				memoryPressure: { value: probe(STALLED) },
			};
			Object.defineProperty(thisHost, full, { ...probes[full], configurable: true });
			const out = await run(dir, { XDG_STATE_HOME: state, QUEST_GATE_LEASE: outer });
			expect(out.code, out.stderr).toBe(0);
			expect(out.started).toEqual(names);
			expect(out.stderr).not.toContain("a | quest gate");
			for (const name of ["b", "c"]) expect(out.stderr).toContain(`${name} | quest gate: waiting for ${reason}`);
			expect(ids(ledger)).toEqual([outer]);
		},
	);

test("every task inside a gate names it, in one scope, declaring what it reserves", async () => {
	const dir = repository({
		"quest.toml":
			task("plain", "true") +
			task("fast", "true", 'phase = "fast"') +
			task("fast-big", "true", 'phase = "fast"\nmemory = "2G"') +
			task("declared", "true", 'cpus = 12\nmemory = "20G"'),
	});
	const scope = "/slice/quest-gate-outer.scope";
	const reserved = new Set<string>();
	const envs: NodeJS.ProcessEnv[] = [];
	const inside = { QUEST_GATE_LEASE: "cmd-outer", QUEST_GATE_SCOPE: scope };
	const out = await run(dir, inside, {}, async (_command, options) => {
		const { profileKey, quick, cpus, memory, run: gated } = options!;
		gated!.admitted();
		envs.push(gated!.env);
		reserved.add(`${profileKey} ${quick} ${cpus} ${memory}`);
		return 0;
	});
	expect(out.code, out.stderr).toBe(0);
	expect(envs).toHaveLength(4);
	expect(reserved).toEqual(
		new Set([
			"task:plain false undefined undefined",
			"task:fast true undefined undefined",
			`task:fast-big true undefined ${2 * 2 ** 30}`,
			`task:declared false 12 ${20 * 2 ** 30}`,
		]),
	);
	for (const env of envs) expect(env).toMatchObject(inside);
});

/** Run a command as a task inside `enclosing`'s gate, if any, returning its status and every timer's delay. */
async function beside(enclosing: NodeJS.ProcessEnv, cancel = canceller()) {
	const state = enclosing.XDG_STATE_HOME ?? tempDir();
	const timers = spyOn(globalThis, "setTimeout");
	try {
		const code = await gate(["true"], {
			run: {
				cwd: state,
				env: {
					PATH: process.env.PATH,
					XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
					XDG_STATE_HOME: state,
					...enclosing,
				},
				cancel,
				output: () => {},
				say: () => {},
				admitted: () => ({}),
				tree: () => null,
			},
		});
		const left = ids(testLedger(undefined, state)).filter((id) => id !== enclosing.QUEST_GATE_LEASE);
		return { code, delays: timers.mock.calls.map(([, delay]) => delay), left };
	} finally {
		timers.mockRestore();
	}
}

test.if(posix)("a task inside a gate has no deadline of its own", async () => {
	const deadline = 55 * 60_000;
	expect((await beside({})).delays).toContain(deadline);
	const inside = await beside(admittedEnv());
	expect(inside).toMatchObject({ code: 0, left: [] });
	expect(inside.delays).not.toContain(deadline);
});

test.if(posix)("a task cancelled before it asks for room never waits, even inside a gate", async () => {
	thisHost.memory = () => ({ total: 64 * 2 ** 30, available: 0 });
	for (const enclosing of [{}, admittedEnv()]) {
		const cancel = canceller();
		cancel.stop("SIGTERM");
		expect(await beside(enclosing, cancel)).toMatchObject({ code: 143, left: [] });
	}
});

test.if(posix)("inside a gate, a task that keeps getting killed is noticed", async () => {
	const dir = repository({ "quest.toml": task("big", "exit 137") });
	const env = admittedEnv();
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
		// Two commands of another live process run, and a third waits.
		const external = () =>
			testLedger(undefined, undefined, {
				owner: { host: hostname(), pid: process.ppid, start: startTime(process.ppid) },
			});
		const ledger = external();
		hold(ledger);
		hold(ledger);
		queue(ledger);
		const env = { XDG_STATE_HOME: stateOf(ledger) };
		const host = await run(dir, env);
		expect(host.code, host.stderr).toBe(0);
		expect(host.stdout).toBe(`one | ${thisHost.cpuBudget / 2}\n`);
		// The gate around the run holds the CPUs its tasks share.
		const enclosing = external();
		const outer = hold(enclosing);
		const nested = await run(dir, { XDG_STATE_HOME: stateOf(enclosing), QUEST_GATE_LEASE: outer });
		expect(nested.code, nested.stderr).toBe(0);
		expect(nested.stdout).toBe(`one | ${thisHost.cpuBudget}\n`);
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
	const share = Math.floor(thisHost.cpuBudget / names.length);
	expect(out.stdout.trim().split("\n").sort()).toEqual(names.map((name) => `${name} | ${share}`));
});

test.if(posix)("only host overcommit scales a priority or inherited grant, with no surplus", async () => {
	Object.defineProperty(thisHost, "cpuBudget", { value: 16, configurable: true });
	const dir = repository({
		"quest.toml": task("plain", "echo $QUEST_WORKERS") + task("wide", "echo $QUEST_WORKERS", "cpus = 12"),
	});
	const ledger = testLedger(undefined, undefined, {
		owner: { host: hostname(), pid: process.ppid, start: startTime(process.ppid) },
	});
	const env = { XDG_STATE_HOME: stateOf(ledger) };
	hold(ledger, { cpus: 8, priority: true });
	const parent = hold(ledger, { cpus: 12 });
	const nested = await run(dir, { ...env, QUEST_GATE_LEASE: parent }, { only: ["plain"] });
	expect(nested.stdout, nested.stderr).toBe("plain | 3\n"); // 4 * 16 / (12 + 8)
	ledger.release(parent);
	const small = hold(ledger, { cpus: 4 });
	const inherited = await run(dir, { ...env, QUEST_GATE_LEASE: small }, { only: ["wide"] });
	expect(inherited.stdout, inherited.stderr).toBe("wide | 9\n"); // max(4, 12) + 8
	const priority = await run(dir, { ...env, QUEST_GATE_PRIORITY: "1" }, { only: ["wide"] });
	expect(priority.stdout, priority.stderr).toBe("wide | 8\n"); // 12 * 16 / (8 + 4 + 12)
});

test.if(posix)("a quick task and a build divide only the surplus after a declared reservation", async () => {
	const dir = repository({
		"quest.toml":
			task("a", "echo $QUEST_WORKERS") +
			task("b", "echo $QUEST_WORKERS", "cpus = 12") +
			task("c", "echo $QUEST_WORKERS", 'phase = "fast"'),
	});
	const automatic = await run(dir);
	expect(automatic.started).toEqual(["c", "b", "a"]);
	expect(automatic.stdout.trim().split("\n").sort()).toEqual(["a | 16", "b | 12", "c | 4"]);
	const snapshot = spyOn(LeaseLedger.prototype, "snapshot");
	try {
		const fixed = await run(dir, { QUEST_WORKERS: "34" });
		expect(fixed.stdout.trim().split("\n").sort()).toEqual(["a | 8", "b | 24", "c | 2"]);
		expect(snapshot).not.toHaveBeenCalled();
	} finally {
		snapshot.mockRestore();
	}
});

test.if(posix)("a declared JS suite sorts by file count and divides a caller budget by CPUs", async () => {
	const files = (name: string, count: number) =>
		Object.fromEntries(Array.from({ length: count }, (_, i) => [`packages/${name}/${i}.test.ts`, ""]));
	const dir = repository({
		...jsFiles({ "packages/big": { name: "big" }, "packages/mid": { name: "mid" } }, {}),
		...files("big", 147),
		...files("mid", 20),
		"quest.toml":
			task("mid", "echo $QUEST_WORKERS", 'workspace = "js"\nexclude_units = ["big"]') +
			task("big", "echo $QUEST_WORKERS", 'workspace = "js"\nexclude_units = ["mid"]\ncpus = 12'),
	});
	const out = await run(dir, { QUEST_WORKERS: "32" });
	expect(out.started, out.stderr).toEqual(["big (big)", "mid (mid)"]);
	expect(out.stdout.trim().split("\n").sort()).toEqual(["big | 12", "mid | 20"]);
});

test.if(posix)("the JS suite cap applies only to an automatic worker budget", async () => {
	const dir = repository({
		...jsFiles({ "packages/a": { name: "a" } }, {}),
		"quest.toml": task("unit", "echo $QUEST_WORKERS", 'workspace = "js"'),
	});
	expect((await run(dir)).stdout).toBe(`unit | ${process.platform === "linux" ? 24 : thisHost.cpuBudget}\n`);
	expect((await run(dir, { QUEST_WORKERS: "40" })).stdout).toBe("unit | 40\n");
	const declared = repository({
		...jsFiles({ "packages/a": { name: "a" } }, {}),
		"quest.toml": task("unit", "echo $QUEST_WORKERS", 'workspace = "js"\ncpus = 32'),
	});
	expect((await run(declared)).stdout).toBe("unit | 32\n");
	expect((await run(declared, { QUEST_WORKERS: "40" })).stdout).toBe("unit | 40\n");
});

test.if(posix)(
	"a 1-CPU backfilled quick JS suite does not oversubscribe QUEST_WORKERS when builds are memory-bound",
	async () => {
		const files = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`packages/small/${i}.test.ts`, ""]));
		const dir = repository({
			...jsFiles({ "packages/small": { name: "small" } }, {}),
			...files,
			"quest.toml":
				task("prepare", "true", 'phase = "fast"') +
				task("build", "true", 'memory = "20G"') +
				task("unit", "echo $QUEST_WORKERS", 'workspace = "js"\nafter = ["prepare"]'),
		});
		const ledger = testLedger();
		// Another build already runs (4 CPUs, 4 GiB), so `build` (4 CPUs, 20 GiB) is not alone and waits on memory
		// despite 28 free CPUs, while `unit (small)` (1 CPU, 1 GiB, 12 files) backfills ahead of it.
		const steady = hold(ledger, { cpus: 4, predictedBytes: 4 * 2 ** 30 });
		thisHost.memory = () => ({ total: 64 * 2 ** 30, available: 10 * 2 ** 30 });
		let releaseBuild: (() => void) | undefined;
		try {
			const out = await run(dir, { XDG_STATE_HOME: stateOf(ledger) }, {}, (command, options) => {
				if (options!.profileKey === "task:build") {
					const result = gate(command, options);
					releaseBuild = () => {
						thisHost.memory = () => ({ total: 64 * 2 ** 30, available: 64 * 2 ** 30 });
					};
					return result;
				}
				if (options!.profileKey === "task:unit:small") {
					return gate(command, options).finally(() => releaseBuild?.());
				}
				return gate(command, options);
			});
			expect(out.code, out.stderr).toBe(0);
			expect(out.started).toEqual(["prepare", "unit (small)", "build"]);
			// Backfilled beside a memory-bound waiting build: stays at its 1-CPU reservation instead of grabbing surplus workers.
			expect(out.stdout).toBe("unit    | 1\n");
		} finally {
			ledger.release(steady);
		}
	},
);

test.if(posix)(
	"a task gets no more workers than the CPUs it declares, unless the caller sets their count",
	async () => {
		const dir = repository({ "quest.toml": task("one", "echo $QUEST_WORKERS", "cpus = 1") });
		expect((await run(dir)).stdout).toBe("one | 1\n");
		expect((await run(dir, admittedEnv())).stdout).toBe("one | 1\n");
		expect((await run(dir, { QUEST_WORKERS: "40" })).stdout).toBe("one | 40\n");
		const wide = repository({ "quest.toml": task("one", "echo $QUEST_WORKERS", "cpus = 100000") });
		expect((await run(wide)).stdout).toBe(`one | ${thisHost.cpuBudget}\n`);
	},
);

test.if(posix)("each task gets its share of the workers, and all of them once it runs alone", async () => {
	const names = ["a", "b", "c"];
	const dir = repository({
		"quest.toml":
			names.map((name) => task(name, `echo $QUEST_WORKERS; ${together(name, names)}`)).join("") +
			task("alone", "echo $QUEST_WORKERS", 'after = ["a", "b", "c"]') +
			task("pinned", "echo $QUEST_WORKERS", 'after = ["alone"]\nenvironment = { QUEST_WORKERS = "2" }'),
	});
	const admitted = admittedEnv();
	const out = await run(dir, { ...admitted, QUEST_WORKERS: "12" });
	expect(out.code, out.stderr).toBe(0);
	expect(out.stdout.split("\n").sort()).toEqual(
		["", "a      | 4", "alone  | 12", "b      | 4", "c      | 4", "pinned | 2"].sort(),
	);
	const host = await run(dir, admitted, { only: ["alone"] });
	expect(host.stdout).toContain(`alone | ${thisHost.cpuBudget}\n`);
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

test.if(posix)("repeated failures are tracked except in CI, even for a task that cannot see CI", async () => {
	const dir = repository({ "quest.toml": task("a", "exit 7", "ci = false") });
	for (const [caller, tracked] of [
		[{}, true],
		[{ CI: "true" }, false],
		[{ QUEST_LAND_BASE: "main" }, false],
	] as const) {
		const env = { XDG_STATE_HOME: tempDir(), ...caller };
		await run(dir, env);
		const { code, stdout, stderr } = await run(dir, env);
		expect(code).toBe(1);
		expect((stdout + stderr).includes("failed 2 times in a row")).toBe(tracked);
	}
});

test.if(posix)(
	"an uncached task declaring memory above host capacity fails immediately without blocking siblings or probe, while a cached pass still replays",
	async () => {
		const GiB = 2 ** 30;
		const dir = repository({
			"flake.nix": "{}",
			"quest.toml":
				task("oversized", "echo ran-oversized", 'memory = "45G"\npaths = ["quest.toml"]') +
				task("sibling", "echo ran-sibling", 'paths = ["quest.toml"]'),
		});
		const state = tempDir();
		const ledger = testLedger(undefined, state);
		const runningId = hold(ledger, { cpus: 4, predictedBytes: 4 * GiB });
		thisHost.memory = () => ({ total: 32 * GiB, available: 24 * GiB });

		const out = await run(dir, { XDG_STATE_HOME: state });
		expect(out.code).toBe(1);
		expect(out.started).toEqual(["sibling"]);
		expect(out.stdout).toBe("sibling   | ran-sibling\n");
		expect(out.stderr).toContain(
			"oversized | quest: this command declares 45 GiB of memory, but this host has 32 GiB usable",
		);
		expect(out.stderr).toContain("quest: oversized failed");
		expect(out.stderr).toContain("quest: sibling passed");
		expect(ids(ledger)).toEqual([runningId]);
		expect(probe({ host: thisHost, ledger, notice: () => {} })).toMatchObject({
			ready: true,
			reason: null,
			cpu: { running: 1, queued: 0 },
		});

		// Under --fail-fast, an immediate refusal records failure before requesting an independent sibling batch.
		const fastFail = await run(
			repository({
				"quest.toml":
					task("oversized", "echo never", 'memory = "45G"') + task("independent", "echo never", 'memory = "4G"'),
			}),
			{ XDG_STATE_HOME: state },
			{ failFast: true },
		);
		expect(fastFail.code).toBe(1);
		expect(fastFail.started).toEqual([]);
		expect(fastFail.stdout).toBe("");
		expect(fastFail.stderr).toContain("oversized   | quest: this command declares 45 GiB");
		expect(fastFail.stderr).toContain("quest: 1 failed, 1 cancelled");
		expect(ids(ledger)).toEqual([runningId]);
		ledger.release(runningId);

		// A cached pass populated on a larger host still replays cleanly on a smaller host.
		const cachedDir = repository({
			"flake.nix": "{}",
			"quest.toml": task("big", "echo ran-big", 'memory = "45G"\npaths = ["quest.toml"]').replace("nix = false\n", ""),
		});
		const PATH = `${stubs().bin}${delimiter}${process.env.PATH}`;
		const cacheHome = tempDir();
		thisHost.memory = () => ({ total: 64 * GiB, available: 64 * GiB });
		const warm = await run(cachedDir, { PATH, XDG_CACHE_HOME: cacheHome }, { cache: true });
		expect(warm.code, warm.stderr).toBe(0);
		expect(warm.started).toEqual(["big"]);

		thisHost.memory = () => ({ total: 32 * GiB, available: 32 * GiB });
		const replayed = await run(cachedDir, { PATH, XDG_CACHE_HOME: cacheHome }, { cache: true });
		expect(replayed.code, replayed.stderr).toBe(0);
		expect(replayed.started).toEqual([]);
		expect(replayed.stderr).toContain("quest: big passed, cached (hit)");
	},
);
