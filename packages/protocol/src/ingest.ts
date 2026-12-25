// The visibility server's push endpoints, which hosts, CI, and the `quest land` daemon post to with a bearer token (or,
// for CI, a GitHub Actions OIDC token), and the largest body each takes.

import { type Infer, parse, s } from "@kixel-ai/quest-protocol/schema";

const KiB = 1024;
const MiB = 1024 * KiB;

/** Each `/ingest/*` endpoint's path and body limit in bytes, by the kind of post it takes. */
export const INGEST = {
	merges: { path: "/ingest/merges", limit: MiB },
	/** A {@link RecordUpload}: one repository's queued sessions, kilobytes each. */
	records: { path: "/ingest/records", limit: 10 * MiB },
	/** A {@link ReviewUpload}: a few runs' rounds and findings. */
	reviews: { path: "/ingest/reviews", limit: MiB },
	/** A {@link DecisionUpload}: a backfill posts a few thousand at once. */
	decisions: { path: "/ingest/decisions", limit: MiB },
	/** A {@link QuotaUpload}: one sample a resource. */
	quota: { path: "/ingest/quota", limit: 4 * KiB },
	/** A {@link Heartbeat}: the sessions a host saw end in the last hour. */
	heartbeats: { path: "/ingest/heartbeats", limit: MiB },
	/** A {@link HoldUpload}: the sessions that took, continued, or left PR holds. */
	holds: { path: "/ingest/holds", limit: MiB },
	/** A {@link CiUpload}: one job's outcome, measurements and benchmark points. */
	ci: { path: "/ingest/ci", limit: 16 * MiB },
	/** A {@link QueueUpload}: the daemon's candidate state changes and live queue. */
	queue: { path: "/ingest/queue", limit: MiB },
	/** A {@link SubscriptionQuotaUpload}: a tick's or a backfill's subscription quota samples, a few hundred bytes each. */
	"subscription-quota": { path: "/ingest/subscription-quota", limit: MiB },
	/** An {@link AlertUpload}: what an alert receiver did with its alerts, a few hundred bytes an event. */
	alerts: { path: "/ingest/alerts", limit: MiB },
	/** An opted-in host's hourly samples and buffered events. */
	"host-metrics": { path: "/ingest/host-metrics", limit: 10 * MiB },
} as const;

/** The kind of post an `/ingest/*` endpoint takes. */
export type IngestKind = keyof typeof INGEST;

/** The ingest endpoint answering `GET` with `{"repositories": ["owner/repo", ...]}`, the lowercase names it covers. */
export const INGEST_REPOSITORIES = "/ingest/repositories";

/** Writer-only verified decision lists for one repository ID and PR number, plus any review statuses named. */
export const REVIEW_DECISIONS = "/ingest/review-decisions";

/** Writer-only short-lived read-only GitHub App installation token for one admitted repository. */
export const GITHUB_READ_TOKEN = "/ingest/github-token";

/**
 * The optional {@link GITHUB_READ_TOKEN} query parameter holding the hex SHA-256 of a token GitHub answered with 401,
 * so the server can mint anew rather than serve that token again.
 */
export const GITHUB_READ_TOKEN_REJECTED = "rejected";

const readToken = s.object({ token: s.text, expiresAt: s.instant, viewer: s.text });

/** A short-lived single-repository GitHub App read token returned by {@link GITHUB_READ_TOKEN}. */
type GitHubReadToken = Infer<typeof readToken>;

/** Validate a {@link GITHUB_READ_TOKEN} response. */
export const parseGitHubReadToken = (value: unknown): GitHubReadToken => parse(readToken, value, "github read token");

/** The most comma-separated `statuses` one {@link REVIEW_DECISIONS} request may name. */
export const REVIEW_DECISION_STATUSES = 100;

const pick = s.object({
	repository: s.repository,
	number: s.pull,
	head: s.sha,
	mode: s.enum(["auto_merge", "manual"]),
	at: s.instant,
	rulesVersion: s.optional(s.text),
});
const merges = s.refine(s.object({ repositoryId: s.ordinal, picks: s.array(pick, { min: 1 }) }), ({ picks }, at) => {
	if (picks.some((each) => each.repository !== picks[0]!.repository)) at.fail("name more than one repository", "picks");
});

/** Successful merge picks for one repository, timed at the pick, before any retries. */
export type MergeUpload = Infer<typeof merges>;

/** Validate one repository's merge picks before admitting any of them. */
export const parseMerges = (value: unknown): MergeUpload => parse(merges, value, "merge post");

const holdOwner = s.object({
	/** The PR held. */
	number: s.pull,
	/** The `quest:active` label's timeline event ID, or the claim commit's SHA for a starter hold. */
	key: s.text,
	harness: s.text,
	session: s.text,
	/** When the session last took or continued the hold. */
	at: s.instant,
	/** When its host found the session's process gone, or null while unknown, which never means alive. */
	goneAt: s.nullable(s.instant),
});

/** A session's claim on one PR hold. Repeating or reordering posts changes nothing: the latest times win. */
export type HoldOwner = Infer<typeof holdOwner>;

const holds = s.object({
	repositoryId: s.ordinal,
	holds: s.array(
		s.refine(holdOwner, (hold, at) => {
			if (hold.goneAt !== null && Date.parse(hold.goneAt) < Date.parse(hold.at)) at.fail("is before at", "goneAt");
		}),
		{ min: 1 },
	),
});

/** One repository's hold owners, on the host that posts them. */
export type HoldUpload = Infer<typeof holds>;

/** Validate one repository's hold owners before admitting any of them. */
export const parseHolds = (value: unknown): HoldUpload => parse(holds, value, "hold post");
