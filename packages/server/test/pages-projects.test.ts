// The attention, projects and project pages.

import { expect, test } from "bun:test";
import { pages } from "../dashboards/pages";
import { insert } from "../src/shared/clickhouse";
import { issueEvent, seedIssues } from "../src/shared/issues";
import { admit, DAY, iso, pull, repositoryId, reviewRun, session, snapshot } from "./seed";
import { clock, db, get, id, repository, servePages, site } from "./site";

servePages();

test("a repository's page needs an admitted one, which may have no telemetry", async () => {
	expect((await site(new Request("http://dashboard/dashboard/project?repo=unknown/repo"))).status).toBe(404);
	await admit(db, "empty/repo");
	clock.at += 60_000;
	const { data } = await get("/dashboard/project?repo=empty/repo");
	for (const key of Object.keys(pages.project)) expect(Array.isArray(data[key]), key).toBe(true);
});

test("an empty listing, issue edits, late webhooks and PRs remain distinct across refreshes", async () => {
	const start = new Date(clock.at).toISOString();
	const base = { title: "one", number: 5, labels: [], state: "open", updated_at: start };
	const event = (issue: object) => issueEvent(db, { repository: { id, full_name: repository }, issue });
	await seedIssues(db, id, start, [
		{ ...base, pull_request: {} },
		{ ...base, number: 1 },
	]);
	await event({ ...base, labels: [{ name: "Quest" }], updated_at: new Date(clock.at + 2000).toISOString() });
	await event({ ...base, state: "closed" });
	const imports = async () =>
		(await get("/dashboard/projects")).data.repoSummary.find((x) => x.r === repository)?.imports;
	clock.at += 60_000;
	expect(await imports()).toBe(1);
	await seedIssues(db, id, new Date(clock.at).toISOString(), []);
	expect(await imports()).toBe(1);
	clock.at += 60_000;
	expect(await imports()).toBe(0);
});

test("an archived repository stays listed with no untriaged issues or open PRs", async () => {
	const repository = "archived/pages";
	const id = repositoryId(repository);
	await admit(db, repository);
	await seedIssues(db, id, iso(clock.at), [
		{ title: "one", number: 1, labels: [], state: "open", updated_at: iso(clock.at) },
	]);
	await insert(db, "pulls", [pull({ repository, number: 1 })]);
	const summary = async () => {
		clock.at += 60_000;
		return (await get("/dashboard/projects")).data.repoSummary.find((x) => x.r === repository);
	};
	expect(await summary()).toMatchObject({ archived: false, imports: 1, ready: 1 });
	await insert(db, "app_repositories", [
		{ repository_id: id, installation: 1, admitted: true, archived: true, at: iso(clock.at) },
	]);
	expect(await summary()).toMatchObject({ archived: true, imports: 0, ready: 0 });
});

test("Project detail summarizes untriaged issues and GitHub merge flags under the current repository name", async () => {
	const old = "backlog/before";
	const r = "backlog/after";
	const repository_id = repositoryId(old);
	await admit(db, old);
	await seedIssues(db, repository_id, iso(clock.at), [{ number: 11, title: "Import me", labels: [] }]);
	await insert(db, "pulls", [pull({ repository: old, number: 12, auto_merge: false, merge_queue: true })]);
	await insert(db, "repository_names", [{ repository_id, name: r, at: iso(clock.at), source: "repository.renamed" }]);
	clock.at += 60_000;
	const { data } = await get(`/dashboard/project?repo=${encodeURIComponent(r)}`);
	expect(data.repoSummary).toEqual([expect.objectContaining({ r, imports: 1, merging: 1, ready: 0, draft: 0 })]);
});

test("attention separates hand-backs and merge picks from queued work", async () => {
	const repository = "demo/triage";
	await admit(db, repository);
	const now = Date.now();
	const wait_items = [{ party: "Maintainer", kind: "action", pc: true, text: "Connect device", choices: "[]" }];
	const tree = snapshot(repository, 1, now, [{ path: "quest/m0/a.md", wait_items, state: "waiting" }]);
	await insert(db, "quest_trees", [tree.tree]);
	await insert(db, "quest_snapshots", tree.quests);
	const pulls = [
		{ draft: true, wait_items },
		{ afk_unsure: true },
		{},
		{ auto_merge: true },
		{ merge_queue: true },
		{},
		{ draft: true },
		{ wait_items },
		{},
	];
	await insert(
		db,
		"pulls",
		pulls.map((fields, i) => pull({ repository, number: i + 1, updated_at: iso(now - i * 1000), ...fields })),
	);
	await insert(
		db,
		"review_runs",
		[3, 4, 5, 6, 7, 9].map((number) => reviewRun({ repository, number, outcome: "passed" })),
	);
	await insert(db, "queue_snapshots", [
		{
			repository,
			repository_id: repositoryId(repository),
			base: "main",
			at: iso(now - 2000),
			entries: [3, 6].map((number) => ({ number, enqueued_at: iso(now - 3000), testing_since: null })),
		},
	]);
	await insert(
		db,
		"queue_events",
		["queued", "dropped", "testing"].map((state, i) => ({
			repository,
			repository_id: repositoryId(repository),
			base: "main",
			number: state === "testing" ? 9 : 3,
			candidate: "1".padStart(40, "0"),
			state,
			at: iso(now - 1000 + i),
			reason: state === "dropped" ? "conflict" : null,
		})),
	);
	await insert(db, "sessions", [
		session({
			repository,
			session: "fallback",
			pulls: [1],
			end: iso(now),
			model: null,
			effort: null,
			models: [
				{
					model: "fallback",
					effort: "high",
					input: 0,
					cache_write: 0,
					cache_read: 0,
					output: 0,
					cost: 0,
					complete: true,
				},
			],
		}),
	]);
	await insert(db, "heartbeats", [{ host: "quiet", at: iso(now - DAY) }]);
	await insert(
		db,
		"ci_runs",
		["success", "failure", "failure"].map((status, i) => ({
			repository,
			run_id: i + 1,
			workflow: "check",
			job: "gate",
			status,
			started_at: iso(now - 2000),
			ended_at: iso(now - 1000),
		})),
	);
	clock.at += 60_000;
	const { data } = await get("/dashboard/attention");
	expect(data.queueBacklogs).toContainEqual(expect.objectContaining({ r: repository, n: 3, reason: "conflict" }));
	expect(data.ciFailing).toContainEqual(expect.objectContaining({ r: repository, j: "gate" }));
	expect(data.hosts).toContainEqual(expect.objectContaining({ h: "quiet", s: "stale" }));
	expect(data.repoSummary).toContainEqual(
		expect.objectContaining({
			r: repository,
			draft: 2,
			ready: 3,
			merging: 4,
			maintainer_waiting: 2,
		}),
	);
	const path = `/dashboard/project?repo=${repository}`;
	const detail = (await get(path)).data;
	expect(detail.repoSummary).toEqual([expect.objectContaining({ r: repository, draft: 2, ready: 3, merging: 4 })]);
	await insert(db, "pulls", [pull({ repository, number: 10 })]);
	expect((await get(path)).data.repoSummary).toEqual([expect.objectContaining({ r: repository, ready: 3 })]);
	clock.at += 60_000;
	expect((await get(path)).data.repoSummary).toEqual([expect.objectContaining({ r: repository, ready: 4 })]);
});
