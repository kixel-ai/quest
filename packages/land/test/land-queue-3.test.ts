// The own queue's batch-and-bisect landing, against the shared fake GitHub and local git repositories standing in for
// github.com (test/land-shared.ts).

import { describe, expect, test } from "bun:test";
import { readRemoval } from "../src/land-recovery";
import { drain, picks } from "./land-queue-helpers";
import { git, questOnPath, queued, queueSetup, report, shown } from "./land-shared";

questOnPath();

describe("the watcher's own batch-and-bisect queue", () => {
	test.each([4, 8])("a clean batch of %i lands in one build and one fast-forward, as the tested tree", async (n) => {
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
		[8, 6, [[1, 2, 3, 4, 5, 6, 7, 8], [1, 2, 3, 4], [5, 6], [5], [6], [7, 8]]],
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

	// The queue's CI cost on an 8-PR backlog: every build is serial, so builds also count its wall-clock drain.
});
