import { expect, test } from "bun:test";
import { INGEST } from "@kixel-ai/quest-protocol/ingest";
import { PR_STATE, parsePrStateResponse } from "@kixel-ai/quest-protocol/pr-state";
import { ingestServer, QUEST_ID, sha, TOKEN } from "./server";

const server = ingestServer();
const { postTwice, read } = server;

test("older review uploads with digests still record progress without offering a pass for replay", async () => {
	const repository = "kixel-ai/quest";
	const digests = { diffDigest: "d".repeat(64), rulesDigest: "e".repeat(64) };
	const decisions = [{ path: "a", start: 1, end: 1, title: "Choice", body: "Why.", seats: ["pick"] }];
	const run = (number: number, order: number, fields: object = {}) => ({
		repository,
		number,
		head: sha(order),
		base: { ref: "main", sha: sha(1) },
		level: "M",
		outcome: "passed",
		order,
		status: `SC_${number}_${order}`,
		authorAccess: "write",
		rounds: [
			{
				harness: "codex",
				model: "gpt-5",
				effort: "high",
				seat: "pick",
				session: `replay${number}-${order}`,
				round: 1,
				score: 9,
				rationale: "clean",
				findings: [] as object[],
			},
		],
		...fields,
	});
	const upload = (...runs: object[]) => postTwice(INGEST.reviews.path, { repositoryId: QUEST_ID, runs, outcomes: [] });
	const progress = async () => {
		const request = { pulls: [173, 174, 175, 176].map((number) => ({ repositoryId: QUEST_ID, number })) };
		const answer = await fetch(`${server.origin}${PR_STATE.path}`, {
			method: "POST",
			headers: { Authorization: `Bearer ${TOKEN}` },
			body: JSON.stringify(request),
		});
		const body = (await answer.json()) as { progress: unknown[] };
		// The client drops unknown fields, so check the server's actual response too.
		for (const entry of body.progress) expect(entry).not.toHaveProperty("replay");
		return parsePrStateResponse(body, request).progress;
	};
	await upload(
		run(173, 10, { ...digests, askFirst: ["pivot"], decisions }),
		run(174, 10, { ...digests, askFirst: [], authorAccess: "read" }),
		// As a `quest` from before digests posts it.
		run(175, 10),
		// Its reviewers never judged the gates, which must not read as none tripped.
		run(176, 10, digests),
	);
	const stored = `SELECT number, diff_digest, rules_digest, ask_first FROM verified_review_runs FINAL
		WHERE repository_id = ${QUEST_ID} AND number IN (173, 175, 176) ORDER BY number`;
	expect(await read(stored)).toEqual([
		{ number: 173, diff_digest: digests.diffDigest, rules_digest: digests.rulesDigest, ask_first: ["pivot"] },
		{ number: 175, diff_digest: null, rules_digest: null, ask_first: [] },
		{ number: 176, diff_digest: null, rules_digest: null, ask_first: [] },
	]);
	const passed = { level: "M", ordered: true, seats: [{ seat: "pick", open: false }] };
	expect((await progress())[0]!.attempts).toMatchObject([passed]);
	const reopened = run(173, 11, { ...digests, outcome: "findings open" });
	reopened.rounds[0]!.findings = [{ path: "a", start: 1, end: 1, title: "bug", severity: "medium" }];
	await upload(reopened);
	expect((await progress())[0]!.attempts).toMatchObject([
		passed,
		{ level: "M", ordered: true, seats: [{ seat: "pick", open: true }] },
	]);
});
