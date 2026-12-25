// Sessions editing one PR body at once, in every order a seed gives their reads, writes, and answers.
import { expect, test } from "bun:test";
import { decisions, handedBack, patchPrBody, withoutHandBack } from "@kixel-ai/quest-core/pr-body";
import { GitHub, type ObjectValue } from "@kixel-ai/quest-github/client";
import { patchBody } from "../src/pr/body";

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
		fetch: (async (_: unknown, init?: RequestInit) => {
			const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: ObjectValue };
			await step();
			if (query.includes("BodyTarget")) {
				const read = history[0];
				await step();
				return Response.json({ data: { repository: { pullRequest: { id: "PR", body: read } } } });
			}
			writes++;
			history.unshift(String(variables.body));
			await step();
			// As GitHub does, the answer lists edits that landed after this one too.
			const nodes = history.slice(0, 20).map((diff) => ({ diff }));
			await step();
			return Response.json({ data: { updatePullRequest: { pullRequest: { userContentEdits: { nodes } } } } });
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
	// Both outcomes occur, so neither half of the claim holds by default.
	expect(kept).toBeGreaterThan(0);
	expect(kept).toBeLessThan(100);
});

test("an edit nobody raced is written once, and one already made not at all", async () => {
	const edit = decide("x");
	const once = await race("Hi.", [edit], 0);
	expect(once.writes).toBe(1);
	expect((await race(once.body, [edit], 0)).writes).toBe(0);
});
