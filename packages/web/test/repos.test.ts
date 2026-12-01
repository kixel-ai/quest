import {
	applyD1Migrations,
	createExecutionContext,
	createScheduledController,
	env,
	runInDurableObject,
	SELF,
	waitOnExecutionContext,
} from "cloudflare:test";
import { REVIEW_MARK } from "@kixel-ai/quest-core/core";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import * as auth from "../src/auth";
import * as fanout from "../src/fanout";
import worker from "../src/index";
import { forget, installationClient } from "../src/installation";
import * as repos from "../src/repos";
import { SCHEMA } from "../src/reread.gen";
import * as store from "../src/store";
import { Browser } from "./browser";
import { FakeGitHub } from "./fake-github";
import { issue } from "./issue";
import { expectRebuilt, resetRaw } from "./raw";
import { attest } from "./review";
import { alarm, drain, drainAll, drainQueues, sweepFails, swept } from "./runs";

const REPO = 100;
/** The repository's index, in its object. */
const index = () => fanout.index(env, REPO);
const INSTALLATION = 7;
let github: FakeGitHub;
let deliveries = 0;

const TREE = {
	"README.md": "# Example\n",
	"quest/README.md": "# Example\n\n## Goal\n\nShip it.\n",
	"quest/m0/README.md": "# m0\n\n## Goal\n\nThe first milestone.\n",
	"quest/m0/ready.md": "# [S] Ready\n\n## Goal\n\nStart me.\n\n## Hosts\n\n- macos - a camera\n",
	"quest/m0/blocked.md":
		"# [M] Blocked\n\n## Goal\n\nWait.\n\n## Required\n\n- [Ready](/quest/m0/ready.md) - goes first\n",
	"quest/m0/asks.md":
		"# [L] Asks\n\n## Goal\n\nDecide.\n\n## Waiting\n\n- Maintainer: pick a name\n- moq-dev/moq: release 1.0\n",
	"quest/m0/epic/README.md": "# Epic\n\n## Goal\n\nMany parts.\n",
	"quest/m0/epic/part.md": "# [XS] Part\n\n## Goal\n\nOne part.\n",
};

/** Sends a delivery as GitHub does, signed with the App's webhook secret unless another is given. */
async function deliver(
	event: string,
	payload: object,
	options: { id?: string; secret?: string } = {},
): Promise<Response> {
	const body = JSON.stringify({ sender: { login: "alice" }, ...payload });
	return SELF.fetch("https://kixel.quest/github/webhook", {
		method: "POST",
		body,
		headers: {
			"Content-Type": "application/json",
			"X-GitHub-Event": event,
			"X-GitHub-Delivery": options.id ?? `delivery-${++deliveries}`,
			"X-Hub-Signature-256": await github.sign(body, options.secret),
		},
	});
}

const installation = { id: INSTALLATION, account: { login: "moq-dev" } };
const repository = { id: REPO, name: "example", owner: { login: "moq-dev" } };

/** The repository's Durable Object. */
function object(id = REPO) {
	return env.REPOSITORY.get(env.REPOSITORY.idFromName(String(id)));
}

/** Runs the reads the webhooks asked for, as the object's alarm does; false when none were asked for. */
function settle(id = REPO): Promise<boolean> {
	return alarm(id);
}

/** Runs the cron, then each repository's sweep it asked for, as their alarms do. */
async function sweep(): Promise<void> {
	const ctx = createExecutionContext();
	await worker.scheduled(createScheduledController({ cron: "*/15 * * * *" }), env, ctx);
	await waitOnExecutionContext(ctx);
	await drainAll();
}

async function quests() {
	const { results } = await index()
		.prepare("SELECT path, title, size, kind, state, requires, waits FROM quests WHERE repository_id = ? ORDER BY path")
		.bind(REPO)
		.all<{
			path: string;
			title: string;
			size: string | null;
			kind: string;
			state: string;
			requires: string;
			waits: string;
		}>();
	return Object.fromEntries(results.map(({ path, ...row }) => [path, row]));
}

async function pulls() {
	const { results } = await index()
		.prepare("SELECT number, quest, draft, held, handed_back, waits FROM pulls WHERE repository_id = ? ORDER BY number")
		.bind(REPO)
		.all<{ number: number; quest: string | null; draft: number; held: number; handed_back: number; waits: string }>();
	return results;
}

/** The rows of `table`: in D1, or for an index table, in the objects of the repositories these tests install. */
async function rows(table: string): Promise<number> {
	const count = (db: Pick<D1Database, "prepare"> | ReturnType<typeof index>) =>
		db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>();
	if (!(store.TABLES as readonly string[]).includes(table)) return (await count(env.DB))?.n ?? 0;
	const counts = await Promise.all([REPO, REPO + 1].map((id) => count(fanout.index(env, id))));
	return counts.reduce((sum, row) => sum + (row?.n ?? 0), 0);
}

/** The App is installed on the repository and its installation event has been applied. */
async function installed(): Promise<void> {
	github.installations.set(INSTALLATION, { account: "moq-dev", repositories: new Set([REPO]), suspended: false });
	expect((await deliver("installation", { action: "created", installation })).status).toBe(200);
	await settle();
	// The first read asks the base's queue to read its rules, which a test of the reads leaves done.
	await drainQueues(REPO);
}

/** Whether repository `id` has a read due, as a webhook's mark or a failed read's retry leaves. */
async function reading(id = REPO): Promise<boolean> {
	return (await runInDurableObject(object(id), (_, state) => state.storage.get("due:index"))) !== undefined;
}

beforeAll(() => applyD1Migrations(env.DB, env.TEST_MIGRATIONS));

beforeEach(async () => {
	// Alarms run only when a test runs them: they are set at the faked clock, years ahead of the real one.
	vi.useFakeTimers({ toFake: ["Date"], now: new Date("2030-03-04T12:00:00Z") });
	github = new FakeGitHub();
	github.users.set("alice", 1);
	await github.useAppKey();
	vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => github.fetch(input, init));
	for (const id of [REPO, REPO + 1])
		for (const owner of [INSTALLATION, INSTALLATION + 1]) await object(id).remove(id, owner);
	await env.DB.batch([
		...[
			"deliveries",
			"repositories",
			"repository_slug_blocks",
			"repository_slug_choices",
			"installations",
			"pending_installations",
			"sessions",
			"tokens",
			"people",
			"app",
		].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
		// The allow-list as the migration seeds it.
		env.DB.prepare("DELETE FROM accounts WHERE github_id NOT IN (355263551, 248218914)"),
	]);
	await auth.storeApp(
		env,
		{
			id: 42,
			owner: { login: "kixel-ai", type: "Organization" },
			client_id: github.clientId,
			client_secret: github.clientSecret,
			webhook_secret: github.webhookSecret,
			pem: github.pem,
		},
		Date.now(),
	);
	await github.createRepo(REPO, "moq-dev", "example", TREE);
	github.setPull(REPO, { number: 1, draft: true, head: "quest/m0/ready" });
	github.setPull(REPO, {
		number: 2,
		draft: true,
		body: "Did it.\n\n## Waiting\n\n- Maintainer: merge now or later?\n",
	});
	// Only a draft hands back, so this one's leftover section counts for nothing.
	github.setPull(REPO, { number: 3, labels: ["quest:active"], body: "## Waiting\n\n- Maintainer: stale\n" });
	await resetRaw();
});

test("short links negotiate HTML, Markdown, and JSON for a PR, issue, quest, and prompt", async () => {
	github.memberships.set("moq-dev/alice", "admin");
	github.users.set("bob", 2);
	github.memberships.set("moq-dev/bob", "member");
	github.setPull(REPO, { number: 69, title: "Add the feature", body: "## Summary\n\nUseful change." });
	github.issues.set(`${REPO}/70`, { title: "An issue", body: "Its description.", state: "OPEN" });
	github.issues.set(`${REPO}/71`, {
		title: "Transferred",
		body: "Private issue.",
		state: "OPEN",
		repositoryId: REPO + 1,
	});
	await installed();
	const signal = {
		kind: "finding",
		url: "https://github.com/moq-dev/example/pull/69#discussion_r1",
		author: "reviewer",
		text: "Resolve the missing check.",
	};
	await index()
		.prepare("UPDATE pulls SET status = json_set(status, '$.signals', json(?)) WHERE number = 69")
		.bind(JSON.stringify([signal]))
		.run();
	// This PR is only on GitHub, so the short link needs its prose summary from the fallback.
	github.setPull(REPO, { number: 72, body: "A short summary.\n\n## Test plan\n\nCheck it." });
	const alice = new Browser();
	await alice.signIn(github, "alice");
	const token = await issue(1, "test", Date.now());
	const auth = { Authorization: `Bearer ${token}` };

	for (const [url, headers] of [
		["/example/69", { Accept: "text/markdown" }],
		["/example/69.md", { Accept: "application/json" }],
		["/example/69", auth],
		["/example/69", { ...auth, Accept: "text/*" }],
	] as const) {
		const res = await alice.fetch(url, { headers });
		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toContain("text/markdown");
		expect(res.headers.get("Vary")).toContain("Authorization");
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		const markdown = await res.text();
		expect(markdown).toContain("Add the feature");
		expect(markdown).toContain("Resolve the missing check.");
		expect(markdown).toContain("## Agent Instructions");
		expect(markdown).toContain("quest status https://github.com/moq-dev/example/pull/69");
		expect(markdown).toContain("quest pr view https://github.com/moq-dev/example/pull/69");
		expect(markdown).toContain("quest merge https://github.com/moq-dev/example/pull/69 --land");
	}
	const html = await alice.page("/EXAMPLE/69");
	expect(html).toContain('<link rel="alternate" type="text/markdown" href="/example/69.md"');
	expect(html).toContain("Open on GitHub");
	expect(html).toContain("Resolve the missing check.");
	const json = await alice.fetch("/example/69.json", { headers: auth });
	expect(await json.json()).toMatchObject({
		kind: "pull",
		number: 69,
		state: "open",
		url: "/example/69",
		githubUrl: "https://github.com/moq-dev/example/pull/69",
		signals: [signal],
		agentInstructions: { heading: "## Agent Instructions" },
	});
	const issueJson = await alice.fetch("/example/70", { headers: { ...auth, Accept: "application/json" } });
	expect(await issueJson.json()).toMatchObject({
		kind: "issue",
		title: "An issue",
		githubUrl: "https://github.com/moq-dev/example/issues/70",
	});
	expect((await alice.fetch("/example/71.json", { headers: auth })).status).toBe(404);
	const unindexed = await alice.fetch("/example/72.json", { headers: auth });
	expect(await unindexed.json()).toMatchObject({ kind: "pull", summary: "A short summary." });

	const queries = () => github.log.filter((call) => call.path === "/graphql").length;
	const before = queries();
	const quest = await alice.fetch("/example/q/m0/ready.json", { headers: auth });
	expect(await quest.json()).toMatchObject({
		kind: "quest",
		path: "quest/m0/ready.md",
		text: TREE["quest/m0/ready.md"],
	});
	expect(queries()).toBe(before);
	expect(await alice.page("/example/q/m0/ready")).toContain("Start me.");
	expect((await alice.fetch("/example/q/m0%2Fready.json", { headers: auth })).status).toBe(404);
	const signIn = await new Browser().fetch("/example/q/m0/build%2Ejson?from=list");
	expect(signIn.headers.get("Location")).toBe(
		`/sign-in?back=${encodeURIComponent("/example/q/m0/build%2Ejson?from=list")}`,
	);
	expect(await alice.page("/example/q/m0/%72eady")).toContain('name="back" value="/example/q/m0/%72eady"');

	const id = await index()
		.prepare("SELECT id FROM prompts WHERE quest = ?")
		.bind("quest/m0/asks.md")
		.first<number>("id");
	const prompt = `/p/${REPO}-${id}`;
	const promptJson = await alice.fetch(`${prompt}.json`, { headers: auth });
	expect(await promptJson.json()).toMatchObject({ kind: "prompt", message: "pick a name", waiting: true });
	expect(await alice.page(prompt)).toContain(`action="/inbox/${REPO}/${id}"`);
	const bob = new Browser();
	await bob.signIn(github, "bob");
	expect((await bob.fetch(`${prompt}.json`)).status).toBe(404);
	expect((await new Browser().fetch("/example/69.json")).status).toBe(401);
	expect((await alice.fetch("/example/69.json", { headers: { Authorization: "Bearer invalid" } })).status).toBe(401);
	const docs = await new Browser().page("/llms.txt");
	for (const text of [
		"/<repo>/<number>",
		"/<repo>/q/<quest-path>",
		"/p/<id>",
		"/llms.txt",
		"Authorization: Bearer <quest-token>",
	])
		expect(docs).toContain(text);
});

test("a PR brief keeps the findings a diff-identical head carries, links the current name, and labels body scores", async () => {
	github.memberships.set("moq-dev/alice", "admin");
	const repo = github.repos.get(REPO);
	if (!repo) throw new Error("no fake repository");
	const head = (73).toString(16).padStart(40, "a");
	github.commits.set(head, { files: new Map(repo.files), parents: [repo.commit], message: "change" });
	const record = `Done.\n\n## Review\n\n${REVIEW_MARK}\n\n- Risk: low, \`docs only\`\n- Classified: low by default\n- Head: ${head}\n${github.riskFileLine(REPO)}`;
	github.setPull(REPO, {
		number: 73,
		body: `${record}- Reviewer: claude, m, high effort\n- Session: \`body\`, round 1\n- Score: 10/10, \`Claimed.\`\n`,
	});
	await installed();
	const alice = new Browser();
	await alice.signIn(github, "alice");
	await attest(github, REPO, 73, { outcome: "findings open" });
	await deliver("pull_request", { action: "edited", installation, repository, pull_request: { number: 73 } });
	await settle();
	// A push that only rewords the commit keeps the review, findings open, of the head before it.
	const reworded = "b".repeat(40);
	github.commits.set(reworded, { files: new Map(repo.files), parents: [repo.commit], message: "reworded" });
	github.diffs.set(head, "same diff\n");
	github.diffs.set(reworded, "same diff\n");
	github.setPull(REPO, { number: 73, sha: reworded });
	await deliver("pull_request", { action: "synchronize", installation, repository, pull_request: { number: 73 } });
	await settle();
	expect(await status(73)).toMatchObject({ head: reworded, reviewRecord: null });
	// The index's URL can name a repository that has since taken the old name.
	await index().prepare("UPDATE pulls SET url = 'https://github.com/moq-dev/old/pull/73' WHERE number = 73").run();
	const token = await issue(1, "brief", Date.now());
	const res = await alice.fetch("/example/73.json", { headers: { Authorization: `Bearer ${token}` } });
	const brief = await res.json<{ githubUrl: string; findings: unknown[]; reviews: unknown[] }>();
	expect(brief.githubUrl).toBe("https://github.com/moq-dev/example/pull/73");
	expect(brief.findings).toEqual([{ title: "Nit", severity: "low", path: "a", line: 1 }]);
	expect(brief.reviews).toEqual([
		{ reviewer: expect.stringContaining("gpt-6.1-sol"), rounds: 1, score: 9, claimed: false },
		{ reviewer: "claude, m, high effort", rounds: 0, score: 10, claimed: true },
	]);
	// A row indexed before `review_head` was lacks it until its object's first sweep after the deploy.
	const findings = async () => {
		const res = await alice.fetch("/example/73.json", { headers: { Authorization: `Bearer ${token}` } });
		return (await res.json<{ findings: unknown[] }>()).findings;
	};
	await swept(REPO);
	await index().prepare("UPDATE pulls SET review_head = NULL WHERE number = 73").run();
	await runInDurableObject(object(), (_, state) => state.storage.put("schema", SCHEMA.replace(" review-head", "")));
	expect(await findings()).toEqual([]);
	await swept(REPO);
	expect(await findings()).toEqual([{ title: "Nit", severity: "low", path: "a", line: 1 }]);
	// A push that changes the diff leaves the earlier run's findings judging other code.
	const changed = "c".repeat(40);
	github.commits.set(changed, { files: new Map(repo.files), parents: [reworded], message: "changed" });
	github.diffs.set(changed, "another diff\n");
	github.setPull(REPO, { number: 73, sha: changed });
	await deliver("pull_request", { action: "synchronize", installation, repository, pull_request: { number: 73 } });
	await settle();
	expect(await status(73)).toMatchObject({ head: changed });
	const stale = await alice.fetch("/example/73.json", { headers: { Authorization: `Bearer ${token}` } });
	expect((await stale.json<{ findings: unknown[] }>()).findings).toEqual([]);
	expect(
		await (await alice.fetch("/example/73.md", { headers: { Authorization: `Bearer ${token}` } })).text(),
	).toContain("10/10 · as the PR body's review record states");
	// An object still running the code from before `review_head`, mid-deploy, lacks the column.
	await runInDurableObject(object(), (_, state) => state.storage.sql.exec("ALTER TABLE pulls DROP COLUMN review_head"));
	const old = await alice.fetch("/example/73.json", { headers: { Authorization: `Bearer ${token}` } });
	expect(old.status).toBe(200);
	expect((await old.json<{ findings: unknown[] }>()).findings).toEqual([]);
});

test("onboarding refuses colliding and reserved slugs until an admin chooses an available one", async () => {
	await installed();
	const id = REPO + 1;
	const install = INSTALLATION + 1;
	const stranger = { id: install };
	await github.createRepo(id, "kixel-ai", "EXAMPLE", TREE);
	github.installations.set(install, { account: "kixel-ai", repositories: new Set([id]), suspended: false });
	const refresh = () => repos.installation(env, install).refresh(install, Date.now());
	const slug = () => env.DB.prepare("SELECT slug FROM repositories WHERE id = ?").bind(id).first<string>("slug");
	await refresh();
	expect(await repos.blockedSlugs(env)).toEqual([{ id, owner: "kixel-ai", name: "EXAMPLE" }]);
	expect(await slug()).toBeNull();

	await github.createRepo(id, "kixel-ai", "FORGE", TREE);
	await refresh();
	expect(await repos.blockedSlugs(env)).toEqual([{ id, owner: "kixel-ai", name: "FORGE" }]);
	expect(await slug()).toBeNull();
	expect(await repos.chooseSlug(env, id, "Forge")).toMatch(/unreserved/);
	expect(await repos.chooseSlug(env, id, "eXample")).toMatch(/already assigned/);
	expect(await repos.chooseSlug(env, id, "temporary")).toBeNull();
	expect(await repos.releaseSlug(env, id)).toBe(true);
	expect(await repos.chooseSlug(env, id, "Other-Example")).toBeNull();
	expect((await deliver("installation", { action: "created", installation: stranger })).status).toBe(200);
	expect(await slug()).toBe("other-example");
	expect(await repos.blockedSlugs(env)).toEqual([]);
	expect(await repos.chooseSlug(env, id, "different")).toMatch(/already has a slug/);
	await object(id).remove(id, install);
	expect(await repos.releaseSlug(env, id)).toBe(false);
	expect(await repos.chooseSlug(env, id, "different")).toMatch(/already has a slug/);
	expect(await repos.chooseSlug(env, id + 1, "other-example")).toMatch(/already assigned/);
	await refresh();
	expect(await slug()).toBe("other-example");
});

test("onboarding takes a free default slug when a renamed namesake keeps a different slug", async () => {
	await installed();
	await github.createRepo(REPO, "moq-dev", "runner", TREE);
	await repos.installation(env, INSTALLATION).refresh(INSTALLATION, Date.now());

	const id = REPO + 1;
	const install = INSTALLATION + 1;
	await github.createRepo(id, "kixel-ai", "Runner", TREE);
	github.installations.set(install, { account: "kixel-ai", repositories: new Set([id]), suspended: false });
	await repos.installation(env, install).refresh(install, Date.now());

	const rows = await env.DB.prepare("SELECT id, name, slug FROM repositories ORDER BY id").all();
	expect(rows.results).toEqual([
		{ id: REPO, name: "runner", slug: "example" },
		{ id, name: "Runner", slug: "runner" },
	]);
	expect(await repos.blockedSlugs(env)).toEqual([]);
});

afterEach(async () => {
	try {
		await expectRebuilt();
	} finally {
		vi.useRealTimers();
		vi.restoreAllMocks();
	}
});

test("installing the App indexes the quest tree and the open pull requests", async () => {
	await installed();

	expect(await quests()).toEqual({
		"quest/README.md": {
			title: "Example",
			size: null,
			kind: "epic",
			state: "blocked",
			requires: '["quest/m0/README.md"]',
			waits: "[]",
		},
		"quest/m0/README.md": {
			title: "m0",
			size: null,
			kind: "epic",
			state: "blocked",
			requires: JSON.stringify([
				"quest/m0/asks.md",
				"quest/m0/blocked.md",
				"quest/m0/epic/README.md",
				"quest/m0/ready.md",
			]),
			waits: "[]",
		},
		"quest/m0/asks.md": {
			title: "[L] Asks",
			size: "L",
			kind: "quest",
			state: "ready",
			requires: "[]",
			waits: JSON.stringify([
				{ party: "Maintainer", text: "pick a name" },
				{ party: "moq-dev/moq", text: "release 1.0" },
			]),
		},
		"quest/m0/blocked.md": {
			title: "[M] Blocked",
			size: "M",
			kind: "quest",
			state: "blocked",
			requires: '["quest/m0/ready.md"]',
			waits: "[]",
		},
		"quest/m0/epic/README.md": {
			title: "Epic",
			size: null,
			kind: "epic",
			state: "blocked",
			requires: '["quest/m0/epic/part.md"]',
			waits: "[]",
		},
		"quest/m0/epic/part.md": {
			title: "[XS] Part",
			size: "XS",
			kind: "quest",
			state: "ready",
			requires: "[]",
			waits: "[]",
		},
		"quest/m0/ready.md": { title: "[S] Ready", size: "S", kind: "quest", state: "ready", requires: "[]", waits: "[]" },
	});
	expect(await pulls()).toEqual([
		{ number: 1, quest: "quest/m0/ready.md", draft: 1, held: 0, handed_back: 0, waits: "[]" },
		{
			number: 2,
			quest: null,
			draft: 1,
			held: 0,
			handed_back: 1,
			waits: JSON.stringify([
				{ party: "Maintainer", text: "merge now or later?", kind: "prose", options: [], action: false },
			]),
		},
		{ number: 3, quest: null, draft: 0, held: 1, handed_back: 0, waits: "[]" },
	]);
	const repo = await env.DB.prepare("SELECT owner, name, commit_sha, error FROM repositories WHERE id = ?")
		.bind(REPO)
		.first();
	expect(repo).toEqual({ owner: "moq-dev", name: "example", commit_sha: github.repos.get(REPO)?.commit, error: null });
});

test("a push and a pull request event each change the right row from the webhook alone", async () => {
	await installed();
	const before = await quests();

	// A push that adds a `## Required` blocks the quest.
	await github.push(REPO, {
		"quest/m0/asks.md": `${TREE["quest/m0/asks.md"]}\n## Required\n\n- [Ready](/quest/m0/ready.md)\n`,
	});
	await deliver("push", { ref: "refs/heads/main", installation, repository });
	await settle();
	expect((await quests())["quest/m0/asks.md"]?.state).toBe("blocked");
	expect((await quests())["quest/m0/ready.md"]).toEqual(before["quest/m0/ready.md"]);

	// A deleted quest's row goes, and what required it is ready.
	await github.push(REPO, { "quest/m0/ready.md": null });
	await deliver("push", { ref: "refs/heads/main", installation, repository });
	await settle();
	expect((await quests())["quest/m0/ready.md"]).toBeUndefined();

	// A PR leaving draft, and another closing.
	github.setPull(REPO, { number: 1, draft: false });
	github.setPull(REPO, { number: 3, state: "closed" });
	await deliver("pull_request", { action: "ready_for_review", installation, repository, pull_request: { number: 1 } });
	await deliver("pull_request", { action: "closed", installation, repository, pull_request: { number: 3 } });
	await settle();
	expect((await pulls()).map((p) => [p.number, p.draft])).toEqual([
		[1, 0],
		[2, 1],
	]);

	// A push to another branch reads nothing.
	const reads = github.log.length;
	await deliver("push", { ref: "refs/heads/feature", installation, repository });
	expect(await settle()).toBe(false);
	expect(github.log.length).toBe(reads);
});

test("an empty repository indexes without failing, and the sweep finds its first push without a webhook", async () => {
	await github.createRepo(REPO, "moq-dev", "example", null);
	const refs = () => github.log.filter((r) => r.path.endsWith("/git/ref/heads/main")).map((r) => r.status);
	const row = () =>
		env.DB.prepare("SELECT error, commit_sha, indexed_at FROM repositories WHERE id = ?")
			.bind(REPO)
			.first<{ error: string | null; commit_sha: string | null; indexed_at: number | null }>();
	await installed();
	expect(refs()).toEqual([409]);
	// Indexed, with no commit, and no read left to retry.
	expect(await row()).toEqual({ error: null, commit_sha: null, indexed_at: Date.now() });
	expect(await reading()).toBe(false);
	await sweep();
	expect(refs()).toEqual([409, 409]);
	expect((await row())?.error).toBeNull();

	// Its first push, whose webhook never arrives.
	await github.push(REPO, TREE);
	await sweep();
	await settle();
	expect(refs().slice(2)).toEqual([200]);
	expect((await quests())["quest/m0/ready.md"]?.state).toBe("ready");
	expect((await row())?.error).toBeNull();
});

test("the sweep corrects what a missed webhook left stale, and costs only 304s when nothing changed", async () => {
	await installed();
	github.log.length = 0;
	await sweep();
	// The sweep also pokes the base's queue, whose pass reads the base's rules and head afresh.
	const queue = /^\/repos\/moq-dev\/example\/(rules\/branches|branches|git\/ref\/heads)\/main\b/;
	const reads = github.log.filter((r) => r.path.startsWith("/repos/") && !queue.test(r.path));
	expect(reads.length).toBeGreaterThan(0);
	expect(reads.every((r) => r.status === 304)).toBe(true);

	await github.push(REPO, { "quest/m0/new.md": "# [S] New\n\n## Goal\n\nArrived without a webhook.\n" });
	github.setPull(REPO, { number: 2, draft: false, body: "Done." });
	github.setPull(REPO, { number: 4, draft: true });
	await sweep();
	expect((await quests())["quest/m0/new.md"]?.state).toBe("ready");
	expect((await pulls()).map((p) => [p.number, p.draft, p.handed_back])).toEqual([
		[1, 1, 0],
		[2, 0, 0],
		[3, 0, 0],
		[4, 1, 0],
	]);
});

const LISTING = "/repos/moq-dev/example/pulls?state=open&per_page=100";

/**
 * Holds the next listing of the repository's open pull requests until `release`, as a sweep that outlasts the cron's
 * interval; `listed` resolves once it is reached.
 */
function holdListing(): { listed: Promise<void>; release: () => void } {
	let reached!: () => void;
	const listed = new Promise<void>((resolve) => {
		reached = resolve;
	});
	let release!: () => void;
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	let holding = true;
	const fetch = github.fetch.bind(github);
	vi.spyOn(github, "fetch").mockImplementation(async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (holding && `${url.pathname}${url.search}` === LISTING) {
			holding = false;
			reached();
			await held;
		}
		return fetch(input, init);
	});
	return { listed, release };
}

/** Starts a sweep of the repository, returning its end once it reaches the held listing. */
async function sweeping(listed: Promise<void>): Promise<{ ran: Promise<unknown> }> {
	const request = object().sweep(Date.now());
	// Once asked: a sweep the request runs itself reaches the listing without the alarm.
	const ran = Promise.race([listed, request]).then(() => drain(REPO));
	await listed;
	return { ran: Promise.all([request, ran]) };
}

test("sweep requests that arrive while one runs coalesce into one more", async () => {
	await installed();
	await sweep();
	const { listed, release } = holdListing();
	github.log.length = 0;
	const { ran } = await sweeping(listed);
	const requests = Array.from({ length: 5 }, () => object().sweep(Date.now()));
	release();
	await Promise.all([...requests, ran]);
	await drain(REPO);
	expect(github.log.filter((r) => r.path === LISTING)).toHaveLength(2);
});

test("a removal while a sweep runs ends, and the sweep after it finds no repository", async () => {
	await installed();
	await sweep();
	const { listed, release } = holdListing();
	const { ran } = await sweeping(listed);
	const removal = object().remove(REPO, INSTALLATION);
	release();
	await Promise.all([removal, ran]);
	expect(await rows("repositories")).toBe(0);
});

test.each([
	["holds its slug", async () => {}],
	[
		"is blocked from its slug",
		async () => {
			// Another repository reserved its name, so it stays indexed without a short name.
			await env.DB.batch([
				env.DB.prepare("DELETE FROM repository_slug_choices WHERE repository_id = ?").bind(REPO),
				env.DB.prepare("UPDATE repositories SET slug = NULL WHERE id = ?").bind(REPO),
				env.DB.prepare("INSERT INTO repository_slug_choices (repository_id, slug) VALUES (?, 'example')").bind(
					REPO + 50,
				),
				env.DB.prepare(
					"INSERT INTO repository_slug_blocks (repository_id, installation_id, owner, name) VALUES (?, ?, 'moq-dev', 'example')",
				).bind(REPO, INSTALLATION),
			]);
		},
	],
])("tracking a repository already tracked as it is, which %s, never waits behind its sweep", async (_, setup) => {
	await installed();
	await sweep();
	await setup();
	const { listed, release } = holdListing();
	const { ran } = await sweeping(listed);
	const info = { id: REPO, installationId: INSTALLATION, owner: "moq-dev", name: "example", defaultBranch: "main" };
	// Answered while the sweep still holds the listing: a wait behind it would never end before `release`.
	await object().track({ ...info, private: true });
	// A change still takes its turn.
	const rename = object().track({ ...info, name: "renamed", private: true });
	release();
	await Promise.all([rename, ran]);
	expect(await env.DB.prepare("SELECT name FROM repositories WHERE id = ?").bind(REPO).first("name")).toBe("renamed");
});

/** The pull request's `quest status` facts as the index holds them, parsed. */
async function status(number: number) {
	const row = await index()
		.prepare(
			`SELECT head_sha, reviews, review_record, checks, auto_merge, merge_queue, landing_stopped FROM pulls
		WHERE repository_id = ? AND number = ?`,
		)
		.bind(REPO, number)
		.first<Record<string, string | null>>();
	if (!row) throw new Error(`no row for #${number}`);
	const parse = (value: string | null) => (value === null ? null : JSON.parse(value));
	return {
		head: row.head_sha,
		reviews: parse(row.reviews),
		reviewRecord: parse(row.review_record),
		checks: parse(row.checks),
		autoMerge: parse(row.auto_merge),
		mergeQueue: parse(row.merge_queue),
		landingStopped: parse(row.landing_stopped),
	};
}

/** Each quest's hosts and claim, by path. */
async function claims() {
	const { results } = await index()
		.prepare(
			"SELECT path, hosts, claimed, claim_url FROM quests WHERE repository_id = ? AND kind = 'quest' ORDER BY path",
		)
		.bind(REPO)
		.all<{ path: string; hosts: string; claimed: number; claim_url: string | null }>();
	return Object.fromEntries(results.map(({ path, ...row }) => [path, row]));
}

const PR1 = "https://github.com/moq-dev/example/pull/1";
/** PR 1's head, as the fake names it. */
const HEAD1 = (1).toString(16).padStart(40, "a");

/** Each way PR 1's status moves on GitHub, the webhook GitHub sends for it, and the facts it leaves. */
function changes(): { change: () => unknown; event: string; payload: object; facts: object }[] {
	const now = new Date().toISOString();
	const pull_request = { number: 1, base: { ref: "main" } };
	return [
		{
			change: () =>
				github.setPull(REPO, { number: 1, reviews: [{ author: "bob", state: "CHANGES_REQUESTED", commit: HEAD1 }] }),
			event: "pull_request_review",
			payload: { action: "submitted", installation, repository, pull_request },
			facts: { reviews: [{ reviewer: "bob", state: "changes_requested", current: true, commit: HEAD1 }] },
		},
		{
			// A maintainer's round records the head, which a commit on the base makes one a posted run can name.
			change: async () => {
				await new Browser().signIn(github, "alice");
				const repo = github.repos.get(REPO);
				if (!repo) throw new Error("no fake repository");
				github.commits.set(HEAD1, { files: new Map(repo.files), parents: [repo.commit], message: "change" });
				github.setPull(REPO, {
					number: 1,
					body: `Done.\n\n## Review\n\n${REVIEW_MARK}\n\n- Risk: low, \`docs only\`\n- Classified: low by default\n- Head: ${HEAD1}\n${github.riskFileLine(REPO)}`,
				});
				await attest(github, REPO, 1);
			},
			event: "pull_request",
			payload: { action: "edited", installation, repository, pull_request },
			facts: { reviewRecord: { state: "current", head: HEAD1, localReview: true } },
		},
		{
			change: () =>
				github.setChecks(REPO, HEAD1, [
					{ name: "lint", conclusion: "success" },
					{ name: "test", conclusion: "failure" },
				]),
			event: "check_run",
			payload: { action: "completed", installation, repository, check_run: { head_sha: HEAD1 } },
			facts: {
				checks: {
					state: "failure",
					passed: 1,
					failing: [{ name: "test", required: false, result: "failure", url: null }],
					pending: [],
				},
			},
		},
		{
			change: () => github.setPull(REPO, { number: 1, autoMerge: now }),
			event: "pull_request",
			payload: { action: "auto_merge_enabled", installation, repository, pull_request },
			facts: { autoMerge: { method: "squash", enabledBy: "alice", enabledAt: now, head: HEAD1 } },
		},
		{
			change: () => github.setPull(REPO, { number: 1, queued: now }),
			event: "pull_request",
			payload: { action: "enqueued", installation, repository, pull_request },
			facts: { mergeQueue: { state: "queued", position: 1, enqueuedAt: now } },
		},
	];
}

test("installing the App indexes each quest's hosts and claim and each pull request's status", async () => {
	await installed();
	expect(await claims()).toEqual({
		"quest/m0/asks.md": { hosts: "[]", claimed: 0, claim_url: null },
		"quest/m0/blocked.md": { hosts: "[]", claimed: 0, claim_url: null },
		"quest/m0/epic/part.md": { hosts: "[]", claimed: 0, claim_url: null },
		"quest/m0/ready.md": { hosts: '["macos"]', claimed: 1, claim_url: PR1 },
	});
	expect(await status(1)).toEqual({
		head: HEAD1,
		reviews: [],
		reviewRecord: null,
		checks: { state: null, passed: 0, failing: [], pending: [] },
		autoMerge: null,
		mergeQueue: null,
		landingStopped: null,
	});
});

test("a review, a failing check, a pick, a queue entry, and a drop each change the right pull request from the webhook alone", async () => {
	await installed();
	const other = await status(2);
	for (const { change, event, payload, facts } of changes()) {
		await change();
		expect((await deliver(event, payload)).status).toBe(200);
		expect(await settle()).toBe(true);
		expect(await status(1)).toMatchObject(facts);
	}
	expect(await status(2)).toEqual(other);

	// The queue drops it with a comment, ending its queue entry and its pick.
	const at = new Date(Date.now() + 1000).toISOString();
	github.setPull(REPO, {
		number: 1,
		autoMerge: null,
		queued: null,
		comments: [{ body: "Dropped.\n\n<!-- quest land: failed_checks -->", at }],
	});
	await deliver("issue_comment", {
		action: "created",
		installation,
		repository,
		issue: { number: 1, pull_request: {} },
	});
	await settle();
	expect(await status(1)).toMatchObject({
		autoMerge: null,
		mergeQueue: null,
		landingStopped: { reason: "failed_checks", actor: "alice", at },
	});

	// A check on a commit no open PR has as its head reads nothing, nor does a comment on an issue.
	await deliver("check_run", {
		action: "completed",
		installation,
		repository,
		check_run: { head_sha: "f".repeat(40) },
	});
	await deliver("issue_comment", { action: "created", installation, repository, issue: { number: 9 } });
	expect(await settle()).toBe(false);
});

test("a governing review its repository derives only after the read its post marked has its PR read again", async () => {
	await installed();
	const [, review] = changes();
	// Its repository's own replay of the post fails, as when its storage is down; D1's still derives it.
	await index()
		.prepare("CREATE TRIGGER failing BEFORE INSERT ON review_records BEGIN SELECT 1 FROM d1_is_down; END")
		.run();
	await review?.change();
	// The read the post marked runs without the review.
	expect(await settle()).toBe(true);
	expect(await status(1)).toMatchObject({ reviewRecord: null });
	await index().prepare("DROP TRIGGER failing").run();
	await object().replayPosts();
	expect(await settle()).toBe(true);
	expect(await status(1)).toMatchObject(review?.facts ?? {});
});

test("a governing review its repository owes when a deploy changes the derivation still has its PR read again", async () => {
	await installed();
	const [, review] = changes();
	await index()
		.prepare("CREATE TRIGGER failing BEFORE INSERT ON review_records BEGIN SELECT 1 FROM d1_is_down; END")
		.run();
	await review?.change();
	expect(await settle()).toBe(true);
	expect(await status(1)).toMatchObject({ reviewRecord: null });
	await index().prepare("DROP TRIGGER failing").run();
	// An older derivation, so the replay below also rebuilds the views, which must not derive the review unmarked.
	await runInDurableObject(object(), (_, state) => state.storage.put("raw:derived", true));
	await object().replayPosts();
	expect(await settle()).toBe(true);
	expect(await status(1)).toMatchObject(review?.facts ?? {});
});

test("a replayed governing review naming no pull request's number clears its mark once read", async () => {
	await installed();
	const head = (5).toString(16).padStart(40, "a");
	await new Browser().signIn(github, "alice");
	const repo = github.repos.get(REPO);
	if (!repo) throw new Error("no fake repository");
	github.commits.set(head, { files: new Map(repo.files), parents: [repo.commit], message: "change" });
	github.setPull(REPO, {
		number: 5,
		sha: head,
		body: `Done.\n\n## Review\n\n${REVIEW_MARK}\n\n- Risk: low, \`docs only\`\n- Classified: low by default\n- Head: ${head}\n${github.riskFileLine(REPO)}`,
	});
	await index()
		.prepare("CREATE TRIGGER failing BEFORE INSERT ON review_records BEGIN SELECT 1 FROM d1_is_down; END")
		.run();
	await attest(github, REPO, 5);
	// The number turns out to be an issue's. With issues disabled, only the mark being a post's tells the 404 apart from a
	// lagging replica, so the upload's own mark clears with no issues read.
	repo.pulls.delete(5);
	github.issues.set(`${REPO}/5`, { title: "A bug", body: "", state: "OPEN" });
	github.refuse = (_, path) =>
		path === issuePath(5) ? { status: 410, message: "Issues are disabled for this repo" } : null;
	github.log.length = 0;
	expect(await settle()).toBe(true);
	expect(await marked()).toEqual([]);
	expect(await readError()).toBeNull();
	expect(github.log.filter((r) => r.path.includes("/issues/"))).toEqual([]);
	await index().prepare("DROP TRIGGER failing").run();
	await object().replayPosts();
	expect(await settle()).toBe(true);
	expect(await marked()).toEqual([]);
	expect(await readError()).toBeNull();
});

test("a burst of deliveries is read once it ends, and one of only CI progress once a longer wait ends", async () => {
	await installed();
	const alarm = async () =>
		(await runInDurableObject(object(), (_, state) => state.storage.get<number>("due:index"))) ?? null;
	const start = Date.now();
	const burst = start + 10_000;
	const progress = start + 30_000;
	const pull_request = { number: 1, base: { ref: "main" } };
	await deliver("check_run", { action: "completed", installation, repository, check_run: { head_sha: HEAD1 } });
	expect(await alarm()).toBe(progress);
	await deliver("status", { sha: HEAD1, state: "success", installation, repository });
	expect(await alarm()).toBe(progress);
	// A review brings the read forward, with the progress marked before it, and a later mark never postpones it.
	await deliver("pull_request_review", { action: "submitted", installation, repository, pull_request });
	expect(await alarm()).toBe(burst);
	vi.setSystemTime(start + 5_000);
	await deliver("pull_request_review_comment", { action: "created", installation, repository, pull_request });
	expect(await alarm()).toBe(burst);
	vi.setSystemTime(start);
	expect(await settle()).toBe(true);
	expect(await alarm()).toBeNull();

	// Marked during a read, progress waits the longer once the read ends, and other activity only for its burst.
	const reads: [{ commit?: string; pulls?: number[] }, number][] = [
		[{ commit: HEAD1 }, progress],
		[{ pulls: [2] }, burst],
	];
	for (const [during, due] of reads) {
		let marked: Promise<void> | null = null;
		github.beforeRequest = (_, path) => {
			if (!path.endsWith("/pulls/1")) return false;
			marked = object().changed(during);
			return true;
		};
		await deliver("pull_request", { action: "edited", installation, repository, pull_request });
		expect(await settle()).toBe(true);
		expect(marked).not.toBeNull();
		await marked;
		expect(await alarm()).toBe(due);
		expect(await settle()).toBe(true);
	}

	// A failed read keeps its wait, even past a burst's.
	github.down = "/pulls/1";
	await deliver("pull_request", { action: "edited", installation, repository, pull_request });
	expect(await settle()).toBe(true);
	expect(await alarm()).toBe(start + 60_000);
	await deliver("pull_request_review", { action: "submitted", installation, repository, pull_request });
	expect(await alarm()).toBe(start + 60_000);
	github.down = null;
	expect(await settle()).toBe(true);
	expect(await alarm()).toBeNull();
	await deliver("check_run", { action: "completed", installation, repository, check_run: { head_sha: HEAD1 } });
	expect(await alarm()).toBe(progress);
});

test("the sweep corrects a review, a check, a pick, and a claim whose webhooks never arrive", async () => {
	await installed();
	const all = changes();
	for (const { change } of all) await change();
	github.setBranch(REPO, "quest/m0/asks", "c".repeat(40));
	await sweep();
	for (const { facts } of all) expect(await status(1)).toMatchObject(facts);
	expect((await claims())["quest/m0/asks.md"]).toMatchObject({ claimed: 1, claim_url: null });

	// A check reporting moves no PR's `updated_at`, so the sweep finds it by the head's checks alone.
	github.setChecks(REPO, HEAD1, [
		{ name: "lint", conclusion: "success" },
		{ name: "test", conclusion: "success" },
	]);
	await sweep();
	expect((await status(1)).checks).toEqual({ state: "success", passed: 2, failing: [], pending: [] });
});

test("a pushed claim branch claims its quest, and a merged pull request's branch does not", async () => {
	await installed();
	const ref = "refs/heads/quest/m0/asks";
	github.setBranch(REPO, "quest/m0/asks", "c".repeat(40));
	await deliver("push", { ref, created: true, deleted: false, installation, repository });
	await settle();
	expect((await claims())["quest/m0/asks.md"]).toEqual({ hosts: "[]", claimed: 1, claim_url: null });

	github.setBranch(REPO, "quest/m0/asks", null);
	await deliver("push", { ref, created: false, deleted: true, installation, repository });
	await settle();
	expect((await claims())["quest/m0/asks.md"]?.claimed).toBe(0);

	// A push to the branch an open PR comes from reads nothing: the PR holds the claim either way.
	const ready = "refs/heads/quest/m0/ready";
	await deliver("push", { ref: ready, created: false, deleted: false, installation, repository });
	expect(await settle()).toBe(false);

	// PR 1 merges and its branch stays behind, holding nothing.
	github.setPull(REPO, { number: 1, state: "closed", merged: true });
	await deliver("pull_request", { action: "closed", installation, repository, pull_request: { number: 1 } });
	await settle();
	expect((await claims())["quest/m0/ready.md"]).toEqual({ hosts: '["macos"]', claimed: 0, claim_url: null });
	expect((await pulls()).map((p) => p.number)).toEqual([2, 3]);

	// New work pushed onto the merged PR's branch claims the quest again.
	github.setBranch(REPO, "quest/m0/ready", "d".repeat(40));
	await deliver("push", { ref: ready, created: false, deleted: false, installation, repository });
	await settle();
	expect((await claims())["quest/m0/ready.md"]).toEqual({ hosts: '["macos"]', claimed: 1, claim_url: null });

	// A closed PR that did not merge still holds its quest by its branch, since that work may be wanted back.
	github.setPull(REPO, { number: 4, head: "quest/m0/blocked", state: "closed" });
	await sweep();
	expect((await claims())["quest/m0/blocked.md"]).toEqual({ hosts: "[]", claimed: 1, claim_url: null });
});

test("a sweep fails while the App misses an event the plan needs, and forgets old sessions", async () => {
	await installed();
	const alice = new Browser();
	await alice.signIn(github, "alice");
	await sweep();
	// The App's settings on GitHub decide what it hears, so each missing event fails the sweep until it subscribes.
	for (const missing of ["repository", "status"]) {
		const events = github.events;
		github.events = events.filter((event) => event !== missing);
		await expect(repos.sweep(env, Date.now())).rejects.toThrow(/sweep failed/);
		github.events = events;
	}
	await sweep();
	// Aged rather than the clock moved, so no repository object keeps state from a day other tests never reach.
	await env.DB.prepare("UPDATE sessions SET created_at = created_at - ?").bind(auth.SESSION_AGE).run();
	await sweep();
	expect(await env.DB.prepare("SELECT count(*) AS n FROM sessions").first("n")).toBe(0);
});

test("a sweep whose claim read failed reads the claims again", async () => {
	github.setBranch(REPO, "quest/m0/blocked", "c".repeat(40));
	await installed();
	expect((await claims())["quest/m0/blocked.md"]?.claim_url).toBeNull();

	// A PR opens from the claim branch without a webhook, and the claim read after the listing fails.
	github.setPull(REPO, { number: 4, head: "quest/m0/blocked", sha: "c".repeat(40) });
	github.down = "/git/matching-refs/";
	await sweepFails(sweep);
	github.down = null;
	// Neither the listing nor the branches have changed since, so only the failed read says to look again.
	await sweep();
	expect((await claims())["quest/m0/blocked.md"]?.claim_url).toBe("https://github.com/moq-dev/example/pull/4");
});

test("a tree read whose claim read failed reads the claims again on retry", async () => {
	await installed();
	github.setBranch(REPO, "quest/m0/new", "c".repeat(40));
	await github.push(REPO, { "quest/m0/new.md": "# [S] New\n\n## Goal\n\nClaimed before it landed.\n" });
	github.down = "/git/matching-refs/";
	await deliver("push", { ref: "refs/heads/main", installation, repository });
	expect(await settle()).toBe(true);
	github.down = null;
	await settle();
	expect((await claims())["quest/m0/new.md"]?.claimed).toBe(1);
});

test("a push between the pull request and status reads is not stored", async () => {
	await installed();
	github.beforeGraphql = () => {
		github.setPull(REPO, { number: 1, sha: "e".repeat(40) });
	};
	await deliver("pull_request", { action: "edited", installation, repository, pull_request: { number: 1 } });
	await settle();
	expect((await status(1)).head).toBe(HEAD1);
	const row = await env.DB.prepare("SELECT error FROM repositories WHERE id = ?").bind(REPO).first<{ error: string }>();
	expect(row?.error).toMatch(/head moved/);
	await settle();
	expect((await status(1)).head).toBe("e".repeat(40));
});

test("the sweep compares every page of a head's checks", async () => {
	const runs = Array.from({ length: 150 }, (_, i) => ({ name: `job${i}`, conclusion: "success" }));
	github.setChecks(REPO, HEAD1, runs);
	await installed();
	expect((await status(1)).checks).toMatchObject({ state: "success", passed: 150 });
	github.setChecks(REPO, HEAD1, [...runs.slice(0, 149), { name: "job149", conclusion: "failure" }]);
	github.log.length = 0;
	await sweep();
	expect((await status(1)).checks).toMatchObject({ state: "failure", passed: 149 });
	// Page 1 answers 304 and page 2 does not, so each is read once, and not once more for the status read.
	expect(github.log.filter((r) => r.path.includes(`/commits/${HEAD1}/check-runs`)).map((r) => r.status)).toEqual([
		304, 200,
	]);
});

test("a ruleset or branch protection change reads every open pull request's checks again", async () => {
	const second = await github.createRepo(REPO + 1, "moq-dev", "second", {
		"quest/README.md": "# Second\n\n## Goal\n\nMore.\n",
	});
	github.setPull(REPO + 1, { number: 1 });
	github.installations.set(INSTALLATION, {
		account: "moq-dev",
		repositories: new Set([REPO, REPO + 1]),
		suspended: false,
	});
	await deliver("installation", { action: "created", installation });
	await settle();
	await settle(REPO + 1);
	const expected = { name: "build", required: true, result: "expected", url: null };
	const pending = async (repo: number) => {
		const { results } = await fanout
			.index(env, repo)
			.prepare("SELECT checks FROM pulls WHERE repository_id = ? ORDER BY number")
			.bind(repo)
			.all<{ checks: string }>();
		return results.map((row) => JSON.parse(row.checks).pending);
	};

	// A repository's ruleset now requires `build`, which no PR reports: a check change no ETag sees.
	const main = github.repos.get(REPO);
	if (main) main.required = ["build"];
	second.required = ["build"];
	await sweep();
	expect(await pending(REPO)).toEqual([[], [], []]);
	await deliver("repository_ruleset", { action: "edited", installation, repository, repository_ruleset: { id: 1 } });
	expect(await settle()).toBe(true);
	expect(await pending(REPO)).toEqual([[expected], [expected], [expected]]);
	expect(await reading(REPO + 1)).toBe(false);

	// An organization's ruleset names no repository, so each of the installation's is read.
	await deliver("repository_ruleset", { action: "created", installation, repository_ruleset: { id: 2 } });
	await settle();
	await settle(REPO + 1);
	expect(await pending(REPO + 1)).toEqual([[expected]]);

	// Classic branch protection is read the same way, and a PR that opened without its webhook claims its quest.
	if (main) main.required = [];
	github.setPull(REPO, { number: 4, head: "quest/m0/blocked" });
	await deliver("branch_protection_rule", { action: "deleted", installation, repository, rule: { id: 3 } });
	await settle();
	expect(await pending(REPO)).toEqual([[], [], [], []]);
	expect((await claims())["quest/m0/blocked.md"]?.claim_url).toBe("https://github.com/moq-dev/example/pull/4");
});

test("a repository indexed before the index gained a fact is read again in full", async () => {
	await installed();
	// Rows as an older index left them, with nothing changed on GitHub since.
	await index().prepare("UPDATE quests SET hosts = '[]'").run();
	await index().prepare("UPDATE pulls SET checks = '{}'").run();
	await sweep();
	expect((await claims())["quest/m0/ready.md"]?.hosts).toBe("[]");

	await runInDurableObject(object(), (_, state) => state.storage.put("schema", 1));
	await sweep();
	expect((await claims())["quest/m0/ready.md"]?.hosts).toBe('["macos"]');
	expect((await status(1)).checks).toEqual({ state: null, passed: 0, failing: [], pending: [] });
});

test("a read of everything that runs before the sweep rebuilds the rows it records the schema for", async () => {
	await installed();
	await index().prepare("UPDATE quests SET hosts = '[]'").run();
	// An older index's object starts with a read of everything already owed, as for a changed default branch.
	await runInDurableObject(object(), async (_, state) => {
		await state.storage.put("schema", 1);
		await state.storage.put("marks", { version: 1, all: true, tree: false, claims: false, statuses: false, pulls: [] });
		await state.storage.put("due:index", Date.now());
		await state.storage.setAlarm(Date.now());
	});
	await settle();
	expect((await claims())["quest/m0/ready.md"]?.hosts).toBe('["macos"]');
});

test("a read of everything that fails mid-tree leaves the sweep to rebuild the tree", async () => {
	await installed();
	await github.push(REPO, { "quest/m0/new.md": "# [S] New\n\n## Goal\n\nArrived without a webhook.\n" });
	// A read of everything is owed, as after a changed default branch, and fails after dropping the held tree.
	await runInDurableObject(object(), async (_, state) => {
		await state.storage.put("marks", { version: 1, all: true, tree: false, claims: false, statuses: false, pulls: [] });
		await state.storage.put("due:index", Date.now());
		await state.storage.setAlarm(Date.now());
	});
	github.down = "/git/commits/";
	await settle();
	const error = async () =>
		(await env.DB.prepare("SELECT error FROM repositories WHERE id = ?").bind(REPO).first<{ error: string | null }>())
			?.error;
	expect(await error()).toMatch(/502/);
	github.down = null;
	await sweep();
	expect(await error()).toBeNull();
	expect(await rows("quests")).toBe(8);
});

test("a sweep corrects required checks within a day when the ruleset webhook never arrives", async () => {
	await installed();
	const main = github.repos.get(REPO);
	if (main) main.required = ["build"];
	await sweep();
	expect((await status(1)).checks.pending).toEqual([]);
	vi.setSystemTime(new Date("2030-03-05T00:01:00Z"));
	await sweep();
	expect((await status(1)).checks.pending).toEqual([{ name: "build", required: true, result: "expected", url: null }]);
});

test("the sweep reads a pull request list across pages", async () => {
	for (let number = 4; number <= 120; number++) github.setPull(REPO, { number });
	await installed();
	expect(await rows("pulls")).toBe(120);
	github.setPull(REPO, { number: 120, state: "closed" });
	await sweep();
	expect(await rows("pulls")).toBe(119);
});

test("a read of every pull request reads their base's required checks once, as one read of each pull request does", async () => {
	const repo = github.repos.get(REPO);
	if (!repo) throw new Error("no repository");
	repo.required = ["ci"];
	for (let number = 4; number <= 120; number++) github.setPull(REPO, { number });
	// When each was read and marked differs between the two ways of reading them; what they found does not.
	const all = async () =>
		(await index().prepare("SELECT * FROM pulls ORDER BY number").all()).results.map(
			({ status_at, marked_at, ...row }) => row,
		);
	const rules = () => github.log.filter((r) => /\/(rules\/)?branches\/main(\?|$)/.test(r.path)).length;
	await installed();
	// Once for the index's read, and once for the first pass of its queue.
	expect(rules()).toBe(4);
	const shared = await all();
	expect(shared).toHaveLength(120);
	expect(JSON.parse(String(shared[0]?.checks)).pending).toMatchObject([{ name: "ci" }]);

	// Marking each pull request on its own reads them all in one read, which reads the rules once, and writes the same
	// rows; GitHub answers both 304, at no cost.
	github.log.length = 0;
	for (let number = 1; number <= 120; number++)
		await deliver("pull_request", { action: "edited", installation, repository, pull_request: { number } });
	await settle();
	expect(github.log.filter((r) => /\/(rules\/)?branches\/main(\?|$)/.test(r.path)).map((r) => r.status)).toEqual([
		304, 304,
	]);
	expect(await all()).toEqual(shared);
});

test("a scheduled quest becomes ready on its day without any change on GitHub", async () => {
	await github.push(REPO, { "quest/m0/later.md": "# [S] Later\n\n## Goal\n\nSoon.\n\n## Scheduled\n\n- 2030-03-05\n" });
	await installed();
	expect((await quests())["quest/m0/later.md"]?.state).toBe("blocked");
	vi.setSystemTime(new Date("2030-03-05T00:01:00Z"));
	await sweep();
	expect((await quests())["quest/m0/later.md"]?.state).toBe("ready");
});

test("a forged or repeated delivery changes nothing", async () => {
	await installed();
	github.setPull(REPO, { number: 1, draft: false });

	const forged = await deliver(
		"pull_request",
		{ action: "ready_for_review", installation, repository, pull_request: { number: 1 } },
		{ secret: "not-the-secret" },
	);
	expect(forged.status).toBe(401);
	expect(await settle()).toBe(false);

	const id = "repeated";
	const payload = { action: "ready_for_review", installation, repository, pull_request: { number: 1 } };
	await deliver("pull_request", payload, { id });
	await settle();
	expect((await pulls())[0]?.draft).toBe(0);

	github.setPull(REPO, { number: 1, draft: true });
	expect(await (await deliver("pull_request", payload, { id })).text()).toBe("Already applied.");
	expect(await settle()).toBe(false);
	expect((await pulls())[0]?.draft).toBe(0);

	// A delivery naming a repository under another installation reaches nothing.
	const other = await deliver("pull_request", { ...payload, installation: { ...installation, id: 8 } });
	expect(other.status).toBe(200);
	expect(await settle()).toBe(false);
});

test("a malformed delivery is refused and can be sent again", async () => {
	await installed();
	const res = await deliver("pull_request", { action: "opened", installation, repository }, { id: "bad" });
	expect(res.status).toBe(400);
	expect(await rows("deliveries")).toBe(1);
});

test("removing the repository from the installation, or uninstalling, leaves no rows", async () => {
	await installed();
	github.installations.get(INSTALLATION)?.repositories.delete(REPO);
	await deliver("installation_repositories", { action: "removed", installation });
	for (const table of ["repositories", "quests", "pulls"]) expect(await rows(table)).toBe(0);

	github.installations.get(INSTALLATION)?.repositories.add(REPO);
	await deliver("installation_repositories", { action: "added", installation });
	await settle();
	expect(await rows("quests")).toBe(7);

	github.installations.delete(INSTALLATION);
	await deliver("installation", { action: "deleted", installation });
	for (const table of ["installations", "repositories", "quests", "pulls"]) expect(await rows(table)).toBe(0);
	// A webhook that was in flight finds nothing to write.
	expect(await settle()).toBe(false);
});

test("an installation the webhook never announced is found and dropped by the sweep", async () => {
	github.installations.set(INSTALLATION, { account: "moq-dev", repositories: new Set([REPO]), suspended: false });
	await sweep();
	await settle();
	expect(await rows("quests")).toBe(7);

	github.installations.set(INSTALLATION, { account: "moq-dev", repositories: new Set([REPO]), suspended: true });
	await sweep();
	for (const table of ["installations", "repositories", "quests", "pulls"]) expect(await rows(table)).toBe(0);
});

const STRANGER = 900;
const stranger = { id: INSTALLATION + 1, account: { login: "stranger" } };

/** `stranger`'s organization installs the App on its own repository; returns alice's admin browser. */
async function strangerInstalls(): Promise<Browser> {
	github.organizations.set("stranger", STRANGER);
	await github.createRepo(REPO + 1, "stranger", "app", TREE);
	github.installations.set(stranger.id, {
		account: "stranger",
		repositories: new Set([REPO + 1]),
		suspended: false,
		created: "2030-03-01T09:00:00Z",
	});
	await auth.join(env, { id: 1, login: "alice" }, Date.now());
	await env.DB.prepare("UPDATE people SET admin = 1").run();
	// Her own account is allowed, which makes her its owner without any installation of it.
	await env.DB.prepare(
		"INSERT INTO accounts (github_id, login, added_at) VALUES (1, 'alice', 0) ON CONFLICT DO NOTHING",
	).run();
	const alice = new Browser();
	await alice.signIn(github, "alice");
	github.log.length = 0;
	const res = await deliver("installation", {
		action: "created",
		installation: stranger,
		sender: { login: "mallory" },
	});
	expect(res.status).toBe(200);
	return alice;
}

async function pendingRows() {
	const { results } = await env.DB.prepare(
		"SELECT id, account_id, account, account_type, installer, installed_at FROM pending_installations",
	).all();
	return results;
}

/** Whether the Worker made any request about the stranger's installation beyond reading its own record. */
function touchedStranger(): boolean {
	return github.log.some(
		(call) =>
			call.by === "installation" ||
			call.path.includes("stranger") ||
			(call.path.includes(`/installations/${stranger.id}`) && call.path !== `/app/installations/${stranger.id}`),
	);
}

test("an installation on an account not allowed is pending, and nothing of its repositories is read or written", async () => {
	const alice = await strangerInstalls();
	expect(await pendingRows()).toEqual([
		{
			id: stranger.id,
			account_id: STRANGER,
			account: "stranger",
			account_type: "Organization",
			installer: "mallory",
			installed_at: Date.parse("2030-03-01T09:00:00Z"),
		},
	]);
	for (const table of ["installations", "repositories", "quests", "pulls"]) expect(await rows(table)).toBe(0);
	// Not even a token is minted for it, let alone its repositories listed or each person's access to them read.
	expect(touchedStranger()).toBe(false);

	// Its repositories' webhooks change nothing.
	const repo = { id: REPO + 1, name: "app", owner: { login: "stranger" } };
	await deliver("push", {
		ref: "refs/heads/main",
		created: false,
		deleted: false,
		installation: stranger,
		repository: repo,
	});
	await deliver("pull_request", {
		action: "opened",
		pull_request: { number: 1, base: { ref: "main" } },
		installation: stranger,
		repository: repo,
	});
	await deliver("repository_ruleset", { action: "edited", installation: stranger, repository: null });
	expect(await settle(REPO + 1)).toBe(false);
	// The sweep keeps it pending, and who installed it, which only the delivery said.
	await sweep();
	expect(await pendingRows()).toMatchObject([{ id: stranger.id, installer: "mallory" }]);
	for (const table of ["repositories", "quests", "pulls"]) expect(await rows(table)).toBe(0);
	expect(touchedStranger()).toBe(false);

	const page = await alice.page("/people");
	expect(page).toContain('<strong>stranger</strong> <span class="meta">installed 2030-03-01 by mallory</span>');
	expect(page).toContain(`action="/pending/${stranger.id}/allow"`);
	// The page's policy blocks inline styles.
	expect(page).not.toContain("style=");
	expect(await alice.page("/repos")).not.toContain("stranger/app");
});

test("allowing a pending installation's account indexes it, and removing the account drops it again", async () => {
	const alice = await strangerInstalls();
	expect((await alice.post(`/pending/${stranger.id}/allow`)).status).toBe(302);
	expect(await pendingRows()).toEqual([]);
	await settle(REPO + 1);
	const indexed = await env.DB.prepare("SELECT owner, name, indexed_at FROM repositories WHERE id = ?")
		.bind(REPO + 1)
		.first<{ owner: string; name: string; indexed_at: number | null }>();
	expect(indexed).toMatchObject({ owner: "stranger", name: "app" });
	expect(indexed?.indexed_at).not.toBeNull();
	expect(await alice.page("/people")).toContain(`<form method="get" action="/accounts/${STRANGER}/remove">`);

	// Removal says what it deletes before it is confirmed.
	const confirm = await alice.page(`/accounts/${STRANGER}/remove`);
	expect(confirm).toContain("its 1 repository is deleted");
	expect(confirm).toContain("<li>stranger/app</li>");
	expect(confirm).toContain(`action="/accounts/${STRANGER}/remove"`);
	expect(await rows("repositories")).toBe(1);
	expect((await alice.post(`/accounts/${STRANGER}/remove`)).status).toBe(302);
	expect(await rows("repositories")).toBe(0);
	expect(await rows("installations")).toBe(0);
	expect(await pendingRows()).toMatchObject([{ id: stranger.id, account: "stranger" }]);
	// A read the index had asked for finds nothing to write.
	expect(await settle(REPO + 1)).toBe(false);

	// Allowed by name, before or after it installs, an account's installations are indexed.
	expect((await alice.post("/accounts", { login: "stranger" })).status).toBe(302);
	expect(await pendingRows()).toEqual([]);
	expect(await rows("repositories")).toBe(1);
	expect((await alice.post("/accounts", { login: "nobody-here" })).status).toBe(400);
	// Only a pending installation's account can be allowed through it.
	expect((await alice.post(`/pending/${stranger.id}/allow`)).status).toBe(404);
});

test("removing an account drops its installations' rows even while GitHub fails", async () => {
	const alice = await strangerInstalls();
	await alice.post(`/pending/${stranger.id}/allow`);
	expect(await rows("repositories")).toBe(1);
	github.lose = (_, path) => path === `/app/installations/${stranger.id}`;
	expect((await alice.post(`/accounts/${STRANGER}/remove`)).status).toBe(500);
	for (const table of ["installations", "repositories", "quests", "pulls"]) expect(await rows(table)).toBe(0);
	expect(await repos.accounts(env)).not.toContainEqual(expect.objectContaining({ githubId: STRANGER }));
	// The sweep records it pending once GitHub answers.
	expect(await pendingRows()).toEqual([]);
	await sweep();
	expect(await pendingRows()).toMatchObject([{ id: stranger.id, installer: null }]);
	expect(await rows("repositories")).toBe(0);
});

test("removing an account drops an installation indexed before its account was recorded, even while GitHub fails", async () => {
	const alice = await strangerInstalls();
	await alice.post(`/pending/${stranger.id}/allow`);
	await env.DB.prepare("UPDATE installations SET account_id = NULL").run();
	github.lose = (_, path) => path === `/app/installations/${stranger.id}`;
	expect((await alice.post(`/accounts/${STRANGER}/remove`)).status).toBe(500);
	for (const table of ["installations", "repositories", "quests", "pulls"]) expect(await rows(table)).toBe(0);
});

test("an enterprise's installation is never allowed, even when its id is an allowed account's", async () => {
	const alice = await strangerInstalls();
	github.installations.set(stranger.id, {
		account: "big-corp",
		enterprise: 248218914,
		repositories: new Set([REPO + 1]),
		suspended: false,
	});
	await deliver("installation", { action: "new_permissions_accepted", installation: stranger });
	expect(await pendingRows()).toMatchObject([
		{ account: "big-corp", account_type: "Enterprise", installer: "mallory" },
	]);
	expect(await rows("repositories")).toBe(0);
	expect((await alice.post(`/pending/${stranger.id}/allow`)).status).toBe(404);
	expect(await alice.page("/people")).toMatch(
		/<strong>big-corp<\/strong> <span class="meta">installed 2030-01-01 by mallory<\/span><\/span><span[^>]*><span[^>]*>An enterprise, which cannot be allowed/,
	);
	// Uninstalled, it is forgotten.
	github.installations.delete(stranger.id);
	await sweep();
	expect(await pendingRows()).toEqual([]);
});

test("the repositories page lists what is indexed and sends adding to GitHub", async () => {
	await installed();
	await auth.join(env, { id: 1, login: "alice" }, Date.now());
	await env.DB.prepare("UPDATE people SET admin = 1").run();
	// Her own account is allowed, which makes her its owner without any installation of it.
	await env.DB.prepare(
		"INSERT INTO accounts (github_id, login, added_at) VALUES (1, 'alice', 0) ON CONFLICT DO NOTHING",
	).run();
	const alice = new Browser();
	expect((await alice.signIn(github, "alice")).headers.get("Location")).toBe("/");
	// The Cache API is off in tests, so one that holds what it is given stands in for the data center's, and says when.
	const kept = new Map<string, string>();
	let stored = Promise.withResolvers<void>();
	vi.spyOn(caches, "default", "get").mockReturnValue({
		match: async (key: string) => (kept.has(key) ? new Response(kept.get(key)) : undefined),
		put: async (key: string, res: Response) => {
			kept.set(key, await res.text());
			stored.resolve();
		},
	} as unknown as Cache);
	// The page answers without waiting on GitHub, which it asks for the install link after answering.
	const page = await alice.page("/repos");
	expect(page).toContain("moq-dev/example");
	expect(page).toContain("GitHub has yet to answer with the App&#39;s install link");
	await stored.promise;
	stored = Promise.withResolvers<void>();
	expect(await alice.page("/repos")).toContain("https://github.com/apps/kixel-quest/installations/new");
	await stored.promise;
	// Renamed on GitHub after it was stored: the link follows GitHub, not the creation-time slug, from the next load.
	github.slug = "kixel-renamed";
	stored = Promise.withResolvers<void>();
	await alice.page("/repos");
	await stored.promise;
	expect(await alice.page("/repos")).toContain("https://github.com/apps/kixel-renamed/installations/new");
	// GitHub failing only costs a newer link.
	github.lose = (_, path) => path === "/app";
	const down = await alice.page("/repos");
	expect(down).toContain("moq-dev/example");
	expect(down).toContain("https://github.com/apps/kixel-renamed/installations/new");
});

test("a late suspend delivery cannot drop an installation GitHub says is active", async () => {
	await installed();
	await deliver("installation", { action: "unsuspend", installation });
	await deliver("installation", { action: "suspend", installation });
	expect(await rows("quests")).toBe(7);
});

test("an old installation's cleanup leaves a repository a reinstall took over", async () => {
	await installed();
	github.installations.delete(INSTALLATION);
	github.installations.set(INSTALLATION + 1, { account: "moq-dev", repositories: new Set([REPO]), suspended: false });
	await deliver("installation", { action: "created", installation: { ...installation, id: INSTALLATION + 1 } });
	// The old installation's refresh listed the repository before the reinstall tracked it.
	await object().remove(REPO, INSTALLATION);
	expect(await rows("quests")).toBe(7);
	await deliver("installation", { action: "deleted", installation });
	expect(await rows("quests")).toBe(7);
	expect(await rows("installations")).toBe(1);
});

test("a repository added after the cached token was minted is indexed", async () => {
	await installed();
	await github.createRepo(REPO + 1, "moq-dev", "second", { "quest/README.md": "# Second\n\n## Goal\n\nMore.\n" });
	github.installations.get(INSTALLATION)?.repositories.add(REPO + 1);
	await deliver("installation_repositories", { action: "added", installation });
	await settle(REPO + 1);
	expect(
		(
			await fanout
				.index(env, REPO + 1)
				.prepare("SELECT COUNT(*) AS n FROM quests WHERE repository_id = ?")
				.bind(REPO + 1)
				.first<{ n: number }>()
		)?.n,
	).toBe(1);
});

test("a repository created in an installation on all repositories is indexed from its repository delivery", async () => {
	await installed();
	// Such an installation reaches every repository on the account, and GitHub sends only a `repository` delivery.
	await github.createRepo(REPO + 1, "moq-dev", "second", { "quest/README.md": "# Second\n\n## Goal\n\nMore.\n" });
	github.installations.get(INSTALLATION)?.repositories.add(REPO + 1);
	const second = { id: REPO + 1, name: "second", owner: { login: "moq-dev" }, private: false };
	expect((await deliver("repository", { action: "created", installation, repository: second })).status).toBe(200);
	await settle(REPO + 1);
	expect(
		await env.DB.prepare("SELECT name FROM repositories WHERE id = ?")
			.bind(REPO + 1)
			.first<{ name: string }>(),
	).toEqual({ name: "second" });
});

test("the sweep keeps its token, and replaces one GitHub refuses", async () => {
	await installed();
	const mints = () => github.log.filter((r) => r.path.endsWith("/access_tokens")).length;
	const before = mints();
	await sweep();
	expect(mints()).toBe(before);

	github.revokeInstallation(INSTALLATION);
	await sweep();
	expect(mints()).toBe(before + 1);
	expect(await rows("quests")).toBe(7);
});

test("a token minted before the installation's token was forgotten is not cached after it", async () => {
	await installed();
	// The cached token nears expiry, so the next client mints; the webhook forgets the token while that mint runs.
	await env.DB.prepare("UPDATE installations SET token_expires_at = 0 WHERE id = ?").bind(INSTALLATION).run();
	const original = github.fetch.bind(github);
	let forgot = false;
	const spy = vi.spyOn(github, "fetch").mockImplementation(async (input, init) => {
		const res = await original(input, init);
		if (!forgot && new URL(new Request(input, init).url).pathname.endsWith("/access_tokens")) {
			forgot = true;
			await forget(env, INSTALLATION);
		}
		return res;
	});
	try {
		await installationClient(env, INSTALLATION, Date.now());
	} finally {
		spy.mockRestore();
	}
	expect(forgot).toBe(true);
	expect(
		await env.DB.prepare("SELECT token FROM installations WHERE id = ?").bind(INSTALLATION).first<{ token: null }>(),
	).toEqual({ token: null });
});

test("a tree that replaces more files than storage deletes at once is indexed", async () => {
	const many = Object.fromEntries(
		Array.from({ length: 130 }, (_, i) => [`quest/m0/q${i}.md`, `# [S] Q${i}\n\n## Goal\n\nOne.\n`]),
	);
	await github.push(REPO, many);
	await installed();
	expect(await rows("quests")).toBe(137);
	await github.push(REPO, Object.fromEntries(Object.keys(many).map((path) => [path, null])));
	await deliver("push", { ref: "refs/heads/main", installation, repository });
	expect(await settle()).toBe(true);
	expect(await rows("quests")).toBe(7);
});

test("a read that fails records why and tries again", async () => {
	await installed();
	github.repos.get(REPO)?.pulls.delete(1);
	await deliver("pull_request", { action: "edited", installation, repository, pull_request: { number: 1 } });
	expect(await settle()).toBe(true);
	const row = await env.DB.prepare("SELECT error FROM repositories WHERE id = ?").bind(REPO).first<{ error: string }>();
	expect(row?.error).toMatch(/404/);

	github.setPull(REPO, { number: 1, draft: false });
	await settle();
	expect((await pulls())[0]?.draft).toBe(0);
	expect(await env.DB.prepare("SELECT error FROM repositories WHERE id = ?").bind(REPO).first()).toEqual({
		error: null,
	});
});

test.each([
	["every status", "statuses"],
	["each pull request", "pulls"],
] as const)("a read of %s the limit cuts short resumes where it stopped", async (_, mark) => {
	for (let number = 4; number <= 8; number++) github.setPull(REPO, { number, sha: String(number).repeat(40) });
	await installed();
	const main = github.repos.get(REPO);
	if (main) main.required = ["build"];
	// The read needs more than one window. Reads already recorded in the first window keep their timestamps.
	const WINDOW = 36;
	let spent = 0;
	github.limit = () => ++spent > WINDOW;
	github.log.length = 0;
	if (mark === "statuses")
		await deliver("repository_ruleset", { action: "edited", installation, repository, repository_ruleset: { id: 1 } });
	else
		for (let number = 1; number <= 8; number++)
			await deliver("pull_request", { action: "edited", installation, repository, pull_request: { number } });
	await settle();
	const error = async () =>
		(await env.DB.prepare("SELECT error FROM repositories WHERE id = ?").bind(REPO).first<{ error: string | null }>())
			?.error;
	expect(await error()).toMatch(/asked to wait|429/);
	const reads = () =>
		index()
			.prepare("SELECT number, head_sha, status_at, checks FROM pulls WHERE repository_id = ? ORDER BY number")
			.bind(REPO)
			.all<{ number: number; head_sha: string; status_at: number; checks: string }>();
	const first = (await reads()).results;
	const completed = first.filter((row) => JSON.parse(row.checks).pending.length > 0);
	expect(completed.length).toBeGreaterThan(0);
	expect(completed.length).toBeLessThan(8);

	vi.setSystemTime(Date.now() + 60 * 60 * 1000);
	spent = 0;
	const retry = github.log.length;
	expect(await settle()).toBe(true);
	expect(await error()).toBeNull();
	const expected = { name: "build", required: true, result: "expected", url: null };
	const { results } = await reads();
	expect(results.map((row) => JSON.parse(row.checks).pending)).toEqual(Array(8).fill([expected]));
	for (const row of completed)
		expect(results.find(({ number }) => number === row.number)?.status_at).toBe(row.status_at);
	// A commit shared with an unfinished PR can still need a probe.
	const unfinished = new Set(first.filter((row) => !completed.includes(row)).map((row) => row.head_sha));
	const retried = github.log.slice(retry);
	for (const { head_sha } of completed)
		if (!unfinished.has(head_sha))
			expect(retried.some((call) => call.path.includes(`/commits/${head_sha}/check-runs`))).toBe(false);
	expect(await settle()).toBe(false);
});

test("a read of every status whose claim read failed reads no status again", async () => {
	await installed();
	github.down = "/git/matching-refs/";
	await deliver("repository_ruleset", { action: "edited", installation, repository, repository_ruleset: { id: 1 } });
	await settle();
	github.down = null;
	github.log.length = 0;
	expect(await settle()).toBe(true);
	expect(github.log.filter((r) => r.path === "/graphql")).toEqual([]);
	expect((await env.DB.prepare("SELECT error FROM repositories WHERE id = ?").bind(REPO).first())?.error).toBeNull();
});

test("a daily pass resumed on a new day reads again what the last day wrote", async () => {
	await installed();
	await sweep();
	// The next day's pass is cut short after the first pull request's status, just before midnight.
	vi.setSystemTime(new Date("2030-03-05T23:59:00Z"));
	let spent = 0;
	github.limit = (_, path) => path.endsWith("/check-runs") && ++spent > 1;
	await sweepFails(sweep);
	github.limit = null;
	vi.setSystemTime(new Date("2030-03-06T00:01:00Z"));
	github.log.length = 0;
	await sweep();
	expect(github.log.filter((r) => r.path.endsWith("/check-runs?per_page=100"))).toHaveLength(3);
	// The same day, it resumes.
	vi.setSystemTime(new Date("2030-03-06T23:59:00Z"));
	await sweep();
	vi.setSystemTime(new Date("2030-03-07T12:00:00Z"));
	spent = 0;
	github.limit = (_, path) => path.endsWith("/check-runs") && ++spent > 1;
	await sweepFails(sweep);
	github.limit = null;
	github.log.length = 0;
	await sweep();
	expect(github.log.filter((r) => r.path.endsWith("/check-runs?per_page=100"))).toHaveLength(2);
});

/** The pull request numbers whose marks wait for the next read. */
const marked = () =>
	runInDurableObject(
		object(),
		async (_, state) => (await state.storage.get<{ pulls: number[] }>("marks"))?.pulls ?? [],
	);

/** The error the repository's last read left, or null. */
const readError = async () =>
	(await env.DB.prepare("SELECT error FROM repositories WHERE id = ?").bind(REPO).first<{ error: string | null }>())
		?.error ?? null;

/** Answers 404 for `paths`, as a replica that has not caught up with a new pull request does. */
const lagging = (...paths: string[]) => {
	github.refuse = (_, path) => (paths.includes(path) ? { status: 404, message: "Not Found" } : null);
};

const pullPath = (number: number) => `/repos/moq-dev/example/pulls/${number}`;
const issuePath = (number: number) => `/repos/moq-dev/example/issues/${number}`;
const opened = (number: number) =>
	deliver("pull_request", { action: "opened", installation, repository, pull_request: { number } });

test("a review post naming a number no pull request has clears its mark once read", async () => {
	await installed();
	github.issues.set(`${REPO}/9`, { title: "A bug", body: "", state: "OPEN" });
	github.log.length = 0;
	// An issue's number, and one nothing has.
	await object().changed({ pulls: [9, 12], posted: true });
	expect(await settle()).toBe(true);
	expect(await marked()).toEqual([]);
	expect(await reading()).toBe(false);
	expect(await readError()).toBeNull();
	// A post's number needs no issues read.
	expect(github.log.filter((r) => r.path.includes("/issues/"))).toEqual([]);
});

test("a webhook's mark of a number a replica answers 404 for is read again", async () => {
	await installed();
	// The issues endpoint lags too, as for a pull request just opened, or names a pull request.
	for (const [number, lag] of [
		[7, [pullPath(7), issuePath(7)]],
		[8, [pullPath(8)]],
	] as const) {
		github.setPull(REPO, { number, head: "quest/m0/asks" });
		lagging(...lag);
		await opened(number);
		await settle();
		expect(await marked()).toEqual([number]);
		expect(await readError()).toMatch(/404/);
		github.refuse = null;
		await settle();
		expect(await marked()).toEqual([]);
		expect((await pulls()).map((p) => p.number)).toContain(number);
	}
});

test("a pull request both a post and a webhook marked is read again on a 404", async () => {
	await installed();
	// A post alone clears a number with no row, as when it races the pull request's own webhook, which reads it.
	github.setPull(REPO, { number: 6, head: "quest/m0/asks" });
	lagging(pullPath(6), issuePath(6));
	await object().changed({ pulls: [6], posted: true });
	await settle();
	expect(await marked()).toEqual([]);
	for (const [number, postFirst] of [
		[7, true],
		[8, false],
	] as const) {
		github.setPull(REPO, { number, head: "quest/m0/asks" });
		lagging(pullPath(number), issuePath(number));
		const post = () => object().changed({ pulls: [number], posted: true });
		if (postFirst) await post();
		await opened(number);
		if (!postFirst) await post();
		await settle();
		expect(await marked()).toEqual([number]);
		await settle();
		expect(await marked()).toEqual([number]);
		github.refuse = null;
		await settle();
		expect(await marked()).toEqual([]);
		expect((await pulls()).map((p) => p.number)).toContain(number);
	}
});

test("a post's mark of a pull request with an open row is read again on a 404", async () => {
	await installed();
	expect((await pulls()).map((p) => p.number)).toContain(1);
	lagging(pullPath(1));
	await object().changed({ pulls: [1], posted: true });
	await settle();
	expect(await marked()).toEqual([1]);
	expect(await readError()).toMatch(/404/);
	github.refuse = null;
	await settle();
	expect(await marked()).toEqual([]);
});

test("a webhook's mark made while a post's mark of the same number is read is read again", async () => {
	await installed();
	github.setPull(REPO, { number: 7, head: "quest/m0/asks" });
	lagging(pullPath(7), issuePath(7));
	await object().changed({ pulls: [7], posted: true });
	github.beforeRequest = async (_, path) => {
		if (path !== pullPath(7)) return false;
		await opened(7);
		return true;
	};
	await settle();
	expect(github.beforeRequest).toBeNull();
	// The post's read cleared its own mark, but not the webhook's, which a lagging replica keeps failing.
	expect(await marked()).toEqual([7]);
	await settle();
	expect(await marked()).toEqual([7]);
	expect(await readError()).toMatch(/404/);
	github.refuse = null;
	await settle();
	expect(await marked()).toEqual([]);
});

test("a mark with no origin clears on a 404 only for an issue's number", async () => {
	await installed();
	// As a review post a Worker one deploy back sends, or one the object stored before it kept origins.
	github.issues.set(`${REPO}/9`, { title: "A bug", body: "", state: "OPEN" });
	await object().changed({ pulls: [9] });
	await settle();
	expect(await marked()).toEqual([]);
	expect(await readError()).toBeNull();
	// The issues endpoint is inconclusive, so it may be a pull request a replica has not caught up with.
	await object().changed({ pulls: [12] });
	await settle();
	expect(await marked()).toEqual([12]);
	expect(await readError()).toMatch(/404/);
	// A repository with issues disabled answers 410 too, which says nothing about the number.
	github.refuse = (_, path) =>
		path === issuePath(12) ? { status: 410, message: "Issues are disabled for this repo" } : null;
	await settle();
	expect(await marked()).toEqual([12]);
	expect(await readError()).toMatch(/404/);
	// One deleted since was an issue's, never a pull request's.
	github.refuse = (_, path) => (path === issuePath(12) ? { status: 410, message: "This issue was deleted" } : null);
	await settle();
	expect(await marked()).toEqual([]);
	expect(await readError()).toBeNull();
});
