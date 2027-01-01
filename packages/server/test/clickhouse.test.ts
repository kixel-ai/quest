// The fixture's cleanup when a server never becomes ready, with a stand-in `clickhouse` rather than the real one, and the
// isolation and reuse of leased databases.

import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { stubEnv, unstubAllEnvs } from "@kixel-ai/quest-test-support/stubs";
import { migrations } from "../src/migrate";
import { exec, insert, rows, stringArray } from "../src/shared/clickhouse";
import { lease, POOL_URL, sharedClickHouse, sharedFixture, startClickHouse } from "./clickhouse";
import { pull } from "./seed";
import { NOW } from "./wire/shared";

test("application inserts use acknowledged async buffering by default and permit a sync opt-out", async () => {
	const seen: URL[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request) => {
			seen.push(new URL(request.url));
			return new Response("");
		},
	});
	try {
		const db = { url: server.url.href, user: "default", password: "" };
		await insert(db, "pulls", [{ repository: "async/a", repository_id: 1, number: 1 }]);
		await insert(db, "pulls", [{ repository: "async/a", repository_id: 1, number: 2 }], false);
		expect(
			seen.map((url) => [url.searchParams.get("async_insert"), url.searchParams.get("wait_for_async_insert")]),
		).toEqual([
			["1", "1"],
			["0", "1"],
		]);
	} finally {
		await server.stop(true);
	}
});

test("string array parameters reach ClickHouse verbatim", async () => {
	const { db } = await sharedClickHouse();
	const values = ["plain", "", "it's", "back\\slash", "\\'", "a,b]", "tab\tnew\nline", "\\t", "é\u{1f600}"];
	const sql = "SELECT {values:Array(String)} AS found";
	for (const list of [values, []])
		expect(await rows<{ found: string[] }>(db, sql, { param_values: stringArray(list) })).toEqual([{ found: list }]);
});

test("a failed shared startup retains its error and leaves no directory behind", async () => {
	const root = mkdtempSync(join(tmpdir(), "quest-clickhouse-fake-"));
	try {
		const bin = join(root, "bin");
		const temp = join(root, "tmp");
		mkdirSync(bin);
		mkdirSync(temp);
		writeFileSync(join(bin, "clickhouse"), "#!/bin/sh\necho 'cannot read config' >&2\nexit 3\n");
		chmodSync(join(bin, "clickhouse"), 0o755);
		stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
		stubEnv("TMPDIR", temp);
		stubEnv(POOL_URL, undefined);
		const shared = sharedFixture();
		const failure = shared();
		await expect(failure).rejects.toThrow("clickhouse exited with 3 before it was ready:\ncannot read config");
		await expect(shared()).rejects.toBe(await failure.catch((error: unknown) => error));
		expect(readdirSync(temp)).toEqual([]);
	} finally {
		unstubAllEnvs();
		rmSync(root, { recursive: true, force: true });
	}
});

test("leased databases migrate without a `quest` database, stay apart, and are emptied for the next holder", async () => {
	const server = await startClickHouse();
	const slots = mkdtempSync(join(tmpdir(), "quest-clickhouse-slots-"));
	try {
		const [a, b] = await Promise.all([lease(server.admin.url, slots), lease(server.admin.url, slots)]);
		expect([a.shared.db.database, b.shared.db.database].sort()).toEqual(["quest_slot_0", "quest_slot_1"]);
		expect(await exec(server.admin, "EXISTS DATABASE quest")).toBe("0\n");
		expect(await rows(a.shared.db, "SELECT version, checksum FROM schema_migrations ORDER BY version")).toEqual(
			migrations().map(({ version, checksum }) => ({ version, checksum })),
		);

		await insert(a.shared.db, "pulls", [{ ...pull({ repository: "lease/a", number: 1 }), merge_queue: true }]);
		await insert(a.shared.db, "host_snapshots", [
			{ host: "h", sample: 1, received_at: NOW, observed_at: NOW, kind: "ci", id: "work", status: "ok" },
		]);
		const counts = `SELECT toUInt32((SELECT count() FROM pull_merge_queue)) AS queue,
			toUInt32((SELECT count() FROM host_observations)) AS observations`;
		expect(await rows(a.shared.reader, counts)).toEqual([{ queue: 1, observations: 1 }]);
		expect(await rows(b.shared.reader, counts)).toEqual([{ queue: 0, observations: 0 }]);
		await expect(exec(b.shared.reader, `SELECT * FROM ${a.shared.db.database}.pulls`)).rejects.toThrow("ACCESS_DENIED");

		a.release();
		const next = await lease(server.admin.url, slots);
		expect(next.shared).toEqual(a.shared);
		expect(await rows(next.shared.reader, counts)).toEqual([{ queue: 0, observations: 0 }]);
	} finally {
		await server.stop();
		rmSync(slots, { recursive: true, force: true });
	}
});
