// EXPLAIN runs scalar subqueries rather than printing them, so it shows every fold but v_breakage_lookup's shared one.

import { beforeAll, expect, test } from "bun:test";
import { pages } from "../dashboards/pages";
import { parameters, queries } from "../dashboards/queries";
import { identifiers, views } from "../src/migrate";
import { type Connection, exec, insert } from "../src/shared/clickhouse";
import { concurrent, sharedClickHouse } from "./clickhouse";
import { breakage, iso } from "./seed";

const repository = "kixel-ai/quest";
let db: Connection;
beforeAll(async () => {
	({ db } = await sharedClickHouse());
	// ClickHouse plans no read of an empty table, so the plan shows a fold only over a row.
	await insert(db, "breakage_reports", [
		breakage({ repository, fix_repository: repository, culprit: 1, fix: 2, at: iso(Date.now()) }),
	]);
});

/** How many times `sql`'s plan reads the breakage reports. */
async function folds(sql: string, params: Record<string, string> = {}): Promise<number> {
	const plan = await exec(db, `EXPLAIN ${sql}`, { ...params, final: "1" });
	return plan.split(`${db.database}.breakage_reports`).length - 1;
}

test("a plan shows each breakage fold", async () => {
	expect(await folds("SELECT * FROM v_breakages")).toBe(1);
	expect(await folds("SELECT * FROM v_breakages AS a JOIN v_breakages AS b USING (culprit)")).toBe(2);
});

test("no read plans more than one breakage fold of its own", async () => {
	// Planning the reads that name neither the reports nor a view over them, however deep, would show nothing.
	const over = new Set(["breakage_reports"]);
	const reaches = (sql: string) => identifiers(sql).some((word) => over.has(word));
	for (const { name, sql } of views()) if (reaches(sql)) over.add(name);
	const reads = [
		...Object.entries(pages).flatMap(([page, reads]) =>
			Object.entries(reads).map(([key, sql]) => ({
				name: `${page} ${key}`,
				sql,
				params: { param_repo: repository, param_stall: "10", param_meta_repos: "[]" },
			})),
		),
		...Object.entries(queries).map(([name, { sql }]) => ({ name, sql, params: parameters(new URLSearchParams()) })),
	].filter(({ sql }) => reaches(sql));
	const counts = new Map<string, number>();
	await concurrent(reads, 6, async ({ name, sql, params }) => {
		counts.set(name, await folds(sql, params));
	});
	// The bugs report shows each breakage's own fields, so it folds them itself.
	expect(counts.get("bugs")).toBe(1);
	expect([...counts].filter(([, count]) => count > 1)).toEqual([]);
});
