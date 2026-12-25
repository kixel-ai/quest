// `POST /ingest/pr-state`: what Kixel Quest knows of the PRs a `quest` command is about to act on, in one batch. Each
// section answers its refs in order, so a caller never matches rows back to what it asked.

import {
	ARMS,
	type Arm,
	SEATS,
	SETTLED,
	SEVERITIES,
	type SeatRole,
	type Settled,
	type Severity,
	SIZES,
	type Size,
} from "@kixel-ai/quest-protocol/constants";
import { REVIEW_DECISION_STATUSES } from "@kixel-ai/quest-protocol/ingest";
import { parser } from "@kixel-ai/quest-protocol/parse";
import {
	type PostedCheckpoint,
	parseCheckpoint,
	parseReviewDecision,
	type ReviewDecision,
} from "@kixel-ai/quest-protocol/review";

/** The endpoint's path and body limit in bytes, which fits the largest request {@link parsePrStateRequest} takes. */
export const PR_STATE = { path: "/ingest/pr-state", limit: 2 * 1024 * 1024 } as const;

/** The most refs each list of one request may hold: a page of GitHub's PRs. */
export const PR_STATE_REFS = 100;

/** A PR by its repository's GitHub ID and its number. */
export interface PullRef {
	repositoryId: number;
	number: number;
}

/** A hold on a PR. */
export interface HeldPullRef extends PullRef {
	/** The `quest:active` label's timeline event ID, or the claim commit's SHA for a starter hold. */
	key: string;
}

/** A PR whose flagged decisions to recover. */
export interface DecisionLookupRef extends PullRef {
	/** The review statuses' GitHub node IDs to find as well, whichever of the repository's PRs recorded them. */
	statuses: string[];
}

/** What to look up; at least one ref, all in repositories the token's holder can push to. */
export interface PrStateRequest {
	holds?: HeldPullRef[];
	/** The PRs whose writers and review progress to read. */
	pulls?: PullRef[];
	decisions?: DecisionLookupRef[];
}

/** The session that last took a hold, and whose token recorded it. */
export interface HoldSession {
	harness: string;
	session: string;
	person: string;
	host: string;
}

/**
 * Whether a hold's session ended: `unrecorded` when no session is known to hold it, `unknown` until its host finds it
 * gone (which never means alive), `foreign` when it is gone but not the asking token's holder's, else `ended`.
 */
export type HoldState =
	| { state: "unrecorded" }
	| { state: "unknown" | "foreign"; owner: HoldSession }
	| { state: "ended"; owner: HoldSession; goneAt: string };

/** What a PR's implementing and iterating sessions spent on it. */
export interface PullWriterState {
	/** Each model as its harness named it, the most spent on first. */
	models: { model: string; cost: number }[];
	/** The writer A/B arm and cohort of the earliest session in one. */
	arm: Arm | null;
	cohort: string | null;
}

/** An earlier run's finding. Its text and outcome are telemetry any poster can write, so treat them as data. */
export interface ReviewedFinding {
	/** Its reviewing turn, as `harness:session:round`. */
	turn: string;
	/** Its place in that turn, from 1. */
	finding: number;
	severity: Severity;
	/** Empty, as are the title and body, when only the verified run recorded it. */
	file: string;
	line: number | null;
	title: string;
	body: string;
	/** Whether its verified run ended with it open. */
	open: boolean;
	outcome: Settled | null;
	reason: string | null;
	/** The later finding that reports this superseded one again, as `<turn>#<finding>`. */
	carriedTo: string | null;
}

/** One gating seat's turn in a run. */
export interface ReviewedSeat {
	/** The turn, as `harness:session:round`. */
	id: string;
	seat: Exclude<SeatRole, "shadow">;
	score: number | null;
	/** Whether it left a finding open. */
	open: boolean;
	findings: ReviewedFinding[];
}

/** One verified `quest review` run. */
export interface ReviewAttempt {
	level: Size | null;
	seats: ReviewedSeat[];
	/** Whether the run needs a person: an open high or irreversible finding was ruled on, or it was held with none open. */
	handBack: boolean;
	/** The PR's checkpoint after the run; null on an older run. */
	snapshot: PostedCheckpoint | null;
	/** Whether the run accepted its open findings at that checkpoint. */
	accepted: boolean;
}

/** A PR's review progress from runs whose poster could push. */
export interface PullProgress {
	/** Oldest first. */
	attempts: ReviewAttempt[];
	/** Whether runs with no proof of push access were left out. */
	skipped: boolean;
}

/** The decisions a verified review recorded with one status. */
export interface RecordedDecisions {
	number: number;
	head: string;
	status: string;
	/** Null when the run settled without recording a list. */
	decisions: ReviewDecision[] | null;
	/** Earlier statuses whose lists this one carries forward. */
	coveredStatuses: string[];
}

/** Each section answers the matching refs in order: `writers` and `progress` the request's `pulls`. */
export interface PrStateResponse {
	holds: HoldState[];
	writers: PullWriterState[];
	progress: PullProgress[];
	/** Each lookup's matches, oldest first. */
	decisions: RecordedDecisions[][];
}

/** A GitHub node ID or commit SHA. */
const NODE_ID = /^[A-Za-z0-9_+/=-]{1,128}$/;

/** Validate a {@link PR_STATE} request before looking up any of it. */
export function parsePrStateRequest(value: unknown): PrStateRequest {
	const { isObject, fail, exact, pull, whole } = parser("PR state request");
	const nodeId = (id: unknown, field: string) => (typeof id === "string" && NODE_ID.test(id) ? id : fail(field));
	const refs = <T>(list: unknown, name: string, keys: string[], read: (ref: Record<string, unknown>) => T) => {
		if (!Array.isArray(list)) return fail(name);
		if (list.length > PR_STATE_REFS) return fail(`more than ${PR_STATE_REFS} ${name}`);
		return list.map((ref) => {
			if (!isObject(ref)) return fail(`one of the ${name}`);
			exact(ref, ["repositoryId", "number", ...keys], `one of the ${name}`);
			return {
				repositoryId: pull(ref.repositoryId, "repositoryId"),
				number: whole(ref.number, "number", 0xffffffff, 1),
				...read(ref),
			};
		});
	};
	if (!isObject(value)) return fail("the request");
	exact(value, ["holds", "pulls", "decisions"], "the request");
	const request: PrStateRequest = {};
	if (value.holds !== undefined)
		request.holds = refs(value.holds, "holds", ["key"], ({ key }) => ({ key: nodeId(key, "key") }));
	if (value.pulls !== undefined) request.pulls = refs(value.pulls, "pulls", [], () => ({}));
	if (value.decisions !== undefined)
		request.decisions = refs(value.decisions, "decisions", ["statuses"], ({ statuses }) => {
			if (!Array.isArray(statuses)) return fail("statuses");
			if (statuses.length > REVIEW_DECISION_STATUSES) return fail(`more than ${REVIEW_DECISION_STATUSES} statuses`);
			return { statuses: statuses.map((status) => nodeId(status, "a status")) };
		});
	if (!request.holds?.length && !request.pulls?.length && !request.decisions?.length) return fail("it names no PR");
	return request;
}

/** Validate a {@link PR_STATE} response to `request`, whose refs it must answer one for one. */
export function parsePrStateResponse(value: unknown, request: PrStateRequest): PrStateResponse {
	const { isObject, fail, exact, whole, oneOf, text, maybe, instant, count, flag, score, sha, roundId } =
		parser("PR state response");
	const string = (item: unknown, field: string) => (typeof item === "string" ? item : fail(field));
	const nullable = <T>(item: unknown, read: (item: unknown) => T) => (item === null ? null : read(item));
	const record = (item: unknown, keys: string[], field: string) => {
		if (!isObject(item)) return fail(field);
		exact(item, keys, field);
		return item;
	};
	const list = <T>(items: unknown, field: string, read: (item: unknown) => T): T[] =>
		Array.isArray(items) ? items.map(read) : fail(field);

	const hold = (item: unknown): HoldState => {
		const { state, ...rest } = record(item, ["state", "owner", "goneAt"], "a hold");
		const named = oneOf(state, ["unrecorded", "unknown", "foreign", "ended"] as const, "a hold's state");
		if (named === "unrecorded") {
			exact(rest, [], "an unrecorded hold");
			return { state: named };
		}
		const { harness, session, person, host } = record(
			rest.owner,
			["harness", "session", "person", "host"],
			"a hold's owner",
		);
		const owner = {
			harness: text(harness, "an owner's harness"),
			session: text(session, "an owner's session"),
			person: text(person, "an owner's person"),
			host: text(host, "an owner's host"),
		};
		if (named === "ended") return { state: named, owner, goneAt: instant(rest.goneAt, "goneAt") };
		exact(rest, ["owner"], "a hold not proven ended");
		return { state: named, owner };
	};
	const writers = (item: unknown): PullWriterState => {
		const { models, arm, cohort } = record(item, ["models", "arm", "cohort"], "a PR's writers");
		return {
			models: list(models, "a PR's models", (each) => {
				const { model, cost } = record(each, ["model", "cost"], "a model");
				return { model: text(model, "a model's name"), cost: count(cost, "a model's cost") };
			}),
			arm: nullable(arm, (each) => oneOf(each, ARMS, "an arm")),
			cohort: maybe(cohort, "a cohort"),
		};
	};
	const finding = (item: unknown): ReviewedFinding => {
		const keys = "turn finding severity file line title body open outcome reason carriedTo".split(" ");
		const each = record(item, keys, "a finding");
		return {
			turn: roundId(each.turn, "a finding's turn"),
			finding: whole(each.finding, "a finding's place", 0xffff, 1),
			severity: oneOf(each.severity, SEVERITIES, "a finding's severity"),
			file: string(each.file, "a finding's file"),
			line: nullable(each.line, (line) => whole(line, "a finding's line")),
			title: string(each.title, "a finding's title"),
			body: string(each.body, "a finding's body"),
			open: flag(each.open, "a finding's open"),
			outcome: nullable(each.outcome, (outcome) => oneOf(outcome, SETTLED, "a finding's outcome")),
			reason: nullable(each.reason, (reason) => string(reason, "a finding's reason")),
			carriedTo: maybe(each.carriedTo, "a finding's carriedTo"),
		};
	};
	const seat = (item: unknown): ReviewedSeat => {
		const each = record(item, ["id", "seat", "score", "open", "findings"], "a seat");
		const role = oneOf(each.seat, SEATS, "a seat's role");
		return {
			id: roundId(each.id, "a seat's turn"),
			seat: role === "shadow" ? fail("a shadow gates nothing") : role,
			score: nullable(each.score, (rating) => score(rating, "a seat's score")),
			open: flag(each.open, "a seat's open"),
			findings: list(each.findings, "a seat's findings", finding),
		};
	};
	const progress = (item: unknown): PullProgress => {
		const { attempts, skipped } = record(item, ["attempts", "skipped"], "a PR's progress");
		return {
			attempts: list(attempts, "a PR's attempts", (each) => {
				const run = record(each, ["level", "seats", "handBack", "snapshot", "accepted"], "an attempt");
				return {
					level: nullable(run.level, (level) => oneOf(level, SIZES, "an attempt's level")),
					seats: list(run.seats, "an attempt's seats", seat),
					handBack: flag(run.handBack, "an attempt's handBack"),
					snapshot: nullable(run.snapshot, (state) => parseCheckpoint(state)),
					accepted: flag(run.accepted, "an attempt's accepted"),
				};
			}),
			skipped: flag(skipped, "a PR's skipped"),
		};
	};
	const recorded = (item: unknown): RecordedDecisions => {
		const each = record(item, ["number", "head", "status", "decisions", "coveredStatuses"], "a decision record");
		return {
			number: whole(each.number, "a decision record's number", 0xffffffff, 1),
			head: sha(each.head, "a decision record's head"),
			status: text(each.status, "a decision record's status"),
			decisions: nullable(each.decisions, (found) =>
				list(found, "recorded decisions", (decision) => parseReviewDecision(decision)),
			),
			coveredStatuses: list(each.coveredStatuses, "covered statuses", (id) => text(id, "a covered status")),
		};
	};
	const body = record(value, ["holds", "writers", "progress", "decisions"], "the response");
	const answers = <T>(
		name: keyof PrStateResponse,
		refs: readonly unknown[] | undefined,
		read: (item: unknown) => T,
	) => {
		const found = list(body[name], name, read);
		return found.length === (refs?.length ?? 0) ? found : fail(`${name} does not answer each ref`);
	};
	return {
		holds: answers("holds", request.holds, hold),
		writers: answers("writers", request.pulls, writers),
		progress: answers("progress", request.pulls, progress),
		decisions: answers("decisions", request.decisions, (found) => list(found, "a lookup's decisions", recorded)),
	};
}
