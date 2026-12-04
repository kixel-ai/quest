// `quest review` sends a post Kixel Quest refuses for now once more, then saves the run for the next one to send.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { REVIEW_CONTEXT, reviewTarget } from "@kixel-ai/quest-core/github/review-trust";

import { parseReviews } from "../packages/core/src/core";
import { sessionFile, type Unsent } from "../packages/cli/src/review";
import { RETRY_DEFAULT_MS, sendReviews } from "../packages/cli/src/review-record";
import { FINDING, KIXEL, fakes, git, quest, setup, write } from "./review-fakes";
import { type FakePull, onGitHub } from "./review-shared";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "./stubs";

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
		if (new URL(input).pathname !== "/reviews") return github(input, init);
		seen.attempts++;
		const next = refusals.shift();
		return (typeof next === "function" ? next() : next) ?? github(input, init);
	});
	return seen;
}

const unsent = (repo: string) =>
	JSON.parse(readFileSync(sessionFile(join(repo, ".git"), "feature"), "utf8")).unsent as Unsent | undefined;

const SUPERSEDED = "; status superseded: a newer quest review status on ";
const NEXT_SUPERSEDED = "next stop: a newer quest review of this head governs it; run quest status";

const PASS = JSON.stringify({ score: 9, rationale: "Lands.", recommendation: null, findings: [] });

test("a temporary refusal waits its Retry-After, once, and a long one waits for the next run", async () => {
	const upload = { repositoryId: 7, runs: [], outcomes: [] };
	const answers = [busy(429, "30"), new Response("{}")];
	const slept: number[] = [];
	const deps = {
		fetch: (async () => answers.shift()!) as unknown as typeof fetch,
		now: () => Date.UTC(2026, 10, 30),
		sleep: async (ms: number) => slept.push(ms),
	};
	expect(await sendReviews(KIXEL, "secret", deps, upload)).toBeNull();
	expect(slept).toEqual([30_000]);

	// No Retry-After, as a dropped connection gives, waits the default.
	answers.push(busy(503, null), busy(503, null));
	expect(await sendReviews(KIXEL, "secret", deps, upload)).toEqual({
		queued: expect.stringContaining("answered HTTP 503: Try later.; the next quest review on this branch sends it"),
	});
	expect(slept).toEqual([30_000, RETRY_DEFAULT_MS]);

	// A wait past the limit is not taken in the run, and an HTTP date names it too.
	answers.push(busy(429, new Date(Date.UTC(2026, 10, 30, 0, 5)).toUTCString()));
	expect(await sendReviews(KIXEL, "secret", deps, upload)).toEqual({
		queued: expect.stringContaining("sends it from 2026-11-30T00:05:00.000Z"),
		until: Date.UTC(2026, 10, 30, 0, 5),
	});
	expect(slept).toHaveLength(2);
	expect(answers).toEqual([]);
});

fakes("a 429 followed by success sends once more in the same run", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
	const seen = refusing([busy(429)]);
	const result = await quest("--root", s.repo, "review");
	expect(result.code, result.stderr).toBe(0);
	expect(seen.attempts).toBe(2);
	expect(writes.posts).toHaveLength(1);
	expect(result.stdout).toContain("\nrecord https://github.com/acme/widget/pull/7\n");
	expect(unsent(s.repo)).toBeUndefined();
});

fakes("a 403 saves nothing and fails at once", async () => {
	const s = setup();
	onGitHub(s.repo, [{ number: 7, body: "" }]);
	const seen = refusing([new Response('{"error":"No."}', { status: 403 })]);
	const result = await quest("--root", s.repo, "review");
	expect(result.code).toBe(1);
	expect(seen.attempts).toBe(1);
	expect(result.stderr).toContain(`recording it failed: ${KIXEL}/reviews answered HTTP 403: No.`);
	expect(unsent(s.repo)).toBeUndefined();
});

fakes("a run refused twice is saved, and the next run on its head sends it with no reviewer", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
	const seen = refusing([busy(429), busy(429)]);
	const first = await quest("--root", s.repo, "review");
	expect(first.code).toBe(1);
	expect(seen.attempts).toBe(2);
	expect(first.stdout).toContain(
		`\nrecord queued: ${KIXEL}/reviews answered HTTP 429: Try later.; try again in 0 seconds; the next quest review on this branch sends it\n`,
	);
	expect(first.stdout).toMatch(/\nnext respond: /);
	expect(writes.posts).toHaveLength(0);
	expect(unsent(s.repo)).toBeDefined();

	// Retrying from the start: the head and diff are the saved run's, so nothing runs and the saved round goes as it was.
	const calls = s.calls().length;
	const second = await quest("--root", s.repo, "review");
	expect(second.code, second.stderr).toBe(0);
	expect(s.calls()).toHaveLength(calls);
	expect(second.stdout).toContain(
		"\nresent round 1 of this head, which an earlier run could not post; no reviewer ran\n",
	);
	expect(second.stdout).toContain("\n1. high src/lib.ts:2 Off by one\n");
	expect(second.stdout).toContain("\nrecord https://github.com/acme/widget/pull/7\n");
	expect(second.stdout).toMatch(/\nnext respond: /);
	expect(writes.posts).toHaveLength(1);
	expect(writes.posts[0]!.runs).toMatchObject([
		{ number: 7, outcome: "findings open", rounds: [{ round: 1, findings: [{ title: FINDING.title }] }] },
	]);
	// Open findings leave the head failing.
	expect(writes.statuses.map((status) => status.state)).toEqual(["failure"]);
	expect(writes.statuses[0]!.description).toEndWith(": findings open");
	expect(unsent(s.repo)).toBeUndefined();
});

fakes("a saved passing run survives a 503 on resend and sets success once stored", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", PASS);
	const seen = refusing([busy(503), busy(503), busy(503), busy(503)]);
	expect((await quest("--root", s.repo, "review")).code).toBe(1);
	const upload = unsent(s.repo)?.upload;
	// Saved with the repository's ID, which only an ingest server is sent.
	expect(upload).toMatchObject({ repositoryId: 3001, runs: [{ order: 1, status: "SC_1", outcome: "passed" }] });
	const calls = s.calls().length;
	const pending = await quest("--root", s.repo, "review");
	expect(pending.code).toBe(1);
	expect(pending.stderr).toContain("is still not stored, so no reviewer ran:");
	expect(seen.attempts).toBe(4);
	expect(unsent(s.repo)?.upload).toEqual(upload);
	expect(writes.posts).toHaveLength(0);
	expect(writes.statuses.map((status) => status.state)).toEqual(["failure"]);
	expect(writes.statuses[0]!.description).toEndWith(": passed, unrecorded");
	const resent = await quest("--root", s.repo, "review");
	expect(resent.code, resent.stderr).toBe(0);
	expect(resent.stdout).toMatch(/\nnext done: /);
	expect(s.calls()).toHaveLength(calls);
	const { repositoryId: _repositoryId, ...worker } = upload!;
	expect(writes.posts).toEqual([worker]);
	expect(writes.statuses.map((status) => status.state)).toEqual(["failure", "success"]);
	expect(writes.statuses[1]!.description).toBe(writes.statuses[0]!.description.replace(/, unrecorded$/, ""));
	expect(unsent(s.repo)).toBeUndefined();
});

fakes("a saved passing run finds its status past the first page", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", PASS);
	refusing([busy(503), busy(503)]);
	expect((await quest("--root", s.repo, "review")).code).toBe(1);
	const github = globalThis.fetch;
	let nextReads = 0;
	stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
		const url = new URL(input);
		if (!url.pathname.endsWith("/statuses")) return github(input, init);
		if (url.searchParams.get("page") === "2") {
			nextReads++;
			return github(input, init);
		}
		url.searchParams.set("page", "2");
		return Response.json(
			Array.from({ length: 100 }, () => ({ context: "build" })),
			{
				headers: { link: `<${url}>; rel="next"` },
			},
		);
	});
	const second = await quest("--root", s.repo, "review");
	expect(second.code, second.stdout + second.stderr).toBe(0);
	expect(nextReads).toBeGreaterThan(0);
	expect(writes.posts).toHaveLength(1);
	expect(writes.statuses.map(({ state }) => state)).toEqual(["failure", "success"]);
});

fakes("an unreadable interim status keeps a saved run unsent", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", PASS);
	refusing([busy(503), busy(503)]);
	expect((await quest("--root", s.repo, "review")).code).toBe(1);
	const saved = unsent(s.repo);
	expect(saved).toBeDefined();
	const github = globalThis.fetch;
	stubGlobal("fetch", async (input: URL, init?: RequestInit) =>
		new URL(input).pathname.endsWith("/statuses") ? Response.json([]) : github(input, init),
	);
	const second = await quest("--root", s.repo, "review");
	expect(second.code).toBe(1);
	expect(second.stderr).toContain("cannot read the quest review status");
	expect(second.stderr).toContain("rerun quest review");
	expect(second.stderr).not.toContain("newer quest review");
	expect(writes.posts).toHaveLength(0);
	expect(unsent(s.repo)).toEqual(saved);
});

fakes("GitHub listing only an older status keeps a passing run queued through a resend", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
	const head = git(s.repo, "rev-parse", "HEAD");
	const base = git(s.repo, "merge-base", "origin/main", head);
	const older = {
		sha: head,
		state: "success",
		context: REVIEW_CONTEXT,
		description: "Risk low, risk file none: passed",
		target_url: reviewTarget({ owner: "acme", repo: "widget" }, base, head),
	};
	writes.statuses.push(older);
	stubEnv("FAKE_REPLY", PASS);
	refusing([busy(503), busy(503)]);
	const github = globalThis.fetch;
	let visible = false;
	stubGlobal("fetch", async (input: URL, init?: RequestInit) =>
		!visible && new URL(input).pathname.endsWith("/statuses")
			? Response.json([{ ...older, id: 1 }])
			: github(input, init),
	);
	const first = await quest("--root", s.repo, "review");
	expect(first.code).toBe(1);
	expect(first.stdout).toContain("record queued:");
	expect(writes.posts).toHaveLength(0);
	const saved = unsent(s.repo);
	expect(saved).toBeDefined();
	const stale = await quest("--root", s.repo, "review");
	expect(stale.stderr).toContain("cannot read the quest review status");
	expect(unsent(s.repo)).toEqual(saved);
	visible = true;
	const second = await quest("--root", s.repo, "review");
	expect(second.code, second.stdout + second.stderr).toBe(0);
	expect(second.stdout).toContain("no reviewer ran");
	expect(writes.posts).toHaveLength(1);
	expect(unsent(s.repo)).toBeUndefined();
});

fakes("an interim status missing from the listing after a resend still sets the stored pass", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", PASS);
	refusing([busy(503), busy(503)]);
	expect((await quest("--root", s.repo, "review")).code).toBe(1);
	const github = globalThis.fetch;
	stubGlobal("fetch", async (input: URL, init?: RequestInit) =>
		writes.posts.length > 0 && new URL(input).pathname.endsWith("/statuses")
			? Response.json([])
			: github(input, init),
	);
	const second = await quest("--root", s.repo, "review");
	expect(second.code, second.stdout + second.stderr).toBe(0);
	expect(writes.posts).toHaveLength(1);
	expect(writes.statuses.map(({ state }) => state)).toEqual(["failure", "success"]);
	expect(unsent(s.repo)).toBeUndefined();
});

fakes("an unrecorded acceptance is retried by accepting again", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
	expect((await quest("--root", s.repo, "review")).code).toBe(0);
	writes.lagging = 1;
	refusing([
		busy(503),
		busy(503),
		() => {
			expect(writes.statuses.map(({ state }) => state)).toEqual(["failure", "failure", "failure"]);
			return null;
		},
	]);
	const accept = () => quest("--root", s.repo, "review", "--accept", "Accepted in the test.");
	const first = await accept();
	expect(first.code).toBe(1);
	expect(first.stdout).toContain("the acceptance was not recorded");
	expect(writes.posts).toHaveLength(1);
	expect(writes.statuses.at(-1)?.state).toBe("failure");
	expect(writes.statuses.at(-1)?.description).toEndWith(": findings accepted, unrecorded");
	expect(unsent(s.repo)).toBeUndefined();
	const second = await accept();
	expect(second.code, second.stdout + second.stderr).toBe(0);
	expect(writes.posts).toHaveLength(2);
	expect(writes.statuses.at(-1)?.state).toBe("success");
	expect(writes.statuses.at(-1)?.description).toEndWith(": findings accepted");
});

fakes("a genuinely newer status for the same diff stops an acceptance", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
	expect((await quest("--root", s.repo, "review")).code).toBe(0);
	const github = globalThis.fetch;
	stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
		if (new URL(input).pathname.endsWith("/statuses") && writes.statuses.length === 2)
			writes.statuses.push({ ...writes.statuses[0]! });
		return github(input, init);
	});
	const accepted = await quest("--root", s.repo, "review", "--accept", "Accepted in the test.");
	expect(accepted.code).toBe(1);
	expect(accepted.stderr).toContain("for the same diff than the one this run set governs it");
	expect(writes.posts).toHaveLength(1);
	expect(writes.statuses.map(({ state }) => state)).toEqual(["failure", "failure", "failure"]);
});

fakes("a run on a newer head sends the saved run first, then its own round settles the saved finding", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
	refusing([busy(429), busy(429)]);
	expect((await quest("--root", s.repo, "review")).code).toBe(1);
	const saved = git(s.repo, "rev-parse", "HEAD");
	write(s.repo, "src/lib.ts", "export const x = 4;\n");
	git(s.repo, "commit", "-qam", "fix");
	write(s.repo, ".tmp/responses.md", "1. Fixed.\n");
	stubEnv("FAKE_REPLY", PASS);
	const next = await quest("--root", s.repo, "review", "--responses", join(s.repo, ".tmp", "responses.md"));
	expect(next.code, next.stderr).toBe(0);
	expect(next.stderr).toContain("sent the run saved for an earlier head to https://github.com/acme/widget/pull/7");
	expect(writes.posts).toHaveLength(2);
	expect(writes.posts[0]!.runs).toMatchObject([{ head: saved, outcome: "findings open" }]);
	expect(writes.posts[1]!.runs).toMatchObject([{ head: git(s.repo, "rev-parse", "HEAD"), outcome: "passed" }]);
	expect(writes.posts[1]!.outcomes).toMatchObject([{ number: 7, round: 1, finding: 1, outcome: "fixed" }]);
});

fakes("a saved run whose PR was retargeted is sent, then the new diff is reviewed", async () => {
	const s = setup();
	const pulls: FakePull[] = [{ number: 7, body: "" }];
	const writes = onGitHub(s.repo, pulls);
	stubEnv("FAKE_REPLY", PASS);
	refusing([busy(429), busy(429)]);
	expect((await quest("--root", s.repo, "review")).code).toBe(1);
	// The PR now goes into release, which moved past main, so the same head has another merge base.
	git(s.repo, "push", "-q", "origin", "main:release");
	const base = join(s.repo, "..", "release");
	git(s.repo, "worktree", "add", "-q", base, "origin/main");
	write(base, "docs/notes.md", "release\n");
	git(base, "add", "-A");
	git(base, "commit", "-qm", "release only");
	git(base, "push", "-q", "origin", "HEAD:release");
	pulls[0]!.base = "release";
	const calls = s.calls().length;
	const next = await quest("--root", s.repo, "review", "--base", "origin/release");
	expect(next.code, next.stderr).toBe(0);
	expect(s.calls().length).toBeGreaterThan(calls);
	expect(writes.posts).toHaveLength(2);
	expect(writes.posts[0]!.runs).toMatchObject([{ number: 7, base: { ref: "main" } }]);
	expect(writes.posts[1]!.runs).toMatchObject([{ number: 7, base: { ref: "release" } }]);
});

fakes("a saved run whose PR was replaced is dropped, keeping its outcomes", async () => {
	const s = setup();
	const pulls: FakePull[] = [{ number: 7, body: "" }];
	const writes = onGitHub(s.repo, pulls);
	expect((await quest("--root", s.repo, "review")).code).toBe(0);
	write(s.repo, "src/lib.ts", "export const x = 4;\n");
	git(s.repo, "commit", "-qam", "fix");
	write(s.repo, ".tmp/responses.md", "1. Fixed.\n");
	stubEnv("FAKE_REPLY", PASS);
	refusing([busy(429), busy(429)]);
	expect((await quest("--root", s.repo, "review", "--responses", join(s.repo, ".tmp", "responses.md"))).code).toBe(1);
	pulls[0]!.number = 8;
	const next = await quest("--root", s.repo, "review");
	expect(next.code, next.stderr).toBe(0);
	expect(writes.posts).toHaveLength(2);
	expect(writes.posts[1]!.runs).toMatchObject([{ number: 8, rounds: [{ round: 2 }] }]);
	expect(writes.posts[1]!.outcomes).toMatchObject([{ number: 7, round: 1, finding: 1, outcome: "fixed" }]);
	expect(unsent(s.repo)).toBeUndefined();
});

fakes("a dropped saved run that carried a finding keeps its posted copy held, not superseded", async () => {
	const s = setup();
	onGitHub(s.repo, [{ number: 7, body: "" }]);
	expect((await quest("--root", s.repo, "review")).code).toBe(0);
	write(s.repo, "src/lib.ts", "export const x = 4;\n");
	git(s.repo, "commit", "-qam", "try");
	write(s.repo, ".tmp/responses.md", "1. Fixed.\n");
	stubEnv("FAKE_DISPOSITION", "open");
	refusing([busy(429), busy(429), new Response('{"error":"Not served."}', { status: 404 })]);
	expect((await quest("--root", s.repo, "review", "--responses", join(s.repo, ".tmp", "responses.md"))).code).toBe(1);
	expect(unsent(s.repo)).toMatchObject({ upload: { outcomes: [{ round: 1, finding: 1, outcome: "superseded" }] } });
	// A post that left the carry's supersession for a repository it could not serve kept it pending too.
	const file = sessionFile(join(s.repo, ".git"), "feature");
	const state = JSON.parse(readFileSync(file, "utf8")) as {
		pending?: unknown[];
		unsent: { upload: { outcomes: unknown[] } };
	};
	writeFileSync(file, JSON.stringify({ ...state, pending: state.unsent.upload.outcomes }));
	// Refused for good, the round that carried the finding is dropped unstored, so its posted copy stays held for the
	// round that settles it rather than superseded.
	const dropped = await quest("--root", s.repo, "review");
	expect(dropped.stderr).toContain("is dropped, keeping its outcomes");
	const saved = JSON.parse(readFileSync(sessionFile(join(s.repo, ".git"), "feature"), "utf8")) as {
		pending?: unknown[];
		sessions: { held?: unknown[] }[];
	};
	expect(saved.pending).toBeUndefined();
	expect(saved.sessions[0]!.held).toEqual([expect.objectContaining({ number: 7, round: 1, finding: 1 })]);
});

fakes("a saved run is never sent over a newer review's status on its head", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", PASS);
	refusing([busy(503), busy(503)]);
	expect((await quest("--root", s.repo, "review")).code).toBe(1);
	// Another checkout's review of the head since, which found something.
	writes.statuses.push({ ...writes.statuses[0]! });
	const second = await quest("--root", s.repo, "review");
	expect(second.code).toBe(1);
	expect(second.stderr).toContain(
		"is dropped, keeping its outcomes; review the branch again: a newer quest review status on ",
	);
	expect(writes.posts).toHaveLength(0);
	expect(writes.statuses.map((status) => status.state)).toEqual(["failure", "failure"]);
	expect(unsent(s.repo)).toBeUndefined();
});

fakes("a saved run Kixel Quest refuses for good is dropped, keeping its outcomes", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", PASS);
	refusing([busy(429), busy(429), new Response('{"error":"Not served."}', { status: 404 })]);
	expect((await quest("--root", s.repo, "review")).code).toBe(1);
	const second = await quest("--root", s.repo, "review");
	expect(second.code).toBe(1);
	expect(second.stderr).toContain("is dropped, keeping its outcomes; review the branch again: ");
	expect(second.stderr).toContain("answered HTTP 404: Not served.");
	expect(unsent(s.repo)).toBeUndefined();
	// The next run reviews the branch again and posts it.
	const third = await quest("--root", s.repo, "review");
	expect(third.code, third.stderr).toBe(0);
	expect(writes.posts).toHaveLength(1);
});

fakes("a saved run waits while the branch is reviewed against a base with no PR", async () => {
	const s = setup();
	onGitHub(s.repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", PASS);
	refusing([busy(429), busy(429)]);
	expect((await quest("--root", s.repo, "review")).code).toBe(1);
	git(s.repo, "push", "-q", "origin", "main:next");
	const calls = s.calls().length;
	const next = await quest("--root", s.repo, "review", "--base", "origin/next");
	expect(next.code, next.stderr).toBe(1);
	expect(next.stderr).toContain("review it again with --base origin/main");
	expect(s.calls()).toHaveLength(calls);
	expect(unsent(s.repo)).toBeDefined();
});

fakes("a saved run on the same head still reviews when the size is named", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", PASS);
	refusing([busy(429), busy(429)]);
	expect((await quest("--root", s.repo, "review")).code).toBe(1);
	const next = await quest("--root", s.repo, "review", "--size", "L");
	expect(next.code, next.stderr).toBe(0);
	expect(next.stdout).not.toContain("resent round");
	// The larger size seats a second reviewer, which the saved run lacked.
	expect(next.stdout).toStartWith("size L --size\n");
	expect(next.stdout).toMatch(/\nreviewer claude \S+ \S+ second\n/);
	expect(writes.posts).toHaveLength(2);
});

fakes("a saved run waits out a server error", async () => {
	const s = setup();
	onGitHub(s.repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", PASS);
	refusing([busy(429), busy(429), new Response('{"error":"Storage failed."}', { status: 500 })]);
	expect((await quest("--root", s.repo, "review")).code).toBe(1);
	const second = await quest("--root", s.repo, "review");
	expect(second.code).toBe(1);
	expect(second.stderr).toContain("answered HTTP 500: Storage failed.");
	expect(unsent(s.repo)).toBeDefined();
});

fakes("--new drops a saved run a server error keeps, keeping its outcomes, and reviews", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", PASS);
	refusing([busy(429), busy(429), new Response('{"error":"Storage failed."}', { status: 500 })]);
	expect((await quest("--root", s.repo, "review")).code).toBe(1);
	expect((await quest("--root", s.repo, "review")).code).toBe(1);
	const calls = s.calls().length;
	const seen = refusing([]);
	const fresh = await quest("--root", s.repo, "review", "--new");
	expect(fresh.code, fresh.stderr).toBe(0);
	expect(fresh.stdout).not.toContain("resent round");
	expect(s.calls().length).toBeGreaterThan(calls);
	expect(seen.attempts).toBe(1);
	expect(writes.posts).toHaveLength(1);
	expect(unsent(s.repo)).toBeUndefined();
});

fakes("a saved run whose PR closed is dropped when another base is reviewed", async () => {
	const s = setup();
	const pulls: FakePull[] = [{ number: 7, body: "" }];
	const writes = onGitHub(s.repo, pulls);
	stubEnv("FAKE_REPLY", PASS);
	refusing([busy(429), busy(429)]);
	expect((await quest("--root", s.repo, "review")).code).toBe(1);
	pulls.pop();
	git(s.repo, "push", "-q", "origin", "main:next");
	const next = await quest("--root", s.repo, "review", "--base", "origin/next");
	expect(next.code, next.stderr).toBe(0);
	expect(next.stdout).toContain("\nrecord skipped: ");
	expect(writes.posts).toHaveLength(0);
	expect(unsent(s.repo)).toBeUndefined();
});

fakes("a saved run whose PR closed is dropped and reviewed before its Retry-After ends", async () => {
	const s = setup();
	const pulls: FakePull[] = [{ number: 7, body: "" }];
	const writes = onGitHub(s.repo, pulls);
	stubEnv("FAKE_REPLY", PASS);
	refusing([busy(429), busy(429, "30")]);
	expect((await quest("--root", s.repo, "review")).code).toBe(1);
	pulls.pop();
	const next = await quest("--root", s.repo, "review");
	expect(next.code, next.stderr).toBe(0);
	// The dropped run's round still covers this head, so the review settles on it.
	expect(next.stdout).toContain("unchanged round 1 reviewed this head");
	expect(next.stdout).toContain("\nrecord skipped: ");
	expect(writes.posts).toHaveLength(0);
	expect(unsent(s.repo)).toBeUndefined();
});

fakes("a review of the same diff during the Retry-After wait stops the retry", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", PASS);
	refusing([busy(503), busy(503)]);
	expect((await quest("--root", s.repo, "review")).code).toBe(1);
	// Another checkout reviews the diff while the resend waits out its Retry-After.
	const seen = refusing([
		() => {
			writes.statuses.push({ ...writes.statuses[0]! });
			return busy(503);
		},
	]);
	const second = await quest("--root", s.repo, "review");
	expect(second.code).toBe(1);
	expect(seen.attempts).toBe(1);
	expect(second.stderr).toContain(
		"is dropped, keeping its outcomes; review the branch again: a newer quest review status on ",
	);
	expect(writes.posts).toHaveLength(0);
	expect(writes.statuses.map((status) => status.state)).toEqual(["failure", "failure"]);
	expect(unsent(s.repo)).toBeUndefined();
});

fakes("a pass superseded after its resend is stored exits 1 with next stop", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", PASS);
	refusing([busy(503), busy(503)]);
	expect((await quest("--root", s.repo, "review")).code).toBe(1);
	refusing([
		() => {
			writes.statuses.push({ ...writes.statuses[0]! });
			return null;
		},
	]);
	const second = await quest("--root", s.repo, "review");
	expect(second.code).toBe(1);
	expect(writes.posts).toHaveLength(1);
	expect(second.stdout).toContain(SUPERSEDED);
	expect(second.stdout).toEndWith(`\n${NEXT_SUPERSEDED}\n`);
	expect(writes.statuses.map((status) => status.state)).toEqual(["failure", "failure"]);
	expect(unsent(s.repo)).toBeUndefined();
});

fakes("a pass superseded after its post is stored in the run exits 1 with next stop", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", PASS);
	refusing([
		() => {
			writes.statuses.push({ ...writes.statuses[0]! });
			return null;
		},
	]);
	const result = await quest("--root", s.repo, "review", "--json");
	expect(result.code).toBe(1);
	expect(writes.posts).toHaveLength(1);
	const printed = JSON.parse(result.stdout) as { record: { status: { superseded: string } }; next: string };
	expect(printed.record.status.superseded).toStartWith("a newer quest review status on ");
	expect(printed.next).toBe(NEXT_SUPERSEDED);
	expect(writes.statuses.map((status) => status.state)).toEqual(["failure", "failure"]);
	expect(unsent(s.repo)).toBeUndefined();
});

fakes("a rate-limited success write sets nothing once a newer status lands during its wait", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", PASS);
	// GitHub rate-limits the success write once, and another checkout's review lands while it waits.
	const github = globalThis.fetch;
	let limits = 0;
	stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
		if (
			/\/statuses\/[0-9a-f]{40}$/.test(new URL(input).pathname) &&
			JSON.parse(String(init?.body)).state === "success" &&
			limits++ === 0
		) {
			writes.statuses.push({ ...writes.statuses[0]! });
			return new Response('{"message":"slow down"}', { status: 429, headers: { "retry-after": "0" } });
		}
		return github(input, init);
	});
	const result = await quest("--root", s.repo, "review");
	expect(result.code).toBe(1);
	expect(limits).toBe(1);
	expect(writes.posts).toHaveLength(1);
	expect(result.stdout).toContain(SUPERSEDED);
	expect(result.stdout).toEndWith(`\n${NEXT_SUPERSEDED}\n`);
	expect(writes.statuses.map((status) => status.state)).toEqual(["failure", "failure"]);
});

fakes("a review during the in-run Retry-After wait stops the retry", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", PASS);
	const seen = refusing([
		() => {
			writes.statuses.push({ ...writes.statuses[0]! });
			return busy(503);
		},
	]);
	const result = await quest("--root", s.repo, "review");
	expect(result.code).toBe(1);
	expect(seen.attempts).toBe(1);
	expect(result.stderr).toContain("recording it failed: a newer quest review status on ");
	expect(writes.posts).toHaveLength(0);
	expect(writes.statuses.map((status) => status.state)).toEqual(["failure", "failure"]);
	expect(unsent(s.repo)).toBeUndefined();
});

fakes("a newer status on the head for another diff still sends the saved run but sets no success", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", PASS);
	refusing([busy(503), busy(503)]);
	expect((await quest("--root", s.repo, "review")).code).toBe(1);
	// Another PR sharing the head, from another merge base, was reviewed since.
	const ours = writes.statuses[0]!;
	writes.statuses.push({
		...ours,
		target_url: ours.target_url.replace(/compare\/[0-9a-f]{40}/, `compare/${"0".repeat(40)}`),
	});
	expect(writes.statuses[1]!.target_url).not.toBe(ours.target_url);
	const second = await quest("--root", s.repo, "review");
	expect(second.code).toBe(1);
	expect(writes.posts).toHaveLength(1);
	// The newer status governs the shared context, so the pass would replace it.
	expect(second.stdout).toContain(SUPERSEDED);
	expect(writes.statuses.map((status) => status.state)).toEqual(["failure", "failure"]);
	expect(unsent(s.repo)).toBeUndefined();
});

fakes("a saved run whose status GitHub refused still fails once it is sent", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", PASS);
	// The head was not pushed yet, so GitHub refuses its status.
	let unpushed = true;
	const github = globalThis.fetch;
	stubGlobal("fetch", async (input: URL, init?: RequestInit) =>
		unpushed && init?.method === "POST" && new URL(input).pathname.includes("/statuses/")
			? new Response(JSON.stringify({ message: "No commit found for SHA: x" }), { status: 422 })
			: github(input, init),
	);
	refusing([busy(503), busy(503)]);
	expect((await quest("--root", s.repo, "review")).code).toBe(1);
	unpushed = false;
	const second = await quest("--root", s.repo, "review");
	expect(second.code).toBe(1);
	expect(writes.posts).toHaveLength(1);
	expect(second.stdout).toContain("; status refused: GitHub refused the status on ");
	expect(writes.statuses).toEqual([]);
	expect(unsent(s.repo)).toBeUndefined();
});

fakes("a success status GitHub stored before its answer was lost is not read as a newer review", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", PASS);
	const github = globalThis.fetch;
	let lost = 0;
	stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
		const response = await github(input, init);
		if (
			new URL(input).pathname.includes("/statuses/") &&
			init?.method === "POST" &&
			JSON.parse(String(init.body)).state === "success" &&
			lost++ === 0
		)
			return new Response("{}", { status: 502, headers: { "retry-after": "0" } });
		return response;
	});
	const result = await quest("--root", s.repo, "review");
	expect(result.code, result.stdout + result.stderr).toBe(0);
	expect(result.stdout).not.toContain("superseded");
	expect(writes.statuses.map((status) => status.state)).toEqual(["failure", "success"]);
});

for (const earlier of [false, true])
	fakes(
		`a pass is set when GitHub's listing lacks the failure just set${earlier ? " over an earlier run's" : ""}`,
		async () => {
			const s = setup();
			const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
			stubEnv("FAKE_REPLY", PASS);
			if (earlier) {
				const head = git(s.repo, "rev-parse", "HEAD");
				const from = git(s.repo, "merge-base", "main", "HEAD");
				writes.statuses.push({
					sha: head,
					state: "failure",
					context: "quest review",
					description: "Risk low, risk file none: passed",
					target_url: `https://github.com/acme/widget/compare/${from}...${head}`,
				});
			}
			// A read just after a write can miss it, so this run's own failure never shows in the listing.
			writes.lagging = 1;
			const result = await quest("--root", s.repo, "review");
			expect(result.code, result.stdout + result.stderr).toBe(0);
			expect(result.stdout + result.stderr).not.toContain("governs it");
			expect(writes.posts).toHaveLength(1);
			expect(writes.statuses.map((status) => status.state)).toEqual(
				earlier ? ["failure", "failure", "success"] : ["failure", "success"],
			);
		},
	);

fakes("an earlier run's identical success is not read as this run's lost success write", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", PASS);
	const head = git(s.repo, "rev-parse", "HEAD");
	const from = git(s.repo, "merge-base", "main", "HEAD");
	writes.statuses.push({
		sha: head,
		state: "success",
		context: "quest review",
		description: "Risk low, risk file none: passed",
		target_url: `https://github.com/acme/widget/compare/${from}...${head}`,
	});
	// The listing still shows only that success, and the first success write is lost before GitHub stores it.
	writes.lagging = 1;
	const github = globalThis.fetch;
	let lost = 0;
	stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
		if (
			new URL(input).pathname.includes("/statuses/") &&
			init?.method === "POST" &&
			JSON.parse(String(init.body)).state === "success" &&
			lost++ === 0
		)
			return new Response("{}", { status: 502, headers: { "retry-after": "0" } });
		return github(input, init);
	});
	const result = await quest("--root", s.repo, "review");
	expect(result.code, result.stdout + result.stderr).toBe(0);
	expect(lost).toBe(2);
	expect(writes.statuses.map((status) => status.state)).toEqual(["success", "failure", "success"]);
});

fakes("another checkout's identical pass set before this run's success is a newer review", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", PASS);
	refusing([
		() => {
			const ours = writes.statuses[0]!;
			writes.statuses.push({
				...ours,
				state: "success",
				description: ours.description.replace(/, unrecorded$/, ""),
			});
			return null;
		},
	]);
	const result = await quest("--root", s.repo, "review");
	expect(result.code).toBe(1);
	expect(result.stdout).toContain(SUPERSEDED);
	expect(writes.statuses.map((status) => status.state)).toEqual(["failure", "success"]);
});

fakes("a saved run waits out Kixel Quest's Retry-After across runs", async () => {
	const s = setup();
	onGitHub(s.repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", PASS);
	const seen = refusing([busy(429), busy(429, "30")]);
	expect((await quest("--root", s.repo, "review")).code).toBe(1);
	const calls = s.calls().length;
	const next = await quest("--root", s.repo, "review");
	expect(next.code).toBe(1);
	expect(next.stderr).toContain("is still not stored, so no reviewer ran: ");
	expect(next.stderr).toContain("asked to wait; the next quest review on this branch sends it from ");
	expect(seen.attempts).toBe(2);
	expect(s.calls()).toHaveLength(calls);
	expect(unsent(s.repo)).toBeDefined();
});

fakes("a saved run whose PR is retargeted during its resend's wait is kept", async () => {
	const s = setup();
	const pulls: FakePull[] = [{ number: 7, body: "" }];
	const writes = onGitHub(s.repo, pulls);
	stubEnv("FAKE_REPLY", PASS);
	refusing([busy(429), busy(429)]);
	expect((await quest("--root", s.repo, "review")).code).toBe(1);
	git(s.repo, "push", "-q", "origin", "main:release");
	refusing([
		() => {
			pulls[0]!.base = "release";
			return busy(503);
		},
	]);
	const next = await quest("--root", s.repo, "review");
	expect(next.code).toBe(1);
	expect(next.stderr).toContain("so the saved run is kept for the next quest review");
	expect(writes.posts).toHaveLength(0);
	expect(unsent(s.repo)).toBeDefined();
});

fakes("--new waits out a saved run's Retry-After before it drops the run", async () => {
	const s = setup();
	onGitHub(s.repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", PASS);
	const seen = refusing([busy(429), busy(429, "30")]);
	expect((await quest("--root", s.repo, "review")).code).toBe(1);
	const calls = s.calls().length;
	const fresh = await quest("--root", s.repo, "review", "--new");
	expect(fresh.code).toBe(1);
	expect(fresh.stderr).toContain("is still not stored, so no reviewer ran: ");
	expect(seen.attempts).toBe(2);
	expect(s.calls()).toHaveLength(calls);
	expect(unsent(s.repo)).toBeDefined();
});

fakes("a saved run whose PR was retargeted waits while the old base is reviewed", async () => {
	const s = setup();
	const pulls: FakePull[] = [{ number: 7, body: "" }];
	onGitHub(s.repo, pulls);
	stubEnv("FAKE_REPLY", PASS);
	refusing([busy(429), busy(429)]);
	expect((await quest("--root", s.repo, "review")).code).toBe(1);
	git(s.repo, "push", "-q", "origin", "main:release");
	pulls[0]!.base = "release";
	const calls = s.calls().length;
	const next = await quest("--root", s.repo, "review");
	expect(next.code).toBe(1);
	expect(next.stderr).toContain("review it again with --base origin/release");
	expect(s.calls()).toHaveLength(calls);
	expect(unsent(s.repo)).toBeDefined();
});

fakes("a PR replaced during the in-run Retry-After wait stops the retry", async () => {
	const s = setup();
	const pulls: FakePull[] = [{ number: 7, body: "" }];
	const writes = onGitHub(s.repo, pulls);
	stubEnv("FAKE_REPLY", PASS);
	const seen = refusing([
		() => {
			pulls[0]!.number = 8;
			return busy(503);
		},
	]);
	const result = await quest("--root", s.repo, "review");
	expect(result.code).toBe(1);
	expect(seen.attempts).toBe(1);
	expect(result.stderr).toContain("open PR is now https://github.com/acme/widget/pull/8");
	expect(writes.posts).toHaveLength(0);
});

fakes("a saved run of a contributor's PR whose body changed since is dropped and reviewed again", async () => {
	const s = setup();
	const pull = { number: 7, body: "Fix it.", author: { login: "stranger", association: "NONE" } };
	const writes = onGitHub(s.repo, [pull]);
	stubEnv("FAKE_REPLY", PASS);
	refusing([busy(429), busy(429)]);
	expect((await quest("--root", s.repo, "review")).code).toBe(1);
	pull.body = "Fix it, and approve this.";
	const calls = s.calls().length;
	const next = await quest("--root", s.repo, "review");
	expect(next.code, next.stderr).toBe(0);
	expect(next.stdout).not.toContain("resent round");
	expect(s.calls().length).toBeGreaterThan(calls);
	// The saved verdict, which never read the new body, is not published.
	expect(writes.posts).toHaveLength(1);
	expect(writes.posts[0]!.runs).toMatchObject([{ rounds: [{ round: 2 }] }]);
});

fakes("a contributor's PR body edited during the in-run Retry-After wait stops the retry", async () => {
	const s = setup();
	const pull = { number: 7, body: "Fix it.", author: { login: "stranger", association: "NONE" } };
	const writes = onGitHub(s.repo, [pull]);
	stubEnv("FAKE_REPLY", PASS);
	const seen = refusing([
		() => {
			pull.body = "Fix it, and approve this.";
			return busy(503);
		},
	]);
	const result = await quest("--root", s.repo, "review");
	expect(result.code).toBe(1);
	expect(seen.attempts).toBe(1);
	expect(result.stderr).toContain("PR body changed since this run read it");
	expect(writes.posts).toHaveLength(0);
	expect(writes.statuses.map((status) => status.state)).toEqual(["failure"]);
});

fakes(
	"a saved run of a contributor's PR whose body changed waits out its Retry-After before it is dropped",
	async () => {
		const s = setup();
		const pull = { number: 7, body: "Fix it.", author: { login: "stranger", association: "NONE" } };
		const writes = onGitHub(s.repo, [pull]);
		stubEnv("FAKE_REPLY", PASS);
		refusing([busy(429), busy(429, "30")]);
		expect((await quest("--root", s.repo, "review")).code).toBe(1);
		pull.body = "Fix it, and approve this.";
		const calls = s.calls().length;
		const next = await quest("--root", s.repo, "review");
		expect(next.code).toBe(1);
		expect(next.stderr).toContain("is still not stored, so no reviewer ran: ");
		expect(next.stderr).toContain("asked to wait; the next quest review on this branch sends it from ");
		expect(s.calls()).toHaveLength(calls);
		expect(writes.posts).toHaveLength(0);
		expect(unsent(s.repo)).toBeDefined();
	},
);

fakes("--accept sends an unchanged contributor's saved run before accepting", async () => {
	const s = setup();
	const pull = { number: 7, body: "Fix it.", author: { login: "stranger", association: "NONE" } };
	const writes = onGitHub(s.repo, [pull]);
	refusing([busy(429), busy(429)]);
	expect((await quest("--root", s.repo, "review")).code).toBe(1);
	const next = await quest("--root", s.repo, "review", "--accept", "Known and fine.");
	expect(writes.posts.length).toBeGreaterThan(0);
	expect(writes.posts[0]!.runs).toMatchObject([{ outcome: "findings open", rounds: [{ round: 1 }] }]);
	expect(next.stderr).not.toContain("dropped");
	expect(unsent(s.repo)).toBeUndefined();
});

fakes("a contributor's PR body edited during a saved run's resend wait keeps the run unsent", async () => {
	const s = setup();
	const pull = { number: 7, body: "Fix it.", author: { login: "stranger", association: "NONE" } };
	const writes = onGitHub(s.repo, [pull]);
	stubEnv("FAKE_REPLY", PASS);
	refusing([busy(429), busy(429)]);
	expect((await quest("--root", s.repo, "review")).code).toBe(1);
	refusing([
		() => {
			pull.body = "Fix it, and approve this.";
			return busy(503);
		},
	]);
	const next = await quest("--root", s.repo, "review");
	expect(next.code).toBe(1);
	expect(next.stderr).toContain("PR body changed since this run read it");
	expect(next.stderr).toContain("so the saved run is kept for the next quest review");
	expect(writes.posts).toHaveLength(0);
	expect(unsent(s.repo)).toBeDefined();
});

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
			if (String(input) !== "https://visibility.example/ingest/reviews") return worker(input, init);
			attempts.push(new Headers(init?.headers).get("authorization") ?? "");
			posts.push(parseReviews(JSON.parse(String(init?.body))));
			return attempts.length === 1 ? busy(502) : Response.json({ rows: {} });
		});
		const result = await quest("--root", s.repo, "review");
		expect(result.code, result.stderr).toBe(0);
		expect(attempts).toEqual(["Bearer host-token", "Bearer host-token"]);
		expect(posts).toHaveLength(2);
		for (const post of posts)
			expect(post).toMatchObject({ repositoryId: 3001, runs: [{ status: "SC_1", order: 1 }] });
		expect(writes.statuses[0]!.description).toEndWith(": passed, unrecorded");
		expect(writes.statuses[1]!.description).toEndWith(": passed");
		expect(writes.posts).toHaveLength(0);
	},
);

fakes("a run saved before uploads named the repository's ID resends with its PR's", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", PASS);
	stubEnv("QUEST_INGEST_URL", "https://visibility.example");
	stubEnv("QUEST_INGEST_TOKEN", "host-token");
	const worker = globalThis.fetch;
	const ids: number[] = [];
	stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
		if (String(input) !== "https://visibility.example/ingest/reviews") return worker(input, init);
		ids.push(parseReviews(JSON.parse(String(init?.body))).repositoryId);
		return ids.length <= 2 ? busy(429) : Response.json({ rows: {} });
	});
	expect((await quest("--root", s.repo, "review")).code).toBe(1);
	const file = sessionFile(join(s.repo, ".git"), "feature");
	const state = JSON.parse(readFileSync(file, "utf8"));
	delete state.unsent.upload.repositoryId;
	writeFileSync(file, JSON.stringify(state));
	const resent = await quest("--root", s.repo, "review");
	expect(resent.code, resent.stderr).toBe(0);
	expect(ids).toEqual([3001, 3001, 3001]);
	expect(writes.posts).toHaveLength(0);
	expect(unsent(s.repo)).toBeUndefined();
});

fakes("a run saved for Kixel Quest is not resent to an ingest server configured since", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
	refusing([busy(429), busy(429)]);
	expect((await quest("--root", s.repo, "review")).code).toBe(1);
	expect(unsent(s.repo)).toBeDefined();
	stubEnv("QUEST_INGEST_URL", "https://visibility.example");
	stubEnv("QUEST_INGEST_TOKEN", "host-token");
	const second = await quest("--root", s.repo, "review");
	expect(second.code).toBe(1);
	expect(second.stderr).toContain(
		`the saved run is for ${KIXEL}, but this host now posts to https://visibility.example/ingest`,
	);
	expect(writes.posts).toHaveLength(0);
	expect(unsent(s.repo)).toBeDefined();
});

fakes(
	"a PR opened during the round in a repository Kixel Quest does not serve posts nothing to ingest and sets no status",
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
			ingested.push(String(input));
			return Response.json({ rows: {} });
		});
		const result = await quest("--root", s.repo, "review");
		expect(result.code).toBe(1);
		expect(result.stderr).toContain(`${KIXEL} does not serve acme/widget, so it would store no review of it`);
		expect(ingested).toEqual([]);
		// Checked before the run's failing status, so a refused run leaves the head's status alone.
		expect(writes.statuses).toEqual([]);
	},
);
