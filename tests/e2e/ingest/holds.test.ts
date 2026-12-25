import { describe, expect, test } from "bun:test";
import { INGEST } from "@kixel-ai/quest-protocol/ingest";
import { ingestServer, iso, NOW, QUEST_ID, QUEUE_TOKEN, sha, TOKEN } from "./server";

const { post, read } = ingestServer();

describe("hold owners", () => {
	const hold = (key: string, fields: Record<string, unknown> = {}) => ({
		number: 7,
		key,
		harness: "claude",
		session: "a",
		at: iso(NOW),
		goneAt: null,
		...fields,
	});
	const send = (token: string, ...holds: unknown[]) =>
		post(INGEST.holds.path, { repositoryId: QUEST_ID, holds }, token);
	const owners = (prefix: string) =>
		read(`SELECT number, key, session, person, host, gone_at FROM v_hold_owners
			WHERE repository_id = ${QUEST_ID} AND startsWith(key, '${prefix}') ORDER BY key`);
	const owner = (key: string, session: string, host: string, gone_at: string | null = null) => ({
		number: 7,
		key,
		session,
		person: "kixelated",
		host,
		gone_at,
	});

	test("a hold taken, handed off, gone, and taken again reads each key's newest owner", async () => {
		const [label, retaken, starter] = ["cycle-1", "cycle-2", `cycle-${sha(9)}`];
		expect((await send(TOKEN, hold(label), hold(starter))).status).toBe(200);
		expect(await owners("cycle-")).toEqual([owner(starter, "a", "laptop"), owner(label, "a", "laptop")]);
		// The coordinator hands its token to a worker on another host, then ends.
		expect((await send(QUEUE_TOKEN, hold(label, { session: "b", at: iso(NOW + 1000) }))).status).toBe(200);
		expect((await send(TOKEN, hold(label, { goneAt: iso(NOW + 2000) }))).status).toBe(200);
		expect(await owners(label)).toEqual([owner(label, "b", "land")]);
		const gone = hold(label, { session: "b", at: iso(NOW + 1000), goneAt: iso(NOW + 3000) });
		expect((await send(QUEUE_TOKEN, gone)).status).toBe(200);
		expect(await owners(label)).toEqual([owner(label, "b", "land", "2030-03-04 12:30:03.000")]);
		expect((await send(TOKEN, hold(retaken, { at: iso(NOW + 4000) }))).status).toBe(200);
		expect(await owners("cycle-")).toEqual([
			owner(starter, "a", "laptop"),
			owner(label, "b", "land", "2030-03-04 12:30:03.000"),
			owner(retaken, "a", "laptop"),
		]);
	});

	test("posts out of order, retried, settle on the same owner", async () => {
		// `a` takes the hold, hands it to `b` and ends; `b` ends, resumes the hold, and ends again.
		const posts: [string, Record<string, unknown>][] = [
			[TOKEN, {}],
			[TOKEN, { goneAt: iso(NOW + 9000) }],
			[QUEUE_TOKEN, { session: "b", at: iso(NOW + 1000), goneAt: iso(NOW + 2000) }],
			[QUEUE_TOKEN, { session: "b", at: iso(NOW + 3000) }],
		];
		// In order, each session's posts swapped, the two sessions interleaved, and reversed, sorted by key.
		const all = [
			[0, 1, 2, 3],
			[1, 0, 3, 2],
			[2, 0, 3, 1],
			[3, 2, 1, 0],
		];
		for (const order of all)
			for (const i of [...order, order[0]!]) {
				const [token, fields] = posts[i]!;
				expect((await send(token, hold(`order-${order.join("")}`, fields))).status).toBe(200);
			}
		// `b` resumed after it was found gone, so its process is unknown again.
		expect(await owners("order-")).toEqual(all.map((order) => owner(`order-${order.join("")}`, "b", "land")));
	});

	test("only the session's host reports it gone", async () => {
		expect((await send(TOKEN, hold("host-1"))).status).toBe(200);
		const goneAt = iso(NOW + 1000);
		// The refusal lands none of the post.
		const refused = await send(QUEUE_TOKEN, hold("host-2"), hold("host-1", { goneAt }));
		expect(refused.status).toBe(422);
		expect(await refused.text()).toContain("only the host of session a can report it gone");
		expect(await owners("host-")).toEqual([owner("host-1", "a", "laptop")]);
		// One that arrives before the take cannot be told apart yet, but never marks the owner.
		expect((await send(TOKEN, hold("host-3", { goneAt }))).status).toBe(200);
		expect((await send(QUEUE_TOKEN, hold("host-3"))).status).toBe(200);
		expect(await owners("host-3")).toEqual([owner("host-3", "a", "land")]);
	});

	test("malformed, unadmitted, and far-future holds are refused", async () => {
		const status = async (fields: Record<string, unknown>) => (await send(TOKEN, hold("bad", fields))).status;
		expect(await status({ goneAt: undefined })).toBe(400);
		expect(await status({ goneAt: iso(NOW - 1) })).toBe(400);
		expect(await status({ host: "land" })).toBe(400);
		expect(await status({ number: 0 })).toBe(400);
		expect(await status({ at: iso(NOW + 301_000) })).toBe(400);
		expect(await status({ goneAt: iso(NOW + 301_000) })).toBe(400);
		expect((await send(TOKEN)).status).toBe(400);
		const other = await post(INGEST.holds.path, { repositoryId: 999_999, holds: [hold("bad")] });
		expect(other.status).toBe(422);
		expect(await owners("bad")).toEqual([]);
	});
});
