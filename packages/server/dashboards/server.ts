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
const headers = {
	"Cache-Control": "private, no-store",
	"Content-Security-Policy":
		"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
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
export function dashboard(verify: Verify, db: Connection, health: HealthConfig, now = Date.now) {
	const cache = new Map<Page, { at: number; result: Promise<unknown> }>();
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
				headers: { ...headers, "Content-Type": asset.mime + "; charset=utf-8" },
			});
		try {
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
				return json(200, await item.result, headers);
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
