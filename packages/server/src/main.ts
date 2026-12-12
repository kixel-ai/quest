// The kixel.quest visibility server migrates ClickHouse, then serves queries, ingest posts and GitHub webhooks, and
// proxies every other route to local Grafana for humans Cloudflare Access signed in.
//
// Environment:
// - CLICKHOUSE_URL: ClickHouse's HTTP interface (default http://127.0.0.1:8123)
// - CLICKHOUSE_USER, CLICKHOUSE_PASSWORD: a user with DDL, insert, and access-management rights (default user `default`)
// - CLICKHOUSE_RO_PASSWORD: the password migrations give the read-only `quest_ro` user
// - CLICKHOUSE_GRAFANA_PASSWORD: the password migrations give Grafana's read-only `quest_grafana` user; unset, each start
//   resets that user to accept no password
// - QUEST_QUERY_TOKEN_SHA256: comma-separated hex SHA-256 digests of the bearer tokens `/api/query` and
//   `/api/health` accept
// - QUEST_EXPECTED_HOSTS: comma-separated always-on hosts whose stale or missing heartbeat degrades `/api/health`;
//   unset, every host's heartbeat is informational
// - QUEST_HEARTBEAT_STALE_MINUTES: the heartbeat age `/api/health` calls stale (default 120); `?stale=` overrides it
// - QUEST_INGEST_TOKEN_SHA256: comma-separated `login:githubId@host=<hex SHA-256>` entries naming each ingest token's holder
// - QUEST_TASK_CACHE_EVENTS_TOKEN_SHA256: comma-separated SHA-256 hex digests for the cache Worker's event receiver
// - QUEST_OIDC_OWNERS: comma-separated GitHub owners whose Actions jobs may post to `/ingest/ci` with an OIDC token;
//   unset, `/ingest/ci` takes ingest tokens alone
// - CF_ACCESS_TEAM, CF_ACCESS_AUD: both or neither, the Access team name and application audience
// - GRAFANA_URL: Grafana's local origin (such as http://127.0.0.1:3000), which needs both Access settings; unset, every
//   route but the server's own answers 404
// - GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, GITHUB_WEBHOOK_SECRET: the existing GitHub App's credentials
// - QUEST_INTERNAL_OWNERS: comma-separated GitHub owners whose repositories the App admits to breakages
//   (all four or none: unset, `/webhooks/github` answers 404 and no redelivery or repository sweep runs)
// - QUEST_QUEUE_SENDER: comma-separated person@host entries allowed to confirm landings and post queue snapshots
// - QUEST_QUEUE_STALL_MINUTES: age of a queue entry or snapshot that degrades /api/health (default 60)
// - HOST, PORT: where to listen (default 127.0.0.1:8080)

import { INGEST, QUERY_PATH } from "@kixel-ai/quest-core/core";

import { github } from "./shared/github";
import { lookups } from "./culprits";
import { type Recovery, recovery } from "./redelivery";
import { refEvents } from "./refs";
import { tracker } from "./shared/repositories";
import { snapshot } from "./shared/sync-tree";
import { WEBHOOK_LIMIT, handleWebhook, type Webhook } from "./shared/webhook";
import { ingestTokens, queueSenders, tokenDigests } from "./auth";
import { type Connection } from "./shared/clickhouse";
import { type HealthConfig, STALE_MINUTES, expectedHosts, handleHealth, handleHealthz, staleMinutes } from "./health";
import { type IngestConfig, handleIngest, isIngest } from "./ingest";
import { DATABASE, GRAFANA_USER, READONLY_USER, migrate, setPassword } from "./migrate";
import { verifier } from "./oidc";
import { type QueryConfig, handleQuery } from "./query";

import { access } from "./access";
import { type ProxyConfig, type Tunnel, proxy, tunnel, upstream } from "./proxy";

const required = (name: string): string => {
	const value = process.env[name];
	if (value === undefined || value === "") throw new Error(`${name} is not set`);
	return value;
};

/** What the server's routes need. */
export interface Config {
	query: QueryConfig;
	/** `/api/health`'s checks, by default no expected hosts, a 120-minute threshold, and no redelivery. */
	health?: HealthConfig;
	webhook?: Webhook;
	ingest: IngestConfig;
	/** Where every other route goes; unset, they answer 404. */
	grafana?: ProxyConfig;
}

const notFound = () => new Response("not found\n", { status: 404 });

/** The server's routes and the WebSocket handler proxied upgrades use, as `Bun.serve` takes them. */
export function routes(config: Config) {
	const grafana = config.grafana && proxy(config.grafana);
	const health: HealthConfig = config.health ?? {
		expectedHosts: [],
		staleMinutes: STALE_MINUTES,
		redelivery: () => ({ status: "unconfigured" }),
	};
	return {
		fetch: async (request: Request, server: Bun.Server<Tunnel>): Promise<Response | undefined> => {
			const path = new URL(request.url).pathname;
			if (path === "/healthz") return handleHealthz(request, config.query.readonly);
			if (path === "/api/health") return handleHealth(request, config.query, health);
			if (path === "/webhooks/github")
				return config.webhook ? handleWebhook(request, config.webhook) : notFound();
			if (path === QUERY_PATH) return handleQuery(request, config.query);
			if (isIngest(path)) return handleIngest(request, path, config.ingest);
			return grafana ? grafana(request, server) : notFound();
		},
		websocket: tunnel,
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
	const senders = queueSenders(process.env.QUEST_QUEUE_SENDER ?? "");
	const taskCacheTokenSetting = "QUEST_TASK_CACHE_EVENTS_TOKEN_SHA256";
	const taskCacheTokenList = process.env[taskCacheTokenSetting];
	const taskCacheTokens =
		taskCacheTokenList === undefined ? undefined : tokenDigests(taskCacheTokenList, taskCacheTokenSetting);
	const oidcOwners = owners(process.env.QUEST_OIDC_OWNERS ?? "");
	const expected = expectedHosts(process.env.QUEST_EXPECTED_HOSTS ?? "");
	const staleSetting = process.env.QUEST_HEARTBEAT_STALE_MINUTES || undefined;
	const stale = staleSetting === undefined ? STALE_MINUTES : staleMinutes(staleSetting);
	if (stale === null) throw new Error("QUEST_HEARTBEAT_STALE_MINUTES is not whole minutes from 1 to 10080");
	const stall = process.env.QUEST_QUEUE_STALL_MINUTES
		? staleMinutes(process.env.QUEST_QUEUE_STALL_MINUTES)
		: undefined;
	if (stall === null) throw new Error("QUEST_QUEUE_STALL_MINUTES is not whole minutes from 1 to 10080");
	const verifyAccess =
		process.env.CF_ACCESS_TEAM === undefined && process.env.CF_ACCESS_AUD === undefined
			? undefined
			: access(required("CF_ACCESS_TEAM"), required("CF_ACCESS_AUD"));
	// Grafana trusts the user header the proxy sets, so it is never reachable without Access in front.
	const grafanaUrl = process.env.GRAFANA_URL || undefined;
	if (grafanaUrl && !verifyAccess) throw new Error("GRAFANA_URL needs CF_ACCESS_TEAM and CF_ACCESS_AUD");
	const grafana: ProxyConfig | undefined =
		grafanaUrl && verifyAccess ? { verify: verifyAccess, upstream: upstream(grafanaUrl) } : undefined;
	const db = { ...admin, database: DATABASE };
	// Optional as a whole, so the server deploys before the App's credentials are provisioned.
	const app = ["GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY", "GITHUB_WEBHOOK_SECRET", "QUEST_INTERNAL_OWNERS"];
	const missing = app.filter((name) => !process.env[name]);
	if (missing.length > 0 && missing.length < app.length) throw new Error(`${missing.join(", ")} not set`);
	const gh =
		missing.length === 0
			? await github(Number(required("GITHUB_APP_ID")), required("GITHUB_APP_PRIVATE_KEY"))
			: null;
	const internal = gh ? owners(required("QUEST_INTERNAL_OWNERS")) : [];
	if (gh && internal.length === 0) throw new Error("QUEST_INTERNAL_OWNERS names no owner");
	const repositories = gh ? tracker(db, gh.listing, internal, Date.now) : null;
	const culprits = gh ? lookups(db, gh.pull) : null;
	const redelivery: Recovery | null = gh ? recovery(gh.app) : null;
	const webhook: Webhook | undefined =
		gh && repositories && culprits
			? {
					secret: required("GITHUB_WEBHOOK_SECRET"),
					db,
					seed: repositories.seed,
					resolve: gh.resolve,
					culprits: () => void culprits.schedule(),
					onRef: refEvents(db, gh.tip, async (repository, sha, at, id) =>
						snapshot(db, repository, sha, at, await gh.token(id)),
					),
				}
			: undefined;
	const { applied } = await migrate(admin, readonlyPassword);
	await setPassword(db, GRAFANA_USER, process.env.CLICKHOUSE_GRAFANA_PASSWORD || null);
	console.log(applied.length === 0 ? "schema is current" : `applied migrations ${applied.join(", ")}`);
	const server = Bun.serve({
		hostname: process.env.HOST || "127.0.0.1",
		port: Number(process.env.PORT || 8080),
		// A query's response waits for its end (up to query.ts's 20 s budget), past Bun's 10 s idle default.
		idleTimeout: 30,
		// Each handler bounds its own body; this only stops Bun buffering more than the largest takes.
		maxRequestBodySize: Math.max(WEBHOOK_LIMIT, ...Object.values(INGEST).map((e) => e.limit)),
		...routes({
			grafana,
			webhook,
			health: {
				expectedHosts: expected,
				staleMinutes: stale,
				queueStallMinutes: stall,
				redelivery: redelivery ? redelivery.state : () => ({ status: "unconfigured" }),
			},
			query: {
				readonly: { url, user: READONLY_USER, password: readonlyPassword, database: DATABASE },
				tokens: queryTokens,
			},
			ingest: {
				db,
				queueSenders: senders,
				tokens,
				taskCacheTokens,
				oidc: oidcOwners.length === 0 ? null : { verify: verifier(), owners: oidcOwners },
				now: Date.now,
			},
		}),
	});
	if (redelivery && repositories && culprits) {
		redelivery.start();
		repositories.start();
		culprits.start();
	}
	console.log(`listening on ${server.url}`);
}
