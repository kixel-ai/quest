import { Hono } from "hono";
import { html } from "hono/html";

import { type Connection, send } from "../shared/clickhouse";
import { Cache } from "./cache";
import { POINTS_PAGE, cacheLookupScopes, chartFor, pages, panelRead, panels } from "./panels";

const assets = new Map([
	["/ui/dashboard.css", Bun.file(new URL("dashboard.css", import.meta.url))],
	["/ui/dashboard.js", Bun.file(new URL("dashboard.js", import.meta.url))],
	["/ui/uplot.css", Bun.file(require.resolve("uplot/dist/uPlot.min.css"))],
	["/ui/uplot.js", Bun.file(require.resolve("uplot/dist/uPlot.iife.min.js"))],
]);

function document(path: keyof typeof pages, params: URLSearchParams) {
	const page = pages[path];
	const shown = page.panels.filter((id) => path !== "/" || id !== "prBenchmark" || params.get("pr"));
	const select = (key: string, label: string, values: readonly string[], fallback: string) =>
		html` <label
			>${label}<select name="${key}">
				${values.map((value) => html`<option value="${value}" ${value === (params.get(key) ?? fallback) ? "selected" : ""}>${value || "All states"}</option>`)}
			</select></label
		>`;
	return html`<!doctype html>
		<html lang="en">
			<head>
				<meta charset="utf-8" />
				<meta name="viewport" content="width=device-width, initial-scale=1" />
				<title>${page.title} · Quest</title>
				<link rel="stylesheet" href="/ui/uplot.css" />
				<link rel="stylesheet" href="/ui/dashboard.css" />
				<script defer src="/ui/uplot.js"></script>
				<script defer src="/ui/dashboard.js"></script>
			</head>
			<body>
				<header>
					<a class="brand" href="/">Quest</a>
					<nav aria-label="Dashboards">
						${Object.entries(pages).map(
							([url, item]) =>
								html`<a href="${url}" aria-current="${url === path ? "page" : "false"}"
									>${item.title}</a
								>`,
						)}
					</nav>
				</header>
				<main>
					<h1>${page.title}</h1>
					<form>
						<label
							>Repository<input
								name="repo"
								placeholder="All repositories"
								value="${params.get("repo") ?? ""}"
						/></label>
						${
							path === "/ops"
								? html`<label
										>Host<input
											name="host"
											placeholder="All hosts"
											value="${params.get("host") ?? ""}"
									/></label>`
								: html`<label
										>PR number (PR tables)<input
											name="pr"
											inputmode="numeric"
											pattern="[1-9][0-9]{0,9}"
											value="${params.get("pr") ?? ""}"
									/></label>`
						}
						${select("days", "Activity window (days)", ["1", "7", "30"], "7")}
						${
							path === "/"
								? html`<label
											>Milestone<input
												name="milestone"
												placeholder="All milestones"
												value="${params.get("milestone") ?? ""}"
										/></label>
										${select("state", "Quest state", ["", "ready", "claimed", "waiting", "blocked", "parked", "scheduled"], "")}`
								: ""
						}
						${path === "/routing" ? select("dimension", "Spend dimension", ["repository", "role", "harness", "model", "effort", "host"], "repository") : ""}
						${path === "/ops" ? select("lookups", "Remote cache lookups", cacheLookupScopes, cacheLookupScopes[0]) : ""}
						<button>Apply filters</button>
					</form>
					<noscript>Enable JavaScript to load dashboard data.</noscript>
					${shown.map(
						(id) =>
							html`<section
								data-panel="${id}"
								${chartFor(id, params.get("days") ?? "7")?.group ? html`data-catalog` : ""}
							>
								<h2>${panels[id].title}</h2>
								${panels[id].description ? html`<p>${panels[id].description}</p>` : ""}
								<div class="result" aria-live="polite">Loading…</div>
							</section>`,
					)}
				</main>
			</body>
		</html>`;
}

/** One panel query's result, as ClickHouse returned it. */
export interface PanelResult {
	meta: { name: string }[];
	data: unknown[][];
	statistics: { elapsed: number };
}

/** HTML, assets, and read-only panel queries, all behind the same Access check. */
export function dashboard(
	db: Connection,
	verify: (request: Request) => Promise<boolean>,
	cache = new Cache<PanelResult>(),
) {
	const app = new Hono();
	const paths = [...Object.keys(pages), ...assets.keys(), "/api/ui/:panel"];
	app.on("ALL", paths, async (c, next) => {
		c.header("Cache-Control", "private, no-store");
		c.header("X-Content-Type-Options", "nosniff");
		c.header("Referrer-Policy", "no-referrer");
		c.header(
			"Content-Security-Policy",
			"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
		);
		try {
			if (!(await verify(c.req.raw)))
				return c.text("A valid Cloudflare Access application token is required.", 401);
		} catch (error) {
			console.error("Access verification unavailable", error);
			return c.text("Access verification unavailable.", 503);
		}
		if (c.req.method !== "GET" && c.req.method !== "HEAD") return c.text("Use GET.", 405, { Allow: "GET, HEAD" });
		await next();
	});
	for (const [path, file] of assets)
		app.get(path, (c) => {
			c.header(
				"Content-Type",
				path.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8",
			);
			return c.body(file.stream());
		});
	for (const path of Object.keys(pages) as (keyof typeof pages)[])
		app.get(path, (c) => c.html(document(path, new URL(c.req.url).searchParams)));
	app.get("/api/ui/:panel", async (c) => {
		const id = c.req.param("panel");
		if (!Object.hasOwn(panels, id)) return c.notFound();
		let query;
		try {
			query = panelRead(id as keyof typeof panels, new URL(c.req.url).searchParams);
		} catch {
			return c.text("Invalid dashboard filters.", 400);
		}
		const { sql, limit, chart } = query;
		// The query text is the key: it carries every filter, cursor, and bound.
		const key = `${sql} LIMIT ${limit + 1}`;
		// Shared by every reader of the key, so no one reader's departure cancels it.
		const read = async () => {
			const response = await send(
				db,
				key,
				{ default_format: "JSONCompact", wait_end_of_query: "1" },
				AbortSignal.timeout(20_000),
			);
			const text = await response.text();
			if (!response.ok) throw new Error(text);
			return { value: JSON.parse(text) as PanelResult, bytes: text.length };
		};
		let snapshot;
		try {
			if (query.kind === "points" && query.snapshot !== undefined) {
				snapshot = await cache.find(key, query.snapshot);
				if (!snapshot) return c.text("The chart's snapshot expired during paging.", 409);
			} else snapshot = await cache.get(key, read);
		} catch (error) {
			console.error(`Dashboard query ${id} failed`, error);
			return c.text("ClickHouse could not return this panel.", 502);
		}
		const { meta, data, statistics } = snapshot.value;
		const rows = data.slice(0, limit);
		const truncated = data.length > limit;
		let page = rows;
		let next = null;
		if (query.kind === "catalog" && truncated) next = query.next(rows.at(-1)!);
		if (query.kind === "points") {
			const end = query.offset + POINTS_PAGE;
			page = rows.slice(query.offset, end);
			if (end < rows.length) next = JSON.stringify([snapshot.id, end]);
		}
		// What ClickHouse spent on the served snapshot, which a cached read shares.
		c.header("Server-Timing", `clickhouse;dur=${(statistics.elapsed * 1000).toFixed(2)}`);
		return c.json({
			columns: meta.map((column) => column.name),
			rows: page,
			truncated,
			next,
			sql,
			chart,
			observed: new Date(snapshot.observed).toISOString(),
		});
	});
	return app;
}
