// Draining queued merge picks and reviews, which share one queue, against a fake Kixel Quest.

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { digest } from "@kixel-ai/quest-local/sys/user-config";
import { flushReviews, queueMerge } from "../src/review/queue";
import { tempDir } from "./fixture";

const ORIGIN = "https://kixel.example";

/** A host with a pick queued for each of PRs 1 and 2, whose server answers each request with `answer`. */
function host(answer: (path: string) => Response | null) {
	const env: NodeJS.ProcessEnv = {
		XDG_STATE_HOME: tempDir(),
		XDG_CONFIG_HOME: tempDir(),
		QUEST_INGEST_URL: ORIGIN,
		QUEST_INGEST_TOKEN: "first",
	};
	for (const number of [1, 2])
		queueMerge(env, 1, {
			repository: "acme/proj",
			number,
			head: "a".repeat(40),
			mode: "manual",
			at: "2026-11-06T12:00:00.000Z",
			rulesVersion: "dev",
		});
	const clock = { now: Date.parse("2026-11-06T12:00:00Z") };
	const requests: string[] = [];
	const deps = {
		env,
		now: () => clock.now,
		fetch: (async (input: string) => {
			const path = new URL(input).pathname;
			requests.push(path);
			return answer(path) ?? Response.json({ repositories: ["acme/proj"] });
		}) as unknown as typeof fetch,
	};
	const records = join(env.XDG_STATE_HOME!, "quest", "records");
	const dir = join(records, "reviews", digest(ORIGIN));
	const queued = () => readdirSync(dir).filter((name) => name.endsWith(".json"));
	return { env, deps, clock, requests, records, dir, queued };
}

test.each(["/ingest/repositories", "/ingest/merges"])(
	"a 401 at %s stops uploads until the token changes, keeping the queue",
	async (refusing) => {
		let valid = false;
		const { env, deps, requests, queued } = host((path) =>
			path === refusing && !valid ? new Response("bad token", { status: 401 }) : null,
		);
		await expect(flushReviews(deps)).rejects.toThrow("refused this host's token (401)");
		const asked = requests.length;
		// The first refusal ends the pass, and later ones ask nothing.
		expect(requests.filter((path) => path === refusing)).toHaveLength(1);
		expect(await flushReviews(deps)).toEqual([]);
		expect(requests).toHaveLength(asked);
		expect(queued()).toHaveLength(2);
		valid = true;
		env.QUEST_INGEST_TOKEN = "second";
		expect(await flushReviews(deps)).toEqual([]);
		expect(queued()).toEqual([]);
	},
);

test.each(["/ingest/repositories", "/ingest/merges"])(
	"a 403 at %s, as from a proxy, backs off, doubling, and refuses no token",
	async (blocking) => {
		let blocked = true;
		const { deps, clock, requests, records, queued } = host((path) =>
			path === blocking && blocked ? new Response("blocked", { status: 403 }) : null,
		);
		await expect(flushReviews(deps)).rejects.toThrow("HTTP 403: blocked");
		const asked = requests.length;
		clock.now += 59_000;
		expect(await flushReviews(deps)).toEqual([]);
		expect(requests).toHaveLength(asked);
		clock.now += 1000;
		await expect(flushReviews(deps)).rejects.toThrow(new Date(clock.now + 120_000).toISOString());
		expect(existsSync(join(records, "refused"))).toBe(false);
		expect(queued()).toHaveLength(2);
		blocked = false;
		clock.now += 120_000;
		expect(await flushReviews(deps)).toEqual([]);
		expect(queued()).toEqual([]);
	},
);

test("a file that is not JSON is moved aside with a warning, and those behind it are sent", async () => {
	const { deps, dir, queued } = host(() => null);
	mkdirSync(dir, { recursive: true });
	const broken = { "0-merge1-1-a.json": '{"repositoryId":', "0-1-3-b.json": "" };
	for (const [name, text] of Object.entries(broken)) writeFileSync(join(dir, name), text, { mode: 0o600 });
	const warnings = await flushReviews(deps);
	expect(warnings).toHaveLength(2);
	for (const name of Object.keys(broken))
		expect(warnings.join("\n")).toContain(`moved a malformed queued upload to ${join(dir, "corrupt", name)}`);
	expect(queued()).toEqual([]);
	expect(readdirSync(join(dir, "corrupt")).sort()).toEqual(Object.keys(broken).sort());

	// One another version of quest wrote waits for it, holding back only its own PR.
	writeFileSync(join(dir, "0-1-4-c.json"), "{}", { mode: 0o600 });
	await expect(flushReviews(deps)).rejects.toThrow("1-4: ");
	expect(queued()).toEqual(["0-1-4-c.json"]);
});
