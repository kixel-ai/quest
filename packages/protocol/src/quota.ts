import { type Infer, parse, s } from "@kixel-ai/quest-protocol/schema";

// A quota post pairs GitHub account limits from `GET /rate_limit` with a host's own Quest request count. Quest no longer
// sends one; the server still takes those of older senders.

const HOUR = 60 * 60;

/** The GitHub limits a quota post samples, each kept as its own series. */
const QUOTA_RESOURCES = ["core", "graphql"] as const;

/** How old a sample may be, in ms; Kixel Quest refuses older ones. */
export const QUOTA_AGE = 7 * 24 * HOUR * 1000;

/** Upper bound of the unsigned 32-bit request count. */
const QUOTA_REQUEST_LIMIT = 2 ** 32 - 1;

/** How far, in seconds, the host's clock may disagree with the server's. */
const SKEW = 5 * 60;

/** The longest a host name may be. */
const HOST_LIMIT = 100;

const sample = s.object({
	resource: s.enum(QUOTA_RESOURCES),
	limit: s.ordinal,
	used: s.whole,
	/** `x-ratelimit-reset`, epoch seconds. */
	reset: s.whole,
});

/** One limit as GitHub reported it. */
export type QuotaSample = Infer<typeof sample>;

const upload = s.object({
	host: s.trimmed(HOST_LIMIT),
	at: s.refine(s.integer(), (seconds, at) => {
		if (seconds < (at.now - QUOTA_AGE) / 1000 || seconds > at.now / 1000 + SKEW)
			at.fail("is not a time in the last week");
	}),
	samples: s.array(sample, { max: QUOTA_RESOURCES.length, unique: (each) => each.resource }),
	/** Direct GitHub API attempts Quest recorded in the preceding UTC clock hour. */
	requests: s.optional(s.integer({ min: 0, max: QUOTA_REQUEST_LIMIT })),
	/** Present when the host started counting partway through that hour. */
	partial: s.optional(s.literal(true)),
});

/** A host's samples, at most one a resource, all taken at `at` (epoch seconds). */
export type QuotaUpload = Infer<typeof upload>;

const quota = s.refine(upload, ({ at: sampled, samples, requests, partial }, at) => {
	if (partial && !requests) at.fail("requires a positive request count", "partial");
	if (samples.length === 0 && requests === undefined) at.fail("has no samples or requests");
	for (const [index, { limit, used, reset }] of samples.entries()) {
		if (used > limit) at.fail("is more than its limit", "samples", index, "used");
		if (reset < sampled - SKEW || reset > sampled + HOUR + SKEW)
			at.fail("is not within an hour of at", "samples", index, "reset");
	}
});

/**
 * A quota post's body, checked against `now` (epoch ms), or an error naming the field it malforms; it keeps all of it or
 * none. `at` is when the host sampled, so a sample queued through an outage still counts under its own hour.
 */
export const parseQuota = (value: unknown, now: number): QuotaUpload => parse(quota, value, "quota upload", { now });
