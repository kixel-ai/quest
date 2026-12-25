import { expect, test } from "bun:test";

import { ReviewLimitError } from "../src/review/errors";
import { claude } from "../src/review/harnesses/claude";
import { codex } from "../src/review/harnesses/codex";
import {
	AGY_LIMIT,
	agyReset,
	agyRetry,
	CAPACITY,
	codexReset,
	EXHAUSTED,
	LIMIT,
	RATE_LIMITED,
	retryAfter,
} from "../src/review/limit";

test("usage limits and spent balances match, and other limits do not", () => {
	for (const message of [
		"You've hit your weekly limit · resets Nov 5, 3pm (America/Los_Angeles)",
		"You've hit your 5-hour limit · resets 3pm",
		"You've hit your limit",
		"You've reached your Fable limit.",
		"Claude AI usage limit reached|1900000000",
		"Opus weekly limit reached ∙ resets Nov 5",
		"You're out of extra usage",
		"You're out of usage credits. Switch to another model to continue.",
		"You've hit your usage limit. Try again at 3:15 PM.",
		"usage_limit_reached",
		"Quota exceeded. Check your plan and billing details.",
		"Credit balance is too low",
		"Your workspace is out of credits. Add credits to continue.",
		"You hit your spend cap set in your workspace. Increase your spend cap to continue.",
		"You've hit your team's shared budget. /model to switch models.",
		// A CLIProxyAPI pool, as Claude Code shows it and in the OpenAI-style formats.
		"API Error: Request rejected (429) · All credentials for model claude-opus-5-5 are cooling down (last error: rate_limit_error: This request would exceed your account's rate limit.)",
		'{"error":{"code":"model_cooldown","message":"All credentials for model gpt-6.2-sol are cooling down","reset_seconds":81}}',
	]) {
		expect(LIMIT.test(message), message).toBe(true);
	}
	for (const message of [
		"Context limit reached · /compact or /clear to continue",
		"Budget limit reached ($5.00 spent of the $5.00 budget); stopping background agents.",
		"Subagent nesting limit reached (depth 3 of 3).",
		"Rate limit reached for requests",
		"exceeded retry limit, last status: 429 Too Many Requests",
		"API Error: Server is temporarily limiting requests (not your usage limit)",
		"Claude is temporarily limiting requests to the usage page (not your usage limit). Try again in a moment.",
	]) {
		expect(LIMIT.test(message), message).toBe(false);
	}
	expect(EXHAUSTED.test("Quota exceeded. Check your plan and billing details.")).toBe(true);
	expect(EXHAUSTED.test("You've hit your usage limit.")).toBe(false);
});

test("Codex's reset is read in the local time zone, today's by time alone", () => {
	const now = new Date(2026, 10, 3, 9, 0);
	expect(codexReset("You've hit your usage limit. Try again at 3:15 PM.", now)).toBe(
		new Date(2026, 10, 3, 15, 15).getTime(),
	);
	expect(codexReset("You've hit your usage limit. Try again at 12:05 AM.", now)).toBe(
		new Date(2026, 10, 3, 0, 5).getTime(),
	);
	expect(codexReset("... or try again at Jan 2nd, 2027 12:30 PM.", now)).toBe(new Date(2027, 0, 2, 12, 30).getTime());
	expect(codexReset("You've hit your usage limit.", now)).toBeNull();
	expect(codexReset("Try again at Foo 2nd, 2027 12:30 PM.", now)).toBeNull();
});

test("a given-up 429's reset is read as the UTC time Codex names", () => {
	const now = new Date(2026, 11, 18, 9, 0);
	expect(
		codexReset("exceeded retry limit, last status: 429 Too Many Requests. Try again at 2026-12-18 11:17:51 UTC.", now),
	).toBe(Date.UTC(2026, 11, 18, 11, 17, 51));
	expect(codexReset("Try again at 2026-12-18 11:17 UTC.", now)).toBe(Date.UTC(2026, 11, 18, 11, 17));
	expect(codexReset("exceeded retry limit, last status: 429 Too Many Requests", now)).toBeNull();
});

test("a model at capacity is neither a usage limit nor a rate limit", () => {
	for (const message of [
		"Selected model is at capacity. Please try a different model.",
		'{"error":{"code":"server_is_overloaded","message":"Our servers are currently overloaded."}}',
		'{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
	]) {
		expect(CAPACITY.test(message), message).toBe(true);
		expect(LIMIT.test(message), message).toBe(false);
		expect(RATE_LIMITED.test(message), message).toBe(false);
	}
	for (const message of ["exceeded retry limit, last status: 429 Too Many Requests", "You've hit your usage limit."])
		expect(CAPACITY.test(message), message).toBe(false);
});

test("a CLIProxyAPI cooldown's reset_time is read as a delay from now, quoted or JSON-escaped", () => {
	const now = new Date(Date.UTC(2026, 10, 3, 9, 0));
	const later = now.getTime() + (65 * 3600 + 14 * 60 + 10) * 1000;
	expect(codexReset('429 {"error":{"code":"model_cooldown","reset_time":"65h14m10s"}}', now)).toBe(later);
	expect(codexReset('{\\"code\\":\\"model_cooldown\\",\\"reset_time\\":\\"65h14m10s\\"}', now)).toBe(later);
	expect(codexReset('{"code":"model_cooldown","reset_seconds":81}', now)).toBe(now.getTime() + 81_000);
	expect(codexReset('{"code":"model_cooldown","reset_time":"soon"}', now)).toBeNull();
	// Codex's own reset outranks a proxy body's.
	expect(codexReset('Try again at 3:15 PM. {"reset_time":"65h14m10s"}', now)).toBe(
		codexReset("Try again at 3:15 PM.", now),
	);
});

test("Antigravity's quota reads from its API error: the reset's timestamp, else its delay from now", () => {
	const now = new Date(Date.UTC(2026, 10, 3, 9, 0));
	const quota = (metadata: string) =>
		"Error 429, Message: Quota exhausted., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/" +
		`google.rpc.ErrorInfo domain:cloudcode-pa.googleapis.com metadata:map[${metadata}] reason:QUOTA_EXHAUSTED]]`;
	expect(AGY_LIMIT.test(quota(""))).toBe(true);
	expect(AGY_LIMIT.test("Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT")).toBe(
		false,
	);
	expect(agyReset(quota("quotaResetDelay:3600s quotaResetTimeStamp:2026-11-04T00:00:00Z"), now)).toBe(
		Date.UTC(2026, 10, 4),
	);
	expect(agyReset(quota("quotaResetDelay:1h30m0.5s"), now)).toBe(now.getTime() + 5_400_500);
	// A throttle names a retry delay instead.
	expect(agyReset("Status: RESOURCE_EXHAUSTED, Details: [map[retryDelay:42s]]", now)).toBe(now.getTime() + 42_000);
	// Only a throttle's delay is a retry; a spent quota waits for its reset.
	expect(agyRetry("Status: RESOURCE_EXHAUSTED, Details: [map[retryDelay:1.5s]]", now)).toBe(now.getTime() + 1_500);
	expect(agyRetry(quota("retryDelay:1s quotaResetDelay:3600s"), now)).toBeNull();
	expect(agyRetry(quota("retryDelay:1s"), now)).toBeNull();
	expect(agyRetry("Individual quota reached. retryDelay:1s Resets in 1h.", now)).toBeNull();
	expect(agyRetry("Status: RESOURCE_EXHAUSTED", now)).toBeNull();
	expect(agyReset(quota("quotaResetTimeStamp:soon"), now)).toBeNull();
	expect(agyReset(quota(""), now)).toBeNull();
});

test("Antigravity's subscription quota is a limit, which resets its delay from now", () => {
	const now = new Date(Date.UTC(2026, 10, 3, 9, 0));
	const message =
		"Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 54h23m13s.";
	expect(AGY_LIMIT.test(message)).toBe(true);
	expect(agyReset(message, now)).toBe(now.getTime() + (54 * 3600 + 23 * 60 + 13) * 1000);
});

test("an OpenAI-style rate limit matches with its retry-after, and a bare retried 429 does not", () => {
	const now = new Date(Date.UTC(2026, 10, 3, 9, 0));
	const tpm =
		"rate limit exceeded: Rate limit reached for gpt-6.3-astra in organization org-1 on tokens per min (TPM): Limit 30000, Used 29500, Requested 1200. Please try again in 1.845s. Visit https://platform.openai.com/account/rate-limits to learn more.";
	expect(RATE_LIMITED.test(tpm)).toBe(true);
	expect(RATE_LIMITED.test('{"error":{"code":"rate_limit_exceeded","message":"slow down"}}')).toBe(true);
	expect(RATE_LIMITED.test("exceeded retry limit, last status: 429 Too Many Requests")).toBe(false);
	expect(RATE_LIMITED.test("unexpected status 401 Unauthorized")).toBe(false);
	expect(retryAfter(tpm, now)).toBe(now.getTime() + 1845);
	expect(retryAfter("Please try again in 4.89s.", now)).toBe(now.getTime() + 4890);
	expect(retryAfter("Please try again in 6m0s.", now)).toBe(now.getTime() + 360_000);
	expect(retryAfter("Please try again later.", now)).toBeNull();
	expect(retryAfter('{"message":"Please try again in 1.845s."}}', now)).toBe(now.getTime() + 1845);
	expect(retryAfter("Please try again in 500ms", now)).toBe(now.getTime() + 500);
});

const UNAUTHORIZED = "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header";

/** The limit read from a Codex turn that failed with `message`, after `retried` reconnects, beside `stderr`. */
function codexLimited(message: string, { retried = false, stderr = "" } = {}) {
	const reader = codex.reader();
	if (retried) reader.line(JSON.stringify({ type: "error", message: `Reconnecting... 1/5 (${message})` }));
	reader.line(JSON.stringify({ type: "error", message }));
	reader.line(JSON.stringify({ type: "turn.failed", error: { message } }));
	return reader.reply(1, stderr).limited;
}

test("a Claude turn's limit is read from the CLI's own error, never from a reply that quotes one", () => {
	const result = "You've hit your weekly limit · resets Nov 5, 3pm (UTC)";
	const limited = (fields: object) => {
		const reader = claude.reader();
		reader.line(JSON.stringify({ type: "result", result, ...fields }));
		return reader.reply(1, "").limited;
	};
	expect(limited({ is_error: false })).toBeUndefined();
	expect(limited({ is_error: true })).toEqual({ until: null, outranksLogin: false });
});

test("a gateway's model cooldown is a usage limit with its reset, whatever credential error stderr also carries", () => {
	const cooldown =
		'{"error":{"code":"model_cooldown","last_upstream_error":"usage_limit_reached: The usage limit has been reached","message":"All credentials for model gpt-6.3-astra are cooling down","reset_time":"65h14m10s"}}';
	const window = (65 * 3600 + 14 * 60 + 10) * 1000;
	const before = Date.now();
	const cooled = codexLimited(`unexpected status 429 Too Many Requests: ${cooldown}`, { stderr: UNAUTHORIZED });
	expect(cooled).toMatchObject({ outranksLogin: true, kind: "usage" });
	expect(cooled!.until).toBeGreaterThanOrEqual(before + window);
	expect(cooled!.until).toBeLessThanOrEqual(Date.now() + window);
	// A cooldown hours away is no contention to wait out.
	expect(cooled).not.toHaveProperty("retry");
	// The turn's own credential refusal outranks an earlier attempt's cooldown left on stderr.
	expect(codexLimited(UNAUTHORIZED, { stderr: cooldown })).toMatchObject({ outranksLogin: false });
});

test("a turn's own TPM rate limit outranks a credential error on stderr, and is retried only if Codex did not", () => {
	const tpm =
		"rate limit exceeded: Rate limit reached for gpt-6.3-astra in organization org-1 on tokens per min (TPM): Limit 30000, Used 29500, Requested 1200. Please try again in 0.05s.";
	const limited = codexLimited(tpm, { stderr: UNAUTHORIZED });
	expect(limited).toMatchObject({ outranksLogin: true, kind: "rate", retry: expect.any(Number) });
	const retried = codexLimited(tpm, { retried: true });
	expect(retried).toMatchObject({ kind: "rate", until: expect.any(Number) });
	expect(retried).not.toHaveProperty("retry");
});

test("a model Codex reports at capacity is never retried, and its error names no usage limit", () => {
	const limited = codexLimited("Selected model is at capacity. Please try a different model.", { retried: true });
	expect(limited).toEqual({ until: null, outranksLogin: true, kind: "capacity" });
	expect(new ReviewLimitError("codex", null, "gpt-6.3-astra", null, "capacity").message).toBe(
		"codex reported gpt-6.3-astra at capacity",
	);
});
