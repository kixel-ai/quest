import { type Infer, parse, s } from "@kixel-ai/quest-protocol/schema";

// A merge-queue post, `POST /ingest/queue`: the transitions and current queue the `quest land` daemon saw.

/** A candidate's state: waiting its turn, under test, merged into its base, or dropped from the queue. */
export const QUEUE_STATES = ["queued", "testing", "landed", "dropped"] as const;
export type QueueState = (typeof QUEUE_STATES)[number];

/** The most events one post carries; a daemon that fell further behind sends the rest in later posts. */
export const QUEUE_EVENT_LIMIT = 1000;

/** The longest `reason` a post keeps, in characters. */
export const QUEUE_REASON_LIMIT = 2000;

/** The most failing jobs a dropped event names, and the most failed units each of them names. */
export const QUEUE_FAILURE_LIMIT = 100;

/** The longest name a failing job, its workflow, step, or unit keeps, in characters. */
export const QUEUE_NAME_LIMIT = 200;

const name = s.string({ min: 1, max: QUEUE_NAME_LIMIT });

const failure = s.object({
	workflow: name,
	job: name,
	/** The first step that failed, or null when none did, as when the job never started. */
	step: s.nullable(name),
	/** The units its log reports failed, from its `quest: <unit> failed` lines. */
	units: s.array(name, { max: QUEUE_FAILURE_LIMIT }),
});

/** One job that failed a dropped candidate's queue build. */
export type QueueFailure = Infer<typeof failure>;

const event = s.object({
	/** The base repository as lowercase `owner/repo`. */
	repository: s.repository,
	/** The branch it lands on, such as `main`. */
	base: s.text,
	number: s.ordinal,
	/** The PR head the queue is testing or landed, as a full SHA. */
	candidate: s.sha,
	/** The commit of every landing, even when equal to the candidate. Older senders omit it. */
	commit: s.optional(s.sha),
	state: s.enum(QUEUE_STATES),
	/** When it entered `state`, ISO 8601 UTC. */
	at: s.instant,
	/** How long it spent in the state it left, in ms; null when the daemon did not see it enter that state. */
	durationMs: s.nullable(s.whole),
	/** Why it was dropped, or another state's note; null for none. */
	reason: s.nullable(s.string({ min: 1, max: QUEUE_REASON_LIMIT })),
	/** The jobs that failed a dropped candidate's build. */
	failures: s.optional(s.array(failure, { max: QUEUE_FAILURE_LIMIT })),
});

/** One candidate's change of state. */
export type QueueEvent = Infer<typeof event>;

const waiting = { number: s.ordinal, enqueuedAt: s.instant };
const snapshot = s.object({
	repository: s.repository,
	base: s.text,
	/** Observation time, ISO 8601 UTC, including when the queue is empty. */
	at: s.instant,
	entries: s.array(
		s.union(
			s.object({ ...waiting, state: s.literal("queued") }),
			s.object({ ...waiting, state: s.literal("testing"), testingSince: s.instant }),
		),
		{ unique: (entry) => entry.number },
	),
});

/** A complete poll of eligible candidates on one base, excluding PRs awaiting approval. */
export type QueueSnapshot = Infer<typeof snapshot>;

const post = s.object({
	repositoryId: s.ordinal,
	events: s.array(
		s.refine(event, ({ commit, failures, state }, at) => {
			if (commit !== undefined && state !== "landed") at.fail("is set without state landed", "commit");
			if (failures !== undefined && state !== "dropped") at.fail("is set without state dropped", "failures");
		}),
		{
			max: QUEUE_EVENT_LIMIT,
			unique: (e) => JSON.stringify([e.repository, e.base, e.number, e.at, e.candidate, e.state]),
		},
	),
	snapshot: s.optional(
		s.refine(snapshot, ({ at: seen, entries }, at) => {
			for (const [index, entry] of entries.entries()) {
				const [queued, now] = [Date.parse(entry.enqueuedAt), Date.parse(seen)];
				if (queued > now) at.fail("is after the snapshot", "entries", index, "enqueuedAt");
				if (entry.state === "queued") continue;
				const testing = Date.parse(entry.testingSince);
				if (testing < queued || testing > now)
					at.fail("is outside its time in the queue", "entries", index, "testingSince");
			}
		}),
	),
});

/** One repository's transitions and, independently, a refresh of one base's live queue. */
export type QueueUpload = Infer<typeof post>;

const upload = s.refine(post, ({ events, snapshot }, at) => {
	const repository = snapshot?.repository ?? events[0]?.repository;
	if (events.some((each) => each.repository !== repository)) at.fail("names more than one repository");
});

/** A queue post's body, failing whole on malformed fields or multiple repositories. */
export const parseQueue = (value: unknown): QueueUpload => parse(upload, value, "queue post");
