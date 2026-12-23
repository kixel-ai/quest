// The review sessions a clone keeps for a branch or PR between runs.

import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
	type FindingOutcome,
	type PostedDispute,
	parseWorkerReviews,
	SIZES,
	type Size,
	storedSize,
} from "@kixel-ai/quest-core";
import { save } from "../sys/state-io";
import { ReviewInputError } from "./errors";
import type { HarnessName } from "./harness";
import { REVIEWERS } from "./harnesses";
import { descends } from "./history";
import type { Copy } from "./outcomes";
import type { Checkpoint } from "./progress";
import { findingId, needsDecision, openIndexed, type Tiebreak } from "./tiebreak";
import {
	EXTRA_SEATS,
	type ExtraSeat,
	type Finding,
	type Flagged,
	located,
	openFindings,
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
 * The review saved for `branch` under the clone's common Git directory `common`, as `quest advise` reads it: the level
 * it reached for `pull` and `head`, null when none belongs to them, as before the first review; and its rounds as
 * prompt text, each reviewer's with their findings, then the findings refuted or accepted, null when none are on
 * `head`'s history or their PR merged, as `merged` says, and is not `pull`.
 */
export async function savedReview(
	root: string,
	common: string,
	branch: string,
	head: string,
	baseSha: string,
	pull: PostedOn | undefined,
	merged: ReviewDependencies["merged"],
	baseBranch?: string,
): Promise<{ level: Size | null; rounds: string | null }> {
	let state: State | undefined;
	try {
		state = reviewState(common, branch, pull, { isolated: branch === baseBranch }).saved;
	} catch (error) {
		// Its caller, `quest advise`, has no --new of its own.
		if (!(error instanceof ReviewInputError)) throw error;
		throw new ReviewInputError(
			"the branch's saved review sessions are not ones quest review reads; run `quest review --new` to start them over",
		);
	}
	if (state === undefined) return { level: null, rounds: null };
	const onHead = state.sessions.some((session) => session.rounds.some((round) => descends(root, round.head, head)));
	// Rounds a merged PR left on this branch name belong to no later PR, whatever the ancestry.
	const landed = await landedFor(state.floor, pull, onHead || descends(root, state.floor.head, head), merged);
	const level = pull !== undefined && holds(root, state.floor, head, baseSha, pull, landed) ? state.floor.level : null;
	// A later PR that reuses the branch's name, as a quest's remainder does, keeps none of an earlier PR's rounds.
	if (landed || !onHead) return { level, rounds: null };
	const finding = (f: Finding) => `- ${f.severity} ${located(f)}: ${f.title}\n  ${f.body.replace(/\n/g, "\n  ")}`;
	const parts = state.sessions.map((session) => {
		const rounds = session.rounds.map(
			(round, index) =>
				`Round ${index + 1} on ${round.head}:\n${round.findings.map(finding).join("\n") || "- no findings"}`,
		);
		return `${session.reviewer}${session.seat ? ` (${session.seat} seat)` : ""} ${session.last.model}:\n${rounds.join("\n")}`;
	});
	const past = (state.history ?? []).map((f) => `${finding(f)}\n  ${f.disposition}: ${f.reason}`);
	if (past.length > 0) parts.push(`Refuted or accepted:\n${past.join("\n")}`);
	return { level, rounds: parts.join("\n\n") };
}

interface SavedTiebreak extends Tiebreak {
	/** Body findings still needing fixes, by current response number. Absent when only --accept can settle it. */
	outstanding?: number[];
}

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
	/** The design checkpoint; absent until a run saves one. */
	checkpoint?: Checkpoint;
	/** What each run's second reviewer judged and tiebreaker ruled, oldest first, which `--new` keeps. */
	tiebreaks?: SavedTiebreak[];
	/**
	 * Every decision the branch's rounds flagged, which `--new` keeps: each stays pending, and holds automatic merge
	 * selection, until the maintainer picks the PR.
	 */
	decisions?: Flagged[];
	/** Status node IDs whose choices are in this list, including known propagation-only holds. */
	decisionStatuses?: string[];
}

/** The checkpoint of a branch no run has counted against yet. */
export const CHECKPOINT: Checkpoint = {
	round: 0,
	lockedTurns: [],
	answered: [],
	afkTurns: [],
	unlockedUntilRound: null,
	scores: {},
	seen: [],
	runs: [],
};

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
		/** Set once an advisor acceptance is attested on this round so same-head replays stay accepted. */
		accepted?: string;
	}[];
	/** The session's last round, which a round on the same head with nothing to settle repeats. */
	last: Round;
	/** The first seat keeps the entire run's disputes because its round keys the run in ClickHouse. */
	disputes?: PostedDispute[];
	/** The first seat also keeps the run's advisor acceptance order, even when only another seat had findings. */
	advisorOrder?: number;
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
	// State saved before XXS and XXL were retired keeps its floor, checkpoint lock, and history.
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
				(session.advisorOrder === undefined ||
					(Number.isSafeInteger(session.advisorOrder) && session.advisorOrder > 0)) &&
				(session.held === undefined || heldCopies(session.held)) &&
				state.tallies!.some((tally) => sameSeat(tally, session)) &&
				typeof session.session === "string" &&
				typeof session.started === "number" &&
				Array.isArray(session.rounds) &&
				session.rounds.length > 0 &&
				session.rounds.every(
					(round) =>
						Array.isArray(round?.findings) && (round.accepted === undefined || typeof round.accepted === "string"),
				) &&
				typeof session.last === "object" &&
				session.last !== null &&
				Array.isArray(session.last.notes) &&
				typeof session.given === "object" &&
				session.given !== null,
		) &&
		EXTRA_SEATS.every((seat) => state.sessions!.filter((session) => session.seat === seat).length <= 1) &&
		(state.pending === undefined || pendingOutcomes(state.pending)) &&
		(state.tiebreaks === undefined ||
			(Array.isArray(state.tiebreaks) &&
				state.tiebreaks.every(
					(each) =>
						typeof each?.head === "string" &&
						typeof each.mergeBase === "string" &&
						(each.body === undefined || typeof each.body === "string") &&
						(each.retired === undefined || each.retired === true) &&
						(each.outstanding === undefined ||
							(Array.isArray(each.outstanding) && each.outstanding.every(Number.isSafeInteger))) &&
						Array.isArray(each.rulings) &&
						"verdict" in each &&
						Array.isArray(each.approaches) &&
						Array.isArray(each.steps),
				))) &&
		(state.decisionStatuses === undefined ||
			(Array.isArray(state.decisionStatuses) && state.decisionStatuses.every((id) => typeof id === "string"))) &&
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
		(state.floor.pull === undefined || postedOn(state.floor.pull)) &&
		(state.checkpoint === undefined ||
			(Number.isInteger(state.checkpoint?.round) &&
				Array.isArray(state.checkpoint.answered) &&
				state.checkpoint.answered.every((id) => typeof id === "string") &&
				Array.isArray(state.checkpoint.afkTurns) &&
				state.checkpoint.afkTurns.every((id) => typeof id === "string") &&
				Array.isArray(state.checkpoint.lockedTurns) &&
				state.checkpoint.lockedTurns.every((id) => typeof id === "string") &&
				(state.checkpoint.unlockedUntilRound === null || Number.isInteger(state.checkpoint.unlockedUntilRound)) &&
				Array.isArray(state.checkpoint.seen) &&
				state.checkpoint.seen.every((id) => typeof id === "string") &&
				state.checkpoint.scores != null &&
				Object.values(state.checkpoint.scores).every(Number.isInteger)));
	if (!valid) throw new ReviewInputError("the saved review sessions are not ones quest review reads; pass --new");
	return state as State;
}

/** Translate seat-local raw ruling numbers to the response numbers shared by both seats, skipping closures. */
export function track(tiebreak: Tiebreak, rounds: Round[]): SavedTiebreak {
	if (!tiebreak.decide || !tiebreak.body || tiebreak.verdict === "drop") return tiebreak;
	const disputed = tiebreak.rulings.filter(needsDecision);
	if (disputed.some((each) => each.file !== "PR body")) return tiebreak;
	const open = rounds.flatMap((round, r) => openIndexed(round).map(({ index }) => findingId(r, index)));
	const outstanding = disputed.map((each) => open.indexOf(findingId(each.round, each.finding - 1)) + 1);
	return { ...tiebreak, outstanding };
}

/** Follow a disputed finding across body edits until a reviewer verifies a fix. Losing its trail leaves it locked. */
export function reconcile(prior: SavedTiebreak, body: string | null, rounds: Round[]): void {
	const open = rounds.flatMap(openFindings);
	const answers = rounds.flatMap((each) => (each.unchanged ? [] : (each.earlier?.findings ?? [])));
	const remaining: number[] = [];
	for (const number of prior.outstanding!) {
		const answer = answers.find((each) => each.number === number);
		if (answer?.disposition === "fixed" && body !== null && body !== prior.body) continue;
		const carried = open.findIndex((each) => each.carries === number && each.file === "PR body");
		if (carried < 0) {
			delete prior.outstanding;
			return;
		}
		remaining.push(carried + 1);
	}
	prior.outstanding = remaining;
	if (!remaining.length && !open.length && body !== null && body !== prior.body) prior.retired = true;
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
