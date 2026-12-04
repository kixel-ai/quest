import { parser } from "./parse";

// A merge-queue post, `POST /ingest/queue`: the candidate state changes the `quest land` daemon saw since its last post.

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
	state: QueueState;
	/** When it entered `state`, ISO 8601 UTC. */
	at: string;
	/** How long it spent in the state it left, in ms; null when the daemon did not see it enter that state. */
	durationMs: number | null;
	/** Why it was dropped, or another state's note; null for none. */
	reason: string | null;
}

/** What the daemon posts at once: events in the one repository whose GitHub ID it carries. */
export interface QueueUpload {
	repositoryId: number;
	events: QueueEvent[];
}

const { fail, isObject, text, maybe, instant, oneOf, exact, pull, repository, sha } = parser("queue post");

const ms = (value: unknown, field: string): number =>
	Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : fail(field);

function event(value: unknown): QueueEvent {
	if (!isObject(value)) return fail("an event");
	exact(value, ["repository", "base", "number", "candidate", "state", "at", "durationMs", "reason"], "an event");
	const reason = maybe(value.reason, "an event's reason");
	if (reason !== null && reason.length > QUEUE_REASON_LIMIT)
		fail(`an event's reason is longer than ${QUEUE_REASON_LIMIT} characters`);
	return {
		repository: repository(value.repository, "an event's repository"),
		base: text(value.base, "an event's base"),
		number: pull(value.number, "an event's number"),
		candidate: sha(value.candidate, "an event's candidate"),
		state: oneOf(value.state, QUEUE_STATES, "an event's state"),
		at: instant(value.at, "an event's time"),
		durationMs: value.durationMs === null ? null : ms(value.durationMs, "an event's duration"),
		reason,
	};
}

/**
 * A queue post's body, failing whole on any malformed event, more than {@link QUEUE_EVENT_LIMIT}, or events naming more
 * than one repository.
 */
export function parseQueue(value: unknown): QueueUpload {
	if (!isObject(value)) return fail("not an object");
	exact(value, ["repositoryId", "events"], "the post");
	const repositoryId = pull(value.repositoryId, "the post's repository ID");
	if (!Array.isArray(value.events)) return fail("the post has no event list");
	if (value.events.length > QUEUE_EVENT_LIMIT) fail(`the post holds more than ${QUEUE_EVENT_LIMIT} events`);
	const events = value.events.map(event);
	const key = (e: QueueEvent) => JSON.stringify([e.repository, e.base, e.number, e.at, e.candidate, e.state]);
	if (new Set(events.map(key)).size !== events.length) fail("the post holds an event twice");
	if (new Set(events.map((e) => e.repository)).size > 1) fail("the post names more than one repository");
	return { repositoryId, events };
}
