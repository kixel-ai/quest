// The refs that keep each PR head this clone reviewed from Git's garbage collection, since an amended head may be
// unreachable by the time another round needs its incremental diff.

import { existsSync } from "node:fs";
import { GitError, git } from "../sys/git";
import { expire, expiryPlan, LEGACY_MS, lockLogs, lockPull, pullLogs } from "./expiry";
import { CLOCK, clearMissing, missing, stillMissing } from "./missing";
import { sessionPath } from "./state";
import { type PostedOn, type PullState, pullKey, type ReviewDependencies } from "./types";

const PINS = "refs/quest/reviewed/";

/** The PR's name as one ref component, which holds no `..` and neither starts with `.` nor ends with `.lock`. */
const component = ({ repository, number }: PostedOn) =>
	`${repository.replace("/", "+").replaceAll(".", "%2E")}+${number}`;

/** The ref that pins `head` of `pull`. */
export const pinOf = (pull: PostedOn, head: string) => `${PINS}${component(pull)}/${head}`;

// #3103 switched writers to per-PR pins at this commit time (ec9442e0a).
const LEGACY_UNTIL = Date.parse("2027-01-01T18:10:38Z") + LEGACY_MS;

function pinned(ref: string) {
	const sha = /^refs\/quest\/reviewed\/([0-9a-f]{40}(?:[0-9a-f]{24})?)$/.exec(ref)?.[1];
	if (sha) return Date.now() > LEGACY_UNTIL ? { ref, head: sha, pull: undefined } : null;
	const [, owner, repo, number, head] =
		/^refs\/quest\/reviewed\/([^+/]+)\+([^+/]+)\+(\d+)\/([0-9a-f]{40}(?:[0-9a-f]{24})?)$/.exec(ref) ?? [];
	if (head === undefined) return null;
	const pull = { repository: `${owner}/${repo!.replaceAll("%2E", ".")}`, number: Number(number) };
	return /^[\w-]+\/[\w.-]+$/.test(pull.repository) &&
		Number.isSafeInteger(pull.number) &&
		pull.number > 0 &&
		pinOf(pull, head) === ref
		? { ref, pull, head }
		: null;
}

/** Delete only the expected value. Another cleanup can already have removed it, or a review advanced it. */
function drop(root: string, ref: string, head: string) {
	try {
		git(root, ["update-ref", "-d", ref, head], { hooks: false });
	} catch (error) {
		if (!(error instanceof GitError) || git(root, ["for-each-ref", "--format=%(objectname)", ref]) === head)
			throw error;
	}
}

const pinnedRefs = (root: string) =>
	git(root, ["for-each-ref", "--format=%(refname)", PINS])
		.split("\n")
		.flatMap((ref) => pinned(ref) ?? []);

/** Ask once per PR about both its log and any pins that could become unneeded in this pass. */
export async function prunePins(
	root: string,
	common: string,
	pullStates: NonNullable<ReviewDependencies["pullStates"]>,
): Promise<void> {
	// A concurrent review saves its log before writing its final pin. Never prune a pin newer than the scan.
	const pins = pinnedRefs(root);
	const plan = expiryPlan(root, common);
	const pulls = new Map<string, PostedOn>();
	for (const { pull } of plan.remove.values()) if (pull) pulls.set(pullKey(pull), pull);
	for (const { pull, head } of pins) if (pull && !plan.heads.has(head)) pulls.set(pullKey(pull), pull);
	if (!plan.clocks.size && !plan.remove.size && !pins.some((pin) => !plan.heads.has(pin.head))) return;
	const before = new Map<string, number>();
	for (const path of plan.clocks) {
		const release = lockLogs([path]);
		if (!release) continue;
		try {
			const clock = missing(path);
			if (clock) before.set(clock.key, clock.since);
			else clearMissing(path);
		} finally {
			release();
		}
	}
	const states = pulls.size ? await pullStates([...pulls.values()]) : new Map<string, PullState>();
	const retired = new Set<string>();
	const releases: (() => void)[] = [];
	let kept: ReturnType<typeof expire>;
	try {
		for (const [key, state] of states) {
			const path = sessionPath(common, key);
			if ((state === "OPEN" || state === "CLOSED") && !existsSync(path + CLOCK)) continue;
			const release = lockPull(common, key);
			if (!release) continue;
			try {
				if (state === "MISSING") {
					if (stillMissing(path, key, before.get(key))) retired.add(key);
					plan.clocks.add(path);
				} else {
					clearMissing(path);
					if (state === "MERGED") retired.add(key);
				}
			} finally {
				if (retired.has(key)) releases.push(release);
				else release();
			}
		}
		kept = expire(root, common, plan, retired);
	} finally {
		for (const release of releases) release();
	}

	// A ref deletion holds only its own PR's locks. A review can have reset a clock after the log pass.
	const latest = new Map<string, string>();
	for (const { ref, head, pull } of pins) {
		if (kept.heads.has(head)) continue;
		if (!pull) {
			drop(root, ref, head);
			continue;
		}
		const key = pullKey(pull);
		if (!retired.has(key) && states.get(key) !== "CLOSED") continue;
		const release = lockPull(common, key);
		if (!release) continue;
		try {
			if (kept.changed(key)) continue;
			if (states.get(key) === "MISSING" && missing(sessionPath(common, key))?.since !== before.get(key)) continue;
			drop(root, ref, head);
			latest.set(`${pull.number}:${head}`, head);
		} finally {
			release();
		}
	}

	if (!latest.size && !plan.clocks.size) return;
	// A different repository may still need the same latest-PR ref.
	const pinned = new Set<string>();
	for (const { pull, head } of pinnedRefs(root)) {
		if (!pull) continue;
		pinned.add(pullKey(pull));
		latest.delete(`${pull.number}:${head}`);
	}
	for (const [id, head] of latest) {
		const ref = `refs/quest/pr/${id.split(":")[0]}`;
		if (git(root, ["for-each-ref", "--format=%(objectname)", ref]) === head) drop(root, ref, head);
	}
	for (const path of plan.clocks) {
		const release = lockLogs([path]);
		if (!release) continue;
		try {
			const clock = missing(path);
			if (clock && !pinned.has(clock.key) && !pullLogs(common, clock.key).some((log) => existsSync(log)))
				clearMissing(path);
		} finally {
			release();
		}
	}
}
