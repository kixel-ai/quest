import { applyD1Migrations, env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import * as auth from "../src/auth";
import * as fanout from "../src/fanout";
import { forget } from "../src/installation";
import { RETRY } from "../src/repository";
import { BACKOFF, BATCH, GIVE_UP, gaveUp, Reads } from "../src/runs";
import * as store from "../src/store";
import { FakeGitHub, type FakeRun } from "./fake-github";
import { expectRebuilt, resetRaw, viewsOf } from "./raw";
import { alarm, due, elapse, enqueue, pending, queries, repository, setDefaultBranch } from "./runs";
import { zip } from "./zip";

// A burst of runs to read is read by the repository's object a bounded batch per alarm, as a task of it.

const REPO = 820;
const INSTALLATION = 82;
const NOW = Date.parse("2030-03-04T12:00:00Z");
const HEAD = "a".repeat(40);
const TREE = { "README.md": "# Example\n", "quest/README.md": "# Example\n\n## Goal\n\nShip it.\n" };
let github: FakeGitHub;
let deliveries = 0;

async function deliver(event: string, payload: object): Promise<void> {
	const body = JSON.stringify({
		installation: { id: INSTALLATION, account: { login: "moq-dev" } },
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
			"X-GitHub-Delivery": `runs-${++deliveries}`,
			"X-Hub-Signature-256": await github.sign(body),
		},
	});
	expect(res.status).toBe(200);
}

/** A finished run of the repository's own, on HEAD. */
function run(id: number): FakeRun {
	const at = new Date(NOW - 10 * 60_000).toISOString();
	return {
		id,
		sha: HEAD,
		status: "completed",
		conclusion: "success",
		event: "pull_request",
		branch: "feature",
		started: at,
		jobs: [{ name: "test", runner: "fedora", started: at, completed: at, conclusion: "success" }],
	};
}

/** How many times each run's attempt was read from GitHub, by run id. */
function reads(): Map<number, number> {
	const counts = new Map<number, number>();
	for (const call of github.log) {
		const found = /\/actions\/runs\/(\d+)\/attempts\/1$/.exec(call.path);
		if (found && call.status === 200) counts.set(Number(found[1]), (counts.get(Number(found[1])) ?? 0) + 1);
	}
	return counts;
}

beforeAll(() => applyD1Migrations(env.DB, env.TEST_MIGRATIONS));

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
	github = new FakeGitHub();
	await github.useAppKey();
	vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => github.fetch(input, init));
	await env.REPOSITORY.get(env.REPOSITORY.idFromName(String(REPO))).remove(REPO, INSTALLATION);
	await env.DB.batch(
		["deliveries", "repositories", "installations", "app"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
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
		NOW,
	);
	await github.createRepo(REPO, "moq-dev", "example", TREE);
	github.installations.set(INSTALLATION, { account: "moq-dev", repositories: new Set([REPO]), suspended: false });
	await deliver("installation", { action: "created" });
	await alarm(REPO);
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

test("more runs than one batch reads are all read across its alarms, each once, with few D1 queries, and a failure holds none behind it", async () => {
	const repo = github.repos.get(REPO);
	if (!repo) throw new Error("no repo");
	const ids = Array.from({ length: BATCH + 5 }, (_, i) => 1000 + i);
	for (const id of ids) repo.runs.push(run(id));
	// The first marked fails until GitHub answers it again.
	github.down = "/actions/runs/1000/";
	await deliver("check_suite", { action: "completed", check_suite: github.suite(HEAD) });
	// The repository only enqueues them.
	await elapse(env.REPOSITORY.get(env.REPOSITORY.idFromName(String(REPO))));
	expect(reads().size).toBe(0);

	// Each task an alarm of its own: a batch of reads, or judging what one read.
	const object = repository(REPO);
	const batches: number[] = [];
	for (let i = 0; i < 20 && (await due(object)); i++) {
		const before = reads().size;
		const sent = await queries(() => runDurableObjectAlarm(object));
		expect(sent).toBeLessThan(10);
		batches.push(reads().size - before);
	}
	// The commit's search found them for the next batches, the first of which tried the one that failed too.
	expect(batches.filter((n) => n > 0)).toEqual([BATCH - 1, 5]);
	expect(reads().get(1000)).toBeUndefined();
	expect([...reads().values()].every((n) => n === 1)).toBe(true);
	expect(
		await env.DB.prepare("SELECT runs_error AS error FROM repositories WHERE id = ?").bind(REPO).first(),
	).toMatchObject({
		error: expect.stringContaining("/actions/runs/1000/"),
	});

	// It waits out its retry, then is read, and the repository's row is clear again.
	github.down = null;
	vi.setSystemTime(Date.now() + RETRY);
	await alarm(REPO);
	expect(reads().get(1000)).toBe(1);
	expect(await viewsOf(REPO).prepare("SELECT count(*) AS n FROM runs").first()).toEqual({ n: ids.length });
	expect(await env.DB.prepare("SELECT runs_error AS error FROM repositories WHERE id = ?").bind(REPO).first()).toEqual({
		error: null,
	});
});

test("a run marked again while its read is under way is read again", async () => {
	const repo = github.repos.get(REPO);
	if (!repo) throw new Error("no repo");
	const running: FakeRun = { ...run(2000), status: "in_progress", conclusion: null };
	repo.runs.push(running);
	await deliver("check_suite", { action: "completed", check_suite: github.suite(github.runSha(2000)) });
	await elapse(env.REPOSITORY.get(env.REPOSITORY.idFromName(String(REPO))));
	// Its last job finishes as the jobs of its first read are fetched.
	const fetching = vi.mocked(fetch).getMockImplementation();
	vi.mocked(fetch).mockImplementation(async (input, init) => {
		const res = await fetching?.(input, init);
		if (new Request(input, init).url.endsWith("/attempts/1/jobs?per_page=100") && running.status !== "completed") {
			running.status = "completed";
			running.conclusion = "success";
			await enqueue(REPO, [{ kind: "run", id: 2000, attempt: 1 }]);
		}
		return res as Response;
	});
	await alarm(REPO);
	expect(await viewsOf(REPO).prepare("SELECT conclusion FROM runs WHERE id = 2000").first()).toEqual({
		conclusion: "success",
	});
	expect(await fanout.index(env, REPO).prepare("SELECT id FROM judged_runs").all()).toMatchObject({
		results: [{ id: 2000 }],
	});
});

test("a finished check suite and the daily pass enqueue the runs they find, and a day's pass reads once", async () => {
	const repo = github.repos.get(REPO);
	if (!repo) throw new Error("no repo");
	repo.runs.push(run(3000), run(3001));
	await deliver("check_suite", { action: "completed", check_suite: github.suite(HEAD) });
	await alarm(REPO);
	expect(await viewsOf(REPO).prepare("SELECT id FROM runs ORDER BY id").all()).toMatchObject({
		results: [{ id: 3000 }, { id: 3001 }],
	});

	// The day's pass, asked for twice, as a sweep whose later reads fail asks again, lists the runs once.
	repo.runs.push(run(3002));
	const listed = () => github.log.filter((call) => call.path.includes("/actions/runs?created=")).length;
	await enqueue(REPO, [{ kind: "reconcile", day: "2030-03-04" }]);
	await alarm(REPO);
	const once = listed();
	expect(once).toBeGreaterThan(0);
	await enqueue(REPO, [{ kind: "reconcile", day: "2030-03-04" }]);
	await alarm(REPO);
	expect(listed()).toBe(once);
	expect(await viewsOf(REPO).prepare("SELECT count(*) AS n FROM runs").first()).toEqual({ n: 3 });

	// Asked for again while the next day's search is under way, it still lists once.
	const fetching = vi.mocked(fetch).getMockImplementation();
	let asked = false;
	vi.mocked(fetch).mockImplementation(async (input, init) => {
		const res = await fetching?.(input, init);
		if (!asked && new Request(input, init).url.includes("/actions/runs?created=")) {
			asked = true;
			await enqueue(REPO, [{ kind: "reconcile", day: "2030-03-05" }]);
		}
		return res as Response;
	});
	const before = listed();
	await enqueue(REPO, [{ kind: "reconcile", day: "2030-03-05" }]);
	await alarm(REPO);
	expect(asked).toBe(true);
	expect(listed() - before).toBe(once);
	expect(await pending(REPO)).toBe(false);
});

test("a rerun's finished job reads its own run's attempts, and a first attempt's reads nothing", async () => {
	const repo = github.repos.get(REPO);
	if (!repo) throw new Error("no repo");
	repo.runs.push({ ...run(3100), created: new Date(NOW - 10 * 24 * 60 * 60_000).toISOString() });
	const job = (attempt: number) => ({
		action: "completed",
		workflow_job: { run_id: 3100, run_attempt: attempt, head_sha: HEAD },
	});
	await deliver("workflow_job", job(1));
	await alarm(REPO);
	expect(reads().size).toBe(0);
	// Rerun long after the daily pass stopped listing it, with its suite's delivery lost.
	Object.assign(repo.runs[0] as FakeRun, { attempt: 2, earlier: [(repo.runs[0] as FakeRun).jobs ?? []] });
	await deliver("workflow_job", job(2));
	await alarm(REPO);
	expect(await viewsOf(REPO).prepare("SELECT attempt FROM runs WHERE id = 3100 ORDER BY attempt").all()).toMatchObject({
		results: [{ attempt: 1 }, { attempt: 2 }],
	});
});

test("a run awaiting approval is read again once approved and finished", async () => {
	const repo = github.repos.get(REPO);
	if (!repo) throw new Error("no repo");
	repo.runs.push({ ...run(3200), conclusion: "action_required", jobs: [] });
	const suite = () => deliver("check_suite", { action: "completed", check_suite: github.suite(HEAD) });
	await suite();
	await alarm(REPO);
	expect(reads().get(3200)).toBe(1);
	// Approved, the same attempt runs and its suite finishes again.
	Object.assign(repo.runs[0] as FakeRun, { conclusion: "success", jobs: run(3200).jobs });
	await suite();
	await alarm(REPO);
	expect(reads().get(3200)).toBe(2);
	expect(await viewsOf(REPO).prepare("SELECT conclusion FROM runs WHERE id = 3200").all()).toMatchObject({
		results: [{ conclusion: "success" }],
	});
});

test("reads queued under an installation the repository moved from are read with the one it moved to", async () => {
	const repo = github.repos.get(REPO);
	if (!repo) throw new Error("no repo");
	repo.runs.push(run(4000));
	// Queued under an installation since gone, whose token can no longer be minted.
	await enqueue(REPO, [{ kind: "run", id: 4000, attempt: 1 }]);
	github.installations.set(83, { account: "moq-dev", repositories: new Set([REPO]), suspended: false });
	await deliver("installation", { action: "created", installation: { id: 83, account: { login: "moq-dev" } } });
	await alarm(REPO);
	expect(reads().get(4000)).toBe(1);
	expect(await pending(REPO)).toBe(false);
});

test("a run handed off before a pull request read fails is not handed again on that read's retries", async () => {
	const repo = github.repos.get(REPO);
	if (!repo) throw new Error("no repo");
	repo.runs.push(run(5000));
	github.down = "/pulls/7";
	await deliver("check_suite", { action: "completed", check_suite: github.suite(github.runSha(5000)) });
	await deliver("pull_request", { action: "opened", pull_request: { number: 7 } });
	// Every fetch of it, a cached one answered 304 included.
	const fetched = () => github.log.filter((call) => call.path.endsWith("/actions/runs/5000/attempts/1")).length;
	await alarm(REPO);
	expect(fetched()).toBe(1);
	for (let i = 0; i < 2; i++) {
		vi.setSystemTime(Date.now() + RETRY);
		await alarm(REPO);
	}
	expect(fetched()).toBe(1);
});

test("a run whose repository the token no longer reaches keeps what was read of it", async () => {
	const repo = github.repos.get(REPO);
	if (!repo) throw new Error("no repo");
	repo.runs.push(run(6000));
	await deliver("check_suite", { action: "completed", check_suite: github.suite(github.runSha(6000)) });
	await alarm(REPO);
	expect(await viewsOf(REPO).prepare("SELECT id FROM runs WHERE id = 6000").first()).toEqual({ id: 6000 });
	// Transferred away mid-queue: the installation loses the private repository, and its run reads 404.
	repo.private = true;
	github.installations.get(INSTALLATION)?.repositories.delete(REPO);
	await enqueue(REPO, [{ kind: "run", id: 6000, attempt: 1 }]);
	await runDurableObjectAlarm(repository(REPO));
	expect(await viewsOf(REPO).prepare("SELECT id FROM runs WHERE id = 6000").first()).toEqual({ id: 6000 });
	expect(await pending(REPO)).toBe(true);
});

test("a run whose repository's old name another repository took keeps what was read of it", async () => {
	const repo = github.repos.get(REPO);
	if (!repo) throw new Error("no repo");
	repo.runs.push(run(6100));
	await deliver("check_suite", { action: "completed", check_suite: github.suite(github.runSha(6100)) });
	await alarm(REPO);
	// Renamed mid-queue, and another repository the installation reaches created at its old name.
	repo.name = "renamed";
	await github.createRepo(REPO + 1, "moq-dev", "example", TREE);
	github.installations.get(INSTALLATION)?.repositories.add(REPO + 1);
	// A token minted since reaches both.
	await forget(env, INSTALLATION);
	await enqueue(REPO, [{ kind: "run", id: 6100, attempt: 1 }]);
	await runDurableObjectAlarm(repository(REPO));
	expect(await viewsOf(REPO).prepare("SELECT id FROM runs WHERE id = 6100").first()).toEqual({ id: 6100 });
	expect(await pending(REPO)).toBe(true);
});

const flagged = async () =>
	(
		await env.DB.prepare("SELECT runs_error AS error FROM repositories WHERE id = ?")
			.bind(REPO)
			.first<{ error: string | null }>()
	)?.error ?? null;

/** How many requests for run `id`'s attempt 1 jobs GitHub has had, answered or not. */
const jobCalls = (id: number) =>
	github.log.filter((call) => call.path.includes(`/actions/runs/${id}/attempts/1/jobs`)).length;

test("a run read that fails for a day is given up, listed unread with its error, and no longer flags the repository", async () => {
	const repo = github.repos.get(REPO);
	if (!repo) throw new Error("no repo");
	// As rind's run of 111 jobs: its attempt is answered, and its jobs fail every time.
	repo.runs.push({ ...run(7000), branch: "main", event: "schedule" });
	github.down = "/actions/runs/7000/attempts/1/jobs";
	await enqueue(REPO, [{ kind: "run", id: 7000, attempt: 1 }]);
	await alarm(REPO);
	expect(await flagged()).toContain("/actions/runs/7000/attempts/1/jobs");
	expect(await gaveUp(fanout.index(env, REPO), REPO)).toEqual([]);

	// Retried each minute, and a daily pass that lists it again changes nothing about how long it has failed.
	vi.setSystemTime(Date.now() + GIVE_UP / 2);
	await enqueue(REPO, [{ kind: "run", id: 7000, attempt: 1 }]);
	await alarm(REPO);
	vi.setSystemTime(Date.now() + GIVE_UP / 2 - 1);
	await enqueue(REPO, [{ kind: "run", id: 7000, attempt: 1 }]);
	await alarm(REPO);
	expect(await flagged()).toContain("/jobs");
	expect(await pending(REPO)).toBe(true);

	vi.setSystemTime(Date.now() + RETRY);
	await alarm(REPO);
	expect(await flagged()).toBeNull();
	// Parked in the queue, where a Worker from before the give-up still holds releases on it, and never tried again.
	expect(await pending(REPO)).toBe(true);
	expect(await queue((reads) => reads.due())).toBeNull();
	expect(await gaveUp(fanout.index(env, REPO), REPO)).toEqual([
		expect.objectContaining({
			run: 7000,
			attempt: 1,
			workflow: "check",
			branch: "main",
			main: true,
			error: expect.stringMatching(/^GitHub GET \S+\/jobs\S*: 502$/),
		}),
	]);
	// Nothing asks GitHub for it again.
	const calls = jobCalls(7000);
	vi.setSystemTime(Date.now() + RETRY);
	await alarm(REPO);
	expect(jobCalls(7000)).toBe(calls);

	// A check suite finishing on its commit, with GitHub reporting it as it was, reads nothing and restarts no day.
	github.down = null;
	await deliver("check_suite", { action: "completed", check_suite: github.suite(HEAD) });
	await alarm(REPO);
	expect(jobCalls(7000)).toBe(calls);
	expect(await flagged()).toBeNull();
	// Once GitHub reports it changed, it is read afresh, and its read at last clears the listing.
	Object.assign(repo.runs[0] as FakeRun, { updated: new Date(Date.now() + 1000).toISOString() });
	await deliver("check_suite", { action: "completed", check_suite: github.suite(HEAD) });
	await alarm(REPO);
	expect(await gaveUp(fanout.index(env, REPO), REPO)).toEqual([]);
	expect(await pending(REPO)).toBe(false);
	expect(await viewsOf(REPO).prepare("SELECT id FROM runs").first()).toEqual({ id: 7000 });
});

test("a run read that fails for under a day keeps the repository flagged, and one that fails then succeeds restarts no clock", async () => {
	const repo = github.repos.get(REPO);
	if (!repo) throw new Error("no repo");
	repo.runs.push(run(7050));
	github.down = "/actions/runs/7050/attempts/1/jobs";
	await enqueue(REPO, [{ kind: "run", id: 7050, attempt: 1 }]);
	await alarm(REPO);
	vi.setSystemTime(Date.now() + GIVE_UP - 1);
	await alarm(REPO);
	expect(await flagged()).toContain("/jobs");
	// It succeeds, then fails again a day on: that is a new first failure, not a continuation.
	github.down = null;
	vi.setSystemTime(Date.now() + RETRY);
	await alarm(REPO);
	expect(await flagged()).toBeNull();
	github.down = "/actions/runs/7050/attempts/1/jobs";
	vi.setSystemTime(Date.now() + GIVE_UP);
	await enqueue(REPO, [{ kind: "run", id: 7050, attempt: 1 }]);
	await alarm(REPO);
	expect(await flagged()).toContain("/jobs");
	expect(await gaveUp(fanout.index(env, REPO), REPO)).toEqual([]);
});

test("the daily pass leaves a given-up attempt alone while GitHub reports it unchanged, and reads it once it completes", async () => {
	const repo = github.repos.get(REPO);
	if (!repo) throw new Error("no repo");
	const running: FakeRun = {
		...run(7100),
		status: "in_progress",
		conclusion: null,
		updated: new Date(NOW).toISOString(),
	};
	repo.runs.push(running);
	github.down = "/actions/runs/7100/attempts/1/jobs";
	await enqueue(REPO, [{ kind: "run", id: 7100, attempt: 1 }]);
	await alarm(REPO);
	vi.setSystemTime(Date.now() + GIVE_UP);
	await alarm(REPO);
	expect(await gaveUp(fanout.index(env, REPO), REPO)).toHaveLength(1);
	// GitHub answers its jobs again, but reports the attempt just as it was.
	github.down = null;
	const calls = () => github.log.filter((call) => call.path.endsWith("/actions/runs/7100/attempts/1")).length;
	const before = calls();
	await enqueue(REPO, [{ kind: "reconcile", day: "2030-03-05" }]);
	await alarm(REPO);
	expect(calls()).toBe(before);
	expect(await pending(REPO)).toBe(false);

	// Once it completes the next day's pass reads it, and the listing clears.
	Object.assign(running, { status: "completed", conclusion: "success", updated: new Date(Date.now()).toISOString() });
	await enqueue(REPO, [{ kind: "reconcile", day: "2030-03-06" }]);
	await alarm(REPO);
	expect(await gaveUp(fanout.index(env, REPO), REPO)).toEqual([]);
	expect(await viewsOf(REPO).prepare("SELECT id FROM runs").first()).toEqual({ id: 7100 });
});

/** Runs `op` on repository `REPO`'s run-read queue, then wakes its alarm, as a maintainer's tap does. */
const queue = <T>(op: (reads: Reads) => T) =>
	runInDurableObject(repository(REPO), async (_, state) => {
		const done = op(new Reads(state.storage));
		await state.storage.put("due:runs", Date.now());
		await state.storage.setAlarm(Date.now());
		return done;
	});

test("an attempt GitHub cannot answer for is given up with what the run that named it said, else with nothing known", async () => {
	const repo = github.repos.get(REPO);
	if (!repo) throw new Error("no repo");
	repo.runs.push(run(7200), { ...run(7201), branch: "main", event: "schedule" });
	github.down = "/actions/runs/72";
	await enqueue(REPO, [
		{ kind: "run", id: 7200, attempt: 1 },
		{
			kind: "run",
			id: 7201,
			attempt: 1,
			known: { branch: "main", workflow: "check", seen: { status: "completed", conclusion: "success", updated: "u" } },
		},
	]);
	await alarm(REPO);
	expect(await flagged()).toContain("/actions/runs/72");
	vi.setSystemTime(Date.now() + GIVE_UP);
	await alarm(REPO);
	expect(await flagged()).toBeNull();
	expect(await gaveUp(fanout.index(env, REPO), REPO)).toMatchObject([
		{ run: 7201, branch: "main", main: true },
		{ run: 7200, branch: "", main: false },
	]);
	// Only the one known to be on the default branch holds a release.
	expect(await queue((reads) => reads.holding(REPO).map((u) => u.run))).toEqual([7201]);
	// GitHub answers again, and the daily pass reads each, as it reports them changed.
	github.down = null;
	await enqueue(REPO, [{ kind: "reconcile", day: "2030-03-06" }]);
	await alarm(REPO);
	expect(await gaveUp(fanout.index(env, REPO), REPO)).toEqual([]);
});

test("a give-up stored as holding for its branch alone stops holding once its run is indexed as no nightly", async () => {
	const repo = github.repos.get(REPO);
	if (!repo) throw new Error("no repo");
	repo.runs.push({ ...run(7210), branch: "main", event: "push" });
	await enqueue(REPO, [{ kind: "run", id: 7210, attempt: 1 }]);
	await alarm(REPO);
	// As a Worker from before the trigger was kept gave both up: a later attempt of the indexed push, and an unread run.
	await runInDurableObject(repository(REPO), (_, state) => {
		for (const [run, attempt] of [
			[7210, 2],
			[7211, 1],
		])
			state.storage.sql.exec(
				`INSERT INTO run_unread (run_id, attempt, branch, workflow, main, error, given_up_at, updated_at)
				VALUES (?, ?, 'main', 'check', 1, 'GitHub failed: 502', ?, 'u')`,
				run,
				attempt,
				Date.now(),
			);
	});
	expect(await queue((reads) => reads.holding(REPO).map((u) => u.run))).toEqual([7211]);
	// The page lists both, and judges what holds as the release gate does.
	const listed = await gaveUp(fanout.index(env, REPO), REPO);
	expect(listed.map((u) => [u.run, u.holds]).sort()).toEqual([
		[7210, false],
		[7211, true],
	]);
});

test("a retry of a given-up attempt that fails again is given up at once, and a cleared one stays quiet until GitHub reports it changed", async () => {
	const repo = github.repos.get(REPO);
	if (!repo) throw new Error("no repo");
	const failing: FakeRun = { ...run(7300), branch: "main", updated: new Date(NOW).toISOString() };
	repo.runs.push(failing);
	github.down = "/actions/runs/7300/attempts/1/jobs";
	await enqueue(REPO, [{ kind: "run", id: 7300, attempt: 1 }]);
	await alarm(REPO);
	vi.setSystemTime(Date.now() + GIVE_UP);
	await alarm(REPO);
	expect(await gaveUp(fanout.index(env, REPO), REPO)).toHaveLength(1);

	// Still failing, a retry does not flag the repository for another day.
	expect(await queue((reads) => reads.retry(7300, 1))).toBe(true);
	await alarm(REPO);
	expect(await flagged()).toBeNull();
	expect(await gaveUp(fanout.index(env, REPO), REPO)).toHaveLength(1);

	// Retried and then cleared before it ran: nothing of it is left to read or to hold.
	expect(await queue((reads) => reads.retry(7300, 1))).toBe(true);
	expect(await queue((reads) => reads.clear(7300, 1))).toBe(true);
	expect(await queue((reads) => reads.clear(7300, 1))).toBe(false);
	expect(await pending(REPO)).toBe(false);
	expect(await queue((reads) => reads.holding(REPO))).toEqual([]);
	expect(await gaveUp(fanout.index(env, REPO), REPO)).toEqual([]);
	github.down = null;
	const calls = () => github.log.filter((call) => call.path.endsWith("/actions/runs/7300/attempts/1")).length;
	const before = calls();
	await enqueue(REPO, [{ kind: "reconcile", day: "2030-03-05" }]);
	await alarm(REPO);
	expect(calls()).toBe(before);

	// Once GitHub reports it changed, it is read, and if that fails a day on, it holds again.
	Object.assign(failing, { updated: new Date(Date.now() + 1000).toISOString() });
	await enqueue(REPO, [{ kind: "reconcile", day: "2030-03-06" }]);
	await alarm(REPO);
	expect(await viewsOf(REPO).prepare("SELECT id FROM runs").first()).toEqual({ id: 7300 });
	expect(await queue((reads) => reads.given().size)).toBe(0);
});

test.each([
	["running", { status: "in_progress", conclusion: null }],
	["awaiting approval", { status: "completed", conclusion: "action_required" }],
] as const)(
	"a given-up attempt that was %s and left the listing is asked for by the daily pass, and read once it finishes",
	async (_, before) => {
		const repo = github.repos.get(REPO);
		if (!repo) throw new Error("no repo");
		const running: FakeRun = { ...run(7400), ...before, updated: new Date(NOW).toISOString() };
		repo.runs.push(running);
		github.down = "/actions/runs/7400/attempts/1/jobs";
		await enqueue(REPO, [{ kind: "run", id: 7400, attempt: 1 }]);
		await alarm(REPO);
		vi.setSystemTime(Date.now() + GIVE_UP);
		await alarm(REPO);
		expect(await gaveUp(fanout.index(env, REPO), REPO)).toHaveLength(1);
		// Off the default branch it holds nothing, so nothing of it stays queued.
		expect(await pending(REPO)).toBe(false);

		// Days on, past what the listing covers, GitHub finishes it and its webhook is missed.
		github.down = null;
		vi.setSystemTime(Date.now() + 5 * GIVE_UP);
		Object.assign(running, { status: "completed", conclusion: "success", updated: new Date(Date.now()).toISOString() });
		await enqueue(REPO, [{ kind: "reconcile", day: "2030-03-10" }]);
		await alarm(REPO);
		expect(await gaveUp(fanout.index(env, REPO), REPO)).toEqual([]);
		expect(await viewsOf(REPO).prepare("SELECT id FROM runs").first()).toEqual({ id: 7400 });
	},
);

/** A feature-branch run finished a moment ago, as the clock stands. */
const fresh = (id: number, extra: Partial<FakeRun> = {}): FakeRun => ({
	...run(id),
	started: new Date(Date.now()).toISOString(),
	...extra,
});

test("an attempt whose metadata then fails is given up with what an earlier failure learnt of it, and a repository-wide failure is not", async () => {
	const repo = github.repos.get(REPO);
	if (!repo) throw new Error("no repo");
	repo.runs.push(run(7500));
	github.down = "/actions/runs/7500/attempts/1/jobs";
	await enqueue(REPO, [{ kind: "run", id: 7500, attempt: 1 }]);
	await alarm(REPO);
	// Its own request, for a day, after jobs failed first: the branch it learnt then is kept.
	github.down = "/actions/runs/7500/attempts/1";
	vi.setSystemTime(Date.now() + GIVE_UP);
	await alarm(REPO);
	expect(await gaveUp(fanout.index(env, REPO), REPO)).toMatchObject([{ run: 7500, branch: "feature", main: false }]);
	expect(await pending(REPO)).toBe(false);

	// A repository-wide failure, as the token failing to mint, is every read's, and is never given up.
	repo.runs.push(run(7501));
	github.down = "/actions/runs/7501/attempts/1/jobs";
	await enqueue(REPO, [{ kind: "run", id: 7501, attempt: 1 }]);
	await alarm(REPO);
	github.down = null;
	github.installations.get(INSTALLATION)?.repositories.delete(REPO);
	await env.DB.prepare("UPDATE installations SET token_expires_at = 0").run();
	vi.setSystemTime(Date.now() + GIVE_UP);
	await alarm(REPO);
	expect(await gaveUp(fanout.index(env, REPO), REPO)).toHaveLength(1);
	expect(await pending(REPO)).toBe(true);
});

test.each(["fails", "times out"] as const)(
	"a probe of one given-up attempt that %s leaves only it for a later pass, and the others the daily pass found are read",
	async (how) => {
		const repo = github.repos.get(REPO);
		if (!repo) throw new Error("no repo");
		const running: FakeRun = {
			...run(7600),
			status: "in_progress",
			conclusion: null,
			updated: new Date(NOW).toISOString(),
		};
		repo.runs.push(running);
		github.down = "/actions/runs/7600/attempts/1/jobs";
		await enqueue(REPO, [{ kind: "run", id: 7600, attempt: 1 }]);
		await alarm(REPO);
		vi.setSystemTime(Date.now() + GIVE_UP);
		await alarm(REPO);
		expect(await gaveUp(fanout.index(env, REPO), REPO)).toHaveLength(1);

		vi.setSystemTime(Date.now() + 5 * GIVE_UP);
		repo.runs.push(fresh(7601));
		const answering = vi.mocked(fetch).getMockImplementation();
		if (how === "fails") github.down = "/actions/runs/7600/attempts/1";
		else
			vi.mocked(fetch).mockImplementation(async (input, init) => {
				if (new Request(input, init).url.endsWith("/actions/runs/7600/attempts/1"))
					throw new DOMException("The operation timed out", "TimeoutError");
				return (await answering?.(input, init)) as Response;
			});
		await enqueue(REPO, [{ kind: "reconcile", day: "2030-03-10" }]);
		await alarm(REPO);
		expect(await flagged()).toBeNull();
		expect(await viewsOf(REPO).prepare("SELECT id FROM runs").all()).toMatchObject({ results: [{ id: 7601 }] });
		expect(await gaveUp(fanout.index(env, REPO), REPO)).toHaveLength(1);
	},
);

test("a retry cleared while its read is under way records no failure", async () => {
	const repo = github.repos.get(REPO);
	if (!repo) throw new Error("no repo");
	repo.runs.push({ ...run(7700), branch: "main", event: "schedule" });
	github.down = "/actions/runs/7700/attempts/1/jobs";
	await enqueue(REPO, [{ kind: "run", id: 7700, attempt: 1 }]);
	await alarm(REPO);
	vi.setSystemTime(Date.now() + GIVE_UP);
	await alarm(REPO);
	expect(await queue((reads) => reads.holding(REPO))).toHaveLength(1);
	expect(await queue((reads) => reads.retry(7700, 1))).toBe(true);
	// Cleared once GitHub has the retry's jobs request, which then fails as every one has.
	github.beforeRequest = async (_, path) => {
		if (!path.endsWith("/actions/runs/7700/attempts/1/jobs")) return false;
		await queue((reads) => reads.clear(7700, 1));
		return true;
	};
	await runDurableObjectAlarm(repository(REPO));
	expect(github.beforeRequest).toBeNull();
	expect(await flagged()).toBeNull();
	expect(await pending(REPO)).toBe(false);
	expect(await queue((reads) => reads.holding(REPO))).toEqual([]);
});

/**
 * The statements a Worker from before this change ran on `run_reads`, as of cc27a09's src/runs.ts and the schema of
 * src/store.ts then: what it must still see of a default-branch attempt given up on, through a rollback or the mixed
 * versions of a deploy, since its release gate reads only this table.
 */
const OLD = {
	table: `CREATE TABLE IF NOT EXISTS run_reads (
		seq INTEGER PRIMARY KEY AUTOINCREMENT,
		key TEXT NOT NULL UNIQUE,
		read TEXT NOT NULL,
		version INTEGER NOT NULL DEFAULT 0,
		due INTEGER NOT NULL
	)`,
	pending: "SELECT 1 FROM run_reads LIMIT 1",
	due: "SELECT min(due) AS due FROM run_reads",
	next: "SELECT * FROM run_reads WHERE seq > ? AND seq <= ? AND due <= ? ORDER BY seq LIMIT 1",
	keep: `INSERT INTO run_reads (key, read, due) VALUES (?1, ?2, 0)
		ON CONFLICT (key) DO UPDATE SET read = ?2, version = version + 1`,
	adopt: "INSERT INTO run_reads (key, read, version, due) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO NOTHING",
};

test("a queue from before the give-up gains its columns, and a default-branch attempt given up stays held for the code before it", async () => {
	const repo = github.repos.get(REPO);
	if (!repo) throw new Error("no repo");
	// A queue as it was, with a read waiting, opened by this version.
	await runInDurableObject(repository(REPO), async (_, state) => {
		state.storage.sql.exec("DROP TABLE run_reads");
		state.storage.sql.exec(OLD.table);
		state.storage.sql.exec(OLD.adopt, "run:1:1", '{"kind":"run","id":1,"attempt":1}', 0, 0);
		store.open(state.storage);
		const columns = state.storage.sql
			.exec<{ name: string }>("PRAGMA table_info(run_reads)")
			.toArray()
			.map((c) => c.name);
		expect(columns).toEqual(expect.arrayContaining(["failed_at", "parked", "known"]));
		expect(state.storage.sql.exec("SELECT key, parked, failed_at FROM run_reads").toArray()).toEqual([
			{ key: "run:1:1", parked: 0, failed_at: null },
		]);
		state.storage.sql.exec("DELETE FROM run_reads");
	});

	// An attempt on the default branch and one off it, each given up.
	repo.runs.push({ ...run(7800), branch: "main", event: "schedule" }, run(7801));
	github.down = "/attempts/1/jobs";
	await enqueue(REPO, [
		{ kind: "run", id: 7800, attempt: 1 },
		{ kind: "run", id: 7801, attempt: 1 },
	]);
	await alarm(REPO);
	vi.setSystemTime(Date.now() + GIVE_UP);
	await alarm(REPO);
	expect(await gaveUp(fanout.index(env, REPO), REPO)).toHaveLength(2);

	await runInDurableObject(repository(REPO), (_, state) => {
		const sql = state.storage.sql;
		// Held: the old release gate sees the default-branch attempt, and only it.
		expect(sql.exec(OLD.pending).toArray()).toHaveLength(1);
		expect(sql.exec<{ key: string }>("SELECT key FROM run_reads").toArray()).toEqual([{ key: "run:7800:1" }]);
		// Never hurried: it tries nothing for a year, and its alarm is a time it can schedule.
		const later = Date.now() + 2 * RETRY;
		expect(sql.exec(OLD.next, 0, 1e9, later).toArray()).toEqual([]);
		const { due } = sql.exec<{ due: number }>(OLD.due).one();
		expect(due).toBeGreaterThan(Date.now() + 300 * 24 * 60 * 60 * 1000);
		// Enqueued again by the code before it, the read keeps its place and its wait.
		sql.exec(OLD.keep, "run:7800:1", '{"kind":"run","id":7800,"attempt":1}');
		expect(sql.exec<{ due: number }>(OLD.due).one().due).toBe(due);
		// What it hands over is kept beside it.
		sql.exec(OLD.adopt, "run:7800:1", "{}", 0, 0);
		expect(sql.exec(OLD.pending).toArray()).toHaveLength(1);
	});
});

test("a failure that is not GitHub's on the attempt's own requests is never given up, a refusal included", async () => {
	const repo = github.repos.get(REPO);
	if (!repo) throw new Error("no repo");
	repo.runs.push(run(7850));
	github.down = "/actions/runs/7850/attempts/1/jobs";
	github.downStatus = 422;
	await enqueue(REPO, [{ kind: "run", id: 7850, attempt: 1 }]);
	await alarm(REPO);
	vi.setSystemTime(Date.now() + 3 * GIVE_UP);
	await alarm(REPO);
	expect(await flagged()).toContain("/jobs");
	expect(await pending(REPO)).toBe(true);
	expect(await gaveUp(fanout.index(env, REPO), REPO)).toEqual([]);
	// Three days of refusals start no day of failures: the first server error after them is only the first.
	github.downStatus = 502;
	vi.setSystemTime(Date.now() + RETRY);
	await alarm(REPO);
	expect(await flagged()).toContain("/jobs");
	expect(await pending(REPO)).toBe(true);
	expect(await gaveUp(fanout.index(env, REPO), REPO)).toEqual([]);
});

test("a retry keeps what was learnt of the attempt, and is given up with it when its own request then fails", async () => {
	const repo = github.repos.get(REPO);
	if (!repo) throw new Error("no repo");
	repo.runs.push(run(7900));
	github.down = "/actions/runs/7900/attempts/1/jobs";
	await enqueue(REPO, [{ kind: "run", id: 7900, attempt: 1 }]);
	await alarm(REPO);
	vi.setSystemTime(Date.now() + GIVE_UP);
	await alarm(REPO);
	expect(await gaveUp(fanout.index(env, REPO), REPO)).toMatchObject([{ branch: "feature", main: false }]);
	expect(await pending(REPO)).toBe(false);

	// The attempt's own request fails on the retry, which learns nothing.
	github.down = "/actions/runs/7900/attempts/1";
	expect(await queue((reads) => reads.retry(7900, 1))).toBe(true);
	await alarm(REPO);
	expect(await flagged()).toBeNull();
	expect(await pending(REPO)).toBe(false);
	expect(await gaveUp(fanout.index(env, REPO), REPO)).toMatchObject([{ branch: "feature", workflow: "check" }]);
});

test("a given-up attempt is held as of the default branch now", async () => {
	const repo = github.repos.get(REPO);
	if (!repo) throw new Error("no repo");
	repo.runs.push({ ...run(7910), branch: "next", event: "schedule" });
	github.down = "/actions/runs/7910/attempts/1/jobs";
	await enqueue(REPO, [{ kind: "run", id: 7910, attempt: 1 }]);
	await alarm(REPO);
	// The branch becomes the default before the day is up.
	await setDefaultBranch(REPO, "next");
	vi.setSystemTime(Date.now() + GIVE_UP);
	await alarm(REPO);
	expect(await gaveUp(fanout.index(env, REPO), REPO)).toMatchObject([{ branch: "next", main: true }]);
	expect(await pending(REPO)).toBe(true);
});

test("a parked attempt that code from before the give-up enqueued is read again", async () => {
	const repo = github.repos.get(REPO);
	if (!repo) throw new Error("no repo");
	repo.runs.push({ ...run(7920), branch: "main", event: "schedule" });
	github.down = "/actions/runs/7920/attempts/1/jobs";
	await enqueue(REPO, [{ kind: "run", id: 7920, attempt: 1 }]);
	await alarm(REPO);
	vi.setSystemTime(Date.now() + GIVE_UP);
	await alarm(REPO);
	expect(await queue((reads) => reads.holding(REPO))).toHaveLength(1);
	expect(await queue((reads) => reads.due())).toBeNull();

	// The code before it takes the run's webhook, which bumps the version and leaves the row parked, a year out.
	await runInDurableObject(repository(REPO), async (_, state) => {
		state.storage.sql.exec(OLD.keep, "run:7920:1", '{"kind":"run","id":7920,"attempt":1}');
		await state.storage.put("due:runs", Date.now());
		await state.storage.setAlarm(Date.now());
	});
	github.down = null;
	await alarm(REPO);
	expect(await gaveUp(fanout.index(env, REPO), REPO)).toEqual([]);
	expect(await pending(REPO)).toBe(false);
	expect(await viewsOf(REPO).prepare("SELECT id FROM runs").first()).toEqual({ id: 7920 });
});

test("a reader that cannot be made after Clear cancelled the retry records no failure", async () => {
	const repo = github.repos.get(REPO);
	if (!repo) throw new Error("no repo");
	repo.runs.push({ ...run(7930), branch: "main" });
	github.down = "/actions/runs/7930/attempts/1/jobs";
	await enqueue(REPO, [{ kind: "run", id: 7930, attempt: 1 }]);
	await alarm(REPO);
	vi.setSystemTime(Date.now() + GIVE_UP);
	await alarm(REPO);
	expect(await queue((reads) => reads.retry(7930, 1))).toBe(true);
	// Its installation token is asked for anew, which fails, as Clear lands.
	github.down = null;
	github.installations.get(INSTALLATION)?.repositories.delete(REPO);
	await env.DB.prepare("UPDATE installations SET token_expires_at = 0").run();
	github.beforeRequest = async (_, path) => {
		if (!path.includes("/access_tokens")) return false;
		await queue((reads) => reads.clear(7930, 1));
		return true;
	};
	await runDurableObjectAlarm(repository(REPO));
	expect(github.beforeRequest).toBeNull();
	expect(await flagged()).toBeNull();
	expect(await pending(REPO)).toBe(false);
});

test("a failure of another attempt's request or of storage is no failure of this attempt's own, however long it lasts", async () => {
	const repo = github.repos.get(REPO);
	if (!repo) throw new Error("no repo");
	const created = new Date(NOW - 5 * 60_000).toISOString();
	const artifacts = [{ id: 9001, name: "kixel-metrics", created, zip: await zip({ "metrics.json": "{}" }) }];
	repo.runs.push({ ...run(7950), artifacts });
	// Its own requests are answered, and its next attempt's is not.
	github.down = "/actions/runs/7950/attempts/2";
	await enqueue(REPO, [{ kind: "run", id: 7950, attempt: 1 }]);
	await alarm(REPO);
	vi.setSystemTime(Date.now() + 3 * GIVE_UP);
	await alarm(REPO);
	expect(await flagged()).toContain("/attempts/2");
	expect(await gaveUp(fanout.index(env, REPO), REPO)).toEqual([]);

	// And the archive's storage is down instead.
	github.down = null;
	github.storageDown = true;
	vi.setSystemTime(Date.now() + RETRY);
	await alarm(REPO);
	vi.setSystemTime(Date.now() + 3 * GIVE_UP);
	await alarm(REPO);
	expect(await flagged()).toContain("storage");
	expect(await gaveUp(fanout.index(env, REPO), REPO)).toEqual([]);
	expect(await pending(REPO)).toBe(true);
});

test("a read GitHub answers with a server error forever is tried at growing gaps and given up a day on, whatever else fails or enqueues it meanwhile", async () => {
	const repo = github.repos.get(REPO);
	if (!repo) throw new Error("no repo");
	repo.runs.push(run(7960));
	github.down = "/actions/runs/7960/attempts/1/jobs";
	const start = Date.now();
	await enqueue(REPO, [{ kind: "run", id: 7960, attempt: 1 }]);
	await alarm(REPO);
	const tried = [start];
	for (let i = 0; ; i++) {
		const next = await queue((reads) => reads.due());
		if (next === null) break;
		if (i > 100) throw new Error("never given up");
		vi.setSystemTime(next);
		// A refusal for another reason, as a rate limit, neither ends nor restarts its day, and nor does a webhook.
		github.downStatus = i === 3 ? 422 : 502;
		await enqueue(REPO, [{ kind: "run", id: 7960, attempt: 1 }]);
		const calls = jobCalls(7960);
		await alarm(REPO);
		expect(jobCalls(7960)).toBeGreaterThan(calls);
		tried.push(next);
	}
	expect(await gaveUp(fanout.index(env, REPO), REPO)).toMatchObject([{ run: 7960, at: start + GIVE_UP }]);
	expect(tried.at(-1)).toBe(start + GIVE_UP);
	const gaps = tried.slice(1).map((at, i) => at - (tried[i] as number));
	expect(gaps.slice(0, 3)).toEqual([RETRY, RETRY, 2 * RETRY]);
	// Each wait no shorter than the last, up to the cap, but for the last, cut short at the day's end.
	for (let i = 1; i < gaps.length - 1; i++) expect(gaps[i]).toBeGreaterThanOrEqual(gaps[i - 1] as number);
	expect(Math.max(...gaps)).toBe(BACKOFF);
	expect(tried.length).toBeLessThan(35);
});

test("a server error after a day of other failures starts a new day, and an enqueue cuts a backed-off wait to a minute", async () => {
	const repo = github.repos.get(REPO);
	if (!repo) throw new Error("no repo");
	repo.runs.push(run(7970));
	github.down = "/actions/runs/7970/attempts/1/jobs";
	await enqueue(REPO, [{ kind: "run", id: 7970, attempt: 1 }]);
	await alarm(REPO);
	// GitHub refuses for another reason through the day's end, then fails on the attempt once more.
	github.downStatus = 422;
	for (let next = await queue((reads) => reads.due()); next !== null && next <= NOW + GIVE_UP; ) {
		vi.setSystemTime(next);
		await alarm(REPO);
		next = await queue((reads) => reads.due());
	}
	github.downStatus = 502;
	vi.setSystemTime(Date.now() + RETRY);
	await alarm(REPO);
	expect(await gaveUp(fanout.index(env, REPO), REPO)).toEqual([]);

	// Backed off for an hour, a completion that enqueues it again has it read a minute on.
	vi.setSystemTime(Date.now() + 2 * BACKOFF);
	await alarm(REPO);
	expect((await queue((reads) => reads.due())) ?? 0).toBe(Date.now() + BACKOFF);
	await enqueue(REPO, [{ kind: "run", id: 7970, attempt: 1 }]);
	expect(await queue((reads) => reads.due())).toBe(Date.now() + RETRY);
});

test("a read given up on its attempt's request uses the latest of what it was told of the attempt, and a run only indexed is told by its row", async () => {
	const repo = github.repos.get(REPO);
	if (!repo) throw new Error("no repo");
	repo.runs.push({ ...run(7970), branch: "main", event: "schedule", status: "in_progress", conclusion: null });
	// Its jobs fail while it runs, which is what that failure learnt of it.
	github.down = "/actions/runs/7970/attempts/1/jobs";
	await enqueue(REPO, [{ kind: "run", id: 7970, attempt: 1 }]);
	await alarm(REPO);
	// Then the listing says it completed, and its own request fails: the later state is the one kept.
	github.down = "/actions/runs/7970/attempts/1";
	const known = {
		branch: "main",
		workflow: "check",
		seen: { status: "completed", conclusion: "success", updated: "z" },
	};
	await enqueue(REPO, [{ kind: "run", id: 7970, attempt: 1, known }]);
	vi.setSystemTime(Date.now() + GIVE_UP);
	await alarm(REPO);
	expect(await queue((reads) => reads.given().get("7970:1"))).toEqual(known.seen);
	expect(await queue((reads) => reads.holding(REPO).map((u) => u.run))).toEqual([7970]);

	// A run indexed while it ran, which has left the listing, is read again with the branch its row holds.
	github.down = null;
	repo.runs.push({ ...run(7971), event: "push", branch: "main", status: "in_progress", conclusion: null });
	await enqueue(REPO, [{ kind: "run", id: 7971, attempt: 1 }]);
	await alarm(REPO);
	expect(await viewsOf(REPO).prepare("SELECT id FROM runs WHERE id = 7971").first()).toEqual({ id: 7971 });
	github.down = "/actions/runs/7971/attempts/1";
	vi.setSystemTime(Date.now() + 5 * GIVE_UP);
	await enqueue(REPO, [{ kind: "reconcile", day: "2030-03-12" }]);
	await alarm(REPO);
	vi.setSystemTime(Date.now() + GIVE_UP);
	await alarm(REPO);
	expect(await gaveUp(fanout.index(env, REPO), REPO)).toMatchObject([
		{ run: 7971, branch: "main", main: false },
		{ run: 7970, main: true },
	]);
});

test("a fork's pull request run on a branch named main, indexed while it ran, is no default-branch attempt when given up", async () => {
	const repo = github.repos.get(REPO);
	if (!repo) throw new Error("no repo");
	repo.runs.push({ ...run(7980), branch: "main", fork: "mallory", status: "in_progress", conclusion: null });
	await enqueue(REPO, [{ kind: "run", id: 7980, attempt: 1 }]);
	await alarm(REPO);
	expect(await viewsOf(REPO).prepare("SELECT id FROM runs WHERE id = 7980").first()).toEqual({ id: 7980 });
	// Past the listing, found only by its row, and GitHub cannot answer for it for a day.
	github.down = "/actions/runs/7980/attempts/1";
	vi.setSystemTime(Date.now() + 5 * GIVE_UP);
	await enqueue(REPO, [{ kind: "reconcile", day: "2030-03-13" }]);
	await alarm(REPO);
	vi.setSystemTime(Date.now() + GIVE_UP);
	await alarm(REPO);
	expect(await gaveUp(fanout.index(env, REPO), REPO)).toMatchObject([{ run: 7980, main: false }]);
	expect(await queue((reads) => reads.holding(REPO))).toEqual([]);
	expect(await pending(REPO)).toBe(false);
});
