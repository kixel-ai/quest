// `/ingest/*`: hosts, CI, and the `quest land` daemon push their records here, each endpoint's module
// (src/endpoints/) parsing its body with the core parser its sender checks against and mapping it to rows. Every table is a
// ReplacingMergeTree on its natural key, so a retried post replaces its earlier copy, except a heartbeat, which the
// server times on receipt, so a retried one is a second beat naming the same ended sessions, and a hold, whose copies
// merge to their latest times in any order. `POST /ingest/pr-state` stores nothing: it answers what `quest` asks before
// acting on PRs (src/endpoints/pr-state.ts).
//
// Each holds a static ingest token naming its person and host; `/ingest/ci` also takes a GitHub Actions OIDC token,
// for its own run attempt in a repository of an allowed owner. The App must admit the repositories named by records,
// reviews, merges and holds. The preflight list is advisory: every post checks admission anew before the first insert.

import type { FindingOutcome, OutcomesRefused } from "@kixel-ai/quest-core/reviews";
import { boundedBytes, json } from "@kixel-ai/quest-protocol/http";
import {
	INGEST,
	INGEST_REPOSITORIES,
	type IngestKind,
	REVIEW_DECISION_STATUSES,
	REVIEW_DECISIONS,
} from "@kixel-ai/quest-protocol/ingest";
import { GITHUB_READ_TOKEN, GITHUB_READ_TOKEN_REJECTED } from "@kixel-ai/quest-protocol/ingest/github-token";
import type { HoldUpload } from "@kixel-ai/quest-protocol/ingest/holds";
import { PR_STATE, parsePrStateRequest } from "@kixel-ai/quest-protocol/pr-state";
import { TASK_CACHE_EVENTS_PATH } from "@kixel-ai/quest-protocol/task-cache";
import { type IngestConfig, refuse, repositories, writerAccess } from "./admission";
import { bearer, match, type Sender } from "./auth";
import type { Post, Poster } from "./endpoint";
import { answerPrState, type DecisionLookupRef, recordedDecisions } from "./endpoints/pr-state";
import { taskCacheEvent } from "./endpoints/task-cache";
import { type Claims, isJwt, Refused } from "./oidc";
import { Unfit } from "./rows";
import { budgeted, type Connection, insert, rows as query } from "./shared/clickhouse";
import { ENDPOINTS } from "./wire";

const UTF8 = new TextDecoder("utf-8", { fatal: true });

const KINDS = new Map<string, IngestKind>(Object.entries(INGEST).map(([kind, { path }]) => [path, kind as IngestKind]));

/** Whether `path` is an ingest endpoint. */
export const isIngest = (path: string): boolean =>
	path === GITHUB_READ_TOKEN ||
	path === REVIEW_DECISIONS ||
	path === INGEST_REPOSITORIES ||
	path === PR_STATE.path ||
	path === TASK_CACHE_EVENTS_PATH ||
	KINDS.has(path);

async function authorize(
	request: Request,
	kind: IngestKind | "repositories" | "pr-state",
	config: IngestConfig,
): Promise<Poster | Response> {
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
	if (!config.oidc.owners.includes(claims.owner)) return refuse(403, `${claims.owner}'s repositories do not post here`);
	return { kind: "oidc", claims };
}

/** A refusal of the post or some outcomes, or the admitted target for a review permission check. */
type Admission =
	| { repository: string }
	| { elsewhere: string }
	| { outcomes: FindingOutcome[] }
	| { repository_id: number; installation: number }
	| null;

/** An outcome's round, whose repository's coverage decides it. */
type RoundRef = Pick<FindingOutcome, "repository" | "number" | "harness" | "session" | "round">;
const roundKey = (r: RoundRef) => JSON.stringify([r.repository, r.number, r.harness, r.session, r.round]);

/** A session `upload` reports gone that only other hosts have posted holding that key, which `sender` cannot see end. */
async function goneElsewhere(db: Connection, upload: HoldUpload, sender: Sender): Promise<string | null> {
	const gone = upload.holds.filter(({ goneAt }) => goneAt !== null);
	if (gone.length === 0) return null;
	const form = new FormData();
	const refs = gone.map(({ number, key, harness, session }) => JSON.stringify({ number, key, harness, session }));
	form.set("refs", new Blob([refs.join("\n")]), "refs.json");
	const [found] = await query<{ session: string }>(db, form, {
		refs_format: "JSONEachRow",
		refs_structure: "number UInt32, key String, harness String, session String",
		param_id: String(upload.repositoryId),
		param_person: sender.person,
		param_host: sender.host,
		query: `SELECT session FROM holds
			WHERE repository_id = {id:UInt64} AND (number, key, harness, session) IN (SELECT * FROM refs)
			GROUP BY number, key, harness, session
			HAVING countIf(person = {person:String} AND host = {host:String}) = 0 LIMIT 1`,
	});
	return found?.session ?? null;
}

/** The parsers enforce one primary name per upload. Outcomes can also name other repositories. */
async function checkAdmission(db: Connection, upload: NonNullable<Post["admit"]>, poster: Poster): Promise<Admission> {
	const eligible = await repositories(db);
	const primary =
		"picks" in upload
			? upload.picks[0]
			: "runs" in upload
				? upload.runs[0]
				: "records" in upload
					? (upload.records[0] ?? upload.breakages[0])
					: undefined;
	const target = primary && eligible.get(primary.repository);
	if (primary) {
		if (target?.repository_id !== upload.repositoryId)
			return { repository: `${primary.repository} (id ${upload.repositoryId})` };
	} else if (![...eligible.values()].some((row) => row.repository_id === upload.repositoryId))
		return { repository: String(upload.repositoryId) };
	if ("holds" in upload && poster.kind === "token") {
		const elsewhere = await goneElsewhere(db, upload, poster.sender);
		return elsewhere === null ? null : { elsewhere };
	}
	if (!("outcomes" in upload)) return null;
	const listed = upload.outcomes.filter((outcome) => eligible.has(outcome.repository));
	const revoked = new Set<string>();
	if (listed.length > 0) {
		// v_finding_outcomes attributes an outcome to its posted round first, even after another repository takes
		// the name. Send just the referenced keys as one external table, so a large post stays out of the URL.
		const form = new FormData();
		const keys = listed.map(({ repository, number, harness, session, round }) =>
			JSON.stringify({ repository, number, harness, session, round }),
		);
		form.set("refs", new Blob([keys.join("\n")]), "refs.json");
		const rounds = await query<RoundRef>(db, form, {
			refs_format: "JSONEachRow",
			refs_structure: "repository String, number UInt32, harness String, session String, round UInt16",
			query: `WITH (SELECT aliases FROM v_alias_lookup) AS aliases
				SELECT DISTINCT repository, number, harness, session, round FROM review_rounds FINAL
				WHERE (repository, number, harness, session, round) IN (SELECT * FROM refs)
				AND if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> x.1 <= named_at, aliases[repository]), 2))
					NOT IN (SELECT repository_id FROM app_repositories FINAL WHERE admitted)`,
		});
		for (const round of rounds) revoked.add(roundKey(round));
	}
	const refused = upload.outcomes.filter((o) => !eligible.has(o.repository) || revoked.has(roundKey(o)));
	return refused.length > 0 ? { outcomes: refused } : (target ?? null);
}

function unavailable(path: string, error: unknown) {
	console.error(`${path}: the admission check or insert failed`, error);
	return refuse(502, "the database refused or did not answer; retry later", { "Retry-After": "60" });
}

/** A GitHub node ID. */
const NODE_ID = /^[A-Za-z0-9_+/=-]{1,128}$/;

/** Answer {@link REVIEW_DECISIONS}, which only a `quest` from before review locks were dropped still asks. */
async function reviewDecisions(request: Request, poster: Poster, config: IngestConfig) {
	const params = new URL(request.url).searchParams;
	const unrecorded = params.get("unrecorded");
	if (unrecorded !== null && unrecorded !== "1") return refuse(400, "expected unrecorded=1");
	const statuses = params.get("statuses")?.split(",") ?? [];
	if (statuses.length > REVIEW_DECISION_STATUSES || !statuses.every((id) => NODE_ID.test(id)))
		return refuse(400, `expected up to ${REVIEW_DECISION_STATUSES} statuses, each a node ID`);
	let lookup: DecisionLookupRef;
	try {
		const asked = { repositoryId: Number(params.get("repositoryId")), number: Number(params.get("number")) };
		lookup = { ...parsePrStateRequest({ pulls: [asked] }).pulls![0]!, statuses };
	} catch (error) {
		return refuse(400, (error as Error).message);
	}
	const admitted = [...(await repositories(config.db)).values()].find(
		(row) => row.repository_id === lookup.repositoryId,
	);
	const refused = await writerAccess(poster, admitted, config);
	if (refused) return refused;
	const [found] = await recordedDecisions(config.db, [lookup]);
	return json(200, unrecorded ? found : found!.filter(({ decisions }) => decisions !== null), {
		"Cache-Control": "no-store",
	});
}

const REPOSITORY_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})$/;

async function githubReadToken(request: Request, poster: Poster, config: IngestConfig) {
	const params = new URL(request.url).searchParams;
	const name = params.get("repository") ?? "";
	const rejected = params.get(GITHUB_READ_TOKEN_REJECTED) ?? undefined;
	if (rejected !== undefined && !/^[a-f0-9]{64}$/.test(rejected))
		return refuse(400, "expected `rejected` as a token's lowercase hex SHA-256");
	const matched = REPOSITORY_NAME.exec(name);
	if (!matched || matched[1] === "." || matched[1] === "..") return refuse(400, "expected a repository as owner/repo");
	if (poster.kind !== "token" || !poster.sender.githubId) return refuse(403, "writer access required");
	const admitted = (await repositories(config.db)).get(name.toLowerCase());
	if (!admitted) return refuse(404, `repository ${name} is not admitted by the Kixel Quest App`);
	if (!config.readToken) return refuse(503, "GitHub App unavailable");
	const refused = await writerAccess(poster, admitted, config);
	if (refused) return refused;
	try {
		const minted = await config.readToken(admitted.installation, admitted.repository_id, config.now(), rejected);
		return json(
			200,
			{ token: minted.token, expiresAt: minted.expiresAt, viewer: poster.sender.person },
			{ "Cache-Control": "no-store" },
		);
	} catch (error) {
		console.error("Cannot mint a GitHub App read token", error);
		return refuse(503, "GitHub could not mint a read token; retry later", { "Retry-After": "60" });
	}
}

/** Serve one `/ingest/*` request. */
export async function handleIngest(
	request: Request,
	path: string,
	config: IngestConfig,
	/** ClickHouse as the bounded read-only user, which answers {@link PR_STATE}. */
	reader: Connection,
): Promise<Response> {
	if (path === TASK_CACHE_EVENTS_PATH) return taskCacheEvent(request, config);
	const kind =
		path === GITHUB_READ_TOKEN || path === REVIEW_DECISIONS || path === INGEST_REPOSITORIES
			? "repositories"
			: path === PR_STATE.path
				? "pr-state"
				: KINDS.get(path);
	if (kind === undefined) return refuse(404, "not an ingest endpoint");
	const method = kind === "repositories" ? "GET" : "POST";
	if (request.method !== method) return refuse(405, `use ${method}`, { Allow: method });
	const poster = await authorize(request, kind, config);
	if (poster instanceof Response) return poster;
	if (kind === "repositories") {
		config = { ...config, db: budgeted(config.db) };
		try {
			if (path === GITHUB_READ_TOKEN) return await githubReadToken(request, poster, config);
			if (path === REVIEW_DECISIONS) return await reviewDecisions(request, poster, config);
			return json(200, { repositories: [...(await repositories(config.db)).keys()] }, { "Cache-Control": "no-store" });
		} catch (error) {
			return unavailable(path, error);
		}
	}
	const { limit } = kind === "pr-state" ? PR_STATE : INGEST[kind];
	const body = await boundedBytes(request, limit);
	if (body === null) return refuse(413, `the body is over ${limit} bytes; post less at once`);
	config = { ...config, db: budgeted(config.db) };
	let parsed: Post | string;
	try {
		const value: unknown = JSON.parse(UTF8.decode(body));
		if (kind === "pr-state")
			return await answerPrState(value, poster, config, reader).catch((e) => unavailable(path, e));
		const now = config.now();
		parsed =
			kind === "ci"
				? ENDPOINTS.ci.ingest(value, { poster, now })
				: poster.kind === "token"
					? ENDPOINTS[kind].ingest(value, { poster, now, queueSenders: config.queueSenders })
					: "this endpoint takes an ingest token";
	} catch (error) {
		// The core parsers throw plain errors naming the malformed field, as JSON.parse does a malformed body.
		return refuse(400, error instanceof Error ? error.message : String(error));
	}
	if (typeof parsed === "string") return refuse(403, parsed);
	const counts: Record<string, number> = {};
	const writers = new Set<number>();
	try {
		if (parsed.admit !== null) {
			const admission = await checkAdmission(config.db, parsed.admit, poster);
			if (admission && "outcomes" in admission) {
				const named = [...new Set(admission.outcomes.map((o) => o.repository))].join(", ");
				return json(422, {
					error: `the Kixel Quest App does not admit the rounds of these outcomes on ${named} here; post again without them`,
					outcomes: admission.outcomes,
				} satisfies OutcomesRefused);
			}
			// Records and reviews answer 422, for which their senders drop the upload, unlike a 403, which they retry.
			if (admission && "repository" in admission)
				return refuse(422, `repository ${admission.repository} is not one the Kixel Quest App admits here`);
			if (admission && "elsewhere" in admission)
				return refuse(422, `only the host of session ${admission.elsewhere} can report it gone`);
			if (admission) {
				try {
					if (!config.canPush || poster.kind !== "token" || poster.sender.githubId === null)
						throw new Error("no GitHub App or uploader ID");
					const verified = await config.canPush({
						installation: admission.installation,
						repository: admission.repository_id,
						sender: poster.sender.githubId,
						now: config.now(),
					});
					if (verified) writers.add(admission.repository_id);
				} catch (error) {
					console.error("Cannot confirm the review uploader's push access", error);
					return refuse(503, "GitHub could not confirm push access; retry later", { "Retry-After": "60" });
				}
			}
		}
		const mapped = typeof parsed.rows === "function" ? parsed.rows(writers) : parsed.rows;
		for (const [table, values] of Object.entries(mapped)) {
			counts[table] = values.length;
			if (values.length > 0) await insert(config.db, table, values);
		}
	} catch (error) {
		if (error instanceof Unfit) return refuse(400, error.message);
		return unavailable(path, error);
	}
	if (counts.queue_landings) config.landed?.();
	return json(200, { rows: counts });
}
