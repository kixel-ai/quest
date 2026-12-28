// The server's migrations load without ClickHouse, so a repeated or missing version number fails on every host,
// Windows included, where scripts/test.ts runs this file alone of the server's, whose others need ClickHouse.

import { expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { tempDir } from "@kixel-ai/quest-test-support/teardown";
import { migrations, statements, views } from "../src/migrate";

const MIGRATIONS = join(import.meta.dir, "../migrations");

test("the server's migrations are numbered from 1 with no gap or repeat", () => {
	const list = migrations();
	expect(list.map((migration) => migration.version)).toEqual(list.map((_, i) => i + 1));
});

test("the shipped views each follow every view they need", () => {
	const list = views();
	expect(list.length).toBeGreaterThan(50);
	const seen = new Set<string>();
	for (const { name, needs } of list) {
		expect(needs.filter((need) => !seen.has(need))).toEqual([]);
		seen.add(name);
	}
});

test("views order across files by the views they name, refusing a cycle, a repeat, and any other statement", () => {
	const dir = tempDir();
	mkdirSync(join(dir, "views"));
	const write = (file: string, sql: string) => writeFileSync(join(dir, "views", file), sql);
	// Only a reference in code orders: comments and strings may name any view.
	write("a.sql", "-- before v_top\nCREATE OR REPLACE VIEW v_top AS\nSELECT 'v_top''s v_top' AS s FROM v_base;\n");
	write("b.sql", "CREATE OR REPLACE VIEW v_base AS SELECT 1 AS n -- not v_top's\nCOMMENT 'under v_top';\n");
	expect(views(dir).map(({ name, needs }) => [name, needs])).toEqual([
		["v_base", []],
		["v_top", ["v_base"]],
	]);
	write("c.sql", "CREATE OR REPLACE VIEW v_base AS SELECT 2 AS n;\n");
	expect(() => views(dir)).toThrow(/c\.sql: view v_base is defined twice/);
	write("c.sql", "DROP VIEW v_base;\n");
	expect(() => views(dir)).toThrow(/c\.sql: only CREATE OR REPLACE VIEW/);
	write("c.sql", "");
	write("b.sql", "CREATE OR REPLACE VIEW v_base AS SELECT * FROM v_top;\n");
	expect(() => views(dir)).toThrow(/v_top -> v_base -> v_top/);
});

test("migration files are numbered from 1 without gaps and split into statements", () => {
	const dir = tempDir();
	writeFileSync(join(dir, "0001_a.sql"), "SELECT 1;\n");
	writeFileSync(join(dir, "0003_c.sql"), "SELECT 3;\n");
	expect(() => migrations(dir)).toThrow(/migration 2 is missing/);
	writeFileSync(join(dir, "2_bad.sql"), "");
	expect(() => migrations(dir)).toThrow(/NNNN_name.sql/);
	expect(statements("-- head\nSELECT ';' AS a,\n\t1;\n\n-- only a comment\nSELECT 2;\n")).toEqual([
		"-- head\nSELECT ';' AS a,\n\t1",
		"-- only a comment\nSELECT 2",
	]);
	expect(() => statements("SELECT 1;\nSELECT 2")).toThrow(/lacks its `;`/);
	// Every shipped migration splits cleanly, each statement idempotent so a failed run can run again; a guard only reads.
	for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith(".sql"))) {
		const sql = readFileSync(join(MIGRATIONS, file), "utf8");
		// A run starting over also starts these tables over, so filling and swapping them in repeats safely.
		const rebuilt = new Set<string>();
		for (const statement of statements(sql)) {
			const table = /\bCREATE OR REPLACE TABLE (\w+)/.exec(statement)?.[1];
			if (table !== undefined) rebuilt.add(table);
			const filled = /^(?:--.*\n)*(?:INSERT INTO|EXCHANGE TABLES \w+ AND) (\w+)/.exec(statement)?.[1];
			if (filled !== undefined && rebuilt.has(filled)) continue;
			expect(statement).toMatch(
				/\b(IF NOT EXISTS|IF EXISTS|OR REPLACE|GRANT|REVOKE|ALTER USER|MATERIALIZE COLUMN|MODIFY TTL|MODIFY COLUMN|MODIFY COMMENT|UPDATE \w+ = true|throwIf|INSERT INTO (\w+)\s[^;]*NOT IN \(\s*SELECT [^;]* FROM \2)\b/,
			);
		}
	}
});
