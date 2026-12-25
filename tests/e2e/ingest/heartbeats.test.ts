import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { heartbeat } from "@kixel-ai/quest-cli/telemetry/send";
import { INGEST } from "@kixel-ai/quest-protocol/ingest";
import { DOTTED_TOKEN, ingestServer, NOW } from "./server";

const server = ingestServer();
const { postTwice, select } = server;

test("a heartbeat lands", async () => {
	const ended = [{ repository: "kixel-ai/quest", harness: "claude", session: "s1" }];
	expect(await postTwice(INGEST.heartbeats.path, { ended })).toEqual({ rows: { heartbeats: 1 } });
	expect(await select("SELECT host, at, ended FROM heartbeats FINAL")).toEqual([
		{
			host: "laptop",
			at: "2030-03-04 12:30:00.000",
			ended: [{ repository: "kixel-ai/quest", harness: "claude", session: "s1" }],
		},
	]);
});

test("the CLI heartbeat reaches ClickHouse using the configured ingest credential", async () => {
	const state = mkdtempSync(join(tmpdir(), "quest-beat-"));
	try {
		const deps = {
			env: { XDG_STATE_HOME: state, QUEST_INGEST_URL: server.origin, QUEST_INGEST_TOKEN: DOTTED_TOKEN },
			now: () => NOW,
			fetch,
		};
		expect(await heartbeat(deps)).toEqual([{ endpoint: server.origin + INGEST.heartbeats.path, ended: 0 }]);
		expect(await select("SELECT host FROM heartbeats FINAL WHERE host = 'dotted'")).toEqual([{ host: "dotted" }]);
	} finally {
		rmSync(state, { recursive: true, force: true });
	}
});
