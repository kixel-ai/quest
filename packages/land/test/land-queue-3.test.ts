// The own queue's batch-and-bisect landing, with its flakes and runner failures.

import { describe, expect, test } from "bun:test";
import { readRemoval } from "../src/land-recovery";
import { BROKEN_RUNNER, drain, picks } from "./land-queue-helpers";
import { git, questOnPath, queued, queueSetup, report, shown } from "./land-shared";

questOnPath();

describe("the watcher's own batch-and-bisect queue", () => {
	test("a clean batch lands in one build and one fast-forward, as the tested tree", async () => {
		const n = 4;
		const context = queueSetup({ batch: n });
		const { forge, pass } = context;
		const pulls = picks(forge, n);
		const pins = pulls.map((pull) => pull.head!);
		const base = forge.main();
		expect(await pass()).toEqual([`building ${pulls.map((pull) => pull.number).join(",")}`]);
		const tested = queued(forge)!;
		expect(shown(forge)[1]).toBe(`in_progress Building batch of ${n} on main`);
		// One single-parent squash commit per pick, in pick order on the base, as queue-build.yml requires.
		const chain = git(forge.origin, "rev-list", "--reverse", "--parents", `${base}..${tested}`).split("\n");
		expect(chain.map((line) => line.split(" ").length)).toEqual(pulls.map(() => 2));
		expect(chain[0].split(" ")[1]).toBe(base);
		expect(git(forge.origin, "log", "--reverse", "--format=%s", `${base}..${tested}`).split("\n")).toEqual(
			pulls.map((pull) => `${pull.title} (#${pull.number})`),
		);
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(pulls.map((pull) => `landed ${pull.number}`));
		expect(forge.main()).toBe(tested);
		expect(forge.merges).toEqual([]);
		expect(queued(forge)).toBeNull();
		for (const [index, pull] of pulls.entries()) {
			expect(forge.comment(pull.number)).toContain(" -->");
			expect(forge.comment(pull.number)).toContain(`${pins[index]} -->`);
			if (pull.contributor) expect([pull.closed, pull.merged, pull.head]).toEqual([true, undefined, pins[index]]);
			else
				expect([pull.merged, git(forge.origin, "merge-base", "--is-ancestor", pull.head!, "main")]).toEqual([true, ""]);
			expect(shown(forge)[pull.number]).toBe("success Landed");
		}
		expect(await pass()).toEqual([]);
	});

	test.each([
		[4, 3, [[1, 2, 3, 4], [1, 2], [3], [4]]],
		[8, 1, [[1, 2, 3, 4, 5, 6, 7, 8], [1, 2, 3, 4], [1, 2], [1], [2], [3, 4, 5, 6, 7, 8]]],
	])(
		"a batch of %i bisects to its one culprit, #%i, which alone is dropped after failing alone",
		async (n, culprit, sequence) => {
			const context = queueSetup({ batch: n });
			const pulls = picks(context.forge, n);
			const { builds, lines } = await drain(context, [`pick-${culprit}.txt`]);
			expect(builds.map(({ picks }) => picks)).toEqual(sequence);
			// The culprit is dropped only by a build of it alone, and no implied-failing remainder is rebuilt whole.
			expect(builds.filter(({ result }) => result === "FAILURE").at(-1)!.picks).toEqual([culprit]);
			expect(lines.filter((line) => line.startsWith("removed "))).toEqual([`removed ${culprit}`]);
			for (const pull of pulls) {
				const removal = readRemoval(context.queue.state, pull.number);
				if (pull.number === culprit) {
					expect(removal!.reason).toBe("failed_checks");
					expect(pull.landing).toBe(false);
				} else {
					expect(removal).toBeUndefined();
					expect(pull.closed).toBe(true);
				}
			}
			expect(git(context.forge.origin, "log", "--format=%s", "main")).not.toContain(`(#${culprit})`);
		},
	);

	test("a flaky failure bisects, and every suspect lands with none dropped", async () => {
		const context = queueSetup({ batch: 4 });
		const pulls = picks(context.forge, 4);
		const { builds, lines } = await drain(context, [], (build) => (build === 0 ? "FAILURE" : undefined));
		expect(builds.map(({ picks }) => picks)).toEqual([[1, 2, 3, 4], [1, 2], [3], [4]]);
		expect(lines.some((line) => line.startsWith("removed "))).toBe(false);
		expect(pulls.every((pull) => pull.closed)).toBe(true);
	});

	test("suspects build before later picks, which land in pick order once the bisection ends", async () => {
		const context = queueSetup({ batch: 2 });
		const { forge, pass } = context;
		picks(forge, 2);
		await pass();
		report(forge, "FAILURE", "FAIL\n");
		// A third pick arrives while the first two are bisected.
		forge.pull("Later", { "later.txt": "l\n" });
		expect(await pass()).toEqual(["bisecting 1,2", "building 1"]);
		expect(shown(forge)).toMatchObject({
			1: "in_progress Bisecting: 1 suspect on main",
			2: "queued Bisecting",
			3: "queued Position 2 of 2",
		});
		const { builds } = await drain(context, []);
		expect(builds.map(({ picks }) => picks)).toEqual([[1], [2], [3]]);
	});

	test("a runner that fails before the candidate's code runs gets one intact retry with new commits, then a bisection", async () => {
		const { forge, pass } = queueSetup({ batch: 2 });
		picks(forge, 2);
		await pass();
		const first = queued(forge)!;
		report(forge, "FAILURE", BROKEN_RUNNER);
		expect(await pass(1)).toEqual(["retrying 1,2", "building 1,2"]);
		const second = queued(forge)!;
		expect(second).not.toBe(first);
		expect(git(forge.origin, "rev-parse", `${second}^{tree}`)).toBe(git(forge.origin, "rev-parse", `${first}^{tree}`));
		report(forge, "FAILURE", BROKEN_RUNNER);
		expect(await pass(2)).toEqual(["bisecting 1,2", "building 1"]);
	});

	test("a runner that shuts down mid-step gets the batch one intact retry, then a bisection", async () => {
		const { forge, pass } = queueSetup({ batch: 2 });
		picks(forge, 2);
		await pass();
		report(forge, "FAILURE", "", "cancelled");
		expect(await pass(1)).toEqual(["retrying 1,2", "building 1,2"]);
		report(forge, "FAILURE", "", "cancelled");
		expect(await pass(2)).toEqual(["bisecting 1,2", "building 1"]);
	});

	test("a transient infrastructure failure gets the batch one intact retry, then a bisection", async () => {
		const { forge, pass } = queueSetup({ batch: 2 });
		picks(forge, 2);
		await pass();
		const outage = "QUEST_TRANSIENT_INFRA: cache offline\n##[error]Process completed with exit code 1.";
		report(forge, "FAILURE", outage);
		expect(await pass(1)).toEqual([]);
		expect(await pass(2)).toEqual(["retrying 1,2", "building 1,2"]);
		report(forge, "FAILURE", outage);
		expect(await pass(3)).toEqual(["bisecting 1,2", "building 1"]);
	});

	test("a transient failure does not spend its retry during the same cooldown window", async () => {
		const { forge, pass } = queueSetup({ batch: 2 });
		picks(forge, 2);
		await pass();
		const first = queued(forge)!;
		report(forge, "FAILURE", "QUEST_TRANSIENT_INFRA: cache offline\n##[error]Process completed with exit code 1.");
		expect(await pass()).toEqual([]);
		expect(queued(forge)).toBe(first);
		expect(await pass(1)).toEqual(["retrying 1,2", "building 1,2"]);
	});
});
