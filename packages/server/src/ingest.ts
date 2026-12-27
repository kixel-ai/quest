// `/ingest/*`: hosts, CI, and the `quest land` daemon push their records here, each endpoint's module
// (src/endpoints/) parsing its body with the core parser its sender checks against and mapping it to rows. Every table is a
// ReplacingMergeTree on its natural key, so a retried post replaces its earlier copy, except a heartbeat, which the
// server times on receipt, so a retried one is a second beat naming the same ended sessions, and a hold, whose copies
// merge to their latest times in any order. `POST /ingest/pr-state` stores nothing: it answers what `quest` asks before
// acting on PRs (src/endpoints/pr-state.ts). `GET /ingest/prices` answers the model price catalog (src/prices.ts).
//
// Each holds a static ingest token naming its person and host; `/ingest/ci` also takes a GitHub Actions OIDC token,
// for its own run attempt in a repository of an allowed owner. For static tokens the App must admit the repositories
// named by records, reviews, merges, holds, queue events, decisions, alerts and CI, and the holder must be able to push to them.
// Every post is checked anew before the first insert. `GET /ingest/github-token` takes a broker token instead.

import type { FindingOutcome, OutcomesRefused } from "@kixel-ai/quest-core/reviews";
import { boundedBytes, json } from "@kixel-ai/quest-protocol/http";
import {
	INGEST,
	INGEST_PRICES,
	INGEST_REPOSITORIES,
	type IngestKind,
	REVIEW_DECISION_STATUSES,
	REVIEW_DECISIONS,
} from "@kixel-ai/quest-protocol/ingest";
import {
	GITHUB_READ_TOKEN,
	GITHUB_READ_TOKEN_EXHAUSTED,
	GITHUB_READ_TOKEN_EXHAUSTED_MAX,
	GITHUB_READ_TOKEN_REJECTED,
} from "@kixel-ai/quest-protocol/ingest/github-token";
import type { HoldUpload } from "@kixel-ai/quest-protocol/ingest/holds";
import { PR_STATE, parsePrStateRequest } from "@kixel-ai/quest-protocol/pr-state";
import { TASK_CACHE_EVENTS_PATH } from "@kixel-ai/quest-protocol/task-cache";
import {
	type Admitted,
	type IngestConfig,
	pushAccess,
	refuse,
	repositories,
	Unconfirmed,
	unconfirmed,
	writable,
	writerAccess,
} from "./admission";
import { bearer, match, REPOSITORY_NAME, type Sender } from "./auth";
import type { Post, Poster, TokenPoster } from "./endpoint";
import { answerPrState, type DecisionLookupRef, recordedDecisions } from "./endpoints/pr-state";
import { taskCacheEvent } from "./endpoints/task-cache";
import { type Claims, isJwt, Refused } from "./oidc";
import { answerPrices } from "./prices";
import { type Rows, Unfit } from "./rows";
import { budgeted, type Connection, insert, rows as query } from "./shared/clickhouse";
import { type Limiter, limiter, PoolFull } from "./shared/limits";
import { AllAppsExhaustedError } from "./shared/read-token-pool";
import { ENDPOINTS } from "./wire";

/**
 * How many posts one Actions run, or one ingest token's holder, may make to `/ingest/ci` at once and per minute: two
 * from each of the 256 jobs GitHub runs from one matrix.
 */
export const CI_POSTS = 512;

// A fresh check costs two REST reads. Pace one token to GitHub's baseline installation quota
// (https://docs.github.com/rest/using-the-rest-api/rate-limits-for-the-rest-api#primary-rate-limit-for-github-app-installations).
export const GITHUB_REQUESTS = Math.floor(5000 / 60 / 2);

export function ingestLimits() {
	return { ci: limiter(CI_POSTS), github: limiter(GITHUB_REQUESTS) };
}

const rateLimited = (checks = 1) =>
	refuse(429, "too many GitHub requests; retry later", {
		"Retry-After": String(Math.ceil((60 * checks) / GITHUB_REQUESTS)),
		"Cache-Control": "no-store",
	});

const UTF8 = new TextDecoder("utf-8", { fatal: true });

const KINDS = new Map<string, IngestKind>(Object.entries(INGEST).map(([kind, { path }]) => [path, kind as IngestKind]));

/** Whether `path` is an ingest endpoint. */
export const isIngest = (path: string): boolean =>
	path === GITHUB_READ_TOKEN ||
	path === REVIEW_DECISIONS ||
	path === INGEST_REPOSITORIES ||
	path === INGEST_PRICES ||
	path === PR_STATE.path ||
	path === TASK_CACHE_EVENTS_PATH ||
	KINDS.has(path);

async function authorize(
	request: Request,
	kind: IngestKind | "repositories" | "pr-state" | "prices",
	config: IngestConfig,
	limits: ReturnType<typeof ingestLimits>,
): Promise<(TokenPoster & { rateKey: string }) | { kind: "oidc"; claims: Claims } | Response> {
	const unauthorized = (why: string) => refuse(401, why, { "WWW-Authenticate": "Bearer" });
	const token = bearer(request.headers.get("Authorization"));
	if (token === null) return unauthorized("an ingest token is required as `Authorization: Bearer <token>`");
	const found = match(
		token,
		config.tokens.map((t) => t.digest),
	);
	if (found >= 0) {
		// The catalog is served from memory, so it spends no budget.
		const rateLimit = kind === "repositories" ? "github" : kind === "prices" ? "none" : ENDPOINTS[kind].rateLimit;
		const rateKey = `${kind}:${found}`;
		if (rateLimit === "github" && !limits.github(rateKey, config.now())) return rateLimited();
		return { kind: "token", sender: config.tokens[found]!.sender, rateKey };
	}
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
	if (config.oidc.owners.get(claims.owner) !== claims.ownerId)
		return refuse(403, `${claims.owner}'s repositories do not post here`);
	return { kind: "oidc", claims };
}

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

/**
 * Refuse `upload` unless the App admits, and `poster` can push to, every repository it names. A decision batch can
 * name several repositories. Review outcomes can name others and are refused apart. Every refusal is a 422,
 * for which senders drop the upload, unlike a 403, which they retry; it never says whether the App or GitHub refused.
 */
async function checkAdmission(config: IngestConfig, upload: Post["admit"], poster: Poster): Promise<Response | null> {
	const { db } = config;
	const eligible = await repositories(db);
	// CI, decisions and alerts carry only names. Resolve them all before asking GitHub about any.
	if (!("repositoryId" in upload)) {
		const entries = "run" in upload ? [upload.run] : "decisions" in upload ? upload.decisions : upload.events;
		const names = new Set(entries.map(({ repository }) => repository));
		const denied = () => refuse(422, "every repository must be one the Kixel Quest App admits here for you to push to");
		const targets: Admitted[] = [];
		for (const name of names) {
			const target = eligible.get(name);
			if (!target) return denied();
			targets.push(target);
		}
		const allowed = await writable(poster, targets, config);
		return targets.every((target) => allowed.has(target.repository_id)) ? null : denied();
	}
	const primary =
		"picks" in upload
			? upload.picks[0]
			: "runs" in upload
				? upload.runs[0]
				: "records" in upload
					? (upload.records[0] ?? upload.breakages[0])
					: "events" in upload
						? upload.events[0]
						: undefined;
	const target = primary
		? eligible.get(primary.repository)
		: [...eligible.values()].find((row) => row.repository_id === upload.repositoryId);
	const named = primary ? `${primary.repository} (id ${upload.repositoryId})` : String(upload.repositoryId);
	if (target?.repository_id !== upload.repositoryId || !(await writable(poster, [target], config)).size)
		return refuse(422, `repository ${named} is not one the Kixel Quest App admits here for you to push to`);
	if ("holds" in upload && poster.kind === "token") {
		const elsewhere = await goneElsewhere(db, upload, poster.sender);
		if (elsewhere !== null) return refuse(422, `only the host of session ${elsewhere} can report it gone`);
	}
	if (!("outcomes" in upload)) return null;
	const listed = upload.outcomes.filter((outcome) => eligible.has(outcome.repository));
	// Where each outcome's round was posted, with no installation once the App no longer admits it.
	const posted = new Map<string, Admitted[]>();
	if (listed.length > 0) {
		// v_finding_outcomes attributes an outcome to its posted round first, even after another repository takes
		// the name. Send just the referenced keys as one external table, so a large post stays out of the URL.
		const form = new FormData();
		const keys = listed.map(({ repository, number, harness, session, round }) =>
			JSON.stringify({ repository, number, harness, session, round }),
		);
		form.set("refs", new Blob([keys.join("\n")]), "refs.json");
		const rounds = await query<RoundRef & Admitted>(db, form, {
			refs_format: "JSONEachRow",
			refs_structure: "repository String, number UInt32, harness String, session String, round UInt16",
			output_format_json_quote_64bit_integers: "0",
			query: `WITH (SELECT aliases FROM v_alias_lookup) AS aliases
				SELECT DISTINCT r.repository AS repository, r.number AS number, r.harness AS harness, r.session AS session,
					r.round AS round, r.id AS repository_id, a.installation AS installation, n.name AS name
				FROM (
					SELECT repository, number, harness, session, round,
						if(repository_id != 0, repository_id, tupleElement(arrayLast(x -> x.1 <= named_at, aliases[repository]), 2)) AS id
					FROM review_rounds FINAL
					WHERE (repository, number, harness, session, round) IN (SELECT * FROM refs)
				) AS r
				LEFT JOIN (
					SELECT repository_id, argMax(installation, at) AS installation FROM app_repositories FINAL
					WHERE admitted GROUP BY repository_id
				) AS a ON a.repository_id = r.id
				LEFT JOIN v_repositories AS n ON n.repository_id = r.id`,
		});
		for (const round of rounds) posted.set(roundKey(round), [...(posted.get(roundKey(round)) ?? []), round]);
	}
	const owners = (outcome: FindingOutcome): Admitted[] => {
		const current = eligible.get(outcome.repository);
		return current ? [current, ...(posted.get(roundKey(outcome)) ?? [])] : [];
	};
	const admitted = upload.outcomes.flatMap(owners).filter(({ installation }) => installation !== 0);
	const pushable = await writable(poster, admitted, config);
	const refused = upload.outcomes.filter((outcome) => {
		const of = owners(outcome);
		return of.length === 0 || of.some(({ repository_id }) => !pushable.has(repository_id));
	});
	if (refused.length === 0) return null;
	const names = [...new Set(refused.map((o) => o.repository))].join(", ");
	return json(422, {
		error: `the rounds of these outcomes on ${names} are not ones the Kixel Quest App admits here for you to push to; post again without them`,
		outcomes: refused,
	} satisfies OutcomesRefused);
}

/** Answer a check, read or insert that failed for now. */
function unavailable(path: string, error: unknown) {
	if (error instanceof PoolFull) return refuse(503, "writer checks busy; retry later", { "Retry-After": "1" });
	if (error instanceof Unconfirmed) return unconfirmed(error);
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

/**
 * Answer {@link GITHUB_READ_TOKEN}, which takes a broker token alone. A repository outside its scope, one the App does not
 * admit, and one its holder cannot push to are answered alike, so none tells which private repositories the App reads.
 */
async function githubReadToken(request: Request, config: IngestConfig, allow: Limiter) {
	const token = bearer(request.headers.get("Authorization"));
	const brokers = config.brokerTokens ?? [];
	const found =
		token === null
			? -1
			: match(
					token,
					brokers.map((t) => t.digest),
				);
	if (found < 0) return refuse(401, "a GitHub broker token is required", { "WWW-Authenticate": "Bearer" });
	if (!allow(`broker:${found}`, config.now())) return rateLimited();
	const { sender, repositories: scope } = brokers[found]!;
	const poster: Poster = { kind: "token", sender };
	const params = new URL(request.url).searchParams;
	const name = params.get("repository") ?? "";
	const rejected = params.get(GITHUB_READ_TOKEN_REJECTED) ?? undefined;
	if (rejected !== undefined && !/^[a-f0-9]{64}$/.test(rejected))
		return refuse(400, "expected `rejected` as a token's lowercase hex SHA-256");
	const exhaustedParam = params.get(GITHUB_READ_TOKEN_EXHAUSTED);
	let exhausted: string[] | undefined;
	if (exhaustedParam !== null) {
		exhausted = exhaustedParam.split(",").map((digest) => digest.trim());
		if (
			exhausted.length === 0 ||
			exhausted.length > GITHUB_READ_TOKEN_EXHAUSTED_MAX ||
			!exhausted.every((digest) => /^[a-f0-9]{64}$/.test(digest))
		)
			return refuse(
				400,
				`expected \`exhausted\` as 1 to ${GITHUB_READ_TOKEN_EXHAUSTED_MAX} comma-separated lowercase hex SHA-256 digests`,
			);
	}
	if (!REPOSITORY_NAME.test(name)) return refuse(400, "expected a repository as owner/repo");
	const lowerName = name.toLowerCase();
	const uncovered = () => refuse(404, `repository ${name} is not one this token reads`);
	if (scope && !scope.has(lowerName)) return uncovered();
	const admitted = (await repositories(config.db)).get(lowerName);
	if (!admitted) return uncovered();
	if (!config.readToken) return refuse(503, "GitHub App unavailable");
	try {
		const refused = await writerAccess(poster, admitted, config, { reportExhausted: true });
		if (refused) return refused.status === 403 ? uncovered() : refused;
		const minted = await config.readToken(admitted.installation, admitted.repository_id, config.now(), rejected, {
			repositoryName: lowerName,
			...(exhausted === undefined ? {} : { exhausted }),
		});
		return json(
			200,
			{ token: minted.token, expiresAt: minted.expiresAt, viewer: sender.person },
			{ "Cache-Control": "no-store" },
		);
	} catch (error) {
		if (error instanceof AllAppsExhaustedError) {
			const retryAfter = Math.max(1, Math.ceil((error.resetAt - config.now()) / 1000));
			return json(
				429,
				{
					error: `all GitHub App read tokens for ${name} are rate-limited until ${new Date(error.resetAt).toISOString()}`,
					resetAt: new Date(error.resetAt).toISOString(),
				},
				{ "Retry-After": String(retryAfter), "Cache-Control": "no-store" },
			);
		}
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
	limits: ReturnType<typeof ingestLimits>,
): Promise<Response> {
	if (path === TASK_CACHE_EVENTS_PATH) return taskCacheEvent(request, config);
	const kind =
		path === GITHUB_READ_TOKEN || path === REVIEW_DECISIONS || path === INGEST_REPOSITORIES
			? "repositories"
			: path === PR_STATE.path
				? "pr-state"
				: path === INGEST_PRICES
					? "prices"
					: KINDS.get(path);
	if (kind === undefined) return refuse(404, "not an ingest endpoint");
	const method = kind === "repositories" || kind === "prices" ? "GET" : "POST";
	if (request.method !== method) return refuse(405, `use ${method}`, { Allow: method });
	if (path === GITHUB_READ_TOKEN)
		return githubReadToken(request, { ...config, db: budgeted(config.db) }, limits.github).catch((e) =>
			unavailable(path, e),
		);
	const poster = await authorize(request, kind, config, limits);
	if (poster instanceof Response) return poster;
	if (kind === "prices") return answerPrices(request, config.now());
	if (kind !== "repositories" && ENDPOINTS[kind].rateLimit === "ci") {
		const from =
			poster.kind === "token"
				? `${poster.sender.person}@${poster.sender.host}`
				: `${poster.claims.repository} run ${poster.claims.runId}`;
		if (!limits.ci(from, config.now()))
			return refuse(429, `${from} posted over ${CI_POSTS} times in a minute; retry later`, { "Retry-After": "60" });
	}
	// PR-state reserves its distinct repository checks before GitHub work starts. Other live routes use the request budget.
	const reserve = (count: number) => {
		if (poster.kind !== "token") return refuse(403, "this endpoint takes an ingest token");
		return limits.github(`checks:${poster.rateKey}`, config.now(), count) ? null : rateLimited(count);
	};
	if (kind === "repositories") {
		config = { ...config, db: budgeted(config.db) };
		try {
			if (path === REVIEW_DECISIONS) return await reviewDecisions(request, poster, config);
			// Senders drop records for a name left out, so a list GitHub could not finish says so. They then keep those
			// records, and one repository's outage holds back no other's.
			const admitted = await repositories(config.db);
			const { allowed, failures } = await pushAccess(poster, [...admitted.values()], config);
			for (const failure of failures) console.error("Cannot confirm the caller's push access", failure);
			const names = [...admitted].filter(([, row]) => allowed.has(row.repository_id)).map(([name]) => name);
			return json(
				200,
				{ repositories: names, ...(failures.length > 0 && { incomplete: true }) },
				{ "Cache-Control": "no-store" },
			);
		} catch (error) {
			return unavailable(path, error);
		}
	}
	const { limit } = kind === "pr-state" ? PR_STATE : INGEST[kind];
	const body = await boundedBytes(request, limit);
	if (body === null) return refuse(413, `the body is over ${limit} bytes; post less at once`);
	config = { ...config, db: budgeted(config.db) };
	let rows: Rows;
	let upload: Post["admit"] | undefined;
	try {
		const value: unknown = JSON.parse(UTF8.decode(body));
		if (kind === "pr-state")
			return await answerPrState(value, poster, config, reader, request.signal, reserve).catch((e) =>
				unavailable(path, e),
			);
		const now = config.now();
		const endpoint = ENDPOINTS[kind];
		if (endpoint.admission === "host-scoped") {
			if (poster.kind !== "token") return refuse(403, "this endpoint takes an ingest token");
			rows = endpoint.ingest(value, { poster, now });
		} else {
			const trustedQueue =
				endpoint.admission === "push-or-queue" &&
				poster.kind === "token" &&
				config.queueSenders?.has(`${poster.sender.person}@${poster.sender.host}`);
			const parsed =
				endpoint.admission === "push-or-oidc"
					? endpoint.ingest(value, { poster, now })
					: poster.kind === "token"
						? endpoint.ingest(value, { poster, now, trustedQueue })
						: "this endpoint takes an ingest token";
			if (typeof parsed === "string") return refuse(403, parsed);
			rows = parsed.rows;
			if (poster.kind === "token" && !trustedQueue) upload = parsed.admit;
		}
	} catch (error) {
		// The core parsers throw plain errors naming the malformed field, as JSON.parse does a malformed body.
		return refuse(400, error instanceof Error ? error.message : String(error));
	}
	const counts: Record<string, number> = {};
	try {
		if (upload) {
			const refused = await checkAdmission(config, upload, poster);
			if (refused) return refused;
		}
		for (const [table, values] of Object.entries(rows)) {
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
