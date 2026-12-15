// `quest review` sends a post Kixel Quest refuses for now once more, then fails, keeping its rounds.

import { afterEach, expect, test } from "bun:test";

import { parseReviews } from "../packages/core/src/core";
import { RETRY_DEFAULT_MS, sendReviews } from "../packages/cli/src/review-record";
import { KIXEL, asked, fakes, quest, setup } from "./review-fakes";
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
		if (new URL(input).pathname !== "/ingest/reviews") return github(input, init);
		seen.attempts++;
		const next = refusals.shift();
		return (typeof next === "function" ? next() : next) ?? github(input, init);
	});
	return seen;
}

const SUPERSEDED = "; status superseded: a newer quest review status on ";
const NEXT_SUPERSEDED = "next stop: a newer quest review of this head governs it; run quest status";

const PASS = JSON.stringify({ score: 9, rationale: "Lands.", recommendation: null, findings: [] });

test("a temporary refusal waits its Retry-After, once, and fails past it or past the limit", async () => {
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
	await expect(sendReviews(KIXEL, "secret", deps, upload)).rejects.toThrow("answered HTTP 503: Try later.");
	expect(slept).toEqual([30_000, RETRY_DEFAULT_MS]);

	// A wait past the limit, as an HTTP date names it too, is not taken in the run.
	answers.push(busy(429, new Date(Date.UTC(2026, 10, 30, 0, 5)).toUTCString()));
	await expect(sendReviews(KIXEL, "secret", deps, upload)).rejects.toThrow("answered HTTP 429: Try later.");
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
});

fakes("a 403 fails at once", async () => {
	const s = setup();
	onGitHub(s.repo, [{ number: 7, body: "" }]);
	const seen = refusing([new Response('{"error":"No."}', { status: 403 })]);
	const result = await quest("--root", s.repo, "review");
	expect(result.code).toBe(1);
	expect(seen.attempts).toBe(1);
	expect(result.stderr).toContain(`recording it failed: ${KIXEL}/ingest/reviews answered HTTP 403: No.`);
});

fakes("a passing run refused past its retry fails, and a rerun on its head posts its kept round", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", PASS);
	const seen = refusing([busy(503), busy(503)]);
	const first = await quest("--root", s.repo, "review");
	expect(first.code).toBe(1);
	expect(first.stderr).toContain(`recording it failed: ${KIXEL}/ingest/reviews answered HTTP 503: Try later.`);
	expect(seen.attempts).toBe(2);
	expect(writes.posts).toHaveLength(0);
	expect(writes.statuses.map((status) => status.state)).toEqual(["failure"]);
	expect(writes.statuses[0]!.description).toEndWith(": passed, unrecorded");
	const rerun = await quest("--root", s.repo, "review");
	expect(rerun.code, rerun.stderr).toBe(0);
	expect(rerun.stdout).toContain("no reviewer ran");
	expect(rerun.stdout).toMatch(/\nnext done: /);
	expect(writes.posts).toHaveLength(1);
	expect(writes.statuses.at(-1)!.state).toBe("success");
});

fakes("a passing run finds its status past the first page", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", PASS);
	const github = globalThis.fetch;
	let nextReads = 0;
	stubGlobal("fetch", async (input: URL, init?: RequestInit) => {
		const url = new URL(input);
		if (String(init?.body).includes("query LatestReview(") && nextReads === 0)
			return Response.json({
				data: { repository: { object: { status: { context: { id: "other", targetUrl: "another diff" } } } } },
			});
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
	const accept = () => asked("--root", s.repo, "review", "--accept", "Accepted in the test.");
	const first = await accept();
	expect(first.code).toBe(1);
	expect(first.stdout).toContain("the acceptance was not recorded");
	expect(writes.posts).toHaveLength(1);
	expect(writes.statuses.at(-1)?.state).toBe("failure");
	expect(writes.statuses.at(-1)?.description).toEndWith(": findings accepted, unrecorded");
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
		if (String(init?.body).includes("query LatestReview(") && writes.statuses.length === 2)
			writes.statuses.push({ ...writes.statuses[0]! });
		return github(input, init);
	});
	const accepted = await asked("--root", s.repo, "review", "--accept", "Accepted in the test.");
	expect(accepted.code).toBe(1);
	expect(accepted.stderr).toContain("for the same diff than the one this run set governs it");
	expect(writes.posts).toHaveLength(1);
	expect(writes.statuses.map(({ state }) => state)).toEqual(["failure", "failure", "failure"]);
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

fakes("a pass is set when GitHub's listing lacks the failure just set", async () => {
	const s = setup();
	const writes = onGitHub(s.repo, [{ number: 7, body: "" }]);
	stubEnv("FAKE_REPLY", PASS);
	// A read just after a write can miss it, so this run's own failure never shows in the listing.
	writes.lagging = 1;
	const result = await quest("--root", s.repo, "review");
	expect(result.code, result.stdout + result.stderr).toBe(0);
	expect(result.stdout + result.stderr).not.toContain("governs it");
	expect(writes.posts).toHaveLength(1);
	expect(writes.statuses.map((status) => status.state)).toEqual(["failure", "success"]);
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
			if (new URL(input).pathname === "/ingest/repositories")
				return Response.json({ repositories: writes.served });
			ingested.push(String(input));
			return Response.json({ rows: {} });
		});
		const result = await quest("--root", s.repo, "review");
		expect(result.code).toBe(1);
		expect(result.stderr).toContain(
			`https://visibility.example does not serve acme/widget, so it would store no review of it`,
		);
		expect(ingested).toEqual([]);
		// Checked before the run's failing status, so a refused run leaves the head's status alone.
		expect(writes.statuses).toEqual([]);
	},
);
