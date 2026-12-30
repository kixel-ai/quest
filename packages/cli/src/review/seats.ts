// The reviewers seated for a run, and their rounds.

import { mkdirSync, rmSync } from "node:fs";
import type { Size } from "@kixel-ai/quest-core/doc";
import type { Routing } from "@kixel-ai/quest-core/record";
import { securityFinding, type WriterComment } from "@kixel-ai/quest-github/review-trust";
import { version } from "../sys/version";
import { sameModel } from "../telemetry/models-record";
import { embeddedGitCredential } from "./claude-sandbox";
import {
	ProviderRefusal,
	ReviewDeclinedError,
	ReviewerUnavailableError,
	ReviewFailure,
	ReviewInputError,
	ReviewRefusal,
	TransientReviewFailure,
	UnreviewedError,
} from "./errors";
import type { ReviewHarness } from "./harness";
import type { Context } from "./harnesses/types";
import { covers, present, roundDiff } from "./history";
import { changedPaths } from "./instructions";
import type { ReviewModel } from "./models";
import { type Copy, remembered } from "./outcomes";
import { diffDirectory, type Transport } from "./process";
import { laterPrompt, systemPrompt } from "./prompt";
import { type Fresh, freshRound, type Opening, type RetryBudget } from "./round";
import { prepare, saveSchema } from "./runner";
import type { Checkpoints, Session } from "./state";
import {
	type Change,
	type Contributor,
	type Decision,
	EXTRA_SEATS,
	type ExtraSeat,
	type Finding,
	type Instructions,
	located,
	type Past,
	type Round,
	type SeatId,
	type Spent,
	sameSeat,
	seatKey,
	unread,
} from "./types";
import { digest } from "./values";
import { schema } from "./verdict";

/** An open finding the last run left, by the number its report gave it. */
export interface Open {
	number: number;
	finding: Finding;
	/** The seat whose last round holds it. */
	holder: SeatId;
	/** Its posted copy, which its outcome settles, or null when none is stored. */
	copy: Copy | null;
	/** That round's head, and when it finished in epoch ms; absent when another host ran it. */
	head?: string;
	at?: number;
}

/** The one reviewer that settles `open` on a contributor's PR: whichever raised a `Security pass:` finding. */
export const soleSettler = ({ finding, holder }: Open): ReviewHarness | undefined =>
	securityFinding(finding.title) ? (finding.raised ?? holder).reviewer : undefined;

/** What picks a run's seats: the reviewers seated, pick first, whether the level picked them, and the branch's sessions. */
interface Seating {
	seated: ReviewModel[];
	auto: boolean;
	/** Whether the PR's author cannot push to the base. */
	contributor: boolean;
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
 * level's first seat settles every open finding, whoever raised it, but a contributor's `Security pass:` finding, which
 * only the reviewer that raised it settles, in whichever seat, so no reviewer dismisses a threat another found.
 */
export function seatsFor({ seated, auto, contributor, sessions, opens, responses }: Seating): {
	seats: Seat[];
	kept: Session[];
} {
	const settler = (open: Open): number => {
		const reviewer = contributor ? soleSettler(open) : undefined;
		if (reviewer === undefined) return 0;
		const at = seated.findIndex((each) => each.harness === reviewer);
		if (at < 0)
			throw new ReviewInputError(
				`${reviewer} raised a Security pass: finding only it settles, and this run does not seat it; list it in this level of the host's models.json reviews, run on a host that does, or pass --new to review the whole change again (in an agent session, prefix QUEST_USER_ASKED=1 only when the user asked)`,
			);
		return at;
	};
	const settlers = auto ? opens.map(settler) : [];
	const seats = seated.map((reviewer, i): Seat => {
		const seat = i === 0 ? undefined : EXTRA_SEATS[i - 1]!;
		const session = sessionIn(sessions, reviewer, seat);
		const settles = opens.filter((each, at) =>
			auto ? settlers[at] === i : sameSeat(each.holder, { reviewer: reviewer.harness, seat }),
		);
		return { reviewer, ...(seat && { seat }), ...(session && { session }), settles };
	});
	// A run of --harness's reviewer alone keeps the others' sessions for the level's next run, and refuses to pass a head
	// while one of them has findings it cannot settle.
	const kept = auto ? [] : sessions.filter((each) => each !== seats[0]!.session);
	const unsettled = auto ? [] : opens.filter((each) => !seats[0]!.settles.includes(each));
	const held = [...new Map(unsettled.map(({ holder }) => [seatKey(holder), holder])).values()];
	if (held.length > 0) {
		const names = held.map((each) => `${each.reviewer}${each.seat ? ` (${each.seat})` : ""}`).join(" and ");
		const alone = held.every((each) => each.seat === undefined);
		throw new ReviewInputError(
			`${names} still ${held.length > 1 ? "have" : "has"} findings to settle on this branch; settle them in a run of the level's reviewers, without --harness,${alone ? " or of that reviewer with --harness," : ""} with --responses, or pass --new to drop them`,
		);
	}
	const resumes = auto ? sessions.length > 0 : seats[0]!.session !== undefined;
	if (!resumes && opens.length === 0 && responses !== undefined) {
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

/**
 * The run's rounds, in seat order, each blind to the other's findings. With nothing for the first seat to settle and
 * both due, as on a branch's first round, they run at once. Otherwise the second starts once the first settled the open
 * findings.
 */
export async function runSeats(
	shared: Omit<Shared, "signal" | "ready">,
	seats: readonly Seat[],
	responses: string | undefined,
	stop: AbortSignal | undefined,
	replace: (seat: Seat, error: ReviewerUnavailableError) => Seat,
): Promise<Seated[]> {
	const embeddedCredential = embeddedGitCredential(shared.root);
	if (embeddedCredential !== undefined)
		throw new ReviewRefusal(`${embeddedCredential}; remove it before running reviewers`);
	const [pick, second] = seats as [Seat, Seat?];
	if (second === undefined || pick.settles.length === 0) return seatTogether(shared, seats, responses, stop, replace);
	const [first] = (await seatTogether(shared, [pick], responses, stop, replace)) as [Seated];
	const { findings, reviewer, unchanged, earlier } = first.round;
	// A repeated round settled nothing here.
	const own = unchanged
		? []
		: findings.filter(({ raised }) => raised?.seat !== undefined && raised.reviewer !== reviewer);
	const past = remembered(shared.past, unchanged ? [] : (earlier?.findings ?? []));
	const [last] = (await seatTogether({ ...shared, past }, [second], responses, stop, replace, own)) as [Seated];
	return [first, last];
}

/**
 * Every seat's round at once, none spending a turn until every seat's CLI is ready. Recoverable seat outages replace
 * only their own seat, while failures that invalidate the run stop every in-flight reviewer. `own` is what the seats
 * raised before that another keeps open.
 */
async function seatTogether(
	shared: Omit<Shared, "signal" | "ready">,
	seats: readonly Seat[],
	responses: string | undefined,
	stop: AbortSignal | undefined,
	replace: (seat: Seat, error: ReviewerUnavailableError) => Seat,
	own: Finding[] = [],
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
	const ready = () => {
		if (signal.aborted) return Promise.reject(signal.reason);
		if (!released && --waiting === 0) {
			released = true;
			release();
		}
		return Promise.race([all, stopped]);
	};
	const results = await Promise.allSettled(
		seats.map((seat) =>
			(async () => {
				let current = seat;
				let retried = false;
				const retryBudget: RetryBudget = { retries: 0 };
				for (;;) {
					try {
						return await reviewWith({ ...shared, signal, ready }, current, responses, own, retryBudget);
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
interface Shared {
	root: string;
	branch: string;
	/** The level the run seats from, which an acceptance later checks each round against. */
	level: Size;
	alone: boolean;
	base: Round["base"];
	sized: { size: Size; from: string };
	change: Change;
	files: Instructions[];
	/** The base's REVIEW.md, if any. */
	rules: string | null;
	given: Session["given"];
	/** The PR author who cannot push to the base, which every reviewer of the run is told. */
	contributor: Contributor | null;
	/** Whether the PR's author is known to be able to push to the base; see `Context.trusted`. */
	trusted: boolean;
	/** A replay without Ask first would leave `--if-needed` asking for the same review again. */
	requireAttestation?: boolean;
	/** What the branch's earlier rounds settled without a fix, which no reviewer reports again as new. */
	past: Past[];
	/** The decisions the branch's earlier rounds flagged, which no reviewer lists again. */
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
	/** Runs the reviewers' CLIs, as child processes by default. */
	transport?: Transport;
	queued: (session: Spent) => void;
	/** Whether `--new` asked for new sessions, whose rounds never stand for a resumed one's. */
	fresh: boolean;
	/** The rounds a run that never finished left, for a seat whose every input still matches. */
	checkpoints?: Checkpoints;
	/** What a seat running `entry` was routed for. */
	routing?: (entry: ReviewModel) => Routing;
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
	round: Round;
	session: Session;
}

type Settings = Pick<Shared, "root" | "given" | "base" | "change" | "requireAttestation">;

export function matchesSeat(shared: Omit<Settings, "change">, seat: Seat): boolean {
	const { reviewer: picked, session: stored, seat: role } = seat;
	const { root, given } = shared;
	const previous = stored?.rounds.at(-1);
	const last = stored?.last;
	return (
		previous !== undefined &&
		last !== undefined &&
		!unread(last) &&
		(!shared.requireAttestation || last.askFirst !== undefined) &&
		sameSeat(stored!, { reviewer: picked.harness, seat: role }) &&
		stored!.given.instructions === given.instructions &&
		stored!.given.rules === given.rules &&
		sameModel(last.model, picked.model) &&
		last.effort === picked.effort &&
		last.base.ref === shared.base.ref &&
		present(root, previous.head)
	);
}

/**
 * Whether `seat`'s round continues its session, checking only what changed since the last: the same reviewer, base,
 * instructions, and REVIEW.md, a range the last round's covers, and its head still here to diff against. Anything else
 * starts a new review session that audits the whole change under the new rules, model, or base.
 */
export const continues = (shared: Settings, seat: Seat): boolean =>
	matchesSeat(shared, seat) && covers(shared.root, seat.session!.rounds.at(-1)!.mergeBase, shared.change.mergeBase);

/**
 * Whether the run can do without `seat`, a second one: its session still holds, and the change touches no file outside
 * those its last round's change did. The caller keeps the first seat running, which reads what changed since and settles
 * whatever either seat left open.
 */
export function sparable(shared: Settings, seat: Seat): boolean {
	const previous = seat.session?.rounds.at(-1);
	if (previous === undefined || !continues(shared, seat)) return false;
	const { root, change } = shared;
	const read = new Set(changedPaths(root, previous.mergeBase, previous.head));
	return changedPaths(root, change.mergeBase, change.head).every((path) => read.has(path));
}

/** A spared `session` once the first seat's round settled or carried its open findings, which now holds them. */
export function relieved(session: Session): Session {
	const { held: _, ...rest } = session;
	return { ...rest, rounds: [...session.rounds.slice(0, -1), { ...session.rounds.at(-1)!, findings: [] }] };
}

/** Whether `seat`'s last round of this very change left nothing open, so it stands as this one. */
export function repeats(shared: Settings, seat: Seat): boolean {
	const previous = seat.session?.rounds.at(-1);
	return (
		previous?.head === shared.change.head &&
		previous.mergeBase === shared.change.mergeBase &&
		previous.findings.length === 0 &&
		// A round whose findings another seat has since settled still reports them.
		seat.session!.last.findings.length === 0 &&
		seat.session!.given.body === shared.given.body &&
		continues(shared, seat)
	);
}

/**
 * One reviewer's round, running a fresh scoped check when nothing but the head changed. `own` is what it raised before
 * that another seat keeps open.
 */
async function reviewWith(
	shared: Shared,
	seat: Seat,
	responses: string | undefined,
	own: Finding[],
	retryBudget?: RetryBudget,
): Promise<Seated> {
	const { root, change, given, files } = shared;
	const { reviewer: picked, session: stored, settles, seat: role } = seat;
	const harness = picked.harness;
	const previous = stored?.rounds.at(-1);
	const earlier = settles.map((each) => each.finding);
	// Responses answer the findings the round settles. A reviewer settling none never sees them, since they may quote
	// another's findings.
	const answered = earlier.length > 0 ? responses : undefined;
	const last = stored?.last;
	const same = continues(shared, seat);
	if (earlier.length === 0 && repeats(shared, seat)) {
		// Another seat waits for this one before its round.
		shared.ready().catch(() => {});
		const { size, from: sizeFrom } = shared.sized;
		// The same model and effort reviewed this head, so the repeat covers it at this run's level, which a resize
		// may have raised; an acceptance checks each round's level.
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

	// What this round depends on: a run stopped by another seat already paid for the same one.
	const key = digest(
		JSON.stringify([
			version,
			picked,
			role ?? null,
			[change.mergeBase, change.head, shared.base.ref],
			[shared.level, shared.sized, shared.alone, shared.fresh, shared.trusted, shared.contributor !== null],
			given,
			shared.quest,
			shared.writers,
			previous === undefined ? null : [stored!.session, previous.head],
			settles.map(({ number, finding, holder, copy }) => [number, finding, holder, copy]),
			answered ?? null,
			own,
		]),
	);
	const finished = shared.checkpoints?.find(key);
	if (finished !== undefined) {
		shared.ready().catch(() => {});
		return finished;
	}

	const cli = await prepare(harness, root, shared.env, shared);
	await shared.ready();

	const replySchema = schema(earlier.length, shared.contributor !== null);
	const schemaFile = saveSchema(shared.dir, replySchema);
	// Each branch and seat has its own, so concurrent reviews never share one. Claude Code names it only after the prompt,
	// so it costs the cached system prompt nothing.
	const readable = diffDirectory(shared.env, `${shared.diffs}-${harness}${role ? `-${role}` : ""}`);
	const context: Context = {
		mergeBase: change.mergeBase,
		root,
		instructions: systemPrompt(files, shared.rules),
		model: picked.model,
		effort: picked.effort,
		schema: replySchema,
		schemaFile,
		env: cli.env,
		sandboxEnv: shared.env,
		...(cli.codexRoute && { codexRoute: cli.codexRoute }),
		readable,
		trusted: shared.trusted,
	};

	// Every round runs in a fresh CLI session, queued for a records flush whatever its turns end in, since each spent
	// tokens. Recording each round under its own CLI session ID lets Kixel Quest join every round's spend and sub-agents
	// directly while each open finding's `copy` still settles the earlier round's findings under its own session and round number.
	const started = Date.now();
	let ran: Fresh;
	try {
		rmSync(readable, { recursive: true, force: true });
		mkdirSync(readable, { recursive: true });
		const whole = `${change.mergeBase}..${change.head}`;
		const diff = roundDiff(context, change.empty, "change.patch", whole);
		const full = {
			...change,
			files,
			diff,
			earlier,
			responses: answered,
			numbers: settles.map((each) => each.number),
			own,
			past: shared.past,
			contributor: shared.contributor,
			quest: shared.quest,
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
		const routing = shared.routing?.(picked);
		ran = await freshRound({
			cli,
			harness,
			context,
			cwd: root,
			opening,
			earlier,
			contributor: shared.contributor !== null,
			opened: (id) =>
				shared.queued({
					harness,
					session: id,
					start: started,
					role: "reviewing",
					...(routing && { routing }),
				}),
			retryBudget,
		});
	} finally {
		rmSync(readable, { recursive: true, force: true });
	}
	const { checked, session: sessionId, usage } = ran;
	const {
		score,
		rationale,
		recommendation,
		findings: all,
		earlier: answers,
		decisions,
		askFirst,
		securityPass,
	} = checked;
	const self: SeatId = { reviewer: harness, ...(role && { seat: role }) };
	// The seat a finding this round settles is credited to, unless it is this one.
	const credit = ({ finding, holder }: Open) => {
		const raised = finding.raised ?? holder;
		return sameSeat(raised, self) ? {} : { raised };
	};
	// Only what the reviewer rated above low holds the head, and is numbered, answered, and settled next round. The
	// reviewer numbers the findings it settles from 1; the run numbers them across every seat.
	const above = all.filter((finding) => finding.severity !== "low");
	const found = above.map((finding) => {
		if (finding.carries === undefined) return finding;
		const open = settles[finding.carries - 1]!;
		return { ...finding, ...credit(open), carries: open.number };
	});
	const notes = all.filter((finding) => finding.severity === "low");
	// Each carried finding stands for the posted copy of the one it carries until a post stores it.
	const held = above.map(({ carries }) => (carries === undefined ? null : settles[carries - 1]!.copy));

	const rounds: Session["rounds"] = [
		...(same ? stored!.rounds : []),
		{
			head: change.head,
			mergeBase: change.mergeBase,
			level: shared.level,
			score,
			at: Date.now(),
			...(shared.alone && { alone: true }),
			findings: found,
			...(notes.length > 0 && { notes }),
		},
	];
	const earlierHead = previous?.head ?? settles[0]?.head;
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
		...(askFirst && { askFirst }),
		...(securityPass && { securityPass }),
		earlier:
			previous === undefined && settles.length === 0
				? null
				: {
						...(earlierHead !== undefined && { head: earlierHead }),
						findings: answers
							.sort((a, b) => a.finding - b.finding)
							.map(({ finding, disposition, reason }) => {
								const open = settles[finding - 1]!;
								const { raised: _, ...raw } = open.finding;
								return { ...raw, ...credit(open), number: open.number, disposition, reason };
							}),
					},
		unchanged: false,
	};
	const seated: Seated = {
		round,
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
	shared.checkpoints?.keep(key, seated);
	return seated;
}
