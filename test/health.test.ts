import { expect, test } from "bun:test";

import { runawaySessionSignal } from "../packages/cli/src/health";
import { tempDir } from "./fixture";

const body = (sessions: unknown[]) =>
	JSON.stringify({
		checks: {
			runawaySessions: { ok: true, sessions, thresholds: { costUsd: 1, roles: {} } },
		},
	});

test("runawaySessionSignal reads 200 and 503 health bodies and keeps only identified sessions", async () => {
	const env = { QUEST_INGEST_URL: "https://health.example", QUEST_QUERY_TOKEN: "secret" };
	const fetcher = (async (_url: string) =>
		new Response(body([{ harness: "codex", session: "s1" }, { session: "bad" }]), { status: 503 })) as typeof fetch;
	expect(await runawaySessionSignal(env, fetcher)).toEqual({
		count: 1,
		sessions: [{ harness: "codex", session: "s1" }],
	});
});

test("runawaySessionSignal fails open for missing or malformed telemetry configuration and network errors", async () => {
	expect(await runawaySessionSignal({ XDG_CONFIG_HOME: tempDir() })).toBeNull();
	expect(await runawaySessionSignal({ QUEST_INGEST_URL: "not a url", QUEST_QUERY_TOKEN: "secret" })).toBeNull();
	const fetcher = (async () => {
		throw new Error("offline");
	}) as typeof fetch;
	expect(
		await runawaySessionSignal(
			{ QUEST_INGEST_URL: "https://health.example", QUEST_QUERY_TOKEN: "secret" },
			fetcher,
		),
	).toBeNull();
});
