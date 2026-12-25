// The visibility server's push endpoints, which hosts, CI, and the `quest land` daemon post to with a bearer token (or,
// for CI, a GitHub Actions OIDC token), and the largest body each takes.

import { parser } from "@kixel-ai/quest-protocol/parse";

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

/** A short-lived single-repository GitHub App read token returned by {@link GITHUB_READ_TOKEN}. */
export interface GitHubReadToken {
	token: string;
	expiresAt: string;
	viewer: string;
}

/** Validate a {@link GITHUB_READ_TOKEN} response. */
export function parseGitHubReadToken(value: unknown): GitHubReadToken {
	const { isObject, fail, exact, instant, text } = parser("github read token");
	if (!isObject(value)) return fail("the response");
	exact(value, ["token", "expiresAt", "viewer"], "the response");
	return {
		token: text(value.token, "token"),
		expiresAt: instant(value.expiresAt, "expiresAt"),
		viewer: text(value.viewer, "viewer"),
	};
}

/** The most comma-separated `statuses` one {@link REVIEW_DECISIONS} request may name. */
export const REVIEW_DECISION_STATUSES = 100;

/** Successful merge picks for one repository, timed at the pick, before any retries. */
export interface MergeUpload {
	repositoryId: number;
	picks: {
		repository: string;
		number: number;
		head: string;
		mode: "auto_merge" | "manual";
		at: string;
		rulesVersion?: string;
	}[];
}

/** Validate one repository's merge picks before admitting any of them. */
export function parseMerges(value: unknown): MergeUpload {
	const { isObject, fail, exact, pull, repository, sha, instant, oneOf, text, whole } = parser("merge post");
	if (!isObject(value)) return fail("the post");
	exact(value, ["repositoryId", "picks"], "the post");
	if (!Array.isArray(value.picks) || !value.picks.length) return fail("the picks");
	const picks = value.picks.map((p): MergeUpload["picks"][number] => {
		if (!isObject(p)) return fail("a pick");
		exact(p, ["repository", "number", "head", "mode", "at", "rulesVersion"], "a pick");
		return {
			repository: repository(p.repository, "repository"),
			number: whole(p.number, "number", 0xffffffff, 1),
			head: sha(p.head, "head"),
			mode: oneOf(p.mode, ["auto_merge", "manual"] as const, "mode"),
			at: instant(p.at, "at"),
			...(p.rulesVersion === undefined ? {} : { rulesVersion: text(p.rulesVersion, "rulesVersion") }),
		};
	});
	if (new Set(picks.map((p) => p.repository)).size !== 1) fail("picks name more than one repository");
	return { repositoryId: pull(value.repositoryId, "repositoryId"), picks };
}

/** A session's claim on one PR hold. Repeating or reordering posts changes nothing: the latest times win. */
export interface HoldOwner {
	/** The PR held. */
	number: number;
	/** The `quest:active` label's timeline event ID, or the claim commit's SHA for a starter hold. */
	key: string;
	harness: string;
	session: string;
	/** When the session last took or continued the hold. */
	at: string;
	/** When its host found the session's process gone, or null while unknown, which never means alive. */
	goneAt: string | null;
}

/** One repository's hold owners, on the host that posts them. */
export interface HoldUpload {
	repositoryId: number;
	holds: HoldOwner[];
}

/** Validate one repository's hold owners before admitting any of them. */
export function parseHolds(value: unknown): HoldUpload {
	const { isObject, fail, exact, pull, instant, text, whole } = parser("hold post");
	if (!isObject(value)) return fail("the post");
	exact(value, ["repositoryId", "holds"], "the post");
	if (!Array.isArray(value.holds) || !value.holds.length) return fail("the holds");
	const holds = value.holds.map((h): HoldOwner => {
		if (!isObject(h)) return fail("a hold");
		exact(h, ["number", "key", "harness", "session", "at", "goneAt"], "a hold");
		const at = instant(h.at, "at");
		const goneAt = h.goneAt === null ? null : instant(h.goneAt, "goneAt");
		if (goneAt !== null && Date.parse(goneAt) < Date.parse(at)) fail("goneAt is before at");
		return {
			number: whole(h.number, "number", 0xffffffff, 1),
			key: text(h.key, "key"),
			harness: text(h.harness, "harness"),
			session: text(h.session, "session"),
			at,
			goneAt,
		};
	});
	return { repositoryId: pull(value.repositoryId, "repositoryId"), holds };
}
