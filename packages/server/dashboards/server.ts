import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { json, text } from "@kixel-ai/quest-protocol/http";
import type { Verify } from "../src/access";
import {
	alertEscalations,
	cacheHitRate,
	classify,
	escapeRate,
	GAPS,
	type HealthConfig,
	QUEUE_STALL_MINUTES,
	runawaySessions,
	STREAM_STATUSES,
	spendAnomaly,
	streamPolicy,
	unpricedModels,
	workflowRedStreaks,
} from "../src/health";
import { type Connection, send } from "../src/shared/clickhouse";
import { dashboardHosts, historySQL } from "./hosts";
import { type Page, pages } from "./pages";
import { defaults, parameters, type QueryId, queries } from "./queries";

const files: [string, string, string][] = [
	["/", "text/html", "./ui/index.html"],
	["/dashboard.js", "text/javascript", "./ui/dashboard.js"],
	["/display.js", "text/javascript", "./ui/display.js"],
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
async function browser() {
	const build = await Bun.build({ entrypoints: [`${import.meta.dir}/ui/live.ts`], target: "browser", minify: true });
	if (!build.success) throw new Error("dashboard bundle failed");
	return build.outputs[0].text();
}
const defaultsHeaders = {
	"Cache-Control": "private, no-store",
	"Content-Security-Policy": `default-src 'none'; script-src 'self' 'sha256-${hash}'; style-src 'self' 'unsafe-inline'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
	"X-Content-Type-Options": "nosniff",
	"Referrer-Policy": "no-referrer",
};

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

/** Serve only Access-authenticated GETs. Share even in-flight reads between open dashboards. */
export function dashboard(verify: Verify, db: Connection, health: HealthConfig, now = Date.now, setting?: string) {
	let bundle: Promise<string> | undefined;
	const live = setting ? dashboardHosts(setting) : null;
	const headers = {
		...defaultsHeaders,
		"Content-Security-Policy": defaultsHeaders["Content-Security-Policy"].replace(
			"connect-src 'self'",
			live ? `connect-src 'self' ${live.origin}` : "connect-src 'self'",
		),
	};
	const stall = health.queueStallMinutes ?? QUEUE_STALL_MINUTES;
	type Entry = { expires: number; result: ReturnType<typeof load> };
	const cache = new Map<string, Entry>();
	const projects = new Map<string, Entry>();
	// Transfer each freed slot directly to the next waiting query. A slow
	// query cannot strand work behind it while another slot sits idle.
	let available = 3;
	const waiting: (() => void)[] = [];
	async function query(sql: string, params: Record<string, string>) {
		if (available) available--;
		else await new Promise<void>((resolve) => waiting.push(resolve));
		try {
			return await read(db, sql, params);
		} finally {
			const next = waiting.shift();
			if (next) next();
			else available++;
		}
	}
	async function load(page: Page, at: number, repo: string) {
		const params = { param_stall: String(stall), param_repo: repo };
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
					if (
						(page === "attention" && key === "modelThroughput") ||
						(page === "models/health" && key === "throughput")
					) {
						console.error("Dashboard throughput read failed", error);
						return null;
					}
					throw error;
				});
			}),
		);
		// Share `/api/health` anomaly detectors so dashboard alerts never drift from automated alerts.
		if (page === "attention") {
			const signal = AbortSignal.timeout(20_000);
			const soft = (label: string) => (error: unknown) => {
				console.error(`Dashboard ${label} read failed`, error);
				return { ok: true as const, error: error instanceof Error ? error.message : String(error) };
			};
			const [spend, escapes, caches, runaways, unpriced, escalated] = await Promise.all([
				spendAnomaly(db, at, signal).catch(soft("spendAnomaly")),
				escapeRate(db, at, signal).catch(soft("escapeRate")),
				cacheHitRate(db, signal).catch(soft("cacheHitRate")),
				runawaySessions(db, signal, at).catch(soft("runawaySessions")),
				unpricedModels(db, at, signal).catch(soft("unpricedModels")),
				alertEscalations(db, at, signal).catch(soft("alertEscalations")),
			]);
			data.anomalies = {
				spend,
				escapeRate: escapes,
				cacheHitRate: caches,
				runawaySessions: runaways,
				unpricedModels: unpriced,
				alertEscalations: escalated,
			};
		}
		if (page === "attention" || page === "system/ci")
			data.redStreaks = await workflowRedStreaks(db, at, AbortSignal.timeout(20_000)).then(
				({ streaks }) => streaks,
				(error: unknown) => {
					console.error("Dashboard workflowRedStreaks read failed", error);
					return null;
				},
			);
		if (page === "system/alerts")
			data.escalations = await alertEscalations(db, at, AbortSignal.timeout(20_000)).catch((error: unknown) => {
				console.error("Dashboard alertEscalations read failed", error);
				return null;
			});
		if (page === "models/spend") {
			const signal = AbortSignal.timeout(20_000);
			data.runaways = await runawaySessions(db, signal, at).catch((error: unknown) => {
				console.error("Dashboard runawaySessions read failed", error);
				return null;
			});
		}
		const policy = streamPolicy(health, at);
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
			for (const h of health.expectedHosts)
				if (!rows.some((row) => row.h === h)) rows.push({ h, x: null, s: "missing" });
			for (const row of rows)
				if (row.x) {
					const age = at - Date.parse(`${row.x.replace(" ", "T")}Z`);
					row.s = age >= 0 && age <= health.staleMinutes * 60000 ? "active" : "stale";
				}
		}
		if (page === "attention" || page === "system/fleet" || page === "project")
			Object.assign(data, {
				expected: health.expectedHosts,
				stale: health.staleMinutes,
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
		const grant = pathname === "/dashboard/grant";
		const script = pathname === "/live.js";
		const history = pathname === "/dashboard/hosts";
		if (
			!grant &&
			!script &&
			!history &&
			!asset &&
			!dataset &&
			!(pathname.startsWith("/reports/") && Object.hasOwn(queries, report))
		)
			return text(404, "not found");
		let email: Awaited<ReturnType<Verify>>;
		try {
			email = await verify(request);
			if (!email) return text(401, "sign in through Cloudflare Access", headers);
		} catch {
			return text(503, "Access verification unavailable", headers);
		}
		if (request.method !== "GET") return text(405, "GET required", { ...headers, Allow: "GET" });
		if (asset)
			return new Response(asset.body, {
				headers: { ...headers, "Content-Type": `${asset.mime}; charset=utf-8` },
			});
		try {
			if (script) {
				bundle ??= browser().catch((error: unknown) => {
					bundle = undefined;
					throw error;
				});
				return new Response(await bundle, {
					headers: {
						...headers,
						"Content-Type": "text/javascript; charset=utf-8",
					},
				});
			}
			const hosts = live?.viewers.get(email) ?? [];
			if (grant) {
				const requested = searchParams.getAll("host");
				if (
					!live ||
					!requested.length ||
					new Set(requested).size !== requested.length ||
					!requested.every((h) => hosts.includes(h))
				)
					return text(403, "not authorized", headers);
				try {
					return json(200, await live.issue(requested, now()), headers);
				} catch {
					return text(503, "grant unavailable", headers);
				}
			}
			if (history) {
				const frames = hosts.length
					? await read(db, historySQL, {
							param_hosts: `[${hosts.map((h) => `'${h}'`).join(",")}]`,
							output_format_json_quote_64bit_integers: "0",
						})
					: [];
				return json(200, frames, headers);
			}
			if (dataset) {
				const repo = page === "project" ? searchParams.get("repo") : "";
				if (
					repo === null ||
					(page === "project" &&
						(searchParams.getAll("repo").length !== 1 || !/^[a-zA-Z0-9-]{1,39}\/[a-zA-Z0-9_.-]{1,100}$/.test(repo)))
				)
					return text(400, "invalid repository", headers);
				const at = now();
				const store = repo ? projects : cache;
				const key = repo || page;
				let item = store.get(key);
				if (!item || at >= item.expires) {
					if (!item && repo && projects.size >= 16) {
						const oldest = Array.from(projects).find(([, entry]) => Number.isFinite(entry.expires));
						if (!oldest) return text(503, "dashboard busy", headers);
						projects.delete(oldest[0]);
					}
					const entry: Entry = {
						expires: Infinity,
						result: load(page, at, repo),
					};
					store.set(key, entry);
					item = entry;
					try {
						if (await entry.result) entry.expires = now() + 60_000;
						else store.delete(key);
					} catch (error) {
						store.delete(key);
						throw error;
					}
				}
				const result = await item.result;
				if (!result) return text(404, "unknown repository", headers);
				return json(
					200,
					page === "attention" || page === "system/fleet" ? { ...result, hosts, interval: live?.interval } : result,
					headers,
				);
			}
			if (!["1", "7", "30"].includes(searchParams.get("days") ?? defaults.days)) return text(400, "invalid window");
			// Bound the visible slice even for high-cardinality reports. Keep the selected filters out of the cache.
			const offset = searchParams.get("offset") ?? "0";
			if (!/^\d{1,6}$/.test(offset)) return text(400, "invalid offset");
			const sql = `SELECT * FROM (${queries[report].sql}) LIMIT 101 OFFSET {offset:UInt32}`;
			const rows = await read(db, sql, { ...parameters(searchParams), param_offset: offset });
			return json(200, { rows: rows.slice(0, 100), more: rows.length > 100 }, headers);
		} catch (error) {
			console.error("Dashboard read failed", pathname, error);
			return text(503, "dashboard data unavailable", headers);
		}
	};
}
