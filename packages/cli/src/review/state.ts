// The review sessions a clone keeps for a branch or PR between runs.

import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parse, SchemaError, s } from "@kixel-ai/quest-protocol/schema";
import { acquire, save, unlock, waiting } from "../sys/state-io";
import { ReviewInputError } from "./errors";
import { descends } from "./history";
import { importLegacy } from "./legacy";
import { type ReducedState, type RoundRecord, reduceRounds, roundRecord } from "./reducer";
import type { Seated } from "./seats";
import { type PostedOn, type ReviewDependencies, type ReviewResult, round, samePull } from "./types";
import { digest } from "./values";

/** Whether `head` continues the head `floor` last reviewed, while the base does not yet hold that, as it does once the PR landed. */
export const continued = (root: string, floor: ReducedState["floor"], head: string, baseSha: string): boolean =>
	descends(root, floor.head, head) && !descends(root, floor.head, baseSha);

/**
 * Whether the state `floor` heads belongs to the PR `pull` and `head` stand for: its head continues, its PR is `pull`, or
 * neither names one. A state whose PR `landed`, that is merged and is not `pull`, belongs to no other PR, whatever its
 * ancestry, since a squash merge leaves the base without its commits.
 */
export const holds = (
	root: string,
	floor: ReducedState["floor"],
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
	floor: ReducedState["floor"] | undefined,
	pull: PostedOn | undefined,
	carries: boolean,
	merged: ReviewDependencies["merged"],
): Promise<boolean> =>
	carries &&
	floor?.pull !== undefined &&
	(pull === undefined || !samePull(pull, floor.pull)) &&
	(await merged?.(floor.pull)) === true;

const sessionPath = (common: string, key: string, own = false) =>
	join(common, "quest", "review", `${digest(own ? `own:${key}` : key)}.v2.json`);
const oldSessionPath = (path: string) => path.replace(/\.v2\.json$/, ".json");
const pullKey = (pull: PostedOn) => `pr:${pull.repository}#${pull.number}`;

/** The most recent checkout review on a branch, even after its PR opened. */
export function sessionFile(common: string, branch: string, own = false) {
	const path = sessionPath(common, branch, own);
	const last = load(`${path}.last`) ?? (!existsSync(path) ? load(`${oldSessionPath(path)}.last`) : undefined);
	return typeof last === "string" ? sessionPath(common, last, own) : path;
}

/** What {@link ReviewStore.markCommitted} needs of a run whose record went out: the PR that holds it, or null for none. */
export interface Receipt {
	result: Pick<ReviewResult, "state" | "rounds">;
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
	readonly saved: ReducedState | undefined;
	/** Whether `--new` skipped a saved state file this quest cannot read. */
	readonly unreadable: boolean;
	/** The path every file this target saves starts with. */
	readonly prefix: string;
	readonly checkpoints: Checkpoints;
	/**
	 * Save a finished run before anything reaches GitHub, so an interrupted recording never loses its rounds. An
	 * acceptance waits for {@link markCommitted}, since one GitHub does not attest has not happened.
	 */
	savePending(result: Pick<ReviewResult, "accepted" | "state">): void;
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
	const resource = `the review of ${pull ? `${pull.repository}#${pull.number}` : branch}`;
	const locks = [await lockAll([isolated ? path : local], resource, waits)];
	const release = () => {
		for (const unlockEach of locks.splice(0).reverse()) unlockEach();
	};
	try {
		const last = isolated ? local : sessionFile(common, branch, own);
		const read = () => loadState(path, fresh, path !== local || !existsSync(`${local}.last`));
		// With no PR, the lock just taken covers the state to read. It may still name one, whose file the run is saved to.
		const branchLoaded = path === local ? read() : undefined;
		const named = branchLoaded?.state?.floor.pull;
		const owner = named && sessionPath(common, pullKey(named), own);
		// Between a PR's closing and its replacement's opening, a checkout's rounds still belong to the closed one, and the
		// replacement continues them. Every process takes its branch first and then the PRs in one order, so no two wait on
		// each other.
		const others = [...(isolated ? [] : [path, last]), ...(owner ? [owner] : [])];
		locks.push(await lockAll(others.filter((each) => each !== local).sort(), resource, waits));
		// That PR's own file is the later of the two, since this one is only ever read, as an earlier release left it.
		const ownerLoaded = owner ? loadState(owner, fresh) : undefined;
		const exactLoaded = ownerLoaded?.state || ownerLoaded?.unreadable ? ownerLoaded : (branchLoaded ?? read());
		const exact = exactLoaded.state;
		let unreadable = exactLoaded.unreadable;
		let saved = exact;
		if (!isolated && last !== path && (!exact || last !== local)) {
			const candidateLoaded = loadState(last, fresh);
			const candidate = candidateLoaded.state;
			unreadable ||= candidateLoaded.unreadable;
			// Only adopt a branch file from before the PR opened or from this same PR.
			if (last === local) {
				if (!candidate?.floor.pull || (pull && samePull(candidate.floor.pull, pull))) saved = candidate;
			} else if (
				!exact ||
				candidate?.continuedFrom === digest(JSON.stringify(exact.records)) ||
				(candidate?.continuedFrom !== undefined &&
					exact.records.length === 1 &&
					exact.records[0]?.kind === "legacy" &&
					(exact.records[0] as import("./legacy").LegacyRecord).legacyDigest === candidate.continuedFrom)
			)
				saved = candidate;
		}
		const store = (state: ReducedState, records: readonly RoundRecord[] = state.records) => {
			// A checkout may still continue a PR between closing it and opening its replacement.
			// Write the continued state where the next PR lookup will find it, even during that gap.
			const owner = state.floor.pull;
			save(owner ? sessionPath(common, pullKey(owner), own) : local, records);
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
			unreadable,
			prefix,
			checkpoints: checkpoints(unfinished),
			savePending({ accepted, state }) {
				if (accepted !== undefined) return;
				store(state);
				rmSync(unfinished, { force: true });
			},
			markCommitted({ result: { state, rounds }, at }) {
				if (at === null) return store(state);
				store(state, [
					...state.records,
					{
						kind: "posted",
						at: Date.now(),
						pull: at,
						sessions: rounds.map((round) => round.session),
					},
				]);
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
	const keptSeats = s.record(s.string(), s.object({ round, started: s.number(), at: s.number() }));
	const read = (): Record<string, Seated> => {
		try {
			return parse(keptSeats, JSON.parse(readFileSync(path, "utf8")), "review checkpoints");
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

/** Old mutable snapshots cannot authorize a replay. An explicit reset still checks the PR's recorded findings. */
export function parseState(value: unknown): ReducedState {
	try {
		return reduceRounds(parse(s.array(roundRecord, { min: 1 }), value, "review log"));
	} catch (error) {
		throw error instanceof SchemaError ? new ReviewInputError(`${error.message}; pass --new`) : error;
	}
}

/** A saved state of any release: a log, or the mutable object that came before it. */
export const parseSaved = (value: unknown): ReducedState =>
	parseState(Array.isArray(value) ? value : [importLegacy(value)]);

/**
 * A branch's saved state, or undefined when it has none. `--new` drops the sessions but continues their tallies,
 * less the findings it drops unsettled, so it reads them too, starting them over only when the state is one this quest cannot read, which is what
 * `--new` is for.
 */
function loadState(
	path: string,
	fresh: boolean | undefined,
	legacyFallback = true,
): { state: ReducedState | undefined; unreadable: boolean } {
	try {
		const stored = load(path);
		if (stored !== undefined) return { state: parseState(stored), unreadable: false };
		if (!legacyFallback) return { state: undefined, unreadable: false };
		const old = load(oldSessionPath(path));
		if (old === undefined) return { state: undefined, unreadable: false };
		return { state: parseSaved(old), unreadable: false };
	} catch (error) {
		if (fresh && error instanceof ReviewInputError) return { state: undefined, unreadable: true };
		throw error;
	}
}
