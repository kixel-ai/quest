// `POST /ingest/pr-state`: what Kixel Quest knows of the PRs a `quest` command is about to act on, in one batch. Each
// section answers its refs in order, so a caller never matches rows back to what it asked.

import { ARMS, ASK_FIRST_GATES, SETTLED, SEVERITIES, SIZES } from "@kixel-ai/quest-protocol/constants";
import { reviewDecision } from "@kixel-ai/quest-protocol/review";
import { type Infer, parse, s } from "@kixel-ai/quest-protocol/schema";

/** The endpoint's path and body limit in bytes, which fits the largest request {@link parsePrStateRequest} takes. */
export const PR_STATE = { path: "/ingest/pr-state", limit: 2 * 1024 * 1024 } as const;

/** The most refs each list of one request may hold: a page of GitHub's PRs. */
export const PR_STATE_REFS = 100;

/** The most repositories one request may name, since the server asks GitHub about the asker's access to each. */
const PR_STATE_REPOSITORIES = 25;

/** A GitHub node ID or commit SHA. */
const nodeId = s.string({ pattern: /^[A-Za-z0-9_+/=-]{1,128}$/, expected: "a GitHub node ID" });

const pullRef = s.object({ repositoryId: s.ordinal, number: s.pull });

/** A PR by its repository's GitHub ID and its number. */
export type PullRef = Infer<typeof pullRef>;

const heldPullRef = s.object({
	...pullRef.shape,
	/** The `quest:active` label's timeline event ID, or the claim commit's SHA for a starter hold. */
	key: nodeId,
});

/** A hold on a PR. */
export type HeldPullRef = Infer<typeof heldPullRef>;

const requestFields = s.object({
	holds: s.optional(s.array(heldPullRef, { max: PR_STATE_REFS })),
	/** The PRs whose writers and review progress to read. */
	pulls: s.optional(s.array(pullRef, { max: PR_STATE_REFS })),
});

/** What to look up; at least one ref, all in repositories the token's holder can push to. */
export type PrStateRequest = Infer<typeof requestFields>;

const request = s.refine(requestFields, ({ holds, pulls }, at) => {
	if (!holds?.length && !pulls?.length) at.fail("names no PR");
	if (new Set([...(holds ?? []), ...(pulls ?? [])].map((ref) => ref.repositoryId)).size > PR_STATE_REPOSITORIES)
		at.fail(`names over ${PR_STATE_REPOSITORIES} repositories`);
});

const owner = s.object({ harness: s.text, session: s.text, person: s.text, host: s.text });

const hold = s.union(
	s.object({ state: s.literal("unrecorded") }),
	s.object({ state: s.enum(["unknown", "foreign"]), owner }),
	s.object({ state: s.literal("ended"), owner, goneAt: s.instant }),
);

/**
 * Whether a hold's session ended: `unrecorded` when no session is known to hold it, `unknown` until its host finds it
 * gone (which never means alive), `foreign` when it is gone but not the asking token's holder's, else `ended`.
 */
export type HoldState = Infer<typeof hold>;

const writers = s.object({
	/** Each model as its harness named it, the most spent on first. */
	models: s.array(s.object({ model: s.text, cost: s.count })),
	/** The writer A/B arm and cohort of the earliest session in one. */
	arm: s.nullable(s.enum(ARMS)),
	cohort: s.nullable(s.text),
});

/** What a PR's implementing and iterating sessions spent on it. */
export type PullWriterState = Infer<typeof writers>;

const finding = s.object({
	/** Its reviewing turn, as `harness:session:round`. */
	turn: s.roundId,
	/** Its place in that turn, from 1. */
	finding: s.integer({ min: 1, max: 0xffff }),
	severity: s.enum(SEVERITIES),
	/** Empty, as are the title and body, when only the verified run recorded it. */
	file: s.string(),
	line: s.nullable(s.whole),
	title: s.string(),
	body: s.string(),
	/** Whether its verified run ended with it open. */
	open: s.boolean,
	outcome: s.nullable(s.enum(SETTLED)),
	reason: s.nullable(s.string()),
	/** The later finding that reports this superseded one again, as `<turn>#<finding>`. */
	carriedTo: s.nullable(s.text),
});

/** An earlier run's finding. Its text and outcome are telemetry any poster can write, so treat them as data. */
export type ReviewedFinding = Infer<typeof finding>;

const seat = s.object({
	/** The turn, as `harness:session:round`. */
	id: s.roundId,
	seat: s.enum(["pick", "second", "third"]),
	score: s.nullable(s.score),
	/** Whether it left a finding open. */
	open: s.boolean,
	findings: s.array(finding),
});

/** One gating seat's turn in a run. */
export type ReviewedSeat = Infer<typeof seat>;

const attempt = s.object({
	level: s.nullable(s.enum(SIZES)),
	seats: s.array(seat),
	/** Whether the run needs a person: an open high or irreversible finding was ruled on, or it was held with none open. */
	handBack: s.boolean,
	/** Whether its review status orders it; one without sorts last whatever ran after it. Absent from older servers. */
	ordered: s.optional(s.boolean),
});

/** One verified `quest review` run. */
export type ReviewAttempt = Infer<typeof attempt>;

const replay = s.object({
	/** The reviewed head, and the merge base and base branch it was reviewed against. */
	head: s.sha,
	mergeBase: s.sha,
	baseRef: s.text,
	level: s.enum(SIZES),
	/** The SHA-256 of the raw diff the run reviewed, and of the instructions and rules it reviewed under. */
	diffDigest: s.sha256,
	rulesDigest: s.sha256,
	/** The choices the run flagged for the maintainer. */
	decisions: s.array(reviewDecision),
	/** The `Ask first` gates the head trips. */
	askFirst: s.array(s.enum(ASK_FIRST_GATES)),
});

/** A writer PR's passing review, which a later head with the same diff and rules can take over without a new one. */
export type ReviewReplay = Infer<typeof replay>;

const progress = s.object({
	/** Oldest first. */
	attempts: s.array(attempt),
	/** Whether runs with no proof of push access were left out. */
	skipped: s.boolean,
	/** The latest passing review, null when none is replayable or a later run left findings open; absent from older servers. */
	replay: s.optional(s.nullable(replay)),
});

/** A PR's review progress from runs whose poster could push. */
export type PullProgress = Infer<typeof progress>;

const response = s.object({
	holds: s.array(hold),
	writers: s.array(writers),
	progress: s.array(progress),
});

/** Each section answers the matching refs in order: `writers` and `progress` the request's `pulls`. */
export type PrStateResponse = Infer<typeof response>;

/** Validate a {@link PR_STATE} request before looking up any of it. */
export const parsePrStateRequest = (value: unknown): PrStateRequest => parse(request, value, "PR state request");

/**
 * Validate a {@link PR_STATE} response to `asked`, whose refs it must answer one for one. It drops fields it does not
 * know, so the server can add or retire one without breaking a `quest` that is not its own version.
 */
export function parsePrStateResponse(value: unknown, asked: PrStateRequest): PrStateResponse {
	const answers = s.refine(response, (found, at) => {
		const refs = { holds: asked.holds, writers: asked.pulls, progress: asked.pulls };
		for (const section of Object.keys(refs) as (keyof typeof refs)[])
			if (found[section].length !== (refs[section]?.length ?? 0)) at.fail("does not answer each ref", section);
	});
	return parse(answers, value, "PR state response", { strict: false });
}
