// Stops the Quest scopes a test run leaves running. A scope outlives the process that started it,
// so a test that fails or times out before stopping one, a supervisor a test kills, or a run
// signalled mid-test (a cancelled `quest gate` signals every process in the run) would leave it.
// Every process the run starts, child CLIs and their scopes included, inherits the run's marker in
// its environment, so the sweep finds a scope by what runs in it rather than by who started it.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";

import { alive, startTime, stopScope } from "../src/sys/supervise";

/** Names the test run a process belongs to, as its main process's `<pid>:<start time>`. */
export const RUN = "QUEST_TEST_RUN";

/** Whether the test run `run` names has exited. */
function dead(run: string): boolean {
	const match = /^(\d+):(\d+)$/.exec(run);
	if (!match) throw new Error(`malformed ${RUN}: ${run}`);
	return !alive({ host: hostname(), pid: Number(match[1]), start: match[2] });
}

/**
 * The run `pid` belongs to, or undefined for a process outside every run, already gone, or hiding
 * its environment, as a setuid program another session runs does; no test runs one.
 */
function runOf(pid: number): string | undefined {
	try {
		const environ = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
		return environ.find((entry) => entry.startsWith(`${RUN}=`))?.slice(RUN.length + 1);
	} catch (error) {
		if (["ENOENT", "ESRCH", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
		throw error;
	}
}

/** The processes in cgroup `group`, or none once it is gone. */
function members(group: string): number[] {
	try {
		return readFileSync(join(group, "cgroup.procs"), "utf8").trim().split("\n").filter(Boolean).map(Number);
	} catch (error) {
		if (["ENOENT", "ENODEV"].includes((error as NodeJS.ErrnoException).code ?? "")) return [];
		throw error;
	}
}

/**
 * The cgroup directories of the Quest scopes holding a process of run `own` or of a run that has exited, but
 * never one holding this process, such as the gate's scope around `just test`.
 */
function strays(own?: string): string[] {
	const self = readFileSync("/proc/self/cgroup", "utf8")
		.split("\n")
		.find((line) => line.startsWith("0::"))!
		.slice(3);
	const show = execFileSync("systemctl", ["--user", "show", "--property=ControlGroup", "quest-*.scope"], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	const found: string[] = [];
	for (const entry of show.split("\n\n")) {
		const group = /^ControlGroup=(.+)$/m.exec(entry)?.[1];
		if (!group || self === group || self.startsWith(`${group}/`)) continue;
		const unit = join("/sys/fs/cgroup", group);
		const runs = members(unit).map(runOf);
		if (runs.some((run) => run !== undefined && (run === own || dead(run)))) found.push(unit);
	}
	return found;
}

/** Stop every scope a run that exited left running, and those of run `own`; one that cannot be stopped spares no other. */
export async function sweep(own?: string): Promise<void> {
	const failed: unknown[] = [];
	for (const unit of strays(own))
		try {
			await stopScope(unit);
		} catch (error) {
			failed.push(error);
		}
	if (failed.length) throw new AggregateError(failed, `cannot stop ${failed.length} test scopes: ${failed.join("; ")}`);
}

/** Whether a user manager answers; without one, no test can start a scope, and none was left. */
function managed(): boolean {
	try {
		execFileSync("systemctl", ["--user", "show", "--property=Version", "--value"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

/** The runner's setup (scripts/test.ts): marks the run, clears what dead runs left, and stops this run's scopes when it ends. */
export default async function setup(): Promise<(() => Promise<void>) | undefined> {
	if (process.platform !== "linux") return undefined;
	const own = `${process.pid}:${startTime(process.pid)}`;
	// Set before the workers start, so they and everything they spawn inherit it.
	process.env[RUN] = own;
	// Such as in a container: the tests that start scopes fail there on their own, and the rest still run.
	if (!managed()) return undefined;
	// A run killed outright, such as by SIGKILL, never reached its teardown.
	await sweep();
	// A signalled run never reaches its teardown either.
	for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"] as const) {
		process.once(signal, async () => {
			try {
				await sweep(own);
			} catch (error) {
				process.stderr.write(`${error}\n`);
			}
			// Raised again once this listener is gone, the signal ends the run as it would have without it.
			setImmediate(() => process.kill(process.pid, signal));
		});
	}
	return () => sweep(own);
}
