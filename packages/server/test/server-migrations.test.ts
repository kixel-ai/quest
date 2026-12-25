// The server's migrations load without ClickHouse, so a repeated or missing version number fails on every host,
// Windows included, where scripts/test.ts runs this file alone of the server's, whose others need ClickHouse.

import { expect, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { tempDir } from "@kixel-ai/quest-test-support/teardown";
import { migrations, statements, views } from "../src/migrate";

const MIGRATIONS = join(import.meta.dir, "../migrations");

test("the server's migrations are numbered from 1 with no gap or repeat", () => {
	const list = migrations();
	expect(list.map((migration) => migration.version)).toEqual(list.map((_, i) => i + 1));
});

test("the consolidated views file contains complete statements", () => {
	const list = views();
	expect(list.length).toBeGreaterThan(50);
	expect(list.every((statement) => /CREATE OR REPLACE VIEW /.test(statement))).toBe(true);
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
	for (const file of readdirSync(MIGRATIONS)) {
		const sql = readFileSync(join(MIGRATIONS, file), "utf8");
		for (const statement of statements(sql))
			expect(statement).toMatch(
				/\b(IF NOT EXISTS|IF EXISTS|OR REPLACE|GRANT|REVOKE|ALTER USER|MATERIALIZE COLUMN|throwIf|INSERT INTO (\w+)\s[^;]*NOT IN \(\s*SELECT [^;]* FROM \2)\b/,
			);
	}
});
