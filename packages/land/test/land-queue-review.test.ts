// What the own queue asks of a pick's reviews, signals, and threads, as it admits the pick and again as it lands it,
// against the shared fake GitHub (test/land-shared.ts).

import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Pull } from "@kixel-ai/quest-test-support/github";
import { saveRed } from "../src/land-watch-red";
import { git, pickFiles, questOnPath, queued, queueSetup, report, shown } from "./land-shared";

questOnPath();

const WORKFLOW = { ".github/workflows/ci.yml": "on: push\n" };

/** Change the world once the pass reads the candidate's checks, after it checked each pick. */
function whileBuilding({ intercept, forge }: ReturnType<typeof queueSetup>, change: () => void): void {
	const tested = queued(forge)!;
	let done = false;
	intercept.push((url) => {
		if (!done && url.includes(`/commits/${tested}/check-runs`)) {
			done = true;
			change();
		}
		return undefined;
	});
}

describe("the own queue's reviews", () => {
	test("ejects a writer's protected pick no review covers, and lands a reviewed one whose head it moves", async () => {
		const { forge, pass } = queueSetup();
		const bare = pickFiles(forge.pull("Bare", WORKFLOW, { pull: { reviewed: null } }));
		const covered = pickFiles(forge.pull("Covered", WORKFLOW));
		expect(await pass()).toEqual(["ejected 1", "building 2"]);
		expect(bare.landing).toBe(false);
		expect(forge.comment(1)).toContain(
			`${bare.head} needs a review of its own, since it changes .github/workflows/ci.yml`,
		);
		expect(forge.comment(1)).toContain("<!-- quest land: unreviewed -->");
		const tested = queued(forge)!;
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 2"]);
		expect([covered.merged, covered.head, forge.main()]).toEqual([true, tested, tested]);
	});

	test.each([false, true])("an interrupted ejection posts once on restart, comment accepted: %s", async (accepted) => {
		const stop = new AbortController();
		const { forge, queue, pass, intercept } = queueSetup({ stop: stop.signal });
		const pull = forge.pull(
			"Edited",
			{ "edited.txt": "e\n" },
			{
				contributor: "outside",
				edits: true,
				pull: { body: "Fix." },
			},
		);
		expect(await pass()).toEqual(["building 1"]);
		pull.security = { pass: "clear", body: "Fix." };
		pull.body = "Changed after clearance.";
		intercept.push((url, real) => {
			if (!url.endsWith("/issues/1/comments")) return;
			return (async () => {
				if (accepted) await real();
				stop.abort();
				throw stop.signal.reason;
			})();
		});
		await expect(pass()).rejects.toMatchObject({ name: "AbortError" });
		expect(pull.landing).toBe(false);
		intercept.length = 0;
		queue.stop = undefined;
		expect(await pass()).toEqual(["ejected 1"]);
		expect(await pass()).toEqual([]);
		expect(pull.comments!.filter(({ body }) => body.includes("<!-- quest land: security_pass -->"))).toHaveLength(1);
		expect(shown(forge)[1]).toBe("failure Removed from the queue");
	});

	test("reads a pick's changed paths and its review once while neither commit moves", async () => {
		const { forge, pass, intercept } = queueSetup();
		forge.pull("Plain", { "one.txt": "1\n" });
		pickFiles(forge.pull("Protected", WORKFLOW));
		let compares = 0;
		intercept.push((url) => {
			if (url.includes("/compare/")) compares++;
			return undefined;
		});
		await pass();
		expect(compares).toBeGreaterThan(0);
		compares = 0;
		await pass();
		expect(compares).toBe(0);
	});

	test("a review withdrawn while the candidate builds gives it up, and the next pass ejects the pick", async () => {
		const context = queueSetup();
		const { forge, pass } = context;
		const pull = pickFiles(forge.pull("Protected", WORKFLOW));
		await pass();
		const base = forge.main();
		report(forge, "SUCCESS");
		whileBuilding(context, () => {
			pull.reviewed = null;
		});
		expect(await pass()).toEqual(["refused 1"]);
		expect(await pass()).toEqual(["ejected 1"]);
		expect(forge.comment(1)).toContain("<!-- quest land: unreviewed -->");
		expect(forge.main()).toBe(base);
	});

	test.each(["FAILURE", "ERROR"])(
		"a review that ends in %s after the arming blocks an unprotected pick",
		async (state) => {
			const context = queueSetup();
			const { forge, pass } = context;
			const pull = forge.pull("One", { "one.txt": "1\n" });
			await pass();
			const base = forge.main();
			report(forge, "SUCCESS");
			whileBuilding(context, () => {
				pull.runs!.push({ name: "quest review", conclusion: state, url: "https://review.test", context: true });
			});
			expect(await pass()).toEqual(["refused 1"]);
			expect(await pass()).toEqual(["ejected 1"]);
			expect(forge.comment(1)).toContain(`the quest review status on ${pull.head} is ${state.toLowerCase()}`);
			expect(forge.comment(1)).toContain("<!-- quest land: unreviewed -->");
			expect(forge.main()).toBe(base);
		},
	);

	const signals: [string, string, (pull: Pull) => void][] = [
		[
			"a maintainer decision",
			"unanswered_signal",
			(pull) => {
				pull.comments = [
					{ author: "maintainer", body: "Maintainer decision: use the other API", at: "2026-11-07T12:00:00Z" },
				];
			},
		],
		[
			"an unresolved thread",
			"unresolved_conversations",
			(pull) => {
				pull.threads = [{ path: "one.txt", line: 1, comments: [] }];
			},
		],
	];
	for (const [what, reason, arrive] of signals)
		for (const moved of [false, true])
			test(`${what} that arrives ${moved ? "after the heads moved" : "while the candidate builds"} stops the landing`, async () => {
				const context = queueSetup();
				const { forge, pass, hooks } = context;
				forge.repo.rules = [
					{ type: "pull_request", ruleset_id: 1, parameters: { required_review_thread_resolution: true } },
				];
				const pull = forge.pull("One", { "one.txt": "1\n" });
				const head = pull.head!;
				await pass();
				const base = forge.main();
				report(forge, "SUCCESS");
				// The landing's first token is the head move's, after its first check of every pick.
				if (moved) hooks.token = () => arrive(pull);
				else whileBuilding(context, () => arrive(pull));
				expect(await pass()).toEqual(["refused 1"]);
				hooks.token = undefined;
				expect([forge.main(), forge.ref("upstream/project", "refs/heads/topic-1")]).toEqual([base, head]);
				expect(await pass()).toEqual(["ejected 1"]);
				expect(forge.comment(1)).toContain(`<!-- quest land: ${reason} -->`);
			});

	test("waits for GitHub's commit list to name a moved head before reading its signals", async () => {
		const { forge, pass, intercept, pauses } = queueSetup();
		const pull = forge.pull("One", { "one.txt": "1\n" });
		const head = pull.head!;
		await pass();
		const tested = queued(forge)!;
		report(forge, "SUCCESS");
		// The head field catches up on the push first; the commit list still ends at the old head until a pause passes.
		intercept.push((url, real) =>
			url.endsWith("/graphql")
				? real().then(async (response) => {
						const text = await response.text();
						return new Response(pauses.length > 0 ? text : text.replaceAll(`"oid":"${tested}"`, `"oid":"${head}"`));
					})
				: undefined,
		);
		expect(await pass()).toEqual(["landed 1"]);
		expect(pauses).toEqual([500]);
		expect(forge.main()).toBe(tested);
	});

	test("a protected pick the watcher regenerated is admitted by the reviewed head's pass", async () => {
		const context = queueSetup();
		const { forge, queue, pass, intercept, warnings } = context;
		queue.generator = join(queue.state, "generator");
		writeFileSync(queue.generator, '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
		forge.advance({
			"quest.toml": '[land.generated]\npaths = ["nix"]\ncommand = ["sh", "-c", "cat lock > nix/hash"]\n',
			lock: "1\n",
			"nix/hash": "1\n",
		});
		const pull = pickFiles(forge.pull("Bump", { ...WORKFLOW, lock: "2\n", "nix/hash": "2\n" }));
		const reviewed = pull.head!;
		forge.advance({ "nix/hash": "base\n" });
		// The review stays on the head it read, and GitHub answers for the commit the watcher wrote.
		let status: { commit: { oid: string } } | undefined;
		intercept.push((url, real) => {
			const commit = /\/git\/commits\/([0-9a-f]{40})$/.exec(url)?.[1];
			if (commit)
				return Promise.resolve(
					Response.json({
						sha: commit,
						parents: git(forge.origin, "log", "-1", "--format=%P", commit)
							.split(" ")
							.map((sha) => ({ sha })),
					}),
				);
			if (!url.endsWith("/graphql")) return;
			return real().then(async (response) => {
				const body = (await response.json()) as {
					data?: { repository?: { pullRequest?: { commits?: { nodes: { commit: { oid: string } }[] } } } };
				};
				const commits = body.data?.repository?.pullRequest?.commits;
				if (commits?.nodes[0]?.commit.oid === reviewed) status = commits.nodes[0];
				else if (commits && status) commits.nodes = [status];
				return Response.json(body);
			});
		});
		expect(await pass()).toEqual(["removed 1"]);
		// The review is read once at its own head before the conflict, so the fixture can keep serving it.
		expect(status).toBeDefined();
		await queue.running!.done;
		const requeued = await pass();
		expect([requeued, warnings]).toEqual([["requeued 1"], []]);
		expect(pull.head).not.toBe(reviewed);
		expect(git(forge.origin, "log", "-1", "--format=%P", pull.head!).split(" ")[0]).toBe(reviewed);
		// A restarted daemon remembers no verdict, so it proves the regeneration again.
		queue.reviewed = undefined;
		expect(await pass()).toEqual(["building 1"]);
	});

	test("a watcher filing is admitted without a review status", async () => {
		const { forge, queue, pass } = queueSetup();
		const pull = forge.pull(
			"Filing",
			{ "quest/m0/red/unit.md": "# [S] Red\n\n## Goal\n\nFix it.\n" },
			{ branch: "quest-land/red-unit-123456789abc", pull: { reviewed: null } },
		);
		saveRed(queue.state, {
			automations: [],
			handled: {},
			filings: [
				{
					suite: "unit",
					quest: "quest/m0/red/unit.md",
					head: pull.head!,
					base: { ref: "main", sha: forge.main() },
					branch: pull.branch,
				},
			],
		});
		expect(await pass()).toEqual(["building 1", "red filed"]);
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 1"]);
	});
});
