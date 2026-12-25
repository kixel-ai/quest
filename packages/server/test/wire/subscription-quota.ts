import type { SubscriptionSeat } from "@kixel-ai/quest-core/subscription-quota";
import type { parse } from "../../src/endpoints/subscription-quota";
import { bodies, type Canonical, HOUR, iso, MINUTE, NOW } from "./shared";

type Body = ReturnType<typeof parse>;

type QuotaSample = Body["samples"][number];
/** A seven-day sample; the quota variants start from it with one seat field replaced. */
const quotaSample = {
	at: iso(NOW - MINUTE),
	provider: "claude",
	pool: "claude",
	account: "personal",
	window: "seven_day",
	used_percent: 10,
	resets_at: iso(NOW + HOUR),
	monthly_usd: 100,
	share_of_weekly: null,
	grant_claim: null,
} satisfies QuotaSample;

export const canonical = [
	{
		samples: [
			{
				at: iso(NOW - MINUTE),
				provider: "claude",
				pool: "claude",
				account: "personal",
				window: "fable",
				used_percent: 42.5,
				resets_at: iso(NOW + 2 * HOUR),
				monthly_usd: 200,
				share_of_weekly: 0.25,
				grant_claim: { grant: "weekly-reset", result: "claimed", at: iso(NOW - 2 * MINUTE) },
			},
		],
	},
	// A sample leaving `grant_claim` out, as senders do and the parser reads as null, which its output type always
	// names (so the cast); one with no reset or price. skew.test.ts's round trip expects that null.
	{
		samples: [
			{ ...quotaSample, window: "five_hour", grant_claim: undefined } as unknown as QuotaSample,
			{ ...quotaSample, resets_at: null, monthly_usd: null },
		],
	},
] satisfies Canonical<Body>;

const quota = (seat: SubscriptionSeat): Body => ({
	samples: [{ ...quotaSample, ...seat }],
});
const claude = quota({ provider: "claude", pool: "claude" });
const codex = quota({ provider: "codex", pool: "codex" });
// Antigravity's pools both come from one seat, so a pool variant keeps its provider.
const gemini = quota({ provider: "antigravity", pool: "gemini" });

export const payloads = bodies<Body>(canonical, {
	"samples.provider": { claude, codex, antigravity: gemini },
	"samples.pool": {
		claude,
		codex,
		gemini,
		antigravity_claude_gpt: gemini,
	},
	// Only a fable sample may carry a share, so the window variants start from a body that has none.
	"samples.window": { five_hour: claude, seven_day: claude, fable: claude },
});
