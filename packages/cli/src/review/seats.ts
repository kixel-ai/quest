// The reviewers seated for a run, their rounds, and how the second weighs the first's findings.

import { mkdirSync, rmSync } from "node:fs";
import { CLAUDE_ASK, type PostedDispute, type Routing, type Size } from "@kixel-ai/quest-core";
import { securityFinding, type WriterComment } from "@kixel-ai/quest-github/review-trust";
import { sameModel } from "../telemetry/models-record";
import {
	ProviderRefusal,
	ReviewDeclinedError,
	ReviewerUnavailableError,
	ReviewFailure,
	ReviewInputError,
	TransientReviewFailure,
	UnreviewedError,
} from "./errors";
import type { Context } from "./harnesses/types";
import { covers, present, roundDiff } from "./history";
import { instructionsPrompt } from "./instructions";
import type { ReviewModel } from "./models";
import { copyOf, disputedFinding, rawIndex, remembered } from "./outcomes";
import { laterPrompt } from "./prompt";
import { type Fresh, freshRound, type Opening, type RetryBudget } from "./round";
import { prepare, saveSchema } from "./runner";
import type { Session } from "./state";
import { type Dispute, findingId, type Judged, type Judgment, openIndexed, type Tiebreak } from "./tiebreak";
import {
	type Change,
	type Contributor,
	type Decision,
	EXTRA_SEATS,
	type ExtraSeat,
	type Finding,
	located,
	openFindings,
	type Past,
	type Round,
	type Rules,
	type SeatId,
	type Settled,
	type Spent,
	sameSeat,
	unread,
} from "./types";
import { schema } from "./verdict";

/** An open finding the last run left, by the number its report gave it. */
export interface Open {
	number: number;
	finding: Finding;
	/** The session whose last round holds it, and its place among that round's open findings, from 0. */
	session: Session;
	index: number;
}

/** What picks a run's seats: the reviewers seated, pick first, whether the level picked them, and the branch's sessions. */
interface Seating {
	seated: ReviewModel[];
	auto: boolean;
	sessions: Session[];
	opens: Open[];
	responses: string | undefined;
}

/** The session `reviewer` last held in `seat`. */
export const sessionIn = (
	sessions: Session[],
	reviewer: ReviewModel,
	seat: ExtraSeat | undefined,
): Session | undefined => sessions.find((each) => sameSeat(each, { reviewer: reviewer.harness, seat }));

/**
 * The seats a run of `seated` fills, the saved sessions it keeps without a round, and the refusals that stop it
 * before any reviewer runs: a session whose findings no seat settles, or responses missing or given for nothing. The
 * level's first seat settles every open finding, whoever raised it.
 */
export function seatsFor({ seated, auto, sessions, opens, responses }: Seating): { seats: Seat[]; kept: Session[] } {
	const seats = seated.map((reviewer, i): Seat => {
		const seat = i === 0 ? undefined : EXTRA_SEATS[i - 1]!;
		const session = sessionIn(sessions, reviewer, seat);
		const settles = i > 0 ? [] : auto ? opens : opens.filter((each) => each.session === session);
		return { reviewer, ...(seat && { seat }), ...(session && { session }), settles };
	});
	// A run of --harness's reviewer alone keeps the others' sessions for the level's next run, and refuses to pass a head
	// while one of them has findings it cannot settle.
	const kept = auto ? [] : sessions.filter((each) => each !== seats[0]!.session);
	const held = kept.filter((each) => each.rounds.at(-1)!.findings.length > 0);
	if (held.length > 0) {
		const names = held.map((each) => `${each.reviewer}${each.seat ? ` (${each.seat})` : ""}`).join(" and ");
		const alone = held.every((each) => each.seat === undefined);
		throw new ReviewInputError(
			`${names} still ${held.length > 1 ? "have" : "has"} findings to settle on this branch; settle them in a run of the level's reviewers, without --harness,${alone ? " or of that reviewer with --harness," : ""} with --responses, or pass --new to drop them`,
		);
	}
	if ((auto ? sessions.length === 0 : seats[0]!.session === undefined) && responses !== undefined) {
		throw new ReviewInputError(
			"--responses answers a previous round, and each reviewer of this run has none to resume",
		);
	}
	if (opens.length > 0 && responses === undefined) {
		throw new ReviewInputError(
			`the last round reported ${opens.length} finding(s); pass --responses with a fix or refutation for each`,
		);
	}
	return { seats, kept };
}

/**
 * A seat's reviewer that ran but gave no usable verdict, as {@link runSeats} reports it: `summary` is safe to share,
 * unlike the failure's own message, which may quote stderr or model output.
 */
export class SeatFailure extends Error {
	readonly summary: string;

	constructor(
		readonly seat: Seat,
		readonly failure: ReviewFailure | UnreviewedError,
	) {
		super(failure.message);
		this.summary = failure instanceof ReviewFailure ? failure.summary : `no completed verdict (${failure.reason})`;
	}
}

/** What the second seat's reviewer is given of the first's round. */
interface Second {
	/** The findings it judges, which it hears of only once its own review is done. */
	judged: Promise<Judged[]>;
	/** Its own earlier findings the first keeps open, or settled as refuted and leaves it to weigh. */
	own: Finding[];
}

/** Whether the second seat raised `finding`, which the first's round only settles. */
const raisedSecond = (finding: Finding) => finding.raised?.seat !== undefined;

/** Whether `round` carries the `Security pass:` finding `each` on without that label. */
const unlabels = (round: Round, each: Settled) =>
	securityFinding(each.title) &&
	round.findings.some((finding) => finding.carries === each.number && !securityFinding(finding.title));

/**
 * What the second seat's reviewer judges after the first's round: the first's own open findings, the refutations of
 * its own to weigh, and whether a `Security pass:` finding the first carried on without that label keeps it.
 */
function judgedAfter({ round }: Seated, contributor: boolean): Judged[] {
	// A repeated round raised nothing here.
	if (round.unchanged) return [];
	// No other check stands between a contributor and a refuted threat, or one no longer called a threat.
	const reopenable = (each: Settled) =>
		each.disposition === "refuted" && raisedSecond(each) && securityFinding(each.title);
	return [
		...openIndexed(round)
			.filter(({ finding }) => !raisedSecond(finding))
			.map(({ index, finding }) => ({ id: findingId(0, index), finding })),
		...(contributor ? (round.earlier?.findings ?? []) : []).flatMap((each): Judged[] => {
			const threat = { id: `S${each.number}`, finding: each };
			if (unlabels(round, each)) return [{ ...threat, unlabeled: each.reason }];
			return reopenable(each) ? [{ ...threat, refuted: each.reason }] : [];
		}),
	];
}

/** The second reviewer's judgments: what it said of the findings it was given, and those it and the first dispute. */
export interface Judgments extends Pick<Tiebreak, "judged"> {
	disputes: Dispute[];
}

/**
 * The run's rounds once `second` judged `judged`, with what it disputes. A `Security pass:` finding `first` settled as
 * refuted and `second` holds is open again, in `second`'s round, and one `first` carried on without that label keeps it.
 */
function weigh(first: Seated, second: Seated, judged: Judged[], opens: Open[]): [Seated, Seated] {
	const rulings = second.rulings ?? [];
	if (rulings.length === 0) return [first, second];
	const disputes: Dispute[] = [];
	const reopened: Settled[] = [];
	const relabeled = new Map<number, Settled>();
	for (const { id, finding, unlabeled } of judged) {
		const { verdict, reason } = rulings.find((each) => each.id === id)!;
		const settled = finding as Settled;
		if (unlabeled !== undefined && verdict === "agree") relabeled.set(settled.number, { ...settled, reason });
	}
	const labeled = (each: Finding): Finding => {
		const title = relabeled.get(each.carries ?? 0)?.title;
		return title === undefined ? each : { ...each, title };
	};
	for (const { id, finding, refuted, unlabeled } of judged) {
		if (unlabeled !== undefined) continue;
		const { verdict, reason } = rulings.find((each) => each.id === id)!;
		if (refuted === undefined) {
			const index = first.round.findings.indexOf(finding);
			// The tiebreaker never closes a finding under its restored label.
			if (verdict === "refute") disputes.push({ round: 0, index, id, finding: labeled(finding), refutation: reason });
		} else if (verdict === "agree") {
			const index = second.round.findings.length + reopened.length;
			disputes.push({ round: 1, index, id: findingId(1, index), finding, refutation: refuted });
			reopened.push({ ...(finding as Settled), disposition: "open", reason });
		}
	}
	const { reviewer, model, effort, session } = second.round;
	const count = (verdict: Judgment["verdict"]) => rulings.filter((each) => each.verdict === verdict).length;
	const judgments: Judgments = {
		judged: { harness: reviewer, model, effort, session, agreed: count("agree"), refuted: count("refute") },
		disputes,
	};
	const settledBy = (seated: Seated, round: Round): Seated => ({
		...seated,
		round,
		session: {
			...seated.session,
			last: round,
			rounds: [...seated.session.rounds.slice(0, -1), { ...seated.session.rounds.at(-1)!, findings: round.findings }],
		},
	});
	const kept =
		relabeled.size === 0
			? first
			: settledBy(first, {
					...first.round,
					securityPass: "failed",
					findings: first.round.findings.map(labeled),
					earlier: {
						...first.round.earlier!,
						findings: first.round.earlier!.findings.map((each) => relabeled.get(each.number) ?? each),
					},
				});
	if (reopened.length === 0) return [kept, { ...second, judgments }];
	const held = [
		...(second.session.held ?? second.round.findings.map(() => null)),
		...reopened.map(({ number }) => copyOf(opens[number - 1]!.session, opens[number - 1]!.index)),
	];
	const findings = [
		...second.round.findings,
		...reopened.map(({ number, disposition: _, reason: __, raised, ...finding }) => ({
			...finding,
			carries: number,
			...(raised && !sameSeat(raised, second.round) && { raised }),
		})),
	];
	const reraisedNumbers = new Set(reopened.map((each) => each.number));
	const { earlier } = kept.round;
	const reraised = settledBy(second, {
		...second.round,
		findings,
		securityPass: "failed",
		earlier: { head: earlier!.head, findings: reopened },
	});
	return [
		settledBy(kept, {
			...kept.round,
			earlier: { ...earlier!, findings: earlier!.findings.filter((each) => !reraisedNumbers.has(each.number)) },
		}),
		{
			...reraised,
			judgments,
			session: { ...reraised.session, ...(held.some((each) => each !== null) && { held }) },
		},
	];
}

/**
 * The run's rounds, in seat order. The first seat settles every open finding, then the second reviews and judges what
 * the first holds, unless the first leaves nothing open and there is a `sparable` second seat, whose session then
 * stands. With nothing to settle and both due, as on a branch's first round, the second starts beside the first and
 * only its judging waits.
 */
export async function runSeats(
	shared: Omit<Shared, "signal" | "ready">,
	seats: readonly Seat[],
	responses: string | undefined,
	stop: AbortSignal | undefined,
	replace: (seat: Seat, error: ReviewerUnavailableError) => Seat,
	sparable: Seat | undefined,
): Promise<Seated[]> {
	const [pick, second] = seats as [Seat, Seat?];
	const contributor = shared.contributor !== null;
	if (second === undefined) return seatTogether(shared, [pick], responses, stop, replace);
	if (sparable === undefined && pick.settles.length === 0 && !repeats(shared, second)) {
		const judged = seatTogether(shared, [pick, second], responses, stop, replace);
		const [a, b] = (await judged) as [Seated, Seated];
		return weigh(a, b, judgedAfter(a, contributor), pick.settles);
	}
	const [first] = (await seatTogether(shared, [pick], responses, stop, replace)) as [Seated];
	const { findings, reviewer, unchanged } = first.round;
	// A reviewer that replaced Codex never lets the second go.
	const spared = findings.length === 0 && reviewer === "codex" ? sparable : undefined;
	if (spared && !repeats(shared, spared)) return [first];
	const judged = judgedAfter(first, contributor);
	// What the first settled as refuted is past, except what the second is asked to weigh.
	const weighed = new Set(judged.map((each) => each.finding));
	const own = unchanged ? [] : [...findings, ...weighed].filter(raisedSecond);
	const settled = unchanged ? [] : (first.round.earlier?.findings ?? []).filter((each) => !weighed.has(each));
	const past = remembered(shared.past, settled);
	const [last] = (await seatTogether({ ...shared, past }, [spared ?? second], responses, stop, replace, {
		judged: Promise.resolve(judged),
		own,
	})) as [Seated];
	return weigh(first, last, judged, pick.settles);
}

/**
 * Every seat's round at once, none spending a turn until every seat's CLI is ready. Recoverable seat outages replace
 * only their own seat, while failures that invalidate the run stop every in-flight reviewer. Of two seats, the second
 * judges the first's findings, else what `after` gives.
 */
async function seatTogether(
	shared: Omit<Shared, "signal" | "ready">,
	seats: readonly Seat[],
	responses: string | undefined,
	stop: AbortSignal | undefined,
	replace: (seat: Seat, error: ReviewerUnavailableError) => Seat,
	after?: Second,
): Promise<Seated[]> {
	const controller = new AbortController();
	const signal = stop ? AbortSignal.any([stop, controller.signal]) : controller.signal;
	let waiting = seats.length;
	let released = false;
	let release = () => {};
	const all = new Promise<void>((resolve) => {
		release = resolve;
	});
	const stopped = new Promise<never>((_, reject) => {
		if (signal.aborted) reject(signal.reason);
		else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
	});
	stopped.catch(() => {});
	let raise = (_: Judged[]) => {};
	const raised = new Promise<Judged[]>((resolve, reject) => {
		raise = resolve;
		signal.addEventListener("abort", () => reject(signal.reason), { once: true });
	});
	raised.catch(() => {});
	const ready = () => {
		if (signal.aborted) return Promise.reject(signal.reason);
		if (!released && --waiting === 0) {
			released = true;
			release();
		}
		return Promise.race([all, stopped]);
	};
	const results = await Promise.allSettled(
		seats.map((seat, i) =>
			(async () => {
				const second = i === 0 ? after : { judged: raised, own: [] };
				let current = seat;
				let retried = false;
				const retryBudget: RetryBudget = { retries: 0 };
				for (;;) {
					try {
						const seated = await reviewWith({ ...shared, signal, ready }, current, responses, second, retryBudget);
						if (i === 0) raise(judgedAfter(seated, shared.contributor !== null));
						return seated;
					} catch (caught: unknown) {
						let error = caught;
						// The seats it stops may reject with this same error, which must keep naming the seat that failed.
						if (controller.signal.aborted) throw error;
						if (error instanceof UnreviewedError && error.reason === "reviewed=false")
							error = new ReviewDeclinedError(current.reviewer.harness, error.message, error.rationale);
						if (error instanceof ReviewerUnavailableError) {
							if (stop?.aborted) {
								controller.abort(stop.reason);
								throw stop.reason;
							}
							try {
								current = replace(current, error);
								retryBudget.retries = 0;
								delete retryBudget.limitedAt;
							} catch (replacement) {
								controller.abort(replacement);
								throw replacement;
							}
							continue;
						}
						// A sibling may have aborted this process just before its failure was reported. Cancellations never retry.
						if (signal.aborted) throw error;
						if (error instanceof TransientReviewFailure && !retried) {
							retried = true;
							continue;
						}
						// A policy refusal ends the run whatever else could not run.
						if (
							!stop?.aborted &&
							((error instanceof ReviewFailure && !(error instanceof ProviderRefusal)) ||
								error instanceof UnreviewedError)
						)
							error = new SeatFailure(current, error);
						controller.abort(error);
						throw error;
					}
				}
			})(),
		),
	);
	// The first failure stopped the others, so it is the one to report.
	if (stop?.aborted) throw stop.reason;
	if (controller.signal.aborted) throw controller.signal.reason;
	return results.map((result) => (result as PromiseFulfilledResult<Seated>).value);
}

/** What every reviewer of a run shares: the branch, its base, its change, and what a session is given. */
export interface Shared {
	root: string;
	branch: string;
	/** The level the run seats from, which `--accept` later checks each round against. */
	level: Size;
	alone: boolean;
	base: Round["base"];
	sized: { size: Size; from: string };
	change: Change;
	files: { path: string; text: string }[];
	rules: Rules | null;
	given: Session["given"];
	/** The PR author who cannot push to the base, which every reviewer of the run is told. */
	contributor: Contributor | null;
	/** Whether the PR's author is known to be able to push to the base; see `Context.trusted`. */
	trusted: boolean;
	/** What the branch's earlier rounds settled without a fix, which no reviewer reports again as new. */
	past: Past[];
	/** The decisions the branch's earlier rounds flagged, which no reviewer lists again. */
	split: Tiebreak | undefined;
	decided: Decision[];
	/** The quest the branch implements, from the base, so reviewers can tell what its Plan settles. */
	quest: { path: string; text: string } | null;
	/** The PR's comments by accounts with write access, so reviewers can tell what a writer settled. */
	writers: WriterComment[];
	/** The directory holding the branch's sessions and the reply schemas. */
	dir: string;
	/** The branch's own prefix for its seats' diff directories, since other branches' reviews share `dir`. */
	diffs: string;
	env: NodeJS.ProcessEnv;
	queued: (session: Spent) => void;
	/** What a seat running `entry` was routed for. */
	routing?: (entry: ReviewModel, opening: Opening) => Routing;
	signal: AbortSignal;
	/**
	 * Marks the seat ready, its CLI prepared or its round repeated, and settles once every seat is, so no seat spends a
	 * turn before another's CLI is found unable to run; it rejects once the run stops.
	 */
	ready: () => Promise<void>;
}

/** A reviewer of the run, with its saved session, if any, and the last run's open findings it settles. */
export interface Seat {
	reviewer: ReviewModel;
	seat?: ExtraSeat;
	session?: Session;
	settles: Open[];
}

/** A reviewer's finished round and its session as saved. */
export interface Seated {
	writer?: PostedDispute[];
	round: Round;
	session: Session;
	/** What the second seat's reviewer said of the findings it judged, and what follows once {@link weigh} read them. */
	rulings?: Judgment[];
	judgments?: Judgments;
}

export function matchesSeat(shared: Pick<Shared, "root" | "given" | "base">, seat: Seat): boolean {
	const { reviewer: picked, session: stored, seat: role } = seat;
	const { root, given } = shared;
	const previous = stored?.rounds.at(-1);
	const last = stored?.last;
	return (
		previous !== undefined &&
		last !== undefined &&
		!unread(last) &&
		sameSeat(stored!, { reviewer: picked.harness, seat: role }) &&
		stored!.given.instructions === given.instructions &&
		stored!.given.rules === given.rules &&
		sameModel(last.model, picked.model) &&
		last.effort === picked.effort &&
		last.base.ref === shared.base.ref &&
		present(root, previous.head)
	);
}

type Settings = Pick<Shared, "root" | "given" | "base" | "change">;

/**
 * Whether `seat`'s round continues its session, checking only what changed since the last: the same reviewer, base,
 * instructions, and REVIEW.md, a range the last round's covers, and its head still here to diff against. Anything else
 * starts a new review session that audits the whole change under the new rules, model, or base.
 */
export const continues = (shared: Settings, seat: Seat): boolean =>
	matchesSeat(shared, seat) && covers(shared.root, seat.session!.rounds.at(-1)!.mergeBase, shared.change.mergeBase);

/** Whether `seat`'s last round of this very change left nothing open, so it stands as this one. */
function repeats(shared: Settings, seat: Seat): boolean {
	const previous = seat.session?.rounds.at(-1);
	return (
		previous?.head === shared.change.head &&
		previous.mergeBase === shared.change.mergeBase &&
		previous.findings.length === 0 &&
		// A round whose findings another seat has since settled still reports them.
		(previous.accepted !== undefined || openFindings(seat.session!.last).length === 0) &&
		seat.session!.given.body === shared.given.body &&
		continues(shared, seat)
	);
}

/**
 * One reviewer's round, running a fresh scoped check when nothing but the head changed. A level's `second` seat then
 * judges the first's findings.
 */
async function reviewWith(
	shared: Shared,
	seat: Seat,
	responses: string | undefined,
	second: Second | undefined,
	retryBudget?: RetryBudget,
): Promise<Seated> {
	const { root, change, given, rules } = shared;
	const { reviewer: picked, session: stored, settles, seat: role } = seat;
	const harness = picked.harness;
	const previous = stored?.rounds.at(-1);
	const earlier = settles.map((each) => each.finding);
	// Responses answer the findings the round settles. A second reviewer sees them only when it judges, since they may
	// quote the first's findings.
	const answered = earlier.length > 0 ? responses : undefined;
	const last = stored?.last;
	const same = continues(shared, seat);
	const repeated = earlier.length === 0 && repeats(shared, seat);
	// The first seat waits for this one before the round that gives it anything to judge.
	if (repeated) shared.ready().catch(() => {});
	if (repeated && ((await second?.judged) ?? []).length === 0) {
		const { size, from: sizeFrom } = shared.sized;
		// The same model and effort reviewed this head, so the repeat covers it at this run's level, which a resize
		// may have raised; `--accept` checks each round's level.
		const { alone: _, ...kept } = stored!.rounds.at(-1)!;
		const stamped = {
			...kept,
			level: shared.level,
			...(shared.alone && { alone: true as const }),
		};
		const replayed: Round = {
			...last!,
			base: shared.base,
			size,
			sizeFrom,
			usage: [],
			unchanged: true,
		};
		return {
			round: replayed,
			session: { ...stored!, given, last: replayed, rounds: [...stored!.rounds.slice(0, -1), stamped] },
		};
	}

	const cli = await prepare(harness, root, shared.env, shared.signal, picked.model);
	await shared.ready();

	const replySchema = schema(earlier.length, shared.contributor !== null);
	const schemaFile = saveSchema(shared.dir, replySchema);
	// The same directory across a round's turns, since it is one of Claude's flags, which the prompt cache keys on.
	const readable = `${shared.diffs}-${harness}${role ? `-${role}` : ""}`;
	const context: Context = {
		mergeBase: change.mergeBase,
		root,
		instructions: instructionsPrompt(shared.base.sha, shared.files),
		model: picked.model,
		effort: picked.effort,
		schema: replySchema,
		schemaFile,
		env: cli.env,
		...(cli.codexRoute && { codexRoute: cli.codexRoute }),
		readable,
		trusted: shared.trusted,
		...(cli.reviewer.isolated && {
			head: change.head,
			ranges: [],
			isolatedDir: {},
		}),
	};

	// Every round runs in a fresh CLI session, queued for a records flush whatever its turns end in, since each spent
	// tokens. Recording each round under its own CLI session ID lets Kixel Quest join every round's spend and sub-agents
	// directly while `copyOf(stored)` still settles the earlier round's findings under its own session and round number.
	const started = Date.now();
	let ran: Fresh;
	try {
		rmSync(readable, { recursive: true, force: true });
		mkdirSync(readable, { recursive: true });
		const whole = `${change.mergeBase}..${change.head}`;
		const diff = roundDiff(context, change.empty, "change.patch", whole);
		const full = {
			...change,
			rules,
			diff,
			earlier,
			responses: answered,
			own: second?.own,
			past: shared.past,
			contributor: shared.contributor,
			quest: shared.quest,
			split: shared.split,
			decided: shared.decided,
			writers: shared.writers,
		};
		let opening: Opening = { full };
		if (same) {
			const since = `${previous!.head} ${change.head}`;
			// Collect earlier low-severity notes from prior rounds (falling back to `last.notes` for older state files).
			const seen = new Set<string>();
			const noted = [...stored!.rounds.flatMap((r) => r.notes ?? []), ...stored!.last.notes].filter((note) => {
				const key = `${located(note)}\0${note.title}`;
				if (seen.has(key)) return false;
				seen.add(key);
				return true;
			});
			opening = {
				later: laterPrompt({
					...full,
					previous: previous!.head,
					since: roundDiff(context, change.empty, "since.patch", since),
					round: stored!.rounds.length + 1,
					noted,
				}),
			};
		}
		const routing = shared.routing?.(picked, opening);
		ran = await freshRound({
			direct: routing?.experiments?.[CLAUDE_ASK.id] === "B",
			cli,
			harness,
			context,
			cwd: root,
			opening,
			earlier,
			responses: answered,
			...(second && { judging: { judged: second.judged, responses } }),
			contributor: shared.contributor !== null,
			opened: (id, tokens, captured) =>
				shared.queued({
					harness,
					session: id,
					start: started,
					role: "reviewing",
					...(harness === "agy" && {
						untracked: {
							model: picked.model,
							effort: picked.effort,
							input: tokens.reduce((sum, u) => sum + u.input, 0),
							cached: tokens.reduce((sum, u) => sum + u.cached, 0),
							output: tokens.reduce((sum, u) => sum + u.output, 0),
							end: Math.max(started, Date.now()),
							...(captured && { captured }),
						},
					}),
					...(routing && { routing }),
				}),
			retryBudget,
		});
	} finally {
		rmSync(readable, { recursive: true, force: true });
	}
	const { checked, rulings, session: sessionId, usage } = ran;
	const { score, rationale, recommendation, findings: all, earlier: answers, decisions, securityPass } = checked;
	const self: SeatId = { reviewer: harness, ...(role && { seat: role }) };
	// The seat a finding this round settles is credited to, unless it is this one.
	const credit = ({ finding, session }: Open) => {
		const raised = finding.raised ?? {
			reviewer: session.reviewer,
			...(session.seat && { seat: session.seat }),
		};
		return sameSeat(raised, self) ? {} : { raised };
	};
	// Only what the reviewer rated above low holds the head, and is numbered, answered, and settled next round.
	const found = all
		.filter((finding) => finding.severity !== "low")
		.map((finding) =>
			finding.carries === undefined ? finding : { ...finding, ...credit(settles[finding.carries - 1]!) },
		);
	const notes = all.filter((finding) => finding.severity === "low");
	// Each carried finding stands for the posted copy of the one it carries until a post stores it.
	const held = found.map(({ carries }) => {
		if (carries === undefined) return null;
		const { session, index } = settles[carries - 1]!;
		return copyOf(session, index);
	});

	const rounds: Session["rounds"] = [
		...(same ? stored!.rounds : []),
		{
			head: change.head,
			mergeBase: change.mergeBase,
			level: shared.level,
			score,
			...(shared.alone && { alone: true }),
			findings: found,
			...(notes.length > 0 && { notes }),
		},
	];
	const round: Round = {
		reviewer: harness,
		...(role && { seat: role }),
		model: context.model,
		effort: context.effort,
		branch: shared.branch,
		size: shared.sized.size,
		sizeFrom: shared.sized.from,
		session: sessionId,
		round: rounds.length,
		base: shared.base,
		head: change.head,
		usage,
		score,
		rationale,
		recommendation,
		findings: found,
		notes,
		...(decisions.length > 0 && { decisions }),
		...(securityPass && { securityPass }),
		earlier:
			previous === undefined && settles.length === 0
				? null
				: {
						head: previous?.head ?? settles[0]!.session.last.head,
						findings: answers
							.sort((a, b) => a.finding - b.finding)
							.map(({ finding, disposition, reason }) => {
								const open = settles[finding - 1]!;
								const { raised: _, ...raw } = open.finding;
								return { ...raw, ...credit(open), number: finding, disposition, reason };
							}),
					},
		unchanged: false,
	};
	const writer = answers.flatMap(({ finding, refutation, reason }): PostedDispute[] => {
		if (refutation === null) return [];
		const { session, index } = settles[finding - 1]!;
		return [
			{
				...disputedFinding(session.last, rawIndex(session, index) + 1),
				writer: { refutation, reviewerReply: reason },
				peer: null,
				ruling: null,
			},
		];
	});
	return {
		writer,
		round,
		...(rulings.length > 0 && { rulings }),
		session: {
			reviewer: harness,
			...(role && { seat: role }),
			session: sessionId,
			started,
			rounds,
			last: round,
			...(held.some((each) => each !== null) && { held }),
			given,
		},
	};
}
