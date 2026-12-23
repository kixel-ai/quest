// The messages agent CLIs and their providers fail a turn with once an
// account's usage limit or a key's balance is spent, as opposed to a brief
// rate limit, a context or budget limit, or another failure.
// Claude Code's server throttle says "(not your usage limit)", so the bare
// "usage limit" skips a negation.

/** Provider messages for an API key whose balance cannot pay for the request. */
export const EXHAUSTED = /credit balance is too low|insufficient_quota|exceeded your current quota|quota exceeded/i;

/**
 * Codex's failure once it gave up retrying a 429. From OpenAI that may be a
 * brief throttle, and a gateway or custom provider such as CLIProxyAPI has
 * already retried every credential it pools, so there it is the pool's usage limit
 * or a throttle the error does not tell apart, either way no turn to run again.
 */
export const RETRIED_429 = /exceeded retry limit, last status: 429\b/;

/**
 * A provider out of capacity for the model, not the account: Codex's "Selected model is at capacity" (its
 * `server_overloaded` error), OpenAI's `server_is_overloaded` code, or Anthropic's `overloaded_error`. Another model
 * or a later run may still go through, so it is no usage limit and names no reset.
 */
export const CAPACITY =
	/\bSelected model is at capacity\b|\bserver_is_overloaded\b|\bserver_overloaded\b|\boverloaded_error\b/i;

/**
 * Messages for a spent usage limit or key balance, such as Claude Code's
 * "You've hit your weekly limit" or "5-hour limit reached", and Codex's "You've hit
 * your usage limit". A CLIProxyAPI pool whose
 * every credential is cooling down answers "All credentials for model ... are
 * cooling down", which Claude Code shows, with the `model_cooldown` code in the
 * OpenAI-style formats; the proxy has already retried every credential, so it
 * is no brief throttle.
 */
export const LIMIT = new RegExp(
	[
		"(?<!not your )usage (?:credit )?limit",
		"usage_limit_reached",
		"(?:hit|reached) your (?:[\\w'-]+ )*(?:limit|spend cap|budget)",
		"(?:hour|weekly|opus|sonnet|fable) limit reached",
		"out of (?:extra usage|usage credits|credits)",
		"free usage exceeded",
		"credentials for model \\S+ are cooling down",
		"model_cooldown",
		EXHAUSTED.source,
	].join("|"),
	"i",
);

/** One amount and unit of a Go duration; `ms` before `m` and `s`, so `500ms` is not read as minutes. */
const GO_DURATION_PART = "(?:\\d+(?:\\.\\d+)?(?:ns|us|µs|ms|h|m|s))";

/**
 * An OpenAI-style rate limit the failing turn itself names, such as a gateway's `rate_limit_exceeded` code or
 * "Rate limit reached for gpt-6.3-astra ... on tokens per min (TPM)", shown by Codex as "rate limit exceeded: ...".
 * Only a turn's own error counts, since Codex retries such 429s and leaves each attempt's message behind.
 */
export const RATE_LIMITED = /rate_limit_exceeded|\brate limit exceeded\b|\btokens per min \(TPM\)/i;

/** When a rate limit's "Please try again in 1.845s" (any Go-style duration) ends, in epoch milliseconds, or null. */
export function retryAfter(message: string, now: Date): number | null {
	const delay = new RegExp(`\\btry again in (${GO_DURATION_PART}+)`, "i").exec(message)?.[1];
	const ms = delay === undefined ? null : goDuration(delay);
	return ms === null ? null : now.getTime() + ms;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/**
 * When Codex's usage limit resets, in epoch milliseconds, from its "Try again
 * at 3:15 PM." (a reset later today) or "Try again at Nov 5th, 2026 3:15 PM.",
 * or null when the message names none. Codex prints the local time, read here
 * in the same time zone, since both run with the user's environment; else the UTC time a given-up 429 names, as
 * "Try again at 2026-12-18 11:17:51 UTC."; else a CLIProxyAPI cooldown's reset.
 */
export function codexReset(message: string, now: Date): number | null {
	const utc = /try again at (\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})(?::(\d{2}))? UTC\b/i.exec(message);
	if (utc !== null) {
		const [, year, month, day, hour, minute, second] = utc.map(Number);
		return Date.UTC(year!, month! - 1, day!, hour!, minute!, Number.isNaN(second) ? 0 : second!);
	}
	const match = /try again at (?:([a-z]{3}) (\d{1,2})(?:st|nd|rd|th), (\d{4}) )?(\d{1,2}):(\d{2}) ([ap]m)\b/i.exec(
		message,
	);
	if (match === null) return proxyReset(message, now);
	const [, month, day, year, hour, minute, half] = match;
	const index = month === undefined ? now.getMonth() : MONTHS.indexOf(month.toLowerCase());
	if (index < 0) return null;
	const date = new Date(
		year === undefined ? now.getFullYear() : Number(year),
		index,
		day === undefined ? now.getDate() : Number(day),
		(Number(hour) % 12) + (half.toLowerCase() === "pm" ? 12 : 0),
		Number(minute),
	);
	return date.getTime();
}

/**
 * When a CLIProxyAPI cooldown ends, in epoch milliseconds: `now` plus the delay its 429 body names, as
 * `"reset_time":"65h14m10s"` or `"reset_seconds":81`, JSON-escaped or not as the CLI quotes the body, or null when it
 * names none.
 */
function proxyReset(message: string, now: Date): number | null {
	const delay = /\\?"reset_time\\?"\s*:\s*\\?"([^"\\]+)/.exec(message)?.[1];
	const seconds = /\\?"reset_seconds\\?"\s*:\s*(\d+(?:\.\d+)?)\b/.exec(message)?.[1];
	const ms = delay !== undefined ? goDuration(delay) : seconds !== undefined ? Number(seconds) * 1000 : null;
	return ms === null ? null : now.getTime() + ms;
}

/**
 * Antigravity's failure for a spent quota or a throttled account, as its Go harness renders a Google API error:
 * `Error 429, Message: ..., Status: RESOURCE_EXHAUSTED, Details: [... reason:QUOTA_EXHAUSTED]`, or as a subscription's
 * `Individual quota reached. ... Resets in 54h23m13s.`
 */
export const AGY_LIMIT =
	/\breason:QUOTA_EXHAUSTED\b|\bStatus: RESOURCE_EXHAUSTED\b|\bError 429,|\bIndividual quota reached\b/;

/** A Go duration such as `1h2m3.5s`, as the error's details print one. */
const GO_DURATION = new RegExp(`^${GO_DURATION_PART}+$`);
const GO_UNITS: Record<string, number> = { ns: 1e-6, us: 1e-3, µs: 1e-3, ms: 1, s: 1_000, m: 60_000, h: 3_600_000 };

/**
 * When an Antigravity quota resets, in epoch milliseconds: the error's `quotaResetTimeStamp`, else `now` plus its
 * `quotaResetDelay`, a throttle's `retryDelay`, or a subscription quota's `Resets in`, or null when it names none.
 */
export function agyReset(message: string, now: Date): number | null {
	const stamp = Date.parse(/\bquotaResetTimeStamp:([^\s\]]+)/.exec(message)?.[1] ?? "");
	if (!Number.isNaN(stamp)) return stamp;
	const delay = new RegExp(`\\b(?:quotaResetDelay:|retryDelay:|Resets in )(${GO_DURATION_PART}+)`).exec(message)?.[1];
	const ms = delay === undefined ? null : goDuration(delay);
	return ms === null ? null : now.getTime() + ms;
}

/**
 * When an Antigravity throttle lets the same turn run again, in epoch milliseconds: `now` plus a `retryDelay` that comes
 * with no spent quota (`QUOTA_EXHAUSTED`, a quota reset, or a subscription's `Individual quota reached`), or null.
 */
export function agyRetry(message: string, now: Date): number | null {
	if (/\breason:QUOTA_EXHAUSTED\b|\bquotaReset(?:Delay|TimeStamp):|\bIndividual quota reached\b/.test(message))
		return null;
	const delay = new RegExp(`\\bretryDelay:(${GO_DURATION_PART}+)`).exec(message)?.[1];
	const ms = delay === undefined ? null : goDuration(delay);
	return ms === null ? null : now.getTime() + ms;
}

/** A Go duration in milliseconds, or null when `delay` is not one. */
function goDuration(delay: string): number | null {
	if (!GO_DURATION.test(delay)) return null;
	let ms = 0;
	for (const [, amount, unit] of delay.matchAll(/(\d+(?:\.\d+)?)(ns|us|µs|ms|h|m|s)/g))
		ms += Number(amount) * GO_UNITS[unit!]!;
	return ms;
}
