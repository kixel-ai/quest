import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stubEnv, unstubAllEnvs } from "@kixel-ai/quest-test-support/stubs";
import { admit } from "../src/ci/admission";
import { CpuProfiles } from "../src/ci/cpu-profile";
import { COMMAND_CPUS, COMMAND_MEMORY, gate, type Host, LIGHT_CPUS, LIGHT_MEMORY, schedule } from "../src/ci/gate";
import type { Lease } from "../src/ci/lease-ledger";
import { MemoryProfile } from "../src/ci/memory-profile";
import { git } from "../src/sys/git";
import { canceller } from "../src/sys/interrupt";
import * as supervision from "../src/sys/supervise";
import { initRepository, onTestEnd, tempDir } from "./fixture";
import { admittedEnv, GiB, hold, lease, outermost, queue, testHost, testLedger } from "./gate-shared";

afterEach(() => unstubAllEnvs());

const small = 200 * 2 ** 20;
const realNow = performance.now.bind(performance);

function profile(cwd = tempDir(), command = ["build"], state = tempDir()) {
	const profile = new MemoryProfile({ XDG_STATE_HOME: state }, cwd, command);
	onTestEnd(async () => profile.close());
	return profile;
}

function rows(profile: MemoryProfile) {
	const db = new Database(profile.path, { readonly: true });
	try {
		return db.query("SELECT * FROM memory_profiles").all();
	} finally {
		db.close();
	}
}

test("only positive successes, SIGKILLs and failures above baseline teach the profile", () => {
	const p = profile();
	expect(p.prediction(Infinity)).toBe(0);
	for (const peak of [null, 0, -1]) p.record(peak, 0, COMMAND_MEMORY);
	for (const peak of [small, COMMAND_MEMORY]) p.record(peak, 101, COMMAND_MEMORY);
	expect(rows(p)).toEqual([]);
	p.record(small, 0, COMMAND_MEMORY);
	p.record(small, 137, COMMAND_MEMORY);
	p.record(17 * GiB, 101, COMMAND_MEMORY);
	p.record(2 * GiB, 101, LIGHT_MEMORY);
	expect(rows(p)).toMatchObject([
		{ samples_json: JSON.stringify([small, small, 17 * GiB, 2 * GiB]), sample_count: 4, p90_bytes: 17 * GiB },
	]);
	expect(p.prediction(8 * GiB)).toBe(8 * GiB);
});

test("nearest-rank p90 over the last twenty samples in arrival order", () => {
	const p = profile();
	const values = Array.from({ length: 50 }, (_, i) => ((i * 17) % 53) + 1);
	for (const [i, peak] of values.entries()) {
		p.record(peak, 0, COMMAND_MEMORY);
		const window = values.slice(Math.max(0, i - 19), i + 1);
		const rank = window.find(
			(candidate) => window.filter((n) => n <= candidate).length === Math.ceil((window.length * 9) / 10),
		)!;
		expect(rows(p)).toMatchObject([
			{ samples_json: JSON.stringify(window), sample_count: window.length, p90_bytes: rank },
		]);
	}
});

test("only the digest of the unwrapped argv and the origin slug identify a standalone command", () => {
	const cwd = initRepository(tempDir());
	git(cwd, ["remote", "add", "origin", "https://name:private@example.org/owner/project.git"]);
	const command = ["build", "--secret=private"];
	const p = profile(cwd, ["nice", "-n", "10", ...command]);
	p.record(7 * GiB, 0, COMMAND_MEMORY);
	expect(basename(p.path)).toBe(`profiles-v1-${hostname()}.sqlite`);
	expect(rows(p)).toMatchObject([
		{ repo_key: "owner/project", command_key: createHash("sha256").update(JSON.stringify(command)).digest("hex") },
	]);
	expect(JSON.stringify(rows(p))).not.toContain("private");
});

test("a corrupt profile is set aside independently of live leases", () => {
	const p = profile();
	writeFileSync(p.path, "bad database".repeat(100));
	const warn = spyOn(process.stderr, "write").mockImplementation(() => true);
	try {
		p.record(GiB, 0, COMMAND_MEMORY);
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("damaged memory profiles"));
		expect(readdirSync(dirname(p.path)).some((name) => name.endsWith(".corrupt"))).toBe(true);
		expect(rows(p)).toMatchObject([{ p90_bytes: GiB }]);
	} finally {
		warn.mockRestore();
	}
});

const unshare = ["--user", "--map-root-user", "--pid", "--fork", "--mount-proc"];
const pidNamespaceAvailable =
	process.platform === "linux" &&
	spawnSync("unshare", [...unshare, process.execPath, "-e", 'require("node:fs").readFileSync("/proc/1/stat")'])
		.status === 0;
test.if(pidNamespaceAvailable)("another PID namespace sees the same warm profile and its own ledger", () => {
	const state = tempDir();
	const cwd = tempDir();
	const p = profile(cwd, ["build"], state);
	p.record(8 * GiB, 0, COMMAND_MEMORY);
	const module = fileURLToPath(new URL("../src/ci/", import.meta.url));
	const script = `
			import { MemoryProfile } from ${JSON.stringify(join(module, "memory-profile.ts"))};
			import { LeaseLedger } from ${JSON.stringify(join(module, "lease-ledger.ts"))};
			const p = new MemoryProfile(process.env, ${JSON.stringify(cwd)}, ["build"]);
			console.log(JSON.stringify([new LeaseLedger().path,p.path,p.prediction(Infinity)]));
			p.close();`;
	const child = spawnSync("unshare", [...unshare, process.execPath, "-e", script], {
		encoding: "utf8",
		env: { ...process.env, XDG_STATE_HOME: state },
	});
	expect(child.status, child.stderr).toBe(0);
	const [ledger, path, prediction] = JSON.parse(child.stdout);
	expect(ledger).not.toBe(testLedger(undefined, state).path);
	expect([path, prediction]).toEqual([p.path, Math.ceil(8 * GiB * 1.1)]);
});

/** Feed the supervisor's measurements into the real admission and persistence paths. */
function measured(host: Host = testHost({ available: COMMAND_MEMORY }), caller: NodeJS.ProcessEnv = { CI: "true" }) {
	const state = tempDir();
	const ledger = testLedger(undefined, state);
	const env = { XDG_STATE_HOME: state, XDG_CONFIG_HOME: tempDir(), ...caller };
	const notices: string[] = [];
	const outcome = {
		peak: null as number | null,
		cpus: null as number | null,
		workers: undefined as number | undefined,
		exit: 0,
		cancel: false,
		expire: false,
		/** Whether the command ran gates of its own, which hide its peaks from the profiles. */
		nested: false,
		/** How far the clock moves while it runs. */
		lasts: 0,
	};
	let passed = 0;
	const clock = spyOn(performance, "now").mockImplementation(() => realNow() + passed);
	const scope = spyOn(supervision, "scopeUnit").mockReturnValue(join(state, "test.scope"));
	const monitor = spyOn(supervision, "supervise").mockImplementation(async (_cmd, _env, { signal }, options) => {
		if (outcome.expire && !signal.aborted)
			await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
		passed += outcome.lasts;
		options!.onMetrics?.({
			...supervision.NO_METRICS,
			peakCpus: outcome.nested ? null : outcome.cpus,
			peakRssBytes: outcome.nested ? null : outcome.peak,
			observedPeakCpus: outcome.cpus,
			observedPeakRssBytes: outcome.peak,
			nestedChildren: outcome.nested,
		});
		return outcome.exit;
	});
	onTestEnd(async () => {
		clock.mockRestore();
		monitor.mockRestore();
		scope.mockRestore();
	});
	const run = async (
		cwd: string,
		options: { profileKey?: string; quick?: boolean; memory?: number; cpus?: number } = {},
		command = ["build"],
	) => {
		const cancel = canceller();
		let held: Lease | undefined;
		const code = await gate(command, {
			host,
			...options,
			run: {
				env,
				cwd,
				cancel,
				output: () => {},
				say: (message) => notices.push(message),
				tree: () => null,
				admitted: () => {
					held = ledger.leases()[0];
					if (outcome.cancel) cancel.stop("SIGTERM");
					return outcome.workers === undefined ? {} : { QUEST_WORKERS: String(outcome.workers) };
				},
			},
		});
		expect(code).toBe(outcome.cancel ? 143 : outcome.exit);
		return held;
	};
	/** Moves the clock without anything running. */
	const wait = (ms: number) => {
		passed += ms;
	};
	return { run, outcome, state, notices, wait };
}

test("a fresh linked worktree reserves its sibling's peak even when only the solo floor is free", async () => {
	const cwd = initRepository(tempDir());
	git(cwd, ["commit", "--allow-empty", "-m", "base"]);
	const sibling = tempDir();
	git(cwd, ["worktree", "add", "--detach", sibling]);
	const { run, outcome, state } = measured();
	outcome.peak = 17 * GiB;
	outcome.exit = 101;
	expect(await run(cwd)).toMatchObject({ predictedBytes: COMMAND_MEMORY });
	outcome.peak = null;
	outcome.exit = 0;
	expect(await run(sibling)).toMatchObject({
		cpus: COMMAND_CPUS,
		predictedBytes: Math.ceil(17 * GiB * 1.1),
		light: false,
	});
	expect(rows(profile(cwd, ["build"], state))).toMatchObject([
		{ repo_key: realpathSync(join(cwd, ".git")), sample_count: 1 },
	]);
	for (const memory of [LIGHT_MEMORY, 24 * GiB])
		expect(await run(sibling, { memory })).toMatchObject({ predictedBytes: memory, light: memory === LIGHT_MEMORY });
});

test("learning never grants light CPUs or backfill and takes backfill away from an oversized quick task", async () => {
	const { run, outcome, state } = measured();
	const cwd = tempDir();
	const p = profile(cwd, ["build"], state);
	p.record(700 * 2 ** 20, 0, COMMAND_MEMORY);
	const ordinary = { cpus: COMMAND_CPUS, predictedBytes: COMMAND_MEMORY, light: false };
	expect(await run(cwd)).toMatchObject(ordinary);
	for (let i = 0; i < 20; i++) p.record(small, 0, COMMAND_MEMORY);
	expect(await run(cwd)).toMatchObject(ordinary);
	const quick = { quick: true, profileKey: "task:test:a" };
	outcome.peak = 2 * GiB;
	expect(await run(cwd, quick)).toMatchObject({ cpus: LIGHT_CPUS, predictedBytes: LIGHT_MEMORY, light: true });
	outcome.peak = null;
	expect(await run(cwd, quick)).toMatchObject({
		cpus: LIGHT_CPUS,
		predictedBytes: Math.ceil(2 * GiB * 1.1),
		light: false,
	});
	expect(await run(cwd, { ...quick, profileKey: "task:test:b" })).toMatchObject({
		predictedBytes: LIGHT_MEMORY,
		light: true,
	});
	expect(await run(cwd, { ...quick, memory: LIGHT_MEMORY })).toMatchObject({
		predictedBytes: LIGHT_MEMORY,
		light: true,
	});
});

test("external cancellation and nested standalone gates never teach a profile", async () => {
	const { run, outcome, state } = measured();
	outcome.peak = 17 * GiB;
	outcome.cancel = true;
	const cwd = tempDir();
	await run(cwd, { profileKey: "task:test" });
	for (const [key, value] of Object.entries(admittedEnv(state))) stubEnv(key, value);
	stubEnv("QUEST_RUN_TASK", "test");
	expect(await gate(["eslint", "."], { host: testHost() })).toBe(0);
	expect(rows(profile(cwd, ["build"], state))).toEqual([]);
});

test("a wrapper whose nested gates void its peak keeps its default reservation", async () => {
	const { run, outcome, state } = measured();
	const cwd = tempDir();
	const wrapper = ["just", "test"];
	outcome.peak = null; // What the supervisor reports once it saw a nested gate.
	for (let i = 0; i < 2; i++) expect(await run(cwd, {}, wrapper)).toMatchObject({ predictedBytes: COMMAND_MEMORY });
	expect(rows(profile(cwd, wrapper, state))).toEqual([]);
});

test("profile read and write failures leave the reservation and exit status intact", async () => {
	const { run, outcome, state, notices } = measured();
	const cwd = tempDir();
	const p = profile(cwd, ["build"], state);
	p.record(GiB, 0, COMMAND_MEMORY);
	const db = new Database(p.path);
	try {
		db.run("UPDATE memory_profiles SET p90_bytes = 'invalid', samples_json = 'invalid'");
	} finally {
		db.close();
	}
	outcome.exit = 137;
	outcome.peak = GiB;
	expect(await run(cwd)).toMatchObject({ predictedBytes: COMMAND_MEMORY });
	expect(notices).toEqual([
		expect.stringContaining("invalid memory profile peak"),
		expect.stringContaining("cannot profile memory"),
	]);
});

test("standalone gates learn successes and actual deadlines, even below baseline", async () => {
	const { state, outcome } = measured();
	outermost();
	stubEnv("XDG_STATE_HOME", state);
	stubEnv("CI", "true");
	const command = ["build"];
	const [repo, key] = profile(process.cwd(), command, state).key;
	const cpu = new CpuProfiles({ XDG_STATE_HOME: state }, repo);
	onTestEnd(async () => cpu.close());
	outcome.cpus = 1;
	expect(await gate(command, { host: testHost() })).toBe(0);
	expect(cpu.prediction(key)).toBe(1);
	outcome.cpus = 2;
	outcome.exit = 124;
	expect(await gate(command, { host: testHost() })).toBe(124);
	expect(cpu.prediction(key)).toBe(1);
	outcome.expire = true;
	expect(await gate(command, { host: testHost(), timeout: 0 })).toBe(124);
	expect(cpu.prediction(key)).toBe(2);
});

test("CPU learning respects declarations, default floors and the separate light backfill ceiling", async () => {
	const { run, outcome } = measured();
	const cwd = tempDir();
	outcome.cpus = 2;
	expect(await run(cwd, { quick: true })).toMatchObject({ cpus: 1, light: true });
	expect(await run(cwd, { quick: true })).toMatchObject({ cpus: 2, light: true });
	expect(await run(cwd, { quick: true, cpus: 2 })).toMatchObject({ cpus: 2, light: false });
	expect(await run(cwd)).toMatchObject({ cpus: 4, light: false });
	outcome.cpus = 3;
	await run(cwd);
	expect(await run(cwd, { memory: LIGHT_MEMORY })).toMatchObject({ cpus: 3, light: false });
	outcome.cpus = 44;
	await run(cwd, { cpus: 1 });
	expect(await run(cwd)).toMatchObject({ cpus: 4, light: false });
	expect(await run(cwd)).toMatchObject({ cpus: 8, light: false });
	expect(await run(cwd, { quick: true, cpus: 1 })).toMatchObject({ cpus: 1, light: true });
});

test("surplus workers below a learned grant and cancelled runs cannot inflate it", async () => {
	const { run, outcome } = measured();
	const cwd = tempDir();
	outcome.cpus = 6;
	outcome.workers = COMMAND_CPUS;
	await run(cwd);
	outcome.cpus = 8;
	outcome.workers = 5;
	expect(await run(cwd)).toMatchObject({ cpus: 6 });
	outcome.cancel = true;
	outcome.workers = 1;
	expect(await run(cwd)).toMatchObject({ cpus: 6 });
	outcome.cancel = false;
	expect(await run(cwd)).toMatchObject({ cpus: 6 });
	expect(await run(cwd)).toMatchObject({ cpus: 8 });
});

test.each([
	[32, 12],
	[128, 44],
])("overlapping builds on %i CPUs block gates and agent admission before PSI rises", async (budget, peak) => {
	const host = testHost({ commands: budget / COMMAND_CPUS, cpu: { avg10: 0, avg60: 0 } });
	const { run, outcome } = measured(host);
	const cwd = tempDir();
	outcome.cpus = peak;
	const cold = (await run(cwd))!;
	const warm = (await run(cwd))!;
	expect(cold.cpus).toBe(COMMAND_CPUS);
	expect(warm.cpus).toBe(peak);
	const replay = async (cpus: number) => {
		const ledger = testLedger();
		for (let i = 0; i < Math.floor(budget / peak); i++) hold(ledger, { cpus });
		const own = lease(100, { cpus });
		const { wait } = schedule(host, ledger.leases(), own, ledger.now());
		queue(ledger, { cpus });
		const agent = await admit({ host, ledger, notice: () => {} }, new AbortController().signal, { tryOnly: true });
		return [wait?.reason, Boolean(agent)];
	};
	expect(await replay(cold.cpus)).toEqual([undefined, true]);
	expect(await replay(warm.cpus)).toEqual(["queue", false]);
});

/** A 64 GiB host with 32 CPUs and nobody's CI, where a run lasts long enough to judge. */
function advised(host: Host = testHost({ commands: 8 }), caller: NodeJS.ProcessEnv = {}) {
	const each = measured(host, caller);
	Object.assign(each.outcome, { peak: small, cpus: 1, lasts: 5_000 });
	return { ...each, cwd: tempDir() };
}

/** Have this process be a person's or agent's own outermost `quest gate` in `state`, returning what it prints. */
function standalone(state: string): string[] {
	outermost();
	stubEnv("XDG_STATE_HOME", state);
	stubEnv("XDG_CONFIG_HOME", tempDir());
	for (const name of ["CI", "GITHUB_ACTIONS", "GITHUB_EVENT_NAME", "QUEST_GATE_CONTEXT", "QUEST_LAND_BASE"])
		stubEnv(name, undefined);
	const lines: string[] = [];
	const stderr = spyOn(process.stderr, "write").mockImplementation((text) => lines.push(String(text)) > 0);
	onTestEnd(async () => stderr.mockRestore());
	return lines;
}

const big = { memory: 32 * GiB, cpus: 16 };

test("a standalone command that declares far more than it ever used is told to omit both once three runs agree", async () => {
	const { outcome, state } = advised();
	const lines = standalone(state);
	const host = testHost({ commands: 8 });
	const run = (options: object) => gate(["build"], { host, ...options });
	for (let i = 0; i < 2; i++) expect(await run({ memory: big.memory })).toBe(0);
	expect(lines).toEqual([]);
	outcome.peak = small / 2;
	expect(await run(big)).toBe(0);
	expect(lines).toEqual([
		"quest gate: this command reserved 32 GiB of memory and 16 CPUs but its processes peaked at 100 MiB (at most 200 MiB in its " +
			"last 3 runs) and 1 CPU. Omit --memory and --cpus to let Quest learn what it needs, unless a cold run needs more.\n",
	]);
});

test("one run is enough to call CPUs oversized, and names only them", async () => {
	const { run, notices, cwd } = advised();
	await run(cwd, big);
	expect(notices).toEqual([
		"quest gate: this command reserved 16 CPUs but its processes peaked at 1 CPU. Lower cpus in quest.toml toward what the task's " +
			"heaviest run needs. cpus also sets its QUEST_WORKERS.",
	]);
});

test("a quest.toml task is told to lower what it declares, never to omit it", async () => {
	const { run, notices, cwd } = advised();
	for (let i = 0; i < 3; i++) await run(cwd, { memory: big.memory });
	await run(cwd, big);
	expect(notices).toHaveLength(2);
	expect(notices[0]).toEndWith("Lower memory in quest.toml toward what the task's heaviest run needs.");
	expect(notices[1]).toContain("Lower memory and cpus in quest.toml");
	expect(notices.join()).not.toMatch(/omit/i);
});

test("a cold build keeps its warm runs quiet long after p90 forgot it", async () => {
	const { run, outcome, notices, cwd, state } = advised();
	outcome.peak = 11 * GiB;
	await run(cwd, { memory: big.memory });
	outcome.peak = small;
	for (let i = 0; i < 19; i++) await run(cwd, { memory: big.memory });
	expect(profile(cwd, ["build"], state).prediction(Infinity)).toBeLessThan(GiB);
	expect(notices).toEqual([]);
	// The twentieth warm run pushes it out of the window.
	await run(cwd, { memory: big.memory });
	expect(notices).toHaveLength(1);
});

test("a wrapper of nested gates is judged by its whole tree at once, and teaches no profile", async () => {
	const { run, outcome, state, notices, cwd } = advised();
	outcome.nested = true;
	await run(cwd, big);
	expect(notices.splice(0)).toEqual([
		"quest gate: this command reserved 32 GiB of memory and 16 CPUs but its processes peaked at 200 MiB and 1 CPU. Lower memory and " +
			"cpus in quest.toml toward what the task's heaviest run needs; its nested gates can reserve their own, and a cold " +
			"run may need more. cpus also sets its QUEST_WORKERS.",
	]);
	const lines = standalone(state);
	expect(await gate(["build"], { host: testHost({ commands: 8 }), ...big })).toBe(0);
	expect(lines).toEqual([
		"quest gate: this command reserved 32 GiB of memory and 16 CPUs but its processes peaked at 200 MiB and 1 CPU. Trim --memory and " +
			"--cpus toward what the whole command needs; its nested gates can reserve their own, and a cold run may need more.\n",
	]);
	for (const at of [cwd, process.cwd()])
		expect(profile(at, ["build"], state).recorded()).toEqual({ maxPeakBytes: 0, sampleCount: 0 });
});

test("a profile that cannot open leaves one run to judge both by", async () => {
	const { run, notices, cwd, state } = advised();
	mkdirSync(profile(cwd, ["build"], state).path, { recursive: true });
	await run(cwd, big);
	expect(notices.at(-1)).toContain(
		"reserved 32 GiB of memory and 16 CPUs but its processes peaked at 200 MiB and 1 CPU.",
	);
});

test("only the time the command itself ran counts toward one long enough to judge", async () => {
	const host = testHost({ commands: 8, available: 0 });
	const { run, outcome, notices, cwd, wait } = advised(host);
	outcome.lasts = 4_000;
	const push = notices.push.bind(notices);
	notices.push = (...lines) => {
		if (host.available === 0) {
			wait(60_000);
			host.available = Infinity;
		}
		return push(...lines);
	};
	await run(cwd, big);
	expect(notices).toEqual([expect.stringContaining("waiting for free memory")]);
	outcome.lasts = 5_000;
	await run(cwd, big);
	expect(notices.at(-1)).toContain("reserved 16 CPUs");
});

test("what the host cut a declaration to is judged, not the declaration", async () => {
	const { run, outcome, notices, cwd } = advised(testHost({ commands: 2 }));
	outcome.nested = true;
	Object.assign(outcome, { peak: 22 * GiB, cpus: 3 });
	await run(cwd, { memory: 1024 * GiB, cpus: 512 });
	expect(notices.splice(0)).toEqual([
		expect.stringContaining("but the host has 64 GiB"),
		expect.stringContaining("but the host has 8"),
	]);
	Object.assign(outcome, { peak: 21 * GiB, cpus: 2 });
	await run(cwd, { memory: 1024 * GiB, cpus: 512 });
	expect(notices.at(-1)).toContain(
		"reserved 64 GiB of memory and 8 CPUs but its processes peaked at 21 GiB and 2 CPUs",
	);
});

test("fewer workers than it reserved excuse a task's CPUs", async () => {
	const { run, outcome, notices, cwd } = advised();
	outcome.workers = 15;
	await run(cwd, big);
	expect(notices).toEqual([]);
	outcome.workers = 16;
	await run(cwd, big);
	expect(notices).toHaveLength(1);
});

test.each([
	["at the defaults", { memory: COMMAND_MEMORY, cpus: COMMAND_CPUS }, {}],
	["under three times the peaks", big, { peak: 11 * GiB, cpus: 6 }],
	["with nothing declared", {}, {}],
	["with nothing measured", big, { peak: null, cpus: null }],
	["after a failure", big, { exit: 1 }],
	["after a cancellation", big, { cancel: true }],
	["for under five seconds", big, { lasts: 4_000 }],
])("a command that ran %s hears nothing about its size", async (_, declared, change) => {
	for (const nested of [false, true]) {
		const { run, outcome, notices, cwd } = advised();
		Object.assign(outcome, { nested }, change);
		for (let i = 0; i < 3; i++) await run(cwd, declared);
		// Three failures in a row earn a notice of their own.
		expect(notices.filter((line) => line.includes("reserved"))).toEqual([]);
	}
});

test.each([{ CI: "true" }, { QUEST_GATE_CONTEXT: "land" }, { QUEST_UNITS: "a" }])(
	"nobody is advised with %o",
	async (caller) => {
		const { run, notices, cwd } = advised(undefined, caller);
		for (let i = 0; i < 3; i++) await run(cwd, big);
		expect(notices).toEqual([]);
	},
);

test("neither a nested gate nor one past its deadline says it was oversized", async () => {
	const { outcome, state } = advised();
	const lines = standalone(state);
	const host = testHost({ commands: 8 });
	outcome.expire = true;
	expect(await gate(["build"], { host, ...big, timeout: 0 })).toBe(124);
	outcome.expire = false;
	for (const [name, value] of Object.entries(admittedEnv(state))) stubEnv(name, value);
	expect(await gate(["build"], { host, ...big })).toBe(0);
	expect(lines).toEqual([]);
});
