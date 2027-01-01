// The own queue's batches whose picks time out, conflict, leave, or empty an epic.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { CACHED_FLAKE, run } from "@kixel-ai/quest-cli/test/fixture";
import { parseQueue, type QueueEvent } from "@kixel-ai/quest-protocol/queue";
import { queueReporter } from "../src/land-events";
import { readRemoval } from "../src/land-recovery";
import { drain, picks } from "./land-queue-helpers";
import { git, members, pickFiles, QUEST, questOnPath, queued, queueSetup, report } from "./land-shared";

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

	test("a timed-out batch whose jobs never started is retried intact", async () => {
		const { forge, pass } = queueSetup({ batch: 2, timeout: 30 });
		picks(forge, 2);
		await pass();
		report(forge, null);
		const run = forge.repo.actionRuns!.at(-1)!;
		run.jobs![0]!.status = "queued";
		expect(await pass(30)).toEqual(["retrying 1,2", "building 1,2"]);
	});

	test("a pick finishes one quest and moves another while the base adds links to both", async () => {
		const { forge, pass } = queueSetup();
		forge.advance({ "quest/m0/x.md": QUEST("X"), "quest/m0/y.md": QUEST("Y") });
		forge.pull("Finish X and move Y", {
			"quest/m0/x.md": null,
			"quest/m0/y.md": null,
			"quest/m0/moved.md": QUEST("Y"),
			"x.txt": "x\n",
		});
		forge.advance({
			"quest/m0/z.md": `${QUEST("Z")}\n## Related\n\n- [X](/quest/m0/x.md)\n- [Y](/quest/m0/y.md#goal)\n`,
		});
		expect(await pass()).toEqual(["building 1"]);
		const tip = queued(forge)!;
		expect(git(forge.origin, "show", `${tip}:quest/m0/z.md`)).toBe(
			`${QUEST("Z")}\n## Related\n\n- [Y](/quest/m0/moved.md#goal)`,
		);
		expect(git(forge.origin, "show", "-s", "--format=%B", tip)).toContain("Updated quest links in quest/m0/z.md.");
	});

	test("each epic pick passes the workflow before a later pick adding to the epic it empties", async () => {
		const { forge, pass } = queueSetup({ batch: 3 });
		forge.advance({
			"flake.nix": CACHED_FLAKE,
			"quest/m0/group/README.md": "# Group\n\n## Goal\n\nGroup.\n",
			"quest/m0/group/x.md": "# [S] X\n\n## Goal\n\nX.\n",
			"quest/m0/group/y.md": "# [S] Y\n\n## Goal\n\nY.\n",
		});
		forge.pull("Finish X", { "quest/m0/group/x.md": null, "x.txt": "x\n" });
		forge.pull("Finish Y", { "quest/m0/group/y.md": null, "y.txt": "y\n" });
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

	test("scans a nested quest tree when a later pick adds to an emptied epic", async () => {
		const { forge, pass } = queueSetup({ batch: 2 });
		forge.advance({
			"example/quest/README.md": "# Quests\n\n## Goal\n\nNested root.\n",
			"example/quest/m0/README.md": "# M0\n\n## Goal\n\nNested milestone.\n",
			"example/quest/m0/group/README.md": "# Group\n\n## Goal\n\nGroup.\n\n## Related\n\n- [source](/src/)\n",
			"example/quest/m0/group/x.md": QUEST("X"),
			"example/src/index.ts": "export {};\n",
		});
		pickFiles(forge.pull("Finish nested X", { "example/quest/m0/group/x.md": null }));
		pickFiles(forge.pull("Add nested Y", { "example/quest/m0/group/y.md": QUEST("Y") }));

		expect(await pass()).toEqual(["building 1"]);
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 1"]);
		expect(git(forge.origin, "ls-tree", "-r", "--name-only", "main", "--", "example/quest/m0/group/README.md")).toBe(
			"example/quest/m0/group/README.md",
		);
		expect(await pass()).toEqual(["building 2"]);
	});

	test("ignores Markdown outside a nested quest tree when scanning an emptied epic", async () => {
		const { forge, pass } = queueSetup({ batch: 2 });
		forge.advance({
			"example/quest/README.md": "# Quests\n\n## Goal\n\nNested root.\n",
			"example/quest/m0/README.md": "# M0\n\n## Goal\n\nNested milestone.\n",
			"example/docs/sub/group/README.md": "# Group\n\n## Goal\n\nDocs.\n",
			"example/docs/sub/group/old.md": QUEST("Old"),
		});
		pickFiles(forge.pull("Finish docs", { "example/docs/sub/group/old.md": null }));
		pickFiles(forge.pull("Add nested quest", { "example/quest/m0/new.md": QUEST("New") }));

		expect(await pass()).toEqual(["building 1,2"]);
	});

	test("a pick conflicting with the base is dropped, and one conflicting only with an earlier pick is skipped", async () => {
		const { forge, queue, pass } = queueSetup({ batch: 4 });
		forge.pull("Clash", { "code.txt": "one\nII\nthree\n" });
		forge.advance({ "code.txt": "one\n2\nthree\n" });
		forge.pull("Ours", { "code.txt": "one\n2\n3\n" });
		const theirs = forge.pull("Theirs", { "code.txt": "one\n2\nthird\n" });
		forge.pull("After", { "after.txt": "a\n" });
		expect(await pass()).toEqual(["removed 1", "building 2,4", "handback 1"]);
		expect(readRemoval(queue.state, 1)!.reason).toBe("merge_conflict");
		// #3 conflicts with #2 only, so the queue skips it and keeps packing later independent picks.
		expect(members(forge)).toEqual([2, 4]);
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 2", "landed 4"]);
		expect(git(forge.origin, "show", "main:code.txt")).toBe("one\n2\n3");
		expect(git(forge.origin, "show", "main:after.txt")).toBe("a");
		// Skipping blamed #3 for nothing: it is still picked, and leads the next batch.
		expect(readRemoval(queue.state, 3)).toBeUndefined();
		expect(theirs.landing).toBe(true);
		// On the base #2 landed on, #3 conflicts with the base itself, so it goes to recovery like any such pick.
		expect(await pass()).toEqual(["removed 3", "handback 3"]);
		expect(readRemoval(queue.state, 3)!.reason).toBe("merge_conflict");
		expect([theirs.closed, queued(forge)]).toEqual([undefined, null]);
	});

	test("a skipped pick lands once the batch that skipped it settles, when the pick it conflicted with never does", async () => {
		const context = queueSetup({ batch: 2 });
		const { forge, queue } = context;
		forge.pull("Culprit", { "slot.txt": "1\n", "bad.txt": "bad\n" });
		const skipped = forge.pull("Skipped", { "slot.txt": "2\n" });
		// Past the first two picks, so filling the batch must look beyond them.
		forge.pull("Third", { "third.txt": "3\n" });
		const { builds } = await drain(context, ["bad.txt"]);
		// The failed batch is bisected first, as any is.
		expect(builds.map(({ picks }) => picks)).toEqual([[1, 3], [1], [3], [2]]);
		expect(readRemoval(queue.state, 1)!.reason).toBe("failed_checks");
		expect(skipped.merged).toBe(true);
		// The latest base stays reachable, for the next fetch to build on.
		expect(git(queue.root, "rev-parse", "refs/quest/base/main")).toBe(forge.main());
	});

	// Seeded, so a failure repeats: each graph is up to six picks, each writing one or two of four slots.
	test.each([1, 2, 3, 4, 5, 6, 7, 8])(
		"conflict graph %i packs greedily in pick order and starves no pick",
		async (seed) => {
			let state = seed;
			const random = (below: number) => {
				state = (state * 48271) % 2147483647;
				return Math.floor((state / 2147483647) * below);
			};
			for (let warm = 0; warm < 5; warm++) random(1);
			const batch = 2 + random(2);
			const slots = Array.from({ length: 3 + random(4) }, () => [...new Set([random(4), random(4)])]);
			// Two picks conflict when they write the same slot, each with its own content.
			const context = queueSetup({ batch });
			const pulls = slots.map((own, index) =>
				context.forge.pull(
					`Pick ${index + 1}`,
					Object.fromEntries(own.map((slot) => [`slot-${slot}.txt`, `${index + 1}\n`])),
				),
			);
			// The model: a pick on a slot already landed is dropped, and each batch takes the first picks that fit.
			const landed = new Set<number>();
			const expected: number[][] = [];
			let left = slots.map((_, index) => index);
			for (;;) {
				left = left.filter((index) => !slots[index]!.some((slot) => landed.has(slot)));
				if (left.length === 0) break;
				const taken: number[] = [];
				for (const index of left)
					if (taken.length < batch && !slots[index]!.some((slot) => landed.has(slot))) {
						taken.push(index);
						for (const slot of slots[index]!) landed.add(slot);
					}
				left = left.filter((index) => !taken.includes(index));
				expected.push(taken.map((index) => index + 1));
			}
			const { builds } = await drain(context, []);
			expect(builds.map(({ picks }) => picks)).toEqual(expected);
			const lands = expected.flat();
			for (const { number, merged } of pulls) {
				expect(merged === true).toBe(lands.includes(number));
				expect(readRemoval(context.queue.state, number)?.reason).toBe(
					lands.includes(number) ? undefined : "merge_conflict",
				);
			}
		},
	);

	const RELATED = (title: string, ...links: string[]) =>
		`${QUEST(title)}\n## Related\n\n${links.map((name) => `- [${name}](/quest/m0/${name}.md) - why`).join("\n")}\n`;

	test("a pick only relinking a quest an earlier pick finishes packs behind it, keeping the deletion", async () => {
		const { forge, pass } = queueSetup({ batch: 2 });
		forge.advance({
			"quest/m0/x.md": RELATED("X", "y", "z"),
			"quest/m0/y.md": RELATED("Y", "x", "z"),
			"quest/m0/z.md": QUEST("Z"),
		});
		forge.pull("Finish X", { "quest/m0/x.md": null, "quest/m0/y.md": RELATED("Y", "z"), "x.txt": "x\n" });
		forge.pull("Relink X", { "quest/m0/x.md": RELATED("X", "z"), "feature.txt": "f\n" });
		expect(await pass()).toEqual(["building 1,2"]);
		const tip = queued(forge)!;
		const files = git(forge.origin, "ls-tree", "-r", "--name-only", tip).split("\n");
		expect([files.includes("quest/m0/x.md"), files.includes("feature.txt")]).toEqual([false, true]);
		expect(git(forge.origin, "show", "-s", "--format=%B", tip)).toContain("Kept the deletion of quest/m0/x.md");
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 1", "landed 2"]);
	});

	test("a pick behind a build that only relinks a quest the base finished waits its turn", async () => {
		const { forge, queue, pass } = queueSetup();
		forge.advance({ "quest/m0/x.md": RELATED("X", "a", "z"), "quest/m0/z.md": QUEST("Z") });
		forge.pull("First", { "first.txt": "1\n" });
		forge.pull("Relink X", { "quest/m0/x.md": RELATED("X", "z"), "feature.txt": "f\n" });
		forge.advance({ "quest/m0/x.md": null });
		expect(await pass()).toEqual(["building 1"]);
		expect(readRemoval(queue.state, 2)).toBeUndefined();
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

	test("a check-run-only required failure gets queue failure telemetry", async () => {
		const { forge, queue, pass } = queueSetup();
		const events: QueueEvent[] = [];
		queue.report = queueReporter(
			"upstream/project",
			async () => 7,
			"main",
			{ QUEST_INGEST_URL: "https://ingest.example", QUEST_INGEST_TOKEN: "host" },
			{
				now: Date.now,
				warn: () => {},
				fetch: (async (_input, init) => {
					events.push(...parseQueue(JSON.parse(String(init?.body))).events);
					return Response.json({});
				}) as typeof fetch,
			},
		);
		forge.pull("Skip it", { "skip.txt": "s\n" });
		await pass();
		report(forge, "SKIPPED");
		expect(await pass()).toEqual(["removed 1", "handback 1"]);
		await new Promise((resolve) => setImmediate(resolve));
		const dropped = [...events].reverse().find((event) => event.state === "dropped");
		expect(dropped?.failures).toEqual([
			expect.objectContaining({ workflow: "Required checks", units: ["test (skipped, not success)"] }),
		]);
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
