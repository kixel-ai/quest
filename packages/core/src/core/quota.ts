import { parser } from "./parse";

// A quota post pairs GitHub account limits from `GET /rate_limit` with a host's own Quest request count.

const HOUR = 60 * 60;

/** The GitHub limits a quota post samples, each kept as its own series. */
export const QUOTA_RESOURCES = ["core", "graphql"] as const;
export type QuotaResource = (typeof QUOTA_RESOURCES)[number];

/** How old a sample may be, in ms: the sender drops older ones, and Kixel Quest refuses them. */
export const QUOTA_AGE = 7 * 24 * HOUR * 1000;

/** Upper bound of the unsigned 32-bit request count. */
export const QUOTA_REQUEST_LIMIT = 2 ** 32 - 1;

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
	/** Direct GitHub API attempts Quest recorded in the preceding UTC clock hour. */
	requests?: number;
	/** Present when the host started counting partway through that hour. */
	partial?: true;
}

const quota = parser("quota upload");

/**
 * A quota post's body, checked against `now` (epoch ms), or an error naming the field it malforms; it keeps all of it or
 * none. `at` is when the host sampled, so a sample queued through an outage still counts under its own hour.
 */
export function parseQuota(value: unknown, now: number): QuotaUpload {
	const { fail, isObject, exact } = quota;
	if (!isObject(value)) return fail("not an object");
	exact(value, ["host", "at", "samples", "requests", "partial"], "the upload");
	const requests = value.requests;
	if (
		requests !== undefined &&
		(typeof requests !== "number" || !Number.isInteger(requests) || requests < 0 || requests > QUOTA_REQUEST_LIMIT)
	)
		return fail(`requests is not a whole number from 0 to ${QUOTA_REQUEST_LIMIT}`);
	const partial = value.partial;
	if (partial !== undefined && (partial !== true || requests === undefined || requests === 0))
		return fail("partial requires a positive request count");
	const host = typeof value.host === "string" ? value.host.trim() : "";
	if (host === "" || host.length > HOST_LIMIT || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(host))
		fail(`host is not one line of at most ${HOST_LIMIT} characters`);
	if (!Array.isArray(value.samples) || value.samples.length > QUOTA_RESOURCES.length)
		fail(`samples is not an array of at most ${QUOTA_RESOURCES.length} samples`);
	if ((value.samples as unknown[]).length === 0 && requests === undefined) fail("upload has no samples or requests");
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
	return {
		host,
		at: sampled,
		samples,
		...(requests === undefined ? {} : { requests }),
		...(partial === undefined ? {} : { partial }),
	};
}
