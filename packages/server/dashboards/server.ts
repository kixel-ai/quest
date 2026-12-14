import { createHash } from "node:crypto";
import { dashboardHosts, historySQL } from "./hosts";
import { readFileSync } from "node:fs";
import type { Verify } from "../src/access";
import { GAPS, type HealthConfig, QUEUE_STALL_MINUTES, STREAM_STATUSES, classify, streamPolicy } from "../src/health";
import { type Connection, send } from "../src/shared/clickhouse";
import { json, text } from "../src/shared/http";
import { defaults, parameters, queries, type QueryId } from "./queries";
import { type Page, pages } from "./pages";

const files: [string, string, string][] = [
	["/", "text/html", "./ui/index.html"],
	["/dashboard.js", "text/javascript", "./ui/dashboard.js"],
	["/pipeline.js", "text/javascript", "./ui/pipeline.js"],
	["/display.js", "text/javascript", "./ui/display.js"],
	["/dashboard.css", "text/css", "./ui/dashboard.css"],
	["/logo.svg", "image/svg+xml", "../../../design/theme/logo.svg"],
];
const assets = new Map(
	files.map(
		([path, mime, file]) => [path, { mime, body: readFileSync(new URL(file, import.meta.url), "utf8") }] as const,
	),
);
const bootstrap = assets.get("/")?.body.match(/<script>([^]*?)<\/script>/)?.[1];
if (!bootstrap) throw new Error("missing dashboard bootstrap");
const hash = createHash("sha256").update(bootstrap.replaceAll("\r\n", "\n")).digest("base64");
async function browser() {
	const build = await Bun.build({ entrypoints: [import.meta.dir + "/ui/live.ts"], target: "browser", minify: true });
	if (!build.success) throw new Error("dashboard bundle failed");
	return build.outputs[0].text();
}
const defaultsHeaders = {
	"Cache-Control": "private, no-store",
	"Content-Security-Policy": `default-src 'none'; script-src 'self' 'sha256-${hash}'; style-src 'self' 'unsafe-inline'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
	"X-Content-Type-Options": "nosniff",
	"Referrer-Policy": "no-referrer",
};
const reports = Object.entries(queries).map(([id, query]) => ({
	id,
	title: query.title,
	description: "description" in query ? query.description : "",
	filters: Object.keys(defaults).filter((key) => query.sql.includes("{" + key + ":")),
}));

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
			live ? "connect-src 'self' " + live.origin : "connect-src 'self'",
		),
	};
	const cache = new Map<Page, { at: number; result: ReturnType<typeof load> }>();
	async function load(page: Page, at: number) {
		const entries = Object.entries(pages[page]);
		const data: Record<string, unknown> = {};
		// Bound parallel queries on a cold overview. Never cache an incomplete result, except that Overview stays
		// readable without stream health, whose view scans every stream's table.
		for (let i = 0; i < entries.length; i += 3) {
			await Promise.all(
				entries.slice(i, i + 3).map(async ([key, sql]) => {
					data[key] = await read(db, sql).catch((error: unknown) => {
						if (page !== "overview" || key !== "gaps") throw error;
						console.error("Dashboard stream health read failed", error);
						return null;
					});
				}),
			);
		}
		const policy = streamPolicy(health, at);
		const classified = (rows: Record<string, unknown>[]) =>
			rows.map((row) => {
				const o = row.o as string | null;
				const view = {
					status: row.st as Parameters<typeof classify>[1]["status"],
					reason: row.why as string,
					observedAt: o === null ? null : Date.parse(o.replace(" ", "T") + "Z"),
				};
				const { status, reason } = classify(row.s as string, view, policy);
				return { ...row, st: status, why: reason };
			});
		if (page === "overview" && data.gaps)
			data.gaps = classified(data.gaps as Record<string, unknown>[]).filter((row) => GAPS.includes(row.st));
		if (page === "data")
			data.events = classified(data.events as Record<string, unknown>[]).sort(
				(a, b) => STREAM_STATUSES.indexOf(a.st) - STREAM_STATUSES.indexOf(b.st),
			);
		if (page === "data") Object.assign(data, { reports, defaults });
		if (page === "models" || page === "cost")
			Object.assign(data, { reports: reports.filter(({ id }) => id in pages[page]), defaults });
		if (page === "overview")
			Object.assign(data, {
				expected: health.expectedHosts,
				stale: health.staleMinutes,
				stall: health.queueStallMinutes ?? QUEUE_STALL_MINUTES,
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
		let email;
		try {
			email = await verify(request);
			if (!email) return text(401, "sign in through Cloudflare Access", headers);
		} catch {
			return text(503, "Access verification unavailable", headers);
		}
		if (request.method !== "GET") return text(405, "GET required", { ...headers, Allow: "GET" });
		if (asset)
			return new Response(asset.body, {
				headers: { ...headers, "Content-Type": asset.mime + "; charset=utf-8" },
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
							param_hosts: "[" + hosts.map((h) => "'" + h + "'").join(",") + "]",
							output_format_json_quote_64bit_integers: "0",
						})
					: [];
				return json(200, frames, headers);
			}
			if (dataset) {
				const at = now();
				let item = cache.get(page);
				if (!item || at - item.at >= 60_000) {
					const result = load(page, at).catch((error: unknown) => {
						if (cache.get(page)?.at === at) cache.delete(page);
						throw error;
					});
					item = { at, result };
					cache.set(page, item);
				}
				const result = await item.result;
				return json(
					200,
					page === "overview" ? { ...result, hosts, interval: live?.interval } : result,
					headers,
				);
			}
			if (!["1", "7", "30"].includes(searchParams.get("days") ?? defaults.days))
				return text(400, "invalid window");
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
