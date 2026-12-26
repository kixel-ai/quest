import { expect, test } from "bun:test";
import { INGEST } from "@kixel-ai/quest-protocol/ingest";
import { ingestServer, OUTAGE_TOKEN, QUERY_TOKEN, QUEST_ID, READER_TOKEN, sha, TOKEN } from "./server";

const server = ingestServer();
const { post, postTwice } = server;

test("only current writers recover verified decisions scoped to an admitted PR", async () => {
	const get = (token: string, id = QUEST_ID, number = 73, query = "") =>
		fetch(`${server.origin}/ingest/review-decisions?repositoryId=${id}&number=${number}${query}`, {
			headers: { Authorization: `Bearer ${token}` },
		});
	expect((await get(QUERY_TOKEN)).status).toBe(401);
	expect((await get(READER_TOKEN)).status).toBe(403);
	expect((await get(OUTAGE_TOKEN)).status).toBe(503);
	expect((await get(TOKEN, 1)).status).toBe(403);
	expect((await get(TOKEN, QUEST_ID, 0)).status).toBe(400);
	expect((await get(TOKEN, QUEST_ID, 73, "&unrecorded=0")).status).toBe(400);
	for (const statuses of ["", "a,", "a'b", "a b", "a".repeat(129), Array(101).fill("a").join(",")])
		expect((await get(TOKEN, QUEST_ID, 73, `&statuses=${encodeURIComponent(statuses)}`)).status).toBe(400);
	const decisions = [{ path: "a.ts", start: 1, end: 1, title: "Default", body: "Choose.", seats: ["pick"] }];
	const run = {
		repository: "kixel-ai/quest",
		number: 73,
		head: sha(73),
		base: { ref: "main", sha: sha(1) },
		outcome: "findings accepted",
		rounds: [],
		carried: { from: sha(70), reason: "same diff" },
	};
	const body = (status: string, fields: object) => ({
		repositoryId: QUEST_ID,
		runs: [{ ...run, status, ...fields }],
		outcomes: [],
	});
	const send = (status: string, fields: object) => postTwice(INGEST.reviews.path, body(status, fields));
	for (const fields of [
		{ decisions: [], coveredStatuses: [""] },
		{ decisions: [], coveredStatuses: ["a", "a"] },
		{ coveredStatuses: ["a"] },
	]) {
		const response = await post(INGEST.reviews.path, {
			repositoryId: QUEST_ID,
			runs: [{ ...run, status: "invalid", ...fields }],
			outcomes: [],
		});
		expect(response.status).toBe(400);
		await response.arrayBuffer();
	}
	expect((await post(INGEST.reviews.path, body("private", { decisions }), READER_TOKEN)).status).toBe(422);
	await send("old", {});
	await send("propagated", { decisions: [], coveredStatuses: ["propagated-status"] });
	await send("known", { decisions, coveredStatuses: ["known-status"] });
	await send("other", { number: 74, decisions });
	// Existing CLIs omit `unrecorded=1` and never see pre-upload rows.
	const response = await get(TOKEN);
	expect(response.headers.get("Cache-Control")).toBe("no-store");
	expect(await response.json()).toEqual([
		{ number: 73, head: run.head, status: "propagated", decisions: [], coveredStatuses: ["propagated-status"] },
		{ number: 73, head: run.head, status: "known", decisions, coveredStatuses: ["known-status"] },
	]);
	// Upgraded CLIs pass `unrecorded=1` to also see pre-upload verified rows.
	const withHistorical = await get(TOKEN, QUEST_ID, 73, "&unrecorded=1");
	expect(withHistorical.headers.get("Cache-Control")).toBe("no-store");
	expect(await withHistorical.json()).toEqual([
		{ number: 73, head: run.head, status: "old", decisions: null, coveredStatuses: [] },
		{ number: 73, head: run.head, status: "propagated", decisions: [], coveredStatuses: ["propagated-status"] },
		{ number: 73, head: run.head, status: "known", decisions, coveredStatuses: ["known-status"] },
	]);
	// Named statuses also find the repository's other PRs, for writers only and never an unverified post.
	const named = `&statuses=${["other", "private", "absent", ...Array(97).fill("b".repeat(128))].join(",")}`;
	expect(await (await get(TOKEN, QUEST_ID, 72, named)).json()).toEqual([
		{ number: 74, head: run.head, status: "other", decisions, coveredStatuses: [] },
	]);
	expect(await (await get(TOKEN, QUEST_ID, 73, "&statuses=other")).json()).toHaveLength(3);
	expect((await get(READER_TOKEN, QUEST_ID, 72, named)).status).toBe(403);
	expect((await get(TOKEN, 1, 72, named)).status).toBe(403);
});

test("review-decisions?unrecorded=1 only adds non-open runs without recorded decisions", async () => {
	const decisions = [{ path: "a.ts", start: 1, end: 1, title: "Default", body: "Choose.", seats: ["pick"] }];
	const run = { repository: "kixel-ai/quest", number: 75, head: sha(75), base: { ref: "main", sha: sha(1) } };
	const open = (session: string) => ({
		outcome: "findings open",
		rounds: [
			{
				harness: "codex",
				model: "gpt-5",
				effort: "high",
				seat: "pick",
				session,
				round: 1,
				score: 6,
				rationale: "bug",
				findings: [{ path: "a.ts", start: 1, end: 1, severity: "high", title: "Bug", body: "Fix." }],
				notes: [],
			},
		],
	});
	const carried = { outcome: "findings accepted", rounds: [], carried: { from: sha(70), reason: "same diff" } };
	await postTwice(INGEST.reviews.path, {
		repositoryId: QUEST_ID,
		runs: [
			{ ...run, ...carried, status: "old" },
			{ ...run, ...open("open-75"), status: "open", decisions, coveredStatuses: ["open-status"] },
			{ ...run, ...open("open-old-75"), status: "open-old" },
		],
		outcomes: [],
	});
	const get = async (query: string) => {
		const response = await fetch(
			`${server.origin}/ingest/review-decisions?repositoryId=${QUEST_ID}&number=75${query}`,
			{
				headers: { Authorization: `Bearer ${TOKEN}` },
			},
		);
		expect(response.status).toBe(200);
		return response.json();
	};
	expect(await get("")).toEqual([
		{ number: 75, head: run.head, status: "open", decisions, coveredStatuses: ["open-status"] },
	]);
	expect(await get("&unrecorded=1")).toEqual([
		{ number: 75, head: run.head, status: "old", decisions: null, coveredStatuses: [] },
		{ number: 75, head: run.head, status: "open", decisions, coveredStatuses: ["open-status"] },
	]);
});
