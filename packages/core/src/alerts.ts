import { parser } from "@kixel-ai/quest-protocol/parse";

// What an alert receiver did with the alerts it took, as it posts to `POST /ingest/alerts`. The sources and keys are
// those of the alerts themselves: ci-alert.yml's, `quest land --alert-url`'s, and hosts' own.

const DAY = 86_400_000;

/** How old an event may be, in ms: past the longest window any view reads. */
export const ALERT_AGE = 30 * DAY;

/** How far the receiver's clock may run ahead of the server's. */
const SKEW = 5 * 60_000;

/** The most events one post carries; a receiver further behind sends the rest in later posts. */
export const ALERT_EVENT_LIMIT = 1000;

/** The longest each text field may be, in characters. */
export const ALERT_TEXT_LIMITS = {
	id: 1024,
	host: 200,
	key: 512,
	title: 512,
	threadId: 200,
	model: 200,
	reason: 2000,
} as const;

/** What raised an alert. */
export const ALERT_SOURCES = ["host", "ci", "queue", "red_suite", "landing_check"] as const;
export type AlertSource = (typeof ALERT_SOURCES)[number];

/**
 * What happened to an alert. `received` counts every post the receiver took, and `started`, `deduped` or `followed_up`
 * then says what it did with it. `resolved_ops` and `pr_merged` resolve the alert, `escalated` hands it to a person,
 * and `fallback_discord` means nothing was dispatched, only announced.
 */
export const ALERT_ACTIONS = [
	"received",
	"deduped",
	"started",
	"followed_up",
	"retried",
	"resolved_ops",
	"pr_opened",
	"pr_merged",
	"escalated",
	"fallback_discord",
] as const;
export type AlertAction = (typeof ALERT_ACTIONS)[number];

/** One step of one alert's remediation. A resend under the same repository, id, action, and time replaces it. */
export interface AlertEvent {
	/** `<key>:<cycle>`, shared by every event from an alert's first post to its resolution. */
	id: string;
	/** When it happened, ISO 8601 UTC. */
	at: string;
	source: AlertSource;
	/** The repository remediated, as lowercase `owner/repo`. */
	repository: string;
	/** The host the alert is about. */
	host?: string;
	/** The alert's own `key`, which repeats of one failure share. */
	key: string;
	title: string;
	action: AlertAction;
	/** The agent thread working on it. */
	threadId?: string;
	/** The fix's PR in `repository`, which `pr_opened` and `pr_merged` require. */
	pr?: number;
	model?: string;
	/** How long the action took, in ms. */
	durationMs?: number;
	reason?: string;
}

/** A post's events. */
export interface AlertUpload {
	events: AlertEvent[];
}

const { fail, isObject, instant, oneOf, exact, repository, whole } = parser("alert post");

function line(value: unknown, field: keyof typeof ALERT_TEXT_LIMITS): string {
	const limit = ALERT_TEXT_LIMITS[field];
	return typeof value === "string" && value !== "" && value.length <= limit && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)
		? value
		: fail(`an event's ${field} is not one line of at most ${limit} characters`);
}

/** Check a post's events against `now` (epoch ms), keeping all of them or throwing an error naming the bad field. */
export function parseAlertEvents(value: unknown, now: number): AlertUpload {
	if (!isObject(value)) return fail("not an object");
	exact(value, ["events"], "the post");
	const list = value.events;
	if (!Array.isArray(list) || list.length === 0 || list.length > ALERT_EVENT_LIMIT)
		return fail(`events is not an array of 1 to ${ALERT_EVENT_LIMIT} events`);
	const events = list.map((e: unknown): AlertEvent => {
		if (!isObject(e)) return fail("an event is not an object");
		exact(
			e,
			[
				...["id", "at", "source", "repository", "host", "key", "title", "action"],
				...["threadId", "pr", "model", "durationMs", "reason"],
			],
			"an event",
		);
		const at = instant(e.at, "an event's at");
		const ms = Date.parse(at);
		if (ms < now - ALERT_AGE || ms > now + SKEW) fail("an event's at is not within the last 30 days");
		const key = line(e.key, "key");
		const id = line(e.id, "id");
		if (!id.startsWith(`${key}:`) || id.length === key.length + 1)
			fail("an event's id is not its key, `:`, and a cycle");
		const action = oneOf(e.action, ALERT_ACTIONS, "an event's action");
		if (e.pr === undefined && (action === "pr_opened" || action === "pr_merged"))
			fail(`a ${action} event lacks its pr`);
		return {
			id,
			at,
			source: oneOf(e.source, ALERT_SOURCES, "an event's source"),
			repository: repository(e.repository, "an event's repository"),
			...(e.host !== undefined && { host: line(e.host, "host") }),
			key,
			title: line(e.title, "title"),
			action,
			...(e.threadId !== undefined && { threadId: line(e.threadId, "threadId") }),
			...(e.pr !== undefined && { pr: whole(e.pr, "an event's pr", 0xffffffff, 1) }),
			...(e.model !== undefined && { model: line(e.model, "model") }),
			...(e.durationMs !== undefined && { durationMs: whole(e.durationMs, "an event's durationMs") }),
			...(e.reason !== undefined && { reason: line(e.reason, "reason") }),
		};
	});
	return { events };
}
