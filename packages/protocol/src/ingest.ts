// The visibility server's push endpoints, which hosts, CI, and the `quest land` daemon post to with a bearer token (or,
// for CI, a GitHub Actions OIDC token), and the largest body each takes. Each endpoint's schema has its own module, here
// or in core.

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

/**
 * The ingest endpoint answering `GET` with `{"repositories": ["owner/repo", ...]}`, the lowercase names it covers that the
 * caller can push to. `"incomplete": true` joins them when GitHub could not say for others, which it never names.
 */
export const INGEST_REPOSITORIES = "/ingest/repositories";

/**
 * The ingest endpoint answering `GET` with the model price catalog `token-max --prices-file` reads, under a strong
 * `ETag`, the quoted hex SHA-256 of its bytes, that `If-None-Match` revalidates. Senders check the body against it.
 */
export const INGEST_PRICES = "/ingest/prices";

/** Writer-only verified decision lists for one repository ID and PR number, plus any review statuses named. */
export const REVIEW_DECISIONS = "/ingest/review-decisions";

/** The most comma-separated `statuses` one {@link REVIEW_DECISIONS} request may name. */
export const REVIEW_DECISION_STATUSES = 100;
