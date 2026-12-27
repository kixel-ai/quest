import { describe, expect, test } from "bun:test";
import {
	CANDIDATE_B_PROTECTION_TTL,
	candidateBBranch,
	candidateBranch,
	supportsParallelBisection,
} from "../src/land-queue";
import { picks } from "./land-queue-helpers";
import { git, members, questOnPath, queued, queueSetup, report } from "./land-shared";

questOnPath();

const optIn = `on:\n  push:\n    branches:\n      - quest-queue/main/candidate\n      - quest-queue/main/candidate-b\n`;

async function enableParallel(
	context: ReturnType<typeof queueSetup>,
	workflow = optIn,
	protectedCandidateB = true,
): Promise<void> {
	context.forge.advance({ ".github/workflows/queue.yml": workflow });
	if (protectedCandidateB)
		context.forge.repo.branchRules = {
			...context.forge.repo.branchRules,
			[candidateBBranch("main")]: [{ type: "update", ruleset_id: 7 }],
		};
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

	test("checks ruleset protection for an absent candidate-b ref and never reads classic branch protection", async () => {
		const context = queueSetup({ batch: 4 });
		picks(context.forge, 4);
		await enableParallel(context);
		const requests: string[] = [];
		context.intercept.push(async (url, real) => {
			requests.push(url);
			return real();
		});
		await context.pass();
		expect(
			requests.some((url) => url.includes(`/rules/branches/${encodeURIComponent(candidateBBranch("main"))}`)),
		).toBe(true);
		expect(
			requests.some((url) =>
				url.includes(`/repos/upstream/project/branches/${encodeURIComponent(candidateBBranch("main"))}`),
			),
		).toBe(false);
		expect(context.warnings).toEqual([]);
		await context.pass();
		report(context.forge, "FAILURE", "FAIL gate\n");
		const lines = await context.pass();
		expect(lines).toContain("building 1,2");
		expect(lines).toContain("building 3,4");
		expect(queued(context.forge, candidateBBranch("main"))).not.toBeNull();
	});

	test("stays serial and warns once when candidate-b is unprotected, then enables parallel bisection after protection appears", async () => {
		const context = queueSetup({ batch: 4 });
		picks(context.forge, 4);
		await enableParallel(context, optIn, false);
		expect(await context.pass()).toEqual(["building 1,2,3,4"]);
		expect(context.warnings).toEqual([
			"quest land: quest-queue/main/candidate-b has no active ruleset protection; staying serial until a guarding rule is added",
		]);
		expect(await context.pass()).toEqual([]);
		expect(context.warnings).toHaveLength(1);

		context.forge.repo.branchRules = {
			[candidateBBranch("main")]: [{ type: "required_status_checks", ruleset_id: 7 }],
		};
		// The protection verdict has a bounded TTL, so a later idle pass revalidates the ruleset.
		context.queue.candidateBProtection!.checkedAt -= CANDIDATE_B_PROTECTION_TTL;
		expect(await context.pass()).toEqual([]);
		report(context.forge, "FAILURE", "FAIL gate\n");
		const lines = await context.pass();
		expect(lines[0]).toBe("bisecting 1,2,3,4");
		expect(lines.slice(1).sort()).toEqual(["building 1,2", "building 3,4"]);
		expect(queued(context.forge, candidateBBranch("main"))).not.toBeNull();
	});

	test("abandons a persisted candidate-b and rebuilds serially when protection is removed", async () => {
		const context = queueSetup({ batch: 4 });
		picks(context.forge, 4);
		await enableParallel(context);
		await context.pass();
		report(context.forge, "FAILURE", "FAIL gate\n");
		await context.pass();
		context.forge.repo.commitRuns ??= {};
		context.forge.repo.commitRuns[queued(context.forge, candidateBBranch("main"))!] = [];
		expect(queued(context.forge, candidateBBranch("main"))).not.toBeNull();

		context.forge.repo.branchRules = {};
		context.queue.candidateBProtection!.checkedAt -= CANDIDATE_B_PROTECTION_TTL;
		expect(await context.pass()).toEqual(["building 1,2"]);
		expect(queued(context.forge, candidateBBranch("main"))).toBeNull();
		expect(queued(context.forge, candidateBranch("main"))).not.toBeNull();
		expect(context.warnings).toHaveLength(1);
	});

	test("abandons a persisted candidate-b when its workflow trigger is removed", async () => {
		const context = queueSetup({ batch: 4 });
		picks(context.forge, 4);
		await enableParallel(context);
		await context.pass();
		report(context.forge, "FAILURE", "FAIL gate\n");
		await context.pass();
		expect(queued(context.forge, candidateBBranch("main"))).not.toBeNull();

		await enableParallel(context, "on:\n  push:\n    branches: [quest-queue/main/candidate]\n");
		expect(await context.pass()).toEqual(["building 1,2"]);
		expect(queued(context.forge, candidateBBranch("main"))).toBeNull();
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
