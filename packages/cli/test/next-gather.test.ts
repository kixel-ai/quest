// The order of `quest next`'s actions, when it asks a session to rotate, and what it reads.

import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { commit } from "@kixel-ai/quest-core/test/git-history";
import * as github from "@kixel-ai/quest-github/claims";
import * as files from "@kixel-ai/quest-github/files";
import * as trust from "@kixel-ai/quest-github/review-trust";
import * as status from "@kixel-ai/quest-github/status";
import type { ClaimDependencies, Upstream } from "../src/pr/claims";
import { logCompaction, saveLoop } from "../src/pr/loop";
import { gather, rotation } from "../src/pr/next/gather";
import { nextLine } from "../src/pr/next/render";
import { cacheRunawaySessions } from "../src/telemetry/health";
import type { PrStateDependencies, PullState as RecordedPull } from "../src/telemetry/pr-state";
import { initRepository, TODAY, Tree, tempDir } from "./fixture";
import {
	AT,
	check,
	facts,
	HEAD,
	LATER,
	listed,
	PULL_WORKFLOW,
	plan,
	pull,
	QUEUE_WORKFLOW,
	recorded,
	tree,
} from "./next-fixture";

afterEach(() => {
	mock.restore();
});

test("finishing outranks starting, the longest idle PR leads, and stalling waits are asked first", () => {
	const docs = tree({
		"a.md": "",
		"gate.md": "\n## Waiting\n\n- Maintainer (action): log in\n",
		"idle.md": "\n## Waiting\n\n- Maintainer (action): log in\n",
		"next.md": "\n## Required\n\n- [Gate](/quest/m0/gate.md) - first\n",
		"new.md": "",
		"orphan.md": "",
	});
	const pulls = [
		pull({ mergeable: "conflicting", idleSince: LATER }, 1),
		pull({ mergeable: "conflicting", idleSince: AT }, 2),
		pull({ afkUnsure: 1 }, 3),
		pull({}, 4),
		pull({ reviewRecord: null }, 5),
	];
	const claims = [{ branch: "quest/m0/orphan", url: null }, ...facts().claims];
	const order = plan(facts({ docs, pulls, claims, waiting: listed(docs) }));
	expect(order.map((item) => `${item.action} ${item.pr?.split("/").at(-1) ?? item.quest}`)).toEqual([
		"merge_candidate 4",
		"dispatch_iterate 2",
		"dispatch_iterate 1",
		"dispatch_review 5",
		"ask_human quest/m0/gate.md",
		"ask_human 3",
		"ask_human quest/m0/idle.md",
		"dispatch_start quest/m0/new.md",
		"wait quest/m0/orphan.md",
	]);
});

test("without the base's quests, as when they are invalid, PRs still get their actions", () => {
	const pulls = [pull({}, 1), pull({ mergeable: "conflicting" }, 2)];
	const found = plan(facts({ docs: [], pulls }));
	expect(found.map(({ action, quest }) => [action, quest])).toEqual([
		["merge_candidate", null],
		["dispatch_iterate", null],
	]);
	expect(found[0]!.judge.map(({ gate }) => gate)).toContain("untracked_feature");
});

test("a compacted or runaway session is asked to rotate ahead of every other action, and no other session is", () => {
	const env = { XDG_STATE_HOME: tempDir(), CLAUDE_CODE_SESSION_ID: "s1" };
	const root = initRepository();
	expect(rotation(env, root)).toEqual([]);
	logCompaction(env, { harness: "claude", session: "s1" });
	logCompaction(env, { harness: "claude", session: "s1" });
	cacheRunawaySessions(env, { count: 1, sessions: [{ harness: "claude", session: "s1" }] });
	for (const other of [
		{ CLAUDE_CODE_SESSION_ID: "s2" },
		{ CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "s1" },
		{ CLAUDE_CODE_SESSION_ID: "" },
	])
		expect(rotation({ ...env, ...other }, root)).toEqual([]);
	const found = plan(facts({ pulls: [pull()], rotation: rotation(env, root) }));
	expect(found.map(({ action }) => action)).toEqual(["rotate", "merge_candidate"]);
	expect(found[0]).toMatchObject({
		pr: null,
		quest: null,
		reasons: [{ code: "compacted", detail: "2" }, { code: "runaway" }],
	});
	expect(nextLine(found[0]!)).toBe("rotate\t-\tcompacted (2), runaway\t-");
});

test("a coordinator rotates after 60 minutes or 25 rounds of the loop it owns", async () => {
	const root = initRepository();
	const env = { XDG_STATE_HOME: tempDir(), CLAUDE_CODE_SESSION_ID: "s1" };
	const loop = { command: "/quest-run", delegates: [], decisions: [], picks: [], afk: null, retries: {} };
	const owner = { harness: "claude", session: "s1", pid: null };
	const minute = 60_000;
	await saveLoop(root, owner, loop, { now: 0 });
	expect(rotation(env, root, 60 * minute - 1)).toEqual([]);
	expect(rotation(env, root, 60 * minute)).toEqual([{ code: "loop_budget", detail: "60 minutes, 1 rounds" }]);
	expect(rotation({ ...env, CLAUDE_CODE_SESSION_ID: "s2" }, root, 60 * minute)).toEqual([]);
	for (let round = 2; round < 25; round++) await saveLoop(root, owner, loop, { now: minute });
	expect(rotation(env, root, minute)).toEqual([]);
	await saveLoop(root, owner, loop, { now: minute });
	expect(rotation(env, root, minute)).toEqual([{ code: "loop_budget", detail: "1 minutes, 25 rounds" }]);
});

test("plain output keeps one line per action", () => {
	const [item] = plan(facts({ pulls: [pull({ checks: { failing: [check("a\nb")] } })] }));
	expect(nextLine(item!)).toBe("dispatch_iterate\thttps://github.com/o/r/pull/1\tfailed_checks (a\\nb)\t-");
});

test("gather reads a status only for PRs the sweep leaves open, and the base's own workflows and rules", async () => {
	const repo = Tree.committed();
	const base = commit(repo.path, {
		".github/workflows/queue.yml": QUEUE_WORKFLOW,
		".github/workflows/notes.md": "not a workflow",
		"quest.toml": "[repo]\nauto_merge = false\n",
	});
	// An uncommitted workflow never decides.
	repo.write(".github/workflows/pull.yml", PULL_WORKFLOW);
	const sweeps = [
		pull({}, 1).sweep,
		{ ...pull({}, 2).sweep, inMergeQueue: true },
		{ ...pull({}, 3).sweep, idleReason: "held" as const },
		pull({}, 4).sweep,
		pull({}, 5).sweep,
	];
	const body = "## Waiting\n\n- o/r: #9 lands\n";
	// PR 5 closed between the two reads.
	const open = [1, 2, 3, 4].map((number) => ({
		number,
		url: `https://github.com/o/r/pull/${number}`,
		branch: `feat/${number}`,
		base: "main",
		head: "o/r",
		draft: number === 4,
		created: 0,
		updated: 0,
		handedBack: number === 4,
		body: number === 4 ? body : "",
	}));
	const asked: number[] = [];
	spyOn(files, "openPullFiles").mockImplementation(async () => sweeps);
	spyOn(github, "openPullRequests").mockImplementation(async () => open);
	spyOn(github, "held").mockImplementation(async () => ({ claims: [], landed: new Map() }));
	spyOn(status, "pullRequestStatuses").mockImplementation(async (pulls) => {
		asked.push(...pulls.map(({ number }) => number));
		return pulls.map(({ number }) => pull({}, number).status!);
	});
	const json = (value: unknown) => new Response(JSON.stringify(value));
	const client = {
		viewer: async () => "writer",
		all: async (path: string) => {
			expect(path).toBe(`/repos/o/r/commits/${HEAD}/statuses?per_page=100`);
			return history;
		},
		request: async (path: string) =>
			path.includes("/rules/branches/")
				? json([{ type: "pull_request", parameters: { required_review_thread_resolution: true } }])
				: json({ protected: false }),
		graphql: async () => ({
			repository: { n9: { __typename: "PullRequest", merged: true, state: "MERGED", mergedAt: AT, closedAt: AT } },
		}),
	};
	const repository = { owner: "o", repo: "r" };
	const up = {
		git: "origin",
		push: "origin",
		github: {
			client,
			repository,
			repositoryId: 9,
			head: repository,
			defaultBranch: "main",
			push: true,
			prefix: "",
		},
	} as unknown as Upstream;
	const docs = tree({ "out.md": "\n## Waiting\n\n- o/r: #9 lands\n" });
	const refs: unknown[] = [];
	const warnings: string[] = [];
	const gathered = (respond: () => Response, env: NodeJS.ProcessEnv) =>
		gather(
			repo.path,
			up,
			{ base, branches: new Map(), docs },
			{ afk: false, today: TODAY, now: Date.parse(LATER), rotation: [], host: facts().host },
			{
				reader: async () => client,
				warn: (line: string) => warnings.push(line),
				env,
				fetch: async (_url: string, init: RequestInit) => {
					refs.push(JSON.parse(String(init.body)));
					return respond();
				},
			} as unknown as ClaimDependencies & PrStateDependencies,
		);
	const ingest = { QUEST_INGEST_URL: "https://kixel.test", QUEST_INGEST_TOKEN: "ingest" };
	const known = recorded(["low"], "B");
	const failing = { checks: { failing: [check("quest review")] } };
	const stalled = structuredClone(known);
	stalled.progress.attempts = [1, 2, 3].map((round) => ({
		...known.progress.attempts[0]!,
		seats: [{ ...known.progress.attempts[0]!.seats[0]!, id: `claude:s${round}:${round}` }],
	}));
	const answer = { holds: [], writers: [known.writers, known.writers], progress: [known.progress, known.progress] };
	const found = await gathered(() => Response.json(answer), ingest);
	expect(refs).toEqual([{ pulls: [1, 4].map((number) => ({ repositoryId: 9, number })) }]);
	expect(found.pulls.map(({ recorded }) => recorded)).toEqual([known, null, null, known]);
	expect(warnings).toEqual([]);
	// Without an answer or a token, the plan goes on without records.
	const down = await gathered(() => new Response("maintenance", { status: 503 }), ingest);
	expect(down.pulls.every(({ recorded }) => recorded === null)).toBe(true);
	const refused = await gathered(() => new Response("unauthorized", { status: 401 }), ingest);
	expect(refused.pulls.every(({ recorded }) => recorded === null)).toBe(true);
	expect(warnings).toEqual([
		expect.stringContaining("HTTP 503: maintenance"),
		expect.stringContaining("HTTP 401: unauthorized"),
	]);
	await gathered(() => Response.json(answer), { XDG_CONFIG_HOME: tempDir() });
	expect(refs).toHaveLength(3);
	asked.splice(2);
	expect(asked).toEqual([1, 4]);
	expect(found.pulls.map(({ sweep, status }) => [sweep.number, status !== null])).toEqual([
		[1, true],
		[2, false],
		[3, false],
		[4, true],
	]);
	expect(found.pulls[0]).toMatchObject({
		resolvesThreads: true,
		workflows: [QUEUE_WORKFLOW.trim()],
		optOut: expect.stringContaining("auto_merge = false"),
		routine: null,
	});
	expect(found.pulls[3]!.waits).toMatchObject([{ party: "o/r", evidence: [{ kind: "pr-merged", ref: "o/r#9" }] }]);
	// Only a failing review whose recorded rounds stalled reads the PR's comments, and only rounds since the last count.
	const comments = spyOn(trust, "writerComments").mockResolvedValue([]);
	// Every round reviewed one head, of which GraphQL names only the newest status.
	const at = (day: number, state: string) => ({
		context: "quest review",
		state,
		created_at: `2026-12-${day}T00:00:00Z`,
	});
	const history = [23, 22, 21].map((day) => at(day, "failure"));
	spyOn(trust, "reviewStatuses").mockResolvedValue([
		{ oid: HEAD, status: { state: "FAILURE", createdAt: "2026-12-23T00:00:00Z" } },
	]);
	spyOn(status, "pullRequestStatuses").mockImplementation(async (pulls) =>
		pulls.map(({ number }) => pull(number === 1 ? failing : {}, number).status!),
	);
	const stalls = async (progress: RecordedPull["progress"]) => {
		const answer = { holds: [], writers: [known.writers, known.writers], progress: [progress, progress] };
		return (await gathered(() => Response.json(answer), ingest)).pulls.map(({ stall }) => stall);
	};
	expect(await stalls(known.progress)).toEqual([null, null, null, null]);
	expect(comments).not.toHaveBeenCalled();
	const why = "findings stayed open for 3 rounds in a row";
	expect(await stalls(stalled.progress)).toEqual([why, null, null, null]);
	expect(comments).toHaveBeenCalledTimes(1);
	for (const [day, stall] of [
		[20, why],
		[21, null],
	] as const) {
		comments.mockResolvedValue([{ login: "writer", at: `2026-12-${day}T12:00:00Z`, body: "Keep going." }]);
		expect((await stalls(stalled.progress))[0]).toBe(stall);
	}
	comments.mockResolvedValue([]);
	// An acceptance after the first round leaves two.
	history.splice(2, 0, { ...at(21, "success"), created_at: "2026-12-21T12:00:00Z" });
	expect((await stalls(stalled.progress))[0]).toBeNull();
	expect(found.waiting.map(({ path, pr }) => [path, pr])).toEqual([["quest/m0/out.md", null]]);
	expect(found).toMatchObject({ repository: "o/r", viewer: "writer", push: true });
	await expect(
		gather(
			repo.path,
			{ ...up, github: null },
			{ base, branches: new Map(), docs },
			{ afk: false, today: TODAY, now: 0, rotation: [], host: facts().host },
			{} as never,
		),
	).rejects.toThrow("not on GitHub");
});
