// Confines every temporary fixture directory to one parent per test run, so nothing a run creates outlives it on
// any OS, even when a test times out, the run is signalled, or Windows holds a file open past its test.
//
// scripts/test.ts makes the run's parent and removes it when the run ends or is signalled; a bare `bun test`
// makes one per process in test/state.ts instead. Each start first removes the parents of runs that exited
// without cleaning up, such as one killed outright.

import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";

import { alive, startTime } from "../packages/cli/src/supervise";

/** Names the run's parent directory, which every test worker and the processes they start inherit. */
// Not `QUEST_`-prefixed: tests strip those from the environment their fakes see.
export const RUN_TEMP = "TEST_RUN_TEMP";

/** The owner a run parent's name records, as `quest-run-<pid>-[<start>-]<random>`. */
const OWNED = /^quest-run-(\d+)-(?:(\d+)-)?[^-]+$/;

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

/** Remove the run parents in `parent` whose owning process has exited, leaving every live run's. */
export function sweep(parent = tmpdir()): void {
	const stale = readdirSync(parent).flatMap((name) => {
		const match = OWNED.exec(name);
		if (!match) return [];
		return alive({ host: hostname(), pid: Number(match[1]), start: match[2] }) ? [] : [join(parent, name)];
	});
	remove(stale);
}

/** Make a run parent in `parent`, owned by this process, after sweeping those of runs that exited. */
export function create(parent = tmpdir()): string {
	sweep(parent);
	const start = startTime(process.pid);
	return realpathSync(
		mkdtempSync(join(parent, `quest-run-${process.pid}-${start === undefined ? "" : `${start}-`}`)),
	);
}

/** A fresh directory under the run's parent, by its real path, that the caller removes. */
export function makeTemp(prefix: string): string {
	const run = process.env[RUN_TEMP];
	if (!run) throw new Error(`${RUN_TEMP} is unset: scripts/test.ts or test/state.ts sets it`);
	return realpathSync(mkdtempSync(join(run, prefix)));
}

/** The runner's setup (scripts/test.ts): makes the run's parent for its workers, and removes it when the run ends or is signalled. */
export default function setup(): () => void {
	const run = create();
	// Set before the workers start, so they and everything they spawn inherit it.
	process.env[RUN_TEMP] = run;
	// Registered after test/fixers.ts's, whose listener first kills the workers that could still write here.
	for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"] as const)
		process.once(signal, () => {
			try {
				remove([run]);
			} catch (error) {
				process.stderr.write(`${error}\n`);
			}
			// Raised again once this listener is gone, the signal ends the run as it would have without it.
			setImmediate(() => process.kill(process.pid, signal));
		});
	return () => remove([run]);
}
