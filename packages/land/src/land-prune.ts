import type { Removal } from "./land-watch";
import { lstatSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { basename, join } from "node:path";

/** How long a finished log stays, so a person can still read what a recent comment cites. */
export const LOG_RETENTION = 7 * 24 * 3_600_000;

/** Every log the watcher writes to its state directory's top level, by whole name. */
const LOG = /^removal-\d+-[0-9TZ]+\.log$/;
function inUse(state: string, names: string[]): Set<string> {
	const used = new Set<string>();
	for (const name of names) {
		if (!/^recovery-\d+\.json$/.test(name)) continue;
		const record = JSON.parse(readFileSync(join(state, name), "utf8")) as Removal;
		if (record.failure && record.taken === undefined) used.add(basename(record.log));
	}
	return used;
}

/**
 * Delete the land daemons' logs in `state` that no record reads and that were last written over
 * `LOG_RETENTION` before `now`. Returns the names deleted. Failing to prune, such as on an unreadable record, warns and deletes
 * nothing, so it never blocks the queue.
 */
export function pruneLogs(state: string, now: number, warn: (message: string) => void): string[] {
	try {
		return prune(state, now);
	} catch (error) {
		warn(`quest land: pruning logs failed: ${error instanceof Error ? error.message : String(error)}`);
		return [];
	}
}

function prune(state: string, now: number): string[] {
	const names = readdirSync(state);
	const used = inUse(state, names);
	const pruned: string[] = [];
	for (const name of names) {
		if (!LOG.test(name) || used.has(name)) continue;
		const stat = lstatSync(join(state, name));
		if (!stat.isFile() || now - stat.mtimeMs < LOG_RETENTION) continue;
		unlinkSync(join(state, name));
		pruned.push(name);
	}
	return pruned;
}
