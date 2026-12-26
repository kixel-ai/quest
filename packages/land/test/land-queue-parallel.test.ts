import { describe, expect, test } from "bun:test";
import { candidateBBranch, candidateBranch, supportsParallelBisection } from "../src/land-queue";
import { picks } from "./land-queue-helpers";
import { git, members, questOnPath, queued, queueSetup, report } from "./land-shared";

questOnPath();

const optIn = `on:\n  push:\n    branches:\n      - quest-queue/main/candidate\n      - quest-queue/main/candidate-b\n`;

async function enableParallel(context: ReturnType<typeof queueSetup>, workflow = optIn): Promise<void> {
	context.forge.advance({ ".github/workflows/queue.yml": workflow });
	git(context.queue.root, "fetch", "--quiet", "--no-tags", "origin", "main");
}

async function drainParallel(context: ReturnType<typeof queueSetup>, failures: Set<number> = new Set()) {
	const reported = new Set<string>();
	const builds: number[][] = [];
	for (let round = 0; round < 30; round++) {
		const refs = [candidateBranch("main"), candidateBBranch("main")];
		const tips = refs.map((ref) => queued(context.forge, ref));
		for (const [index, tip] of tips.entries()) {
			if (tip === null || reported.has(tip)) continue;
			reported.add(tip);
			const numbers = members(context.forge, refs[index]!);
			builds.push(numbers);
			const failed = numbers.some((number) => failures.has(number));
			report(context.forge, failed ? "FAILURE" : "SUCCESS", failed ? "FAIL gate\n" : "", undefined, refs[index]);
		}
		const lines = await context.pass();
		if (tips.every((tip) => tip === null) && lines.length === 0) return builds;
	}
	throw new Error("parallel queue never settled");
}

describe("parallel own-queue bisection", () => {
	test("requires a literal candidate-b trigger and rejects wildcard triggers", async () => {
		const literal = queueSetup();
		await enableParallel(literal);
		expect(supportsParallelBisection(literal.queue.root, literal.forge.main(), "main")).toBe(true);

		const inline = queueSetup();
		await enableParallel(
			inline,
			"on:\n  workflow_dispatch:\n  push:\n    branches: [quest-queue/main/candidate, quest-queue/main/candidate-b]\n",
		);
		expect(supportsParallelBisection(inline.queue.root, inline.forge.main(), "main")).toBe(true);

		const wildcard = queueSetup();
		await enableParallel(wildcard, "on:\n  push:\n    branches: [quest-queue/**]\n");
		expect(supportsParallelBisection(wildcard.queue.root, wildcard.forge.main(), "main")).toBe(false);
	});

	test.each([
		["both pass", new Set<number>()],
		["left passes and right fails", new Set([3, 4])],
		["left fails and right passes", new Set([1, 2])],
		["both fail", new Set([1, 3])],
		["both fail with trailing culprits", new Set([2, 4])],
	])("converges and cleans both candidate refs when %s", async (_name, failures) => {
		const context = queueSetup({ batch: 4 });
		const pulls = picks(context.forge, 4);
		await enableParallel(context);
		await context.pass();
		report(context.forge, "FAILURE", "FAIL gate\n");
		await context.pass();
		const builds = await drainParallel(context, failures);
		expect(builds[0]).toEqual([1, 2]);
		expect(builds[1]).toEqual([3, 4]);
		expect(queued(context.forge, candidateBranch("main"))).toBeNull();
		expect(queued(context.forge, candidateBBranch("main"))).toBeNull();
		expect(pulls.every((pull) => (failures.has(pull.number) ? !pull.closed : pull.closed))).toBe(true);
		if (failures.has(2) && failures.has(4)) {
			expect(builds.slice(2)).toContainEqual([2, 3]);
			expect(builds.slice(2)).toContainEqual([4]);
		}
	});

	test("settles a timed-out half without overwriting the passing secondary", async () => {
		const context = queueSetup({ batch: 4, timeout: 30 });
		const pulls = picks(context.forge, 4);
		await enableParallel(context);
		await context.pass();
		report(context.forge, "FAILURE", "FAIL gate\n");
		await context.pass();
		report(context.forge, null, "", null, candidateBranch("main"));
		report(context.forge, "SUCCESS", "", "success", candidateBBranch("main"));
		expect(await context.pass(30)).toEqual(["bisecting 1,2", "building 1", "landed 3", "landed 4"]);
		expect(queued(context.forge, candidateBBranch("main"))).toBeNull();
		report(context.forge, "FAILURE", "FAIL gate\n", "failure", candidateBranch("main"));
		const rebuilt = await context.pass(31);
		expect(rebuilt).toContain("rebuilding 1");
		expect(rebuilt).toContain("building 1");
		expect(rebuilt).toContain("building 2");
		expect(pulls.slice(2).every((pull) => pull.closed)).toBe(true);
	});

	test("lands a passing sibling while the failed half's split is pending", async () => {
		const context = queueSetup({ batch: 4 });
		const pulls = picks(context.forge, 4);
		await enableParallel(context);
		await context.pass();
		report(context.forge, "FAILURE", "FAIL gate\n");
		await context.pass();
		report(context.forge, "FAILURE", "FAIL gate\n", "failure", candidateBranch("main"));
		report(context.forge, null, "", null, candidateBBranch("main"));
		context.forge.repo.commitRuns ??= {};
		context.forge.repo.commitRuns[queued(context.forge, candidateBBranch("main"))!] = [];
		expect(await context.pass()).toEqual(["bisecting 1,2", "building 1"]);
		report(context.forge, "SUCCESS", "", "success", candidateBBranch("main"));
		expect(await context.pass()).toEqual(["landed 3", "landed 4"]);
		const rebuilt = await context.pass();
		expect(rebuilt).toContain("rebuilding 1");
		expect(rebuilt).toContain("building 1");
		expect(rebuilt).toContain("building 2");
		expect(pulls.slice(2).every((pull) => pull.closed)).toBe(true);
	});

	test("splits a failed half while the other half is still pending", async () => {
		const context = queueSetup({ batch: 4 });
		picks(context.forge, 4);
		await enableParallel(context);
		await context.pass();
		report(context.forge, "FAILURE", "FAIL gate\n");
		await context.pass();
		report(context.forge, "FAILURE", "FAIL gate\n", "failure", candidateBranch("main"));
		report(context.forge, null, "", null, candidateBBranch("main"));
		context.forge.repo.commitRuns ??= {};
		context.forge.repo.commitRuns[queued(context.forge, candidateBBranch("main"))!] = [];
		expect(await context.pass()).toEqual(["bisecting 1,2", "building 1"]);
		expect(members(context.forge, candidateBranch("main"))).toEqual([1]);
		expect(members(context.forge, candidateBBranch("main"))).toEqual([3, 4]);
	});

	test("splits both halves when both time out in one pass", async () => {
		const context = queueSetup({ batch: 4, timeout: 30 });
		picks(context.forge, 4);
		await enableParallel(context);
		await context.pass();
		report(context.forge, "FAILURE", "FAIL gate\n");
		await context.pass();
		report(context.forge, null, "", null, candidateBranch("main"));
		report(context.forge, null, "", null, candidateBBranch("main"));
		context.forge.repo.commitRuns ??= {};
		context.forge.repo.commitRuns[queued(context.forge, candidateBBranch("main"))!] = [];
		const lines = await context.pass(30);
		expect(lines).toContain("building 1");
		expect(lines).toContain("building 3");
		expect(members(context.forge, candidateBranch("main"))).toEqual([1]);
		expect(members(context.forge, candidateBBranch("main"))).toEqual([3]);
	});

	test("retains suspects outside the currently failing halves", async () => {
		const context = queueSetup({ batch: 8 });
		const pulls = picks(context.forge, 8);
		await enableParallel(context);
		await context.pass();
		report(context.forge, "FAILURE", "FAIL gate\n");
		await context.pass();
		const builds = await drainParallel(context, new Set([2, 6]));
		expect(builds.some((build) => build.includes(2))).toBe(true);
		expect(builds.some((build) => build.includes(6))).toBe(true);
		expect(pulls.every((pull) => (pull.number === 2 || pull.number === 6 ? !pull.closed : pull.closed))).toBe(true);
	});
});
