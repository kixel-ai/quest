// A clone's review log. Only a completed run enters it, in report order, starting with the pick.

import { SIZES, type Size } from "@kixel-ai/quest-core/doc";
import { type AskFirst, type FindingOutcome, findingOutcomes, postedCopy } from "@kixel-ai/quest-core/reviews";
import { securityFinding } from "@kixel-ai/quest-github/review-trust";
import { type Infer, s } from "@kixel-ai/quest-protocol/schema";
import { ReviewInputError } from "./errors";
import { recounted } from "./hydrate";
import { currentSession, legacyRecord } from "./legacy";
import { higher } from "./models";
import {
	type Copy,
	copyOf,
	findingRef,
	mergeOutcomes,
	remembered,
	same,
	settledOutcomes,
	storedOn,
	tallied,
} from "./outcomes";
import type { Open } from "./seats";
import { type Attempt, extend, findingId, reviewed, type Streak, turnOf } from "./stall";
import {
	type ExtraSeat,
	type Finding,
	type Flagged,
	finding,
	type Past,
	type PostedOn,
	type Round,
	round,
	type SeatId,
	samePull,
	sameSeat,
	seatId,
	type Tally,
	type Unneeded,
	unneeded,
} from "./types";
import { digest } from "./values";
import { flaggedUnion, trippedGates } from "./verdict";

const pull = s.object({ repository: s.string(), number: s.ordinal });
const given = s.object({ instructions: s.string(), rules: s.nullable(s.string()), body: s.nullable(s.string()) });
const diff = { head: s.string(), mergeBase: s.string() };
const run = { at: s.number(), level: s.enum(SIZES), pull: s.optional(pull) };
const seat = { ...run, alone: s.boolean, unneeded: s.optional(unneeded) };
const { base, head, size, sizeFrom } = round.shape;

export const roundRecord = s.union(
	legacyRecord,
	s.object({ kind: s.literal("round"), ...seat, started: s.number(), mergeBase: s.string(), given, round }),
	// An unchanged round still participates in seat selection and may have been resized.
	s.object({
		kind: s.literal("stamp"),
		...seat,
		round: s.object({ ...seatId.shape, head, base, size, sizeFrom }),
		replay: s.boolean,
	}),
	s.object({
		kind: s.literal("reset"),
		at: s.number(),
		droppedTurns: s.array(s.string()),
		// An unrelated PR starts its own log, inheriting only the clone's unsent outcomes.
		inherited: s.optional(findingOutcomes),
	}),
	s.object({
		kind: s.literal("externalSettled"),
		at: s.number(),
		// Local numbers before hydration, then the foreign findings appended after the survivors.
		settled: s.array(s.ordinal, { unique: (number) => number }),
		added: s.array(s.object({ holder: seatId, finding, copy: postedCopy })),
	}),
	s.object({
		kind: s.literal("accept"),
		...run,
		...diff,
		reason: s.string(),
		acceptedBy: s.enum(["maintainer", "orchestrator"]),
		moved: s.optional(s.object(diff)),
		seats: s.array(seatId, { min: 1 }),
	}),
	s.object({ kind: s.literal("posted"), at: s.number(), pull, sessions: s.array(s.string()) }),
);
export type RoundRecord = Infer<typeof roundRecord>;
type SeatRecord = Extract<RoundRecord, { kind: "round" | "stamp" }>;

/** A seat's current review track. A spared seat retains its verdict for coverage, but owns no findings. */
export interface Session extends SeatId {
	last: Round;
	given: Infer<typeof given>;
	mergeBase: string;
	level: Size;
	alone: boolean;
	at: number;
	notes: Finding[];
	unneeded?: Unneeded;
	relieved?: true;
	posted?: PostedOn;
	/** Posted predecessors of findings carried into a round still waiting for upload. */
	held?: (Copy | null)[];
}

export interface ReducedState {
	readonly records: readonly RoundRecord[];
	continuedFrom?: string;
	floor: { level: Size; head: string; pull?: PostedOn };
	sessions: Session[];
	tallies: Tally[];
	history: Past[];
	pending: FindingOutcome[];
	/** A carried copy is superseded only if this run posts its replacement. */
	superseded: FindingOutcome[];
	turns: ReadonlySet<string>;
	runSeat?: ExtraSeat;
	decisions: Flagged[];
	askFirst: AskFirst[];
	acceptedAt?: number;
	/** The completed runs in a row that left findings open, retained across resets and reviewer changes. */
	streak: Streak;
}

/** The last report's numbering, before other hosts' outcomes are applied. */
export function localOpens(sessions: readonly Session[]): Open[] {
	const opens: Open[] = [];
	for (const session of sessions) {
		if (session.relieved) continue;
		const { reviewer, seat, at, last } = session;
		const holder = { reviewer, ...(seat && { seat }) };
		for (const [index, finding] of last.findings.entries())
			opens.push({
				number: opens.length + 1,
				id: findingId(findingRef(last, index + 1)),
				finding,
				holder,
				copy: copyOf(session, index),
				head: last.head,
				at,
			});
	}
	return opens;
}

function invalid(why: string): never {
	throw new ReviewInputError(`malformed review log: ${why}; pass --new`);
}

/** Build one track without mutating either its earlier verdict or the checkpoint that supplied this one. */
function track(record: SeatRecord, previous: Session | undefined, opens: Open[]): Session {
	const { level, alone, unneeded } = record;
	if (record.kind === "stamp") {
		if (!previous || previous.last.head !== record.round.head || previous.last.findings.length)
			return invalid("no clean round to stamp");
		const { unneeded: _, ...kept } = previous;
		if (record.replay) return { ...kept, unneeded };
		const last = { ...previous.last, ...record.round, usage: [], unchanged: true };
		return { ...kept, last, level, alone, unneeded };
	}
	const { round: last, at, given, mergeBase } = record;
	const { reviewer, seat, findings } = last;
	const prior = last.round === 1 ? undefined : previous;
	if (last.unchanged || last.round !== (prior?.last.round ?? 0) + 1) return invalid("invalid round number");
	const held = findings.map(({ carries }) =>
		carries === undefined ? null : (opens[carries - 1] ?? invalid("unknown carried finding")).copy,
	);
	return {
		reviewer,
		seat,
		last,
		given,
		mergeBase,
		level,
		alone,
		at,
		unneeded,
		notes: [...(prior?.notes ?? []), ...last.notes],
		...(held.some((each) => each !== null) && { held }),
	};
}

/** Fold the facts of each run in order. Every seat of a run answers the same pre-run finding numbers. */
export function reduceRounds(records: readonly RoundRecord[]): ReducedState {
	let sessions: Session[] = [];
	let tallies: Tally[] = [];
	let history: Past[] = [];
	let pending: FindingOutcome[] = [];
	let superseded: FindingOutcome[] = [];
	let floor: ReducedState["floor"] | undefined;
	let continuedFrom: string | undefined;
	let decisions: Flagged[] = [];
	let askFirst: AskFirst[] = [];
	let acceptedAt: number | undefined;
	let streak: Streak = [];
	const attempt = (next: Attempt) => {
		streak = extend(streak, next);
	};
	let runSeat: ExtraSeat | undefined;
	const turns = new Set<string>();
	let start = 0;
	let opens: Open[] = [];
	for (let index = 0; index < records.length; index++) {
		const record = records[index]!;
		if (record.kind === "legacy") {
			const legacy = record as unknown as import("./legacy").LegacyRecord;
			if (index !== 0 || floor !== undefined) return invalid("legacy state must be the first record");
			floor = legacy.floor;
			continuedFrom = legacy.continuedFrom;
			sessions = legacy.sessions.map(currentSession);
			tallies = legacy.tallies;
			history = legacy.history ?? [];
			pending = legacy.pending ?? [];
			for (const turn of legacy.turns ?? []) turns.add(turn);
			for (const session of sessions)
				turns.add(
					turnOf({
						harness: session.reviewer,
						session: session.last.session,
						round: session.last.round,
					}),
				);
			runSeat = legacy.runSeat;
			decisions = legacy.decisions ?? [];
			askFirst = legacy.askFirst ?? [];
			acceptedAt = legacy.acceptedAt;
			// The old object kept only when each run finished, which still counts toward the rounds in a row.
			for (const at of legacy.failedAt ?? [])
				if (at > (acceptedAt ?? -Infinity)) attempt({ kind: "review", at, open: true, findings: [] });
			start = 1;
			opens = localOpens(sessions);
			continue;
		}
		if (record.kind === "posted") {
			if (!floor || start !== index) return invalid("no completed run to post");
			pending = [];
			superseded = [];
			sessions = sessions.map((each) =>
				record.sessions.includes(each.last.session) ? storedOn(each, record.pull) : each,
			);
			start = index + 1;
			continue;
		}
		if (record.kind === "reset") {
			const dropped = localOpens(sessions);
			tallies = recounted(tallies, { settled: dropped, added: [], opens: [] });
			pending = mergeOutcomes(
				record.inherited ?? pending,
				dropped.flatMap(({ copy }) =>
					copy === null
						? []
						: [{ ...copy, outcome: "superseded" as const, reason: "A new review session dropped this finding." }],
				),
			);
			for (const turn of record.droppedTurns) turns.add(turn);
			sessions = [];
			opens = [];
			continue;
		}
		if (record.kind === "externalSettled") {
			const local = localOpens(sessions);
			const settled = record.settled.map((i) => local[i - 1] ?? invalid("unknown external settlement"));
			const added = record.added.map((each) => ({ ...each, number: 0, id: findingId(each.copy) }));
			for (const { copy } of added) turns.add(turnOf(copy));
			opens = [...local.filter((each) => !settled.includes(each)), ...added].map((each, i) => ({
				...each,
				number: i + 1,
			}));
			tallies = recounted(tallies, { settled, added, opens });
			// Another host's run left nothing open.
			if (opens.length === 0) attempt({ kind: "review", at: record.at, open: false, findings: [] });
			// A lone reviewer can leave another seat in place after a remote settlement.
			sessions = sessions.map((session) =>
				settled.some(({ holder }) => sameSeat(holder, session)) &&
				!opens.some(({ holder }) => sameSeat(holder, session))
					? relieved(session)
					: session,
			);
			continue;
		}
		const { level, pull } = record;
		if (floor?.pull && pull && !samePull(floor.pull, pull))
			continuedFrom = digest(JSON.stringify(records.slice(0, start)));
		floor = {
			level: floor ? higher(floor.level, level) : level,
			head: record.kind === "accept" ? (record.moved?.head ?? record.head) : record.round.head,
			pull: pull ?? floor?.pull,
		};
		if (record.kind === "accept") {
			if (!sessions.length || start !== index) return invalid("no completed run to accept");
			acceptedAt = record.at;
			attempt({ kind: "accept" });
			const accepted = localOpens(sessions.filter((each) => record.seats.some((seat) => sameSeat(seat, each))));
			for (const { finding } of accepted)
				if (!securityFinding(finding.title) && !history.some(same(finding)))
					history.push({ ...finding, disposition: "accepted", reason: record.reason });
			pending = mergeOutcomes(
				pending,
				accepted.flatMap(({ copy }) =>
					copy === null ? [] : [{ ...copy, outcome: "deferred" as const, reason: record.reason }],
				),
			);
			start = index + 1;
			continue;
		}
		if (start === index) opens = localOpens(sessions);
		if (record.round.seat !== undefined) return invalid("missing first seat");
		const run = [record];
		for (;;) {
			const next = records[index + 1];
			if (!(next?.kind === "round" || next?.kind === "stamp") || next.round.seat === undefined) break;
			run.push(next);
			index++;
		}
		const done = run.map((each) =>
			track(
				each,
				sessions.find((old) => sameSeat(old, each.round)),
				opens,
			),
		);
		const rounds = done.map(({ last }, i) => (run[i]!.kind === "stamp" ? { ...last, unchanged: true } : last));
		const fresh = rounds.filter((each) => !each.unchanged);
		const answers = fresh.flatMap((each) => each.earlier?.findings ?? []);
		const answered = new Set(answers.map(({ number }) => number));
		if (answers.length !== opens.length || opens.some(({ number }) => !answered.has(number)))
			return invalid("the run does not settle each open finding once");
		if (fresh.length) runSeat = fresh[0]!.seat;
		for (const each of fresh) turns.add(turnOf({ harness: each.reviewer, session: each.session, round: each.round }));
		attempt(
			fresh.length === 0
				? { kind: "replay" }
				: reviewed(fresh, opens, ({ id }) => id, Math.max(...run.map(({ at }) => at))),
		);
		tallies = tallied(tallies, rounds);
		history = remembered(history, answers);
		const outcomes = fresh.map((each) => settledOutcomes(opens, each));
		pending = mergeOutcomes(
			pending,
			outcomes.flatMap((each) => each.settled),
		);
		superseded = outcomes.flatMap((each) => each.superseded);
		decisions = flaggedUnion(decisions, rounds);
		askFirst = trippedGates(askFirst, rounds);
		const { unneeded } = record;
		const spared =
			unneeded && sessions.find((each) => each.seat === unneeded.seat && each.reviewer === unneeded.harness);
		const kept = record.alone ? sessions.filter((each) => !sameSeat(each, record.round)) : [];
		sessions = [...done, ...(spared ? [relieved(spared)] : kept)];
		start = index + 1;
	}
	if (!floor || start !== records.length) return invalid("missing completed run");
	return {
		records,
		continuedFrom,
		floor,
		sessions,
		tallies,
		history,
		pending,
		superseded,
		turns,
		runSeat,
		decisions,
		askFirst,
		acceptedAt,
		streak,
	};
}

function relieved(session: Session): Session {
	const { held: _, ...rest } = session;
	return { ...rest, relieved: true };
}
