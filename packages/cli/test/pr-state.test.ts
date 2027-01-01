// Reading what Kixel Quest knows of PRs, within the limits the server holds each request to.

import { expect, test } from "bun:test";
import { PR_STATE_REFS, type PullRef, parsePrStateRequest } from "@kixel-ai/quest-protocol/pr-state";
import * as fc from "fast-check";
import { pullStates, reviewedPull } from "../src/telemetry/pr-state";

const env = { QUEST_INGEST_URL: "https://kixel.test", QUEST_INGEST_TOKEN: "ingest" };
const model = ({ repositoryId, number }: PullRef) => `${repositoryId}#${number}`;

/** Read `pulls` from a server that refuses what the real one does, naming each PR's ref as its writer. */
async function read(pulls: PullRef[]) {
	const sizes: number[] = [];
	const warnings: string[] = [];
	const states = await pullStates(pulls, {
		env,
		warn: (line) => warnings.push(line),
		fetch: (async (_url: string, init: RequestInit) => {
			let asked: PullRef[];
			try {
				asked = parsePrStateRequest(JSON.parse(String(init.body))).pulls!;
			} catch (error) {
				return new Response(String(error), { status: 400 });
			}
			sizes.push(asked.length);
			return Response.json({
				holds: [],
				writers: asked.map((pull) => ({ models: [{ model: model(pull), cost: 1 }], arm: null, cohort: null })),
				progress: asked.map(() => ({ attempts: [], skipped: false })),
			});
		}) as unknown as typeof fetch,
	});
	return { sizes, warnings, read: states.map((state) => state && state.writers.models[0]!.model) };
}

test("PRs of any number of repositories are read in order, in requests the server takes", async () => {
	const many = Array.from({ length: 60 }, (_, i) => ({ repositoryId: i + 1, number: 1 }));
	expect(await read(many)).toEqual({ sizes: [25, 25, 10], warnings: [], read: many.map(model) });
	const one = Array.from({ length: PR_STATE_REFS + 1 }, (_, i) => ({ repositoryId: 1, number: i + 1 }));
	expect((await read(one)).sizes).toEqual([PR_STATE_REFS, 1]);
	expect((await read([])).sizes).toEqual([]);

	const ref = fc.record({ repositoryId: fc.integer({ min: 1, max: 40 }), number: fc.integer({ min: 1, max: 9 }) });
	await fc.assert(
		fc.asyncProperty(fc.array(ref, { maxLength: 250, size: "max" }), async (pulls) => {
			expect(await read(pulls)).toMatchObject({ warnings: [], read: pulls.map(model) });
		}),
		{ numRuns: 50 },
	);
});

test("a proxy's page answering 200 warns and reads nothing, while JSON of the wrong shape fails a review", async () => {
	const warnings: string[] = [];
	const answering = (body: string) => ({
		env,
		warn: (line: string) => warnings.push(line),
		fetch: (async () => new Response(body)) as unknown as typeof fetch,
	});
	const pull = { repositoryId: 1, number: 1 };
	expect(await reviewedPull(pull, answering("<html>Sign in</html>"))).toBeNull();
	expect(await pullStates([pull], answering("<html>Sign in</html>"))).toEqual([null]);
	for (const warning of warnings) expect(warning).toContain("answered HTTP 200 without JSON: <html>Sign in</html>");
	expect(warnings).toHaveLength(2);
	await expect(reviewedPull(pull, answering("{}"))).rejects.toThrow("PR state response");
});
