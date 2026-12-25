import { type Infer, parse, s } from "@kixel-ai/quest-protocol/schema";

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

const limits = ALERT_TEXT_LIMITS;
const event = s.object({
	/** `<key>:<cycle>`, shared by every event from an alert's first post to its resolution. */
	id: s.line(limits.id),
	/** When it happened, ISO 8601 UTC. */
	at: s.recent(ALERT_AGE, SKEW),
	source: s.enum(ALERT_SOURCES),
	/** The repository remediated, as lowercase `owner/repo`. */
	repository: s.repository,
	/** The host the alert is about. */
	host: s.optional(s.line(limits.host)),
	/** The alert's own `key`, which repeats of one failure share. */
	key: s.line(limits.key),
	title: s.line(limits.title),
	action: s.enum(ALERT_ACTIONS),
	/** The agent thread working on it. */
	threadId: s.optional(s.line(limits.threadId)),
	/** The fix's PR in `repository`, which `pr_opened` and `pr_merged` require. */
	pr: s.optional(s.pull),
	model: s.optional(s.line(limits.model)),
	/** How long the action took, in ms. */
	durationMs: s.optional(s.whole),
	reason: s.optional(s.line(limits.reason)),
});

/** One step of one alert's remediation. A resend under the same repository, id, action, and time replaces it. */
export type AlertEvent = Infer<typeof event>;

const upload = s.object({
	events: s.array(
		s.refine(event, ({ id, key, action, pr }, at) => {
			if (!id.startsWith(`${key}:`) || id.length === key.length + 1) at.fail("is not its key, `:`, and a cycle", "id");
			if (pr === undefined && (action === "pr_opened" || action === "pr_merged"))
				at.fail(`is missing from a ${action} event`, "pr");
		}),
		{ min: 1, max: ALERT_EVENT_LIMIT },
	),
});

/** A post's events. */
export type AlertUpload = Infer<typeof upload>;

/** Check a post's events against `now` (epoch ms), keeping all of them or throwing an error naming the bad field. */
export const parseAlertEvents = (value: unknown, now: number): AlertUpload =>
	parse(upload, value, "alert post", { now });
