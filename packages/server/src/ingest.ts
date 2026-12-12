// `POST /ingest/*`: hosts, CI, and the `quest land` daemon push their records here, each endpoint parsing its body
// with the core parser its sender checks against, and inserting the rows it maps to (src/rows.ts). Every table is a
// ReplacingMergeTree on its natural key, so a retried post replaces its earlier copy, except a heartbeat, which the
// server times on receipt, so a retried one is a second beat naming the same ended sessions.
//
// Each holds a static ingest token naming its person and host; `/ingest/ci` also takes a GitHub Actions OIDC token,
// for its own run attempt in a repository of an allowed owner. A transcript chunk is stored only for a repository the
// Kixel Quest App admits, so a server with none admitted stores none.

import { INGEST, TASK_CACHE_EVENTS_PATH, type IngestKind } from "@kixel-ai/quest-core/core";

import { type IngestToken, type Sender, bearer, match } from "./auth";
import { type Connection, insert } from "./shared/clickhouse";
import { boundedBytes, json } from "./shared/http";
import { hostMetrics } from "./host-metrics";
import { type Claims, Refused, isJwt } from "./oidc";
import * as rows from "./rows";
import { admitted } from "./shared/repositories";
import { taskCacheEvent } from "./task-cache";
import { PARSERS } from "./wire";

/** The host a CI post authorized by an OIDC token is attributed to. */
export const ACTIONS_HOST = "github-actions";

/** What the handler needs. */
export interface IngestConfig {
	/** ClickHouse as a user that may insert. */
	db: Connection;
	tokens: IngestToken[];
	/** Digests authorized for task cache events only. */
	taskCacheTokens?: Buffer[];
	/** The `person@host` identities trusted for queue snapshots and landing evidence. */
	queueSenders?: ReadonlySet<string>;
	/** GitHub Actions OIDC, or null to accept static tokens alone. */
	oidc: {
		verify(token: string): Promise<Claims>;
		/** The lowercase owners whose repositories' jobs may post. */
		owners: string[];
	} | null;
	now(): number;
}

/** Who authorized a post. */
type Poster = { kind: "token"; sender: Sender } | { kind: "oidc"; claims: Claims };

/** A post's rows, and the GitHub ID of the repository that must be admitted to store them, null for none. */
interface Post {
	rows: rows.Rows;
	admit: number | null;
}

/** Rows any repository may store; the Worker retirement moves records and reviews onto admission. */
const open = (written: rows.Rows): Post => ({ rows: written, admit: null });

/** Each endpoint's post from its parsed body, or the reason it refused the poster. */
const ENDPOINTS: {
	[K in IngestKind]: (
		body: unknown,
		poster: K extends "ci" ? Poster : Sender,
		now: number,
		queueSenders?: ReadonlySet<string>,
	) => Post | string;
} = {
	records: (body, sender, now) => open(rows.records(PARSERS.records(body), sender, now)),
	reviews: (body, sender, now) => {
		const upload = PARSERS.reviews(body);
		const ids = Object.fromEntries(upload.runs.map((run) => [run.repository, upload.repositoryId]));
		return open(rows.reviews(upload, sender, new Date(now).toISOString(), ids));
	},
	decisions: (body) => open(rows.decisions(PARSERS.decisions(body))),
	quota: (body, sender, now) => open(rows.quota(PARSERS.quota(body, now), sender)),
	heartbeats: (body, sender, now) => open(rows.heartbeat(PARSERS.heartbeats(body), sender, now)),
	queue: (body, sender, now, queueSenders) => {
		const upload = PARSERS.queue(body);
		const trusted = queueSenders?.has(`${sender.person}@${sender.host}`) ?? false;
		if (upload.snapshot && !trusted) return "only a configured queue sender can post a snapshot";
		// The poll time wins replacement. Allow the host metrics clock skew, but never pin a queue far into the future.
		if (upload.snapshot && Date.parse(upload.snapshot.at) > now + 5 * 60_000)
			throw new Error("the queue snapshot is more than five minutes ahead of the server");
		return open(rows.queue(upload, sender, trusted));
	},
	"host-metrics": (body, sender, now) => open(hostMetrics(PARSERS["host-metrics"](body, now), sender)),
	transcripts: (body, sender) => {
		const upload = PARSERS.transcripts(body);
		return { rows: rows.transcripts(upload, sender), admit: upload.repositoryId };
	},
	ci: (body, poster) => {
		const upload = PARSERS.ci(body);
		if (poster.kind === "token") return open(rows.ci(upload, poster.sender.host));
		const { claims } = poster;
		const { run } = upload;
		// A job posts only its own run attempt, as the token names it, so a token minted in one repository, run, or ref
		// cannot write another's, nor relabel its own as `main`'s.
		const branch = claims.ref.startsWith("refs/heads/") ? claims.ref.slice("refs/heads/".length) : claims.ref;
		if (
			run.repository !== claims.repository ||
			run.runId !== claims.runId ||
			run.attempt !== claims.attempt ||
			run.commit !== claims.sha ||
			run.event !== claims.event ||
			run.branch !== branch
		)
			return `the token is for ${claims.repository} run ${claims.runId} attempt ${claims.attempt} (${claims.event} on ${branch} at ${claims.sha}), not the posted run`;
		return open(rows.ci(upload, ACTIONS_HOST));
	},
};

const UTF8 = new TextDecoder("utf-8", { fatal: true });

const KINDS = new Map<string, IngestKind>(Object.entries(INGEST).map(([kind, { path }]) => [path, kind as IngestKind]));

/** Whether `path` is an ingest endpoint. */
export const isIngest = (path: string): boolean => path === TASK_CACHE_EVENTS_PATH || KINDS.has(path);

const refuse = (status: number, error: string, headers: Record<string, string> = {}) =>
	json(status, { error }, headers);

async function authorize(request: Request, kind: IngestKind, config: IngestConfig): Promise<Poster | Response> {
	const unauthorized = (why: string) => refuse(401, why, { "WWW-Authenticate": "Bearer" });
	const token = bearer(request.headers.get("Authorization"));
	if (token === null) return unauthorized("an ingest token is required as `Authorization: Bearer <token>`");
	const found = match(
		token,
		config.tokens.map((t) => t.digest),
	);
	if (found >= 0) return { kind: "token", sender: config.tokens[found]!.sender };
	if (kind !== "ci" || config.oidc === null || !isJwt(token)) return unauthorized("not an ingest token issued here");
	let claims: Claims;
	try {
		claims = await config.oidc.verify(token);
	} catch (error) {
		if (error instanceof Refused) return unauthorized(`the OIDC token is refused: ${error.message}`);
		console.error("verifying an OIDC token failed", error);
		return refuse(502, "the OIDC token could not be checked against GitHub's keys; retry later", {
			"Retry-After": "60",
		});
	}
	if (!config.oidc.owners.includes(claims.owner))
		return refuse(403, `${claims.owner}'s repositories do not post here`);
	return { kind: "oidc", claims };
}

/** Serve one `/ingest/*` request. */
export async function handleIngest(request: Request, path: string, config: IngestConfig): Promise<Response> {
	if (path === TASK_CACHE_EVENTS_PATH) return taskCacheEvent(request, config);
	const kind = KINDS.get(path);
	if (kind === undefined) return refuse(404, "not an ingest endpoint");
	if (request.method !== "POST") return refuse(405, "use POST with the JSON body", { Allow: "POST" });
	const poster = await authorize(request, kind, config);
	if (poster instanceof Response) return poster;
	const { limit } = INGEST[kind];
	const body = await boundedBytes(request, limit);
	if (body === null) return refuse(413, `the body is over ${limit} bytes; post less at once`);
	let parsed: Post | string;
	try {
		// Refused rather than decoded with replacements, which would shift a transcript's byte offsets.
		const value: unknown = JSON.parse(UTF8.decode(body));
		const now = config.now();
		parsed =
			kind === "ci"
				? ENDPOINTS.ci(value, poster, now)
				: poster.kind === "token"
					? ENDPOINTS[kind](value, poster.sender, now, config.queueSenders)
					: "this endpoint takes an ingest token";
	} catch (error) {
		// The core parsers throw plain errors naming the malformed field, as JSON.parse does a malformed body.
		return refuse(400, error instanceof Error ? error.message : String(error));
	}
	if (typeof parsed === "string") return refuse(403, parsed);
	const counts: Record<string, number> = {};
	try {
		if (parsed.admit !== null && !(await admitted(config.db, parsed.admit)))
			return refuse(403, `repository ${parsed.admit} is not one the Kixel Quest App admits here`);
		for (const [table, values] of Object.entries(parsed.rows)) {
			counts[table] = values.length;
			if (values.length > 0) await insert(config.db, table, values);
		}
	} catch (error) {
		console.error(`${path}: the admission check or insert failed`, error);
		return refuse(502, "the database refused or did not answer; retry later", { "Retry-After": "60" });
	}
	return json(200, { rows: counts });
}
