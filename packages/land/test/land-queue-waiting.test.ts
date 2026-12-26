// The picks the own queue holds, drops, or keeps waiting, and how it tells their authors.

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GitHub, memoryResponseCache } from "@kixel-ai/quest-github/client";
import { pin, QUEUE_CHECK } from "@kixel-ai/quest-github/land";
import type { Pull } from "@kixel-ai/quest-test-support/github";
import { MergeWorktree } from "../src/land";
import { type Alert, Alerts, QUEUE_GRACE } from "../src/land-alerts";
import { activeBuildChanged, ownPass } from "../src/land-queue";
import { readRemoval } from "../src/land-recovery";
import { queueAlertDue, watchPermissions } from "../src/land-watch";
import { git, LAUNCH, members, QUEST, questOnPath, queued, queueSetup, REPOSITORY, report, shown } from "./land-shared";

questOnPath();

describe("the watcher's own queue's waiting picks", () => {
	test("a conflict the quest merge driver cannot merge is dropped before any build", async () => {
		const { forge, queue, pass } = queueSetup();
		forge.pull("Clash", { "code.txt": "one\nII\nthree\n" });
		forge.advance({ "code.txt": "one\n2\nthree\n" });
		expect(await pass()).toEqual(["removed 1", "handback 1"]);
		expect(readRemoval(queue.state, 1)!.reason).toBe("merge_conflict");
		expect(forge.repo.pulls[0]!.comments![0]!.body).toContain(`because it conflicts with`);
		expect(queued(forge)).toBeNull();
	});

	test("a pick waiting on a required approval shows it, and builds once approved", async () => {
		const { forge, pass } = queueSetup();
		const pick = forge.pull("Unapproved", { "one.txt": "1\n" }, { pull: { review: "REVIEW_REQUIRED" } });
		expect(await pass()).toEqual([]);
		expect(shown(forge)).toEqual({ 1: "queued Waiting" });
		const run = forge.repo.checkRuns!.filter((item) => item.name === QUEUE_CHECK).at(-1)!;
		expect(String(run.output.summary)).toContain("an approving review, which main requires");
		pick.review = "APPROVED";
		expect(await pass()).toEqual(["building 1"]);
	});

	test("a waiting pick's check follows what it still waits for", async () => {
		const { forge, pass } = queueSetup();
		const pick = forge.pull("Both", { "one.txt": "1\n" }, { pull: { review: "REVIEW_REQUIRED", runs: [] } });
		const summary = () =>
			String(forge.repo.checkRuns!.filter((item) => item.name === QUEUE_CHECK).at(-1)!.output.summary);
		await pass();
		expect(summary()).toContain(
			"the required check or workflow `test` to pass, an approving review, which main requires",
		);
		pick.review = "APPROVED";
		await pass();
		expect(summary()).toContain("the required check or workflow `test` to pass.");
		expect(summary()).not.toContain("approving review");
	});

	test("a pick missing its required checks because it conflicts with the base is dropped, once", async () => {
		const { forge, queue, pass } = queueSetup();
		// GitHub runs no PR workflow on a conflicting head, so its required check never reports.
		forge.pull("Clash", { "code.txt": "one\nII\nthree\n" }, { pull: { runs: [] } });
		forge.advance({ "code.txt": "one\n2\nthree\n" });
		expect(await pass()).toEqual(["removed 1", "handback 1"]);
		expect(readRemoval(queue.state, 1)!.reason).toBe("merge_conflict");
		expect(forge.repo.pulls[0]!.comments![0]!.body).toContain("because it conflicts with");
		expect(shown(forge)).toEqual({ 1: "failure Removed from the queue" });
		expect(await pass()).toEqual([]);
		expect(queued(forge)).toBeNull();
	});

	test("a waiting pick relinking a quest the base deleted is dropped, so recovery's push runs its checks", async () => {
		const { forge, queue, pass } = queueSetup();
		const start = LAUNCH(["a"]);
		forge.advance({ "quest/m0/gone.md": start });
		// GitHub runs no PR workflow on a conflicting head, so its required check never reports.
		forge.pull(
			"Relink",
			{ "quest/m0/gone.md": `${start}\n## Related\n\n- [A](/quest/m0/a.md)\n` },
			{ pull: { runs: [] } },
		);
		forge.advance({ "quest/m0/gone.md": null });
		expect(await pass()).toContain("removed 1");
		expect(readRemoval(queue.state, 1)!.reason).toBe("merge_conflict");
		expect(queued(forge)).toBeNull();
	});

	test.each([
		[
			"closed",
			(pull: Pull) => {
				pull.closed = true;
			},
		],
		["disarmed", (pull: Pull) => void delete pull.autoMerge],
		[
			"re-armed",
			(pull: Pull) => {
				pull.autoMerge = { ...pull.autoMerge!, enabledAt: "2026-10-26T00:01:00Z" };
			},
		],
		[
			"pushed",
			(pull: Pull, origin: string) => {
				const tip = git(origin, "commit-tree", `${pull.head}^{tree}`, "-p", pull.head!, "-m", "fix");
				git(origin, "update-ref", `refs/heads/${pull.branch}`, tip);
			},
		],
		[
			"held",
			(pull: Pull) => {
				pull.labels = ["quest:active"];
			},
		],
	] as const)("a conflicting waiting pick %s after the queue read it is not dropped", async (_, change) => {
		const { forge, queue, pass, intercept } = queueSetup();
		const pick = forge.pull("Clash", { "code.txt": "one\nII\nthree\n" }, { pull: { runs: [] } });
		forge.advance({ "code.txt": "one\n2\nthree\n" });
		// Withdrawn between the queue's read of its picks and the triage's live read of this one.
		let read = false;
		intercept.push((url, real) => {
			if (read || !url.endsWith("/graphql")) return;
			return real().then(async (response) => {
				if ((await response.clone().text()).includes('"queue"')) {
					read = true;
					change(pick, forge.origin);
				}
				return response;
			});
		});
		await pass();
		expect(read).toBe(true);
		expect(readRemoval(queue.state, 1)).toBeUndefined();
		expect(forge.comment(1)).toBeUndefined();
	});

	test.each([
		["a fork's", {}],
		["an uncleared contributor's", { security: undefined }],
	] as const)("%s conflicting waiting pick is left for its author, not dropped", async (_, options) => {
		const { forge, queue, pass } = queueSetup();
		forge.pull(
			"Clash",
			{ "code.txt": "one\nII\nthree\n" },
			{ contributor: "outside", edits: true, pull: { ...options, runs: [] } },
		);
		forge.advance({ "code.txt": "one\n2\nthree\n" });
		expect(await pass()).toEqual([]);
		expect(readRemoval(queue.state, 1)).toBeUndefined();
		expect(shown(forge)).toEqual({ 1: "queued Waiting" });
	});

	test("a pick missing its required checks that merges cleanly is logged once per head and base, and never built", async () => {
		const { forge, queue, pass } = queueSetup();
		const pick = forge.pull("Quiet", { "one.txt": "1\n" }, { pull: { runs: [] } });
		expect(await pass()).toEqual(["waiting 1"]);
		expect(await pass()).toEqual([]);
		expect(shown(forge)).toEqual({ 1: "queued Waiting" });
		expect(queued(forge)).toBeNull();
		expect(readRemoval(queue.state, 1)).toBeUndefined();
		// The base moving checks it again.
		forge.advance({ "other.txt": "moved\n" });
		expect(await pass()).toEqual(["waiting 1"]);
		expect(await pass()).toEqual([]);
		// So does a new head, armed again at its pin.
		const again = git(forge.origin, "commit-tree", `${pick.head}^{tree}`, "-p", pick.head!, "-m", "again");
		git(forge.origin, "update-ref", `refs/heads/${pick.branch}`, again);
		pick.autoMerge = { enabledAt: "2026-10-26T00:01:00Z", commitBody: pin(again) };
		expect(await pass()).toEqual(["waiting 1"]);
		expect(pick.merged).toBeFalsy();
	});

	test("a pick armed behind a build is dropped for a conflict with the base, or ejected for its culprit line, before that build ends", async () => {
		const { forge, queue, pass } = queueSetup();
		forge.pull("Building", { "one.txt": "1\n" });
		forge.pull("Clash", { "code.txt": "one\nII\nthree\n" });
		forge.pull(
			"Malformed",
			{ "three.txt": "3\n" },
			{ pull: { runs: [], body: "## Caused by\n\n- [upstream/project#8](u) - dropped a row (found by check)" } },
		);
		forge.pull("Unapproved", { "code.txt": "one\nIV\nthree\n" }, { pull: { review: "REVIEW_REQUIRED" } });
		forge.pull("Clean", { "five.txt": "5\n" });
		forge.advance({ "code.txt": "one\n2\nthree\n" });
		const lines = await pass();
		expect(lines.slice(0, 4)).toEqual(["building 1", "ejected 3", "removed 2", "removed 4"]);
		// Recovery reads its records in directory order.
		expect(lines.slice(4).sort()).toEqual(["handback 2", "handback 4"]);
		expect(readRemoval(queue.state, 2)!.reason).toBe("merge_conflict");
		expect(forge.comment(3)).toContain("<!-- quest land: caused_by -->");
		expect(members(forge)).toEqual([1]);
		expect(shown(forge)[5]).toBe("queued Position 1 of 1");
		// Nothing is checked again on the same base.
		expect(await pass()).toEqual([]);
		// The landing moves the base under the clean pick, which builds next.
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 1"]);
		expect(await pass()).toEqual(["building 5"]);
	});

	test("alerts once for each drop no repair resolves, never holding up the queue", async () => {
		const posts: { headers: Headers; alert: Alert }[] = [];
		const { forge, queue, pass } = queueSetup();
		let clock = 0;
		// A receiver that never answers holds nothing up.
		let answer = () => {};
		const answered = new Promise<void>((resolve) => {
			answer = resolve;
		});
		let reached = () => {};
		const alerts = new Alerts({ url: "https://alerts.example/alerts", token: "secret" }, queue.state, {
			fetch: (async (_, init) => {
				posts.push({ headers: new Headers(init?.headers), alert: JSON.parse(String(init?.body)) });
				reached();
				await answered;
				return Response.json({ action: "started", threadId: "t" }, { status: 201 });
			}) as typeof fetch,
			now: () => clock,
			warn: () => {},
			stillDue: async (check) => queueAlertDue(new GitHub(await forge.deps(watchPermissions(true).api, true)), check),
		});
		queue.alerts = alerts;
		/** Pass the grace, until the one drop then due reaches the receiver. */
		const grace = async () => {
			const sent = new Promise<void>((resolve) => {
				reached = resolve;
			});
			clock += QUEUE_GRACE;
			alerts.flush();
			await sent;
		};
		const one = forge.pull("One", { "one.txt": "1\n" });
		forge.pull(
			"Two",
			{ "two.txt": "2\n" },
			{ pull: { body: "## Caused by\n\n- [upstream/project#8](u) - dropped a row (found by check)" } },
		);
		forge.pull("Three", { "three.txt": "3\n" });
		expect(await pass()).toEqual(["ejected 2", "building 1"]);
		await grace();
		report(forge, "FAILURE", "quest: test:packages/land failed\n");
		expect(await pass()).toEqual(["removed 1", "building 3", "handback 1"]);
		expect(posts).toHaveLength(1);
		await grace();
		expect(posts.map(({ alert }) => [alert.key, alert.event])).toEqual([
			["queue:upstream/project:2", "caused_by"],
			["queue:upstream/project:1", "failed_checks"],
		]);
		const [, { headers, alert }] = posts as [unknown, (typeof posts)[0]];
		expect(headers.get("authorization")).toBe("Bearer secret");
		expect(Object.keys(alert).sort()).toEqual(["body", "event", "key", "ref", "repo", "source", "title", "url"]);
		expect(alert).toMatchObject({ source: "queue", repo: "upstream/project", ref: "main" });
		expect(alert.url).toEndWith("/pull/1");
		expect(alert.body).toContain(one.head!);
		expect(alert.body).toContain("- Queue / Build at step Test, failing test:packages/land: https://");
		// A person's withdrawal is no failure to fix.
		forge.repo.pulls[2]!.landing = false;
		delete forge.repo.pulls[2]!.autoMerge;
		expect(await pass()).toEqual(["left 3"]);
		answer();
		clock += QUEUE_GRACE;
		alerts.flush();
		await alerts.settled();
		expect(posts).toHaveLength(2);
	});

	test("a waiting pick that conflicts only with a pick ahead of it, not the base, keeps waiting", async () => {
		const { forge, queue, pass } = queueSetup();
		forge.pull("Ahead", { "code.txt": "one\nII\nthree\n" });
		forge.pull("Behind", { "code.txt": "one\n2\nthree\n" }, { pull: { runs: [] } });
		expect(await pass()).toEqual(["building 1", "waiting 2"]);
		expect(readRemoval(queue.state, 2)).toBeUndefined();
		expect(shown(forge)[2]).toBe("queued Waiting");
	});

	test("a merge git itself fails is an error, not a conflict", () => {
		const { queue } = queueSetup();
		const orphan = git(
			queue.root,
			"commit-tree",
			git(queue.root, "hash-object", "-t", "tree", "-w", "/dev/null"),
			"-m",
			"orphan",
		);
		const worktree = new MergeWorktree(queue.root, git(queue.root, "rev-parse", "HEAD"));
		try {
			expect(() => worktree.merge(orphan, git(queue.root, "rev-parse", "HEAD"))).toThrow("failed");
		} finally {
			worktree.close();
		}
	});

	test("a held pick keeps its place unbuilt, and stale queue branches and their runs are cleared on the first pass", async () => {
		const { forge, pass } = queueSetup();
		const one = forge.pull("One", { "one.txt": "1\n" });
		forge.pull("Two", { "two.txt": "2\n" });
		one.labels = ["quest:active"];
		// A build a crashed daemon pushed but never recorded, still running.
		// An older watcher's per-PR build branch, which the candidate replaces.
		const stale = "quest-queue/main/9";
		git(forge.origin, "update-ref", `refs/heads/${stale}`, forge.main());
		forge.repo.actionRuns ??= [];
		forge.repo.actionRuns.push({
			id: 99,
			name: "Queue",
			head_branch: stale,
			head_sha: forge.main(),
			status: "in_progress",
			conclusion: null,
			html_url: "https://github.com/upstream/project/actions/runs/99",
			jobs: [],
		});
		expect(await pass()).toEqual(["building 2"]);
		expect(forge.repo.actionRuns![0].conclusion).toBe("cancelled");
		expect(spawnSync("git", ["-C", forge.origin, "rev-parse", `refs/heads/${stale}`]).status).not.toBe(0);
		expect(shown(forge)).toEqual({ 1: "queued Held", 2: "in_progress Building on main" });
	});

	test("a refused drop comment retries independently while the next PR builds", async () => {
		const { forge, pass, refuse } = queueSetup();
		const one = forge.pull("One", { "one.txt": "1\n" });
		await pass();
		report(forge, "FAILURE", "boom\n");
		forge.pull("Two", { "two.txt": "2\n" });
		// GitHub refuses the comment once, after the drop disarmed the PR.
		refuse.push(
			(url, init) => url.endsWith("/issues/1/comments") && init?.method !== "GET" && init?.body !== undefined,
		);
		expect(await pass()).toEqual(["removed 1", "building 2"]);
		expect(one.landing).toBe(false);
		expect(await pass(1)).toEqual(["handback 1"]);
		expect(await pass(2)).toEqual([]);
		expect(one.comments!.filter(({ body }) => body.includes("the queue removed this pull request"))).toHaveLength(1);
	});

	test("drops a pick's list links to a quest the base finished and unlinks its prose ones, in the tested and the landed head", async () => {
		const { forge, pass } = queueSetup();
		forge.advance({ "quest/m0/launch.md": LAUNCH(["a", "b"]), "quest/m0/b.md": QUEST("B") });
		const pull = forge.pull("Plan c", {
			"quest/m0/launch.md": LAUNCH(["a", "b", "c"]),
			"quest/m0/c.md": `${QUEST("C")}\n## Required\n\n- [B](/quest/m0/b.md) - b first\n`,
			"quest/m0/a.md": `${QUEST("A")}\n## Plan\n\nAfter [B](/quest/m0/b.md).\n\n## Related\n\n- [B](/quest/m0/b.md) - b\n- [C](/quest/m0/c.md) - c\n`,
		});
		const pin = pull.head!;
		// The base finishes b after the PR was queued, leaving both of its links to b dangling.
		forge.advance({ "quest/m0/launch.md": LAUNCH(["a"]), "quest/m0/b.md": null });
		const base = forge.main();
		expect(await pass()).toEqual(["building 1"]);
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 1"]);
		// c is no longer blocked, and a keeps its other link and its prose's text.
		expect(git(forge.origin, "show", "main:quest/m0/c.md")).toBe(QUEST("C").trim());
		expect(git(forge.origin, "show", "main:quest/m0/a.md")).toBe(
			`${QUEST("A")}\n## Plan\n\nAfter B.\n\n## Related\n\n- [C](/quest/m0/c.md) - c`,
		);
		expect(pull.head).not.toBe(pin);
		expect(git(forge.origin, "show", "-s", "--format=%P", pull.head!)).toBe(base);
		expect(git(forge.origin, "show", "-s", "--format=%B", pull.head!)).toContain(
			"Dropped links to quests the base finished from quest/m0/a.md, quest/m0/c.md.",
		);
	});

	test("ownPass returns structured pass states and activeBuildChanged uses conditional REST polls", async () => {
		const { forge, queue } = queueSetup();
		let clock = Date.parse("2026-04-12T12:00:00Z");
		const statuses: number[] = [];
		const baseDeps = await forge.deps({ checks: "write", actions: "write", statuses: "read" });
		const cache = memoryResponseCache();
		const deps = {
			...baseDeps,
			cache,
			now: () => clock,
			warn: () => {},
			sleep: async () => {},
			fetch: (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
				const req = new Request(input, init);
				const res = await baseDeps.fetch(input, init);
				if (req.method === "GET" && new URL(req.url).pathname.endsWith("/check-runs")) statuses.push(res.status);
				return res;
			}) as typeof fetch,
		};
		queue.token = async () => deps.token;

		// Empty queue is idle with no active build snapshot.
		const idle = await ownPass(REPOSITORY, "main", queue, deps);
		expect(idle.state).toBe("idle");
		expect(idle.activeBuild).toBeUndefined();

		// Starting a build returns active with an activeBuild digest primed from REST.
		forge.pull("Adaptive", { "adaptive.txt": "yes\n" });
		const started = await ownPass(REPOSITORY, "main", queue, deps);
		forge.settle();
		const sha = queued(forge)!;
		forge.repo.commitRuns ??= {};
		forge.repo.commitRuns[sha] = [];
		expect(started.state).toBe("active");
		expect(started.activeBuild?.commit).toBe(sha);
		expect(started.activeBuild?.checkStatuses).toBe(true);
		expect(started.activeBuild?.digest).toMatch(/^[0-9a-f]{64}$/);
		const statePath = join(queue.state, "queue.json");
		const savedState = readFileSync(statePath, "utf8");
		const secondaryOnly = JSON.parse(savedState) as { active?: unknown; secondary?: unknown };
		secondaryOnly.secondary = secondaryOnly.active;
		delete secondaryOnly.active;
		writeFileSync(statePath, JSON.stringify(secondaryOnly));
		expect(await activeBuildChanged(REPOSITORY, queue, { ...started.activeBuild!, commits: undefined }, deps)).toBe(
			false,
		);
		writeFileSync(statePath, savedState);

		// Unchanged lightweight polls revalidate with 304 Not Modified right from the first poll.
		expect(await activeBuildChanged(REPOSITORY, queue, started.activeBuild!, deps)).toBe(false);
		expect(await activeBuildChanged(REPOSITORY, queue, started.activeBuild!, deps)).toBe(false);
		expect(statuses).toEqual([200, 304, 304, 304]);

		// A passing check run changes the digest, wakes immediately, and landing returns immediate.
		clock += 10_000;
		report(forge, "SUCCESS");
		expect(await activeBuildChanged(REPOSITORY, queue, started.activeBuild!, deps)).toBe(true);
		const landed = await ownPass(REPOSITORY, "main", queue, deps);
		expect(landed.state).toBe("immediate");
		expect(landed.activeBuild).toBeUndefined();
		expect(landed.lines.some((line) => line.startsWith("landed 1 "))).toBe(true);
	});
});
