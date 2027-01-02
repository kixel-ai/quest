// A clone can drop a retired PR's log once no continuing review can reach it.

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { git } from "../sys/git";
import { acquire, Busy, unlock } from "../sys/state-io";
import { CLOCK } from "./missing";
import { parseRecords, sessionPath } from "./state";
import { type PostedOn, pullKey, samePull, seatKey } from "./types";

// Two weeks for older binaries sharing this clone to finish with obsolete layouts (#3106).
export const LEGACY_MS = 14 * 24 * 60 * 60 * 1000;

interface Saved {
	heads: string[];
	parent?: string;
	pull?: PostedOn;
	targets?: string[];
	legacy?: boolean;
}

/** Track only the floor, the preceding PR and heads a seat may resume. Do not replay findings or outcomes. */
function metadata(common: string, path: string, own: boolean, value: unknown, aged: boolean): Saved {
	let pull: PostedOn | undefined;
	let parent: PostedOn | undefined;
	let floor: string | undefined;
	let branch: string | undefined;
	const seats = new Map<string, string>();
	const records = parseRecords(value);
	for (const row of records) {
		if (row.kind === "posted" || row.kind === "externalSettled") continue;
		if (row.kind === "reset") {
			seats.clear();
			continue;
		}
		if (row.kind !== "accept") {
			const { round } = row;
			if (row.kind === "round") branch = row.round.branch;
			if (round.seat === undefined && !row.alone) {
				const spare = row.unneeded;
				for (const key of seats.keys()) if (!spare || key !== `${spare.harness} ${spare.seat}`) seats.delete(key);
			}
			seats.set(seatKey(round), round.head);
			if (round.seat !== undefined) continue;
			floor = round.head;
		} else floor = row.moved?.head ?? row.head;
		if (row.pull) {
			if (pull && !samePull(pull, row.pull)) parent = pull;
			pull = row.pull;
		}
	}
	const last = records.at(-1)!;
	if (!floor || last.kind === "reset" || last.kind === "externalSettled") throw new Error("incomplete review");
	const heads = [floor, ...seats.values()];
	const key = pull ? pullKey(pull) : branch;
	const flat = !own && key !== undefined && path === sessionPath(common, `own:${key}`);
	// A replacement protects the predecessor in the same layout, even if that log has since advanced.
	const previous = parent && sessionPath(common, (flat ? "own:" : "") + pullKey(parent), own);
	if (pull && !/^[\w-]+\/[\w.-]+$/.test(pull.repository)) return { heads, parent: previous };
	// No current store resumes flat own logs. Only their age, locks and remaining references matter.
	if (!pull || flat) return { heads, parent: previous, legacy: flat && aged };
	const owned = path === sessionPath(common, pullKey(pull), own);
	return { heads, parent: previous, pull: owned ? pull : undefined };
}

/** Unknown files and checkpoints still protect every object they mention. */
function read(common: string, name: string, path: string, own: boolean, aged: boolean): Saved {
	const text = readFileSync(path, "utf8");
	try {
		if (name.endsWith(".v3.json")) return metadata(common, path, own, JSON.parse(text), aged);
		if (/^[0-9a-f]{16}\.v3\.json\.last$/.test(name)) {
			const key: unknown = JSON.parse(text);
			if (typeof key === "string" && /^pr:[\w-]+\/[\w.-]+#[1-9]\d*$/.test(key)) {
				const targets = [sessionPath(common, key, own)];
				// An older binary may still have a flat own pointer. It can never point into the new directory.
				if (!own) targets.push(sessionPath(common, `own:${key}`));
				return { heads: [], targets };
			}
		}
	} catch {
		// An unreadable log cannot establish ownership.
	}
	return {
		heads: text.match(/\b[0-9a-f]{40}(?:[0-9a-f]{24})?\b/g) ?? [],
		legacy: !own && aged && /^[0-9a-f]{16}(?:\.v2)?\.json(?:\.last)?$/.test(name),
	};
}

type Files = Map<string, Saved & { version: string }>;

function versionOf(stat: import("node:fs").BigIntStats) {
	return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(":");
}

/** Writers replace files atomically. Reuse unchanged metadata on the locked scan after the forge call. */
function scan(common: string, before?: Files) {
	const files: Files = new Map();
	const clocks = new Set<string>();
	for (const own of [false, true]) {
		const dir = join(common, "quest", "review", own ? "own" : "");
		if (!existsSync(dir)) continue;
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (!entry.isFile()) continue;
			const path = join(dir, entry.name);
			if (!own && entry.name.endsWith(CLOCK) && /^[0-9a-f]{16}\.v3\.json$/.test(entry.name.slice(0, -CLOCK.length))) {
				clocks.add(path.slice(0, -CLOCK.length));
				continue;
			}
			try {
				const stat = statSync(path, { bigint: true });
				const version = versionOf(stat);
				const prior = before?.get(path);
				files.set(
					path,
					prior?.version === version
						? prior
						: { version, ...read(common, entry.name, path, own, Date.now() - Number(stat.mtimeMs) > LEGACY_MS) },
				);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		}
	}
	return { files, clocks };
}

/** sessionBranch can key a checkout by its local name or by branch.<local>.merge, even without a tracking ref. */
function liveBranches(root: string, common: string) {
	const branches = new Set(git(root, ["for-each-ref", "--format=%(refname:strip=2)", "refs/heads/"]).split("\n"));
	const paths = new Set<string>();
	const add = (branch: string) => {
		for (const own of [false, true]) paths.add(`${sessionPath(common, branch, own)}.last`);
		paths.add(`${sessionPath(common, `own:${branch}`)}.last`);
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

/** Lock even absent logs, including a pin left behind by a review that died before its first save. */
export function lockLogs(paths: string[]) {
	const locks = new Map<string, string>();
	const release = () => {
		for (const [lock, token] of locks) unlock(lock, token);
	};
	try {
		for (const path of paths) {
			const lock = lockOf(path);
			if (locks.has(lock)) continue;
			const token = tryLock(lock);
			if (!token) {
				release();
				return;
			}
			locks.set(lock, token);
		}
		return release;
	} catch (error) {
		release();
		throw error;
	}
}

export function pullLogs(common: string, key: string) {
	return [sessionPath(common, key), sessionPath(common, key, true), sessionPath(common, `own:${key}`)];
}

export function lockPull(common: string, key: string) {
	mkdirSync(join(common, "quest", "review", "own"), { recursive: true });
	return lockLogs(pullLogs(common, key));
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

const logOf = (path: string) => path.replace(/\.v3\.(?:seats\.json|shown)$/, ".v3.json");

/** First assume all candidates merged. Under lock, changed, newly arrived and busy files are roots too. */
export function expiryPlan(
	root: string,
	common: string,
	before?: Files,
	eligible: (path: string, file: Saved) => boolean = available,
) {
	const { files, clocks } = scan(common, before);
	const remove = new Map<string, Saved>();
	const heads = new Set<string>();
	const live = [...files.values()].some((file) => file.targets) ? liveBranches(root, common) : new Set<string>();
	const keep = new Set<string>();
	for (const [path, file] of files) {
		if (file.targets) {
			if (live.has(path) || !eligible(path, file)) for (const target of file.targets) keep.add(target);
			else remove.set(path, file);
		}
		if ((file.pull || file.legacy) && eligible(path, file)) remove.set(path, file);
		else if (file.parent) keep.add(file.parent);
		if (before && before.get(path) !== file && logOf(path) !== path) keep.add(logOf(path));
	}
	// Iterating a Set visits newly added predecessors once each.
	for (const path of keep) {
		remove.delete(path);
		const parent = files.get(path)?.parent;
		if (parent) keep.add(parent);
	}
	for (const [path, file] of remove) {
		if (file.targets?.some((target) => files.has(target) && !remove.has(target))) remove.delete(path);
	}
	for (const [path, file] of files) {
		const log = logOf(path);
		if (log !== path && remove.has(log)) remove.set(path, file);
		if (!remove.has(path)) for (const head of file.heads) heads.add(head);
	}
	return { files, remove, heads, clocks };
}

/** Retired PRs are locked by the caller. Recheck reachability with their branch pointers locked too. */
export function expire(
	root: string,
	common: string,
	plan: ReturnType<typeof expiryPlan>,
	retired: ReadonlySet<string>,
) {
	// A retired PR's three locks also cover its pre-move flat log.
	const held = new Set([...retired].flatMap((key) => pullLogs(common, key)));
	const locks = new Map<string, string>();
	try {
		for (const [path, { legacy, targets }] of plan.remove) {
			if (!legacy && !targets) continue;
			const lock = lockOf(path);
			if (held.has(path) || locks.has(lock)) continue;
			const token = tryLock(lock);
			if (token) locks.set(lock, token);
		}
		const kept = expiryPlan(
			root,
			common,
			plan.files,
			(path, file) => plan.remove.get(path) === file && (held.has(path) || locks.has(lockOf(path))),
		);
		for (const path of kept.remove.keys()) unlinkSync(path);
		// Ref deletion reacquires only one PR's locks. A new log or checkpoint in that gap wins.
		return {
			heads: kept.heads,
			changed(key: string) {
				for (const path of pullLogs(common, key)) {
					const prefix = path.slice(0, -".json".length);
					for (const file of [path, `${prefix}.seats.json`, `${prefix}.shown`]) {
						const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
						if (stat && (kept.remove.has(file) || kept.files.get(file)?.version !== versionOf(stat))) return true;
					}
				}
				return false;
			},
		};
	} finally {
		for (const [lock, token] of locks) unlock(lock, token);
	}
}
