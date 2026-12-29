import { expect, test } from "bun:test";
import { INGEST } from "@kixel-ai/quest-protocol/ingest";
import { ingestTokens, ownerIds } from "@kixel-ai/quest-server/auth";
import { owners, repositoryNames } from "@kixel-ai/quest-server/main";
import { ciPost, ciRun, DOTTED_TOKEN, digest, ingestServer, QUERY_TOKEN, QUEST_ID, record, TOKEN } from "./server";

const server = ingestServer();
const { post } = server;

test("refuses missing or wrong tokens, other methods, malformed or oversized bodies, and values no column holds", async () => {
	const status = async (path: string, body: unknown, token: string | null = TOKEN) =>
		(await post(path, body, token)).status;
	expect(await status(INGEST.records.path, { repositoryId: QUEST_ID, records: [], breakages: [] }, null)).toBe(401);
	expect(await status(INGEST.records.path, { repositoryId: QUEST_ID, records: [], breakages: [] }, "wrong")).toBe(401);
	expect(await status(INGEST.records.path, { repositoryId: QUEST_ID, records: [], breakages: [] }, QUERY_TOKEN)).toBe(
		401,
	);
	expect(await status(INGEST.records.path, { repositoryId: QUEST_ID, records: [], breakages: [] }, DOTTED_TOKEN)).toBe(
		200,
	);
	expect(await status(INGEST.ci.path, ciPost(ciRun({ runId: 3 })), DOTTED_TOKEN)).toBe(200);
	expect(
		(await fetch(`${server.origin}${INGEST.records.path}`, { headers: { Authorization: `Bearer ${TOKEN}` } })).status,
	).toBe(405);
	expect(await status("/ingest/elsewhere", {})).toBe(404);
	expect(await status("/ingest/decisions", {})).toBe(404);
	expect(await status("/ingest/quota", {})).toBe(404);
	expect(await status(INGEST.heartbeats.path, "x".repeat(INGEST.heartbeats.limit + 1))).toBe(413);
	expect(await status(INGEST.records.path, "{")).toBe(400);
	expect(
		await status(INGEST.records.path, {
			repositoryId: QUEST_ID,
			records: [record({ role: "napping" })],
			breakages: [],
		}),
	).toBe(400);
	// No column could hold these.
	expect(
		await status(INGEST.records.path, {
			repositoryId: QUEST_ID,
			records: [record({ pulls: [2 ** 32] })],
			breakages: [],
		}),
	).toBe(400);
	const fractional = record({ models: [{ ...record().models[0], input: 1.5 }] });
	expect(await status(INGEST.records.path, { repositoryId: QUEST_ID, records: [fractional], breakages: [] })).toBe(400);
	expect(
		await status(INGEST.records.path, {
			repositoryId: QUEST_ID,
			records: [record({ start: "2400-01-01T00:00:00Z", end: "2400-01-01T00:00:01Z" })],
			breakages: [],
		}),
	).toBe(400);
	expect(await status(INGEST.ci.path, ciPost(ciRun({ attempt: 0 })))).toBe(400);
});

test("ingest token lists name each holder by GitHub login, user ID, and host", () => {
	const hex = digest("a");
	expect(ingestTokens(` alice:7@laptop=${hex} ,bob:8@ci-1.lan=${digest("b")}`).map((t) => t.sender)).toEqual([
		{ person: "alice", githubId: 7, host: "laptop" },
		{ person: "bob", githubId: 8, host: "ci-1.lan" },
	]);
	expect(() => ingestTokens("")).toThrow(/no ingest tokens/);
	expect(() => ingestTokens(`laptop=${hex}`)).toThrow(/login:githubId@host/);
	// The user ID is required, since it is what names the holder beside the Worker's posts.
	expect(() => ingestTokens(`alice@laptop=${hex}`)).toThrow(/login:githubId@host/);
	expect(() => ingestTokens(`alice:0@laptop=${hex}`)).toThrow(/login:githubId@host/);
	expect(() => ingestTokens(`alice:7@laptop=${hex.toUpperCase()}`)).toThrow(/hex/);
	// A holder may hold its old and new token while one replaces the other.
	expect(ingestTokens(`alice:7@laptop=${hex},alice:7@laptop=${digest("b")}`)).toHaveLength(2);
	expect(() => ingestTokens(`alice:7@laptop=${hex},bob:8@ci=${hex}`)).toThrow(/digest/);
	expect(owners(" Kixel-AI, moq-dev ")).toEqual(["kixel-ai", "moq-dev"]);
	expect(() => owners("not/an-owner")).toThrow(/owner/);
	expect(ownerIds(" Kixel-AI:355263551, moq-dev:2 ")).toEqual(
		new Map([
			["kixel-ai", 355263551],
			["moq-dev", 2],
		]),
	);
	expect(ownerIds("")).toEqual(new Map());
	for (const bad of ["kixel-ai", "kixel-ai:0", "a:1,A:2"]) expect(() => ownerIds(bad)).toThrow();
	expect(repositoryNames("")).toEqual([]);
	expect(repositoryNames(" Org/Tool.kit, org/other_repo ,")).toEqual(["org/tool.kit", "org/other_repo"]);
	for (const list of ["org", "org/", "/repo", "org/a/b", "org/ok,org/it's", "https://github.com/org/repo"])
		expect(() => repositoryNames(list), list).toThrow(/is not an owner\/repo/);
});
