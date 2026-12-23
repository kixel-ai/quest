// The server's migrations load without ClickHouse, so a repeated or missing version number fails on every host,
// Windows included, where scripts/test.ts runs this file alone of the server's, whose others need ClickHouse.

import { expect, test } from "bun:test";

import { migrations, views } from "../src/migrate";

test("the server's migrations are numbered from 1 with no gap or repeat", () => {
	const list = migrations();
	expect(list.map((migration) => migration.version)).toEqual(list.map((_, i) => i + 1));
});

test("the consolidated views file contains complete statements", () => {
	const list = views();
	expect(list.length).toBeGreaterThan(50);
	expect(list.every((statement) => /CREATE OR REPLACE VIEW /.test(statement))).toBe(true);
});
