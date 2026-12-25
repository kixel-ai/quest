import { expect, test } from "bun:test";
import { INGEST } from "@kixel-ai/quest-protocol/ingest";
import { ingestServer, iso, NOW, QUEST_ID, sha } from "./server";

const { post, read } = ingestServer();

test("merge picks are explicit, admitted by name and ID, and replaced in pick order", async () => {
	const path = INGEST.merges.path;
	const pick = { repository: "kixel-ai/quest", number: 7, head: sha(7), mode: "auto_merge", at: iso(NOW) };
	const send = (...picks: unknown[]) => post(path, { repositoryId: QUEST_ID, picks });
	expect((await send({ ...pick, mode: "unknown" })).status).toBe(400);
	expect((await send({ ...pick, repository: "other/repo" })).status).toBe(422);
	expect((await send(pick, { ...pick, repository: "other/repo" })).status).toBe(400);
	expect((await send({ ...pick, mode: "manual", at: iso(NOW + 1), rulesVersion: "v2" })).status).toBe(200);
	expect((await send(pick)).status).toBe(200);
	expect(await read("SELECT mode,rules_version FROM merge_picks WHERE number=7")).toEqual([
		{ mode: "manual", rules_version: "v2" },
	]);
});
