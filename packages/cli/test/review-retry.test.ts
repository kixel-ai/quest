// Review attestation is independent of retries by the records queue.

import { afterEach, expect } from "bun:test";
import { parseReviews } from "@kixel-ai/quest-core";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import { flushReviews } from "../src/review/queue";
import { FINDING, fakes, KIXEL, quest, questFrom, setup } from "./review-fakes";
import { type FakePull, onGitHub } from "./review-shared";

afterEach(() => {
	unstubAllEnvs();
	unstubAllGlobals();
});

const busy = (status: number, retryAfter: string | null = "0") =>
	new Response('{"error":"Try later."}', {
		status,
		...(retryAfter !== null && { headers: { "retry-after": retryAfter } }),
	});

/**
 * Answer each `POST /reviews` with the next of `refusals`, then as `onGitHub` does; returns every attempt's count. A
 * function among them runs as that attempt arrives, answering with what it returns, or as `onGitHub` does for null.
 */
function refusing(refusals: (Response | (() => Response | null))[]): { attempts: number } {
	const github = globalThis.fetch;
	const seen = { attempts: 0 };
	stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
		if (new URL(input).pathname !== "/ingest/reviews") return github(input, init);
		seen.attempts++;
		const next = refusals.shift();
		return (typeof next === "function" ? next() : next) ?? github(input, init);
	});
	return seen;
}

const PASS = JSON.stringify({ score: 9, rationale: "Lands.", recommendation: null, findings: [] });

fakes(
	"review retries a temporary ingest refusal using only the host token for the post, naming the repository's ID",
	async () => {
		const s = setup();
		const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
		stubEnv("FAKE_REPLY", PASS);
		stubEnv("QUEST_INGEST_URL", "https://visibility.example");
		stubEnv("QUEST_INGEST_TOKEN", "host-token");
		const worker = globalThis.fetch;
		const attempts: string[] = [];
		const posts: ReturnType<typeof parseReviews>[] = [];
		stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
			if (String(input) === "https://visibility.example/ingest/repositories") {
				expect(new Headers(init?.headers).get("authorization")).toBe("Bearer host-token");
				return Response.json({ repositories: writes.served });
			}
			if (String(input) !== "https://visibility.example/ingest/reviews") return worker(input, init);
			attempts.push(new Headers(init?.headers).get("authorization") ?? "");
			posts.push(parseReviews(JSON.parse(String(init?.body))));
			return attempts.length === 1 ? busy(502) : Response.json({ rows: {} });
		});
		const result = await questFrom(undefined, "--root", s.repo, "review");
		expect(result.code, result.stderr).toBe(0);
		await expect(flush()).rejects.toThrow("HTTP 502");
		await flush();
		expect(attempts).toEqual(["Bearer host-token", "Bearer host-token"]);
		expect(posts).toHaveLength(2);
		for (const post of posts) expect(post).toMatchObject({ repositoryId: 3001, runs: [{ status: "SC_1", order: 1 }] });
		expect(writes.statuses.map((row) => row.description)).toEqual(["Review: passed"]);
		expect(writes.posts).toHaveLength(0);
	},
);

fakes(
	"a PR opened during the round in a repository Kixel Quest does not serve posts nothing to ingest and sets its final status",
	async () => {
		const s = setup();
		const pulls: FakePull[] = [];
		const writes = onGitHub(s.repo, pulls);
		writes.served = [];
		stubEnv("QUEST_INGEST_URL", "https://visibility.example");
		stubEnv("QUEST_INGEST_TOKEN", "host-token");
		const lists: number[] = [];
		writes.listing = (count) => {
			lists.push(count);
			if (lists.length === 2) pulls.push({ number: 7, body: "" });
		};
		const worker = globalThis.fetch;
		const ingested: string[] = [];
		stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
			if (new URL(input).origin !== "https://visibility.example") return worker(input, init);
			if (new URL(input).pathname === "/ingest/repositories") return Response.json({ repositories: writes.served });
			if (new URL(input).pathname === "/ingest/github-token") return new Response(null, { status: 404 });
			ingested.push(String(input));
			return Response.json({ rows: {} });
		});
		const result = await quest("--root", s.repo, "review");
		expect(result.code, result.stderr).toBe(0);
		expect(ingested).toEqual([]);
		expect(writes.statuses.map((row) => row.state)).toEqual(["failure"]);
	},
);

const flush = () => flushReviews({ env: process.env, fetch, now: Date.now });
fakes("a pass never contacts ingest, and a refused flush retries without changing GitHub", async () => {
	const { repo } = setup();
	const writes = onGitHub(repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", PASS);
	const github = globalThis.fetch;
	let probes = 0;
	stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
		if (new URL(input).pathname === "/ingest/repositories") probes++;
		return github(input, init);
	});
	const seen = refusing([busy(403)]);
	const result = await questFrom(undefined, "--root", repo, "review");
	expect(result.code, result.stderr).toBe(0);
	expect(probes).toBe(0);
	expect(seen.attempts).toBe(0);
	expect(writes.statuses.map((row) => row.state)).toEqual(["success"]);
	await expect(flush()).rejects.toThrow("HTTP 403");
	await flush();
	await flush();
	expect(writes.posts).toHaveLength(1);
	expect(writes.statuses).toHaveLength(1);
});

fakes("an unchanged clean round gets its first order when GitHub accepts the retry", async () => {
	const { repo } = setup();
	const writes = onGitHub(repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", PASS);
	const run = () => quest("--root", repo, "review");
	writes.pushAccess["acme/widget"] = true;
	writes.forbidden = true;
	expect((await run()).code).toBe(1);
	expect(writes.posts[0]!.runs[0]).not.toHaveProperty("order");

	writes.forbidden = false;
	const retry = await run();
	expect(retry.code, retry.stderr).toBe(0);
	expect(retry.stdout).toContain("unchanged round");
	expect(writes.posts[1]!.runs[0]).toMatchObject({ status: "SC_1", order: 1 });
});

fakes("a decision hold flushes synchronously with the choices and seats", async () => {
	const { repo } = setup();
	const writes = onGitHub(repo, [{ number: 7, body: "## Models\n\n- Size: M\n" }]);
	writes.permissions.acme = "write";
	const decision = { file: "src/lib.ts", line: 1, title: "Flag", body: "Choose a default." };
	stubEnv("FAKE_REPLY", JSON.stringify({ ...JSON.parse(PASS), decisions: [decision] }));
	const run = () => questFrom(undefined, "--root", repo, "review");
	const result = await run();
	expect(result.code, result.stderr).toBe(0);
	const choices = [
		{
			path: decision.file,
			start: 1,
			end: 1,
			title: decision.title,
			body: decision.body,
			seats: ["pick", "second"],
		},
	];
	expect(writes.posts[0]?.runs[0]?.decisions).toEqual(choices);
	refusing([busy(403)]);
	const failed = await run();
	expect(failed.code).toBe(0);
	expect(failed.stdout).not.toContain("decision list incomplete");
	expect(failed.stderr).toContain("review still queued");
	expect(writes.statuses.map((row) => row.description)).toEqual([
		"Review: passed, decisions",
		"Review: passed, decisions",
	]);
	await flush();
	expect(writes.posts[1]?.runs[0]?.decisions).toEqual(choices);
	refusing([busy(400)]);
	const skipped = await run();
	expect(skipped.stdout).toContain("post skipped");
	expect(skipped.stderr).toContain("HTTP 400");
	expect(skipped.stderr).not.toContain("still queued");
});

fakes("a flagged acceptance drains the open round first, even inside the scheduler interval", async () => {
	const { repo } = setup();
	const writes = onGitHub(repo, [{ number: 7, body: "" }]);
	stubEnv(
		"FAKE_REPLY",
		JSON.stringify({
			score: 7,
			rationale: "Fix.",
			findings: [FINDING],
			decisions: [{ file: "src/lib.ts", line: 1, title: "Flag", body: "Choose." }],
		}),
	);
	const run = (...args: string[]) => questFrom(undefined, "--root", repo, "review", ...args);
	expect((await run()).code).toBe(0);
	expect(writes.posts).toHaveLength(0);
	stubEnv("QUEST_USER_ASKED", "1");
	const accepted = await run("--accept", "Fine.");
	expect(accepted.code, accepted.stderr).toBe(0);
	expect(writes.posts.map((post) => post.runs[0]?.outcome)).toEqual(["findings open", "findings accepted"]);
	await flush();
	expect(writes.posts).toHaveLength(2);
});

fakes("--accept retries a 502 despite a recent failing status on the same head", async () => {
	const { repo } = setup();
	const writes = onGitHub(repo, [{ number: 7, body: "" }]);
	const run = (...args: string[]) => questFrom(undefined, "--root", repo, "review", ...args);
	expect((await run()).code).toBe(0);
	const github = globalThis.fetch;
	let attempts = 0;
	stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
		if (new URL(input).pathname.includes("/statuses/") && init?.method === "POST" && ++attempts === 1) return busy(502);
		return github(input, init);
	});
	stubEnv("QUEST_USER_ASKED", "1");
	const accepted = await run("--accept", "Fine.");
	expect(accepted.code, accepted.stderr).toBe(0);
	expect(attempts).toBe(2);
	expect(writes.statuses.map((row) => row.state)).toEqual(["failure", "success"]);
	expect(writes.statuses[1]?.sha).toBe(writes.statuses[0]?.sha);
});

fakes("a lost GitHub response recovers the stored verdict without a second write", async () => {
	const { repo } = setup();
	const writes = onGitHub(repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", PASS);
	const github = globalThis.fetch;
	stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
		const result = await github(input, init);
		return new URL(input).pathname.includes("/statuses/") && init?.method === "POST" ? busy(502) : result;
	});
	const result = await quest("--root", repo, "review");
	expect(result.code, result.stderr).toBe(0);
	expect(writes.statuses).toHaveLength(1);
	expect(writes.posts[0]?.runs[0]?.status).toBe("SC_1");
});

fakes("uncovered and permanently refused runs do not poison later passes", async () => {
	const { repo } = setup();
	const writes = onGitHub(repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", PASS);
	const run = () => questFrom(undefined, "--root", repo, "review");
	await run();
	writes.served = [];
	expect((await flush()).join(" ")).toContain("does not serve");
	writes.served = ["acme/widget"];
	await run();
	const seen = refusing([busy(422)]);
	expect((await flush()).join(" ")).toContain("HTTP 422");
	expect(await flush()).toEqual([]);
	expect(seen.attempts).toBe(1);
	stubEnv("QUEST_INGEST_URL", KIXEL);
	stubEnv("QUEST_INGEST_TOKEN", undefined);
	expect((await run()).stdout).toContain("post skipped");
	expect(await flush()).toEqual([]);
});

fakes("a temporary refusal holds only that PR's later rounds", async () => {
	const { repo } = setup();
	const pull = { number: 7, body: "" };
	const writes = onGitHub(repo, [pull]);
	stubEnv("FAKE_REPLY", PASS);
	for (const number of [7, 7, 8]) {
		pull.number = number;
		const result = await questFrom(undefined, "--root", repo, "review");
		expect(result.code, result.stderr).toBe(0);
	}
	refusing([busy(503)]);
	await expect(flush()).rejects.toThrow("HTTP 503");
	expect(writes.posts.map((p) => p.runs[0]!.number)).toEqual([8]);
	await flush();
	expect(writes.posts.map((p) => p.runs[0]!.status)).toEqual(["SC_3", "SC_1", "SC_2"]);
});
