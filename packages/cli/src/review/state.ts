// The review sessions a clone keeps for a branch or PR between runs.

import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type FindingOutcome, parseWorkerReviews, SIZES, type Size, storedSize } from "@kixel-ai/quest-core";
import { save } from "../sys/state-io";
import { ReviewInputError } from "./errors";
import type { HarnessName } from "./harness";
import { REVIEWERS } from "./harnesses";
import { descends } from "./history";
import type { Copy } from "./outcomes";
import {
	EXTRA_SEATS,
	type ExtraSeat,
	type Finding,
	type Flagged,
	type Past,
	type PostedOn,
	type ReviewDependencies,
	type Round,
	SEVERITIES,
	sameSeat,
	type Tally,
	type Unneeded,
} from "./types";
import { digest } from "./values";

/** Whether two places are the same PR. */
export const samePull = (a: PostedOn, b: PostedOn) => a.repository === b.repository && a.number === b.number;

/** Whether `head` continues the head `floor` last reviewed, while the base does not yet hold that, as it does once the PR landed. */
export const continued = (root: string, floor: State["floor"], head: string, baseSha: string): boolean =>
	descends(root, floor.head, head) && !descends(root, floor.head, baseSha);

/**
 * Whether the state `floor` heads belongs to the PR `pull` and `head` stand for: its head continues, its PR is `pull`, or
 * neither names one. A state whose PR `landed`, that is merged and is not `pull`, belongs to no other PR, whatever its
 * ancestry, since a squash merge leaves the base without its commits.
 */
export const holds = (
	root: string,
	floor: State["floor"],
	head: string,
	baseSha: string,
	pull: PostedOn | undefined,
	landed: boolean,
): boolean =>
	(!landed && continued(root, floor, head, baseSha)) ||
	(pull !== undefined && floor.pull !== undefined && samePull(pull, floor.pull)) ||
	(floor.pull === undefined && pull === undefined);

/**
 * Whether the PR of the review saved for `floor` is not `pull` and merged, as `merged` says; false when it names no PR,
 * or when `carries` says the state could not carry over anyway, so the forge is asked only when the answer matters. A
 * branch with no PR of its own yet, as a reused branch has before its replacement opens, is not the saved PR either.
 */
export const landedFor = async (
	floor: State["floor"] | undefined,
	pull: PostedOn | undefined,
	carries: boolean,
	merged: ReviewDependencies["merged"],
): Promise<boolean> =>
	carries &&
	floor?.pull !== undefined &&
	(pull === undefined || !samePull(pull, floor.pull)) &&
	(await merged?.(floor.pull)) === true;

/**
 * A branch's review sessions, one per reviewer, kept in the clone's common Git directory so every worktree
 * resumes them. They are in the order the last run reported them, which numbers their findings.
 */
export interface State {
	branch: string;
	/** The previous checkout PR state this one continued, so switching back keeps its later rounds. */
	continuedFrom?: string;
	sessions: Session[];
	tallies: Tally[];
	/** Every finding the branch's rounds refuted or the maintainer accepted, which `--new` keeps. */
	history?: Past[];
	/**
	 * The highest level a run on the branch reviewed at, below which no later run goes, `--new` included, the head it
	 * last reviewed, and the open PR it reviewed, if any: a later PR from a branch of the same name that
	 * starts over from the base starts over here too.
	 */
	floor: { level: Size; head: string; pull?: PostedOn };
	/**
	 * The outcomes a failed post carried, for the next post: kept for the branch rather than a session, so a run that
	 * drops sessions, as `--new` or a changed pick does, still posts them.
	 */
	pending?: FindingOutcome[];
	/** The seat whose session keys the last run that reviewed in Kixel Quest; absent for the pick's. */
	runSeat?: ExtraSeat;
	/**
	 * Every decision the branch's rounds flagged, which `--new` keeps: each stays pending, and holds automatic merge
	 * selection, until the maintainer picks the PR.
	 */
	decisions?: Flagged[];
}

/** One reviewer's session on a branch. */
export interface Session {
	reviewer: HarnessName;
	/** The seat's session, absent for the pick's; the branch keeps at most one per seat. */
	seat?: ExtraSeat;
	session: string;
	/** The instant, epoch ms, before its latest round's turn, so a records flush reads all of it. */
	started: number;
	/**
	 * Each round's head, merge base, the level that seated it, whether `--harness` ran it alone, findings, and optional
	 * low-severity notes.
	 */
	rounds: {
		head: string;
		mergeBase: string;
		level: Size;
		score: number;
		alone?: true;
		findings: Finding[];
		notes?: Finding[];
	}[];
	/** The session's last round, which a round on the same head with nothing to settle repeats. */
	last: Round;
	/** The seat the first seat's last round passed its head without. */
	unneeded?: Unneeded;
	/**
	 * The PR `last` was posted on. Kixel Quest refuses an outcome for a finding it never stored, as one a failed post or
	 * an older quest left unposted, and takes one only for the PR that holds it.
	 */
	posted?: PostedOn;
	/**
	 * For each finding of `last` while `last` is not stored, the posted copy it carries forward, if any, which its
	 * outcome settles in its place; Kixel Quest keeps each posted copy under its own round.
	 */
	held?: (Copy | null)[];
	/**
	 * Digests of the instruction files and the REVIEW.md the review track started
	 * with. A change to either triggers a full review under the new instructions or rules.
	 * `body` digests the contributor's PR body the last round read, which a round
	 * takes anew each time, so only a round repeated unreviewed needs it unchanged.
	 */
	given: { instructions: string; rules: string | null; body: string | null };
}

const sessionPath = (common: string, key: string, own = false) =>
	join(common, "quest", "review", `${digest(own ? `own:${key}` : key)}.json`);
const pullKey = (pull: PostedOn) => `pr:${pull.repository}#${pull.number}`;

/** The most recent checkout review on a branch, even after its PR opened. */
export function sessionFile(common: string, branch: string, own = false) {
	const path = sessionPath(common, branch, own);
	const last = load(`${path}.last`);
	return typeof last === "string" ? sessionPath(common, last, own) : path;
}

/** Direct PR reviews never consult or claim the local branch. A checkout can also continue a
 * previous PR's work, subject to the ancestry and merge checks in holds and landedFor. */
export function reviewState(
	common: string,
	branch: string,
	pull: PostedOn | undefined,
	{ own, fresh, isolated }: { own?: boolean; fresh?: boolean; isolated: boolean },
) {
	const local = sessionPath(common, branch, own);
	const path = pull ? sessionPath(common, pullKey(pull), own) : local;
	const exact = savedState(path, fresh);
	const last = isolated ? local : sessionFile(common, branch, own);
	let saved = exact;
	if (!isolated && last !== path && (!exact || last !== local)) {
		const candidate = savedState(last, fresh);
		// Only adopt a branch file from before the PR opened or from this same PR.
		if (last === local) {
			if (!candidate?.floor.pull || (pull && samePull(candidate.floor.pull, pull))) saved = candidate;
		} else if (!exact || candidate?.continuedFrom === digest(JSON.stringify(exact))) saved = candidate;
	}
	return {
		path,
		saved,
		store(state: State) {
			// A checkout may still continue a PR between closing it and opening its replacement.
			// Write the continued state where the next PR lookup will find it, even during that gap.
			const owner = state.floor.pull;
			save(owner ? sessionPath(common, pullKey(owner), own) : local, state);
			if (isolated) return;
			if (owner) {
				save(`${local}.last`, pullKey(owner));
				if (last === local && saved && saved !== exact) rmSync(local, { force: true });
			} else rmSync(`${local}.last`, { force: true });
		},
	};
}

function load(path: string): unknown {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		if (error instanceof SyntaxError) throw new ReviewInputError("the saved review sessions are not JSON; pass --new");
		throw error;
	}
}

/** Whether `value` names a PR as a session's `posted` does. */
function postedOn(value: unknown): boolean {
	const at = value as PostedOn | null;
	return (
		typeof at === "object" &&
		at !== null &&
		Object.keys(at).length === 2 &&
		typeof at.repository === "string" &&
		Number.isSafeInteger(at.number)
	);
}

/** Whether `value` is a session's `held` copies, each null or a finding Kixel Quest would take an outcome for. */
function heldCopies(value: unknown): boolean {
	if (!Array.isArray(value)) return false;
	const copies = value.filter((each) => each !== null);
	return pendingOutcomes(copies.map((copy) => ({ ...copy, outcome: "superseded", reason: "held" })));
}

/** Whether `value` is a branch's `pending` outcomes, each one Kixel Quest would take. */
function pendingOutcomes(value: unknown): boolean {
	try {
		parseWorkerReviews({ runs: [], outcomes: value });
		return true;
	} catch {
		return false;
	}
}

/**
 * A branch's saved sessions, read before any reviewer runs, so a file this
 * quest cannot resume is refused, naming `--new`, rather than failing after a
 * reviewer spent its round.
 */
export function parseState(value: unknown): State {
	const state = value as Partial<State> | null;
	// State saved before XXS and XXL were retired keeps its floor and history.
	if (typeof state?.floor === "object" && state.floor !== null)
		state.floor.level = storedSize(state.floor.level) as Size;
	for (const session of Array.isArray(state?.sessions) ? state.sessions : [])
		for (const round of Array.isArray(session?.rounds) ? session.rounds : [])
			if (typeof round === "object" && round !== null && "level" in round)
				round.level = storedSize(round.level) as Size;
	const valid =
		typeof state === "object" &&
		state !== null &&
		Array.isArray(state.sessions) &&
		Array.isArray(state.tallies) &&
		state.tallies.every(
			(tally) =>
				Object.hasOwn(REVIEWERS, tally?.reviewer) &&
				(tally.seat === undefined || EXTRA_SEATS.includes(tally.seat)) &&
				(tally.session === undefined || typeof tally.session === "string") &&
				typeof tally.rounds === "number" &&
				typeof tally.fixed === "number" &&
				typeof tally.refuted === "number" &&
				SEVERITIES.every((severity) => typeof tally.findings?.[severity] === "number") &&
				(tally.first === undefined || SEVERITIES.every((severity) => typeof tally.first?.[severity] === "number")),
		) &&
		state.sessions.every(
			(session) =>
				Object.hasOwn(REVIEWERS, session?.reviewer) &&
				(session.seat === undefined || EXTRA_SEATS.includes(session.seat)) &&
				(session.posted === undefined || postedOn(session.posted)) &&
				(session.held === undefined || heldCopies(session.held)) &&
				state.tallies!.some((tally) => sameSeat(tally, session)) &&
				typeof session.session === "string" &&
				typeof session.started === "number" &&
				Array.isArray(session.rounds) &&
				session.rounds.length > 0 &&
				session.rounds.every((round) => Array.isArray(round?.findings)) &&
				typeof session.last === "object" &&
				session.last !== null &&
				Array.isArray(session.last.notes) &&
				typeof session.given === "object" &&
				session.given !== null,
		) &&
		EXTRA_SEATS.every((seat) => state.sessions!.filter((session) => session.seat === seat).length <= 1) &&
		(state.pending === undefined || pendingOutcomes(state.pending)) &&
		(state.runSeat === undefined || EXTRA_SEATS.includes(state.runSeat)) &&
		(state.decisions === undefined ||
			(Array.isArray(state.decisions) &&
				state.decisions.every(
					(each) =>
						typeof each?.file === "string" &&
						typeof each.title === "string" &&
						Array.isArray(each.seats) &&
						each.seats.every((seat) => typeof seat === "string"),
				))) &&
		(state.history === undefined ||
			(Array.isArray(state.history) &&
				state.history.every((past) => typeof past?.title === "string" && typeof past.reason === "string"))) &&
		(state.continuedFrom === undefined || typeof state.continuedFrom === "string") &&
		typeof state.floor === "object" &&
		state.floor !== null &&
		SIZES.includes(state.floor.level) &&
		typeof state.floor.head === "string" &&
		(state.floor.pull === undefined || postedOn(state.floor.pull));
	if (!valid) throw new ReviewInputError("the saved review sessions are not ones quest review reads; pass --new");
	return state as State;
}

/**
 * A branch's saved state, or undefined when it has none. `--new` drops the sessions but continues their tallies,
 * less the findings it drops unsettled, so it reads them too, starting them over only when the state is one this quest cannot read, which is what
 * `--new` is for.
 */
function savedState(path: string, fresh: boolean | undefined): State | undefined {
	try {
		const stored = load(path);
		return stored === undefined ? undefined : parseState(stored);
	} catch (error) {
		if (fresh && error instanceof ReviewInputError) return undefined;
		throw error;
	}
}
