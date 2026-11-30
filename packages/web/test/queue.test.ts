import { applyD1Migrations, env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import * as auth from "../src/auth";
import * as fanout from "../src/fanout";
import type { Api } from "../src/github";
import { baseRules } from "../src/queue";
import { RELEASE } from "../src/release";
import { repository as object } from "../src/repos";
import * as store from "../src/store";
import { Browser } from "./browser";
import { FakeGitHub, type FakePull } from "./fake-github";
import { emptyTables, expectRebuilt, resetRaw, stored, viewsOf } from "./raw";
import { alarm, drainQueues, elapse, passQueues } from "./runs";

const REPO = 300;
/** The repository's index, in its object. */
const index = () => fanout.index(env, REPO);
const INSTALLATION = 30;
const BASE = "main";
const CANDIDATE = "quest-queue/main/candidate";
let github: FakeGitHub;
let deliveries = 0;

const installation = { id: INSTALLATION, account: { login: "moq-dev" } };
const repository = { id: REPO, name: "app", owner: { login: "moq-dev" } };

async function deliver(event: string, payload: object): Promise<void> {
	const body = JSON.stringify({ installation, repository, sender: { login: "alice" }, ...payload });
	const res = await SELF.fetch("https://kixel.quest/github/webhook", {
		method: "POST",
		body,
		headers: {
			"Content-Type": "application/json",
			"X-GitHub-Event": event,
			"X-GitHub-Delivery": `queue-${++deliveries}`,
			"X-Hub-Signature-256": await github.sign(body),
		},
	});
	expect(res.status).toBe(200);
}

/** Runs the queue's passes until it asks for no other. */
function drain(): Promise<void> {
	return drainQueues(REPO);
}

/** Asks the base's queue to read GitHub again soon. */
function poke(): Promise<void> {
	return object(env, REPO).poke({ base: BASE });
}

function repo() {
	const found = github.repos.get(REPO);
	if (!found) throw new Error("no fake repository");
	return found;
}

function pull(number: number): FakePull {
	const found = repo().pulls.get(number);
	if (!found) throw new Error(`no pull request ${number}`);
	return found;
}

/** Opens PR `number` changing `file` from the base as it is now. */
async function open(number: number, file: string, options: Partial<FakePull> = {}): Promise<string> {
	const sha = await github.commit(REPO, repo().commit, { [file]: `changed by #${number}\n` }, `change ${number}`);
	github.setPull(REPO, { number, title: `Change ${number}`, head: `change-${number}`, sha, ...options });
	return sha;
}

/** A person picks PRs with `quest merge`, and GitHub says so. */
async function pick(...numbers: number[]): Promise<void> {
	for (const number of numbers) github.pick(REPO, number);
	for (const number of numbers)
		await deliver("pull_request", { action: "auto_merge_enabled", pull_request: { number, base: { ref: BASE } } });
	await drain();
}

/** The candidate under test, as pushed for CI. */
function candidate(): string | undefined {
	return repo().branches.get(CANDIDATE);
}

/** The repository's CI reports on the candidate under test, failing it when `breaks` says its files break. */
async function ci(breaks: (files: Map<string, string>) => boolean = () => false): Promise<string> {
	const sha = candidate();
	if (!sha) throw new Error("no candidate under test");
	const files = github.commits.get(sha)?.files ?? new Map();
	github.setChecks(REPO, sha, [{ name: "ci", conclusion: breaks(files) ? "failure" : "success" }]);
	await deliver("check_run", { action: "completed", check_run: { head_sha: sha } });
	await drain();
	return sha;
}

async function entries() {
	const { results } = await index()
		.prepare("SELECT number, state, reason, source FROM queue_entries WHERE repository_id = ? ORDER BY number")
		.bind(REPO)
		.all<{ number: number; state: string; reason: string | null; source: string }>();
	return results;
}

async function stretches() {
	const { results } = await index()
		.prepare("SELECT number, from_at, to_at FROM own_stretches WHERE repository_id = ? ORDER BY number, from_at")
		.bind(REPO)
		.all<{ number: number; from_at: number; to_at: number }>();
	return results;
}

/** What a PR shows on GitHub once the queue is done with it. */
function outcome(number: number) {
	const p = pull(number);
	return { state: p.state, merged: p.merged, picked: p.autoMerge !== null, said: p.comments.map((c) => c.body) };
}

beforeAll(() => applyD1Migrations(env.DB, env.TEST_MIGRATIONS));

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"], now: new Date("2030-03-04T12:00:00Z") });
	github = new FakeGitHub();
	github.users.set("alice", 1);
	await github.useAppKey();
	vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => github.fetch(input, init));
	// Removing a repository keeps the drops and stretches GitHub cannot give again, so each test starts from an empty object.
	await runInDurableObject(object(env, REPO), async (_, state) => {
		emptyTables(state.storage);
		await store.clear(state.storage, true, Date.now());
	});
	await object(env, REPO).remove(REPO, INSTALLATION);
	await env.DB.batch(
		["deliveries", "repositories", "installations", "sessions", "tokens", "people", "app"].map((t) =>
			env.DB.prepare(`DELETE FROM ${t}`),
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
	await github.createRepo(REPO, "moq-dev", "app", { "README.md": "# App\n", "src/a.txt": "a\n" });
	repo().required = ["quest land", "ci"];
	github.installations.set(INSTALLATION, { account: "moq-dev", repositories: new Set([REPO]), suspended: false });
	await deliver("installation", { action: "created" });
	await resetRaw();
});

afterEach(async () => {
	try {
		await expectRebuilt();
	} finally {
		vi.useRealTimers();
		vi.restoreAllMocks();
	}
});

test("two picked PRs land in one candidate, and the base becomes exactly the tested commit", async () => {
	const base = repo().commit;
	await open(1, "src/one.txt");
	await open(2, "src/two.txt");
	await pick(1, 2);

	const tested = candidate() as string;
	expect(tested).toBeDefined();
	// Each PR is one squash commit, in pick order, on the base as it was.
	const second = github.commits.get(tested);
	const first = github.commits.get(second?.parents[0] ?? "");
	expect([first?.message, second?.message]).toEqual(["Change 1 (#1)", "Change 2 (#2)"]);
	expect(first?.parents).toEqual([base]);
	expect(second?.files.get("src/one.txt")).toBe("changed by #1\n");

	await ci();
	expect(repo().commit).toBe(tested);
	for (const number of [1, 2]) {
		const said = outcome(number);
		expect(said).toMatchObject({ state: "closed", merged: true });
		expect(said.said.at(-1)).toContain(`<!-- quest land: landed ${number === 1 ? second?.parents[0] : tested} -->`);
	}
	expect(await entries()).toMatchObject([
		{ number: 1, state: "landed" },
		{ number: 2, state: "landed" },
	]);
	// Tested once, and the staging branches are gone.
	expect(github.refUpdates.filter((u) => u.startsWith(`${CANDIDATE} `))).toHaveLength(1);
	expect(candidate()).toBeUndefined();
	expect(repo().branches.has("quest-merge/main")).toBe(false);
});

test("a failing candidate of three drops only the PR that breaks it and lands the rest", async () => {
	await open(1, "src/one.txt");
	await open(2, "src/two.txt");
	await open(3, "src/three.txt");
	await pick(1, 2, 3);

	const breaks = (files: Map<string, string>) => files.has("src/two.txt");
	for (let i = 0; i < 10 && candidate(); i++) await ci(breaks);
	expect(candidate()).toBeUndefined();

	expect(outcome(1)).toMatchObject({ state: "closed", merged: true });
	expect(outcome(3)).toMatchObject({ state: "closed", merged: true });
	const dropped = outcome(2);
	expect(dropped).toMatchObject({ state: "open", merged: false, picked: false });
	expect(dropped.said).toHaveLength(1);
	expect(dropped.said[0]).toContain("required checks failed on main");
	expect(dropped.said[0]).toContain(": ci.\n\n<!-- quest land: failed_checks -->");
	expect(repo().files.has("src/one.txt") && repo().files.has("src/three.txt")).toBe(true);
	expect(repo().files.has("src/two.txt")).toBe(false);
	expect(await entries()).toMatchObject([
		{ number: 1, state: "landed" },
		{ number: 2, state: "dropped", reason: "failed_checks" },
		{ number: 3, state: "landed" },
	]);
});

test("a push after the pick takes the PR out of the queue, and its candidate is built again without it", async () => {
	await open(1, "src/one.txt");
	const head = await open(2, "src/two.txt");
	await pick(1, 2);
	const first = candidate();

	const pushed = await github.commit(REPO, head, { "src/two.txt": "fixed\n" });
	github.setPull(REPO, { number: 2, sha: pushed });
	await deliver("pull_request", { action: "synchronize", pull_request: { number: 2, base: { ref: BASE } } });
	await drain();

	const second = candidate() as string;
	expect(second).not.toBe(first);
	expect(github.commits.get(second)?.files.has("src/two.txt")).toBe(false);
	const said = outcome(2);
	expect(said).toMatchObject({ state: "open", picked: false });
	expect(said.said[0]).toContain(`its head moved from ${head} to ${pushed} after it was picked`);
	expect(said.said[0]).toContain("<!-- quest land: head_moved -->");

	await ci();
	expect(outcome(1)).toMatchObject({ merged: true });
	expect(outcome(2)).toMatchObject({ state: "open" });
});

test("the base moving under a candidate builds it again on the new base", async () => {
	await open(1, "src/one.txt");
	await pick(1);
	const stale = candidate() as string;
	repo().runs.push({ id: 7, sha: stale, status: "in_progress" });
	// Listing its runs fails once, and the next pass cancels them all the same.
	github.lose = (method, path) => method === "GET" && path.endsWith("/actions/runs");

	const moved = await github.push(REPO, { "README.md": "# Moved\n" });
	await deliver("push", { ref: "refs/heads/main" });
	await drain();

	const fresh = candidate() as string;
	expect(fresh).not.toBe(stale);
	expect(github.lose).toBeNull();
	expect(github.commits.get(fresh)?.parents).toEqual([moved]);
	// Its runs no longer count, so they stop holding runners.
	expect(repo().runs).toEqual([{ id: 7, sha: stale, status: "completed" }]);
	// The stale candidate passing changes nothing.
	github.setChecks(REPO, stale, [{ name: "ci", conclusion: "success" }]);
	await deliver("check_run", { action: "completed", check_run: { head_sha: stale } });
	await drain();
	expect(repo().commit).toBe(moved);

	await ci();
	expect(repo().commit).toBe(fresh);
	expect(repo().files.get("README.md")).toBe("# Moved\n");
	expect(outcome(1)).toMatchObject({ merged: true });
});

test("the repository's one alarm runs the queue's pass and the index's read each at its own time", async () => {
	await open(1, "src/one.txt");
	github.pick(REPO, 1);
	await deliver("pull_request", { action: "auto_merge_enabled", pull_request: { number: 1, base: { ref: BASE } } });
	const due = () =>
		runInDurableObject(object(env, REPO), async (_, state) => ({
			alarm: await state.storage.getAlarm(),
			index: await state.storage.get("due:index"),
			queue: await state.storage.get(`due:queue:${BASE}`),
			marked: (await state.storage.get("marks")) !== undefined,
		}));
	const now = Date.now();
	// The read waits for its burst to end, and the pass is due at once.
	expect(await due()).toEqual({ alarm: now, index: now + 10_000, queue: now, marked: true });
	await runDurableObjectAlarm(object(env, REPO));
	expect(await entries()).toMatchObject([{ number: 1, state: "testing" }]);
	expect(await due()).toEqual({ alarm: now + 10_000, index: now + 10_000, queue: undefined, marked: true });
	// Once the burst ends, the read runs, and no pass with it.
	const read = () => index().prepare("SELECT read_at FROM queues WHERE base = ?").bind(BASE).first("read_at");
	expect(await read()).toBe(now);
	vi.setSystemTime(now + 10_000);
	await runDurableObjectAlarm(object(env, REPO));
	expect(await due()).toMatchObject({ index: undefined, queue: undefined, marked: false });
	expect(await read()).toBe(now);

	// An alarm set before each task kept its own time is the index's once the object restarts, and reads the marks, as
	// every alarm did then.
	await deliver("pull_request", { action: "edited", pull_request: { number: 1 } });
	await runInDurableObject(object(env, REPO), async (_, state) => {
		for (const key of (await state.storage.list({ prefix: "due:" })).keys()) await state.storage.delete(key);
		await state.storage.setAlarm(now + 20_000);
	});
	await expect(runInDurableObject(object(env, REPO), (_, state) => state.abort("restart"))).rejects.toThrow();
	expect(await due()).toEqual({ alarm: now + 20_000, index: now + 20_000, queue: undefined, marked: true });
	vi.setSystemTime(now + 20_000);
	await runDurableObjectAlarm(object(env, REPO));
	expect(await due()).toMatchObject({ index: undefined, marked: false });
});

test("a pass whose time comes while another base's pass runs starts at once, in the same alarm", async () => {
	await open(1, "src/one.txt");
	github.pick(REPO, 1);
	await deliver("pull_request", { action: "auto_merge_enabled", pull_request: { number: 1, base: { ref: BASE } } });
	await drainQueues(REPO);
	// The base's next pass hangs on GitHub until released, and a poke for another base comes meanwhile.
	let release!: () => void;
	const hung = new Promise<void>((resolve) => {
		release = resolve;
	});
	let held = false;
	github.beforeRequest = async (_, path) => {
		// The other base's pass shares this one's token.
		if (path.includes("/access_tokens")) return false;
		if (held) return true;
		held = true;
		await hung;
		return true;
	};
	await object(env, REPO).poke({ base: BASE });
	const alarm = elapse(object(env, REPO), "due:queue:");
	try {
		await vi.waitFor(() => expect(held).toBe(true));
		await object(env, REPO).poke({ base: "release" });
		await vi.waitFor(() => expect(github.log.some((r) => r.path.includes("/rules/branches/release"))).toBe(true));
	} finally {
		release();
		await alarm;
	}
});

test("a restart mid-candidate resumes it without testing it twice", async () => {
	await open(1, "src/one.txt");
	await pick(1);
	const tested = candidate() as string;

	// The object forgets when its pass is due, and shows the push as not yet recorded, as for a crash right after it.
	await runInDurableObject(object(env, REPO), (_, state) => state.storage.delete(`due:queue:${BASE}`));
	await index()
		.prepare("UPDATE queue_candidates SET state = 'building' WHERE repository_id = ? AND state = 'testing'")
		.bind(REPO)
		.run();
	await poke();
	await drain();
	expect(candidate()).toBe(tested);

	await ci();
	expect(repo().commit).toBe(tested);
	expect(github.refUpdates.filter((u) => u.startsWith(`${CANDIDATE} `))).toEqual([`${CANDIDATE} ${tested}`]);
});

test("a base push whose answer was lost is recorded as landed, not tested again", async () => {
	await open(1, "src/one.txt");
	await pick(1);
	const tested = candidate() as string;

	github.loseUpdateRefs = BASE;
	await ci();
	expect(github.loseUpdateRefs).toBeNull();
	expect(repo().commit).toBe(tested);
	expect(await entries()).toMatchObject([{ number: 1, state: "landed" }]);
	expect(outcome(1)).toMatchObject({ state: "closed", merged: true });
	expect(github.refUpdates.filter((u) => u.startsWith(`${CANDIDATE} `))).toEqual([`${CANDIDATE} ${tested}`]);
});

test("a pick made again while a lost base push was retried waits for the first landing to be told", async () => {
	const head = await open(1, "src/one.txt");
	await pick(1);
	const tested = candidate() as string;
	const newer = await github.commit(REPO, head, { "src/more.txt": "more\n" });
	github.setChecks(REPO, newer, [{ name: "ci", conclusion: "success" }]);

	// GitHub's answer to the fast-forward is lost, and before the retry the author pushes and it is picked again.
	github.loseUpdateRefs = BASE;
	github.beforeUpdateRefs = {
		branch: BASE,
		run: () => {
			github.setPull(REPO, { number: 1, sha: newer });
			github.pick(REPO, 1, new Date(Date.now() + 1000).toISOString());
		},
	};
	await ci();
	expect(github.loseUpdateRefs).toBeNull();
	expect(repo().commit).toBe(tested);
	const said = outcome(1);
	expect(said.state).toBe("open");
	expect(said.said).toHaveLength(1);
	expect(said.said[0]).toContain(`<!-- quest land: landed ${tested} -->`);
	// The newer head is a pick of its own, tested on the base that now holds the first.
	expect(await entries()).toMatchObject([{ number: 1, state: "testing" }]);
	const next = candidate() as string;
	expect(github.commits.get(next)?.parents).toEqual([tested]);
	expect(github.commits.get(next)?.files.get("src/more.txt")).toBe("more\n");

	await ci();
	expect(repo().commit).toBe(next);
	expect(outcome(1)).toMatchObject({ state: "closed", merged: true });
});

/** A maintainer records a decision on a PR, after its head was committed. */
function decide(number: number): void {
	pull(number).comments.push({
		body: "Maintainer decision: keep the old name",
		at: new Date(Date.now() + 60_000).toISOString(),
	});
}

test("a maintainer decision keeps a pick out, and one posted while its candidate tests drops it before landing", async () => {
	await open(1, "src/one.txt");
	await open(2, "src/two.txt");
	await open(3, "src/three.txt");
	decide(1);
	await pick(1, 2, 3);
	const said = outcome(1);
	expect(said).toMatchObject({ state: "open", picked: false });
	expect(said.said.at(-1)).toContain("decision by alice: Maintainer decision: keep the old name");
	expect(said.said.at(-1)).toContain("<!-- quest land: unanswered_signal -->");
	const first = candidate() as string;
	expect(github.commits.get(first)?.files.has("src/one.txt")).toBe(false);

	decide(2);
	await ci();
	expect(outcome(2)).toMatchObject({ state: "open", merged: false, picked: false });
	expect(outcome(2).said.at(-1)).toContain("<!-- quest land: unanswered_signal -->");
	const second = candidate() as string;
	expect(second).not.toBe(first);
	expect(github.commits.get(second)?.files.has("src/two.txt")).toBe(false);

	await ci();
	expect(repo().commit).toBe(second);
	expect(outcome(3)).toMatchObject({ merged: true });
	expect(await entries()).toMatchObject([
		{ number: 1, state: "dropped", reason: "unanswered_signal" },
		{ number: 2, state: "dropped", reason: "unanswered_signal" },
		{ number: 3, state: "landed" },
	]);
});

test("a push racing the move of a landed PR's head keeps the newer work open", async () => {
	const head = await open(1, "src/one.txt");
	await pick(1);
	const newer = await github.commit(REPO, head, { "src/one.txt": "newer\n" });
	github.beforeUpdateRefs = { branch: "change-1", run: () => github.setPull(REPO, { number: 1, sha: newer }) };
	const tested = await ci();
	expect(repo().commit).toBe(tested);
	expect(pull(1)).toMatchObject({ sha: newer, state: "open", merged: false });
	expect(repo().branches.get("change-1")).toBe(newer);

	vi.setSystemTime(Date.now() + 2 * 60_000);
	await poke();
	await drain();
	expect(pull(1)).toMatchObject({ sha: newer, state: "open" });
	expect(outcome(1).said.at(-1)).toContain(`<!-- quest land: landed ${tested} -->`);
});

test("a landed PR GitHub does not mark merged is closed, unless pushed to while GitHub settles", async () => {
	await open(1, "src/one.txt");
	const head = await open(2, "src/two.txt");
	await pick(1, 2);
	github.marksMerged = false;
	const tested = candidate() as string;
	github.setChecks(REPO, tested, [{ name: "ci", conclusion: "success" }]);
	await deliver("check_run", { action: "completed", check_run: { head_sha: tested } });
	// The clock stands still, so the queue keeps waiting for GitHub to settle: a few passes, not a drain.
	await passQueues(REPO, 5);
	expect(repo().commit).toBe(tested);
	expect([pull(1).state, pull(2).state]).toEqual(["open", "open"]);
	// Each head now points at its own commit on the base.
	expect([pull(1).sha, pull(2).sha]).toEqual([github.commits.get(tested)?.parents[0], tested]);

	const newer = await github.commit(REPO, head, { "src/two.txt": "newer\n" });
	github.setPull(REPO, { number: 2, sha: newer });
	vi.setSystemTime(Date.now() + 2 * 60_000);
	await poke();
	await drain();
	expect(pull(1)).toMatchObject({ state: "closed", merged: false });
	expect(pull(2)).toMatchObject({ state: "open", sha: newer });
});

test("a fix the queue lands but GitHub leaves unmerged has its Caused by lines read, once", async () => {
	const body =
		"Fix.\n\n## Caused by\n\n- [moq-dev/app#9](https://github.com/moq-dev/app/pull/9) - broke it (found by check)\n";
	await open(1, "src/one.txt", { body });
	await pick(1);
	github.marksMerged = false;
	const tested = candidate() as string;
	github.setChecks(REPO, tested, [{ name: "ci", conclusion: "success" }]);
	await deliver("check_run", { action: "completed", check_run: { head_sha: tested } });
	await passQueues(REPO, 5);
	expect(pull(1).sha).toBe(tested);
	vi.setSystemTime(Date.now() + 2 * 60_000);
	await poke();
	await drain();
	expect(pull(1)).toMatchObject({ state: "closed", merged: false });
	// Its head moved to the landed commit, which the read of its close matches to the queue's landing.
	await deliver("pull_request", { action: "closed", pull_request: { number: 1, base: { ref: BASE } } });
	await alarm(REPO);
	const rows = () => viewsOf(REPO).prepare("SELECT key, sender, found FROM breakages").all();
	expect((await rows()).results).toEqual([{ key: "pull:9:1", sender: 0, found: "check" }]);
	const posts = (await stored("log/posts/")).size;
	await deliver("pull_request", { action: "edited", pull_request: { number: 1, base: { ref: BASE } } });
	await alarm(REPO);
	expect((await stored("log/posts/")).size).toBe(posts);
});

test("a fix closed unmerged, then reopened and landed by the queue before the index reads it open, has its Caused by lines read", async () => {
	const body =
		"Fix.\n\n## Caused by\n\n- [moq-dev/app#9](https://github.com/moq-dev/app/pull/9) - broke it (found by check)\n";
	const head = await open(1, "src/one.txt", { body });
	await deliver("pull_request", { action: "opened", pull_request: { number: 1, base: { ref: BASE } } });
	await alarm(REPO);
	// Closed unmerged first, and read so, at the head the queue later lands.
	github.setPull(REPO, { number: 1, state: "closed" });
	await deliver("pull_request", { action: "closed", pull_request: { number: 1, base: { ref: BASE } } });
	await alarm(REPO);
	const closedRow = () => viewsOf(REPO).prepare("SELECT head_sha FROM closed_pulls WHERE number = 1").all();
	expect((await closedRow()).results).toEqual([{ head_sha: head }]);
	const rows = () => viewsOf(REPO).prepare("SELECT key, sender FROM breakages").all();
	expect((await rows()).results).toEqual([]);

	// Reopened and picked with no webhook the index reads, so its closed row from before stays.
	github.setPull(REPO, { number: 1, state: "open" });
	github.pick(REPO, 1);
	github.marksMerged = false;
	await poke();
	await drain();
	const tested = candidate() as string;
	github.setChecks(REPO, tested, [{ name: "ci", conclusion: "success" }]);
	await deliver("check_run", { action: "completed", check_run: { head_sha: tested } });
	await passQueues(REPO, 5);
	vi.setSystemTime(Date.now() + 2 * 60_000);
	await poke();
	await drain();
	expect(pull(1)).toMatchObject({ state: "closed", merged: false });
	expect(await entries()).toMatchObject([{ number: 1, state: "landed" }]);
	expect((await closedRow()).results).toEqual([{ head_sha: head }]);
	await deliver("pull_request", { action: "closed", pull_request: { number: 1, base: { ref: BASE } } });
	await alarm(REPO);
	expect((await rows()).results).toEqual([{ key: "pull:9:1", sender: 0 }]);
});

test("a check the base starts to require while a candidate tests holds the landing until the candidate passes it", async () => {
	await open(1, "src/one.txt");
	await pick(1);
	const tested = candidate() as string;

	repo().required = ["quest land", "ci", "lint"];
	await ci();
	expect(repo().commit).not.toBe(tested);
	expect(await entries()).toMatchObject([{ number: 1, state: "testing" }]);
	expect(outcome(1)).toMatchObject({ state: "open", picked: true, said: [] });

	// The pick's head never reports it, as pull requests run no checks.
	github.setChecks(REPO, tested, [
		{ name: "ci", conclusion: "success" },
		{ name: "lint", conclusion: "success" },
	]);
	await deliver("check_run", { action: "completed", check_run: { head_sha: tested } });
	await drain();
	expect(repo().commit).toBe(tested);
	expect(outcome(1)).toMatchObject({ merged: true });
});

test("a pick's head must pass the release check, which holds a release pull request, at admission and again before it lands", async () => {
	repo().required = ["quest land", "ci", RELEASE];
	const held = await open(1, "src/one.txt");
	github.setChecks(REPO, held, [{ name: RELEASE, conclusion: "failure" }]);
	const pending = await open(2, "src/two.txt");
	github.setChecks(REPO, pending, [{ name: RELEASE, conclusion: null }]);
	await pick(1, 2);
	expect(outcome(1).said[0]).toContain(`required checks failed on its head: ${RELEASE}.`);
	expect(await entries()).toMatchObject([
		{ number: 1, state: "dropped", reason: "failed_checks" },
		{ number: 2, state: "waiting" },
	]);
	expect(candidate()).toBeUndefined();

	github.setChecks(REPO, pending, [{ name: RELEASE, conclusion: "success" }]);
	await deliver("check_run", { action: "completed", check_run: { head_sha: pending } });
	await drain();
	const tested = candidate() as string;
	expect(tested).toBeDefined();

	// A regression filed while the candidate tests fails the release check on the head, which holds the landing.
	github.setChecks(REPO, pending, [{ name: RELEASE, conclusion: "failure" }]);
	await ci();
	expect(repo().commit).not.toBe(tested);
	expect(await entries()).toMatchObject([
		{ number: 1, state: "dropped" },
		{ number: 2, state: "dropped", reason: "failed_checks" },
	]);
});

test("a base rewound just before the fast-forward is never pushed back to the candidate", async () => {
	const start = repo().commit;
	const moved = await github.push(REPO, { "README.md": "# Moved\n" });
	await deliver("push", { ref: "refs/heads/main" });
	await open(1, "src/one.txt");
	await pick(1);
	const tested = candidate() as string;
	expect(github.commits.get(tested)?.parents).toEqual([moved]);

	// An administrator takes the last commit back off the base while the queue lands.
	github.beforeUpdateRefs = {
		branch: BASE,
		run: () => {
			repo().commit = start;
		},
	};
	await ci();
	expect(repo().commit).toBe(start);
	const rebuilt = candidate() as string;
	expect(github.commits.get(rebuilt)?.parents).toEqual([start]);
	expect(await entries()).toMatchObject([{ number: 1, state: "testing" }]);
});

test("a half of a split candidate is built in the line's order, which a pick made again changed", async () => {
	for (const n of [1, 2, 3, 4]) await open(n, `src/${n}.txt`);
	await pick(1, 2, 3, 4);
	await ci(() => true);
	// #3 is picked again, so it now stands behind #4.
	github.pick(REPO, 3, new Date(Date.now() + 1000).toISOString());
	await deliver("pull_request", { action: "auto_merge_enabled", pull_request: { number: 3, base: { ref: BASE } } });
	await drain();
	await ci();

	const half = candidate() as string;
	const first = github.commits.get(half)?.parents[0] as string;
	expect([github.commits.get(first)?.message, github.commits.get(half)?.message]).toEqual([
		"Change 4 (#4)",
		"Change 3 (#3)",
	]);
});

test("a commit someone else puts on the scratch branch mid-build never rides into a candidate", async () => {
	await open(1, "src/one.txt");
	const sneaked = await github.commit(REPO, repo().commit, { "src/sneaked.txt": "sneaked\n" });
	github.beforeRequest = (method, path) => {
		if (method !== "POST" || !path.endsWith("/merges")) return false;
		github.setBranch(REPO, "quest-merge/main", sneaked);
		return true;
	};
	await pick(1);
	expect(github.beforeRequest).toBeNull();
	const tested = candidate() as string;
	expect(github.commits.get(tested)?.files.has("src/sneaked.txt")).toBe(false);
	expect(github.commits.get(tested)?.files.has("src/one.txt")).toBe(true);
});

test("a push that beats the close of a landed fork PR opens it again", async () => {
	const head = await open(1, "src/one.txt", { repository: "eve/app", user: "eve" });
	await pick(1);
	const newer = await github.commit(REPO, head, { "src/more.txt": "more\n" });
	github.beforeRequest = (method, path) => {
		if (method !== "PATCH" || !path.endsWith("/pulls/1")) return false;
		github.setPull(REPO, { number: 1, sha: newer });
		return true;
	};
	const tested = await ci();
	expect(repo().commit).toBe(tested);
	expect(pull(1)).toMatchObject({ state: "open", sha: newer });
	expect(outcome(1).said.at(-1)).toContain(`<!-- quest land: landed ${tested} -->`);
});

test("a push that beat a close whose answer was lost opens the PR again on the retry", async () => {
	const head = await open(1, "src/one.txt", { repository: "eve/app", user: "eve" });
	await pick(1);
	const newer = await github.commit(REPO, head, { "src/more.txt": "more\n" });
	github.lose = (method, path) => {
		if (method !== "PATCH" || !path.endsWith("/pulls/1")) return false;
		github.setPull(REPO, { number: 1, sha: newer });
		return true;
	};
	const tested = await ci();
	expect(github.lose).toBeNull();
	expect(repo().commit).toBe(tested);
	expect(pull(1)).toMatchObject({ state: "open", sha: newer });
});

test("a check its rule pins to an app counts a commit status only from that app", async () => {
	repo().requiredApps.set("ci", 99);
	github.apps.set("ci-bot", 99);
	github.apps.set("other-bot", 7);
	await open(1, "src/one.txt");
	await pick(1);
	const tested = candidate() as string;
	// A passing `ci` run from another app holds the check, as GitHub blocks the merge then.
	github.setChecks(REPO, tested, [{ name: "ci", conclusion: "success" }]);
	await deliver("check_run", { action: "completed", check_run: { head_sha: tested } });
	await drain();
	expect(repo().commit).not.toBe(tested);

	github.setChecks(REPO, tested, []);
	github.statuses.set(tested, [{ context: "ci", state: "success", app: "other-bot" }]);
	await deliver("status", { sha: tested, context: "ci", state: "success" });
	await drain();
	expect(repo().commit).not.toBe(tested);

	github.statuses.set(tested, [
		{ context: "ci", state: "success", app: "ci-bot" },
		{ context: "ci", state: "success", app: "other-bot" },
	]);
	await deliver("status", { sha: tested, context: "ci", state: "success" });
	await drain();
	expect(repo().commit).toBe(tested);
	expect(outcome(1)).toMatchObject({ merged: true });
});

test("a pinned app's failing status fails its check, whatever another app reports for the context", async () => {
	repo().requiredApps.set("ci", 99);
	github.apps.set("ci-bot", 99);
	github.apps.set("other-bot", 7);
	const head = await open(1, "src/one.txt");
	github.setChecks(REPO, head, []);
	github.statuses.set(head, [{ context: "ci", state: "success", app: "ci-bot" }]);
	await pick(1);
	const tested = candidate() as string;

	github.statuses.set(tested, [
		{ context: "ci", state: "failure", app: "ci-bot" },
		{ context: "ci", state: "success", app: "other-bot" },
	]);
	// The combined status, read first, still shows the other app's success, as when the failure lands between reads.
	github.combined.set(tested, [{ context: "ci", state: "success" }]);
	await deliver("status", { sha: tested, context: "ci", state: "failure" });
	await drain();
	expect(repo().commit).not.toBe(tested);
	expect(await entries()).toMatchObject([{ number: 1, state: "dropped", reason: "failed_checks" }]);
});

test("a check named by both a run and a status needs both to pass", async () => {
	await open(1, "src/one.txt");
	await pick(1);
	const tested = candidate() as string;
	github.statuses.set(tested, [{ context: "ci", state: "failure", app: "other-bot" }]);
	await ci();
	expect(repo().commit).not.toBe(tested);
	expect(await entries()).toMatchObject([{ number: 1, state: "dropped", reason: "failed_checks" }]);
});

test("a fork's PR enters only on a person's pick, and lands closed with a link to its commit", async () => {
	const head = await open(1, "src/one.txt", { repository: "eve/app", user: "eve" });
	// Not even a record of the control plane's own lets a fork's head in.
	await index()
		.prepare(
			"INSERT INTO own_pulls (repository_id, number, head, kind, created_at) VALUES (?, 1, ?, 'quest pin bump', ?)",
		)
		.bind(REPO, head, Date.now())
		.run();
	await poke();
	await drain();
	expect(await entries()).toEqual([]);
	expect(candidate()).toBeUndefined();

	await pick(1);
	const tested = await ci();
	expect(repo().commit).toBe(tested);
	const said = outcome(1);
	expect(said).toMatchObject({ state: "closed", merged: false });
	expect(said.said[0]).toContain(`[${tested.slice(0, 7)}](https://github.com/moq-dev/app/commit/${tested})`);
});

test("a recorded quest pin bump lands with no pick and no review, and nothing else that looks like one does", async () => {
	const bump = await open(1, "flake.lock", {
		head: "quest-bump",
		user: "kixel-quest[bot]",
		reviewDecision: "REVIEW_REQUIRED",
	});
	// One with findings stays a draft; one shaped like a bump from a fork, same branch and diff, was never recorded.
	const draft = await open(2, "quest/README.md", { draft: true });
	await open(3, "flake.lock", { head: "quest-bump", repository: "eve/app", user: "moq-bot" });
	const record = index().prepare(
		"INSERT INTO own_pulls (repository_id, number, head, kind, created_at) VALUES (?, ?, ?, 'quest pin bump', ?)",
	);
	const recorded = Date.now();
	await index().batch([record.bind(REPO, 1, bump, recorded), record.bind(REPO, 2, draft, recorded)]);
	await poke();
	await drain();
	expect(await entries()).toEqual([{ number: 1, state: "testing", reason: null, source: "own" }]);

	vi.setSystemTime(recorded + 60_000);
	const tested = await ci();
	// Its time in the queue outlives its entry, from its record to its landing.
	expect(await stretches()).toEqual([{ number: 1, from_at: recorded, to_at: recorded + 60_000 }]);
	expect(repo().commit).toBe(tested);
	expect(outcome(1)).toMatchObject({ merged: true, picked: false });
	expect(outcome(2)).toMatchObject({ state: "open" });
	expect(outcome(3)).toMatchObject({ state: "open", said: [] });
});

test("a push that changes a bump's recorded head takes it out of the queue", async () => {
	const bump = await open(1, "flake.lock", { head: "quest-bump" });
	const recorded = Date.now();
	await index()
		.prepare(
			"INSERT INTO own_pulls (repository_id, number, head, kind, created_at) VALUES (?, 1, ?, 'quest pin bump', ?)",
		)
		.bind(REPO, bump, recorded)
		.run();
	await poke();
	await drain();
	const tested = candidate() as string;
	expect(tested).toBeDefined();

	const pushed = await github.commit(REPO, bump, { "src/other.txt": "sneaked in\n" });
	github.setPull(REPO, { number: 1, sha: pushed });
	github.setChecks(REPO, pushed, [{ name: "ci", conclusion: "success" }]);
	vi.setSystemTime(recorded + 30_000);
	await deliver("pull_request", { action: "synchronize", pull_request: { number: 1, base: { ref: BASE } } });
	await drain();
	expect(await entries()).toEqual([]);
	// Its entry is gone, and the stretch it sat in the queue is kept.
	expect(await stretches()).toEqual([{ number: 1, from_at: recorded, to_at: recorded + 30_000 }]);
	expect(candidate()).toBeUndefined();
	expect(outcome(1)).toMatchObject({ state: "open", said: [] });
});

test("a pick's head checks are never read, and one that conflicts is dropped before it costs a candidate", async () => {
	// Pull requests run no checks: one head reports none, another a stale failure, and both land on the candidate's.
	const unchecked = await open(1, "src/one.txt");
	github.setChecks(REPO, unchecked, []);
	const failing = await open(2, "src/a.txt");
	github.setChecks(REPO, failing, [{ name: "ci", conclusion: "failure" }]);
	await open(3, "src/a.txt");
	await pick(1, 2, 3);

	expect(outcome(3).said[0]).toContain("it conflicts with main at");
	expect(outcome(3).said[0]).toContain("with #1, #2 ahead of it");
	await ci();
	expect(await entries()).toMatchObject([
		{ number: 1, state: "landed" },
		{ number: 2, state: "landed" },
		{ number: 3, state: "dropped", reason: "merge_conflict" },
	]);
	// Each drop is kept beyond the entry, which a later pick replaces, so the conflict still counts.
	const drops = await index().prepare("SELECT number, base, head, reason FROM queue_drops ORDER BY number").all();
	expect(drops.results).toEqual([
		{ number: 3, base: BASE, head: github.repos.get(REPO)?.pulls.get(3)?.sha, reason: "merge_conflict" },
	]);
});

/** A quest document whose `Required` list links the named quests in `quest/m1/`. */
function quest(title: string, required: string[], plan = "Plan."): string {
	const list = required.map((name) => `- [${name}](/quest/m1/${name}.md) - ${name}`).join("\n");
	return `# [S] ${title}\n\n## Goal\n\nGoal.\n\n## Plan\n\n${plan}\n${required.length > 0 ? `\n## Required\n\n${list}\n` : ""}`;
}

/** Opens PR `number` setting each file to its text, or deleting it when null, on the base as it is now. */
async function change(number: number, files: Record<string, string | null>): Promise<string> {
	const sha = await github.commit(REPO, repo().commit, files, `change ${number}`);
	github.setPull(REPO, { number, title: `Change ${number}`, head: `change-${number}`, sha });
	github.setChecks(REPO, sha, [{ name: "ci", conclusion: "success" }]);
	return sha;
}

/** The text of `path` in the candidate under test. */
function tested(path: string): string | undefined {
	return github.commits.get(candidate() ?? "")?.files.get(path);
}

test("two picks that each add a link to the same list both land with both links", async () => {
	await github.push(REPO, {
		"quest/m1/q.md": quest("q", ["a", "b"]),
		"quest/m1/a.md": quest("a", []),
		"quest/m1/b.md": quest("b", []),
	});
	await change(1, { "quest/m1/q.md": quest("q", ["a", "b", "x"]), "quest/m1/x.md": quest("x", []) });
	await change(2, { "quest/m1/q.md": quest("q", ["a", "b", "y"]), "quest/m1/y.md": quest("y", []) });
	await pick(1, 2);

	// The candidate's insert goes first, as Quest's merge driver orders the base's before the PR's.
	expect(tested("quest/m1/q.md")).toBe(quest("q", ["a", "b", "x", "y"]));
	expect(tested("quest/m1/y.md")).toBe(quest("y", []));
	const squash = github.commits.get(candidate() as string);
	expect(squash?.message).toBe("Change 2 (#2)\n\nMerged the link lists in quest/m1/q.md with main.");
	expect(squash?.parents).toHaveLength(1);
	await ci();
	expect(await entries()).toMatchObject([
		{ number: 1, state: "landed" },
		{ number: 2, state: "landed" },
	]);
	expect(repo().files.get("quest/m1/q.md")).toBe(quest("q", ["a", "b", "x", "y"]));
});

test("a pick whose conflict is more than link lists is dropped, and the next pick still joins", async () => {
	await github.push(REPO, { "quest/m1/q.md": quest("q", ["a"]) });
	await change(1, { "quest/m1/q.md": quest("q", ["a", "x"], "Plan one."), "src/a.txt": "one\n" });
	// Also conflicts outside `quest/`, though its list edit alone would merge.
	await change(2, { "quest/m1/q.md": quest("q", ["a", "y"]), "src/a.txt": "two\n" });
	// Rewrites the plan #1 rewrote too, which the merge driver leaves to a person.
	await change(3, { "quest/m1/q.md": quest("q", ["a"], "Another plan.") });
	await change(4, { "quest/m1/q.md": quest("q", ["a", "z"]) });
	await pick(1, 2, 3, 4);

	expect(outcome(2).said[0]).toContain("it conflicts with main at");
	expect(outcome(3).said[0]).toContain("it conflicts with main at");
	expect(tested("quest/m1/q.md")).toBe(quest("q", ["a", "x", "z"], "Plan one."));
	expect(tested("src/a.txt")).toBe("one\n");
	await ci();
	expect(await entries()).toMatchObject([
		{ number: 1, state: "landed" },
		{ number: 2, state: "dropped", reason: "merge_conflict" },
		{ number: 3, state: "dropped", reason: "merge_conflict" },
		{ number: 4, state: "landed" },
	]);
});

test("a pick that links a quest the base just finished lands without that link", async () => {
	await github.push(REPO, {
		"quest/m1/q.md": quest("q", ["a", "b"]),
		"quest/m1/a.md": quest("a", []),
		"quest/m1/b.md": quest("b", []),
	});
	await change(1, { "quest/m1/x.md": quest("x", ["a", "b"]) });
	// The base finishes `b`, dropping its links as `quest rm` does, after the PR branched.
	await github.push(REPO, { "quest/m1/b.md": null, "quest/m1/q.md": quest("q", ["a"]) });
	await pick(1);

	expect(tested("quest/m1/x.md")).toBe(quest("x", ["a"]));
	expect(github.commits.get(candidate() as string)?.message).toBe(
		"Change 1 (#1)\n\nDropped links to finished quests and milestones from quest/m1/x.md.",
	);
	await ci();
	expect(await entries()).toMatchObject([{ number: 1, state: "landed" }]);
});

test("a link to a quest the base moved, or one a cut-short comparison may hide, stays for quest check", async () => {
	await github.push(REPO, { "quest/m1/a.md": quest("a", []), "quest/m1/b.md": quest("b", []) });
	await change(1, { "quest/m1/x.md": quest("x", ["a"]) });
	await change(2, { "quest/m1/y.md": quest("y", ["b"]) });
	// `a` moves; `b` is finished, but GitHub's comparison is at its cap and may not list that.
	await github.push(REPO, { "quest/m1/a.md": null, "quest/m2/a.md": quest("a", []) });
	await pick(1);
	expect(tested("quest/m1/x.md")).toBe(quest("x", ["a"]));
	await ci();

	await github.push(REPO, { "quest/m1/b.md": null });
	github.compareFiles = Array.from({ length: 300 }, (_, i) => ({ filename: `src/${i}.txt`, status: "added" }));
	await pick(2);
	expect(tested("quest/m1/y.md")).toBe(quest("y", ["b"]));
});

test("a milestone the merge finishes loses its Required links even from documents neither side changed", async () => {
	const waits = "# [S] w\n\n## Goal\n\nGoal.\n\n## Required\n\n- [M2](/quest/m2/README.md) - m2\n";
	await github.push(REPO, {
		"quest/m1/w.md": waits,
		"quest/m2/README.md": "# M2\n\n## Goal\n\nLater.\n",
		"quest/m2/c.md": quest("c", []),
		"quest/m2/d.md": quest("d", []),
	});
	await change(1, { "quest/m2/d.md": null });
	// The base finishes c; with the PR finishing d, m2 has no quest left.
	await github.push(REPO, { "quest/m2/c.md": null });
	await pick(1);
	expect(tested("quest/m1/w.md")).toBe("# [S] w\n\n## Goal\n\nGoal.\n");
	expect(github.commits.get(candidate() as string)?.message).toBe(
		"Change 1 (#1)\n\nDropped links to finished quests and milestones from quest/m1/w.md.",
	);
});

test("a milestone the pruning itself finishes loses its Required links from documents neither side changed", async () => {
	const milestone = (blocker: string) =>
		`# M2\n\n## Goal\n\nLater.\n\n## Required\n\n- [${blocker}](/quest/m1/${blocker}.md) - ${blocker}\n`;
	const waits = "# [S] w\n\n## Goal\n\nGoal.\n\n## Required\n\n- [M2](/quest/m2/README.md) - m2\n";
	await github.push(REPO, {
		"quest/m1/c.md": quest("c", []),
		"quest/m1/e.md": quest("e", []),
		"quest/m2/README.md": milestone("e"),
		"quest/m3/w.md": waits,
	});
	await change(1, { "quest/m2/README.md": milestone("c") });
	// The base finishes c, so dropping the PR's link to it leaves m2 waiting on nothing.
	await github.push(REPO, { "quest/m1/c.md": null });
	await pick(1);
	expect(tested("quest/m2/README.md")).toBe("# M2\n\n## Goal\n\nLater.\n");
	expect(tested("quest/m3/w.md")).toBe("# [S] w\n\n## Goal\n\nGoal.\n");
});

test("a file outside the quest documents both sides changed apart is left to GitHub's merge", async () => {
	const agents = (first: string, last: string) => `${first}\n2\n3\n4\n${last}\n`;
	await github.push(REPO, { "quest/AGENTS.md": agents("1", "5"), "quest/m1/q.md": quest("q", ["a"]) });
	await change(1, { "quest/AGENTS.md": agents("one", "5"), "quest/m1/q.md": quest("q", ["a", "x"]) });
	await change(2, { "quest/AGENTS.md": agents("1", "five"), "quest/m1/q.md": quest("q", ["a", "y"]) });
	await pick(1, 2);
	expect(tested("quest/AGENTS.md")).toBe(agents("one", "five"));
	expect(tested("quest/m1/q.md")).toBe(quest("q", ["a", "x", "y"]));
	expect(github.commits.get(candidate() as string)?.message).toBe(
		"Change 2 (#2)\n\nMerged the link lists in quest/m1/q.md with main.",
	);
});

test("a milestone the merge finishes with no quest finished still loses its Required links", async () => {
	const waits = "# [S] w\n\n## Goal\n\nGoal.\n\n## Required\n\n- [M2](/quest/m2/README.md) - m2\n";
	const milestone = "# M2\n\n## Goal\n\nLater.\n";
	await github.push(REPO, {
		"quest/m1/e.md": quest("e", []),
		"quest/m2/README.md": `${milestone}\n## Required\n\n- [e](/quest/m1/e.md) - e\n`,
		"quest/m2/c.md": quest("c", []),
		"quest/m3/w.md": waits,
	});
	await change(1, { "quest/m2/README.md": milestone });
	// The base moves m2's last quest away, which GitHub reports as a rename, so no quest is finished.
	await github.push(REPO, { "quest/m2/c.md": null, "quest/m3/c.md": quest("c", []) });
	await pick(1);
	expect(tested("quest/m3/w.md")).toBe("# [S] w\n\n## Goal\n\nGoal.\n");
});

test("a quest document pruning cannot read as text skips pruning instead of stalling the queue", async () => {
	await github.push(REPO, { "quest/m1/a.md": quest("a", []), "quest/m1/b.md": quest("b", []) });
	const binary = quest("x", ["a", "b"]).replace("Goal.", "Goal.\0");
	await change(1, { "quest/m1/x.md": binary });
	await github.push(REPO, { "quest/m1/b.md": null });
	await pick(1);
	expect(tested("quest/m1/x.md")).toBe(binary);
	await ci();
	expect(await entries()).toMatchObject([{ number: 1, state: "landed" }]);
});

test("a pick that finishes a quest an earlier pick links drops that link, but one that moves it does not", async () => {
	await github.push(REPO, { "quest/m1/a.md": quest("a", []), "quest/m1/b.md": quest("b", []) });
	await change(1, { "quest/m1/x.md": quest("x", ["a", "b"]) });
	// Finishes b, from the base as it was before #1 linked it.
	await change(2, { "quest/m1/b.md": null });
	await pick(1, 2);
	expect(tested("quest/m1/x.md")).toBe(quest("x", ["a"]));
	expect(github.commits.get(candidate() as string)?.message).toBe(
		"Change 2 (#2)\n\nDropped links to finished quests and milestones from quest/m1/x.md.",
	);
	await ci();

	await change(3, { "quest/m1/y.md": quest("y", ["a"]) });
	// Moves a, which GitHub reports as a rename: the link stays for `quest check`.
	await change(4, { "quest/m1/a.md": null, "quest/m2/a.md": quest("a", []) });
	await pick(3, 4);
	expect(tested("quest/m1/y.md")).toBe(quest("y", ["a"]));
});

test("a link to a file outside quest/ the base deleted is not taken for a finished quest", async () => {
	await github.push(REPO, { "docs/guide.md": "# Guide\n" });
	const related = `${quest("x", [])}\n## Related\n\n- [Guide](/docs/guide.md) - how it works\n`;
	await change(1, { "quest/m1/x.md": related });
	await github.push(REPO, { "docs/guide.md": null });
	await pick(1);
	expect(tested("quest/m1/x.md")).toBe(related);
});

test("a link a pick adds to a document the base moved is dropped when it names a quest the base finished", async () => {
	await github.push(REPO, { "quest/m1/a.md": quest("a", []), "quest/m1/done.md": quest("done", []) });
	await change(1, { "quest/m1/a.md": quest("a", ["done"]) });
	// The base moves a, so the merge applies the PR's edit at its new path, and finishes done.
	await github.push(REPO, { "quest/m1/a.md": null, "quest/m2/a.md": quest("a", []), "quest/m1/done.md": null });
	await pick(1);
	expect(tested("quest/m1/a.md")).toBeUndefined();
	expect(tested("quest/m2/a.md")).toBe(quest("a", []));
	expect(github.commits.get(candidate() as string)?.message).toBe(
		"Change 1 (#1)\n\nDropped links to finished quests and milestones from quest/m2/a.md.",
	);
});

test("a base the App cannot fast-forward is not served, and the queue page says why", async () => {
	repo().bypass = false;
	await open(1, "src/one.txt", { title: "Something <b>bold</b>" });
	await pick(1);
	expect(await entries()).toEqual([]);
	expect(candidate()).toBeUndefined();

	await auth.join(env, { id: 1, login: "alice" }, Date.now());
	await env.DB.prepare("UPDATE people SET admin = 1").run();
	const alice = new Browser();
	await alice.signIn(github, "alice");
	const broken = await alice.page("/queue");
	expect(broken).toMatch(
		/>Not running<\/p><div[^>]*><div class="min-w-0"><p class="my-0">ruleset main does not let the App bypass it, so it cannot fast-forward main<\/p><\/div>/,
	);
	expect(broken).toContain(
		'href="https://github.com/moq-dev/app/rules?ref=refs%2Fheads%2Fmain">main&#39;s rules on GitHub</a>',
	);
	// The home page leads with it too.
	expect(await alice.page("/")).toContain("moq-dev/app&#39;s merge queue into main is not running");
	// A failed pass, which a retry may clear, links to no rules.
	await index().prepare("UPDATE queues SET error = 'API rate limit exceeded'").run();
	const failed = await alice.page("/queue");
	expect(failed).toContain("API rate limit exceeded");
	expect(failed).not.toContain("rules on GitHub");

	repo().bypass = true;
	await deliver("repository_ruleset", { action: "edited", repository_ruleset: { id: 1 } });
	await drain();
	const page = await alice.page("/queue");
	expect(page).not.toContain("Not running");
	expect(page).toContain("#1 Something &lt;b&gt;bold&lt;/b&gt;");
	expect(page).toContain("testing in candidate 1");
});

test("a base whose gate only another app reports is that app's: left alone, shown neutrally, and served again if the gate is ours", async () => {
	// A separate bot's queue lands main, and the App cannot bypass the ruleset.
	repo().requiredApps.set("quest land", 1039466);
	repo().bypass = false;
	await open(1, "src/one.txt");
	await pick(1);
	expect(await entries()).toEqual([]);
	expect(candidate()).toBeUndefined();
	expect(github.refUpdates).toEqual([]);
	// The pick stays armed for the other queue to land.
	expect(outcome(1)).toMatchObject({ state: "open", picked: true, said: [] });

	await auth.join(env, { id: 1, login: "alice" }, Date.now());
	await env.DB.prepare("UPDATE people SET admin = 1").run();
	const alice = new Browser();
	await alice.signIn(github, "alice");
	const page = await alice.page("/queue");
	expect(page).toContain("main is landed by app 1039466&#39;s queue, not Kixel Quest&#39;s");
	expect(page).toContain("on another app&#39;s queue");
	expect(page).not.toContain("Not running");
	expect(page).not.toContain("border-danger");
	const home = await alice.page("/");
	expect(home).toContain("on another app&#39;s queue");
	expect(home).not.toContain("is not running");
	expect(home).not.toContain("merge queue broken");

	// A read GitHub fails does not forget whose queue it is.
	github.limit = (_, path) => path.includes("/rules/branches/");
	await poke();
	await passQueues(REPO);
	github.limit = null;
	const failed = await alice.page("/queue");
	expect(failed).toContain("main is landed by app 1039466&#39;s queue");
	expect(failed).not.toContain("border-danger");
	expect(await alice.page("/")).not.toContain("is not running");

	// Nothing reads the base there while no candidate of this queue is left testing, so its failing is no fault of this queue's.
	github.limit = (_, path) => path.includes("/git/ref/heads/main");
	await poke();
	await passQueues(REPO);
	expect(await alice.page("/queue")).not.toContain("border-danger");
	// A failure once the rules were read, as recovering a testing candidate needs the base, shows, since whose queue it is
	// no longer explains it.
	await index()
		.prepare(
			"INSERT INTO queue_candidates (repository_id, base, n, numbers, state, base_sha, sha, updated_at) VALUES (?, 'main', 1, '[1]', 'testing', 'a', 'b', ?)",
		)
		.bind(REPO, Date.now())
		.run();
	await poke();
	await passQueues(REPO);
	github.limit = null;
	expect(await alice.page("/queue")).toContain("border-danger");
	await index().prepare("DELETE FROM queue_candidates WHERE repository_id = ?").bind(REPO).run();

	// Named as this App, or by no app, the gate is this queue's again, with its refusals.
	repo().requiredApps.set("quest land", 42);
	await deliver("repository_ruleset", { action: "edited", repository_ruleset: { id: 1 } });
	await drain();
	expect(await alice.page("/queue")).toContain("does not let the App bypass it");
	repo().requiredApps.delete("quest land");
	await deliver("repository_ruleset", { action: "edited", repository_ruleset: { id: 1 } });
	await drain();
	expect(await alice.page("/queue")).toContain("does not let the App bypass it");
	repo().bypass = true;
	await deliver("repository_ruleset", { action: "edited", repository_ruleset: { id: 1 } });
	await drain();
	expect(candidate()).toBeDefined();
	expect(await alice.page("/queue")).not.toContain("another app&#39;s queue");
});

test("a base the App is exempt from is served, and a landed head GitHub refuses to move is closed", async () => {
	repo().bypass = "exempt";
	await open(1, "src/one.txt");
	await pick(1);
	// Rate limited first, which a later pass retries rather than close the PR on.
	github.updateRefsError = { branch: "change-1", error: { type: "RATE_LIMITED", message: "API rate limit exceeded" } };
	const tested = candidate() as string;
	github.setChecks(REPO, tested, [{ name: "ci", conclusion: "success" }]);
	await deliver("check_run", { action: "completed", check_run: { head_sha: tested } });
	await passQueues(REPO);
	expect(repo().commit).toBe(tested);
	expect(pull(1).state).toBe("open");
	// So is an untyped failure GitHub does not say is a refusal.
	github.updateRefsError = { branch: "change-1", error: { message: "Service temporarily unavailable" } };
	await passQueues(REPO);
	expect(pull(1).state).toBe("open");

	github.updateRefsError = {
		branch: "change-1",
		error: { type: "UNPROCESSABLE", message: "Repository rule violations found" },
	};
	await drain();
	expect(repo().commit).toBe(tested);
	const said = outcome(1);
	expect(said).toMatchObject({ state: "closed", merged: false });
	expect(said.said.at(-1)).toContain(`<!-- quest land: landed ${tested} -->`);
	expect(await entries()).toMatchObject([{ number: 1, state: "landed" }]);
});

test("a base that does not require the gate check is left to GitHub", async () => {
	repo().required = ["ci"];
	await open(1, "src/one.txt");
	await pick(1);
	expect(await entries()).toEqual([]);
	expect(outcome(1)).toMatchObject({ state: "open", picked: true, said: [] });
	expect(github.refUpdates).toEqual([]);
});

test("a base that stops being served leaves a candidate branch another queue pushed", async () => {
	await open(1, "src/one.txt");
	await pick(1);
	expect(candidate()).toBeDefined();
	// Quest's own queue builds under the same prefix, and something else now sits on the branch.
	const foreign = await github.commit(REPO, repo().commit, { "src/other.txt": "other\n" });
	github.setBranch(REPO, CANDIDATE, foreign);

	repo().bypass = false;
	await deliver("repository_ruleset", { action: "edited", repository_ruleset: { id: 1 } });
	await drain();
	expect(await entries()).toEqual([]);
	expect(candidate()).toBe(foreign);
	expect(repo().branches.has("quest-merge/main")).toBe(false);
});

test("a pick the base's pull request rule would refuse never joins a candidate", async () => {
	await open(1, "src/one.txt");
	await open(2, "src/two.txt", { reviewDecision: "CHANGES_REQUESTED" });
	await open(3, "src/three.txt", { reviewDecision: "REVIEW_REQUIRED" });
	await open(4, "src/four.txt", { labels: ["quest:active"] });
	github.setPull(REPO, { number: 1, autoMerge: new Date().toISOString(), pinned: null });
	await pick(2, 3, 4);

	expect(outcome(1)).toMatchObject({ state: "open", picked: false });
	expect(outcome(1).said[0]).toContain("<!-- quest land: not_pinned -->");
	expect(outcome(2)).toMatchObject({ state: "open", picked: false });
	expect(outcome(2).said[0]).toContain("<!-- quest land: changes_requested -->");
	expect(await entries()).toMatchObject([
		{ number: 1, state: "dropped", reason: "not_pinned" },
		{ number: 2, state: "dropped", reason: "changes_requested" },
		{ number: 3, state: "waiting" },
		{ number: 4, state: "waiting" },
	]);
	expect(outcome(3)).toMatchObject({ picked: true, said: [] });
	expect(outcome(4)).toMatchObject({ picked: true, said: [] });
	expect(candidate()).toBeUndefined();
});

test("a base's rules read refuses an answer that does not say whether classic protection is on", async () => {
	const answer = (branch: object, status = 200) =>
		({
			all: async () => ({ items: [] }),
			send: async () => new Response(JSON.stringify(branch), { status }),
		}) as unknown as Api;
	await expect(baseRules(answer({ protected: true, protection: {} }), "/repos/o/n", "main")).rejects.toThrow(
		"GitHub did not say whether main has classic branch protection",
	);
	expect((await baseRules(answer({ protected: false }), "/repos/o/n", "main")).classic.enabled).toBe(false);
	expect((await baseRules(answer({ protection: { enabled: true } }), "/repos/o/n", "main")).classic.enabled).toBe(true);
	// A base deleted since has no protection, so its queue pass records that instead of failing every retry.
	const gone = answer({ message: "Branch not found" }, 404);
	expect((await baseRules(gone, "/repos/o/n", "quest/a")).classic.enabled).toBe(false);
});

test("a fix naming a culprit but no finder is dropped before a candidate, naming its line", async () => {
	const culprit = (finder: string) =>
		`Fix.\n\n## Caused by\n\n- [moq-dev/example#9](https://github.com/moq-dev/example/pull/9) - broke it${finder}\n`;
	await open(1, "src/one.txt", { body: culprit("") });
	await open(2, "src/two.txt", { body: culprit(" (found by reviewer Pullfrog)") });
	await open(3, "src/three.txt", { body: culprit(" (found by robot)") });
	await open(4, "src/four.txt", { body: "No culprit section.\n" });
	await pick(1, 2, 3, 4);

	expect(await entries()).toMatchObject([
		{ number: 1, state: "dropped", reason: "caused_by" },
		{ number: 2, state: expect.stringMatching(/^(queued|testing)$/) },
		{ number: 3, state: "dropped", reason: "caused_by" },
		{ number: 4, state: expect.stringMatching(/^(queued|testing)$/) },
	]);
	expect(outcome(1).said[0]).toContain("<!-- quest land: caused_by -->");
	expect(outcome(1).said[0]).toContain("line 5 of its description");
	expect(outcome(1).said[0]).not.toContain("broke it");
	expect(outcome(3).said[0]).toContain("line 5 of its description");
	expect(outcome(2)).toMatchObject({ picked: true, said: [] });
	expect(outcome(4)).toMatchObject({ picked: true, said: [] });
});

test("a pick no person made, dropped for its Caused by lines, resumes once its description is mended, its dropped time not queued", async () => {
	const bad = "Bump.\n\n## Caused by\n\n- [moq-dev/app#9](https://github.com/moq-dev/app/pull/9) - broke it\n";
	const bump = await open(1, "flake.lock", { head: "quest-bump", body: bad });
	const recorded = Date.now();
	await index()
		.prepare(
			"INSERT INTO own_pulls (repository_id, number, head, kind, created_at) VALUES (?, ?, ?, 'quest pin bump', ?)",
		)
		.bind(REPO, 1, bump, recorded)
		.run();
	vi.setSystemTime(recorded + 60_000);
	await poke();
	await drain();
	expect(await entries()).toEqual([{ number: 1, state: "dropped", reason: "caused_by", source: "own" }]);
	expect(outcome(1).said[0]).toContain("editing the description is enough");

	// Still unmended, it stays dropped; mended an hour later, it joins again at the same head and lands.
	vi.setSystemTime(recorded + 30 * 60_000);
	await poke();
	await drain();
	expect(await entries()).toMatchObject([{ number: 1, state: "dropped" }]);
	const mended = recorded + 60 * 60_000;
	vi.setSystemTime(mended);
	github.setPull(REPO, { number: 1, body: bad.replace("broke it", "broke it (found by check)") });
	await poke();
	await drain();
	expect(await entries()).toEqual([{ number: 1, state: "testing", reason: null, source: "own" }]);
	vi.setSystemTime(mended + 60_000);
	await ci();
	expect(outcome(1)).toMatchObject({ merged: true });
	expect(await stretches()).toEqual([
		{ number: 1, from_at: recorded, to_at: recorded + 60_000 },
		{ number: 1, from_at: mended, to_at: mended },
		{ number: 1, from_at: mended, to_at: mended + 60_000 },
	]);
});
