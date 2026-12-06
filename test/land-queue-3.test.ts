// `quest land` against the shared fake GitHub and local git repositories standing in for github.com (test/land-shared.ts).

import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";

import { GitHub } from "../packages/core/src/github/client";
import { ownQueue, watchPermissions } from "../packages/cli/src/land-watch";
import type {} from "../packages/cli/src/land-watch-fix";
import {
	REPOSITORY,
	git,
	QUEST,
	LAUNCH,
	Forge,
	queued,
	report,
	shown,
	queueSetup,
	behind,
} from "./land-shared";

describe.skipIf(process.platform === "win32")("the watcher's own queue", () => {
	const setup = queueSetup;
	// moq-dev/quest#342: GitHub already showed the queue's base merge as the head, but still called it
	// conflicting from the pin's mergeability.
	test.each(["false", "dirty"])(
		"a prepared head's stale conflict report (mergeable %s) is retried rather than dropped",
		async (mode) => {
			const context = setup();
			const { forge, pass, pauses } = context;
			const pull = await behind(context);
			const pin = pull.head;
			pull.mergeRefusals = [
				{ status: 405, message: "Pull Request has merge conflicts" },
			];
			let attempts = 0;
			forge.beforeMerge = () => {
				attempts++;
				// GitHub settles by the second attempt.
				pull.mergeable = attempts === 1 && mode === "false" ? false : undefined;
				pull.mergeableState =
					attempts === 1 && mode === "dirty" ? "dirty" : undefined;
			};
			expect(await pass()).toEqual(["landed 1"]);
			// Both attempts merge the queue's merge, which GitHub already showed, never the pin.
			expect(forge.merges.map(({ body }) => body.sha)).toEqual([
				pull.head,
				pull.head,
			]);
			expect(pull.head).not.toBe(pin);
			expect(pauses).toEqual([500]);
			expect(forge.comment(1)).toBeUndefined();
		},
	);

	// GitHub can refuse the merge while recomputing mergeability for a newly prepared head.
	test("a prepared head's 405 not mergeable while GitHub recomputes is retried until it merges", async () => {
		const context = setup();
		const { forge, pass, pauses } = context;
		const pull = await behind(context);
		pull.mergeRefusals = [
			{ status: 405, message: "Pull Request is not mergeable" },
			{ status: 405, message: "Pull Request is not mergeable" },
		];
		expect(await pass()).toEqual(["landed 1"]);
		expect(pauses).toEqual([500, 1000]);
		expect(forge.comment(1)).toBeUndefined();
	});

	test("a prepared head's 405 not mergeable that persists is ejected with what GitHub reported", async () => {
		const context = setup();
		const { forge, pass, pauses } = context;
		const pull = await behind(context);
		pull.mergeRefusals = Array.from({ length: 6 }, () => ({
			status: 405 as const,
			message: "Pull Request is not mergeable",
		}));
		expect(await pass()).toEqual(["refused 1"]);
		expect(pauses).toEqual([500, 1000, 2000, 4000, 8000]);
		expect(forge.comment(1)).toContain("mergeable true, mergeable_state clean");
		expect(pull.merged).toBeFalsy();
	});

	test("a 405 not mergeable with no gate push is ejected without a retry", async () => {
		const { forge, pass, pauses } = setup();
		const pull = forge.pull("One", { "one.txt": "1\n" });
		await pass();
		report(forge, 1, "SUCCESS");
		pull.mergeRefusals = [
			{ status: 405, message: "Pull Request is not mergeable" },
		];
		expect(await pass()).toEqual(["refused 1"]);
		expect(pauses).toEqual([]);
	});

	test("a prepared head GitHub keeps calling conflicting stays queued, and the next pass lands it", async () => {
		const context = setup();
		const { forge, pass, pauses } = context;
		const pull = await behind(context);
		pull.mergeRefusals = Array.from({ length: 6 }, () => ({
			status: 405 as const,
			message: "Pull Request has merge conflicts",
		}));
		pull.mergeable = false;
		await expect(pass()).rejects.toThrow("mergeability did not settle");
		expect(pauses).toEqual([500, 1000, 2000, 4000, 8000]);
		expect(forge.comment(1)).toBeUndefined();
		expect(pull.landing).toBe(true);
		// Once GitHub settles, the next pass accepts the queue's recorded merge and lands it.
		pull.mergeable = undefined;
		expect(await pass()).toEqual(["landed 1"]);
		expect(pull.merged).toBe(true);
	});

	test("a squash tree mismatch logs CRITICAL, stays merged, and the next pick builds on it", async () => {
		const { forge, pass, warnings } = setup();
		const one = forge.pull("One", { "one.txt": "1\n" });
		forge.pull("Two", { "two.txt": "2\n" });
		forge.mismatch = 1;
		await pass();
		report(forge, 1, "SUCCESS");
		expect(await pass()).toEqual(["landed 1"]);
		expect(one.merged).toBe(true);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("CRITICAL");
		expect(warnings[0]).toContain("but the tested one is");
		expect(forge.comment(1)).toBeUndefined();
		forge.mismatch = undefined;
		expect(await pass()).toEqual(["building 2"]);
		expect(git(forge.origin, "rev-parse", `${queued(forge, 2)!}^2`)).toBe(
			one.squash,
		);
	});

	test("a merge commit with another second parent logs CRITICAL and stays merged", async () => {
		const { forge, pass, warnings } = setup({ method: "merge" });
		const one = forge.pull("One", { "one.txt": "1\n" });
		forge.stranger = 1;
		await pass();
		report(forge, 1, "SUCCESS");
		expect(await pass()).toEqual(["landed 1"]);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("CRITICAL: GitHub merge #1");
		expect(warnings[0]).toContain(
			`its second parent must be the landed head ${one.head}`,
		);
		expect(one.merged).toBe(true);
	});

	test("a prepared tree mismatch logs CRITICAL and ejects tree_mismatch, and the next pick still builds", async () => {
		const { forge, pass, warnings } = setup();
		// The PR and the base both edit the epic, so preparing the PR's merge runs the quest merge driver.
		const one = forge.pull("Add b", {
			"quest/m0/launch.md": LAUNCH(["a", "b"]),
			"quest/m0/b.md": QUEST("B"),
		});
		forge.advance({
			"quest/m0/launch.md": LAUNCH(["a", "c"]),
			"quest/m0/c.md": QUEST("C"),
		});
		const pin = one.head;
		forge.pull("Two", { "two.txt": "2\n" });
		await pass();
		report(forge, 1, "SUCCESS");
		// After the build, the driver resolves differently than it did for the build.
		const quest = join(process.env.PATH!.split(":")[0], "quest");
		renameSync(quest, `${quest}.real`);
		writeFileSync(
			quest,
			`#!/bin/sh\n'${quest}.real' "$@" || exit\nif [ "$1" = resolve ]; then echo drift >> "$2"; fi\n`,
			{
				mode: 0o755,
			},
		);
		try {
			expect(await pass()).toEqual(["refused 1"]);
		} finally {
			renameSync(`${quest}.real`, quest);
		}
		expect(forge.merges).toEqual([]);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("CRITICAL");
		expect(forge.comment(1)).toContain("differs from tested");
		expect(forge.comment(1)).toContain("<!-- quest land: tree_mismatch -->");
		expect(one.head).toBe(pin);
		expect(one.landing).toBeFalsy();
		expect(shown(forge)[1]).toBe("failure Removed from the queue");
		expect(await pass()).toEqual(["building 2"]);
	});

	test("scopes each merge token to workflows only when its PR changes one", async () => {
		const { forge, pass, scopes } = setup({}, true);
		forge.pull("Code", { "code.txt": "two" });
		forge.pull("Workflow", { ".github/workflows/one.yml": "one" });
		for (const number of [1, 2]) {
			expect(await pass()).toEqual([`building ${number}`]);
			report(forge, number, "SUCCESS");
			expect(await pass()).toEqual([`landed ${number}`]);
		}
		expect(scopes).toEqual([false, true]);
	});

	test("scopes the merge token to workflows when the queue's own base merge brings a workflow change", async () => {
		const { forge, pass, scopes } = setup({}, true);
		forge.pull("Behind", { "code.txt": "one" });
		// The base changes a workflow after the PR branched, so the queue merges it into the PR's head.
		forge.advance({ ".github/workflows/ci.yml": "on: push\n" });
		await pass();
		report(forge, 1, "SUCCESS");
		expect(await pass()).toEqual(["landed 1"]);
		// The squash changes no workflow, but GitHub refuses an App's merge of a PR whose commits do.
		expect(scopes).toEqual([true]);
	});

	test("scopes the merge token to workflows when the author's own base merge brought a workflow change", async () => {
		const { forge, pass, scopes } = setup({}, true);
		forge.pull("Merged main", { "code.txt": "one" });
		forge.advance({ ".github/workflows/ci.yml": "on: push\n" });
		// The head is up to date, so the queue merges nothing; the workflow change is in the PR's own commits.
		forge.mergeMain(1);
		await pass();
		report(forge, 1, "SUCCESS");
		expect(await pass()).toEqual(["landed 1"]);
		expect(scopes).toEqual([true]);
	});
});

test("the watcher picks its queue from the base's rules each pass", async () => {
	const forge = new Forge();
	const deps = await forge.deps();
	expect(await ownQueue(new GitHub(deps), REPOSITORY, "main")).toBe(true);
	forge.repo.rules = [{ type: "merge_queue", parameters: {} }];
	expect(await ownQueue(new GitHub(deps), REPOSITORY, "main")).toBe(false);
	expect(watchPermissions(false, true).api).toMatchObject({
		checks: "write",
		actions: "write",
	});
	expect(watchPermissions(true).api).not.toHaveProperty("checks", "write");
});
