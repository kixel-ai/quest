import { type Infer, parse, s } from "@kixel-ai/quest-protocol/schema";

// A host's subscription quota snapshots for `POST /ingest/subscription-quota`: how much of each plan window a seat has
// used, read from the provider by a sender outside `quest` and posted every five minutes without deduplication. Field
// names are snake_case, as the sender's contract names them. The ingest token names the sampling person and host; the
// seat itself is `(provider, account)`, which several hosts may observe and several pools may share.

const DAY = 86_400_000;

/** How old a sample may be, in ms, so a backfill fits but an unbounded history does not. */
export const SUBSCRIPTION_QUOTA_AGE = 90 * DAY;

/** How far the host's clock may run ahead of the server's. */
const SKEW = 5 * 60_000;

/** The most samples one post takes, so even the longest fit the body limit: a five-minute tick holds about thirty. */
export const SUBSCRIPTION_QUOTA_SAMPLES = 1_500;

/** The longest opaque label, such as an account or grant name. */
const LABEL = 100;

/** The pools each subscription provider's seat draws on; an Antigravity seat supplies two. */
export const SUBSCRIPTION_POOLS = {
	codex: ["codex"],
	claude: ["claude"],
	antigravity: ["gemini", "antigravity_claude_gpt"],
} as const;

export type SubscriptionProvider = keyof typeof SUBSCRIPTION_POOLS;
export const SUBSCRIPTION_PROVIDERS = Object.keys(SUBSCRIPTION_POOLS) as SubscriptionProvider[];

/** A seat's provider with one of the pools it supplies. */
export type SubscriptionSeat = {
	[P in SubscriptionProvider]: { provider: P; pool: (typeof SUBSCRIPTION_POOLS)[P][number] };
}[SubscriptionProvider];
export type SubscriptionPool = SubscriptionSeat["pool"];

/** The plan windows a sample reads. `fable` is scoped to one model family, a share of the weekly window. */
export const QUOTA_WINDOWS = ["five_hour", "seven_day", "fable"] as const;
export type QuotaWindow = (typeof QUOTA_WINDOWS)[number];

const label = s.line(LABEL);

const grantClaim = s.object({
	grant: label,
	result: label,
	/** When the sender claimed it, ISO 8601 UTC. */
	at: s.instant,
});

/** A reset grant the sender claimed, which can lower a window's use before its reset. */
export type GrantClaim = Infer<typeof grantClaim>;

const fields = s.object({
	provider: s.enum(SUBSCRIPTION_PROVIDERS),
	pool: s.enum(Object.values(SUBSCRIPTION_POOLS).flat()),
	/** When the sender read the provider, ISO 8601 UTC. */
	at: s.recent(SUBSCRIPTION_QUOTA_AGE, SKEW),
	/** An opaque label for the subscription, stable across hosts. */
	account: label,
	window: s.enum(QUOTA_WINDOWS),
	/** Percent of the window used, past 100 on an overrun. */
	used_percent: s.number({ min: 0, max: 10_000 }),
	/** When the window next resets, ISO 8601 UTC, or null where the provider names none. */
	resets_at: s.nullable(s.instant),
	/** The seat's monthly price when sampled, or null where the sender has none. */
	monthly_usd: s.nullable(s.number({ min: 0, max: 100_000 })),
	/** The fraction of the weekly window the `fable` window spans, or null. */
	share_of_weekly: s.nullable(s.number({ min: 0, max: 1 })),
	/** A grant claimed with this reading, or null. */
	grant_claim: s.default(s.nullable(grantClaim), null),
});

/** One window of one seat's pool at one instant. Only the `fable` window has a `share_of_weekly`. */
export type SubscriptionQuotaSample = SubscriptionSeat &
	Omit<Infer<typeof fields>, "provider" | "pool" | "window" | "share_of_weekly"> &
	(
		| { window: "fable"; share_of_weekly: number | null }
		| { window: Exclude<QuotaWindow, "fable">; share_of_weekly: null }
	);

const sample = s.transform(fields, (read, at): SubscriptionQuotaSample => {
	const pools: readonly string[] = SUBSCRIPTION_POOLS[read.provider];
	if (!pools.includes(read.pool)) return at.fail(`is not one of ${read.provider}'s: ${pools.join(", ")}`, "pool");
	if (read.share_of_weekly === 0) return at.fail("is not above 0", "share_of_weekly");
	if (read.share_of_weekly !== null && read.window !== "fable")
		return at.fail("is set on a window other than fable", "share_of_weekly");
	if (read.grant_claim !== null && Date.parse(read.grant_claim.at) > Date.parse(read.at) + SKEW)
		return at.fail("is after its sample", "grant_claim", "at");
	return read as SubscriptionQuotaSample;
});

const upload = s.object({
	samples: s.array(sample, {
		min: 1,
		max: SUBSCRIPTION_QUOTA_SAMPLES,
		unique: (each) => JSON.stringify([each.provider, each.pool, each.account, each.window, Date.parse(each.at)]),
	}),
});

/** A post's samples. */
export type SubscriptionQuotaUpload = Infer<typeof upload>;

/**
 * A subscription quota post's body, checked against `now` (epoch ms), or an error naming the field it malforms; it keeps
 * all of it or none.
 */
export const parseSubscriptionQuota = (value: unknown, now: number): SubscriptionQuotaUpload =>
	parse(upload, value, "subscription quota upload", { now });
