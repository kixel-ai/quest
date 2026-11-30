import { parser } from "./parse";

// A quota post, `POST /quota` on Kixel Quest: one host's sample of its person's own GitHub token's limits, as
// `GET /rate_limit` reports them. Kixel Quest imports this shape and parser, so sender and store agree.

const HOUR = 60 * 60;

/** The GitHub limits a quota post samples, each kept as its own series. */
export const QUOTA_RESOURCES = ["core", "graphql"] as const;
export type QuotaResource = (typeof QUOTA_RESOURCES)[number];

/** How old a sample may be, in ms: the sender drops older ones, and Kixel Quest refuses them. */
export const QUOTA_AGE = 7 * 24 * HOUR * 1000;

/** How far, in seconds, the host's clock may disagree with the server's. */
const SKEW = 5 * 60;

/** The longest a host name may be. */
const HOST_LIMIT = 100;

/** One limit as GitHub reported it. */
export interface QuotaSample {
	resource: QuotaResource;
	limit: number;
	used: number;
	/** `x-ratelimit-reset`, epoch seconds. */
	reset: number;
}

/** A host's samples, at most one a resource, all taken at `at` (epoch seconds). */
export interface QuotaUpload {
	host: string;
	at: number;
	samples: QuotaSample[];
}

const quota = parser("quota upload");

/**
 * A quota post's body, checked against `now` (epoch ms), or an error naming the field it malforms; it keeps all of it or
 * none. `at` is when the host sampled, so a sample queued through an outage still counts under its own hour.
 */
export function parseQuota(value: unknown, now: number): QuotaUpload {
	const { fail, isObject, exact } = quota;
	if (!isObject(value)) return fail("not an object");
	exact(value, ["host", "at", "samples"], "the upload");
	const host = typeof value.host === "string" ? value.host.trim() : "";
	if (host === "" || host.length > HOST_LIMIT || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(host))
		fail(`host is not one line of at most ${HOST_LIMIT} characters`);
	if (!Array.isArray(value.samples) || value.samples.length === 0 || value.samples.length > QUOTA_RESOURCES.length)
		fail(`samples is not one to ${QUOTA_RESOURCES.length} samples`);
	const at = value.at;
	if (typeof at !== "number" || !Number.isSafeInteger(at) || at < (now - QUOTA_AGE) / 1000 || at > now / 1000 + SKEW)
		fail("at is not a time in the last week");
	const sampled = at as number;
	const whole = (n: unknown, name: string): number =>
		typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : fail(`a sample's ${name}`);
	const samples = (value.samples as unknown[]).map((s): QuotaSample => {
		if (!isObject(s)) return fail("a sample is not an object");
		exact(s, ["resource", "limit", "used", "reset"], "a sample");
		const resource = QUOTA_RESOURCES.find((r) => r === s.resource);
		if (resource === undefined) return fail("a sample's resource is neither core nor graphql");
		const limit = whole(s.limit, "limit");
		const used = whole(s.used, "used");
		const reset = whole(s.reset, "reset");
		if (limit === 0 || used > limit) fail("a sample uses more than its limit");
		if (reset < sampled - SKEW || reset > sampled + HOUR + SKEW)
			fail("a sample's reset is not within an hour of at");
		return { resource, limit, used, reset };
	});
	if (new Set(samples.map((s) => s.resource)).size !== samples.length) fail("a resource is sampled twice");
	return { host, at: sampled, samples };
}
