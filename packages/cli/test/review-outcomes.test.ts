// What an acceptance settles, and the outcomes a refused or failed post leaves for a later one.

import { afterEach, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import { flushReviews } from "../src/review/queue";
import { sessionFile } from "../src/review/state";
import { configureIngest } from "./kixel-fakes";
import {
	accept,
	FINDING,
	fakes,
	git,
	KIXEL,
	quest,
	questFrom,
	reviewed,
	seatTwo,
	setup,
	UNRECORDED,
	write,
} from "./review-fakes";
import { codex, type FakePull, onGitHub } from "./review-shared";

afterEach(() => {
	unstubAllEnvs();
});

fakes("a status GitHub refuses, or a token that cannot push it, leaves the run unrecorded", async () => {
	for (const [status, message, push, line] of [
		[
			422,
			"No commit found for SHA: x",
			true,
			"status refused: GitHub refused the status on HEAD: No commit found for SHA: x; push it, then review it again",
		],
		[
			403,
			"Resource not accessible",
			true,
			"status refused: GitHub refused the status (HTTP 403: Resource not accessible); the token needs write access to acme/widget's commit statuses",
		],
		[404, "Not Found", false, "status skipped: you cannot push to acme/widget, so only a maintainer's round counts"],
	] as const) {
		const s = setup();
		const pull = { number: 14, body: "" };
		const writes = onGitHub(s.repo, [pull]);
		const head = git(s.repo, "rev-parse", "HEAD");
		writes.pushAccess["acme/widget"] = push;
		const fetch = globalThis.fetch;
		stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
			const path = new URL(input).pathname;
			if (path.includes("/statuses/")) return new Response(JSON.stringify({ message }), { status });
			return fetch(input, init);
		});
		try {
			const result = await quest("--root", s.repo, "review");
			expect(result.code, result.stderr).toBe(UNRECORDED);
			expect(result.stdout).toContain(
				`\nrecord https://github.com/acme/widget/pull/14; ${line.replace("HEAD", head)}\n`,
			);
			// The run is posted whatever became of its status; Kixel Quest counts it only from a poster who can push.
			expect(writes.posts).toHaveLength(1);
			expect(pull.body).toBe("");
		} finally {
			unstubAllGlobals();
		}
	}
});

fakes("accepting a head no round reviewed is refused, and runs no reviewer", async () => {
	const s = setup();
	const pull = { number: 14, body: "" };
	onGitHub(s.repo, [pull]);
	try {
		const result = await accept(s.repo, "Fine.");
		expect(result.code).toBe(3);
		expect(result.stderr).toContain(`no round reviewed ${git(s.repo, "rev-parse", "HEAD")}`);
		expect(s.calls()).toEqual([]);
		expect(pull.body).toBe("");
	} finally {
		unstubAllGlobals();
	}
});

fakes("accept refuses another base's rounds and a head with nothing open", async () => {
	const models = "## Models\n\n- Size: S\n- Implementer: Claude Code, claude-opus-5-5, high effort";
	const s = setup();
	const pull: FakePull = { number: 11, body: models, sha: git(s.repo, "rev-parse", "HEAD") };
	const writes = onGitHub(s.repo, [pull]);
	try {
		expect((await quest("--root", s.repo, "review")).code).toBe(0);
		// The same head into another base is another diff, which no round read.
		git(s.repo, "push", "-q", "origin", "refs/remotes/origin/main:refs/heads/release", "HEAD:refs/pull/11/head");
		pull.base = "release";
		const other = await accept(s.repo, "Fine.", "https://github.com/acme/widget/pull/11");
		pull.base = "main";
		expect(other.code, other.stderr).toBe(3);
		expect(other.stderr).toContain("no round reviewed");
		// A round that settles every finding leaves nothing to accept.
		write(s.repo, ".tmp/responses.md", "1. Fixed.\n2. Fixed.\n");
		stubEnv("FAKE_DISPOSITION", "fixed");
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Ready.", findings: [] }));
		const clean = await quest("--root", s.repo, "review", "--responses", join(s.repo, ".tmp", "responses.md"));
		expect(clean.code, clean.stderr).toBe(0);
		const none = await accept(s.repo, "Fine.");
		expect(none.code).toBe(3);
		expect(none.stderr).toContain("there is nothing to accept");
		expect(writes.statuses.map((status) => status.description)).not.toContain("Review: findings accepted");
	} finally {
		unstubAllEnvs();
		unstubAllGlobals();
	}
});

fakes("accepting a named PR takes the rounds read against its base through another remote", async () => {
	const s = setup();
	const head = git(s.repo, "rev-parse", "HEAD");
	const writes = onGitHub(s.repo, [{ number: 11, body: "", sha: head }]);
	try {
		expect((await quest("--root", s.repo, "review", "--base", "origin/main")).code).toBe(0);
		git(s.repo, "push", "-q", "origin", "HEAD:refs/pull/11/head");
		// Sorted before origin, so the PR's base is read through it.
		git(s.repo, "remote", "add", "github", "https://github.com/acme/widget.git");
		const accepted = await accept(s.repo, "Fine.", "https://github.com/acme/widget/pull/11");
		expect(accepted.code, accepted.stderr).toBe(0);
		expect(accepted.stdout).toContain("github/main");
		expect(writes.statuses.at(-1)).toMatchObject({ state: "success" });
	} finally {
		unstubAllEnvs();
		unstubAllGlobals();
	}
});

fakes("accept refuses the findings of a lone harness's level L round", async () => {
	seatTwo();
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 11, body: "" }]);
	const head = git(s.repo, "rev-parse", "HEAD");
	try {
		const lone = await quest("--root", s.repo, "review", "--size", "L", "--harness", "codex", "--json");
		expect(lone.code, lone.stderr).toBe(0);
		const reviewed = JSON.parse(lone.stdout);
		expect(reviewed.level).toBe("L");
		const calls = s.calls().length;
		const accepted = await accept(s.repo, "Fine.");
		expect(accepted.code, accepted.stderr).toBe(3);
		expect(accepted.stderr).toContain("second reviewer");
		expect(s.calls()).toHaveLength(calls);
		expect(reviewed.rounds).toMatchObject([{ reviewer: "codex", head }]);
		expect(writes.statuses.map(({ state }) => state)).toEqual(["failure"]);
	} finally {
		unstubAllGlobals();
	}
});

fakes("findings raised at a resized level are accepted at that level", async () => {
	seatTwo();
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 11, body: "" }]);
	try {
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Ready.", findings: [] }));
		const clean = await quest("--root", s.repo, "review", "--size", "M");
		expect(clean.code, clean.stderr).toBe(0);
		expect(clean.stdout).toContain("\nlevel M\n");
		for (const { stdin } of reviewed(s.calls())) expect(stdin).not.toContain("cannot push to the base");
		// Level XL seats Astra at high, which reviews anew.
		stubEnv("FAKE_REPLY", undefined);
		const resized = await quest("--root", s.repo, "review", "--size", "XL");
		expect(resized.code, resized.stderr).toBe(0);
		expect(resized.stdout).toContain("\nlevel XL\n");
		const accepted = await accept(s.repo, "Fine.");
		expect(accepted.code, accepted.stderr).toBe(0);
		expect(writes.statuses.at(-1)).toMatchObject({ state: "success" });
	} finally {
		unstubAllEnvs();
		unstubAllGlobals();
	}
});

fakes("accept refuses a lower-level ladder round after a lone run raises the level", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 11, body: "" }]);
	try {
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 10, rationale: "Ready.", findings: [] }));
		const picked = await quest("--root", s.repo, "review", "--model", "claude-opus-5-5");
		expect(picked.code, picked.stderr).toBe(0);
		// The lone run keeps the ladder's settled round on the same head.
		stubEnv("FAKE_REPLY", undefined);
		const lone = await quest("--root", s.repo, "review", "--size", "XL", "--harness", "codex");
		expect(lone.code, lone.stderr).toBe(0);
		expect(lone.stdout).toContain("\nlevel XL\n");
		// The pick's M round never reviewed the head at XL, though the lone run raised the level.
		const refused = await accept(s.repo, "Fine.");
		expect(refused.code, refused.stderr).toBe(3);
		expect(refused.stderr).toContain("a head at level XL was last reviewed at level M");
		expect(writes.posts).toHaveLength(2);
	} finally {
		unstubAllGlobals();
	}
});

fakes("a refused upload cannot change a failure or an acceptance", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 14, body: "" }]);
	const github = globalThis.fetch;
	stubGlobal("fetch", async (input: URL, init?: RequestInit) =>
		new URL(input).pathname === "/ingest/reviews" ? new Response("Conflict", { status: 409 }) : github(input, init),
	);
	try {
		const result = await quest("--root", s.repo, "review");
		expect(result.code, result.stderr).toBe(0);
		expect(result.stdout).toContain("findings 1\n");
		const accepted = await accept(s.repo, "Fine.");
		expect(accepted.code, accepted.stderr).toBe(0);
		expect(writes.statuses.map((row) => row.state)).toEqual(["failure", "success"]);
		expect(writes.posts).toHaveLength(0);
	} finally {
		unstubAllGlobals();
	}
});

fakes("a deferral an acceptance could not post goes upstream with the round that carries its finding", async () => {
	seatTwo();
	const s = setup();
	const upstream: FakePull[] = [{ number: 11, body: "" }];
	const own: FakePull[] = [];
	const writes = onGitHub(s.repo, upstream, true, own);
	try {
		const first = await quest("--root", s.repo, "review");
		expect(first.code, first.stderr).toBe(0);
		expect(first.stdout).toContain("record https://github.com/upstream/widget/pull/11\n");
		expect(writes.posts).toHaveLength(1);
		// The work moves to a PR in the fork, which Kixel Quest does not serve.
		upstream.length = 0;
		own.push({ number: 5, body: "" });
		configureIngest(process.env);
		const accepted = await accept(s.repo, "Fine.");
		expect(accepted.code, accepted.stderr).toBe(0);
		expect(accepted.stdout).toContain(
			`record https://github.com/acme/widget/pull/5; post skipped: this host has no ingest configuration\n`,
		);
		expect(writes.posts).toHaveLength(1);
		expect(writes.statuses.at(-1)).toMatchObject({ state: "success" });
		// The branch keeps the deferral the acceptance could not send, for the PR that holds the finding.
		const saved = JSON.parse(readFileSync(sessionFile(join(s.repo, ".git"), "feature"), "utf8")) as {
			pending?: unknown[];
		};
		expect(codex(saved.pending as { harness?: string }[])).toEqual([
			expect.objectContaining({
				repository: "upstream/widget",
				number: 11,
				finding: 1,
				outcome: "deferred",
				reason: "Fine.",
			}),
		]);
		// Back upstream, a carry preserves the deferral.
		configureIngest(process.env, KIXEL);
		own.length = 0;
		upstream.push({ number: 11, body: "" });
		write(s.repo, "src/lib.ts", "export const x = 4;\n");
		git(s.repo, "commit", "-qam", "fix");
		stubEnv("FAKE_DISPOSITION", "open");
		write(s.repo, ".tmp/responses.md", "1. Fixed at src/lib.ts:1.\n");
		const next = await quest("--root", s.repo, "review", "--responses", join(s.repo, ".tmp", "responses.md"));
		expect(next.code, next.stderr).toBe(0);
		expect(writes.posts).toHaveLength(2);
		expect(codex(writes.posts[1]!.outcomes)).toMatchObject([
			{
				repository: "upstream/widget",
				number: 11,
				finding: 1,
				outcome: "deferred",
			},
		]);
	} finally {
		unstubAllGlobals();
	}
});

fakes("a carry on a fork's unposted PR holds the posted copy until an upstream acceptance settles it", async () => {
	seatTwo();
	const s = setup();
	const upstream: FakePull[] = [{ number: 11, body: "" }];
	const own: FakePull[] = [];
	const writes = onGitHub(s.repo, upstream, true, own);
	const responses = join(s.repo, ".tmp", "responses.md");
	write(s.repo, ".tmp/responses.md", "1. Fixed at src/lib.ts:1.\n");
	try {
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 7, rationale: "Needs work.", findings: [FINDING] }));
		const first = await quest("--root", s.repo, "review");
		expect(first.code, first.stderr).toBe(0);
		expect(writes.posts).toHaveLength(1);
		// On the fork's own PR, which Kixel Quest does not serve, the reviewer carries the finding into an unposted round.
		upstream.length = 0;
		own.push({ number: 5, body: "" });
		configureIngest(process.env);
		write(s.repo, "src/lib.ts", "export const x = 3;\n");
		git(s.repo, "commit", "-qam", "try");
		stubEnv("FAKE_REPLY", undefined);
		stubEnv("FAKE_DISPOSITION", "open");
		const carried = await quest("--root", s.repo, "review", "--responses", responses);
		expect(carried.code, carried.stderr).toBe(0);
		expect(writes.posts).toHaveLength(1);
		// Nothing replaced the posted copy, so no supersession waits for it.
		const saved = JSON.parse(readFileSync(sessionFile(join(s.repo, ".git"), "feature"), "utf8")) as {
			pending?: unknown[];
			sessions: { held?: unknown[] }[];
		};
		expect(saved.pending).toBeUndefined();
		expect(saved.sessions[0]!.held).toEqual([
			expect.objectContaining({ repository: "upstream/widget", number: 11, harness: "claude", round: 1, finding: 1 }),
			expect.objectContaining({ repository: "upstream/widget", number: 11, harness: "codex", round: 1, finding: 1 }),
		]);
		// Back upstream, an acceptance stores the carried round, deferring its copy and superseding the one it carries.
		configureIngest(process.env, KIXEL);
		own.length = 0;
		upstream.push({ number: 11, body: "" });
		const accepted = await accept(s.repo, "Fine.");
		expect(accepted.code, accepted.stderr).toBe(0);
		expect(writes.posts).toHaveLength(2);
		// Claude's round holds Codex's finding too.
		const { rounds } = writes.posts[1]!.runs[0]!;
		expect(rounds).toHaveLength(1);
		expect(writes.posts[1]!.runs[0]).toMatchObject({ unneeded: { harness: "codex" } });
		const { harness, session, round } = rounds[0]!;
		expect(writes.posts[1]!.outcomes).toEqual(
			["claude", "codex"].flatMap((raiser, i) => {
				const carriedTo = { harness, session, round, finding: i + 1 };
				return [
					expect.objectContaining({ number: 11, ...carriedTo, outcome: "deferred", reason: "Fine." }),
					expect.objectContaining({
						number: 11,
						harness: raiser,
						round: 1,
						finding: 1,
						outcome: "superseded",
						carriedTo,
					}),
				];
			}),
		);
		const after = JSON.parse(readFileSync(sessionFile(join(s.repo, ".git"), "feature"), "utf8")) as {
			sessions: { held?: unknown[]; posted?: unknown }[];
		};
		expect(after.sessions[0]).toMatchObject({ posted: { repository: "upstream/widget", number: 11 } });
		expect(after.sessions[0]!.held).toBeUndefined();
	} finally {
		unstubAllGlobals();
		unstubAllEnvs();
	}
});

fakes("an acceptance on a fork PR Kixel Quest no longer serves never blocks an upstream post", async () => {
	const s = setup();
	const own: FakePull[] = [{ number: 5, body: "" }];
	const up: FakePull[] = [];
	const writes = onGitHub(s.repo, up, true, own);
	writes.served.push("acme/widget");
	try {
		const first = await quest("--root", s.repo, "review");
		expect(first.code, first.stderr).toBe(0);
		expect(first.stdout).toContain("record https://github.com/acme/widget/pull/5\n");
		expect(writes.posts).toHaveLength(1);
		writes.served.pop();
		const accepted = await accept(s.repo, "Fine.");
		expect(accepted.code, accepted.stderr).toBe(0);
		expect(writes.posts).toHaveLength(1);
		// Once the branch's PR is upstream's, a post there leaves out the outcomes on the unserved fork, which Kixel Quest
		// would refuse the whole upload for, and drops them as it does the fork's own rounds.
		up.push({ number: 11, body: "" });
		write(s.repo, "src/lib.ts", "export const x = 4;\n");
		git(s.repo, "commit", "-qam", "fix");
		write(s.repo, ".tmp/responses.md", "1. Fixed at src/lib.ts:1.\n");
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 9, rationale: "Fixed.", recommendation: null, findings: [] }));
		const upstream = await quest("--root", s.repo, "review", "--responses", join(s.repo, ".tmp", "responses.md"));
		expect(upstream.code, upstream.stderr).toBe(0);
		expect(upstream.stdout).toContain("record https://github.com/upstream/widget/pull/11");
		expect(writes.posts).toHaveLength(2);
		expect(writes.posts[1]!.outcomes.filter((each) => each.repository === "acme/widget")).toEqual([]);
		writes.served.push("acme/widget");
		expect(await flushReviews({ env: process.env, fetch, now: Date.now })).toEqual([]);
		expect(writes.posts).toHaveLength(2);
	} finally {
		unstubAllGlobals();
	}
});

fakes("outcomes ingest refuses alone are dropped while the run posts again without them", async () => {
	const s = setup();
	const own: FakePull[] = [{ number: 5, body: "" }];
	const up: FakePull[] = [];
	const writes = onGitHub(s.repo, up, true, own);
	// Kixel Quest still serves the fork, as the Worker can after the App stops covering it.
	writes.served.push("acme/widget");
	try {
		const first = await quest("--root", s.repo, "review");
		expect(first.code, first.stderr).toBe(0);
		up.push({ number: 11, body: "" });
		write(s.repo, "src/lib.ts", "export const x = 4;\n");
		git(s.repo, "commit", "-qam", "fix");
		write(s.repo, ".tmp/responses.md", "1. Fixed at src/lib.ts:1.\n");
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 9, rationale: "Fixed.", recommendation: null, findings: [] }));
		stubEnv("QUEST_INGEST_URL", "https://visibility.example");
		stubEnv("QUEST_INGEST_TOKEN", "host-token");
		const worker = globalThis.fetch;
		const posts: { outcomes: { repository: string }[] }[] = [];
		stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
			if (String(input) === "https://visibility.example/ingest/repositories") {
				expect(new Headers(init?.headers).get("authorization")).toBe("Bearer host-token");
				return Response.json({ repositories: writes.served });
			}
			if (String(input) !== "https://visibility.example/ingest/reviews") return worker(input, init);
			const post = JSON.parse(String(init?.body)) as (typeof posts)[number];
			posts.push(post);
			const outcomes = post.outcomes.filter((each) => each.repository === "acme/widget");
			return outcomes.length > 0
				? Response.json({ error: "not admitted here", outcomes }, { status: 422 })
				: Response.json({ rows: {} });
		});
		const upstream = await quest("--root", s.repo, "review", "--responses", join(s.repo, ".tmp", "responses.md"));
		expect(upstream.code, upstream.stderr).toBe(0);
		expect(upstream.stdout).toContain("record https://github.com/upstream/widget/pull/11");
		expect(posts).toHaveLength(2);
		const refused = posts[0]!.outcomes;
		expect(refused.length).toBeGreaterThan(0);
		expect(posts[1]!.outcomes).toEqual([]);
		expect(await flushReviews({ env: process.env, fetch, now: Date.now })).toEqual([]);
		expect(posts).toHaveLength(2);
	} finally {
		unstubAllGlobals();
		unstubAllEnvs();
	}
});

fakes("incomplete coverage keeps unknown outcomes queued while the known run posts", async () => {
	seatTwo();
	const s = setup();
	const own: FakePull[] = [{ number: 5, body: "" }];
	const up: FakePull[] = [];
	const writes = onGitHub(s.repo, up, true, own);
	writes.served.push("acme/widget");
	try {
		expect((await quest("--root", s.repo, "review")).code).toBe(0);
		up.push({ number: 11, body: "" });
		write(s.repo, "src/lib.ts", "export const x = 4;\n");
		git(s.repo, "commit", "-qam", "fix");
		write(s.repo, ".tmp/responses.md", "1. Fixed at src/lib.ts:1.\n");
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 9, rationale: "Fixed.", recommendation: null, findings: [] }));
		stubEnv("QUEST_INGEST_URL", "https://visibility.example");
		stubEnv("QUEST_INGEST_TOKEN", "host-token");
		const worker = globalThis.fetch;
		const posts: { runs: unknown[]; outcomes: { repository: string }[] }[] = [];
		let incomplete = true;
		stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
			if (String(input) === "https://visibility.example/ingest/repositories")
				return incomplete
					? Response.json({ repositories: ["upstream/widget"], incomplete: true })
					: Response.json({ repositories: writes.served });
			if (String(input) !== "https://visibility.example/ingest/reviews") return worker(input, init);
			posts.push(JSON.parse(String(init?.body)) as (typeof posts)[number]);
			return Response.json({ rows: {} });
		});
		const upstream = await quest("--root", s.repo, "review", "--responses", join(s.repo, ".tmp", "responses.md"));
		expect(upstream.code, upstream.stderr).toBe(0);
		expect(posts).toHaveLength(1);
		expect(posts[0]!.runs).not.toEqual([]);
		expect(posts[0]!.outcomes).toEqual([]);
		writes.served.push("acme/widget");
		incomplete = false;
		expect(await flushReviews({ env: process.env, fetch, now: Date.now })).toEqual([]);
		expect(posts).toHaveLength(2);
		expect(posts[1]!.outcomes).toHaveLength(2);
		expect(posts[1]!.outcomes.every((outcome) => outcome.repository === "acme/widget")).toBe(true);
	} finally {
		unstubAllGlobals();
		unstubAllEnvs();
	}
});

fakes(
	"the outcomes a failed post settled reach Kixel Quest with the round's repeat, on the PR that holds them",
	async () => {
		seatTwo();
		const s = setup();
		const pulls = [{ number: 11, body: "" }];
		const writes = onGitHub(s.repo, pulls);
		try {
			expect((await quest("--root", s.repo, "review")).code).toBe(0);
			expect(writes.posts).toHaveLength(1);
			write(s.repo, "src/lib.ts", "export const x = 4;\n");
			git(s.repo, "commit", "-qam", "fix");
			write(s.repo, ".tmp/responses.md", "1. Fixed at src/lib.ts:1.\n");
			stubEnv("FAKE_REPLY", JSON.stringify({ score: 9, rationale: "Fixed.", recommendation: null, findings: [] }));
			const github = globalThis.fetch;
			stubGlobal("fetch", async (input: URL, init?: RequestInit) =>
				new URL(input).pathname === "/ingest/reviews"
					? new Response('{"error":"Try later."}', { status: 503, headers: { "retry-after": "0" } })
					: github(input, init),
			);
			const failed = await questFrom(
				undefined,
				"--root",
				s.repo,
				"review",
				"--responses",
				join(s.repo, ".tmp", "responses.md"),
			);
			expect(failed.code, failed.stderr).toBe(0);
			await expect(flushReviews({ env: process.env, fetch, now: Date.now })).rejects.toThrow("HTTP 503");
			stubGlobal("fetch", github);
			const calls = s.calls().length;
			// The PR was replaced since the first round was posted, so the outcome still goes to the one holding it.
			pulls[0]!.number = 12;
			const repeated = await quest("--root", s.repo, "review");
			expect(repeated.code, repeated.stderr).toBe(0);
			expect(s.calls()).toHaveLength(calls);
			expect(writes.posts).toHaveLength(3);
			expect(writes.posts[2]!.runs).toMatchObject([
				{
					number: 12,
					outcome: "passed",
					rounds: [{ harness: "claude", round: 2 }],
					unneeded: { harness: "codex" },
				},
			]);
			expect(codex(writes.posts[1]!.outcomes)).toEqual([
				{
					repository: "acme/widget",
					number: 11,
					harness: "codex",
					session: "thread-1",
					round: 1,
					finding: 1,
					outcome: "fixed",
					reason: "Checked against the head.",
				},
			]);
			expect(writes.statuses.at(-1)).toMatchObject({ state: "success" });
			// Once posted, a further repeat settles nothing again.
			expect((await quest("--root", s.repo, "review")).code).toBe(0);
			expect(writes.posts[2]!.outcomes).toEqual([]);
		} finally {
			unstubAllEnvs();
			unstubAllGlobals();
		}
	},
);

fakes("the outcomes a failed post settled survive --new, which drops the sessions that settled them", async () => {
	seatTwo();
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 11, body: "" }]);
	try {
		expect((await quest("--root", s.repo, "review")).code).toBe(0);
		write(s.repo, "src/lib.ts", "export const x = 4;\n");
		git(s.repo, "commit", "-qam", "fix");
		write(s.repo, ".tmp/responses.md", "1. Fixed at src/lib.ts:1.\n");
		stubEnv("FAKE_REPLY", JSON.stringify({ score: 9, rationale: "Fixed.", recommendation: null, findings: [] }));
		const github = globalThis.fetch;
		stubGlobal("fetch", async (input: URL, init?: RequestInit) =>
			new URL(input).pathname === "/ingest/reviews"
				? new Response('{"error":"Try later."}', { status: 503, headers: { "retry-after": "0" } })
				: github(input, init),
		);
		const failed = await questFrom(
			undefined,
			"--root",
			s.repo,
			"review",
			"--responses",
			join(s.repo, ".tmp", "responses.md"),
		);
		expect(failed.code, failed.stderr).toBe(0);
		await expect(flushReviews({ env: process.env, fetch, now: Date.now })).rejects.toThrow("HTTP 503");
		stubGlobal("fetch", github);
		// --new drops the sessions, but the queued round still holds its outcomes.
		const fresh = await quest("--root", s.repo, "review", "--new");
		expect(fresh.code, fresh.stderr).toBe(0);
		expect(writes.posts).toHaveLength(3);
		expect(codex(writes.posts[1]!.outcomes)).toMatchObject([{ number: 11, round: 1, finding: 1, outcome: "fixed" }]);
	} finally {
		unstubAllEnvs();
		unstubAllGlobals();
	}
});

fakes("accepting a round posted on a since-replaced PR defers its findings on both PRs", async () => {
	seatTwo();
	const s = setup();
	const pulls = [{ number: 11, body: "" }];
	const writes = onGitHub(s.repo, pulls);
	expect((await quest("--root", s.repo, "review")).code).toBe(0);
	pulls[0]!.number = 12;
	const accepted = await accept(s.repo, "Fine.");
	expect(accepted.code, accepted.stderr).toBe(0);
	expect(codex(writes.posts[1]!.outcomes).map(({ number, outcome }) => ({ number, outcome }))).toEqual([
		{ number: 12, outcome: "deferred" },
		{ number: 11, outcome: "deferred" },
	]);
});
