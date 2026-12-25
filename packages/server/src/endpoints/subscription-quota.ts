import { parseSubscriptionQuota, type SubscriptionQuotaUpload } from "@kixel-ai/quest-core/subscription-quota";
import { INGEST } from "@kixel-ai/quest-protocol/ingest";
import type { Sender } from "../auth";
import { type Ingest, open } from "../endpoint";
import { instant, type Rows } from "../rows";

export const { path } = INGEST["subscription-quota"];

export const parse = (body: unknown, now: number) => parseSubscriptionQuota(body, now);

export const ingest: Ingest = (body, { poster, now }) => open(subscriptionQuota(parse(body, now), poster.sender));

/** A subscription quota post's samples, each under the sampling host, which never names the seat. */
function subscriptionQuota({ samples }: SubscriptionQuotaUpload, { person, host }: Sender): Rows {
	return {
		subscription_quota_samples: samples.map((s) => ({
			person,
			host,
			provider: s.provider,
			pool: s.pool,
			account: s.account,
			window: s.window,
			at: s.at,
			used_percent: s.used_percent,
			resets_at: s.resets_at === null ? null : instant(s.resets_at, "a sample's resets_at"),
			monthly_usd: s.monthly_usd,
			share_of_weekly: s.share_of_weekly,
			grant: s.grant_claim?.grant ?? null,
			grant_result: s.grant_claim?.result ?? null,
			grant_at: s.grant_claim === null ? null : instant(s.grant_claim.at, "a grant claim's at"),
		})),
	};
}
