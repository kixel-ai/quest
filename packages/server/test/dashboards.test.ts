// The generated Grafana dashboards, without Grafana or ClickHouse: deterministic files with unique UIDs and panel IDs,
// panels on the grid, every query on the one data source, and every variable a query or link uses defined where it is
// used. pages.test.ts runs each query against ClickHouse.

import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { render } from "../dashboards/build";
import { PR_DETAIL, UID_PREFIX, dashboards } from "../dashboards/dashboards";
import { DATASOURCE, type Link, type Panel } from "../dashboards/grafana";
import { queries } from "../dashboards/queries";
import { ALL, interpolate, macroArgs } from "./grafana";

/** Every panel, rows' nested panels included. */
const panels = (list: Panel[]): Panel[] => list.flatMap((panel) => [panel, ...panels(panel.panels ?? [])]);

test("the build writes one deterministic file per dashboard and replaces only its own", async () => {
	const directory = mkdtempSync(join(tmpdir(), "quest-dashboards-"));
	try {
		writeFileSync(join(directory, `${UID_PREFIX}renamed.json`), "{}");
		writeFileSync(join(directory, "other.json"), "{}");
		const build = Bun.spawnSync([
			"bun",
			"--no-env-file",
			join(import.meta.dir, "..", "dashboards", "build.ts"),
			directory,
		]);
		expect(build.exitCode, build.stderr.toString()).toBe(0);
		expect(readdirSync(directory).sort()).toEqual([...dashboards.map((d) => `${d.uid}.json`), "other.json"].sort());
		for (const dashboard of dashboards) {
			const written = readFileSync(join(directory, `${dashboard.uid}.json`), "utf8");
			expect(written).toBe(render(dashboard));
			expect(JSON.parse(written)).toEqual(JSON.parse(JSON.stringify(dashboard)));
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("UIDs, titles and panel IDs are unique, and panels sit on the grid without overlapping", () => {
	const uids = dashboards.map((d) => d.uid);
	for (const uid of uids) expect(uid.startsWith(UID_PREFIX), uid).toBe(true);
	expect(new Set(uids).size).toBe(uids.length);
	expect(new Set(dashboards.map((d) => d.title)).size).toBe(dashboards.length);
	for (const dashboard of dashboards) {
		// Grafana's limit.
		expect(dashboard.uid.length).toBeLessThanOrEqual(40);
		expect(dashboard.uid).toMatch(/^[a-z0-9-]+$/);
		const list = panels(dashboard.panels);
		expect(new Set(list.map((p) => p.id)).size, dashboard.uid).toBe(list.length);
		const cells = new Set<string>();
		for (const { gridPos, title } of list) {
			expect(gridPos.x + gridPos.w, title).toBeLessThanOrEqual(24);
			for (let x = gridPos.x; x < gridPos.x + gridPos.w; x++)
				for (let y = gridPos.y; y < gridPos.y + gridPos.h; y++) {
					expect(cells.has(`${x},${y}`), `${dashboard.uid}: ${title} overlaps at ${x},${y}`).toBe(false);
					cells.add(`${x},${y}`);
				}
		}
	}
});

test("every query and variable reads the ClickHouse data source with variables its dashboard defines", () => {
	const shown = new Set<string>();
	for (const dashboard of dashboards) {
		const names = dashboard.templating.list.map((variable) => variable.name);
		expect(new Set(names).size, dashboard.uid).toBe(names.length);
		// Each variable's own choices, All where it offers it, every one of which a query must interpolate.
		const choices = dashboard.templating.list.map((variable) => ({
			name: variable.name,
			values:
				variable.type === "custom"
					? [
							...(variable.includeAll ? [ALL] : []),
							...variable.options.map((o) => o.value).filter((v) => v !== ALL),
						]
					: [...(variable.includeAll ? [ALL] : []), "kixel-ai/quest", "1"],
		}));
		const all = Object.fromEntries(choices.map(({ name, values }) => [name, values[0]!]));
		const each = choices.flatMap(({ name, values }) => values.map((value) => ({ ...all, [name]: value })));
		for (const variable of dashboard.templating.list) {
			if (variable.type !== "query") continue;
			expect(variable.datasource).toEqual(DATASOURCE);
			// A variable's query reads only the variables before it.
			const before = names.slice(0, names.indexOf(variable.name));
			const scope = Object.fromEntries(before.map((name) => [name, "kixel-ai/quest"]));
			expect(() => interpolate(variable.query, scope), `${dashboard.uid} ${variable.name}`).not.toThrow();
		}
		for (const panel of panels(dashboard.panels)) {
			if (panel.type === "row") continue;
			expect(panel.datasource, panel.title).toEqual(DATASOURCE);
			expect(panel.targets).toHaveLength(1);
			const target = panel.targets![0]!;
			expect(target.datasource).toEqual(DATASOURCE);
			shown.add(target.rawSql);
			for (const variables of each)
				expect(() => interpolate(target.rawSql, variables), `${dashboard.uid}: ${panel.title}`).not.toThrow();
			if (panel.timeFrom) expect(panel.timeFrom).toBe("now-${days}d/d");
			if (panel.timeFrom) expect(names).toContain("days");
			// Links open a dashboard with variables it defines, from fields the panel's query returns.
			const links = (panel.fieldConfig?.overrides ?? []).flatMap((o) =>
				o.properties.filter((p) => p.id === "links").flatMap((p) => p.value as { url: string }[]),
			);
			for (const { url } of links) {
				for (const [, field] of url.matchAll(/\$\{__data\.fields\.(\w+)\}/g))
					expect(target.rawSql, `${panel.title} links ${field}`).toMatch(new RegExp(`\\b${field}\\b`));
				const linked = /^\/d\/([a-z0-9-]+)\?(.*)$/.exec(url);
				if (!linked) continue;
				const into = dashboards.find((d) => d.uid === linked[1]);
				expect(into, url).toBeDefined();
				for (const [, name] of linked[2]!.matchAll(/var-(\w+)=/g))
					expect(into!.templating.list.map((v) => v.name)).toContain(name);
			}
		}
	}
	// Every query some dashboard shows.
	expect([...shown].sort()).toEqual(
		Object.values(queries)
			.map((query) => query.sql)
			.sort(),
	);
});

test("Quest build rows open Bugs & Follow-ups for the selected repository", () => {
	const links = dashboards.flatMap((d) =>
		panels(d.panels).flatMap((p) =>
			(p.fieldConfig?.overrides ?? [])
				.filter((o) => o.matcher.options === "rules_version")
				.flatMap((o) => o.properties.flatMap((property) => property.value as Link[])),
		),
	);
	expect(links.map((link) => link.url)).toEqual(["/d/quest-quality?${repo:queryparam}"]);
});

test("open PR, PR cost, lifecycle, dismissal escape, and cell rows link to PR Detail", () => {
	const linked = dashboards.flatMap((d) =>
		panels(d.panels).filter((p) =>
			JSON.stringify(p.fieldConfig?.overrides ?? []).includes(`/d/${PR_DETAIL}?var-repo=`),
		),
	);
	expect(linked.map((p) => p.title).sort()).toEqual([
		"Lifecycle per merged PR",
		"Lifetime cost per PR",
		"Open pull requests",
		"PR escapes after a dismissal",
		"PR review rounds",
		"PRs behind a cell",
	]);
});

test("writer, reviewer and A/B rows list their PRs, and XY charts read their x field first", () => {
	const cost = dashboards.find((d) => d.uid === "quest-cost")!;
	const linked = panels(cost.panels).filter((p) =>
		JSON.stringify(p.fieldConfig?.overrides ?? []).includes("var-cell="),
	);
	expect(linked.map((p) => p.title).sort()).toEqual(["A/B cohorts", "Reviewer ROI", "Writer frontier"]);
	// Grafana maps an XY chart's first numeric field to x, so each query selects its label, then x.
	for (const panel of panels(cost.panels).filter((p) => p.type === "xychart")) {
		const x = panel.fieldConfig!.overrides.find((o) => o.properties.some((p) => p.value === "currencyUSD"))!;
		expect(panel.targets![0]!.rawSql, panel.title).toStartWith(`SELECT cell, ${x.matcher.options},`);
	}
});

test("the interpolation drops a filter for All, quotes values, and parses nested macro arguments", () => {
	const sql = "SELECT 1 WHERE $__conditionalAll(if(a, b = concat(x, ' (id 0)'), c), $repo) AND n = ${pr:sqlstring}";
	expect(macroArgs(sql, sql.indexOf("("))).toEqual(["if(a, b = concat(x, ' (id 0)'), c)", " $repo"]);
	expect(interpolate(sql, { repo: ALL, pr: "1" })).toBe("SELECT 1 WHERE 1=1 AND n = '1'");
	expect(interpolate("$__conditionalAll(r = ${repo:sqlstring}, $repo)", { repo: "it's" })).toBe("r = 'it''s'");
	expect(() => interpolate("${repo:sqlstring}", {})).toThrow(/no variable repo/);
	expect(() => interpolate("${repo:sqlstring}", { repo: ALL })).toThrow(/All outside/);
	expect(() => interpolate("$__timeFilter(at)", {})).toThrow(/uninterpolated/);
});
