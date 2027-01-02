// A clone can drop a merged PR's log once no continuing review can reach it.

import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { git } from "../sys/git";
import { acquire, Busy, unlock } from "../sys/state-io";
import { parseState, sessionPath } from "./state";
import { type PostedOn, type PullState, pullKey, samePull } from "./types";
import { digest, record } from "./values";

// Two weeks for older binaries sharing this clone to finish with formats v3 cannot resume (#3106).
const LEGACY_MS = 14 * 24 * 60 * 60 * 1000;

interface Saved {
	heads: string[];
	id?: string;
	continuedFrom?: string;
	pull?: PostedOn;
	last?: string;
	legacy?: boolean;
	pins?: { head: string; pull: PostedOn }[];
}

/** Verify the PR against the filename, in either of the store's two namespaces. */
function owned(common: string, path: string, pull: PostedOn) {
	return (
		/^[\w-]+\/[\w.-]+$/.test(pull.repository) &&
		[false, true].some((own) => path === sessionPath(common, pullKey(pull), own))
	);
}

/** Before #3103 pins named only a SHA. Take ownership evidence from a snapshot's floor or a log's own rounds,
 * never from arbitrary SHAs mentioned in the file (base, merge base, findings, or a different PR's history). */
function legacyPins(common: string, path: string, value: unknown) {
	const current = path.replace(/(?:\.v2)?\.json$/, ".v3.json");
	return (Array.isArray(value) ? value : [value]).flatMap((item) => {
		const row = record(item);
		const round = row?.kind === "round" || row?.kind === "stamp";
		const entry = record(round ? row.round : row?.floor);
		const head = entry?.head;
		const at = record(round ? row.pull : entry?.pull);
		const repository = at?.repository;
		const number = at?.number;
		if (
			typeof head !== "string" ||
			typeof repository !== "string" ||
			typeof number !== "number" ||
			!Number.isSafeInteger(number) ||
			number < 1
		)
			return [];
		const pull = { repository, number };
		if (!owned(common, current, pull)) return [];
		const pins = [{ head, pull }];
		// Snapshot rounds name no PR of their own. After a replacement they could belong to its predecessor.
		if (!round && row?.continuedFrom === undefined && Array.isArray(row?.sessions)) {
			for (const session of row.sessions) {
				const saved = record(session);
				const posted = record(saved?.posted);
				if (posted && (posted.repository !== repository || posted.number !== number)) continue;
				const rounds = Array.isArray(saved?.rounds) ? saved.rounds : [];
				for (const review of [...rounds, saved?.last]) {
					const sha = record(review)?.head;
					if (typeof sha === "string") pins.push({ head: sha, pull });
				}
			}
		}
		return pins;
	});
}

/** Only the store's exact filenames are candidates. Checkpoints and unknown formats still protect their heads. */
function read(common: string, name: string, path: string): Saved {
	const text = readFileSync(path, "utf8");
	const legacy =
		/^[0-9a-f]{16}(?:\.v2)?\.json(?:\.last)?$/.test(name) && Date.now() - statSync(path).mtimeMs > LEGACY_MS;
	const mentioned = () => text.match(/\b[0-9a-f]{40}(?:[0-9a-f]{24})?\b/g) ?? [];
	try {
		const value: unknown = JSON.parse(text);
		if (legacy) return { heads: mentioned(), legacy, pins: legacyPins(common, path, value) };
		if (/^[0-9a-f]{16}\.v3\.json\.last$/.test(name))
			return { heads: [], last: typeof value === "string" ? value : undefined };
		const { sessions, floor, records, continuedFrom } = parseState(value);
		const heads = [floor.head, ...sessions.map(({ last }) => last.head)];
		if (!/^[0-9a-f]{16}\.v3\.json$/.test(name)) return { heads };
		const pull = floor.pull;
		return {
			heads,
			id: digest(JSON.stringify(records)),
			continuedFrom,
			pull: pull && owned(common, path, pull) ? pull : undefined,
		};
	} catch {
		return { heads: mentioned(), legacy };
	}
}

/** sessionBranch can key a checkout by its local name or by branch.<local>.merge, even without a tracking ref. */
function liveBranches(root: string, common: string) {
	const branches = new Set(git(root, ["for-each-ref", "--format=%(refname:strip=2)", "refs/heads/"]).split("\n"));
	const paths = new Map<string, boolean>();
	const add = (branch: string) => {
		for (const own of [false, true]) paths.set(`${sessionPath(common, branch, own)}.last`, own);
	};
	for (const branch of branches) add(branch);
	const merges = git(root, ["config", "-z", "--get-regexp", "^branch\\..*\\.merge$"]);
	for (const entry of merges.split("\0")) {
		const match = /^branch\.(.+)\.merge\nrefs\/heads\/(.+)$/.exec(entry);
		if (match && branches.has(match[1]!)) add(match[2]!);
	}
	return paths;
}

// A .last pointer is written under the branch's lock, not a lock of its own.
const lockOf = (path: string) => `${path.replace(/\.last$/, "")}.lock`;

function tryLock(lock: string) {
	try {
		return acquire(lock, "saved review cleanup");
	} catch (error) {
		// acquire refuses to wait for another host's lock. Leave that owner alone too.
		if (error instanceof Busy || existsSync(lock)) return undefined;
		throw error;
	}
}

/** A crashed review can leave its lock behind. Let the store reclaim it before deciding the log is busy. */
function available(path: string) {
	const lock = lockOf(path);
	if (!existsSync(lock)) return true;
	const token = tryLock(lock);
	if (!token) return false;
	unlock(lock, token);
	return true;
}

/**
 * Plan once assuming every candidate merged, then again under lock with the actual answers. In either case the
 * retained files determine which heads a next round would diff against, including each session's own last head.
 */
export function expiryPlan(root: string, common: string, eligible: (path: string, file: Saved) => boolean = available) {
	const dir = join(common, "quest", "review");
	const files = new Map<string, Saved>();
	const remove = new Map<string, Saved>();
	const heads = new Set<string>();
	const owners = new Map<string, PostedOn | null>();
	if (!existsSync(dir)) return { remove, heads, owners };
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (!entry.isFile()) continue;
		const path = join(dir, entry.name);
		try {
			files.set(path, read(common, entry.name, path));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	const live = [...files.values()].some((file) => file.last) ? liveBranches(root, common) : new Map<string, boolean>();
	const stale = new Map<string, string>();
	const protectedPaths = new Set<string>();
	for (const [path, file] of files) {
		if (!file.last) continue;
		const own = live.get(path);
		if (own !== undefined) protectedPaths.add(sessionPath(common, file.last, own));
		else if (eligible(path, file)) stale.set(path, file.last);
		// A locked branch can still be using either namespace. Its digest alone doesn't say which.
		else for (const own of [false, true]) protectedPaths.add(sessionPath(common, file.last, own));
	}

	const byDigest = new Map<string, string[]>();
	const keep = new Set<string>();
	for (const [path, file] of files) {
		if (file.id) {
			const paths = byDigest.get(file.id) ?? [];
			paths.push(path);
			byDigest.set(file.id, paths);
		}
		if ((file.pull || file.legacy) && !protectedPaths.has(path) && eligible(path, file)) remove.set(path, file);
		else if (file.continuedFrom) keep.add(file.continuedFrom);
	}
	// Iterating a Set visits newly added predecessors, once each, including across a chain of merged PRs.
	for (const id of keep) {
		for (const path of byDigest.get(id) ?? []) {
			remove.delete(path);
			const parent = files.get(path)!.continuedFrom;
			if (parent) keep.add(parent);
		}
	}
	for (const [path, key] of stale) {
		if ([false, true].some((own) => remove.has(sessionPath(common, key, own)))) remove.set(path, files.get(path)!);
	}
	for (const [path, file] of files) {
		// A checkpoint and finding list belong to the same locked PR as their log.
		const log = path.replace(/\.v3\.(?:seats\.json|shown)$/, ".v3.json");
		if (log !== path && remove.get(log)?.pull) remove.set(path, file);
		if (!remove.has(path)) {
			for (const head of file.heads) heads.add(head);
			continue;
		}
		for (const { head, pull } of file.pins ?? []) {
			const prior = owners.get(head);
			owners.set(head, prior === undefined || (prior && samePull(prior, pull)) ? pull : null);
		}
	}
	return { remove, heads, owners };
}

/** Never wait for a review, or hold any lock over a forge call. A writer also locks the PR it continues. */
export function expire(root: string, common: string, candidates: Map<string, Saved>, states: Map<string, PullState>) {
	const locks = new Map<string, string>();
	try {
		for (const [path, { pull, legacy, last }] of candidates) {
			if (pull ? states.get(pullKey(pull)) !== "MERGED" : !legacy && !last) continue;
			const lock = lockOf(path);
			if (locks.has(lock)) continue;
			const token = tryLock(lock);
			if (token) locks.set(lock, token);
		}
		// A review may have saved a new log or a pointer while we asked the forge. Rebuild the graph with every
		// changed, newly arrived or busy file as a root, after taking all the locks needed for the deletions.
		const plan = expiryPlan(root, common, (path, file) => {
			if (file.pull && states.get(pullKey(file.pull)) !== "MERGED") return false;
			const before = candidates.get(path);
			return locks.has(lockOf(path)) && before !== undefined && before.id === file.id && before.last === file.last;
		});
		for (const path of plan.remove.keys()) unlinkSync(path);
		return plan;
	} finally {
		for (const [lock, token] of locks) unlock(lock, token);
	}
}
