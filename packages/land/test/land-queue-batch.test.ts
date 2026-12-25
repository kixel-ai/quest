// The own queue's batches whose picks time out, conflict, leave, or empty an epic.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { CACHED_FLAKE, run } from "@kixel-ai/quest-cli/test/fixture";
import { readRemoval } from "../src/land-recovery";
import { alertBodies, picks, startAlerts } from "./land-queue-helpers";
import { git, members, questOnPath, queued, queueSetup, report } from "./land-shared";

questOnPath();

describe("a batch whose members change or conflict", () => {
	test("a timed-out batch is bisected, and a timed-out pick alone is dropped", async () => {
		const { forge, queue, pass } = queueSetup({ batch: 2, timeout: 30 });
		picks(forge, 2);
		await pass();
		report(forge, null);
		expect(await pass(30)).toEqual(["bisecting 1,2", "building 1"]);
		report(forge, null);
		expect(await pass(60)).toEqual(["removed 1", "building 2", "handback 1"]);
		expect(readRemoval(queue.state, 1)!.reason).toBe("checks_timed_out");
		expect(readRemoval(queue.state, 2)).toBeUndefined();
	});

	test("each epic pick passes the workflow before a later pick adding to the epic it empties", async () => {
		const { forge, pass } = queueSetup({ batch: 3 });
		forge.advance({
			"flake.nix": CACHED_FLAKE,
			"quest/m0/group/README.md": "# Group\n\n## Goal\n\nGroup.\n",
			"quest/m0/group/x.md": "# [S] X\n\n## Goal\n\nX.\n",
			"quest/m0/group/y.md": "# [S] Y\n\n## Goal\n\nY.\n",
		});
		forge.pull("Finish X", { "quest/m0/group/x.md": null });
		forge.pull("Finish Y", { "quest/m0/group/y.md": null });
		forge.pull("Later", { "quest/m0/group/z.md": "# [S] Z\n\n## Goal\n\nZ.\n" });

		expect(await pass()).toEqual(["building 1,2"]);
		const checkout = forge.clone();
		const commits = git(checkout, "rev-list", "--reverse", `${forge.main()}..${queued(forge)!}`).split("\n");
		for (const [index, commit] of commits.entries()) {
			git(checkout, "checkout", "--quiet", "--detach", commit);
			const result = await run(
				"--root",
				checkout,
				"check",
				"--no-stubs",
				"--base",
				`${commit}^`,
				"--branch",
				`topic-${index + 1}`,
			);
			expect(result.stderr).toBe("");
			expect(result.code).toBe(0);
		}
		const tip = commits[1]!;
		expect(git(forge.origin, "ls-tree", "-r", "--name-only", tip, "--", "quest/m0/group")).toBe("");
		expect(git(forge.origin, "show", "-s", "--format=%B", tip)).toContain("Removed the emptied epics");
	});

	test("a pick conflicting with the base is dropped, and one conflicting only with an earlier pick waits", async () => {
		const { forge, queue, pass } = queueSetup({ batch: 4 });
		queue.alerts = startAlerts(queue.state);
		forge.pull("Clash", { "code.txt": "one\nII\nthree\n" });
		forge.advance({ "code.txt": "one\n2\nthree\n" });
		forge.pull("Ours", { "code.txt": "one\n2\n3\n" });
		forge.pull("Theirs", { "code.txt": "one\n2\nthird\n" });
		forge.pull("After", { "after.txt": "a\n" });
		expect(await pass()).toEqual(["removed 1", "building 2", "handback 1"]);
		expect(readRemoval(queue.state, 1)!.reason).toBe("merge_conflict");
		expect(alertBodies(queue.state)).toEqual([expect.stringContaining("code.txt")]);
		// #3 conflicts with #2 only, so the candidate ends before it with no blame.
		expect(members(forge)).toEqual([2]);
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 2"]);
		expect(readRemoval(queue.state, 3)).toBeUndefined();
		// On the base #2 landed on, #3 conflicts with the base itself.
		expect(await pass()).toEqual(["removed 3", "building 4", "handback 3"]);
		expect(readRemoval(queue.state, 3)!.reason).toBe("merge_conflict");
	});

	test("a member leaving mid-build rebuilds the rest, and a check newly required mid-build must pass on the tip", async () => {
		const { forge, pass } = queueSetup({ batch: 3 });
		const [, two] = picks(forge, 3);
		await pass();
		report(forge, null);
		two.landing = false;
		delete two.autoMerge;
		expect(await pass()).toEqual(["left 2", "building 1,3"]);
		expect(forge.repo.actionRuns![0].conclusion).toBe("cancelled");
		// Each pick's own head passes `lint` already, so only the candidate waits for it.
		for (const pull of forge.repo.pulls) pull.runs!.push({ name: "lint", conclusion: "SUCCESS", url: "u" });
		forge.repo.required!.push("lint");
		report(forge, "SUCCESS");
		// `test` passed, but `lint` is now required too.
		expect(await pass()).toEqual([]);
		const tip = queued(forge)!;
		forge.repo.commitRuns![tip]!.push({
			name: "lint",
			conclusion: "SUCCESS",
			url: "https://ci.test/lint",
		});
		expect(await pass()).toEqual(["landed 1", "landed 3"]);
		expect(two.closed).toBeFalsy();
	});

	test("a required check that concluded skipped on the candidate drops the pick, leaving the base", async () => {
		const { forge, queue, pass } = queueSetup();
		const pull = forge.pull("Skip it", { "skip.txt": "s\n" });
		// A skipped required check passes on the pick's own head, where PR-only placeholders skip.
		pull.runs = [{ name: "test", conclusion: "SKIPPED", url: "https://ci.test/pr" }];
		const base = forge.main();
		expect(await pass()).toEqual(["building 1"]);
		report(forge, "SKIPPED");
		expect(await pass()).toEqual(["removed 1", "handback 1"]);
		const removal = readRemoval(queue.state, 1)!;
		expect(removal.reason).toBe("failed_checks");
		// The author learns which check failed, though no job did.
		const named = "test (skipped, not success)";
		expect(readFileSync(removal.log!, "utf8")).toContain(named);
		expect(pull.comments?.[0]?.body).toContain(named);
		expect(forge.comment(1)).toContain("handed back to the author");
		expect(forge.main()).toBe(base);
		expect(pull.closed).toBeFalsy();
	});

	test("a skipped rerun of a required check fails the candidate though an earlier run succeeded", async () => {
		const { forge, pass } = queueSetup();
		forge.pull("Rerun", { "rerun.txt": "r\n" });
		const base = forge.main();
		await pass();
		report(forge, "SUCCESS");
		// The rerun is the check's latest run, so it alone counts.
		forge.repo.commitRuns![queued(forge)!]!.push({
			name: "test",
			conclusion: "SKIPPED",
			url: "https://ci.test/rerun",
		});
		expect(await pass()).toEqual(["removed 1", "handback 1"]);
		expect(forge.main()).toBe(base);
	});
});
