// Confines every temporary fixture directory to one parent per test run, so nothing a run creates outlives it on
// any OS, even when a test times out, the run is signalled, or Windows holds a file open past its test.
//
// scripts/test.ts makes the run's parent and removes it when the run ends or is signalled; a bare `bun test`
// instead makes one per process in `makeTemp`, which test/state.ts removes after its last file. A bare run takes no
// signal listeners, since tests may signal their own process. Each start first removes the parents of runs that
// exited without cleaning up, such as one killed outright or an interrupted bare run.

import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Names the run's parent directory, which every test worker and the processes they start inherit. */
// Not `QUEST_`-prefixed: tests strip those from the environment their fakes see.
export const RUN_TEMP = "TEST_RUN_TEMP";

/** The owner a run parent's name records, as `quest-run-<pid>-<random>`. */
const OWNED = /^quest-run-(\d+)-[^-]+$/;

/** The codes Windows raises while another process, such as an antivirus scan or a child still exiting, holds a file. */
const TRANSIENT = new Set(["EBUSY", "EPERM", "EFAULT", "ENOTEMPTY"]);

/** How `remove` deletes a directory and waits between attempts, replaceable to test its retries. */
export interface Remover {
	rm: (dir: string) => void;
	sleep: (ms: number) => void;
	attempts: number;
}

const REMOVER: Remover = {
	rm: (dir) => rmSync(dir, { recursive: true, force: true }),
	sleep: (ms) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
	// Backing off from 50 ms, the last attempt starts about 6 s after the first.
	attempts: 8,
};

/**
 * Remove each of `dirs`, retrying a transient lock with backoff, and attempting every one before throwing what
 * could not be removed.
 */
export function remove(dirs: string[], remover: Remover = REMOVER): void {
	const failed: Error[] = [];
	for (const dir of dirs) {
		for (let attempt = 1; ; attempt++) {
			try {
				remover.rm(dir);
				break;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code ?? "";
				if (!TRANSIENT.has(code) || attempt >= remover.attempts) {
					failed.push(new Error(`cannot remove test directory ${dir}: ${error}`, { cause: error }));
					break;
				}
				remover.sleep(25 * 2 ** attempt);
			}
		}
	}
	if (failed.length === 1) throw failed[0];
	if (failed.length) throw new AggregateError(failed, `cannot remove ${failed.length} test directories`);
}

/**
 * Whether no process `pid` exists. A reused PID reads as live, which only spares a stale parent until it exits.
 * Self-contained rather than importing packages/cli/src/supervise.ts, since a preload's imports key no cached pass.
 */
function exited(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH";
	}
}

/** Remove the run parents in `parent` whose owning process has exited, leaving every live run's. */
export function sweep(parent = tmpdir()): void {
	const stale = readdirSync(parent).flatMap((name) => {
		const match = OWNED.exec(name);
		return match && exited(Number(match[1])) ? [join(parent, name)] : [];
	});
	remove(stale);
}

/** Make a run parent in `parent`, owned by this process, after sweeping those of runs that exited. */
export function create(parent = tmpdir()): string {
	sweep(parent);
	return realpathSync(mkdtempSync(join(parent, `quest-run-${process.pid}-`)));
}

/**
 * Make a run parent owned by this process and name it in the environment, so the processes it starts inherit it.
 * The returned function removes it.
 */
function own(): () => void {
	const run = create();
	process.env[RUN_TEMP] = run;
	return () => {
		if (process.env[RUN_TEMP] === run) delete process.env[RUN_TEMP];
		remove([run]);
	};
}

/** Removes the run parent this process made for itself, for a bare `bun test` without the runner's. */
let fallback: (() => void) | undefined;

/** A fresh directory under the run's parent, by its real path, that the caller removes. */
export function makeTemp(prefix: string): string {
	// A bare `bun test` has no runner to make the run's parent, so this process makes its own.
	if (!process.env[RUN_TEMP]) fallback = own();
	return realpathSync(mkdtempSync(join(process.env[RUN_TEMP]!, prefix)));
}

/**
 * Remove the run parent `makeTemp` made for this process, if any, clearing its name so a later `makeTemp` makes a
 * fresh one rather than reuse a removed one.
 */
export function releaseFallback(): void {
	const release = fallback;
	fallback = undefined;
	release?.();
}

const SIGNALS = ["SIGHUP", "SIGINT", "SIGTERM"] as const;

/**
 * The runner's setup (scripts/test.ts): makes the run's parent for its workers, and removes it when the run ends or
 * is signalled, then ends the process as the signal would have. On Linux and macOS, test/fixers.ts's signal
 * listener, registered first, kills the workers before this one removes the directory; elsewhere, or in a live run,
 * a worker may still be writing, so removal can fail loudly.
 */
export default function setup(): () => void {
	const release = own();
	const run = process.env[RUN_TEMP]!;
	const listeners = SIGNALS.map((signal) => {
		const listener = () => {
			try {
				remove([run]);
			} catch (error) {
				process.stderr.write(`${error}\n`);
			}
			setImmediate(() => process.kill(process.pid, signal));
		};
		process.once(signal, listener);
		return [signal, listener] as const;
	});
	return () => {
		for (const [signal, listener] of listeners) process.off(signal, listener);
		release();
	};
}
