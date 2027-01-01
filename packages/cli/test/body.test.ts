// Sessions editing one PR body at once, in every order a seed gives their reads, writes, and answers.
import { expect, test } from "bun:test";
import { decisions, handedBack, patchPrBody, withoutHandBack } from "@kixel-ai/quest-core/pr-body";
import { GitHub, GitHubReader, type ObjectValue } from "@kixel-ai/quest-github/client";
import { patchBody } from "../src/pr/body";

/** A PR's `userContentEdits` as GitHub lists them, newest first. */
const revisionsOf = (...revisions: { diff: string | null; deletedAt?: string }[]) => ({
	pageInfo: { hasNextPage: false },
	nodes: revisions.map((revision, index) => ({ id: String(revisions.length - index), deletedAt: null, ...revision })),
});

/** A seeded generator of numbers in [0, 1) (mulberry32). */
function random(seed: number): () => number {
	return () => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
	};
}

/** Run `edits` on one body at once, letting GitHub take or answer one request at a time, as `seed` picks. */
async function race(body: string, edits: ((body: string) => string)[], seed: number) {
	const next = random(seed);
	const steps: (() => void)[] = [];
	const step = () => new Promise<void>((resolve) => steps.push(resolve));
	const history = [body];
	let writes = 0;
	const github = new GitHub({
		fetch: (async (input: unknown, init?: RequestInit) => {
			const url = new URL(String(input));
			const method = init?.method ?? "GET";
			const request = init?.body === undefined ? {} : (JSON.parse(String(init.body)) as ObjectValue);
			await step();
			if (url.pathname === "/repos/o/r/pulls/1" && method === "PATCH") {
				writes++;
				history.unshift(String(request.body));
				await step();
				return Response.json({ body: history[0] });
			}
			if (url.pathname === "/graphql") {
				const current = history[0];
				const listed = revisionsOf(...history.slice(0, 20).map((diff) => ({ diff })));
				await step();
				return Response.json({ data: { repository: { pullRequest: { body: current, userContentEdits: listed } } } });
			}
			throw new Error(`unexpected ${method} ${url.pathname}`);
		}) as typeof fetch,
		now: () => 0,
		sleep: async () => undefined,
		token: "token",
		quota: "fail",
		warn: () => undefined,
	});
	let running = edits.length;
	const work = Promise.allSettled(
		edits.map((edit) =>
			patchBody(github, { owner: "o", repo: "r", number: 1 }, edit).finally(() => {
				running--;
			}),
		),
	);
	while (running > 0) {
		// Let every session reach its next request.
		await new Promise((resolve) => setImmediate(resolve));
		steps.splice(Math.floor(next() * steps.length), 1)[0]?.();
	}
	const failed = (await work).filter(({ status }) => status === "rejected").length;
	return { body: history[0]!, writes, failed };
}

const START = "Summary.\n\n## Waiting\n\n- Maintainer: pick one.\n\n## Validation\n\nTests pass.";

const decide = (text: string) => (body: string) =>
	patchPrBody(body, [{ op: "append", section: "Decisions", item: `Agent: ${text}` }]);

test("two sessions editing at once keep both edits, in every order", async () => {
	for (let seed = 0; seed < 100; seed++) {
		const { body, failed } = await race(START, [withoutHandBack, decide("x")], seed);
		expect([seed, failed, handedBack(body)]).toEqual([seed, 0, false]);
		expect(decisions(body).map(({ text }) => text)).toEqual(["x"]);
	}
});

test.each([3, 5])("%i sessions editing at once keep every edit, or one of them fails", async (sessions) => {
	let kept = 0;
	const texts = Array.from({ length: sessions }, (_, i) => String(i));
	for (let seed = 0; seed < 100; seed++) {
		const { body, failed } = await race(START, texts.map(decide), seed);
		const found = decisions(body).map(({ text }) => text);
		if (failed > 0) continue;
		expect([seed, found.sort()]).toEqual([seed, texts]);
		kept++;
	}
	// Three sessions sometimes merge cleanly. With five, the REST history check may conservatively refuse every overlap.
	if (sessions === 3) expect(kept).toBeGreaterThan(0);
	expect(kept).toBeLessThan(100);
});

test("an edit nobody raced is written once, and one already made not at all", async () => {
	const edit = decide("x");
	const once = await race("Hi.", [edit], 0);
	expect(once.writes).toBe(1);
	expect((await race(once.body, [edit], 0)).writes).toBe(0);
});

test("normalizes a null body to an empty body", async () => {
	const requests: string[] = [];
	const github = new GitHub({
		fetch: (async (input, init) => {
			const path = new URL(String(input)).pathname;
			requests.push(`${init?.method ?? "GET"} ${path}`);
			if (JSON.parse(String(init?.body)).query?.includes("BodyTarget"))
				return Response.json({
					data: { repository: { pullRequest: { body: null, userContentEdits: revisionsOf({ diff: null }) } } },
				});
			if (path === "/repos/o/r/pulls/1" && init?.method === "PATCH") return Response.json({ body: null });
			if (path === "/graphql")
				return Response.json({
					data: { repository: { pullRequest: { userContentEdits: revisionsOf({ diff: "Edited" }, { diff: null }) } } },
				});
			throw new Error(`unexpected ${init?.method ?? "GET"} ${path}`);
		}) as typeof fetch,
		now: () => 0,
		sleep: async () => undefined,
		token: "token",
		quota: "fail",
		warn: () => undefined,
	});
	await expect(patchBody(github, { owner: "o", repo: "r", number: 1 }, (body) => `${body}Edited`)).resolves.toBe(
		"Edited",
	);
	expect(requests).toEqual(["POST /graphql", "PATCH /repos/o/r/pulls/1", "POST /graphql"]);
});

test("an App reader supplies the body and edit history while personal REST performs the patch", async () => {
	const requests: { token: string; method: string; path: string }[] = [];
	const personal = new GitHub({
		fetch: (async (input, init) => {
			const url = new URL(String(input));
			requests.push({
				token: String(new Headers(init?.headers).get("Authorization")),
				method: init?.method ?? "GET",
				path: url.pathname,
			});
			if (url.pathname === "/repos/o/r/pulls/1" && init?.method === "GET") return Response.json({ body: "Original." });
			if (url.pathname === "/repos/o/r/pulls/1" && init?.method === "PATCH") return Response.json({ body: "Edited." });
			throw new Error(`unexpected personal ${url.pathname}`);
		}) as typeof fetch,
		now: () => 0,
		sleep: async () => undefined,
		token: "personal",
		quota: "fail",
		warn: () => undefined,
	});
	const app = new GitHubReader({
		fetch: (async (input, init) => {
			const url = new URL(String(input));
			requests.push({
				token: String(new Headers(init?.headers).get("Authorization")),
				method: init?.method ?? "GET",
				path: url.pathname,
			});
			if (JSON.parse(String(init?.body)).query.includes("BodyTarget"))
				return Response.json({
					data: {
						repository: { pullRequest: { body: "Original.", userContentEdits: revisionsOf({ diff: "Original." }) } },
					},
				});
			const body = JSON.parse(String(init?.body));
			if (body.query.includes("BodyEdits"))
				return Response.json({
					data: {
						repository: { pullRequest: { userContentEdits: revisionsOf({ diff: "Edited." }, { diff: "Original." }) } },
					},
				});
			throw new Error(`unexpected App query ${body.query}`);
		}) as typeof fetch,
		now: () => 0,
		sleep: async () => undefined,
		readToken: "app",
		quota: "fail",
		warn: () => undefined,
	});
	await expect(patchBody(personal, { owner: "o", repo: "r", number: 1 }, () => "Edited.", app)).resolves.toBe(
		"Edited.",
	);
	expect(requests).toEqual([
		{ token: "Bearer app", method: "POST", path: "/graphql" },
		{ token: "Bearer personal", method: "PATCH", path: "/repos/o/r/pulls/1" },
		{ token: "Bearer app", method: "POST", path: "/graphql" },
	]);
});

test("an App reader's edit history rejects a concurrent REST body overwrite", async () => {
	const calls: string[] = [];
	const personal = new GitHub({
		fetch: (async (input, init) => {
			calls.push(`${init?.method ?? "GET"} ${new URL(String(input)).pathname}`);
			if (new URL(String(input)).pathname === "/repos/o/r/pulls/1" && init?.method === "PATCH")
				return Response.json({ body: "Edited." });
			throw new Error("unexpected personal request");
		}) as typeof fetch,
		now: () => 0,
		sleep: async () => undefined,
		token: "personal",
		quota: "fail",
		warn: () => undefined,
	});
	const app = new GitHubReader({
		fetch: (async (_input, init) => {
			if (JSON.parse(String(init?.body)).query.includes("BodyTarget"))
				return Response.json({
					data: {
						repository: { pullRequest: { body: "Original.", userContentEdits: revisionsOf({ diff: "Original." }) } },
					},
				});
			return Response.json({
				data: {
					repository: {
						pullRequest: {
							userContentEdits: revisionsOf(
								{ diff: "Edited.\nTheirs." },
								{ diff: "Edited." },
								{ diff: "Other." },
								{ diff: "Original." },
							),
						},
					},
				},
			});
		}) as typeof fetch,
		now: () => 0,
		sleep: async () => undefined,
		readToken: "app",
		quota: "fail",
		warn: () => undefined,
	});
	await expect(patchBody(personal, { owner: "o", repo: "r", number: 1 }, () => "Edited.", app)).rejects.toThrow(
		"several sessions edited the body",
	);
	expect(calls).toEqual(["PATCH /repos/o/r/pulls/1"]);
});

/** A PR whose body reads `body`, and whose edit history then lists the write above `older`. */
function historied(body: string | null, older: Parameters<typeof revisionsOf>, hasNextPage = false, lag = false) {
	/** Newest first. */
	const writes: string[] = [];
	let pending = false;
	const github = new GitHub({
		fetch: (async (input, init) => {
			if (new URL(String(input)).pathname === "/graphql") {
				const listed = revisionsOf(...writes.slice(pending ? 1 : 0).map((diff) => ({ diff })), ...older);
				pending = false;
				listed.pageInfo.hasNextPage = hasNextPage;
				return Response.json({ data: { repository: { pullRequest: { body, userContentEdits: listed } } } });
			}
			if (init?.method === "PATCH") {
				writes.unshift(JSON.parse(String(init.body)).body);
				pending = lag;
			}
			return Response.json({ body: writes[0] ?? body });
		}) as typeof fetch,
		now: () => 0,
		sleep: async () => undefined,
		token: "token",
		quota: "fail",
		warn: () => undefined,
	});
	const apply = (edit: (text: string) => string) => patchBody(github, { owner: "o", repo: "r", number: 1 }, edit);
	return { append: () => apply((text) => `${text}+x`), apply, writes };
}

test("a first edit of a PR opened with an empty body, which its history lists as null, stands", async () => {
	const { append, writes } = historied(null, [{ diff: null }]);
	expect(await append()).toBe("+x");
	expect(writes).toEqual(["+x"]);
});

test("an edit racing the first one of a PR opened with an empty body keeps both", async () => {
	// Read empty, but another session's edit landed before this one's write.
	const { append, writes } = historied(null, [{ diff: "Theirs" }, { diff: null }]);
	expect(await append()).toBe("Theirs+x");
	expect(writes).toEqual(["Theirs+x", "+x"]);
});

test.each([
	["deleted from the history", { diff: "deleted", deletedAt: "2026-12-27T06:50:34Z" }, false],
	["deleted with no text", { diff: null, deletedAt: "2026-12-27T06:50:34Z" }, false],
	["withheld, with older ones past the page", { diff: null }, true],
])("a replaced revision %s never stands in for the body", async (_, revision, hasNextPage) => {
	for (const older of [[revision], [revision, { diff: "Older" }]]) {
		const { append, writes } = historied("Body", older, hasNextPage);
		expect(await append()).toBe("Body+x");
		expect(writes).toEqual(["Body+x"]);
	}
});

test("a return to A after B waits for the new edit even if history already contains A", async () => {
	const { apply, writes } = historied("B", [{ diff: "B" }, { diff: "A" }, { diff: "Older" }], false, true);
	const seen: string[] = [];
	expect(
		await apply((text) => {
			seen.push(text);
			return "A";
		}),
	).toBe("A");
	expect(seen).toEqual(["B"]);
	expect(writes).toEqual(["A"]);
});

test("a conflicting edit restores the other session's body through a one-read history lag", async () => {
	const { apply, writes } = historied("Original", [{ diff: "Theirs" }, { diff: "Original" }], false, true);
	await expect(
		apply((text) => {
			if (text !== "Original") throw new Error("already settled");
			return "Ours";
		}),
	).rejects.toThrow("already settled");
	expect(writes).toEqual(["Theirs", "Ours"]);
});
