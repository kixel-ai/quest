// The own queue's batch-and-bisect landing, with its flakes, timeouts, conflicts, and epics, against the shared fake GitHub and local git repositories standing in for
// github.com (test/land-shared.ts).

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { landed, treeCheck } from "@kixel-ai/quest-local/pr/landed";
import { CACHED_FLAKE } from "@kixel-ai/quest-manifest/test/flake";
import { type Alert, Alerts } from "../src/land-alerts";
import { IDLE_DELAY } from "../src/land-daemon";
import { readRemoval } from "../src/land-recovery";
import { BROKEN_RUNNER, drain, picks } from "./land-queue-helpers";
import { git, members, questOnPath, queued, queueSetup, report, shown } from "./land-shared";

questOnPath();

/** Alerts a daemon started on `state` raises, which wait there for their grace. */
const startAlerts = (state: string) =>
	new Alerts({ url: "https://alerts.example/alerts", token: "secret" }, state, {
		fetch,
		now: () => 0,
		warn: () => {},
		stillDue: async () => true,
	});
/** The bodies of the alerts waiting in `state`. */
const alertBodies = (state: string) =>
	Object.values(
		JSON.parse(readFileSync(join(state, "alerts.json"), "utf8")) as Record<string, { pending: { alert: Alert } }>,
	).map(({ pending }) => pending.alert.body);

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
		expect(await pass(1)).toEqual(["retrying 1,2", "building 1,2"]);
		report(forge, "FAILURE", outage);
		expect(await pass(2)).toEqual(["bisecting 1,2", "building 1"]);
	});

	test.each([1, 3])("a restarted watcher's alert quotes the failing step of each of %d failed jobs", async (count) => {
		const { forge, queue, pass, refuse } = queueSetup();
		picks(forge, 1);
		await pass();
		const exit = "##[error]Process completed with exit code 1.";
		const log = (name: string) =>
			[
				"##[group]Run just check",
				...Array(count > 1 ? 2_000 : 1).fill("compiling"),
				`FAIL ${name}`,
				exit,
				"##[group]Run upload-timings",
				...Array(2_000).fill("uploaded a file"),
			].join("\n");
		report(forge, "FAILURE");
		const run = forge.repo.actionRuns!.at(-1)!;
		const names = Array.from({ length: count }, (_, index) => `Build ${index}`);
		run.jobs = names.map((name, index) => ({ ...run.jobs![0]!, id: 100 + index, name, log: log(name) }));
		// The refused drop comment holds the handback until the next pass.
		refuse.push((url, init) => url.endsWith("/issues/1/comments") && init?.method === "POST");
		expect(await pass()).toEqual(["removed 1"]);
		queue.alerts = startAlerts(queue.state);
		expect(await pass(IDLE_DELAY / 60_000)).toEqual(["handback 1"]);
		const [body, ...rest] = alertBodies(queue.state);
		expect(rest).toEqual([]);
		for (const name of names) {
			expect(body).toContain(`== Queue / ${name}: failure at step Test (`);
			expect(body).toContain(`FAIL ${name}\n${exit}`);
		}
		expect(body).not.toContain("uploaded");
	});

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
			// What `quest check --base` reports on the PR's branch.
			expect(treeCheck(checkout, commit)).toEqual([]);
			expect(landed(checkout, `${commit}^`, { branch: `topic-${index + 1}` })).toEqual([]);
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
