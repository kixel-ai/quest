import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, unlinkSync, utimesSync } from "node:fs";
import { basename, join } from "node:path";
import { alive } from "@kixel-ai/quest-cli/sys/program";
import { DRAFT } from "./land-daemon";
import { git } from "./land-git";
import type { Removal } from "./land-watch";

/** How long a finished log stays, so a person can still read what a recent comment cites. */
export const LOG_RETENTION = 7 * 24 * 3_600_000;

/** Every log the watcher writes to its state directory's top level, by whole name. */
const LOG = /^removal-\d+-[0-9TZ]+\.log$/;
/** The records the watcher keeps for one pull request, by its number. */
const RECORD = /^(?:(?:recovery|retry)-(\d+)|(?:carry|generated)-(\d+)-[0-9a-f]{40})\.json$/;

/** Whether a removal's recovery, notice, or announcement is still to finish. */
const unfinished = (record: Removal): boolean =>
	record.failure !== undefined && (record.taken === undefined || record.announcement !== undefined);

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

/**
 * Delete the records in `state` of each pull request `isOpen` says is closed, once last written over
 * {@link LOG_RETENTION} before `now`. An open one's stay however old, since its next pick still answers for the heads
 * they carry, and it is asked about again only after another retention. A record whose recovery is unfinished stays too.
 * Returns the names deleted; failing warns and leaves the rest, so it never blocks the queue.
 */
export async function pruneRecords(
	state: string,
	now: number,
	isOpen: (number: number) => Promise<boolean>,
	warn: (message: string) => void,
	stop?: AbortSignal,
): Promise<string[]> {
	const pruned: string[] = [];
	try {
		const aged = new Map<number, string[]>();
		for (const name of readdirSync(state)) {
			const match = RECORD.exec(name);
			if (!match) continue;
			const path = join(state, name);
			const stat = lstatSync(path);
			if (!stat.isFile() || now - stat.mtimeMs < LOG_RETENTION) continue;
			if (name.startsWith("recovery-") && unfinished(JSON.parse(readFileSync(path, "utf8")) as Removal)) continue;
			const number = Number(match[1] ?? match[2]);
			aged.set(number, [...(aged.get(number) ?? []), name]);
		}
		for (const [number, names] of aged) {
			stop?.throwIfAborted();
			const open = await isOpen(number);
			stop?.throwIfAborted();
			for (const name of names) {
				if (open) utimesSync(join(state, name), now / 1000, now / 1000);
				else {
					unlinkSync(join(state, name));
					pruned.push(name);
				}
			}
		}
	} catch (error) {
		stop?.throwIfAborted();
		warn(`quest land: pruning records failed: ${error instanceof Error ? error.message : String(error)}`);
	}
	return pruned;
}

/**
 * Remove what a daemon of `state` left mid-step: generator and replay checkouts, half-written state files, and the
 * filing index of a dead process. Only the holder of `state`'s lock may call it, at its start and its end.
 */
export function reapTransient(state: string, expired = () => false): void {
	const names = readdirSync(state);
	for (const name of names) {
		if (expired()) return;
		if (/^(?:generate|quest-regenerate)-/.test(name) || DRAFT.test(name))
			rmSync(join(state, name), { recursive: true, force: true });
	}
	if (expired()) return;
	const repository = join(state, "repository.git");
	if (!existsSync(repository)) return;
	// A replay's checkout was registered as a worktree.
	if (names.some((name) => name.startsWith("quest-regenerate-"))) git(repository, ["worktree", "prune"]);
	for (const name of readdirSync(repository)) {
		if (expired()) return;
		const pid = Number(/^quest-land-file-(\d+)\.index(?:\.lock)?$/.exec(name)?.[1]);
		if (pid && (pid === process.pid || !alive(pid))) rmSync(join(repository, name), { force: true });
	}
}
