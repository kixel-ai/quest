// Review attestation is independent of retries by the records queue.

import { afterEach, expect } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { parseReviews } from "@kixel-ai/quest-core";
import { landedComment } from "@kixel-ai/quest-github/claims";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import { flushReviews } from "../src/review/queue";
import { FINDING, fakes, git, KIXEL, quest, questFrom, setup, write } from "./review-fakes";
import { type FakePull, moveBase, onGitHub } from "./review-shared";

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

fakes("a fresh checkout recovers multiple rounds from a moved acceptance and reports missing holds", async () => {
	const { repo } = setup();
	const writes = onGitHub(repo, [{ number: 7, body: "## Models\n\n- Size: M\n" }]);
	writes.permissions.acme = "write";
	const run = (...args: string[]) => questFrom(undefined, "--root", repo, "review", ...args);
	const forget = () =>
		rmSync(join(repo, ".git", "quest", "review"), {
			recursive: true,
			force: true,
		});
	const flag = (title: string, findings: object[] = []) =>
		stubEnv(
			"FAKE_REPLY",
			JSON.stringify({
				...JSON.parse(PASS),
				score: findings.length ? 8 : 9,
				findings,
				decisions: [{ file: "src/lib.ts", line: 1, title, body: "Choose." }],
			}),
		);
	flag("First", [FINDING]);
	expect((await run()).code).toBe(0);
	moveBase(repo, (dir) => write(dir, "notes.md", "updated\n"));
	git(repo, "merge", "-q", "--no-edit", "origin/main");
	stubEnv("QUEST_USER_ASKED", "1");
	const accepted = await run("--accept", "Fine.");
	expect(accepted.code, accepted.stderr).toBe(0);
	const carried = writes.posts.at(-1)!.runs[0]!;
	expect(carried).toMatchObject({
		head: git(repo, "rev-parse", "HEAD"),
		status: "SC_2",
		decisions: [{ title: "First", seats: ["pick", "second"] }],
	});
	forget();
	stubEnv("QUEST_QUERY_TOKEN", "");
	const github = globalThis.fetch;
	let missing = false;
	let outage: number | undefined = 404;
	const reads: string[] = [];
	stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
		const url = new URL(input);
		if (url.pathname !== "/ingest/review-decisions") return github(input, init);
		expect(new Headers(init?.headers).get("authorization")).toBe("Bearer secret");
		reads.push(url.search);
		if (outage) return busy(outage);
		return Response.json(
			writes.posts
				.flatMap((post) => post.runs)
				.filter((r) => r.status && (!missing || r.status !== "SC_2"))
				.map(({ head, status, decisions }) => ({ head, status, decisions })),
		);
	});
	const head = git(repo, "rev-parse", "HEAD");
	stubEnv("FAKE_REPLY", PASS);
	const unsupported = await run();
	expect(unsupported.stdout).toContain("decision list incomplete");
	expect(unsupported.stdout).toContain(`unreadable verified upload(s): ${head} (SC_2)`);
	expect(unsupported.stderr).toContain(
		"/ingest/review-decisions?repositoryId=3001&number=7&unrecorded=1&statuses=SC_2 answered HTTP 404",
	);
	expect(writes.posts.at(-1)!.runs[0]!.decisions).toEqual([]);
	forget();
	outage = 503;
	expect((await run()).stdout).toContain("decision list incomplete");
	forget();
	outage = undefined;
	flag("Second");
	const result = await run("--json");
	expect(result.code, result.stderr).toBe(0);
	expect(
		JSON.parse(result.stdout)
			.decisions.map((d: { title: string }) => d.title)
			.sort(),
	).toEqual(["First", "Second"]);
	expect(JSON.parse(result.stdout).next).toContain("next done");
	expect(reads.at(-1)).toBe("?repositoryId=3001&number=7&unrecorded=1&statuses=SC_4%2CSC_3%2CSC_2");
	const count = reads.length;
	stubEnv("FAKE_REPLY", PASS);
	outage = 503;
	expect((await run("--new")).stdout).toContain("decisions 2");
	expect(reads).toHaveLength(count);
	outage = undefined;
	expect(writes.posts.at(-1)!.runs[0]!.decisions).toHaveLength(2);
	forget();
	stubEnv("FAKE_REPLY", PASS);
	const recovered = await run();
	expect(recovered.stdout).toContain("next done");
	expect(recovered.stdout).toContain("decisions 2");
	expect(recovered.stdout).toContain("pick,second src/lib.ts:1 First");
	expect(recovered.stdout).toContain("pick,second src/lib.ts:1 Second");
	forget();
	missing = true;
	const missingRun = await run();
	expect(missingRun.stdout).toContain("decision list incomplete");
	expect(missingRun.stdout).toContain(`missing verified upload(s): ${head} (SC_2)`);
	expect(missingRun.stdout).not.toContain("historical pre-upload");
	expect(writes.statuses.at(-1)?.description).toBe("Review: passed, decisions");
	expect(writes).toHaveLength(0);
});

fakes("decision recovery distinguishes historical pre-upload reviews from missing uploads", async () => {
	const { repo } = setup();
	const writes = onGitHub(repo, [{ number: 7, body: "## Models\n\n- Size: M\n" }]);
	writes.permissions.acme = "write";
	const run = (...args: string[]) => questFrom(undefined, "--root", repo, "review", ...args);
	const forget = () =>
		rmSync(join(repo, ".git", "quest", "review"), {
			recursive: true,
			force: true,
		});
	const flag = (title: string) =>
		stubEnv(
			"FAKE_REPLY",
			JSON.stringify({
				...JSON.parse(PASS),
				decisions: [{ file: "src/lib.ts", line: 1, title, body: "Choose." }],
			}),
		);
	flag("Legacy");
	expect((await run()).code).toBe(0);
	const legacyHead = git(repo, "rev-parse", "HEAD");
	const legacyStatus = writes.posts.at(-1)!.runs[0]!.status!;
	// Add a second commit with a complete decision upload.
	write(repo, "src/lib.ts", "export const v = 2;\n");
	git(repo, "commit", "-qam", "second");
	flag("Current");
	expect((await run()).code).toBe(0);
	const currentHead = git(repo, "rev-parse", "HEAD");
	const currentStatus = writes.posts.at(-1)!.runs[0]!.status!;
	const missing = new Set<string>();
	const historical = new Set<string>([legacyStatus]);
	const github = globalThis.fetch;
	stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
		const url = new URL(input);
		if (url.pathname !== "/ingest/review-decisions") return github(input, init);
		return Response.json(
			writes.posts
				.flatMap((post) => post.runs)
				.filter((r) => r.status && !missing.has(r.status))
				.map(({ head, status, decisions }) => ({
					head,
					status,
					decisions: status && historical.has(status) ? null : decisions,
				})),
		);
	});
	// Historical pre-upload row alongside a complete newer upload in a fresh checkout.
	forget();
	stubEnv("FAKE_REPLY", PASS);
	const historicalRun = await run();
	expect(historicalRun.code, historicalRun.stderr).toBe(0);
	expect(historicalRun.stdout).toContain("decision list incomplete");
	expect(historicalRun.stdout).toContain(
		`historical pre-upload review(s) without recorded decisions: ${legacyHead} (${legacyStatus})`,
	);
	expect(historicalRun.stdout).not.toContain("missing verified upload");
	// Only Codex read the later head. Both seats flagged the earlier decision.
	expect(historicalRun.stdout).toContain("pick,second src/lib.ts:1 Legacy");
	expect(historicalRun.stdout).toContain("- pick src/lib.ts:1 Current");
	expect(writes.statuses.at(-1)?.description).toBe("Review: passed, decisions");
	// Both a historical pre-upload hold and a missing/unflushed hold in the same pass.
	forget();
	missing.add(currentStatus);
	const bothRun = await run();
	expect(bothRun.code, bothRun.stderr).toBe(0);
	expect(bothRun.stdout).toContain(
		`historical pre-upload review(s) without recorded decisions: ${legacyHead} (${legacyStatus})`,
	);
	expect(bothRun.stdout).toContain(`missing verified upload(s): ${currentHead} (${currentStatus})`);
	expect(writes.statuses.at(-1)?.description).toBe("Review: passed, decisions");
});

fakes("a maintainer can release only named missing uploads with an attested reason", async () => {
	const { repo } = setup();
	const writes = onGitHub(repo, [{ number: 7, body: "## Models\n\n- Size: M\n" }]);
	writes.permissions.acme = "write";
	const run = (...args: string[]) => questFrom(undefined, "--root", repo, "review", ...args);
	stubEnv(
		"FAKE_REPLY",
		JSON.stringify({
			...JSON.parse(PASS),
			decisions: [{ file: "src/lib.ts", line: 1, title: "Choose", body: "Pick." }],
		}),
	);
	expect((await run()).code).toBe(0);
	const status = writes.posts.at(-1)!.runs[0]!.status!;
	const release = (...args: string[]) => run("--accept", "release reason", "--release-missing-upload", status, ...args);
	const forget = () => rmSync(join(repo, ".git", "quest", "review"), { recursive: true, force: true });
	expect((await release()).stderr).toContain("--accept needs the user's explicit pick");
	stubEnv("QUEST_USER_ASKED", "1");
	expect((await release()).stderr).toContain(status);
	forget();
	expect((await release()).stderr).toContain("no round reviewed");
	write(repo, "src/lib.ts", "export const v = 2;\n");
	git(repo, "commit", "-qam", "second");
	const github = globalThis.fetch;
	let mode: "missing" | "historical" | "late" | "outage" = "missing";
	const comments: string[] = [];
	stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
		if (new URL(input).pathname === "/repos/acme/widget/issues/7/comments") {
			if (init?.method !== "POST") return Response.json([]);
			comments.push(JSON.parse(String(init.body)).body);
			return Response.json({}, { status: 201 });
		}
		if (new URL(input).pathname !== "/ingest/review-decisions") return github(input, init);
		if (mode === "outage") return busy(404);
		return Response.json(
			writes.posts
				.flatMap((post) => post.runs)
				.filter((r) => mode !== "missing" || r.status !== status)
				.map(({ head, status: id, decisions, coveredStatuses }) => ({
					head,
					status: id,
					decisions: mode === "historical" && id === status ? null : decisions,
					coveredStatuses: coveredStatuses ?? [],
				})),
		);
	});
	stubEnv("FAKE_REPLY", PASS);
	expect((await run()).stdout).toContain("missing verified upload");
	mode = "outage";
	expect((await release()).code).toBe(1);
	mode = "historical";
	expect((await release()).stderr).toContain("historical");
	mode = "missing";
	expect((await release("--release-missing-upload", status)).code).toBe(2);
	expect((await release("--release-missing-upload", "unknown")).stderr).toContain("unknown");
	expect(writes.statuses).toHaveLength(2);
	const source = git(repo, "rev-parse", "HEAD");
	moveBase(repo, (dir) => write(dir, "notes.md", "updated\n"));
	git(repo, "merge", "-q", "--no-edit", "origin/main");
	expect((await run()).stdout).toContain("missing verified upload");
	const released = await release();
	expect(released.code, released.stderr).toBe(0);
	expect(released.stdout).toContain("next done");
	const accepted = writes.posts.at(-1)!.runs[0]!;
	expect(accepted).toMatchObject({
		head: git(repo, "rev-parse", "HEAD"),
		outcome: "findings accepted",
		decisions: [],
		coveredStatuses: [status],
	});
	expect(writes.statuses.at(-1)?.description).toBe("Review: findings accepted, decisions");
	expect(comments).toHaveLength(1);
	expect(comments[0]).toContain("release reason");
	expect(comments[0]).toContain(status);
	expect(comments[0]).toContain(accepted.status!);
	expect(accepted).toMatchObject({ carried: { from: source }, rounds: [] });
	const original = writes.posts.at(-1)!.runs[1]!;
	expect(original.head).toBe(source);
	expect(original.rounds).toHaveLength(2);
	expect((await release()).stderr).toContain(status);
	expect((await run()).stdout).toContain("next done");
	forget();
	expect((await run()).stdout).toContain("next done");
	mode = "late";
	expect((await run()).stdout).toContain("pick,second src/lib.ts:1 Choose");
	forget();
	expect((await run()).stdout).toContain("pick,second src/lib.ts:1 Choose");
});

/** PR 7 flags a decision, then PR 8 reuses its branch from a fresh checkout. `lookup` changes what the reads answer. */
async function reusedBranch() {
	const { repo } = setup();
	const pull: FakePull = { number: 7, body: "## Models\n\n- Size: M\n" };
	const writes = onGitHub(repo, [pull]);
	writes.permissions.acme = "write";
	const run = (...args: string[]) => questFrom(undefined, "--root", repo, "review", ...args);
	const forget = () => rmSync(join(repo, ".git", "quest", "review"), { recursive: true, force: true });
	stubEnv(
		"FAKE_REPLY",
		JSON.stringify({
			...JSON.parse(PASS),
			decisions: [{ file: "src/lib.ts", line: 1, title: "Inherited", body: "Choose." }],
		}),
	);
	expect((await run()).code).toBe(0);
	const status = writes.posts[0]!.runs[0]!.status!;
	const head = git(repo, "rev-parse", "HEAD");
	const landing = "a".repeat(40);
	const lookup = {
		recording: "merged" as "merged" | "queued" | "open" | "closed" | "unreadable",
		outage: false,
		row: (row: Record<string, unknown>): Record<string, unknown> | null => row,
	};
	const github = globalThis.fetch;
	stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
		const url = new URL(input);
		if (url.pathname === "/ingest/review-decisions") {
			if (lookup.outage) return busy(404);
			const statuses = url.searchParams.get("statuses")!.split(",");
			return Response.json(
				writes.posts
					.flatMap((post) => post.runs)
					.filter(
						(r) => r.status && (r.number === Number(url.searchParams.get("number")) || statuses.includes(r.status)),
					)
					.map(({ number, head, status, decisions, coveredStatuses }) =>
						lookup.row({
							number,
							head,
							status,
							decisions: decisions ?? null,
							coveredStatuses: coveredStatuses ?? [],
						}),
					)
					.filter((row) => row !== null),
			);
		}
		const { query, variables } = url.pathname === "/graphql" ? JSON.parse(String(init?.body)) : {};
		if (variables?.number !== 7 && !query?.includes("query LandingBase(")) return github(input, init);
		const result = (repository: object) => Response.json({ data: { repository } });
		if (query.includes("query ReviewPull(")) {
			if (lookup.recording === "unreadable") return busy(404);
			return result({
				nameWithOwner: "acme/widget",
				pullRequest: {
					number: 7,
					state: { merged: "MERGED", open: "OPEN", queued: "CLOSED", closed: "CLOSED" }[lookup.recording],
					headRefOid: head,
					baseRefName: "main",
					mergeCommit: lookup.recording === "merged" ? { oid: landing } : null,
				},
			});
		}
		if (query.includes("query LandingComments(")) {
			const nodes =
				lookup.recording === "queued"
					? [
							{
								body: landedComment("main", landing, head, "https://example.test"),
								lastEditedAt: null,
								author: { __typename: "Bot", login: "kixel-quest" },
							},
						]
					: [];
			return result({ pullRequest: { comments: { nodes, pageInfo: { hasNextPage: false } } } });
		}
		if (query.includes("query LandingBase("))
			return result({ ref: { compare: { status: "BEHIND", headTarget: { oid: landing } } } });
		return github(input, init);
	});
	forget();
	pull.number = 8;
	stubEnv("FAKE_REPLY", PASS);
	return { run, forget, writes, lookup, status, head, last: () => writes.statuses.at(-1)?.description };
}

fakes("a reused branch settles decisions its landed PR recorded, however it landed", async () => {
	const { run, forget, writes, lookup, last } = await reusedBranch();
	for (const recording of ["merged", "queued"] as const) {
		lookup.recording = recording;
		forget();
		// Twice, since a later pass from the same checkout walks the same inherited status again.
		for (let pass = 0; pass < 2; pass++) {
			const result = await run();
			expect(result.code, result.stderr).toBe(0);
			expect(result.stdout).toContain("next done");
			expect(result.stdout).not.toContain("Inherited");
			expect(last()).toBe("Review: passed");
			expect(writes.posts.at(-1)?.runs[0] ?? {}).not.toHaveProperty("coveredStatuses");
		}
	}
	// The landed PR settles even a review from before decisions were uploaded.
	lookup.row = (row) => ({ ...row, decisions: null });
	forget();
	expect((await run()).stdout).toContain("next done");
	expect(last()).toBe("Review: passed");
});

fakes("an empty hold from a failed lookup clears once its landed PR settles, in any checkout", async () => {
	for (const fresh of [false, true]) {
		const { run, forget, writes, lookup, last } = await reusedBranch();
		lookup.outage = true;
		expect((await run()).stdout).toContain("decision list incomplete");
		expect(last()).toBe("Review: passed, decisions");
		expect(writes.posts.at(-1)!.runs[0]).toMatchObject({ number: 8, decisions: [] });
		lookup.outage = false;
		if (fresh) forget();
		const result = await run();
		expect(result.stdout, result.stderr).toContain("next done");
		expect(last()).toBe("Review: passed");
	}
});

fakes("a reused branch recovers decisions from a PR that did not land", async () => {
	const { run, forget, writes, lookup, last } = await reusedBranch();
	for (const recording of ["open", "closed"] as const) {
		lookup.recording = recording;
		forget();
		const result = await run();
		expect(result.code, result.stderr).toBe(0);
		expect(result.stdout).toContain("pick,second src/lib.ts:1 Inherited");
		expect(last()).toBe("Review: passed, decisions");
		expect(writes.posts.at(-1)!.runs[0]!.decisions).toHaveLength(1);
	}
});

fakes("a reused branch keeps a hold no landed PR verifiably recorded", async () => {
	const { run, forget, lookup, status, head, last } = await reusedBranch();
	const row = lookup.row;
	const held = async (cause: string) => {
		forget();
		const result = await run();
		expect(result.code, result.stderr).toBe(0);
		expect(result.stdout).toContain(`decision list incomplete`);
		expect(result.stdout).toContain(`${cause} verified upload(s): ${head} (${status})`);
		expect(last()).toBe("Review: passed, decisions");
		return result;
	};
	lookup.row = (each) => (each.status === status ? null : each);
	await held("missing");
	lookup.row = (each) => (each.status === status ? { ...each, head: "b".repeat(40) } : each);
	await held("missing");
	lookup.row = row;
	lookup.recording = "unreadable";
	expect((await held("unreadable")).stderr).toContain(`cannot tell whether PR #7, which recorded ${status}, landed`);
	// Those passes left only empty holds, so the landing clears them all.
	lookup.recording = "merged";
	forget();
	expect((await run()).stdout).toContain("next done");
	expect(last()).toBe("Review: passed");
});
