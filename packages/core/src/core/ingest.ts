// The visibility server's push endpoints, which hosts, CI, and the `quest land` daemon post to with a bearer token (or,
// for CI, a GitHub Actions OIDC token), and the largest body each takes.

const KiB = 1024;
const MiB = 1024 * KiB;

/** Each `/ingest/*` endpoint's path and body limit in bytes, by the kind of post it takes. */
export const INGEST = {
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
	/** A {@link CiUpload}: one run attempt's tests and benchmark points. */
	ci: { path: "/ingest/ci", limit: 16 * MiB },
	/** A {@link QueueUpload}: the daemon's candidate state changes. */
	queue: { path: "/ingest/queue", limit: MiB },
	/** An opted-in host's hourly samples and buffered events. */
	"host-metrics": { path: "/ingest/host-metrics", limit: 10 * MiB },
	/** A {@link TranscriptUpload}: whole lines of one transcript file, the largest a harness writes about 1 MiB. */
	transcripts: { path: "/ingest/transcripts", limit: 10 * MiB },
} as const;

/** The kind of post an `/ingest/*` endpoint takes. */
export type IngestKind = keyof typeof INGEST;

/** The audience a GitHub Actions job asks its OIDC token for to push to the cache (`core.getIDToken("kixel.quest")`). */
export const OIDC_AUDIENCE = "kixel.quest";

/**
 * The audience a GitHub Actions job asks its OIDC token for to post to `/ingest/ci`: apart from the cache's, so a token
 * sent to another collector can never write the cache.
 */
export const CI_AUDIENCE = "kixel.quest/ci";
