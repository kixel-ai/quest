import { expect, test } from "bun:test";
import { INGEST, type IngestKind } from "@kixel-ai/quest-protocol/ingest";
import { views } from "@kixel-ai/quest-server/migrate";
import { exec, insert, rows } from "@kixel-ai/quest-server/shared/clickhouse";
import { concurrent, refreshViews } from "@kixel-ai/quest-server/test/clickhouse";
import { pull } from "@kixel-ai/quest-server/test/seed";
import { canonical as ci } from "@kixel-ai/quest-server/test/wire/ci";
import { canonical as heartbeats } from "@kixel-ai/quest-server/test/wire/heartbeats";
import { canonical as metrics } from "@kixel-ai/quest-server/test/wire/host-metrics";
import { canonical as merges } from "@kixel-ai/quest-server/test/wire/merges";
import { canonical as queue } from "@kixel-ai/quest-server/test/wire/queue";
import { canonical as records } from "@kixel-ai/quest-server/test/wire/records";
import { canonical as reviews } from "@kixel-ai/quest-server/test/wire/reviews";
import { canonical as quota } from "@kixel-ai/quest-server/test/wire/subscription-quota";
import { ingestServer, iso, NOW, QUEST_ID, record } from "./server";

const server = ingestServer(new Set(["kixelated@laptop"]));

// Replaying a stored version preserves its receipt time. A later HTTP receipt is itself new evidence
// (session repricing, another heartbeat, freshness timestamps), even when the body is identical.
test("all views agree on single receipts and reordered duplicate parts across monthly partitions", async () => {
	const { db } = server;
	const recent = Date.now() - 3600000;
	const at = Date.parse("2025-03-01T00:00:00Z");
	const orders = [
		[0, 1, 2],
		[0, 2, 1],
		[1, 0, 2],
		[1, 2, 0],
		[2, 0, 1],
		[2, 1, 0],
	];
	const sessions = orders.map((_, i) =>
		record({
			session: `s${i}`,
			start: iso(at - 60000 + i),
			end: iso(at + 1000),
			waits: [],
			pulls: [],
			roleExplicit: false,
		}),
	);
	const holds = sessions.map(({ session }) => ({
		number: 7,
		key: `LE_${session}`,
		harness: "claude",
		session,
		at: iso(at + 1000),
		goneAt: null,
	}));
	const key = "ci:kixel-ai/quest:Nightly:main";
	const bodies = {
		ci: ci[0],
		heartbeats: heartbeats[0],
		"host-metrics": metrics[0],
		"subscription-quota": quota[0],
		alerts: {
			events: [
				{
					id: `${key}:1`,
					key,
					at: iso(NOW),
					repository: "kixel-ai/quest",
					title: "Nightly",
					action: "received",
					source: "ci",
				},
			],
		},
		queue: {
			repositoryId: QUEST_ID,
			events: queue[0].events.map((event) => ({ ...event, at: iso(recent) })),
			snapshot: {
				...queue[0].snapshot,
				at: iso(recent),
				entries: [{ number: 8, state: "queued", enqueuedAt: iso(recent - 60000) }],
			},
		},
		merges: { ...merges[0], repositoryId: QUEST_ID },
		reviews: { ...reviews[0], repositoryId: QUEST_ID },
		records: {
			repositoryId: QUEST_ID,
			records: [...sessions, record({ session: "recent", start: iso(recent - 60000), end: iso(recent), waits: [] })],
			breakages: records[0].breakages.map((b) => ({
				...b,
				at: iso(recent),
				culprit: { ...b.culprit, merged: iso(recent - 60000) },
			})),
		},
		holds: { repositoryId: QUEST_ID, holds },
	} satisfies Record<IngestKind, unknown>;
	const tables = new Set(["pulls"]);
	for (const [kind, body] of Object.entries(bodies)) {
		const response = await server.post(INGEST[kind as IngestKind].path, body);
		const result = (await response.json()) as { rows: Record<string, number> };
		expect(response.status, `${kind} ${JSON.stringify(result)}`).toBe(200);
		for (const [table, count] of Object.entries(result.rows)) if (count) tables.add(table);
	}
	await insert(db, "pulls", [
		pull({
			number: 7,
			state: "closed",
			opened_at: iso(at - 3600000),
			updated_at: iso(at + 3000),
			closed_at: iso(at + 3000),
			head_repository: "kixel-ai/quest",
			head_repository_id: QUEST_ID,
		}),
	]);
	const snapshot = async () => {
		// Run the actual scheduled query, as its own user without the reader's implicit FINAL.
		for (const step of ["START", "REFRESH", "WAIT", "STOP"])
			await exec(db, `SYSTEM ${step} VIEW session_attribution_refresh`);
		expect(await rows(db, "SELECT session,pulls FROM session_attribution ORDER BY session")).toEqual(
			sessions.map(({ session }) => ({ session, pulls: [7] })),
		);
		await refreshViews(db);
		const data = new Map<string, string[]>();
		const reads = views().flatMap(({ name }) =>
			name === "v_folded_breakages" ? [`${name}(corrected=true)`, `${name}(corrected=false)`] : [name],
		);
		await concurrent(reads, 4, async (name) => {
			// The backlog ages while the test runs. Check the live clock against the actual query interval
			// and compare every other column (including the entry timestamps) exactly.
			if (name === "ui_queue_backlog") {
				const before = Date.now();
				const backlog = await server.read("SELECT * FROM ui_queue_backlog");
				const after = Date.now();
				expect(backlog).toHaveLength(1);
				const { oldest_wait_ms, ...stable } = backlog[0]!;
				const enqueued = recent - 60000;
				expect(Number(oldest_wait_ms)).toBeGreaterThanOrEqual(before - enqueued);
				expect(Number(oldest_wait_ms)).toBeLessThanOrEqual(after - enqueued);
				data.set(name, [JSON.stringify(stable)]);
				return;
			}
			const result = await server.read(`SELECT toJSONString(tuple(*)) AS row FROM ${name}`);
			data.set(name, result.map(({ row }) => String(row)).sort());
		});
		return data;
	};
	const once = await snapshot();
	for (const name of [
		"v_spend_windows",
		"ui_spend",
		"ui_queue",
		"ui_queue_backlog",
		"ui_queue_timings",
		"v_breakages",
		"v_reported_breakages",
		"ui_bugs",
		"v_hold_owners",
		"v_session_attribution",
	])
		expect(once.get(name)?.length, name).toBeGreaterThan(0);
	// Stop merges only on this leased database. Duplicate the exact accepted rows in separate parts.
	const stopped = [];
	try {
		for (const table of tables) {
			await exec(db, `SYSTEM STOP MERGES ${table}`);
			stopped.push(table);
			await exec(db, `INSERT INTO ${table} SELECT * FROM ${table}`);
		}
		// Each key gets all three revisions in a different order, with duplicate runs of varying lengths.
		// The February holds report a departure before the March resumption. Session revision is ingested_at.
		for (let turn = 0; turn < 3; turn++) {
			const versions = orders.flatMap((order, i) =>
				Array.from({ length: 1 + ((i + turn) % 3) }, () => [sessions[i]!.session, order[turn]] as const),
			);
			const plan = versions.map(([id, v]) => `('${id}',${v})`).join(",");
			for (const table of ["sessions", "holds"]) {
				const changes =
					table === "sessions"
						? "if(v=2,end,fromUnixTimestamp64Milli({boundary:Int64}-2+v)) AS end, if(v=2,ingested_at,ingested_at-toIntervalMillisecond(2-v)) AS ingested_at, if(v=2,cost,99) AS cost"
						: "if(v=2,at,fromUnixTimestamp64Milli({boundary:Int64}-2+v)) AS at, if(v=2,gone_at,fromUnixTimestamp64Milli({boundary:Int64}-1)) AS gone_at";
				await exec(
					db,
					`INSERT INTO ${table} SELECT t.* REPLACE (${changes}) FROM ${table} AS t FINAL
 INNER JOIN values('id String,v Int64',${plan}) AS p ON t.session=p.id`,
					{ param_boundary: String(at) },
				);
			}
		}
		for (const table of ["holds", "sessions"]) {
			expect(
				await rows(
					db,
					`SELECT uniqExact(_partition_id) AS months,uniqExact(_part)>2 AS unmerged FROM ${table} WHERE session != 'recent'`,
				),
			).toMatchObject([{ months: 2, unmerged: 1 }]);
		}
		const replayed = await snapshot();
		for (const [name, expected] of once) expect(replayed.get(name), name).toEqual(expected);
	} finally {
		for (const table of stopped) await exec(db, `SYSTEM START MERGES ${table}`);
	}
});
