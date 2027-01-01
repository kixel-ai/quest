// The kixel.quest visibility server migrates ClickHouse, then serves queries, ingest posts and GitHub webhooks, and
// serves the first-party dashboard behind Cloudflare Access.
//
// Environment:
// - CLICKHOUSE_URL: ClickHouse's HTTP interface (default http://127.0.0.1:8123)
// - CLICKHOUSE_USER, CLICKHOUSE_PASSWORD: a user with DDL, insert, and access-management rights (default user `default`)
// - CLICKHOUSE_RO_PASSWORD: the password migrations give the read-only `quest_ro` user
// - QUEST_QUERY_TOKEN_SHA256: comma-separated hex SHA-256 digests of the bearer tokens `/api/query`,
//   `/api/health` and `/api/runaways` accept
// - QUEST_EXPECTED_HOSTS: comma-separated always-on hosts whose stale or missing heartbeat degrades `/api/health`;
//   unset, every host's heartbeat is informational
// - QUEST_HEARTBEAT_STALE_MINUTES: the heartbeat age `/api/health` calls stale (default 120); `?stale=` overrides it
// - QUEST_INGEST_TOKEN_SHA256: comma-separated `login:githubId@host=<hex SHA-256>` entries naming each ingest token's holder
// - QUEST_GITHUB_BROKER_TOKENS: comma-separated `login:githubId@host[;repos=owner/repo,...]=<hex SHA-256>` entries naming
//   each token `/ingest/github-token` answers, which no ingest token does; unset, it answers none
// - QUEST_TASK_CACHE_EVENTS_TOKEN_SHA256: comma-separated SHA-256 hex digests for the cache Worker's event receiver
// - QUEST_OIDC_OWNER_IDS: comma-separated `login:githubId` GitHub owners whose Actions jobs may post to `/ingest/ci`
//   with an OIDC token; unset, `/ingest/ci` takes ingest tokens alone
// - CF_ACCESS_TEAM, CF_ACCESS_AUD: both or neither, the Access team name and application audience
// - GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, GITHUB_WEBHOOK_SECRET: the existing GitHub App's credentials
// - GITHUB_READ_APPS: optional comma-separated `<appId>=<pemPath>` entries for extra read-only GitHub Apps pooled
//   into `/ingest/github-token` alongside the primary App; requires GITHUB_APP_ID
// - QUEST_INTERNAL_OWNERS: comma-separated GitHub owners whose repositories the App admits, dropping others' deliveries
//   (all four or none: unset, `/webhooks/github` answers 404 and no redelivery or repository sweep runs)
// - QUEST_QUEUE_SENDER: comma-separated person@host entries allowed to confirm landings and post queue snapshots
// - QUEST_TREE_SYNC_STALL_MINUTES and QUEST_ATTRIBUTION_STALE_MINUTES: maximum tree sync wait and age of
//   session attribution results, respectively (default 60 each).
// - QUEST_QUEUE_STALL_MINUTES: age of a queue build, snapshot, or PR with no live build that degrades /api/health
//   (default 60); a queue that keeps building without an outcome degrades it after five times as long
// - QUEST_DISABLED_STREAMS: comma-separated ClickHouse-owned streams (queue_snapshots, ci_stages, ci_runs,
//   host_gate_runs, cache_savings, workflow_jobs, workflow_runs) this deployment never receives; `/api/health` and
//   the dashboard report them disabled, and a disabled queue_snapshots never degrades it. queue_snapshots is
//   disabled without a QUEST_QUEUE_SENDER, since only a queue sender may post one
// - QUEST_META_REPOS: comma-separated owner/repo names whose spend the dashboard counts as tooling meta-work rather
//   than product work; unset, it shows no such bucket
// - HOST, PORT: where to listen (default 127.0.0.1:8080)

import { readFileSync } from "node:fs";
import { INGEST } from "@kixel-ai/quest-protocol/ingest";
import { QUERY_PATH } from "@kixel-ai/quest-protocol/query";
import { dashboard } from "../dashboards/server";
import { access, type Verify } from "./access";
import type { IngestConfig } from "./admission";
import { brokerTokens, ingestTokens, ownerIds, queueSenders, tokenDigests } from "./auth";
import { breakageSync } from "./breakages";
import { lookups } from "./culprits";
import {
	disabledStreams,
	expectedHosts,
	type HealthConfig,
	handleHealth,
	handleHealthz,
	handleRunaways,
	STALE_MINUTES,
	sharedHealth,
	staleMinutes,
} from "./health";
import { handleIngest, ingestLimits, isIngest } from "./ingest";
import { DATABASE, migrate, READONLY_USER } from "./migrate";
import { verifier } from "./oidc";
import { priceCatalog } from "./prices";
import { handleQuery, type QueryConfig } from "./query";
import { type Recovery, recovery } from "./redelivery";
import { refEvents } from "./refs";
import { type Connection, STATEMENT_TIMEOUT } from "./shared/clickhouse";
import { github } from "./shared/github";
import { parseReadApps } from "./shared/read-token-pool";
import { tracker } from "./shared/repositories";
import { syncTree } from "./shared/sync-tree";
import { treeSyncQueue } from "./shared/tree-sync-worker";
import { handleWebhook, WEBHOOK_LIMIT, type Webhook } from "./shared/webhook";
import { shutdown } from "./shutdown";

const required = (name: string): string => {
	const value = process.env[name];
	if (value === undefined || value === "") throw new Error(`${name} is not set`);
	return value;
};

/** What the server's routes need. */
interface Config {
	query: QueryConfig;
	/** `/api/health`'s checks, by default no expected hosts, a 120-minute threshold, and no redelivery. */
	health?: HealthConfig;
	webhook?: Webhook;
	ingest: IngestConfig;
	/** Cloudflare Access verifier. Without it there is no dashboard. */
	verifyAccess?: Verify;
	/** Repositories whose spend the dashboard counts as tooling meta-work, from {@link repositoryNames}. */
	metaRepos?: string[];
}

const notFound = () => new Response("not found\n", { status: 404 });

/** HTTP routes for Bun, and the background loop that keeps their health checks fresh. */
export function routes(config: Config) {
	const health = sharedHealth(
		config.query.readonly,
		config.health ?? {
			expectedHosts: [],
			staleMinutes: STALE_MINUTES,
			redelivery: () => ({ status: "unconfigured" }),
		},
	);
	const limits = ingestLimits();
	const site =
		config.verifyAccess &&
		dashboard(config.verifyAccess, { db: config.query.readonly, health, metaRepos: config.metaRepos });
	return {
		healthLoop: health.loop,
		fetch: async (request: Request): Promise<Response> => {
			const path = new URL(request.url).pathname;
			if (path === "/healthz") return handleHealthz(request, config.query.readonly, health.config);
			if (path === "/api/health") return handleHealth(request, config.query, health);
			if (path === "/api/runaways") return handleRunaways(request, config.query, health);
			if (path === "/webhooks/github") return config.webhook ? handleWebhook(request, config.webhook) : notFound();
			if (path === QUERY_PATH) return handleQuery(request, config.query);
			if (isIngest(path)) return handleIngest(request, path, config.ingest, config.query.readonly, limits);
			return site ? site(request) : notFound();
		},
	};
}

/** Parse a comma-separated list of GitHub owners, lowercased. */
export function owners(list: string): string[] {
	const names = list
		.split(",")
		.map((name) => name.trim().toLowerCase())
		.filter((name) => name !== "");
	for (const name of names)
		if (!/^[a-z0-9](?:[a-z0-9-]{0,38})$/.test(name)) throw new Error(`${name} is not a GitHub owner`);
	return names;
}

/** Parse a comma-separated list of `owner/repo` names, lowercased. */
export function repositoryNames(list: string): string[] {
	const names = list
		.split(",")
		.map((name) => name.trim().toLowerCase())
		.filter((name) => name !== "");
	for (const name of names)
		if (!/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/.test(name))
			throw new Error(`${name} is not an owner/repo repository name`);
	return names;
}

if (import.meta.main) {
	const url = process.env.CLICKHOUSE_URL || "http://127.0.0.1:8123";
	const admin: Connection = {
		url,
		user: process.env.CLICKHOUSE_USER || "default",
		password: process.env.CLICKHOUSE_PASSWORD ?? "",
	};
	const readonlyPassword = required("CLICKHOUSE_RO_PASSWORD");
	const queryTokens = tokenDigests(required("QUEST_QUERY_TOKEN_SHA256"));
	const tokens = ingestTokens(required("QUEST_INGEST_TOKEN_SHA256"));
	const brokers = brokerTokens(process.env.QUEST_GITHUB_BROKER_TOKENS ?? "", tokens);
	const senders = queueSenders(process.env.QUEST_QUEUE_SENDER ?? "");
	const taskCacheTokenSetting = "QUEST_TASK_CACHE_EVENTS_TOKEN_SHA256";
	const taskCacheTokenList = process.env[taskCacheTokenSetting];
	const taskCacheTokens =
		taskCacheTokenList === undefined ? undefined : tokenDigests(taskCacheTokenList, taskCacheTokenSetting);
	const oidcOwners = ownerIds(process.env.QUEST_OIDC_OWNER_IDS ?? "");
	const metaRepos = repositoryNames(process.env.QUEST_META_REPOS ?? "");
	const expected = expectedHosts(process.env.QUEST_EXPECTED_HOSTS ?? "");
	const minutes = (name: string) => {
		const value = process.env[name];
		if (!value) return undefined;
		const parsed = staleMinutes(value);
		if (parsed === null) throw new Error(`${name} is not whole minutes from 1 to 10080`);
		return parsed;
	};
	const stale = minutes("QUEST_HEARTBEAT_STALE_MINUTES") ?? STALE_MINUTES;
	const stall = minutes("QUEST_QUEUE_STALL_MINUTES");
	const treeSyncStallMinutes = minutes("QUEST_TREE_SYNC_STALL_MINUTES");
	const attributionStaleMinutes = minutes("QUEST_ATTRIBUTION_STALE_MINUTES");
	const disabled = disabledStreams(process.env.QUEST_DISABLED_STREAMS ?? "");
	if (senders.size === 0 && !disabled.includes("queue_snapshots")) disabled.push("queue_snapshots");
	const verifyAccess =
		process.env.CF_ACCESS_TEAM === undefined && process.env.CF_ACCESS_AUD === undefined
			? undefined
			: access(required("CF_ACCESS_TEAM"), required("CF_ACCESS_AUD"));
	const db: Connection = { ...admin, database: DATABASE, timeout: STATEMENT_TIMEOUT };
	// Optional as a whole, so the server deploys before the App's credentials are provisioned.
	const app = ["GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY", "GITHUB_WEBHOOK_SECRET", "QUEST_INTERNAL_OWNERS"];
	const missing = app.filter((name) => !process.env[name]);
	if (missing.length > 0 && missing.length < app.length) throw new Error(`${missing.join(", ")} not set`);
	const extraReadAppsList = process.env.GITHUB_READ_APPS?.trim() ?? "";
	if (missing.length > 0 && extraReadAppsList !== "") throw new Error("GITHUB_READ_APPS requires GITHUB_APP_ID");
	const appId = Number(process.env.GITHUB_APP_ID);
	const gh =
		missing.length === 0
			? await (async () => {
					const readApps = parseReadApps(extraReadAppsList, appId).map(({ id, pemPath }) => ({
						id,
						pem: readFileSync(pemPath, "utf8"),
					}));
					return github(appId, required("GITHUB_APP_PRIVATE_KEY"), undefined, { readApps });
				})()
			: null;
	const internal = gh ? owners(required("QUEST_INTERNAL_OWNERS")) : [];
	if (gh && internal.length === 0) throw new Error("QUEST_INTERNAL_OWNERS names no owner");
	const repositories = gh
		? tracker(db, gh.listing, internal, Date.now, (repository, installation) =>
				syncTree(db, gh, repository, installation),
			)
		: null;
	const culprits = gh ? lookups(db, gh.pull) : null;
	const breakages = culprits && breakageSync(db, () => void culprits.schedule());
	const redelivery: Recovery | null = gh ? recovery(gh.app, Date.now, { db, appId }) : null;
	const treeSync = gh ? treeSyncQueue(db, gh) : null;
	const webhook: Webhook | undefined =
		gh && repositories && culprits && breakages && treeSync
			? {
					secret: required("GITHUB_WEBHOOK_SECRET"),
					db,
					owners: internal,
					admitted: repositories.admitted,
					seed: repositories.seed,
					resolve: gh.resolve,
					tagCommit: gh.tagCommit,
					culprits: () => void culprits.schedule(),
					breakages: () => void breakages.schedule(),
					onRef: refEvents(db, gh.tip, treeSync.enqueue),
					invalidateGrants: gh.invalidateGrants,
					names: repositories.names,
				}
			: undefined;
	// A catalog that does not load stops the start rather than failing each request for it.
	priceCatalog(Date.now());
	const { applied } = await migrate(admin, readonlyPassword);
	console.log(applied.length === 0 ? "schema is current" : `applied migrations ${applied.join(", ")}`);
	const { healthLoop, ...handlers } = routes({
		verifyAccess,
		metaRepos,
		webhook,
		health: {
			expectedHosts: expected,
			staleMinutes: stale,
			queueStallMinutes: stall,
			treeSyncStallMinutes,
			attributionStaleMinutes,
			disabledStreams: disabled,
			redelivery: redelivery ? redelivery.state : () => ({ status: "unconfigured" }),
		},
		query: {
			readonly: { url, user: READONLY_USER, password: readonlyPassword, database: DATABASE },
			tokens: queryTokens,
		},
		ingest: {
			db,
			canPush: gh?.canPush,
			readToken: gh?.readToken,
			queueSenders: senders,
			landed: () => void breakages?.schedule(),
			tokens,
			brokerTokens: brokers,
			taskCacheTokens,
			oidc: oidcOwners.size === 0 ? null : { verify: verifier(), owners: oidcOwners },
			now: Date.now,
		},
	});
	await repositories?.load();
	const server = Bun.serve({
		hostname: process.env.HOST || "127.0.0.1",
		port: Number(process.env.PORT || 8080),
		// A query's response waits for its end (up to query.ts's 20 s budget), past Bun's 10 s idle default.
		idleTimeout: 30,
		// Each handler bounds its own body; this only stops Bun buffering more than the largest takes.
		maxRequestBodySize: Math.max(WEBHOOK_LIMIT, ...Object.values(INGEST).map((e) => e.limit)),
		...handlers,
	});
	const loops = [healthLoop, redelivery, repositories, culprits, breakages, treeSync].filter((loop) => loop !== null);
	for (const loop of loops) loop.start();
	const signals = ["SIGTERM", "SIGINT"] as const;
	const exit = async () => {
		// A second signal ends the process at once.
		for (const signal of signals) process.off(signal, exit);
		await shutdown(server, loops);
		process.exit(0);
	};
	for (const signal of signals) process.on(signal, exit);
	console.log(`listening on ${server.url}`);
}
