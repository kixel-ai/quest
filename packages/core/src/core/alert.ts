import { parser } from "@kixel-ai/quest-protocol/parse";

// An operational alert a service, host, or job posts to Kixel Quest's `POST /alerts`, which deduplicates repeated hits
// by source and fingerprint into one incident of the repository its key is bound to.

/** How urgent an alert is, least first. */
export const ALERT_SEVERITIES = ["info", "warning", "critical"] as const;
export type AlertSeverity = (typeof ALERT_SEVERITIES)[number];

/** The largest body `POST /alerts` takes, in bytes. */
export const ALERT_BODY_LIMIT = 64 * 1024;

/** The longest fingerprint and title, in characters. */
export const ALERT_TEXT_LIMIT = 200;

/** The most entries an alert's metadata holds, and the longest key and value. */
export const ALERT_METADATA_LIMIT = { entries: 16, key: 64, value: 256 } as const;

/** A source: what sends the alert, such as `probe:prod`; a key is bound to one. */
export const ALERT_SOURCE = /^[a-z0-9][a-z0-9._:/-]{0,63}$/;

/** An environment label, such as `prod`, `staging`, `host`, or `ci`. */
const ENV = /^[a-z0-9][a-z0-9._-]{0,31}$/;

/** A metadata key. */
const METADATA_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** The longest URL, in characters. */
const URL_LIMIT = 2048;

/** One alert as posted. */
export interface AlertEvent {
	/** The sender; its key's bound source when left out, and refused when it names another. */
	source?: string;
	env: string;
	severity: AlertSeverity;
	/** What makes repeated hits one incident, stable across hits of the same failure. */
	fingerprint: string;
	/** One line summing it up. */
	title: string;
	/** Log or error text, possibly empty. */
	detail: string;
	/** Where to look, https only. */
	url?: string;
	/** When the sender saw it, ISO 8601 UTC. */
	occurred_at?: string;
	metadata?: Record<string, string>;
}

const alert = parser("alert");

/** A control or line-breaking character, which no one-line field takes. */
export const LINE_BREAKING = /[\p{Cc}\p{Zl}\p{Zp}]/u;

/** One line of 1 to `limit` characters, with no control character. */
function line(value: unknown, field: string, limit: number): string {
	if (typeof value !== "string" || value.trim() === "" || value.length > limit || LINE_BREAKING.test(value))
		return alert.fail(`${field} is not one line of 1 to ${limit} characters`);
	return value;
}

/** An alert's body, parsed from its JSON, or an error naming the field it malforms. */
export function parseAlert(value: unknown): AlertEvent {
	const { fail, isObject, exact, oneOf, instant } = alert;
	if (!isObject(value)) return fail("not an object");
	exact(
		value,
		["source", "env", "severity", "fingerprint", "title", "detail", "url", "occurred_at", "metadata"],
		"the alert",
	);
	const parsed: AlertEvent = {
		env: typeof value.env === "string" && ENV.test(value.env) ? value.env : fail(`env does not match ${ENV}`),
		severity: oneOf(value.severity, ALERT_SEVERITIES, `severity is not one of ${ALERT_SEVERITIES.join(", ")}`),
		fingerprint: line(value.fingerprint, "fingerprint", ALERT_TEXT_LIMIT),
		title: line(value.title, "title", ALERT_TEXT_LIMIT),
		detail: typeof value.detail === "string" ? value.detail : fail("detail is not a string"),
	};
	if (value.source !== undefined) {
		if (typeof value.source !== "string" || !ALERT_SOURCE.test(value.source))
			return fail(`source does not match ${ALERT_SOURCE}`);
		parsed.source = value.source;
	}
	if (value.url !== undefined) parsed.url = https(value.url);
	if (value.occurred_at !== undefined)
		parsed.occurred_at = instant(value.occurred_at, "occurred_at is not ISO 8601 UTC");
	if (value.metadata !== undefined) parsed.metadata = metadata(value.metadata);
	return parsed;
}

/** The URL parser every runtime this module runs in has, which its narrow types leave out. */
const URL = (
	globalThis as unknown as {
		URL: new (url: string) => { protocol: string; host: string; username: string; password: string };
	}
).URL;

function https(value: unknown): string {
	const fail = () => alert.fail(`url is not an https URL of at most ${URL_LIMIT} characters`);
	if (typeof value !== "string" || value.length > URL_LIMIT || !value.startsWith("https://")) return fail();
	if (LINE_BREAKING.test(value) || /[\s\\]/.test(value)) return fail();
	// Credentials in a link would stay in the immutable log, so any userinfo is refused, even an empty one the parser
	// drops. The authority ends at the first `/`, `?`, or `#`, so an `@` past it is the path's, query's, or fragment's.
	// An empty one is refused, since the parser would skip the extra slashes and read the authority after them.
	const authority = value.slice("https://".length).split(/[/?#]/, 1)[0] ?? "";
	if (authority === "") return fail();
	if (authority.includes("@")) return alert.fail("url embeds credentials before its host");
	try {
		const parsed = new URL(value);
		if (parsed.protocol !== "https:" || parsed.host === "" || parsed.username !== "" || parsed.password !== "")
			return fail();
	} catch {
		return fail();
	}
	return value;
}

function metadata(value: unknown): Record<string, string> {
	const { entries, key: keyLimit, value: valueLimit } = ALERT_METADATA_LIMIT;
	if (!alert.isObject(value)) return alert.fail("metadata is not an object");
	const pairs = Object.entries(value);
	if (pairs.length > entries) return alert.fail(`metadata has more than ${entries} entries`);
	const kept: Record<string, string> = {};
	for (const [key, text] of pairs) {
		if (key.length > keyLimit || !METADATA_KEY.test(key))
			return alert.fail(`metadata key ${JSON.stringify(key.slice(0, keyLimit))} does not match ${METADATA_KEY}`);
		if (typeof text !== "string" || text.length > valueLimit)
			return alert.fail(`metadata ${key} is not a string of at most ${valueLimit} characters`);
		kept[key] = text;
	}
	return kept;
}
