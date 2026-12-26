// The order of `quest next`'s actions, when it asks a session to rotate, and what it reads.

import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { commit } from "@kixel-ai/quest-core/test/git-history";
import * as github from "@kixel-ai/quest-github/claims";
import * as files from "@kixel-ai/quest-github/files";
import * as trust from "@kixel-ai/quest-github/review-trust";
import * as status from "@kixel-ai/quest-github/status";
import type { ClaimDependencies, Upstream } from "../src/pr/claims";
import { gather, type NextFacts, type PullState } from "../src/pr/next/gather";
import { nextLine } from "../src/pr/next/render";
import type { PrStateDependencies, PullState as RecordedPull } from "../src/telemetry/pr-state";
import { TODAY, Tree, tempDir } from "./fixture";
import {
	AT,
	check,
	DECISION,
	facts,
	type Given,
	HEAD,
	LATER,
	listed,
	PULL_WORKFLOW,
	plan,
	pull,
	QUEUE_WORKFLOW,
	recorded,
	tree,
	waits,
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

test("plain output keeps one line per action", () => {
	const [item] = plan(facts({ pulls: [pull({ checks: { failing: [check("a\nb")] } })] }));
	expect(nextLine(item!)).toBe("dispatch_iterate\thttps://github.com/o/r/pull/1\tfailed_checks (a\\nb)\t-");
});

test("PRs asked for by name get the same actions, with their status, and nothing else", () => {
	const states = [
		pull({ branch: "quest/m0/a", mergeable: "conflicting" }, 1),
		pull({ branch: "feat/x" }, 2),
		pull({ sweep: { idleReason: "held", draft: true }, branch: "quest/m0/b" }, 3),
	].map((state, i) =>
		i === 2 ? { ...state, shown: state.status!, status: null } : { ...state, shown: state.status! },
	);
	const docs = tree({ "a.md": "\n## Hosts\n\n- macos\n", "b.md": "", "c.md": "" });
	const all = plan(facts({ docs, pulls: states.map(({ shown: _, ...state }) => state) }));
	const named = plan(facts({ docs, pulls: states, only: [1, 3] }));
	expect(all.some(({ action }) => action === "dispatch_start")).toBe(true);
	expect(named.map(({ pr, quest, action }) => [pr, quest, action])).toEqual([
		["https://github.com/o/r/pull/1", "quest/m0/a.md", "dispatch_iterate"],
		["https://github.com/o/r/pull/3", "quest/m0/b.md", "wait"],
	]);
	for (const { status, ...item } of named) {
		expect(status).toEqual(states.find(({ sweep }) => sweep.url === item.pr)!.shown);
		expect(all.find(({ pr }) => pr === item.pr)).toMatchObject(item);
	}
});

/** WIP-cap planning cases from the coordinator contract. */
function capped(pulls: PullState[], wip: NextFacts["wip"] = facts().wip) {
	const docs = tree({ "x.md": "", "y.md": "", "z.md": "" });
	const found = plan(facts({ docs, pulls, wip, claims: [] })).filter(({ pr }) => pr === null);
	expect(found.map(({ quest }) => quest)).toEqual(["quest/m0/x.md", "quest/m0/y.md", "quest/m0/z.md"]);
	const waitsFound = found.filter(({ action }) => action === "wait");
	for (const { reasons, judge } of waitsFound) {
		expect(reasons.map(({ code }) => code)).toEqual(["wip_capped"]);
		expect(judge).toEqual([]);
	}
	return {
		starts: found.filter(({ action }) => action === "dispatch_start").length,
		why: waitsFound[0]?.reasons[0]?.detail ?? null,
	};
}

const many = (count: number, given: Given, from = 1) =>
	Array.from({ length: count }, (_, index) => pull({ branch: "feat/x", ...given }, from + index));
const heldDraft = (given: Given, number: number): PullState => ({
	...pull({ branch: "feat/x", ...given, sweep: { draft: true, idleReason: "held", ...given.sweep } }, number),
	status: null,
});
const DRAFT = { draft: true, sweep: { draft: true } };
const reader = { author: { login: "stranger", access: "read" as const } };

test("PRs waiting on the maintainer stop every start at the cap", () => {
	const asking = waits(DECISION);
	expect(capped(many(4, asking))).toEqual({ starts: 3, why: null });
	expect(capped(many(5, asking))).toEqual({ starts: 0, why: "5 waiting PRs >= cap 5" });
	const mixed = [...many(3, asking), ...many(2, { afkUnsure: 1 }, 4), heldDraft(asking, 6)];
	expect(capped([...mixed, heldDraft({ sweep: { afkUnsure: 2 } }, 7)])).toEqual({
		starts: 0,
		why: "7 waiting PRs >= cap 5",
	});
	expect(capped(many(2, asking), { maxWaitingPrs: 2, maxOpenDrafts: 0 }).starts).toBe(0);
	expect(capped(many(9, asking), { maxWaitingPrs: 0, maxOpenDrafts: 15 }).starts).toBe(3);
	expect(capped(many(9, asking), null).starts).toBe(3);
	expect(capped(many(9, waits("- o/r: #1 lands"))).starts).toBe(3);
	expect(capped(many(9, waits("- Maintainer: `quest review` exited 3, a usage limit"))).starts).toBe(3);
	expect(capped(many(9, { ...asking, sweep: { inMergeQueue: true } })).starts).toBe(3);
	expect(capped(many(9, { ...asking, state: "closed" })).starts).toBe(3);
});

test("open drafts leave room only for the starts that fit under the cap", () => {
	expect(capped(many(12, DRAFT))).toEqual({ starts: 3, why: null });
	expect(capped(many(13, DRAFT))).toEqual({ starts: 2, why: "13 open drafts + 2 listed to start >= cap 15" });
	expect(capped([...many(14, DRAFT), heldDraft({}, 15)])).toEqual({ starts: 0, why: "15 open drafts >= cap 15" });
	expect(capped(many(20, DRAFT))).toEqual({ starts: 0, why: "20 open drafts >= cap 15" });
	expect(capped(many(1, DRAFT), { maxWaitingPrs: 0, maxOpenDrafts: 2 }).starts).toBe(1);
	expect(capped(many(20, DRAFT), { maxWaitingPrs: 5, maxOpenDrafts: 0 }).starts).toBe(3);
	expect(capped(many(20, DRAFT), null).starts).toBe(3);
	expect(capped(many(20, { sweep: { draft: true, inMergeQueue: true } })).starts).toBe(3);
});

test("a contributor's PRs never use up a cap, while a writer's from a fork do", () => {
	const given = { ...waits(DECISION), afkUnsure: 1, sweep: { draft: true, afkUnsure: 1 }, from: "stranger/r" };
	expect(capped(many(20, { ...given, ...reader })).starts).toBe(3);
	expect(capped(Array.from({ length: 20 }, (_, index) => heldDraft(given, index + 1))).starts).toBe(3);
	expect(capped(many(5, { ...given, from: "writer/r" })).starts).toBe(0);
});

test("the caps change only starts", () => {
	const docs = tree({
		"x.md": "",
		"ask.md": "\n## Waiting\n\n- Maintainer (action): log in\n",
		"out.md": "\n## Waiting\n\n- moq-dev/moq: a release\n",
	});
	const pulls = [
		...many(6, waits(DECISION)),
		pull({ mergeable: "conflicting" }, 7),
		pull({}, 8),
		pull({ reviewRecord: null }, 9),
	];
	const given = { docs, pulls, claims: [], waiting: listed(docs, ["quest/m0/out.md"]) };
	const free = plan(facts({ ...given, wip: null }));
	const held = plan(facts(given));
	expect(new Set(free.map(({ action }) => action))).toEqual(
		new Set(["merge_candidate", "dispatch_iterate", "dispatch_review", "ask_human", "dispatch_start"]),
	);
	const rest = free.filter(({ action }) => action !== "dispatch_start");
	expect(held.slice(0, rest.length)).toEqual(rest);
	expect(held.slice(rest.length).map(({ action, quest, judge }) => [action, quest, judge])).toEqual(
		free.filter(({ action }) => action === "dispatch_start").map(({ quest }) => ["wait", quest, []]),
	);
	expect(nextLine(held.at(-1)!)).toEndWith("\twip_capped (6 waiting PRs >= cap 5)\t-");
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
			{ afk: false, wipCap: true, today: TODAY, now: Date.parse(LATER), host: facts().host, only: null },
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
	spyOn(status, "pullRequestStatuses").mockImplementation(async (pulls) => {
		asked.push(...pulls.map(({ number }) => number));
		return pulls.map(({ number }) => pull(number === 1 ? failing : {}, number).status!);
	});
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
	// Asked for by name, it reads those PRs, the statuses the sweep settles included, and no quest's waits or claims.
	const sweep = spyOn(files, "openPullFiles").mockClear();
	const holders = spyOn(github, "held").mockClear();
	const reads: number[][] = [];
	const parking = {
		...open[0]!,
		number: 6,
		url: "https://github.com/o/r/pull/6",
		branch: "quest-park/m0-out-8",
		body: `Supersedes: #8 (head ${HEAD})`,
	};
	const draft = { ...open[3]!, number: 8, url: "https://github.com/o/r/pull/8", branch: "quest/m0/out" };
	const listed = [...open, parking, draft];
	spyOn(files, "namedPullFiles").mockImplementation(async (_github, _repository, numbers) => {
		reads.push([...numbers]);
		return numbers
			.filter((number) => listed.some((each) => each.number === number))
			.map((number) => sweeps[number - 1] ?? pull({}, number).sweep);
	});
	spyOn(github, "namedPullRequests").mockImplementation(async (_github, _repository, numbers) =>
		listed.filter(({ number }) => numbers.includes(number)),
	);
	const between = spyOn(github, "pullsBetween").mockImplementation(async () => [6]);
	let env: NodeJS.ProcessEnv = { XDG_CONFIG_HOME: tempDir() };
	const naming = async (...numbers: number[]) => {
		asked.length = 0;
		reads.length = 0;
		warnings.length = 0;
		return gather(
			repo.path,
			up,
			{ base, branches: new Map(), docs },
			{
				afk: false,
				wipCap: true,
				today: TODAY,
				now: Date.parse(LATER),
				host: facts().host,
				only: numbers.map((number) => ({ owner: "O", repo: "r", number })),
			},
			{
				reader: async () => client,
				warn: (line: string) => warnings.push(line),
				env,
				fetch: async () => Response.json({ holds: [], writers: [known.writers], progress: [stalled.progress] }),
			} as never,
		);
	};
	const one = await naming(1, 3, 5, 1);
	expect(reads).toEqual([[1, 3, 5]]);
	expect(asked).toEqual([1, 3]);
	expect(one.pulls.map(({ sweep, status, shown }) => [sweep.number, status !== null, shown !== undefined])).toEqual([
		[1, true, true],
		[3, false, true],
	]);
	expect(warnings).toEqual(["https://github.com/o/r/pull/5 is not open"]);
	expect(one).toMatchObject({ only: [1, 3, 5], docs, claims: [], waiting: [] });
	expect(sweep).not.toHaveBeenCalled();
	expect(holders).not.toHaveBeenCalled();
	// A held PR named first leaves the stalled one after it matched with its own status.
	history.splice(2, 1);
	const unnamed = env;
	env = ingest;
	expect((await naming(3, 1)).pulls.map(({ sweep, stall }) => [sweep.number, stall])).toEqual([
		[3, null],
		[1, why],
	]);
	env = unnamed;
	// A parking PR and the draft it parks each bring the other in, since either decides the other's action.
	expect((await naming(6)).pulls.map(({ sweep }) => sweep.number)).toEqual([6, 8]);
	expect(between).not.toHaveBeenCalled();
	expect((await naming(8)).pulls.map(({ sweep }) => sweep.number)).toEqual([8, 6]);
	expect(between.mock.calls[0]!.slice(1)).toEqual([repository, "quest-park/", "-8"]);
	await expect(
		gather(
			repo.path,
			up,
			{ base, branches: new Map(), docs },
			{ only: [{ owner: "x", repo: "r", number: 1 }] } as never,
			{
				reader: async () => client,
			} as never,
		),
	).rejects.toThrow("x/r#1 is not in o/r");
	await expect(
		gather(
			repo.path,
			{ ...up, github: null },
			{ base, branches: new Map(), docs },
			{ afk: false, wipCap: true, today: TODAY, now: 0, host: facts().host, only: null },
			{} as never,
		),
	).rejects.toThrow("not on GitHub");
});
