import { parser } from "@kixel-ai/quest-protocol/parse";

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

/** A reset grant the sender claimed, which can lower a window's use before its reset. */
export interface GrantClaim {
	grant: string;
	result: string;
	/** When the sender claimed it, ISO 8601 UTC. */
	at: string;
}

/** One window of one seat's pool at one instant. */
export type SubscriptionQuotaSample = SubscriptionSeat & {
	/** When the sender read the provider, ISO 8601 UTC. */
	at: string;
	/** An opaque label for the subscription, stable across hosts. */
	account: string;
	/** Percent of the window used, past 100 on an overrun. */
	used_percent: number;
	/** When the window next resets, ISO 8601 UTC, or null where the provider names none. */
	resets_at: string | null;
	/** The seat's monthly price when sampled, or null where the sender has none. */
	monthly_usd: number | null;
	/** A grant claimed with this reading, or null. */
	grant_claim: GrantClaim | null;
} & (
		| {
				window: "fable";
				/** The fraction of the weekly window the scoped window spans, or null. */ share_of_weekly:
					number | null;
		  }
		| { window: "five_hour" | "seven_day"; share_of_weekly: null }
	);

/** A post's samples. */
export interface SubscriptionQuotaUpload {
	samples: SubscriptionQuotaSample[];
}

const p = parser("subscription quota upload");

const label = (value: unknown, field: string): string =>
	typeof value === "string" && value !== "" && value.length <= LABEL && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)
		? value
		: p.fail(`${field} is not one line of at most ${LABEL} characters`);

/** A finite number from `min` to `max`. */
const amount = (value: unknown, field: string, max: number, min = 0): number =>
	typeof value === "number" && Number.isFinite(value) && value >= min && value <= max ? value : p.fail(field);

/**
 * A subscription quota post's body, checked against `now` (epoch ms), or an error naming the field it malforms; it keeps
 * all of it or none.
 */
export function parseSubscriptionQuota(value: unknown, now: number): SubscriptionQuotaUpload {
	const { fail, isObject, exact, instant, oneOf } = p;
	if (!isObject(value)) return fail("not an object");
	exact(value, ["samples"], "the upload");
	const list = value.samples;
	if (!Array.isArray(list) || list.length === 0 || list.length > SUBSCRIPTION_QUOTA_SAMPLES)
		return fail(`samples is not an array of 1 to ${SUBSCRIPTION_QUOTA_SAMPLES} samples`);
	const keys = new Set<string>();
	const samples = list.map((s: unknown): SubscriptionQuotaSample => {
		if (!isObject(s)) return fail("a sample is not an object");
		const fields = ["at", "provider", "pool", "account", "window", "used_percent", "resets_at", "monthly_usd"];
		exact(s, [...fields, "share_of_weekly", "grant_claim"], "a sample");
		for (const field of [...fields, "share_of_weekly"]) if (!(field in s)) fail(`a sample lacks ${field}`);
		const at = instant(s.at, "a sample's at");
		const ms = Date.parse(at);
		if (ms < now - SUBSCRIPTION_QUOTA_AGE || ms > now + SKEW) fail("a sample's at is not within the last 90 days");
		const provider = oneOf(s.provider, SUBSCRIPTION_PROVIDERS, "a sample's provider");
		const pools: readonly string[] = SUBSCRIPTION_POOLS[provider];
		if (!pools.includes(s.pool as string)) fail(`a sample's pool is not one of ${provider}'s: ${pools.join(", ")}`);
		const seat = { provider, pool: s.pool } as SubscriptionSeat;
		const account = label(s.account, "a sample's account");
		const window = oneOf(s.window, QUOTA_WINDOWS, "a sample's window");
		const share =
			s.share_of_weekly === null
				? null
				: amount(s.share_of_weekly, "a sample's share_of_weekly is not above 0 and at most 1", 1);
		if (share === 0) fail("a sample's share_of_weekly is not above 0 and at most 1");
		if (share !== null && window !== "fable") fail("only a fable sample has a share_of_weekly");
		let grant: GrantClaim | null = null;
		if (s.grant_claim !== undefined && s.grant_claim !== null) {
			const claim = s.grant_claim;
			if (!isObject(claim)) return fail("a sample's grant_claim is not an object");
			exact(claim, ["grant", "result", "at"], "a sample's grant_claim");
			grant = {
				grant: label(claim.grant, "a grant_claim's grant"),
				result: label(claim.result, "a grant_claim's result"),
				at: instant(claim.at, "a grant_claim's at"),
			};
			if (Date.parse(grant.at) > ms + SKEW) fail("a grant_claim's at is after its sample");
		}
		const key = JSON.stringify([provider, seat.pool, account, window, ms]);
		if (keys.has(key)) fail("a seat's window is sampled twice at one instant");
		keys.add(key);
		const common = {
			...seat,
			at,
			account,
			used_percent: amount(s.used_percent, "a sample's used_percent is not from 0 to 10000", 10_000),
			resets_at: s.resets_at === null ? null : instant(s.resets_at, "a sample's resets_at"),
			monthly_usd:
				s.monthly_usd === null
					? null
					: amount(s.monthly_usd, "a sample's monthly_usd is not from 0 to 100000", 100_000),
			grant_claim: grant,
		};
		return window === "fable"
			? { ...common, window, share_of_weekly: share }
			: { ...common, window, share_of_weekly: null };
	});
	return { samples };
}
