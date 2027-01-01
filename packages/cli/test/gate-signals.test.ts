// How signals reach a gated command's processes, whoever owns them, and what stops with it.

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { stubEnv, unstubAllEnvs } from "@kixel-ai/quest-test-support/stubs";
import { reap } from "../src/sys/groups";
import * as interrupt from "../src/sys/interrupt";
import {
	CgroupMonitor,
	NO_METRICS,
	parseCpuUsage,
	parseMemoryPeak,
	type SuperviseMetrics,
	type SuperviseOptions,
	scopeUnit,
	supervise,
} from "../src/sys/supervise";
import { INTERRUPTS, onTerminal, onTestEnd, pipeReceipt, signalled, tempDir } from "./fixture";
import {
	admittedEnv,
	bin,
	cancellation,
	config,
	descendant,
	GiB,
	ids,
	just,
	phase,
	quote,
	type Run,
	stopped,
	testLedger,
	until,
} from "./gate-shared";

afterEach(() => unstubAllEnvs());

test("parses cgroup v2 CPU and peak memory counters", () => {
	expect(parseCpuUsage("usage_usec 123456\nuser_usec 120000\n")).toBe(123456);
	expect(parseCpuUsage("user_usec 120000\n")).toBeUndefined();
	expect(parseMemoryPeak("987654\n")).toBe(987654);
	expect(parseMemoryPeak("not-a-counter\n")).toBeUndefined();
});

/** A scope of `resident` GiB, half a GiB of swap, and file cache that counts for nothing. */
function fakeScope(group: string, cpu: number, resident: number) {
	mkdirSync(group);
	writeFileSync(join(group, "cpu.stat"), `usage_usec ${cpu}\n`);
	writeFileSync(join(group, "memory.peak"), String((resident + 12.5) * GiB));
	writeFileSync(join(group, "memory.current"), String((resident + 12.5) * GiB));
	writeFileSync(join(group, "memory.stat"), `active_file ${10 * GiB}\ninactive_file ${2.5 * GiB}\n`);
	writeFileSync(join(group, "memory.swap.current"), String(GiB / 2));
}

test("keeps a scope's own peak without file cache, including swap, after its collection", () => {
	const unit = join(tempDir(), `quest-gate-${randomUUID()}.scope`);
	fakeScope(unit, 2_500, 1);
	const monitor = new CgroupMonitor(unit);
	monitor.start();
	rmSync(unit, { recursive: true });
	expect(monitor.finish()).toEqual({
		cpuMs: 3,
		peakCpus: 1,
		peakMemBytes: 13.5 * GiB,
		peakRssBytes: 1.5 * GiB,
		observedPeakCpus: 1,
		observedPeakRssBytes: 1.5 * GiB,
		nestedChildren: false,
	});
});

test.each([false, true])(
	"a full CPU window counts nested scopes, but is learned only without them (nested %s)",
	(nested) => {
		const unit = join(tempDir(), "test.scope");
		fakeScope(unit, 500, 1);
		let now = 0;
		const clock = spyOn(performance, "now").mockImplementation(() => now);
		try {
			const monitor = new CgroupMonitor(unit);
			monitor.start();
			now = 5000;
			writeFileSync(join(unit, "cpu.stat"), "usage_usec 60000501\n");
			if (nested) fakeScope(join(dirname(unit), "test-child.scope"), 20_000_000, 1);
			expect(monitor.finish()).toMatchObject({
				peakCpus: nested ? null : 13,
				observedPeakCpus: nested ? 17 : 13,
				nestedChildren: nested,
			});
		} finally {
			clock.mockRestore();
		}
	},
);

test("nested scopes that take turns add up to one CPU window after each has gone", () => {
	const unit = join(tempDir(), "test.scope");
	fakeScope(unit, 0, 1);
	let now = 0;
	const clock = spyOn(performance, "now").mockImplementation(() => now);
	try {
		const monitor = new CgroupMonitor(unit);
		monitor.start();
		for (const name of ["a", "b"]) {
			const child = join(dirname(unit), `test-${name}.scope`);
			fakeScope(child, 10_000_000, 1);
			now += 2500;
			monitor.start();
			rmSync(child, { recursive: true });
		}
		expect(monitor.finish()).toMatchObject({ peakCpus: null, observedPeakCpus: 4, cpuMs: 20_000 });
	} finally {
		clock.mockRestore();
	}
});

test("a nested scope counts toward usage and logs, but voids the peak a profile would learn", () => {
	const unit = join(tempDir(), `quest-gate-${randomUUID()}.scope`);
	const nested = unit.replace(/\.scope$/, "-nested.scope");
	fakeScope(unit, 2_500, 1);
	fakeScope(nested, 1_250, 2);
	const usage: number[] = [];
	const monitor = new CgroupMonitor(unit, (bytes) => usage.push(bytes));
	monitor.start();
	writeFileSync(join(unit, "cpu.stat"), "usage_usec 3000\n");
	writeFileSync(join(unit, "memory.peak"), String(14 * GiB));
	// Even though the nested gate is gone by the last poll.
	rmSync(nested, { recursive: true });
	expect(monitor.finish()).toEqual({
		cpuMs: 4,
		peakCpus: null,
		peakMemBytes: 28 * GiB,
		peakRssBytes: null,
		observedPeakCpus: 1,
		observedPeakRssBytes: 4 * GiB,
		nestedChildren: true,
	});
	expect(usage).toEqual([4 * GiB]);
});

test("never adds non-simultaneous lifetime peaks and remembers nesting between polls", () => {
	const unit = join(tempDir(), "quest-gate-a.scope");
	fakeScope(unit, 1000, 1);
	const monitor = new CgroupMonitor(unit);
	const marker = monitor.marker()!;
	monitor.start();
	mkdirSync(join(marker, "nested"));
	expect(monitor.finish()).toMatchObject({ peakRssBytes: null, peakCpus: null, nestedChildren: true });
	expect(existsSync(marker)).toBe(false);

	const other = new CgroupMonitor(unit);
	const nested = unit.replace(/\.scope$/, "-b.scope");
	fakeScope(nested, 1000, 1);
	for (const group of [unit, nested]) writeFileSync(join(group, "memory.peak"), String(20 * GiB));
	other.start();
	expect(other.finish().peakMemBytes).toBe(27 * GiB);
});

test("does not retain a poller for a scope without delegated controllers", () => {
	const unit = join(tempDir(), `quest-gate-${randomUUID()}.scope`);
	mkdirSync(unit);
	const monitor = new CgroupMonitor(unit);
	monitor.start();
	monitor.finish();
	expect(monitor.finish()).toEqual(NO_METRICS);
});

/** What `supervise` reports of `command`, which must exit 7. */
async function measuredRun(command: string[], options: SuperviseOptions = {}) {
	let metrics: SuperviseMetrics | undefined;
	const onMetrics = (value: SuperviseMetrics) => {
		metrics = value;
	};
	expect(await supervise(command, process.env, cancellation().cancel, { ...options, onMetrics })).toBe(7);
	return metrics;
}

test("only a Windows job measures a process tree without a Linux scope", async () => {
	const metrics = await measuredRun([process.execPath, "-e", "process.exit(7)"]);
	if (process.platform !== "win32") expect(metrics).toEqual(NO_METRICS);
	else {
		const peak = metrics!.peakRssBytes;
		expect(peak).toBeGreaterThan(0);
		expect(metrics).toEqual({ ...NO_METRICS, peakRssBytes: peak, observedPeakRssBytes: peak });
	}
});

const unit = scopeUnit();
test.if(process.platform === "win32" || unit !== undefined)(
	"a real nested gate leaves the command around it without a peak to learn",
	async () => {
		const module = fileURLToPath(new URL("../src/sys/supervise.ts", import.meta.url));
		const script = `
			const { supervise, scopeUnit } = await import(${JSON.stringify(module)});
			const never = new AbortController().signal;
			process.exit(await supervise([process.execPath, "-e", "await Bun.sleep(1500); process.exit(7)"],
				process.env, { signal: never, kill: never }, { nested: true, unit: scopeUnit() }));`;
		const metrics = await measuredRun([process.execPath, "-e", script], { unit });
		expect(metrics).toMatchObject({ peakRssBytes: null, peakCpus: null, nestedChildren: true });
		if (process.platform === "win32") expect(metrics?.observedPeakRssBytes).toBeNull();
		else expect(metrics?.observedPeakRssBytes).toBeGreaterThan(0);
		// The same command without a nested gate does have one.
		const plain = [process.execPath, "-e", "await Bun.sleep(1500); process.exit(7)"];
		const alone = await measuredRun(plain, { unit: scopeUnit() });
		expect(alone?.peakRssBytes).toBeGreaterThan(0);
		expect(alone).toMatchObject({ observedPeakRssBytes: alone!.peakRssBytes, nestedChildren: false });
	},
);

const supervised =
	(options: () => SuperviseOptions): Run =>
	(command, env, cancel) =>
		supervise(command, env, cancel, options());

const owners: [string, Run][] =
	process.platform === "win32"
		? []
		: [
				["a process group", supervised(() => ({}))],
				["a nested process group", supervised(() => ({ nested: true }))],
				...(process.platform === "linux"
					? [["a systemd scope", supervised(() => ({ unit: scopeUnit()! }))] as [string, Run]]
					: []),
			];

// Match the descendant check in scripts/release/gate-check.sh, well before the suite's wall limit.
const TEARDOWN = 10_000;

function state(pid: number): string {
	const ps = spawnSync("ps", ["-o", "pid,ppid,pgid,stat,comm", "-p", String(pid)], { encoding: "utf8" });
	return `PID ${pid}\n${ps.error?.message ?? (ps.stdout.trim() || "gone")}`;
}

async function expectStopped(pid: number) {
	const deadline = performance.now() + TEARDOWN;
	while (!stopped(pid)) {
		if (performance.now() >= deadline) throw new Error(`stopped() still sees ${state(pid)}`);
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

/** Bound both waits separately. A surviving sleep can keep supervise itself waiting for pipe EOF. */
async function expectReaped(run: Run) {
	const { command, pid } = descendant(tempDir(), "exit 7");
	const { cancel, kill } = cancellation();
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const status = await new Promise<number>((resolve, reject) => {
			timer = setTimeout(() => {
				try {
					reject(new Error(`supervise did not finish with descendant ${state(pid())}`));
				} catch {
					reject(new Error("supervise did not finish or report a descendant PID"));
				}
			}, TEARDOWN);
			run(command, process.env, cancel).then(resolve, reject);
		});
		clearTimeout(timer);
		expect(status).toBe(7);
		await expectStopped(pid());
	} catch (error) {
		kill.abort();
		// The supervisor may have stopped following cancellation before waiting for EOF.
		try {
			const child = pid();
			if (child > 1 && !stopped(child)) process.kill(child, "SIGKILL");
		} catch {} // Missing PID file or already gone.
		throw error;
	} finally {
		clearTimeout(timer);
	}
}

describe.each(owners)("an owner using %s", (_name, run) => {
	test("keeps the exact exit status and stops descendants left behind", async () => {
		await expectReaped(run);
	});

	test("hands the command its environment and arguments, and reports a missing one as a shell would", async () => {
		const env = { ...process.env, GIVEN: "yes" };
		const command = ["/bin/sh", "-c", '[ "$GIVEN $1" = "yes \\$HOME %n" ]', "sh", "$HOME %n"];
		expect(await run(command, env, cancellation().cancel)).toBe(0);
		expect(await run([join(tempDir(), "missing")], process.env, cancellation().cancel)).toBe(127);
	});

	test("a command cancelled before it starts still stops", async () => {
		const { stop, cancel } = cancellation();
		stop.abort("SIGHUP");
		expect(await run(["sleep", "1000"], process.env, cancel)).toBe(128 + constants.signals.SIGHUP);
	});

	test("cancelling stops a grandchild", async () => {
		const dir = tempDir();
		const ready = join(dir, "ready");
		const started = pipeReceipt(ready);
		const { command, pid } = descendant(dir, `: > ${JSON.stringify(ready)}; wait`);
		const { stop, cancel } = cancellation();
		const result = run(command, process.env, cancel);
		await started;
		stop.abort("SIGTERM");
		expect(await result).toBe(128 + constants.signals.SIGTERM);
		await expectStopped(pid());
	});

	for (const name of ["SIGTERM", "SIGHUP"] as const)
		test(`${name} reaches a phase under Just, a trapping Bash, and GNU time`, async () => {
			const dir = tempDir();
			const leaf = signalled(dir, ["SIGTERM", "SIGHUP"], 200);
			const { stop, cancel } = cancellation();
			const result = run(phase(dir, leaf.script), process.env, cancel);
			const pid = Number(await leaf.ready);
			stop.abort(name);
			// The leaf runs until signalled, so a gate that left it running never returns.
			expect(await result).toBe(128 + constants.signals[name]);
			expect(leaf.log()).toEqual([name]);
			// It finished its cleanup, though its wrappers exited at once.
			expect(existsSync(leaf.done)).toBe(true);
			await expectStopped(pid);
		});

	test("a second signal kills a phase still cleaning up", async () => {
		const dir = tempDir();
		const leaf = signalled(dir, ["SIGTERM"]);
		const receipt = pipeReceipt(leaf.received);
		const { stop, kill, cancel } = cancellation();
		const result = run(phase(dir, leaf.script), process.env, cancel);
		const pid = Number(await leaf.ready);
		stop.abort("SIGTERM");
		expect(await receipt).toBe("SIGTERM\n");
		kill.abort();
		// Signalled, whether Just exited on the first signal or the second killed it.
		expect(await result).toBeGreaterThan(128);
		await expectStopped(pid);
	});

	for (const name of ["SIGTERM", "SIGHUP"] as const)
		test(`delivers ${name} once to a command under a nested gate, without killing it`, async () => {
			const dir = tempDir();
			const leaf = signalled(dir, [name], 200);
			const { stop, cancel } = cancellation();
			const env = { ...process.env, ...admittedEnv() };
			// Just also forwards SIGTERM to its own child, the nested gate, on top of the owner's.
			const nested = [process.execPath, config, bin, "gate", process.execPath, leaf.script].map(quote).join(" ");
			const result = run(just(dir, nested), env, cancel);
			await leaf.ready;
			stop.abort(name);
			expect(await result).toBe(128 + constants.signals[name]);
			expect(leaf.log()).toEqual([name]);
			// The leaf finished its own cleanup: neither gate killed it.
			expect(existsSync(leaf.done)).toBe(true);
		});

	test("killing stops a command that ignores the request", async () => {
		const dir = tempDir();
		const ready = join(dir, "ready");
		const started = pipeReceipt(ready);
		const pid = join(dir, "descendant");
		// The descendant must inherit the ignored signal so TERM cannot make wait return.
		const command = ["/bin/sh", "-c", `trap '' TERM; sleep 1000 & echo $! > ${quote(pid)}; : > ${quote(ready)}; wait`];
		const { stop, kill, cancel } = cancellation();
		const result = run(command, process.env, cancel);
		await started;
		stop.abort("SIGTERM");
		kill.abort();
		expect(await result).not.toBe(0);
		const descendantPid = Number(readFileSync(pid, "utf8"));
		await expectStopped(descendantPid);
	});
});

test.if(process.platform === "darwin")("reaps a pipe holder missed by ps and the first group kill", async () => {
	// Model a fork racing both the snapshot and signal delivery. All later signals reach the real group.
	const snapshot = spyOn(interrupt, "processes").mockReturnValue([]);
	const signal = spyOn(interrupt, "signalGroup").mockReturnValueOnce(true);
	try {
		await expectReaped(
			supervised(() => ({
				output(stdout, stderr) {
					stdout.resume();
					stderr.resume();
				},
			})),
		);
		expect(snapshot).toHaveBeenCalled();
		expect(signal.mock.calls.filter(([, name]) => name === "SIGKILL").length).toBeGreaterThanOrEqual(2);
	} finally {
		signal.mockRestore();
		snapshot.mockRestore();
	}
});

/**
 * Just, as a recipe like `[script("quest", "gate", "--", "bash")]` has it, runs an outermost gate
 * that owns `command` through a process group, as on macOS or Linux without a systemd user
 * manager: a Bun script that follows its own signals as `quest gate` does, short of admission, and
 * prints the number of signals it has handled. Just leads a process group of its own,
 * as under a terminal or a CI runner.
 */
function outermostUnderJust(dir: string, command: string[]) {
	const script = join(dir, "outermost.ts");
	const pid = join(dir, "gate");
	const owner = fileURLToPath(new URL("../src/sys/supervise.ts", import.meta.url));
	const interrupt = fileURLToPath(new URL("../src/sys/interrupt.ts", import.meta.url));
	writeFileSync(
		script,
		`import { writeFileSync, writeSync } from "node:fs";
		import { supervise } from ${JSON.stringify(owner)};
		import { cancelled, interrupts } from ${JSON.stringify(interrupt)};
		const cancel = interrupts();
		let handled = 0;
		for (const name of ["SIGINT", "SIGTERM", "SIGHUP"])
			process.on(name, () => writeSync(1, ++handled + "\\n"));
		writeFileSync(${JSON.stringify(pid)}, String(process.pid));
		const status = await supervise(${JSON.stringify(command)}, process.env, cancel);
		cancel.close();
		process.exit(cancel.signal.aborted ? cancelled(cancel.signal) : status);`,
	);
	const env = { ...process.env };
	delete env.QUEST_GATE_LEASE;
	const [file, ...args] = just(dir, [process.execPath, config, script].map(quote).join(" "));
	const child = spawn(file, args, { env, stdio: ["inherit", "pipe", "inherit"], detached: true });
	const lines = createInterface({ input: child.stdout });
	const receipts = lines[Symbol.asyncIterator]();
	onTestEnd(async () => lines.close());
	return {
		/** Signal Just alone, which forwards SIGTERM to the gate. */
		just: (name: NodeJS.Signals) => process.kill(child.pid!, name),
		/** Signal the gate alone. */
		gate: (name: NodeJS.Signals) => process.kill(Number(readFileSync(pid, "utf8")), name),
		/** Signal Just's whole process group, which holds the gate too. */
		group: (name: NodeJS.Signals) => process.kill(-child.pid!, name),
		/** Resolves once the gate has handled its nth signal. */
		handled: async (n: number) => expect(await receipts.next()).toMatchObject({ value: String(n), done: false }),
		exited: once(child, "exit"),
	};
}

describe.skipIf(process.platform === "win32")("an outermost gate owning a process group under Just", () => {
	test("takes Just's copy of a SIGTERM it already handled as the same cancellation", async () => {
		const dir = tempDir();
		const leaf = signalled(dir, ["SIGTERM"], 200);
		const run = outermostUnderJust(dir, [process.execPath, leaf.script]);
		await leaf.ready;
		// A SIGTERM to Just's process group reaches the gate directly and again through Just, whose
		// copy may come only after the gate handled the first.
		run.gate("SIGTERM");
		await run.handled(1);
		run.just("SIGTERM");
		await run.handled(2);
		await run.exited;
		expect(leaf.log()).toEqual(["SIGTERM"]);
		// The leaf finished its own cleanup: the gate did not take Just's copy as a second signal.
		expect(existsSync(leaf.done)).toBe(true);
	});

	test("a SIGTERM beyond Just's copy kills a command still cleaning up", async () => {
		const dir = tempDir();
		const leaf = signalled(dir, ["SIGTERM"]);
		const run = outermostUnderJust(dir, [process.execPath, leaf.script]);
		const pid = Number(await leaf.ready);
		run.gate("SIGTERM");
		await run.handled(1);
		run.just("SIGTERM");
		await run.handled(2);
		run.gate("SIGTERM");
		await run.exited;
		await expectStopped(pid);
	});

	test("a repeated SIGINT, which Just does not forward, kills a command still cleaning up", async () => {
		const dir = tempDir();
		const leaf = signalled(dir, ["SIGINT"]);
		const run = outermostUnderJust(dir, [process.execPath, leaf.script]);
		const pid = Number(await leaf.ready);
		run.group("SIGINT");
		await run.handled(1);
		run.group("SIGINT");
		await run.exited;
		await expectStopped(pid);
	});
});

/** Leaves this process a user bus that fails every call. */
function brokenBus() {
	const bin = tempDir();
	writeFileSync(join(bin, "systemctl"), "#!/bin/sh\nexit 1\n");
	chmodSync(join(bin, "systemctl"), 0o755);
	stubEnv("PATH", `${bin}:${process.env.PATH}`);
}

describe.if(process.platform === "linux")("a systemd scope", () => {
	test("a missing bus disables a new scope but preserves the enclosing scope for later gates", async () => {
		brokenBus();
		const enclosing = unit!;
		const env = { ...process.env, QUEST_GATE_SCOPE: enclosing };
		expect(scopeUnit(env)).toBeUndefined();
		const check = ["/bin/sh", "-c", '[ "$QUEST_GATE_SCOPE" = "$1" ]', "sh", enclosing];
		expect(await supervise(check, env, cancellation().cancel, { nested: true })).toBe(0);
	});

	test("also stops a descendant that left its process group", async () => {
		const { command, pid } = descendant(tempDir(), "exit 3", { leave: true });
		const unit = scopeUnit()!;
		// Its teardown never asks the user bus, which a busy host may leave unanswered.
		brokenBus();
		expect(await supervise(command, process.env, cancellation().cancel, { unit })).toBe(3);
		expect(stopped(pid())).toBe(true);
	});

	test("also stops the scopes of nested gates its command left running", async () => {
		const dir = tempDir();
		const ready = join(dir, "ready");
		spawnSync("mkfifo", [ready]);
		const leaf = join(dir, "leaf.sh");
		writeFileSync(leaf, `echo $$ > ${quote(ready)}; exec sleep 1000`);
		const gate = [process.execPath, config, bin, "gate"];
		const inner = [...gate, ...gate, "/bin/sh", leaf].map(quote).join(" ");
		const pid = join(dir, "pid");
		const script = `${inner} & read -r pid < ${quote(ready)}; echo $pid > ${quote(pid)}; exit 3`;
		const command = ["/bin/sh", "-c", script];
		const unit = scopeUnit()!;
		const env = { ...process.env, ...admittedEnv() };
		expect(await supervise(command, env, cancellation().cancel, { unit })).toBe(3);
		expect(stopped(Number(readFileSync(pid, "utf8")))).toBe(true);
	});

	test.each([
		["exit 7", "exited with status 7"],
		["kill -KILL $$", "was killed by SIGKILL"],
	])("that cannot be confirmed stopped after `%s` fails naming that end", async (script, ended) => {
		const unit = join(tempDir(), "missing", basename(scopeUnit()!));
		const result = supervise(["/bin/sh", "-c", script], process.env, cancellation().cancel, { unit });
		await expect(result).rejects.toThrow(new RegExp(`^cannot confirm that .*; the command itself ${ended}$`));
	});

	test("outlives a killed gate only until the next one reads the ledger", async () => {
		const state = tempDir();
		const ready = join(state, "ready");
		const started = pipeReceipt(ready);
		const env: NodeJS.ProcessEnv = { ...process.env, XDG_STATE_HOME: state };
		delete env.QUEST_GATE_LEASE;
		const command = ["/bin/sh", "-c", `echo $$ > ${quote(ready)}; exec sleep 1000`];
		const child = spawn(process.execPath, [config, bin, "gate", ...command], { env, stdio: "inherit" });
		const pid = Number(await started);
		child.kill("SIGKILL");
		await once(child, "exit");
		expect(stopped(pid)).toBe(false);
		// The lease alone tells the reader where the scope is.
		brokenBus();
		const ledger = testLedger(undefined, state);
		ledger.leases();
		await expectStopped(pid);
		await until(() => ids(ledger).length === 0);
	});
});

test.skipIf(process.platform === "win32")(
	"killing a command also kills the session a nested gate gave its own",
	async () => {
		const leaf = signalled(tempDir(), ["SIGTERM"]);
		const { kill, cancel } = cancellation();
		const env = { ...process.env, ...admittedEnv() };
		const result = supervise([process.execPath, config, bin, "gate", process.execPath, leaf.script], env, cancel);
		const pid = Number(await leaf.ready);
		kill.abort();
		expect(await result).toBe(128 + constants.signals.SIGKILL);
		await expectStopped(pid);
		expect(leaf.log()).toEqual([]);
		reap(pid); // Already gone, which is fine.
	},
);

describe.skipIf(process.platform === "win32")("a process group", () => {
	test("delivers SIGINT once to a command under a nested gate", async () => {
		const leaf = signalled(tempDir(), ["SIGINT"], 200);
		const { stop, cancel } = cancellation();
		const env = { ...process.env, ...admittedEnv() };
		const result = supervise([process.execPath, bin, "gate", process.execPath, leaf.script], env, cancel);
		await leaf.ready;
		stop.abort("SIGINT");
		expect(await result).toBe(128 + constants.signals.SIGINT);
		expect(leaf.log()).toEqual(["SIGINT"]);
	});

	test("drains captured output even when a setsid daemon inherits both pipes", async () => {
		const file = join(tempDir(), "pid");
		const script = `
			const child = require("node:child_process").spawn("sleep", ["1000"], { detached: true, stdio: "inherit" });
			require("node:fs").writeFileSync(${quote(file)}, String(child.pid));
			child.unref();
			console.log("complete");
			process.exitCode = 7;`;
		let output = "";
		try {
			const status = await supervise([process.execPath, "-e", script], process.env, cancellation().cancel, {
				output(stdout, stderr) {
					stdout.on("data", (chunk) => {
						output += chunk;
					});
					stderr.resume();
				},
			});
			expect(status).toBe(7);
			expect(output).toBe("complete\n");
		} finally {
			if (existsSync(file)) process.kill(Number(readFileSync(file, "utf8")), "SIGKILL");
		}
	});

	test.each(["SIGTERM", "SIGINT"] as const)(
		"delivers %s to a foreground job in another process group",
		async (name) => {
			const dir = tempDir();
			const leaf = signalled(dir, [name], 0);
			const { stop, cancel } = cancellation();
			// A job-control shell keeps the job in its session but gives it a separate group.
			const script = `import {dlopen} from "bun:ffi";
			const libc = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6",
				{ setpgid: { args: ["i32", "i32"], returns: "i32" } });
			if (libc.symbols.setpgid(0, 0) !== 0) throw new Error("setpgid failed");
			await import(${quote(leaf.script)});`;
			const job = join(dir, "job.ts");
			writeFileSync(job, script);
			const result = supervise(
				["/bin/sh", "-c", `${quote(process.execPath)} ${quote(job)}; exit $?`],
				process.env,
				cancel,
			);
			await leaf.ready;
			stop.abort(name);
			await result;
			expect(leaf.log()).toEqual([name]);
		},
	);

	test("leaves a descendant that started its own session", async () => {
		const { command, pid } = descendant(tempDir(), "exit 3", { leave: true });
		expect(await supervise(command, process.env, cancellation().cancel)).toBe(3);
		try {
			expect(stopped(pid())).toBe(false);
		} finally {
			process.kill(pid(), "SIGKILL");
		}
	});
});

test.if(process.platform === "linux")("a terminal Ctrl-C reaches the gated command once", async () => {
	const child = join(tempDir(), "child.js");
	writeFileSync(child, INTERRUPTS);
	const result = await onTerminal([process.execPath, bin, "gate", process.execPath, child], "\x03", {
		...process.env,
		...admittedEnv(),
	});
	expect(result.output).toContain("interrupts=1");
	expect(result.code).toBe(128 + constants.signals.SIGINT);
});

test.skipIf(process.platform === "win32")("a Ctrl-C lets the group finish, but not a job that ignores it", async () => {
	const dir = tempDir();
	const ready = join(dir, "ready");
	const started = pipeReceipt(ready);
	// A shell starts its `&` jobs ignoring SIGINT; the trap gives every shell one status for it.
	const command = ["/bin/sh", "-c", `trap "exit 5" INT; sleep 1000 & echo $! > ${quote(ready)}; wait`];
	const { stop, cancel } = cancellation();
	const result = supervise(command, process.env, cancel, { grace: 100 });
	const pid = Number(await started);
	stop.abort("SIGINT");
	expect(await result).toBe(5);
	await expectStopped(pid);
});
