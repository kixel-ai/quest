import { expect, test } from "bun:test";

import { historyPath } from "../packages/cli/src/land-fixer";
import { readRemoval } from "../packages/cli/src/land-watch-fix";
import { baseConcurrency } from "../packages/cli/src/land-watch";
import { existsSync } from "node:fs";
import { git, queued, queueSetup, questOnPath, REPOSITORY, report, shown } from "./land-shared";

questOnPath();

test.each(["squash", "merge", "fallback"] as const)(
	"green speculative candidates land in order in one pass after a %s landing",
	async (method) => {
		const { forge, pass } = queueSetup({ concurrency: 3, method: method === "merge" ? "merge" : "squash" });
		forge.pull("One", { "one.txt": "1" }, method === "fallback" ? { contributor: "outside", edits: false } : {});
		forge.pull("Two", { "two.txt": "2" });
		forge.pull("Three", { "three.txt": "3" });
		const base = forge.main();

		expect(await pass()).toEqual(["building 1", "building 2", "building 3"]);
		const first = queued(forge, 1)!;
		const second = queued(forge, 2)!;
		const third = queued(forge, 3)!;
		expect(git(forge.origin, "rev-parse", `${first}^2`, `${second}^2`, `${third}^2`).split("\n")).toEqual([
			base,
			first,
			second,
		]);
		expect(shown(forge)[2]).toBe("in_progress Building speculatively (#2 behind #1)");
		report(forge, 2, "SUCCESS");
		report(forge, 3, "SUCCESS");
		expect(await pass()).toEqual([]);
		expect(forge.main()).toBe(base);

		report(forge, 1, "SUCCESS");
		expect(await pass()).toEqual(["landed 1", "landed 2", "landed 3"]);
		for (const [distance, tested] of [third, second, first].entries())
			expect(git(forge.origin, "rev-parse", `main~${distance}^{tree}`)).toBe(
				git(forge.origin, "rev-parse", `${tested}^{tree}`),
			);
	},
);

test("promotion keeps a running child on its original workflow and fills the freed slot", async () => {
	const { forge, pass } = queueSetup({ concurrency: 2 });
	forge.pull("One", { "one.txt": "1" });
	forge.pull("Two", { "two.txt": "2" });
	forge.pull("Three", { "three.txt": "3" });

	expect(await pass()).toEqual(["building 1", "building 2"]);
	const second = queued(forge, 2)!;
	report(forge, 2, null);
	report(forge, 1, "SUCCESS");
	expect(await pass()).toEqual(["landed 1", "building 3"]);
	expect(queued(forge, 2)).toBe(second);
	expect(forge.repo.actionRuns![0].status).toBe("in_progress");
	expect(shown(forge)[2]).toBe("in_progress Building on main");
	expect(git(forge.origin, "rev-parse", `${queued(forge, 3)}^2`)).toBe(second);
});

test("a failed speculative child stops its suffix and a failed front restacks without charging either child", async () => {
	const { forge, queue, pass } = queueSetup({ concurrency: 3 });
	const events: string[] = [];
	queue.report = (number, _candidate, state) => events.push(`${number} ${state}`);
	forge.pull("One", { "one.txt": "1" });
	const two = forge.pull("Two", { "two.txt": "2" });
	forge.pull("Three", { "three.txt": "3" });
	const base = forge.main();
	const pick = two.autoMerge;
	await pass();
	const oldSecond = queued(forge, 2)!;
	report(forge, 1, null);
	report(forge, 2, "FAILURE");
	report(forge, 3, null);

	expect(await pass()).toEqual([]);
	expect(queued(forge, 2)).toBe(oldSecond);
	expect(queued(forge, 3)).toBeNull();
	expect(forge.repo.actionRuns![2].conclusion).toBe("cancelled");
	expect(readRemoval(queue.state, 2)).toBeUndefined();

	report(forge, 1, "FAILURE");
	expect(await pass()).toEqual(["removed 1", "building 2", "building 3"]);
	expect(forge.main()).toBe(base);
	expect(two.autoMerge).toEqual(pick);
	expect(queued(forge, 2)).not.toBe(oldSecond);
	expect(git(forge.origin, "rev-parse", `${queued(forge, 2)}^2`)).toBe(base);
	expect(git(forge.origin, "rev-parse", `${queued(forge, 3)}^2`)).toBe(queued(forge, 2));
	for (const number of [2, 3]) {
		expect(readRemoval(queue.state, number)).toBeUndefined();
		expect(existsSync(historyPath(queue.state, number))).toBe(false);
		expect(events.filter((event) => event.startsWith(`${number} `))).not.toContain(`${number} dropped`);
	}
});

test("a speculative conflict only drops its pick once reproduced on the real base", async () => {
	const { forge, queue, pass } = queueSetup({ concurrency: 3 });
	forge.pull("One", { "code.txt": "first" });
	const two = forge.pull("Two", { "code.txt": "second" });
	forge.pull("Three", { "three.txt": "3" });
	expect(await pass()).toEqual(["building 1"]);
	expect(queued(forge, 2)).toBeNull();
	expect(two.landing).toBe(true);
	expect(readRemoval(queue.state, 2)).toBeUndefined();
	report(forge, 1, "SUCCESS");
	expect(await pass()).toEqual(["landed 1"]);
	expect(await pass()).toEqual(["removed 2", "building 3"]);
	expect(readRemoval(queue.state, 2)!.failure!.plan.base.sha).toBe(forge.main());
});

test("a held middle pick invalidates only its suffix, and an external base push invalidates the whole stack", async () => {
	const { forge, pass } = queueSetup({ concurrency: 3 });
	forge.pull("One", { "one.txt": "1" });
	const two = forge.pull("Two", { "two.txt": "2" });
	forge.pull("Three", { "three.txt": "3" });
	await pass();
	const first = queued(forge, 1)!;
	const third = queued(forge, 3)!;
	for (const number of [1, 2, 3]) report(forge, number, null);

	two.labels = ["quest:active"];
	await pass();
	expect(queued(forge, 1)).toBe(first);
	expect(queued(forge, 2)).toBeNull();
	expect(queued(forge, 3)).not.toBe(third);
	expect(forge.repo.actionRuns!.map((run) => run.conclusion)).toEqual([null, "cancelled", "cancelled"]);
	expect(git(forge.origin, "rev-parse", `${queued(forge, 3)}^2`)).toBe(first);

	forge.advance({ "external.txt": "outside the queue" });
	await pass();
	expect(queued(forge, 1)).not.toBe(first);
	expect(forge.repo.actionRuns![0].conclusion).toBe("cancelled");
	expect(git(forge.origin, "rev-parse", `${queued(forge, 1)}^2`)).toBe(forge.main());
	expect(git(forge.origin, "rev-parse", `${queued(forge, 3)}^2`)).toBe(queued(forge, 1));
});

test("restart keeps every recorded build and prunes the orphaned branch of an interrupted start", async () => {
	const { forge, queue, pass } = queueSetup({ concurrency: 2 });
	forge.pull("One", { "one.txt": "1" });
	forge.pull("Two", { "two.txt": "2" });
	await pass();
	const first = queued(forge, 1)!;
	const second = queued(forge, 2)!;
	git(forge.origin, "update-ref", "refs/heads/quest-queue/main/999", second);
	report(forge, 999, null);
	report(forge, 1, null);
	report(forge, 2, null);

	queue.pruned = false;
	expect(await pass()).toEqual([]);
	expect(queued(forge, 999)).toBeNull();
	expect(queued(forge, 1)).toBe(first);
	expect(queued(forge, 2)).toBe(second);
	expect(forge.repo.actionRuns!.map((run) => run.conclusion)).toEqual(["cancelled", null, null]);
});

test("interrupted cancellation cannot revive an invalidated build when its predecessor turns green", async () => {
	const { forge, pass, refuse } = queueSetup({ concurrency: 3 });
	forge.pull("One", { "one.txt": "1" });
	forge.pull("Two", { "two.txt": "2" });
	forge.pull("Three", { "three.txt": "3" });
	await pass();
	report(forge, 1, null);
	report(forge, 2, "FAILURE");
	report(forge, 3, null);
	refuse.push((url) => url.endsWith("/actions/runs/3/cancel"));
	await expect(pass()).rejects.toThrow();
	expect(queued(forge, 3)).not.toBeNull();

	report(forge, 1, "SUCCESS");
	report(forge, 2, "SUCCESS");
	expect(await pass()).toEqual(["landed 1", "landed 2"]);
	expect(queued(forge, 3)).toBeNull();
	expect(forge.repo.actionRuns![2].conclusion).toBe("cancelled");
	expect(await pass()).toEqual(["building 3"]);
});

test("a mismatched landed tree invalidates even a green child", async () => {
	const { forge, pass } = queueSetup({ concurrency: 2 });
	forge.pull("One", { "one.txt": "1" });
	const two = forge.pull("Two", { "two.txt": "2" });
	await pass();
	const child = queued(forge, 2)!;
	report(forge, 1, "SUCCESS");
	report(forge, 2, "SUCCESS");
	forge.mismatch = 1;
	expect(await pass()).toEqual(["landed 1"]);
	expect(queued(forge, 2)).toBeNull();
	expect(two.merged).toBeFalsy();
	expect(await pass()).toEqual(["building 2"]);
	expect(queued(forge, 2)).not.toBe(child);
});

test("daemon concurrency reads the landed manifest and defaults to serial if it is absent", async () => {
	const { forge, queue } = queueSetup();
	expect(await baseConcurrency(queue.root, REPOSITORY, "main", queue.read)).toBe(1);
	forge.advance({ "quest.toml": "[land]\nconcurrency = 3\n" });
	expect(await baseConcurrency(queue.root, REPOSITORY, "main", queue.read)).toBe(3);
	forge.advance({ "quest.toml": "[land]\nconcurrency = 0\n" });
	await expect(baseConcurrency(queue.root, REPOSITORY, "main", queue.read)).rejects.toThrow("positive safe integer");
});

test.each([
	[1, 60],
	[3, 20],
])(
	"six ten-minute builds drain a ready backlog at concurrency %i in %i simulated minutes",
	async (concurrency, expected) => {
		const { forge, pass } = queueSetup({ concurrency });
		const backlog = Array.from({ length: 6 }, (_, i) => forge.pull(`Pick ${i}`, { [`pick-${i}`]: String(i) }));
		const completeAt = new Map<number, number>();
		let minute = 0;
		for (;;) {
			for (const [number, done] of completeAt) if (done === minute) report(forge, number, "SUCCESS");
			await pass(minute);
			if (backlog.every((pull) => pull.merged)) break;
			await pass(minute); // The daemon immediately repeats a pass after landing.
			for (const pull of backlog)
				if (queued(forge, pull.number) && !completeAt.has(pull.number)) {
					report(forge, pull.number, null);
					completeAt.set(pull.number, minute + 10);
				}
			const next = Math.min(...Array.from(completeAt.values()).filter((done) => done > minute));
			expect(Number.isFinite(next)).toBe(true);
			minute = next;
		}
		expect(minute).toBe(expected);
		expect(forge.merges.map(({ number }) => number)).toEqual(backlog.map(({ number }) => number));
	},
);
