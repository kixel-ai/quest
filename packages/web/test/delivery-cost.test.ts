import { applyD1Migrations, env, runInDurableObject, SELF } from "cloudflare:test";
import { REVIEW_MARK } from "@kixel-ai/quest-core/core";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import * as auth from "../src/auth";
import * as fanout from "../src/fanout";
import { Browser } from "./browser";
import { FakeGitHub, type FakeRepo } from "./fake-github";
import { issue } from "./issue";
import { attest } from "./review";
import { drainQueues, elapse } from "./runs";

// What each kind of webhook delivery costs the installation's GitHub limits, against a fake GitHub that answers every
// GET with its body's ETag as GitHub does: a 304 is free, so only an answer that changed costs a REST request.

const REPO = 610;
/** The repository's index, in its object. */
const index = () => fanout.index(env, REPO);
const object = () => env.REPOSITORY.get(env.REPOSITORY.idFromName(String(REPO)));
const INSTALLATION = 61;
const BASE = "main";
/** Open pull requests on the base, which a push to it reads again. */
const PULLS = 10;
const TREE = {
	"README.md": "# Example\n",
	"quest/README.md": "# Example\n\n## Goal\n\nShip it.\n",
	"quest/m0/README.md": "# m0\n\n## Goal\n\nFirst.\n",
	// A class every pull request's record names but none's paths fit, so each low-risk one is compared with the base but none lands.
	"RISK.md": "# Risk\n\n## Automatic\n\n- `docs` (`docs/`) - prose nothing builds or runs\n",
};
let github: FakeGitHub;
let deliveries = 0;

async function deliver(event: string, payload: object): Promise<void> {
	const body = JSON.stringify({
		installation: { id: INSTALLATION },
		repository: { id: REPO, name: "example", owner: { login: "moq-dev" } },
		sender: { login: "alice" },
		...payload,
	});
	const res = await SELF.fetch("https://kixel.quest/github/webhook", {
		method: "POST",
		body,
		headers: {
			"Content-Type": "application/json",
			"X-GitHub-Event": event,
			"X-GitHub-Delivery": `cost-${++deliveries}`,
			"X-Hub-Signature-256": await github.sign(body),
		},
	});
	expect(res.status).toBe(200);
}

async function settle(): Promise<void> {
	await elapse(object());
	await drainQueues(REPO);
}

function repo(): FakeRepo {
	const found = github.repos.get(REPO);
	if (!found) throw new Error("no fake repository");
	return found;
}

/** The GraphQL queries one pull request's status read costs. */
const STATUS = 5;

/** A body recording a low-risk review of `head` in class `docs`. */
const body = (head: string) =>
	`Adds the widget.\n\n## Review\n\n${REVIEW_MARK}\n\n- Risk: low, \`docs only\`\n- Classified: low by default\n- Head: ${head}\n- Class: \`docs\`\n`;

/**
 * Delivers what `act` sends once the repository's reads have settled: the REST requests GitHub charged for it, and its
 * GraphQL queries, which GitHub limits apart.
 */
async function cost(act: () => Promise<void>): Promise<[number, number]> {
	vi.advanceTimersByTime(60_000);
	const from = github.log.length;
	await act();
	await settle();
	const calls = github.log.slice(from).filter((call) => call.by === "installation");
	return [
		calls.filter((call) => call.path !== "/graphql" && call.status !== 304).length,
		calls.filter((call) => call.path === "/graphql").length,
	];
}

beforeAll(() => applyD1Migrations(env.DB, env.TEST_MIGRATIONS));

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"], now: new Date("2030-03-04T12:00:00Z") });
	github = new FakeGitHub();
	github.users.set("alice", 1);
	await github.useAppKey();
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const response = await github.fetch(input, init);
		const url = new URL(input instanceof Request ? input.url : String(input));
		const headers = new Headers(response.headers);
		headers.set("X-RateLimit-Resource", url.pathname === "/graphql" ? "graphql" : "core");
		headers.set("X-RateLimit-Limit", "5000");
		headers.set("X-RateLimit-Used", "1");
		headers.set("X-RateLimit-Reset", String(Math.floor(Date.now() / 3600_000 + 1) * 3600));
		return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
	});
	await object().remove(REPO, INSTALLATION);
	await env.DB.batch(
		["app", "installations", "repositories", "people", "sessions", "tokens"].map((table) =>
			env.DB.prepare(`DELETE FROM ${table}`),
		),
	);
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
	repo().required = ["ci"];
	github.installations.set(INSTALLATION, { account: "moq-dev", repositories: new Set([REPO]), suspended: false });
	await deliver("installation", { action: "created" });
	await settle();
	// Alice posts each pull request's review, as a writer's `quest review` does.
	await new Browser().signIn(github, "alice");
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

test("a delivery costs only the requests whose answers changed on GitHub", async () => {
	const heads: string[] = [];
	for (let n = 1; n <= PULLS; n++) {
		const head = await github.commit(REPO, repo().commit, { [`w-${n}.txt`]: "w\n" }, `w ${n}`);
		github.setChecks(REPO, head, [{ name: "ci", conclusion: "success" }]);
		github.setPull(REPO, { number: n, head: `quest/m0/w-${n}`, sha: head, body: body(head) });
		await attest(github, REPO, n);
		await deliver("pull_request", { action: "opened", pull_request: { number: n } });
		heads.push(head);
	}
	await settle();
	const [first, second] = heads as [string, string];
	const pull = (number: number) => ({ pull_request: { number } });

	// Each changes only the pull request itself, which a reread costs one request for: the rest answers 304.
	github.setPull(REPO, { number: 1, title: "Renamed" });
	expect(await cost(() => deliver("pull_request", { action: "edited", ...pull(1) }))).toEqual([1, STATUS]);
	github.setPull(REPO, { number: 1, reviews: [{ author: "bob", state: "APPROVED", commit: first }] });
	expect(await cost(() => deliver("pull_request_review", { action: "submitted", ...pull(1) }))).toEqual([1, STATUS]);
	github.setPull(REPO, { number: 1, comments: [{ body: "Looks good.", at: new Date().toISOString() }] });
	expect(
		await cost(() => deliver("issue_comment", { action: "created", issue: { number: 1, pull_request: {} } })),
	).toEqual([1, STATUS]);

	// A check starting reads nothing, but stops the index answering for the pull request until one finishes.
	const stale = () =>
		index()
			.prepare("SELECT marked_at >= status_at AS stale FROM pulls WHERE repository_id = ? AND number = 1")
			.bind(REPO)
			.first<number>("stale");
	expect(await stale()).toBe(0);
	expect(await cost(() => deliver("check_run", { action: "created", check_run: { head_sha: first } }))).toEqual([0, 0]);
	expect(await stale()).toBe(1);
	// One finishing reads its status, and its checks only cost REST quota when they moved.
	expect(await cost(() => deliver("check_run", { action: "completed", check_run: { head_sha: first } }))).toEqual([
		0,
		STATUS,
	]);
	expect(await stale()).toBe(0);
	github.setChecks(REPO, first, [{ name: "ci", conclusion: "failure" }]);
	expect(await cost(() => deliver("check_run", { action: "completed", check_run: { head_sha: first } }))).toEqual([
		1,
		STATUS,
	]);
	expect(await cost(() => deliver("status", { sha: second, state: "success" }))).toEqual([0, STATUS]);
	// A start delivered after its finish leaves the row stale with nothing to read, so the sweep reads its status.
	expect(await cost(() => deliver("check_run", { action: "created", check_run: { head_sha: first } }))).toEqual([0, 0]);
	expect(await stale()).toBe(1);
	await runInDurableObject(object(), (repository) => repository.sweep(Date.now()));
	expect(await stale()).toBe(0);
	// The sweep also has the queue read its base again, which a delivery then does not pay for.
	await drainQueues(REPO);

	// A push to the base reads its tree, the listing of pull requests whose ETags it moved, the base's root tree for the
	// risk file its posted runs were classified against, and each pull request's status alone, which compares its
	// reviewed head with the base for the merge base its posted run names; a class check reads that same comparison
	// unchanged.
	const pushed = () => deliver("push", { ref: `refs/heads/${BASE}`, created: false, deleted: false });
	await github.push(REPO, { "other.txt": "x\n" });
	expect(await cost(pushed)).toEqual([5 + PULLS, STATUS * PULLS]);
	await github.push(REPO, { "other.txt": "y\n" });
	expect(await cost(pushed)).toEqual([5 + PULLS, STATUS * PULLS]);

	// One moved to another base since it was read, as a lost delivery leaves it, has its base's requirements refused, so
	// it is read whole on the base it is now on.
	github.setBranch(REPO, "release", repo().commit);
	github.setPull(REPO, { number: 3, base: "release" });
	await cost(() => deliver("status", { sha: heads[2], state: "success" }));
	const base = await index()
		.prepare("SELECT base FROM pulls WHERE repository_id = ? AND number = 3")
		.bind(REPO)
		.first<string>("base");
	expect(base).toBe("release");

	// One whose review record a maintainer's new round edited without its delivery shows it in its status, so it is
	// read whole too.
	github.setPull(REPO, { number: 4, body: body(heads[3] ?? "").replace("Risk: low", "Risk: high") });
	await attest(github, REPO, 4);
	await cost(() => deliver("status", { sha: heads[3], state: "success" }));
	const risk = await index()
		.prepare("SELECT json_extract(risk, '$.tier') AS tier FROM pulls WHERE number = 4")
		.bind()
		.first<string>("tier");
	expect(risk).toBe("high");

	// A pull request whose head moved since it was read, as a lost delivery leaves it, is read whole instead.
	const moved = await github.commit(REPO, second, { "w-2.txt": "v\n" }, "w 2 again");
	github.setPull(REPO, { number: 2, sha: moved });
	await cost(() => deliver("status", { sha: second, state: "failure" }));
	const row = await index()
		.prepare("SELECT head_sha FROM pulls WHERE repository_id = ? AND number = 2")
		.bind(REPO)
		.first<string>("head_sha");
	expect(row).toBe(moved);
});

test("a burst probes each commit once and the sweep reads only new results", async () => {
	const head = await github.commit(REPO, repo().commit, { "widget.txt": "one\n" }, "widget");
	const probes = (from: number) => github.log.slice(from).filter((call) => call.path.includes(`/commits/${head}/`));
	const opened = github.log.length;
	for (const number of [1, 2]) {
		github.setPull(REPO, { number, head: `widget-${number}`, sha: head });
		await deliver("pull_request", { action: "opened", pull_request: { number } });
	}
	await settle();
	expect(probes(opened)).toHaveLength(2);
	const sweep = () => runInDurableObject(object(), (repository) => repository.sweep(Date.now()));
	const rows = () =>
		index()
			.prepare("SELECT json_array_length(checks, '$.failing') AS n, status_at FROM pulls ORDER BY number")
			.all<{ n: number; status_at: number }>();

	await sweep();
	const before = github.log.length;
	github.setChecks(REPO, head, [{ name: "ci", conclusion: "failure" }]);
	await deliver("check_run", { action: "completed", check_run: { head_sha: head } });
	await deliver("status", { sha: head, state: "success" });
	await deliver("check_suite", {
		action: "completed",
		check_suite: { id: 100, head_sha: head, head_branch: "widget-1", app: { slug: "github-actions" } },
	});
	await settle();
	expect(probes(before)).toHaveLength(2);
	const indexed = (await rows()).results;
	expect(indexed.map((row) => row.n)).toEqual([1, 1]);
	await sweep();
	expect((await rows()).results).toEqual(indexed);

	const reset = Math.floor(Date.now() / 3600_000 + 1) * 3600;
	const url = `https://kixel.quest/repos/${REPO}/webhook-spend?from=${reset - 3600}&to=${reset}`;
	const token = await issue(1, "spend-measurement", Date.now());
	const request = () => SELF.fetch(url, { headers: { Authorization: `Bearer ${token}` } });
	await env.DB.prepare("UPDATE people SET admin = 0 WHERE github_id = 1").run();
	expect((await request()).status).toBe(404);
	await env.DB.prepare("UPDATE people SET admin = 1 WHERE github_id = 1").run();
	const measured = await request();
	expect(measured.status).toBe(200);
	expect(await measured.json()).toMatchObject({
		repository: { id: REPO, owner: "moq-dev", name: "example" },
		routes: expect.arrayContaining([
			{
				installation_id: INSTALLATION,
				trigger: "mixed",
				route: "GET /repos/:owner/:repo/commits/:x/check-runs?per_page",
				paid: 1,
				free: 0,
			},
		]),
	});

	github.setChecks(REPO, head, [{ name: "ci", conclusion: "success" }]);
	const missed = github.log.length;
	await sweep();
	expect(probes(missed).map((call) => call.path)).toEqual([
		`/repos/moq-dev/example/commits/${head}/check-runs?per_page=100`,
		`/repos/moq-dev/example/commits/${head}/status?per_page=100`,
	]);
	expect((await rows()).results.map((row) => row.n)).toEqual([0, 0]);

	// A PR edit arrives during a status read. The completed check work belongs only to the first pass.
	let edit: Promise<void> | undefined;
	github.beforeRequest = (_, path) => {
		if (!path.endsWith("/check-runs")) return false;
		github.setPull(REPO, { number: 2, title: "Edited during a check read" });
		edit = object().changed({ pulls: [2] });
		return true;
	};
	await deliver("check_run", { action: "completed", check_run: { head_sha: head } });
	await settle();
	expect(edit).toBeDefined();
	await edit;
	await settle();
	const measuredAfterEdit = await request();
	expect(await measuredAfterEdit.json()).toMatchObject({
		routes: expect.arrayContaining([
			{
				installation_id: INSTALLATION,
				trigger: "pull_request_activity",
				route: "GET /repos/:owner/:repo/pulls/:x",
				paid: 3,
				free: 0,
			},
		]),
	});

	// A PR edit after a ruleset pass lists its PRs needs a whole read of just that PR.
	edit = undefined;
	github.beforeRequest = (_, path) => {
		if (!path.endsWith("/check-runs")) return false;
		github.setPull(REPO, { number: 2, title: "Edited during a ruleset read" });
		edit = object().changed({ pulls: [2] });
		return true;
	};
	await deliver("repository_ruleset", { action: "edited", repository_ruleset: { id: 1 } });
	await settle();
	expect(edit).toBeDefined();
	await edit;
	const nextPass = github.log.length;
	await settle();
	const paths = github.log.slice(nextPass).map((call) => call.path);
	expect(paths).toContain("/repos/moq-dev/example/pulls/2");
	expect(paths.some((path) => /\/pulls\?.*state=open/.test(path))).toBe(false);
	const measuredAfterRules = await request();
	expect(await measuredAfterRules.json()).toMatchObject({
		routes: expect.arrayContaining([
			{
				installation_id: INSTALLATION,
				trigger: "pull_request_activity",
				route: "GET /repos/:owner/:repo/pulls/:x",
				paid: 4,
				free: 0,
			},
		]),
	});
});

/** Runs `action` once, after GitHub answers the first status read, before the index sees the answer. */
function afterStatusRead(action: () => Promise<void>): () => boolean {
	let ran = false;
	const fetch = github.fetch.bind(github);
	github.fetch = async (input, init) => {
		const response = await fetch(input, init);
		if (!ran && String(init?.body).includes("$checks")) {
			ran = true;
			await action();
		}
		return response;
	};
	return () => ran;
}

/** The marks waiting for the index's next read. */
const pendingMarks = () =>
	runInDurableObject(object(), (_, state) =>
		state.storage.get<{ checked?: number[]; triggers?: Record<string, Record<string, number>> }>("marks"),
	);

test.each([
	["with a check on the old head pending", true],
	["alone", false],
])("a check on a new head that races the pass reading it stays due %s", async (_, pending) => {
	const old = await github.commit(REPO, repo().commit, { "race.txt": "one\n" }, "race");
	github.setPull(REPO, { number: 1, head: "race", sha: old });
	await deliver("pull_request", { action: "opened", pull_request: { number: 1 } });
	await settle();
	const failing = () =>
		index()
			.prepare("SELECT json_array_length(checks, '$.failing') AS n FROM pulls WHERE number = 1")
			.first<number>("n");
	expect(await failing()).toBe(0);

	// One pass holds the push to the new head, and maybe a check on the old one.
	if (pending) await deliver("check_run", { action: "completed", check_run: { head_sha: old } });
	const head = await github.commit(REPO, old, { "race.txt": "two\n" }, "race two");
	github.setPull(REPO, { number: 1, sha: head });
	await deliver("pull_request", { action: "synchronize", pull_request: { number: 1 } });
	// Once the pass has read the new head's status, a check on it fails, and it and its suite finishing arrive before
	// the row points to that head.
	const raced = afterStatusRead(async () => {
		github.setChecks(REPO, head, [{ name: "ci", conclusion: "failure" }]);
		await object().changed({ commit: head });
		await object().changed({ commit: head, heads: [head] });
	});
	await settle();
	expect(raced()).toBe(true);
	expect(await failing()).toBe(0);
	// The write asks for a follow-up read, charged to both deliveries that came.
	const left = await pendingMarks();
	expect(left?.checked).toEqual([1]);
	expect(Object.keys(left?.triggers?.["check:1"] ?? {}).sort()).toEqual(["check_run_or_status", "check_suite"]);
	await settle();
	expect(await failing()).toBe(1);
	expect(await pendingMarks()).toBeUndefined();
});

test("a review status on an older head during a read of every status stays due", async () => {
	const old = await github.commit(REPO, repo().commit, { "review.txt": "one\n" }, "review");
	github.setPull(REPO, { number: 1, head: "review", sha: old });
	await deliver("pull_request", { action: "opened", pull_request: { number: 1 } });
	await settle();
	const head = await github.commit(REPO, old, { "review.txt": "two\n" }, "review two");
	github.setPull(REPO, { number: 1, sha: head });
	await deliver("pull_request", { action: "synchronize", pull_request: { number: 1 } });
	await settle();

	// A review carried from the older head reports while a ruleset change has every status read.
	const raced = afterStatusRead(() => object().changed({ commit: old, reviewed: true }));
	await deliver("repository_ruleset", { action: "edited", repository_ruleset: { id: 1 } });
	await settle();
	expect(raced()).toBe(true);
	const left = await pendingMarks();
	expect(left?.checked).toEqual([1]);
	expect(Object.keys(left?.triggers?.["check:1"] ?? {})).toEqual(["review_status"]);
	await settle();
	expect(await pendingMarks()).toBeUndefined();
});
