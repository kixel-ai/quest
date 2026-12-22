import { parser } from "@kixel-ai/quest-protocol/parse";

// A merge-queue post, `POST /ingest/queue`: the transitions and current queue the `quest land` daemon saw.

/** A candidate's state: waiting its turn, under test, merged into its base, or dropped from the queue. */
export const QUEUE_STATES = ["queued", "testing", "landed", "dropped"] as const;
export type QueueState = (typeof QUEUE_STATES)[number];

/** The most events one post carries; a daemon that fell further behind sends the rest in later posts. */
export const QUEUE_EVENT_LIMIT = 1000;

/** The longest `reason` a post keeps, in characters. */
export const QUEUE_REASON_LIMIT = 2000;

/** One candidate's change of state. */
export interface QueueEvent {
	/** The base repository as lowercase `owner/repo`. */
	repository: string;
	/** The branch it lands on, such as `main`. */
	base: string;
	number: number;
	/** The PR head the queue is testing or landed, as a full SHA. */
	candidate: string;
	/** The commit of every landing, even when equal to the candidate. Older senders omit it. */
	commit?: string;
	state: QueueState;
	/** When it entered `state`, ISO 8601 UTC. */
	at: string;
	/** How long it spent in the state it left, in ms; null when the daemon did not see it enter that state. */
	durationMs: number | null;
	/** Why it was dropped, or another state's note; null for none. */
	reason: string | null;
}

/** A complete poll of eligible candidates on one base, excluding PRs awaiting approval. */
export interface QueueSnapshot {
	repository: string;
	base: string;
	/** Observation time, ISO 8601 UTC, including when the queue is empty. */
	at: string;
	entries: ({ number: number; enqueuedAt: string } & (
		| { state: "queued" }
		| { state: "testing"; testingSince: string }
	))[];
}

/** One repository's transitions and, independently, a refresh of one base's live queue. */
export interface QueueUpload {
	repositoryId: number;
	events: QueueEvent[];
	snapshot?: QueueSnapshot;
}

const { fail, isObject, text, maybe, instant, oneOf, exact, pull, repository, sha, whole } = parser("queue post");

function event(value: unknown): QueueEvent {
	if (!isObject(value)) return fail("an event");
	exact(
		value,
		["repository", "base", "number", "candidate", "commit", "state", "at", "durationMs", "reason"],
		"an event",
	);
	const reason = maybe(value.reason, "an event's reason");
	if (reason !== null && reason.length > QUEUE_REASON_LIMIT)
		fail(`an event's reason is longer than ${QUEUE_REASON_LIMIT} characters`);
	const state = oneOf(value.state, QUEUE_STATES, "an event's state");
	const commit = "commit" in value && value.commit !== undefined ? sha(value.commit, "an event's commit") : undefined;
	if (commit !== undefined && state !== "landed") fail("an event carries a landed commit without state landed");
	return {
		repository: repository(value.repository, "an event's repository"),
		base: text(value.base, "an event's base"),
		number: pull(value.number, "an event's number"),
		candidate: sha(value.candidate, "an event's candidate"),
		...(commit !== undefined && { commit }),
		state,
		at: instant(value.at, "an event's time"),
		durationMs: value.durationMs === null ? null : whole(value.durationMs, "an event's duration"),
		reason,
	};
}

function snapshot(value: unknown): QueueSnapshot {
	if (!isObject(value)) return fail("the snapshot");
	exact(value, ["repository", "base", "at", "entries"], "the snapshot");
	const at = instant(value.at, "the snapshot's time");
	if (!Array.isArray(value.entries)) return fail("the snapshot's entries");
	const entries = value.entries.map((entry: unknown): QueueSnapshot["entries"][number] => {
		if (!isObject(entry)) return fail("a queue entry");
		const state = oneOf(entry.state, ["queued", "testing"] as const, "a queue entry's state");
		const fields = ["number", "state", "enqueuedAt"];
		if (state === "testing") fields.push("testingSince");
		exact(entry, fields, "a queue entry");
		const number = pull(entry.number, "a queue entry's number");
		const enqueuedAt = instant(entry.enqueuedAt, "a queue entry's enqueue time");
		if (Date.parse(enqueuedAt) > Date.parse(at)) fail("an entry was queued after the snapshot");
		if (state === "queued") return { number, state, enqueuedAt };
		const testingSince = instant(entry.testingSince, "a queue entry's test start");
		if (Date.parse(testingSince) < Date.parse(enqueuedAt) || Date.parse(testingSince) > Date.parse(at))
			fail("an entry's test start is outside its time in the queue");
		return { number, state, enqueuedAt, testingSince };
	});
	if (new Set(entries.map((e) => e.number)).size !== entries.length) fail("the snapshot holds a PR twice");
	return {
		repository: repository(value.repository, "the snapshot's repository"),
		base: text(value.base, "the snapshot's base"),
		at,
		entries,
	};
}

/** A queue post's body, failing whole on malformed fields or multiple repositories. */
export function parseQueue(value: unknown): QueueUpload {
	if (!isObject(value)) return fail("not an object");
	exact(value, ["repositoryId", "events", "snapshot"], "the post");
	const repositoryId = pull(value.repositoryId, "the post's repository ID");
	if (!Array.isArray(value.events)) return fail("the post has no event list");
	if (value.events.length > QUEUE_EVENT_LIMIT) fail(`the post holds more than ${QUEUE_EVENT_LIMIT} events`);
	const events = value.events.map(event);
	const key = (e: QueueEvent) => JSON.stringify([e.repository, e.base, e.number, e.at, e.candidate, e.state]);
	if (new Set(events.map(key)).size !== events.length) fail("the post holds an event twice");
	const upload: QueueUpload = { repositoryId, events };
	if ("snapshot" in value) upload.snapshot = snapshot(value.snapshot);
	const repo = upload.snapshot?.repository ?? events[0]?.repository;
	if (events.some((e) => e.repository !== repo)) fail("the post names more than one repository");
	return upload;
}
