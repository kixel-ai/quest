// The review sessions a clone keeps for a branch or PR between runs.

import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Size } from "@kixel-ai/quest-core/doc";
import {
	ASK_FIRST_GATES,
	type AskFirst,
	type FindingOutcome,
	findingOutcomes,
	outcomeKey,
	postedCopy,
} from "@kixel-ai/quest-core/reviews";
import { type ObjectSchema, parse, SchemaError, type Shape, s } from "@kixel-ai/quest-protocol/schema";
import { acquire, save, unlock, waiting } from "../sys/state-io";
import { ReviewInputError } from "./errors";
import { REVIEW_HARNESSES, type ReviewHarness } from "./harness";
import { descends } from "./history";
import { type Copy, storedOn } from "./outcomes";
import type { Seated } from "./seats";
import {
	EXTRA_SEATS,
	type ExtraSeat,
	type Finding,
	type Flagged,
	type Past,
	type PostedOn,
	type ReviewDependencies,
	type ReviewResult,
	type Round,
	samePull,
	sameSeat,
	type Tally,
	type Unneeded,
} from "./types";
import { digest } from "./values";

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
	/**
	 * The turns, as `harness:session:round`, whose findings this clone's rounds already took in: its own, those of other
	 * hosts it settled, and those `--new` dropped.
	 */
	turns?: string[];
	/** The seat whose session keys the last run that reviewed in Kixel Quest; absent for the pick's. */
	runSeat?: ExtraSeat;
	/**
	 * Every decision the branch's rounds flagged, which `--new` keeps: each stays pending, and holds automatic merge
	 * selection, until the maintainer picks the PR.
	 */
	decisions?: Flagged[];
	/** The `Ask first` gates the branch's rounds found tripped, which no later round clears. */
	askFirst?: AskFirst[];
	/** When the maintainer last accepted its findings, in epoch ms, before which no round counts toward a stall. */
	acceptedAt?: number;
	/** Failing review-attempt timestamps retained across fresh sessions and host failovers. */
	failedAt?: number[];
}

/** One reviewer's session on a branch. */
export interface Session {
	reviewer: ReviewHarness;
	/** The seat's session, absent for the pick's; the branch keeps at most one per seat. */
	seat?: ExtraSeat;
	session: string;
	/** The instant, epoch ms, before its latest round's turn, so a records flush reads all of it. */
	started: number;
	/**
	 * Each round's head, merge base, the level that seated it, when it finished in epoch ms, whether `--harness` ran it
	 * alone, findings, and optional low-severity notes.
	 */
	rounds: {
		head: string;
		mergeBase: string;
		level: Size;
		score: number;
		at: number;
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

/** What {@link ReviewStore.markCommitted} needs of a run whose record went out: the PR that holds it, or null for none. */
export interface Receipt {
	result: ReviewResult;
	at: PostedOn | null;
}

/** The rounds an unfinished run's seats finished, by a digest of everything that shaped each. */
export interface Checkpoints {
	/** The round `key` names, if an unfinished run left it. */
	find(key: string): Seated | undefined;
	/** Keep `seated` until a run finishes, dropping what earlier heads left. */
	keep(key: string, seated: Seated): void;
}

/** The saved reviews of one branch or PR, locked to this process until released. */
export interface ReviewStore {
	/** What the last finished run left. */
	readonly saved: State | undefined;
	/** The prefix of this target's own files, such as its seats' diff directories. */
	readonly prefix: string;
	readonly checkpoints: Checkpoints;
	/**
	 * Save a finished run before anything reaches GitHub, so an interrupted recording never loses its rounds. An
	 * acceptance waits for {@link markCommitted}, since one GitHub does not attest has not happened.
	 */
	savePending(result: ReviewResult): void;
	/** Save an attested run as recorded. */
	markCommitted(receipt: Receipt): void;
	release(): void;
}

/** Hold every lock in `paths`, in order, waiting for whoever holds one, however long its review runs. */
async function lockAll(
	paths: string[],
	resource: string,
	{ signal, warn }: { signal?: AbortSignal; warn?(text: string): void },
): Promise<() => void> {
	const held: (() => void)[] = [];
	const release = () => {
		for (const each of held.splice(0).reverse()) each();
	};
	try {
		for (const path of new Set(paths)) {
			const lock = `${path}.lock`;
			// A reviewer's own deadlines bound its holder, and a dead one's lock is reclaimed.
			const token = await waiting(() => acquire(lock, resource), {
				timeoutMs: Number.POSITIVE_INFINITY,
				signal,
				...(warn && { notice: warn }),
			});
			held.push(() => unlock(lock, token));
		}
		return release;
	} catch (error) {
		release();
		throw error;
	}
}

/** Lock a directory of a review's scratch files that no branch or PR names, by the `key` its contents depend on. */
export async function lockScratch(
	common: string,
	key: string,
	options: { signal?: AbortSignal; warn?(text: string): void },
): Promise<{ prefix: string; release(): void }> {
	const dir = join(common, "quest", "review");
	mkdirSync(dir, { recursive: true });
	const prefix = join(dir, digest(key));
	return { prefix, release: await lockAll([prefix], "this review", options) };
}

/**
 * Lock and read a branch's or PR's saved reviews. Direct PR reviews never consult or claim the local branch. A checkout
 * can also continue a previous PR's work, subject to the ancestry and merge checks in holds and landedFor.
 */
export async function openStore(
	common: string,
	branch: string,
	pull: PostedOn | undefined,
	{
		own,
		fresh,
		isolated,
		...waits
	}: { own?: boolean; fresh?: boolean; isolated: boolean; signal?: AbortSignal; warn?(text: string): void },
): Promise<ReviewStore> {
	mkdirSync(join(common, "quest", "review"), { recursive: true });
	const local = sessionPath(common, branch, own);
	const path = pull ? sessionPath(common, pullKey(pull), own) : local;
	// The branch before the PR, in every process, so no two wait on each other.
	const resource = `the review of ${pull ? `${pull.repository}#${pull.number}` : branch}`;
	const locks = [await lockAll(isolated && pull ? [path] : [local, path], resource, waits)];
	const release = () => {
		for (const unlockEach of locks.splice(0).reverse()) unlockEach();
	};
	try {
		const last = isolated ? local : sessionFile(common, branch, own);
		// Between a PR's closing and its replacement's opening, a checkout's rounds still belong to the closed one.
		if (!pull && last !== local) locks.push(await lockAll([last], resource, waits));
		const exact = loadState(path, fresh);
		let saved = exact;
		if (!isolated && last !== path && (!exact || last !== local)) {
			const candidate = loadState(last, fresh);
			// Only adopt a branch file from before the PR opened or from this same PR.
			if (last === local) {
				if (!candidate?.floor.pull || (pull && samePull(candidate.floor.pull, pull))) saved = candidate;
			} else if (!exact || candidate?.continuedFrom === digest(JSON.stringify(exact))) saved = candidate;
		}
		const store = (state: State) => {
			// A checkout may still continue a PR between closing it and opening its replacement.
			// Write the continued state where the next PR lookup will find it, even during that gap.
			const owner = state.floor.pull;
			save(owner ? sessionPath(common, pullKey(owner), own) : local, state);
			if (isolated) return;
			if (owner) {
				save(`${local}.last`, pullKey(owner));
				if (last === local && saved && saved !== exact) rmSync(local, { force: true });
			} else rmSync(`${local}.last`, { force: true });
		};
		const prefix = path.replace(/\.json$/, "");
		const unfinished = `${prefix}.seats.json`;
		return {
			saved,
			prefix,
			checkpoints: checkpoints(unfinished),
			savePending({ accepted, state }) {
				if (accepted !== undefined) return;
				store(state);
				rmSync(unfinished, { force: true });
			},
			markCommitted({ result: { state, posts }, at }) {
				if (at === null) return store(state);
				const { pending: _, ...rest } = state;
				store({
					...rest,
					sessions: state.sessions.map((each) => (posts.includes(each.session) ? storedOn(each, at) : each)),
				});
			},
			release,
		};
	} catch (error) {
		release();
		throw error;
	}
}

/**
 * The checkpoints at `path`, beside the saved state rather than in it, since an unfinished run has no level or head for
 * a later one to be held to.
 */
function checkpoints(path: string): Checkpoints {
	type Kept = Record<string, Seated>;
	const read = (): Kept => {
		try {
			return JSON.parse(readFileSync(path, "utf8")) as Kept;
		} catch {
			// None, or one cut short: its seat only runs again.
			return {};
		}
	};
	return {
		find: (key) => read()[key],
		keep(key, seated) {
			const kept = Object.entries(read()).filter(([, each]) => each.round.head === seated.round.head);
			save(path, { ...Object.fromEntries(kept), [key]: seated });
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

/** Saved fields: an unknown one stays, since another version of quest sharing the clone may have added it. */
const saved = <P extends Shape>(shape: P): ObjectSchema<P> => s.object(shape, { passthrough: true });

const seat = s.optional(s.enum(EXTRA_SEATS));
const reviewer = s.enum(REVIEW_HARNESSES);
const bySeverity = saved({ high: s.number(), medium: s.number(), low: s.number() });
const postedOn = saved({ repository: s.string(), number: s.integer() });

const savedState = s.refine(
	saved({
		branch: s.optional(s.string()),
		continuedFrom: s.optional(s.string()),
		sessions: s.array(
			saved({
				reviewer,
				seat,
				session: s.string(),
				started: s.number(),
				rounds: s.array(
					saved({
						head: s.optional(s.string()),
						mergeBase: s.optional(s.string()),
						level: s.optional(s.size),
						score: s.optional(s.score),
						at: s.optional(s.number()),
						findings: s.array(s.unknown),
					}),
					{ min: 1 },
				),
				last: saved({ notes: s.array(s.unknown) }),
				posted: s.optional(postedOn),
				// Each null or a finding Kixel Quest would take an outcome for.
				held: s.optional(
					s.array(s.nullable(postedCopy), { unique: (copy) => (copy === null ? Symbol() : outcomeKey(copy)) }),
				),
				given: saved({}),
			}),
		),
		tallies: s.array(
			saved({
				reviewer,
				seat,
				session: s.optional(s.string()),
				rounds: s.number(),
				fixed: s.number(),
				refuted: s.number(),
				findings: bySeverity,
				first: s.optional(bySeverity),
			}),
		),
		history: s.optional(s.array(saved({ title: s.string(), reason: s.string() }))),
		floor: saved({ level: s.size, head: s.string(), pull: s.optional(postedOn) }),
		turns: s.optional(s.array(s.string())),
		pending: s.optional(findingOutcomes),
		runSeat: seat,
		acceptedAt: s.optional(s.number()),
		failedAt: s.optional(s.array(s.number())),
		askFirst: s.optional(s.array(s.enum(ASK_FIRST_GATES))),
		decisions: s.optional(s.array(saved({ file: s.string(), title: s.string(), seats: s.array(s.string()) }))),
	}),
	({ sessions, tallies }, at) => {
		for (const [index, session] of sessions.entries()) {
			if (!tallies.some((tally) => sameSeat(tally, session))) at.fail("has no tally", "sessions", index);
			if (session.seat && sessions.findIndex((each) => each.seat === session.seat) !== index)
				at.fail("repeats another session's seat", "sessions", index, "seat");
		}
	},
);

/**
 * A branch's saved sessions, read before any reviewer runs, so a file this
 * quest cannot resume is refused, naming the field and `--new`, rather than failing after a
 * reviewer spent its round. State saved before XXS and XXL were retired keeps its floor and history.
 */
export function parseState(value: unknown): State {
	try {
		// What no resumed round depends on is kept as saved, unchecked. An outcome still to post drops a field this quest
		// does not know, since the server takes none.
		return parse(savedState, value, "review state", { strict: false }) as unknown as State;
	} catch (error) {
		throw error instanceof SchemaError ? new ReviewInputError(`${error.message}; pass --new`) : error;
	}
}

/**
 * A branch's saved state, or undefined when it has none. `--new` drops the sessions but continues their tallies,
 * less the findings it drops unsettled, so it reads them too, starting them over only when the state is one this quest cannot read, which is what
 * `--new` is for.
 */
function loadState(path: string, fresh: boolean | undefined): State | undefined {
	try {
		const stored = load(path);
		return stored === undefined ? undefined : parseState(stored);
	} catch (error) {
		if (fresh && error instanceof ReviewInputError) return undefined;
		throw error;
	}
}
