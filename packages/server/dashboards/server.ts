import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { json, text } from "@kixel-ai/quest-protocol/http";
import type { Verify } from "../src/access";
import { classify, GAPS, QUEUE_STALL_MINUTES, type SharedHealth, STREAM_STATUSES, streamPolicy } from "../src/health";
import { type Connection, send } from "../src/shared/clickhouse";
import { memo } from "../src/shared/coalesce";
import { pool } from "../src/shared/limits";
import { type Page, pages } from "./pages";
import { defaults, parameters, type QueryId, queries } from "./queries";

const files: [string, string, string][] = [
	["/", "text/html", "./ui/index.html"],
	...readdirSync(new URL("./ui/", import.meta.url))
		.filter((name) => name.endsWith(".js"))
		.map((name): [string, string, string] => [`/${name}`, "text/javascript", `./ui/${name}`]),
	["/dashboard.css", "text/css", "./ui/dashboard.css"],
	["/logo.svg", "image/svg+xml", "../../../design/theme/logo.svg"],
];
const assets = new Map(
	files.map(
		([path, mime, file]) => [path, { mime, body: readFileSync(new URL(file, import.meta.url), "utf8") }] as const,
	),
);
const bootstrap = assets.get("/")?.body.match(/<script>([\s\S]*?)<\/script>/)?.[1];
if (!bootstrap) throw new Error("missing dashboard bootstrap");
const hash = createHash("sha256").update(bootstrap.replaceAll("\r\n", "\n")).digest("base64");
const headers = {
	"Cache-Control": "private, no-store",
	"Content-Security-Policy": `default-src 'none'; script-src 'self' 'sha256-${hash}'; style-src 'self' 'unsafe-inline'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
	"X-Content-Type-Options": "nosniff",
	"Referrer-Policy": "no-referrer",
};

/** How long open dashboards share a page's or report's reads. */
const SHARED_MS = 60_000;
/** How many repositories' pages, and how many filtered reports, are kept: well past the active repositories. */
const SHARED_KEYS = 256;

async function read(db: Connection, sql: string, params: Record<string, string> = {}) {
	const response = await send(
		db,
		sql,
		{ default_format: "JSONEachRow", wait_end_of_query: "1", ...params },
		AbortSignal.timeout(20_000),
	);
	const body = await response.text();
	if (!response.ok) throw new Error(body);
	return body
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** What the dashboard reads and how it reports it. */
export interface DashboardConfig {
	db: Connection;
	health: SharedHealth;
	/** Lowercase `owner/repo` names whose spend counts as tooling meta-work, none by default. */
	metaRepos?: string[];
	now?: () => number;
}

/** Serve only Access-authenticated GETs. Share even in-flight reads between open dashboards. */
export function dashboard(verify: Verify, { db, health, metaRepos = [], now = Date.now }: DashboardConfig) {
	const { config: healthConfig } = health;
	const stall = healthConfig.queueStallMinutes ?? QUEUE_STALL_MINUTES;
	// Validated names hold no quote to escape.
	const meta = `[${metaRepos.map((name) => `'${name}'`).join(",")}]`;
	type Loaded = Awaited<ReturnType<typeof load>>;
	const shared = { ttl: SHARED_MS, now };
	const cache = memo<Loaded>({ ...shared, max: Object.keys(pages).length });
	// An unknown repository may be admitted at any moment, so only known ones are kept.
	const projects = memo<Loaded>({ ...shared, max: SHARED_KEYS, keep: (loaded) => loaded !== null });
	const reports = memo<Record<string, unknown>[]>({ ...shared, max: SHARED_KEYS });
	// Leave room for a page's parallel queries, bounding queued reads by the number of shared report keys.
	const slot = pool(3, SHARED_KEYS);
	const query = (sql: string, params: Record<string, string>) => slot(() => read(db, sql, params));
	async function load(page: Page, at: number, repo: string) {
		const params = { param_stall: String(stall), param_repo: repo, param_meta_repos: meta };
		if (
			page === "project" &&
			!(await query("SELECT 1 FROM v_repositories WHERE admitted AND shown={repo:String} LIMIT 1", params)).length
		)
			return null;
		const entries = Object.entries(pages[page]);
		const data: Record<string, unknown> = {};
		// Keep the home page readable when the all-stream health scan times out.
		await Promise.all(
			entries.map(async ([key, sql]) => {
				data[key] = await query(sql, params).catch((error: unknown) => {
					if (page === "attention" && key === "gaps") {
						console.error("Dashboard stream health read failed", error);
						return null;
					}
					if (page === "models/health" && key === "durations") {
						console.error("Dashboard session durations read failed", error);
						return null;
					}
					throw error;
				});
			}),
		);
		// Read `/api/health`'s own evaluation, so dashboard alerts cost no more queries and never drift from automated ones.
		if (page === "attention" || page === "system/ci" || page === "system/alerts") {
			const { checks } = await health.evaluation();
			if (page === "attention")
				data.anomalies = {
					spend: checks.spendAnomaly,
					escapeRate: checks.escapeRate,
					cacheHitRate: checks.cacheHitRate,
					runawaySessions: checks.runawaySessions,
					unpricedModels: checks.unpricedModels,
					alertEscalations: checks.alertEscalations,
				};
			if (page === "system/alerts")
				data.escalations = "error" in checks.alertEscalations ? null : checks.alertEscalations;
			else data.redStreaks = "error" in checks.workflowRedStreaks ? null : checks.workflowRedStreaks.streaks;
		}
		if (page === "models/spend") {
			const runaways = await health.runaways();
			data.runaways = "error" in runaways ? null : runaways;
		}
		const policy = streamPolicy(healthConfig, at);
		const classified = (rows: Record<string, unknown>[]) =>
			rows.map((row) => {
				const o = row.o as string | null;
				const view = {
					status: row.st as Parameters<typeof classify>[1]["status"],
					reason: row.why as string,
					observedAt: o === null ? null : Date.parse(`${o.replace(" ", "T")}Z`),
				};
				const { status, reason } = classify(row.s as string, view, policy);
				return { ...row, st: status, why: reason };
			});
		if (page === "attention" && data.gaps)
			data.gaps = classified(data.gaps as Record<string, unknown>[]).filter((row) => GAPS.includes(row.st));
		if (page === "system/sources") {
			data.events = classified(data.events as Record<string, unknown>[]).sort(
				(a, b) => STREAM_STATUSES.indexOf(a.st) - STREAM_STATUSES.indexOf(b.st),
			);
		}
		if (page === "attention" || page === "system/fleet") {
			const rows = (page === "attention" ? data.hosts : data.beats) as {
				h: string;
				x: string | null;
				s: string;
			}[];
			for (const h of healthConfig.expectedHosts)
				if (!rows.some((row) => row.h === h)) rows.push({ h, x: null, s: "missing" });
			for (const row of rows)
				if (row.x) {
					const age = at - Date.parse(`${row.x.replace(" ", "T")}Z`);
					row.s = age >= 0 && age <= healthConfig.staleMinutes * 60000 ? "active" : "stale";
				}
		}
		if (page === "attention" || page === "system/fleet" || page === "project")
			Object.assign(data, {
				expected: healthConfig.expectedHosts,
				stale: healthConfig.staleMinutes,
				stall,
			});
		return { at, data };
	}
	return async (request: Request): Promise<Response> => {
		const { pathname, searchParams } = new URL(request.url);
		const asset = assets.get(pathname);
		const page = pathname.slice("/dashboard/".length) as Page;
		const report = pathname.slice("/reports/".length) as QueryId;
		const dataset = pathname.startsWith("/dashboard/") && Object.hasOwn(pages, page);
		if (!asset && !dataset && !(pathname.startsWith("/reports/") && Object.hasOwn(queries, report)))
			return text(404, "not found");
		try {
			if (!(await verify(request))) return text(401, "sign in through Cloudflare Access", headers);
		} catch {
			return text(503, "Access verification unavailable", headers);
		}
		if (request.method !== "GET") return text(405, "GET required", { ...headers, Allow: "GET" });
		if (asset)
			return new Response(asset.body, {
				headers: { ...headers, "Content-Type": `${asset.mime}; charset=utf-8` },
			});
		try {
			if (dataset) {
				const repo = page === "project" ? searchParams.get("repo") : "";
				if (
					repo === null ||
					(page === "project" &&
						(searchParams.getAll("repo").length !== 1 || !/^[a-zA-Z0-9-]{1,39}\/[a-zA-Z0-9_.-]{1,100}$/.test(repo)))
				)
					return text(400, "invalid repository", headers);
				const at = now();
				const result = await (repo ? projects : cache).get(repo || page, () => load(page, at, repo));
				if (!result) return text(404, "unknown repository", headers);
				return json(200, result, headers);
			}
			if (!["1", "7", "30"].includes(searchParams.get("days") ?? defaults.days)) return text(400, "invalid window");
			// Bound the visible slice even for high-cardinality reports.
			const offset = searchParams.get("offset") ?? "0";
			if (!/^\d{1,6}$/.test(offset)) return text(400, "invalid offset");
			const sql = `SELECT * FROM (${queries[report].sql}) LIMIT 101 OFFSET {offset:UInt32}`;
			const params = { ...parameters(searchParams), param_offset: offset };
			const rows = await reports.get(JSON.stringify([report, params]), () => query(sql, params));
			return json(200, { rows: rows.slice(0, 100), more: rows.length > 100 }, headers);
		} catch (error) {
			console.error("Dashboard read failed", pathname, error);
			return text(503, "dashboard data unavailable", headers);
		}
	};
}
