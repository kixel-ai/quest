// lookup() against a scripted ClickHouse, for the orderings a real server reaches only by chance: a candidate query
// that misses a merged row a later query sees, and a refused query.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { lookup } from "../src/culprits";
import type { Connection } from "../src/shared/clickhouse";

/** What the scripted server answers: the candidate query's rows, which culprits a later query finds merged, and which queries fail. */
interface Script {
	candidates: number[];
	merged: Set<number>;
	fail: "candidates" | "merged" | null;
}

let script: Script;
let inserted: number[];
let api: ReturnType<typeof Bun.serve>;
let db: Connection;
beforeAll(() => {
	api = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(request) {
			const sql = await request.text();
			const params = new URL(request.url).searchParams;
			const refuse = () => new Response("Code: 241. DB::Exception: Memory limit exceeded", { status: 500 });
			if (sql.includes("FROM v_breakage_references")) {
				if (script.fail === "candidates") return refuse();
				return new Response(
					script.candidates
						.map((number) => JSON.stringify({ repository_id: 7, number, installation: 1 }) + "\n")
						.join(""),
				);
			}
			if (sql.includes("count() AS merged")) {
				if (script.fail === "merged") return refuse();
				return new Response(`{"merged":${script.merged.has(Number(params.get("param_number"))) ? 1 : 0}}\n`);
			}
			if (sql.startsWith("INSERT INTO culprit_pulls")) {
				inserted.push(JSON.parse(sql.split("\n")[1]!).number);
				return new Response("");
			}
			return new Response(`unexpected query: ${sql}`, { status: 400 });
		},
	});
	db = { url: `http://127.0.0.1:${api.port}`, user: "default", password: "", database: "quest" };
});
afterAll(() => api?.stop(true));

/** Run one lookup under `next`, returning what it read from GitHub and whether it failed. */
async function run(next: Script) {
	script = next;
	inserted = [];
	const reads: number[] = [];
	const error = await lookup(db, async (_, number) => {
		reads.push(number);
		return { number, merged_at: null, body: "" };
	}).then(
		() => null,
		(error: Error) => error,
	);
	return { reads, inserted, error };
}

test("a culprit missing everywhere is read from GitHub and recorded", async () => {
	expect(await run({ candidates: [61], merged: new Set(), fail: null })).toEqual({
		reads: [61],
		inserted: [61],
		error: null,
	});
});

test("a culprit whose merged row the candidate query missed is neither read nor recorded", async () => {
	expect(await run({ candidates: [61, 63], merged: new Set([63]), fail: null })).toEqual({
		reads: [61],
		inserted: [61],
		error: null,
	});
});

test("a refused candidate query fails the lookup with no read or write", async () => {
	const result = await run({ candidates: [61], merged: new Set(), fail: "candidates" });
	expect(result.reads).toEqual([]);
	expect(result.inserted).toEqual([]);
	expect(result.error?.message).toContain("Memory limit exceeded");
});

test("a refused merged-row check fails the lookup with no read or write", async () => {
	const result = await run({ candidates: [61, 62], merged: new Set(), fail: "merged" });
	expect(result.reads).toEqual([]);
	expect(result.inserted).toEqual([]);
	expect(result.error?.message).toBe("2 of 2 culprit lookups failed");
});
