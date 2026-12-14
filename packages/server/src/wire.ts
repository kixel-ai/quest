// The wire contract: the core parser each `/ingest/*` endpoint checks a post's body with before mapping it to rows.
// Senders (the CLI, CI, the `quest land` daemon, and the cache Worker) and this server deploy separately, so the
// `server-skew` check (scripts/check-skew.ts) runs a merge base's table against this tree's payloads and back.

import {
	INGEST,
	type IngestKind,
	TASK_CACHE_EVENTS_PATH,
	parseCi,
	parseDecisions,
	parseHeartbeat,
	parseHostMetrics,
	parseMerges,
	parseQueue,
	parseQuota,
	parseReviews,
	parseSubscriptionQuota,
	parseTaskCacheEvent,
	parseTranscript,
	parseUpload,
} from "@kixel-ai/quest-core/core";

/** Each endpoint's body parser, by the kind of post it takes; `now` is the receipt time, epoch ms. */
export const PARSERS = {
	merges: (body: unknown) => parseMerges(body),
	records: (body: unknown) => parseUpload(body),
	reviews: (body: unknown) => parseReviews(body),
	decisions: (body: unknown) => parseDecisions(body),
	quota: (body: unknown, now: number) => parseQuota(body, now),
	heartbeats: (body: unknown) => parseHeartbeat(body),
	ci: (body: unknown) => parseCi(body),
	queue: (body: unknown) => parseQueue(body),
	"host-metrics": (body: unknown, now: number) => parseHostMetrics(body, now),
	"subscription-quota": (body: unknown, now: number) => parseSubscriptionQuota(body, now),
	transcripts: (body: unknown) => parseTranscript(body),
	/** The cache Worker's lookup events, at `TASK_CACHE_EVENTS_PATH`. */
	"task-cache": (body: unknown) => parseTaskCacheEvent(body),
} satisfies Record<IngestKind | "task-cache", (body: unknown, now: number) => unknown>;

/** An endpoint the wire contract covers. */
export type Endpoint = keyof typeof PARSERS;

/** The body an endpoint takes, as its parser returns it. */
export type Body<K extends Endpoint> = ReturnType<(typeof PARSERS)[K]>;

/** The path each endpoint is served at, which its senders post to. */
export const PATHS: Record<Endpoint, string> = {
	...(Object.fromEntries(Object.entries(INGEST).map(([kind, { path }]) => [kind, path])) as Record<
		IngestKind,
		string
	>),
	"task-cache": TASK_CACHE_EVENTS_PATH,
};
