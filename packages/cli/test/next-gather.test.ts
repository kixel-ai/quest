// The order of `quest next`'s actions, and what it reads.

import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { BACK_SYNC } from "@kixel-ai/quest-core/manifest-parse";
import { retirementBody } from "@kixel-ai/quest-core/pr-body";
import { commit } from "@kixel-ai/quest-core/test/git-history";
import * as github from "@kixel-ai/quest-github/claims";
import * as files from "@kixel-ai/quest-github/files";
import * as trust from "@kixel-ai/quest-github/review-trust";
import * as status from "@kixel-ai/quest-github/status";
import type { ClaimDependencies, Upstream } from "../src/pr/claims";
import { gather } from "../src/pr/next/gather";
import { nextLine } from "../src/pr/next/render";
import { git } from "../src/sys/git";
import type { PrStateDependencies, PullState as RecordedPull } from "../src/telemetry/pr-state";
import { TODAY, Tree, tempDir } from "./fixture";
import {
	AT,
	check,
	facts,
	type Given,
	HEAD,
	LATER,
	listed,
	OLD,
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

test("a body read before the head moved never decides with the newer head's status", () => {
	const state = pull();
	state.pull.sha = OLD;
	expect(plan(facts({ pulls: [state] }))[0]).toMatchObject({ action: "wait", reasons: [{ code: "head_moved" }] });
});

test("named triage verifies picks and review exemptions only for the heads that need them", async () => {
	const repo = Tree.committed();
	const base = commit(repo.path, { "quest.toml": "[repo]\n" });
	const repository = { owner: "o", repo: "r" };
	const env = { XDG_CONFIG_HOME: tempDir() };
	const empty = { nodes: [], pageInfo: { hasNextPage: false } };
	const bot = { type: "Bot", login: "helper[bot]" };
	const path = "quest/m0/a.md";
	const backport = "https://github.com/o/r/pull/7";
	const retiring = { branch: "retire/quest/m0/a", body: retirementBody("link", path, backport, "stable") };
	const reads: string[] = [];
	let state = pull();
	let picked = OLD;
	let pushedBy = bot;
	let pushed: string[] = [];
	const client = {
		viewer: async () => "writer",
		graphql: async (query: string) => {
			if (query.includes("NamedPulls")) {
				expect(query).toContain("title");
				return {
					repository: {
						p1: {
							number: 1,
							state: "OPEN",
							url: state.sweep.url,
							title: state.pull.title,
							body: state.pull.body,
							headRefName: state.pull.branch,
							headRepository: { nameWithOwner: "o/r" },
							baseRefName: "main",
							headRefOid: HEAD,
							createdAt: AT,
							updatedAt: LATER,
						},
					},
				};
			}
			if (query.includes("query Backport"))
				return {
					repository: {
						pullRequest: {
							number: 7,
							state: "MERGED",
							url: backport,
							baseRefName: "stable",
							headRefName: "quest/m0/a",
							headRefOid: OLD,
							mergeCommit: { oid: HEAD },
						},
					},
				};
			reads.push("comments");
			const comment = {
				author: { __typename: "User", login: "writer" },
				authorAssociation: "OWNER",
				body: `Maintainer decision: land ${picked}`,
			};
			return {
				repository: {
					p1: {
						headRefOid: HEAD,
						commits: { nodes: [{ commit: { oid: HEAD, committedDate: AT } }] },
						reviews: empty,
						reviewThreads: empty,
						comments: { ...empty, nodes: [comment] },
					},
				},
			};
		},
		request: async (url: string) => {
			if (url.includes("/rules/branches/")) return Response.json([]);
			if (url.endsWith("/branches/main")) return Response.json({ protected: false });
			if (url.includes("/compare/")) {
				reads.push("compare");
				return Response.json({
					files: [...state.sweep.files, ...pushed].map((filename) => ({
						filename,
						status: filename.includes("migrations") ? "modified" : "removed",
					})),
				});
			}
			if (url.endsWith("/pulls/1"))
				return Response.json({
					head: { repo: { id: 1 }, sha: HEAD, ref: state.pull.branch },
					base: { repo: { id: 1, default_branch: "main" } },
					body: state.pull.body,
					user: state.status!.securityPassExempt ? bot : null,
				});
			if (url.includes("/activity?"))
				return Response.json([{ activity_type: "branch_creation", after: HEAD, actor: pushedBy }]);
			if (url.endsWith("/commits/main")) return Response.json({ sha: base });
			if (url.includes("/git/trees/"))
				return Response.json({ tree: ["quest/README.md", path].map((path) => ({ type: "blob", path })) });
			throw new Error(url);
		},
	};
	spyOn(files, "namedPullFiles").mockImplementation(async () => [state.sweep]);
	spyOn(status, "pullRequestStatuses").mockImplementation(async () => [state.status!]);
	const next = async (given: Given) => {
		state = pull(given);
		const found = await gather(
			repo.path,
			{ github: { repository, defaultBranch: "main", push: true, prefix: "", client } } as unknown as Upstream,
			{ base, branches: new Map(), docs: facts().docs },
			{ afk: false, today: TODAY, now: Date.parse(LATER), host: facts().host, only: [{ ...repository, number: 1 }] },
			{ env, reader: async () => client, warn: () => {} } as never,
		);
		const [item] = plan(found);
		return [item!.action, item!.reasons[0]!.code];
	};
	const candidate = ["merge_candidate", "gates_passed"];
	const title = "feat!: change";
	const record = state.status!.reviewRecord!;
	const tripped = { reviewRecord: { ...record, askFirst: ["trust_boundary" as const] } };
	const pending = { decisions: "pending" as const, body: "## Review\n\n- pick src/a.ts:3\n" };
	const unattested = { reviewRecord: { ...record, askFirst: null } };
	expect(await next({})).toEqual(candidate);
	expect(await next({ branch: BACK_SYNC })).toEqual(candidate);
	expect(await next({ title, mergeable: "conflicting" })).toEqual(["dispatch_iterate", "conflict"]);
	expect(await next({ reviewRecord: null })).toEqual(["dispatch_review", "missing_review"]);
	// Only a would-be candidate has its exact head compared, in case the sweep's list predates the push.
	expect(reads).toEqual(["compare", "compare"]);
	pushed = [".github/workflows/x.yml"];
	expect(await next({})).toEqual(["ask_human", "protected_path"]);
	pushed = ["AGENTS.md"];
	expect(await next({})).toEqual(["ask_human", "agent_rules"]);
	pushed = [];
	expect(await next({ title })).toEqual(["ask_human", "breaking"]);
	expect(await next({ files: ["db/migrations/002.sql"] })).toEqual(["ask_human", "destructive_migration"]);
	reads.length = 0;
	expect(await next(unattested)).toEqual(["dispatch_review", "ask_first"]);
	picked = HEAD;
	for (const given of [{ title }, tripped, pending, unattested, { title, ...tripped, ...pending }])
		expect(await next(given)).toEqual(candidate);
	expect(reads.filter((read) => read === "comments")).toHaveLength(6);
	expect(reads.filter((read) => read === "compare")).toHaveLength(5);
	reads.length = 0;
	const automated = { author: { login: bot.login, access: "read" as const }, securityPassExempt: true };
	expect(await next({ branch: BACK_SYNC, reviewRecord: null })).toEqual(candidate);
	expect(await next({ ...retiring, files: [path], ...unattested })).toEqual(candidate);
	expect(await next({ ...automated, ...unattested })).toEqual(candidate);
	expect(reads).not.toContain("comments");
	const protectedBot = { ...automated, files: [".github/workflows/x.yml"] };
	expect(await next({ ...protectedBot, reviewRecord: null })).toEqual(["dispatch_review", "missing_review"]);
	// The comment settles what no review attested, never the workflow itself.
	expect(await next({ ...protectedBot, ...unattested })).toEqual(["ask_human", "protected_path"]);
	expect(await next({ branch: BACK_SYNC, files: ["CODEOWNERS"] })).toEqual(["ask_human", "protected_path"]);
	picked = OLD;
	expect(await next({ ...protectedBot, ...unattested })).toEqual(["ask_human", "ask_first"]);
	pushedBy = { type: "User", login: "someone" };
	expect(await next({ ...automated, reviewRecord: null })).toEqual(["dispatch_review", "missing_review"]);
	expect(await next({ ...automated, ...unattested })).toEqual(["ask_human", "ask_first"]);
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

test("gather reads a status only for PRs the sweep leaves open, and the base's own workflows and rules", async () => {
	const repo = Tree.committed();
	const base = commit(repo.path, {
		".github/workflows/queue.yml": QUEUE_WORKFLOW,
		".github/workflows/notes.md": "not a workflow",
		"quest.toml": '[repo]\nauto_merge = false\nreview = "guarded"\ninclude = ["ci/quest.toml"]\n',
		"ci/quest.toml": '[tests.a]\ntier = "pr"\nrun = "a"\n',
		".release-plz.toml": "",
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
		title: "Work",
		sha: HEAD,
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
	const authors = new Map(sweeps.map(({ number, author }) => [number, author ?? null]));
	spyOn(files, "openPullFilesAndPulls").mockImplementation(async () => ({
		files: sweeps,
		pulls: open.map((pull) => ({ pull, author: authors.get(pull.number) ?? null })),
	}));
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
			{ afk: false, today: TODAY, now: Date.parse(LATER), host: facts().host, only: null },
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
		optOut: "the base's quest.toml sets [repo] auto_merge = false",
		reviewGuard: 'the base\'s quest.toml sets [repo] review = "guarded"',
		conventionalTitles: ".release-plz.toml",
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
	expect(found.reviewGuard).toBe('the base\'s quest.toml sets [repo] review = "guarded"');
	// Asked for by name, it reads those PRs, the statuses the sweep settles included, and no quest's waits or claims.
	const sweep = spyOn(files, "openPullFilesAndPulls").mockClear();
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
	// Renamed files resolve their previous paths via headChanges only when the sweep reports a rename.
	const headChangesSpy = spyOn(files, "headChanges").mockResolvedValue({
		paths: ["docs/old.md", "AGENTS.md"],
		changes: [{ path: "docs/old.md", previous: "AGENTS.md", change: "renamed" }],
	});
	const previousChanges = sweeps[0]!.changes;
	const previousFiles = sweeps[0]!.files;
	sweeps[0]!.files = ["docs/old.md"];
	sweeps[0]!.changes = { "docs/old.md": "renamed" };
	const renamedRun = await naming(1);
	expect(headChangesSpy).toHaveBeenCalledTimes(1);
	headChangesSpy.mockResolvedValueOnce({
		paths: ["docs/old.md", "CODEOWNERS"],
		changes: [{ path: "docs/old.md", previous: "CODEOWNERS", change: "renamed" }],
	});
	expect((await naming(1)).pulls[0]!.protectedPath).toContain("CODEOWNERS");
	expect(renamedRun.pulls[0]!).toMatchObject({
		unswept: ["AGENTS.md"],
		changes: [{ path: "docs/old.md", previous: "AGENTS.md" }],
	});
	const decisions = spyOn(files, "repoDecisionChange").mockResolvedValue("decision owner changed");
	headChangesSpy.mockResolvedValueOnce({
		paths: ["docs/old.md", "quest.toml"],
		changes: [{ path: "docs/old.md", previous: "quest.toml", change: "renamed" }],
	});
	expect((await naming(1)).pulls[0]!.repoDecisions).toBe("decision owner changed");
	expect(decisions).toHaveBeenCalledTimes(1);
	headChangesSpy.mockResolvedValueOnce(null);
	const unknown = (await naming(1)).pulls[0]!;
	expect(unknown.unswept).toBeNull();
	expect(unknown.repoDecisions).toContain("maintainer pick");
	expect(unknown.protectedPath).toContain("more files than GitHub lists");
	sweeps[0]!.files = previousFiles;
	sweeps[0]!.changes = previousChanges;
	headChangesSpy.mockClear();
	await naming(1);
	expect(headChangesSpy).not.toHaveBeenCalled();

	// An unreadable quest in one plan denies its exemption without losing the other PR's status.
	const path = "quest/m0/new.md";
	open[0]!.branch = "quest-plan/new";
	sweeps[0]!.files = [path];
	sweeps[0]!.changes = { [path]: "added" };
	const texts = spyOn(files, "fileTexts").mockResolvedValue(new Map([[path, ">".repeat(2000)]]));
	const plans = await naming(1, 4);
	expect(texts).toHaveBeenCalledTimes(1);
	expect(plans.pulls.map(({ sweep, routine, status }) => [sweep.number, routine, status !== null])).toEqual([
		[1, null, true],
		[4, null, true],
	]);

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
			{ afk: false, today: TODAY, now: 0, host: facts().host, only: null },
			{} as never,
		),
	).rejects.toThrow("not on GitHub");
});

test("gather reads a non-default base PR's quest size from that base tip rather than the default branch", async () => {
	const repo = Tree.committed();
	const release = commit(repo.path, { "quest/m0/a.md": "# [M] Release quest\n\n## Goal\n\nWork.\n" });
	git(repo.path, ["update-ref", "refs/heads/release", release]);
	git(repo.path, ["remote", "add", "origin", repo.path]);
	const main = commit(repo.path, { "quest/m0/a.md": "# [S] Main quest\n\n## Goal\n\nWork.\n" });
	const sweeps = [
		pull({ sweep: { base: "release" } }, 1).sweep,
		pull({ sweep: { base: "release" } }, 2).sweep,
		pull({ sweep: { base: "main" } }, 3).sweep,
	];
	const open = [
		{ number: 1, branch: "quest/m0/a", base: "release" },
		{ number: 2, branch: "quest/m0/only-on-main", base: "release" },
		{ number: 3, branch: "quest/m0/a", base: "main" },
	].map(({ number, branch, base }) => ({
		number,
		title: "fix: work",
		sha: HEAD,
		url: `https://github.com/o/r/pull/${number}`,
		branch,
		base,
		head: "o/r",
		draft: false,
		created: 0,
		updated: 0,
		handedBack: false,
		body: "",
	}));
	spyOn(files, "openPullFilesAndPulls").mockResolvedValue({
		files: sweeps,
		pulls: open.map((each) => ({ pull: each, author: "writer" })),
	});
	spyOn(github, "held").mockResolvedValue({ claims: [], landed: new Map() });
	spyOn(status, "pullRequestStatuses").mockImplementation(async (pulls) =>
		pulls.map(({ number }) => pull({ mergeable: "conflicting" }, number).status!),
	);
	const client = {
		viewer: async () => "writer",
		all: async () => [],
		request: async (path: string) =>
			new Response(JSON.stringify(path.includes("/rules/branches/") ? [] : { protected: false })),
		graphql: async () => ({ repository: {} }),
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
	const found = await gather(
		repo.path,
		up,
		{ base: main, branches: new Map(), docs: tree({ "a.md": "", "only-on-main.md": "" }, "S") },
		{ afk: false, today: TODAY, now: Date.parse(LATER), host: facts().host, only: null },
		{
			reader: async () => client,
			warn: () => {},
			env: { XDG_CONFIG_HOME: tempDir() },
			fetch: async () => new Response("{}"),
		} as unknown as ClaimDependencies & PrStateDependencies,
	);
	expect(found.pulls.map(({ sweep, baseQuestSize }) => [sweep.number, baseQuestSize])).toEqual([
		[1, "M"],
		[2, null],
		[3, undefined],
	]);
	expect(
		plan(found)
			.filter(({ pr }) => pr !== null)
			.map((item) => [item.pr, item.action === "dispatch_iterate" && item.reviewSize]),
	).toEqual([
		["https://github.com/o/r/pull/1", "M"],
		["https://github.com/o/r/pull/2", "M"],
		["https://github.com/o/r/pull/3", "S"],
	]);
});
