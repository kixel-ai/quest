import { applyD1Migrations, env, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import * as auth from "../src/auth";
import * as fanout from "../src/fanout";
import { RELEASE } from "../src/release";
import { RETRY } from "../src/repository";
import { GIVE_UP, gaveUp } from "../src/runs";
import { Browser } from "./browser";
import { FakeGitHub, type FakePull, type FakeRun } from "./fake-github";
import { expectRebuilt, resetRaw, viewsOf } from "./raw";
import { alarm, drain, drainQueues, elapse, enqueue, setDefaultBranch } from "./runs";

const REPO = 710;
const INSTALLATION = 71;
const BASE = "main";
let github: FakeGitHub;
let deliveries = 0;

const TREE = {
	"README.md": "# Example\n",
	".github/workflows/check.yml": "on:\n  schedule:\n    - cron: '0 0 * * *'\n",
	"quest/README.md": "# Example\n\n## Goal\n\nShip it.\n",
	"quest/m0/README.md": "# m0\n\n## Goal\n\nFirst.\n",
	"src/relay.rs": "fn relay() {}\n",
	"RISK.md":
		"# Risk\n\n## Releases\n\n- `release-plz-*` - release-plz opens each release from one\n- `main` - release by promotion\n",
};

const installation = { id: INSTALLATION, account: { login: "moq-dev" } };
const repository = { id: REPO, name: "example", owner: { login: "moq-dev" } };

async function deliver(event: string, payload: object): Promise<void> {
	const body = JSON.stringify({ installation, repository, sender: { login: "alice" }, ...payload });
	const res = await SELF.fetch("https://kixel.quest/github/webhook", {
		method: "POST",
		body,
		headers: {
			"Content-Type": "application/json",
			"X-GitHub-Event": event,
			"X-GitHub-Delivery": `release-${++deliveries}`,
			"X-Hub-Signature-256": await github.sign(body),
		},
	});
	expect(res.status).toBe(200);
}

const object = () => env.REPOSITORY.get(env.REPOSITORY.idFromName(String(REPO)));

/** Runs the repository's alarm, then the queue's passes until it asks for no other. */
async function settle(): Promise<void> {
	await alarm(REPO);
	await drainQueues(REPO);
}

function repo() {
	const found = github.repos.get(REPO);
	if (!found) throw new Error("no fake repository");
	return found;
}

/** The release check runs reported on `sha`, oldest first. */
function releaseRuns(sha: string) {
	return (repo().checks.get(sha) ?? []).filter((check) => check.name === RELEASE);
}

/** The latest release check on `sha`. */
function latest(sha: string) {
	return releaseRuns(sha).at(-1);
}

/** Opens pull request `number` from `head` with a commit of its own, as a person's or release-plz's. */
async function open(number: number, head: string, base = BASE): Promise<FakePull> {
	const sha = await github.commit(REPO, repo().commit, { [`notes/${number}.md`]: `${head}\n` });
	const pull = github.setPull(REPO, { number, head, sha, base });
	await deliver("pull_request", { action: "opened", pull_request: { number, base: { ref: base } } });
	await settle();
	return pull;
}

beforeAll(() => applyD1Migrations(env.DB, env.TEST_MIGRATIONS));

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"], now: new Date("2030-03-04T12:00:00Z") });
	github = new FakeGitHub();
	github.users.set("alice", 1);
	await github.useAppKey();
	vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => github.fetch(input, init));
	await object().remove(REPO, INSTALLATION);
	await env.DB.batch(
		["session_owners", "deliveries", "repositories", "installations", "sessions", "tokens", "people", "app"].map((t) =>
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
	await github.createRepo(REPO, "moq-dev", "example", TREE);
	repo().required = ["quest land", "ci", RELEASE];
	github.installations.set(INSTALLATION, { account: "moq-dev", repositories: new Set([REPO]), suspended: false });
	await deliver("installation", { action: "created" });
	await settle();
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

/** Reads a scheduled attempt through the same check-suite webhook as production. */
async function scheduled(id: number, fields: Partial<FakeRun> = {}): Promise<void> {
	repo().runs.push({
		id,
		sha: "f".repeat(40),
		event: "schedule",
		status: "completed",
		conclusion: "success",
		branch: BASE,
		started: new Date(Date.now()).toISOString(),
		...fields,
	});
	await deliver("check_suite", { action: "completed", check_suite: github.suite(github.runSha(id)) });
	await alarm(REPO);
}

function deliverScheduled(
	run: Pick<FakeRun, "id" | "sha" | "branch" | "conclusion" | "attempt" | "started">,
): Promise<void> {
	return deliver("workflow_run", {
		action: "completed",
		workflow_run: {
			id: run.id,
			name: "check",
			head_sha: run.sha,
			head_branch: run.branch ?? BASE,
			event: "schedule",
			status: "completed",
			conclusion: run.conclusion ?? "success",
			run_attempt: run.attempt ?? 1,
			updated_at: run.started ?? new Date(Date.now()).toISOString(),
		},
	});
}

test("release heads use the latest completed default-branch run of each scheduled workflow", async () => {
	expect(
		await fanout
			.index(env, REPO)
			.prepare("SELECT name FROM sqlite_master WHERE name IN ('filings', 'metric_judging')")
			.all(),
	).toMatchObject({ results: [] });
	repo().branches.set("release", repo().commit);
	const release = await open(50, "release-plz-one");
	const second = await open(51, "release-plz-two");
	const promotion = await open(52, "main", "release");
	const feature = await open(53, "batch-writes");
	const heads = [release.sha, second.sha, promotion.sha];
	for (const sha of heads) expect(latest(sha)).toMatchObject({ conclusion: "success" });

	await scheduled(701, { workflow: 1, name: "nightly", conclusion: "failure" });
	vi.setSystemTime(Date.now() + 60_000);
	// The same display name on another workflow, a green run on the release branch, and an in-progress nightly
	// cannot clear the earlier nightly failure.
	await scheduled(702, { workflow: 2, name: "nightly" });
	await scheduled(703, { workflow: 1, branch: "release" });
	await scheduled(704, { workflow: 1, status: "in_progress" });
	await scheduled(700, { workflow: 1, attempt: 2, earlier: [[]] });
	await scheduled(705, { workflow: 1, conclusion: "cancelled" });
	for (const sha of heads) {
		expect(latest(sha)).toMatchObject({ conclusion: "failure", output: { title: "A scheduled workflow failed" } });
		expect(latest(sha)?.output?.summary).toContain("/actions/runs/701/attempts/1");
	}
	expect(releaseRuns(feature.sha)).toHaveLength(1);
	expect(latest(feature.sha)).toMatchObject({ conclusion: "success" });
	await scheduled(706, { workflow: 1, name: "nightly after renaming" });
	for (const sha of heads) expect(latest(sha)).toMatchObject({ conclusion: "success" });
});

test("a failing workflow holds a release only while it still runs on a schedule", async () => {
	const pull = await open(50, "release-plz-1");
	github.down = "/actions/workflows/1";
	await scheduled(701, { conclusion: "failure" });
	expect(latest(pull.sha)).toMatchObject({ conclusion: "failure" });
	expect(latest(pull.sha)?.output?.summary).toContain("Could not verify");
	github.down = null;
	await object().sweep(Date.now());
	await drain(REPO);
	expect(latest(pull.sha)?.output?.summary).not.toContain("Could not verify");

	github.workflowStates.set(1, "disabled_manually");
	await object().sweep(Date.now());
	await drain(REPO);
	expect(latest(pull.sha)).toMatchObject({ conclusion: "success" });
	github.workflowStates.set(1, "active");
	await object().sweep(Date.now());
	await drain(REPO);
	expect(latest(pull.sha)).toMatchObject({ conclusion: "failure" });

	await github.push(REPO, { ".github/workflows/check.yml": "on: workflow_dispatch\n" });
	await deliver("push", { ref: "refs/heads/main" });
	await alarm(REPO);
	expect(latest(pull.sha)).toMatchObject({ conclusion: "success" });
});

test("a fork suite and its run retry leave every release check alone until a nightly on the same commit finishes", async () => {
	const heads = [(await open(50, "release-plz-1")).sha, (await open(51, "release-plz-2")).sha];
	const started = new Date(Date.now()).toISOString();
	const sha = "f".repeat(40);
	repo().runs.push(
		{ id: 700, suite: 100, sha, status: "completed", started, branch: BASE, fork: "fork" },
		{ id: 701, suite: 101, sha, status: "completed", started, branch: BASE, event: "schedule", conclusion: "failure" },
	);
	const before = heads.map((head) => releaseRuns(head));
	github.down = "/actions/runs/700/attempts/1/jobs";
	await deliver("check_suite", {
		action: "completed",
		check_suite: { id: 100, head_sha: sha, head_branch: null, app: { slug: "github-actions" } },
	});
	await alarm(REPO);
	expect(heads.map((head) => releaseRuns(head))).toEqual(before);
	expect(await viewsOf(REPO).prepare("SELECT id FROM runs").all()).toMatchObject({ results: [] });
	vi.setSystemTime(Date.now() + RETRY);
	await alarm(REPO);
	expect(heads.map((head) => releaseRuns(head))).toEqual(before);

	github.down = "/actions/runs/701/attempts/1/jobs";
	await deliverScheduled({ id: 701, sha, started, conclusion: "failure" });
	await alarm(REPO);
	for (const head of heads) expect(latest(head)).toMatchObject({ conclusion: null });
	github.down = null;
	vi.setSystemTime(Date.now() + RETRY);
	await alarm(REPO);
	for (const head of heads) {
		expect(latest(head)).toMatchObject({ conclusion: "failure" });
		expect(latest(head)?.output?.summary).toContain("/actions/runs/701/attempts/1");
	}
});

test.each(["workflow_run", "check_suite"])(
	"an indexed nightly's failed rerun holds after a branch rename via %s",
	async (event) => {
		const { sha } = await open(50, "release-plz-1");
		await scheduled(701);
		expect(latest(sha)).toMatchObject({ conclusion: "success" });
		repo().branches.set(BASE, repo().commit);
		repo().defaultBranch = "trunk";
		await setDefaultBranch(REPO, "trunk");
		const nightly = repo().runs.find((run) => run.id === 701);
		if (!nightly) throw new Error("missing scheduled run");
		Object.assign(nightly, { attempt: 2, conclusion: "failure", earlier: [[]] });
		github.down = event === "workflow_run" ? "/actions/runs/701/attempts/2/jobs" : "/actions/runs";

		if (event === "workflow_run") await deliverScheduled(nightly);
		else await deliver("check_suite", { action: "completed", check_suite: github.suite(nightly.sha) });
		await alarm(REPO);
		expect(latest(sha)).toMatchObject({ conclusion: null });
		github.down = null;
		vi.setSystemTime(Date.now() + RETRY);
		await alarm(REPO);
		expect(latest(sha)).toMatchObject({ conclusion: "failure" });
		expect(latest(sha)?.output?.summary).toContain("/actions/runs/701/attempts/2");
	},
);

test("a push rerun's suite leaves release checks alone after a rename beside an indexed nightly", async () => {
	const { sha } = await open(50, "release-plz-1");
	const shared = "f".repeat(40);
	const started = new Date(Date.now()).toISOString();
	repo().runs.push(
		{ id: 700, suite: 100, sha: shared, started, branch: BASE, event: "push", status: "completed" },
		{ id: 701, suite: 101, sha: shared, started, branch: BASE, event: "schedule", status: "completed" },
	);
	for (const suite of [100, 101])
		await deliver("check_suite", {
			action: "completed",
			check_suite: { id: suite, head_sha: shared, head_branch: BASE, app: { slug: "github-actions" } },
		});
	await alarm(REPO);
	expect(latest(sha)).toMatchObject({ conclusion: "success" });
	repo().branches.set(BASE, repo().commit);
	repo().defaultBranch = "trunk";
	await setDefaultBranch(REPO, "trunk");
	const before = releaseRuns(sha);
	const push = repo().runs.find((run) => run.id === 700);
	if (!push) throw new Error("missing push run");
	Object.assign(push, { attempt: 2, earlier: [[]] });
	// Keeps the suite's read queued, so only its suite ID can rule it out.
	github.down = "/actions/runs";

	await deliver("check_suite", {
		action: "completed",
		check_suite: { id: 100, head_sha: shared, head_branch: BASE, app: { slug: "github-actions" } },
	});
	await alarm(REPO);
	expect(releaseRuns(sha)).toEqual(before);

	// The nightly's own suite, rerun on the same commit, still holds.
	await deliver("check_suite", {
		action: "completed",
		check_suite: { id: 101, head_sha: shared, head_branch: BASE, app: { slug: "github-actions" } },
	});
	await alarm(REPO);
	expect(latest(sha)).toMatchObject({ conclusion: null });
	github.down = null;
	vi.setSystemTime(Date.now() + RETRY);
	await alarm(REPO);
	expect(latest(sha)).toMatchObject({ conclusion: "success" });
});

test("a rerun job from a fork's default-named branch leaves release checks alone", async () => {
	const { sha } = await open(50, "release-plz-1");
	const fork = "e".repeat(40);
	repo().runs.push({ id: 720, sha: fork, branch: BASE, fork: "fork", attempt: 2, earlier: [[]], status: "completed" });
	const before = releaseRuns(sha);
	github.down = "/actions/runs/720";
	await deliver("workflow_job", {
		action: "completed",
		workflow_job: { run_id: 720, run_attempt: 2, head_sha: fork, head_branch: BASE },
	});
	await alarm(REPO);
	expect(releaseRuns(sha)).toEqual(before);
});

test("a rerun job holds releases once its run lookup names an unindexed nightly", async () => {
	const { sha } = await open(50, "release-plz-1");
	const shared = "f".repeat(40);
	repo().runs.push({
		id: 730,
		sha: shared,
		branch: BASE,
		event: "schedule",
		attempt: 2,
		earlier: [[]],
		status: "completed",
		conclusion: "failure",
	});
	// The run answers, but none of its attempts do.
	github.down = "/actions/runs/730/attempts";
	await deliver("workflow_job", {
		action: "completed",
		workflow_job: { run_id: 730, run_attempt: 2, head_sha: shared, head_branch: BASE },
	});
	await alarm(REPO);
	expect(latest(sha)).toMatchObject({ conclusion: null });
	github.down = null;
	vi.setSystemTime(Date.now() + RETRY);
	await alarm(REPO);
	expect(latest(sha)).toMatchObject({ conclusion: "failure" });
});

test("a scheduled completion already ingested by its suite cannot reopen a release hold", async () => {
	const { sha } = await open(50, "release-plz-1");
	await scheduled(701);
	const before = releaseRuns(sha);
	github.down = "/actions/runs/701/attempts/1/jobs";

	await deliverScheduled({ id: 701, sha: github.runSha(701) });
	await alarm(REPO);
	expect(releaseRuns(sha)).toEqual(before);
	const queued = await runInDurableObject(object(), (_, state) =>
		state.storage.sql.exec("SELECT 1 FROM run_reads WHERE key = 'run:701:1'").toArray(),
	);
	expect(queued).toEqual([]);
});

test("an unavailable rerun lookup reads only its own run from the shared-head search", async () => {
	const { sha } = await open(50, "release-plz-1");
	const shared = "f".repeat(40);
	const started = new Date(Date.now()).toISOString();
	repo().runs.push(
		{ id: 700, sha: shared, started, branch: BASE, event: "push", attempt: 2, earlier: [[]], status: "completed" },
		{ id: 701, sha: shared, started, branch: BASE, event: "schedule", status: "completed", conclusion: "failure" },
	);
	const fetch = github.fetch.bind(github);
	vi.spyOn(github, "fetch").mockImplementation(async (input, init) => {
		const { pathname } = new URL(input instanceof Request ? input.url : input);
		if (pathname.endsWith("/actions/runs/700")) return new Response("Run lookup unavailable", { status: 503 });
		return fetch(input, init);
	});
	await deliver("workflow_job", {
		action: "completed",
		workflow_job: { run_id: 700, run_attempt: 2, head_sha: shared, head_branch: BASE },
	});
	await alarm(REPO);
	expect(latest(sha)).toMatchObject({ conclusion: "success" });
	const runs = await viewsOf(REPO).prepare("SELECT id, attempt FROM runs ORDER BY id, attempt").all();
	expect(runs.results).toEqual([
		{ id: 700, attempt: 1 },
		{ id: 700, attempt: 2 },
	]);
});

test("an unknown retry stops holding releases as soon as GitHub identifies a non-scheduled run", async () => {
	const pull = await open(50, "release-plz-1");
	const started = new Date(Date.now()).toISOString();
	repo().runs.push({ id: 700, sha: repo().commit, event: "push", branch: BASE, status: "completed", started });
	github.down = "/actions/runs/700/attempts/1";
	await enqueue(REPO, [{ kind: "run", id: 700, attempt: 1 }]);
	await alarm(REPO);
	expect(latest(pull.sha)).toMatchObject({ conclusion: null });

	github.down = "/actions/runs/700/attempts/1/jobs";
	vi.setSystemTime(Date.now() + RETRY);
	await alarm(REPO);
	expect(latest(pull.sha)).toMatchObject({ conclusion: "success" });
	const before = releaseRuns(pull.sha);

	// A later failure on the attempt endpoint must retain the metadata the previous read learned.
	github.down = "/actions/runs/700/attempts/1";
	vi.setSystemTime(Date.now() + RETRY);
	await alarm(REPO);
	expect(releaseRuns(pull.sha)).toEqual(before);
});

test("a release waits for a run marked while its previous failure is being checked", async () => {
	await github.push(REPO, { ".github/workflows/second.yml": TREE[".github/workflows/check.yml"] });
	github.workflowFiles.set(2, ".github/workflows/second.yml");
	await scheduled(701, { conclusion: "failure" });
	const pull = await open(50, "release-plz-1");
	expect(latest(pull.sha)).toMatchObject({ conclusion: "failure" });
	const before = releaseRuns(pull.sha).length;
	github.workflowStates.set(1, "disabled_manually");

	const fetch = github.fetch.bind(github);
	const verifying = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	let checked = false;
	vi.spyOn(github, "fetch").mockImplementation(async (input, init) => {
		const path = new URL(input instanceof Request ? input.url : input).pathname;
		if (path.endsWith("/actions/workflows/1")) {
			checked = true;
			verifying.resolve();
			await resume.promise;
		}
		return fetch(input, init);
	});
	await deliver("push", { ref: "refs/heads/main" });
	const assessing = elapse(object()).finally(verifying.resolve);
	try {
		await verifying.promise;
		expect(checked).toBe(true);
		repo().runs.push({
			id: 702,
			sha: "e".repeat(40),
			workflow: 2,
			event: "schedule",
			status: "completed",
			conclusion: "failure",
			branch: BASE,
			started: new Date(Date.now()).toISOString(),
		});
		await deliver("check_suite", { action: "completed", check_suite: github.suite(github.runSha(702)) });
	} finally {
		resume.resolve();
		await assessing;
	}
	expect(releaseRuns(pull.sha).slice(before)).toMatchObject([{ conclusion: null }]);
	await alarm(REPO);
	expect(latest(pull.sha)).toMatchObject({ conclusion: "failure" });
	expect(latest(pull.sha)?.output?.summary).toContain("/actions/runs/702/attempts/1");
});

test("a release is marked pending before a failed check write for a lower-numbered feature pull request", async () => {
	const feature = await open(49, "batch-writes");
	const release = await open(50, "release-plz-1");
	expect(latest(release.sha)).toMatchObject({ conclusion: "success" });
	const next = await github.commit(REPO, feature.sha, { "notes/49.md": "updated feature\n" });
	github.setPull(REPO, { number: feature.number, sha: next });

	const fetch = github.fetch.bind(github);
	let rejected = false;
	const writer = vi.spyOn(github, "fetch").mockImplementation((input, init) => {
		const path = new URL(input instanceof Request ? input.url : input).pathname;
		if (path.endsWith("/check-runs") && init?.method === "POST" && typeof init.body === "string") {
			const check = JSON.parse(init.body) as { head_sha: string; name: string };
			if (check.head_sha === next && check.name === RELEASE) {
				rejected = true;
				return Promise.resolve(new Response("Check write unavailable", { status: 503 }));
			}
		}
		return fetch(input, init);
	});
	repo().runs.push({
		id: 701,
		sha: "f".repeat(40),
		event: "schedule",
		status: "completed",
		conclusion: "failure",
		branch: BASE,
		started: new Date(Date.now()).toISOString(),
	});
	github.down = "/actions/runs/701/";
	await deliver("check_suite", { action: "completed", check_suite: github.suite(github.runSha(701)) });
	await deliver("pull_request", {
		action: "synchronize",
		pull_request: { number: feature.number, base: { ref: BASE } },
	});
	await elapse(object());
	expect(rejected).toBe(true);
	expect(latest(release.sha)).toMatchObject({
		conclusion: null,
		output: { title: "Waiting for Actions runs to be read" },
	});
	expect(latest(next)).toBeUndefined();

	writer.mockRestore();
	github.down = null;
	vi.setSystemTime(Date.now() + RETRY);
	await alarm(REPO);
	expect(latest(release.sha)).toMatchObject({ conclusion: "failure" });
	expect(latest(next)).toMatchObject({ conclusion: "success", output: { title: "Not a release" } });
});

test("a release head shows pending until the runs marked with it are read, and every other head is checked at once", async () => {
	const started = new Date(Date.now()).toISOString();
	repo().runs.push({
		id: 700,
		sha: "f".repeat(40),
		status: "completed",
		conclusion: "success",
		started,
		event: "schedule",
		branch: BASE,
	});
	await deliver("check_suite", { action: "completed", check_suite: github.suite(github.runSha(700)) });
	const pulls = [];
	for (const [number, head] of [
		[60, "release-plz-1"],
		[61, "batch-writes"],
	] as const) {
		const sha = await github.commit(REPO, repo().commit, { [`notes/${number}.md`]: `${head}\n` });
		pulls.push(github.setPull(REPO, { number, head, sha }));
		await deliver("pull_request", { action: "opened", pull_request: { number, base: { ref: BASE } } });
	}
	const [release, feature] = pulls as [FakePull, FakePull];
	// The repository's alarm reads the pull requests and marks the run, whose result may hold the release.
	// The run's read fails until GitHub answers it again, so the release waits on it past this alarm.
	github.down = "/actions/runs/700/";
	await elapse(object());
	expect(latest(feature.sha)).toMatchObject({ conclusion: "success", output: { title: "Not a release" } });
	expect(latest(release.sha)).toMatchObject({ conclusion: null });
	github.down = null;
	vi.setSystemTime(Date.now() + RETRY);
	await alarm(REPO);
	expect(await viewsOf(REPO).prepare("SELECT id FROM runs").all()).toMatchObject({ results: [{ id: 700 }] });
	expect(latest(release.sha)).toMatchObject({ conclusion: "success" });
});

test("a release head gets no passing check from a runs batch while another run's mark waits to be handed off", async () => {
	const started = new Date(Date.now()).toISOString();
	repo().runs.push({
		id: 700,
		sha: "f".repeat(40),
		status: "completed",
		conclusion: "success",
		started,
		event: "schedule",
		branch: BASE,
	});
	await deliver("check_suite", { action: "completed", check_suite: github.suite(github.runSha(700)) });
	const release = await (async () => {
		const sha = await github.commit(REPO, repo().commit, { "notes/60.md": "release\n" });
		const pull = github.setPull(REPO, { number: 60, head: "release-plz-1", sha });
		await deliver("pull_request", { action: "opened", pull_request: { number: 60, base: { ref: BASE } } });
		return pull;
	})();
	// Keep the first run unread while the index reports the release as pending. The alarm can
	// otherwise finish reading the run and report success before it returns.
	github.down = "/actions/runs/700/";
	await elapse(object());
	github.down = null;
	expect(latest(release.sha)).toMatchObject({ conclusion: null });
	vi.setSystemTime(Date.now() + RETRY);
	// Another run is marked, still in the repository's burst, when the runs object finishes the first.
	repo().runs.push({
		id: 701,
		sha: "f".repeat(40),
		status: "completed",
		conclusion: "success",
		started,
		event: "schedule",
		branch: BASE,
	});
	await deliver("check_suite", { action: "completed", check_suite: github.suite(github.runSha(701)) });
	await drain(REPO);
	expect(latest(release.sha)).toMatchObject({ conclusion: null });
	await alarm(REPO);
	expect(await viewsOf(REPO).prepare("SELECT id FROM runs ORDER BY id").all()).toMatchObject({
		results: [{ id: 700 }, { id: 701 }],
	});
	expect(latest(release.sha)).toMatchObject({ conclusion: "success" });
});

test("a head that passed as no release shows pending once a release opens at it, until the runs marked with it are read", async () => {
	const sha = await github.commit(REPO, repo().commit, { "notes/shared.md": "shared\n" });
	github.setPull(REPO, { number: 61, head: "batch-writes", sha });
	await deliver("pull_request", { action: "opened", pull_request: { number: 61, base: { ref: BASE } } });
	await settle();
	expect(latest(sha)).toMatchObject({ conclusion: "success", output: { title: "Not a release" } });
	const started = new Date(Date.now()).toISOString();
	repo().runs.push({
		id: 700,
		sha: "f".repeat(40),
		status: "completed",
		conclusion: "success",
		started,
		event: "schedule",
		branch: BASE,
	});
	await deliver("check_suite", { action: "completed", check_suite: github.suite(github.runSha(700)) });
	github.setPull(REPO, { number: 60, head: "release-plz-1", sha });
	await deliver("pull_request", { action: "opened", pull_request: { number: 60, base: { ref: BASE } } });
	// The run's read fails until GitHub answers it again, so the release waits on it past this alarm.
	github.down = "/actions/runs/700/";
	await elapse(object());
	expect(latest(sha)).toMatchObject({ conclusion: null });
	github.down = null;
	vi.setSystemTime(Date.now() + RETRY);
	await alarm(REPO);
	expect(latest(sha)).toMatchObject({ conclusion: "success" });
});

test("a head whose pass is forgotten once its pull request closed shows pending when a release opens at it", async () => {
	const sha = await github.commit(REPO, repo().commit, { "notes/shared.md": "shared\n" });
	github.setPull(REPO, { number: 61, head: "batch-writes", sha });
	await deliver("pull_request", { action: "opened", pull_request: { number: 61, base: { ref: BASE } } });
	await settle();
	expect(latest(sha)).toMatchObject({ conclusion: "success", output: { title: "Not a release" } });
	github.setPull(REPO, { number: 61, state: "closed" });
	await deliver("pull_request", { action: "closed", pull_request: { number: 61, base: { ref: BASE } } });
	await settle();
	const started = new Date(Date.now()).toISOString();
	repo().runs.push({
		id: 700,
		sha: "f".repeat(40),
		status: "completed",
		conclusion: "success",
		started,
		event: "schedule",
		branch: BASE,
	});
	await deliver("check_suite", { action: "completed", check_suite: github.suite(github.runSha(700)) });
	github.setPull(REPO, { number: 60, head: "release-plz-1", sha });
	await deliver("pull_request", { action: "opened", pull_request: { number: 60, base: { ref: BASE } } });
	// The run's read fails until GitHub answers it again, so the release waits on it past this alarm.
	github.down = "/actions/runs/700/";
	await elapse(object());
	expect(latest(sha)).toMatchObject({ conclusion: null });
	github.down = null;
	vi.setSystemTime(Date.now() + RETRY);
	await alarm(REPO);
	expect(latest(sha)).toMatchObject({ conclusion: "success", output: { title: "No failing scheduled workflows" } });
});

test("a repository whose risk file names no release branches gets no check", async () => {
	await github.push(REPO, { "RISK.md": "# Risk\n" });
	await deliver("push", { ref: "refs/heads/main" });
	await settle();
	const pull = await open(51, "release-plz-1");
	expect(releaseRuns(pull.sha)).toEqual([]);
});

test("a release failing when the repository stops listing releases passes, and is reported on no more", async () => {
	await scheduled(701, { conclusion: "failure" });
	const pull = await open(50, "release-plz-1");
	expect(latest(pull.sha)).toMatchObject({ conclusion: "failure" });
	await github.push(REPO, { "RISK.md": "# Risk\n" });
	await deliver("push", { ref: "refs/heads/main" });
	await settle();
	expect(latest(pull.sha)).toMatchObject({ conclusion: "success", output: { title: "No releases listed" } });
	const runs = releaseRuns(pull.sha).length;
	await object().sweep(Date.now());
	expect(releaseRuns(pull.sha)).toHaveLength(runs);
});

test("a risk file that can't be read keeps the release branches it named, even after a read of everything", async () => {
	await scheduled(701, { conclusion: "failure" });
	const pull = await open(50, "release-plz-1");
	expect(latest(pull.sha)).toMatchObject({ conclusion: "failure" });
	github.symlinks.add("RISK.md");
	await github.push(REPO, { "RISK.md": "elsewhere/RISK.md" });
	// A new schema reads everything again, dropping the indexed tree first.
	await runInDurableObject(object(), (_, state) => state.storage.put("schema", -1));
	await object().sweep(Date.now());
	// The daily pass hands its runs off, and a release head is checked again once they are read.
	await drain(REPO);
	expect(latest(pull.sha)).toMatchObject({ conclusion: "failure" });
	expect(latest(pull.sha)?.output?.summary).toContain("RISK.md is a symlink");
});

test("a head a failed read may have missed a release at gets no passing check until the read succeeds", async () => {
	const sha = await github.commit(REPO, repo().commit, { "notes/shared.md": "shared\n" });
	github.setPull(REPO, { number: 51, head: "batch-writes", sha });
	github.setPull(REPO, { number: 52, head: "release-plz-2030-03-04", sha });
	// The feature's read succeeds and the release's, at the same head, fails, and a run marked with them is handed off.
	github.down = "/pulls/52";
	for (const number of [51, 52])
		await deliver("pull_request", { action: "opened", pull_request: { number, base: { ref: BASE } } });
	const started = new Date(Date.now()).toISOString();
	repo().runs.push({
		id: 700,
		sha: "f".repeat(40),
		status: "completed",
		conclusion: "success",
		started,
		event: "schedule",
		branch: BASE,
	});
	await deliver("check_suite", { action: "completed", check_suite: github.suite(github.runSha(700)) });
	await elapse(object());
	expect(latest(sha)).toBeUndefined();
	// The run's read finishing before the retry posts nothing either.
	await drain(REPO);
	expect(await viewsOf(REPO).prepare("SELECT id FROM runs").all()).toMatchObject({ results: [{ id: 700 }] });
	expect(latest(sha)).toBeUndefined();
	github.down = null;
	vi.setSystemTime(Date.now() + 60 * 60_000);
	await settle();
	expect(latest(sha)).toMatchObject({ conclusion: "success", output: { title: "No failing scheduled workflows" } });
});

/** A release pull request, and a run of the default branch whose jobs GitHub fails to answer until `github.down` is cleared, given up. */
async function givenUp(run: number, pull?: FakePull) {
	const sha = pull?.sha ?? (await github.commit(REPO, repo().commit, { [`notes/${run}.md`]: "release\n" }));
	const started = new Date(Date.now()).toISOString();
	repo().runs.push({
		id: run,
		sha: "f".repeat(40),
		status: "completed",
		conclusion: "success",
		started,
		event: "schedule",
		branch: BASE,
	});
	github.down = `/actions/runs/${run}/attempts/1/jobs`;
	await deliver("check_suite", { action: "completed", check_suite: github.suite(github.runSha(run)) });
	const release = pull ?? github.setPull(REPO, { number: 60, head: "release-plz-1", sha });
	if (!pull) await deliver("pull_request", { action: "opened", pull_request: { number: 60, base: { ref: BASE } } });
	await alarm(REPO);
	expect(latest(release.sha)).toMatchObject({ conclusion: null });
	// A day of failures later it is given up, which is no reason for the release to pass.
	vi.setSystemTime(Date.now() + GIVE_UP);
	await alarm(REPO);
	expect(await gaveUp(fanout.index(env, REPO), REPO)).toMatchObject([{ run, attempt: 1, branch: BASE, main: true }]);
	return release;
}

async function maintainer(): Promise<Browser> {
	await auth.join(env, { id: 1, login: "alice" }, Date.now());
	const alice = new Browser();
	expect((await alice.signIn(github, "alice")).headers.get("Location")).toBe("/");
	return alice;
}

test("a default-branch run whose read was given up holds a release head and is named by its check, until a retry reads it", async () => {
	await maintainer();
	const release = await open(60, "release-plz-1");
	await scheduled(799, { conclusion: "failure" });
	expect(latest(release.sha)).toMatchObject({ conclusion: "failure" });
	await givenUp(800, release);
	expect(latest(release.sha)).toMatchObject({
		conclusion: null,
		output: { title: "Held by a run that could not be read" },
	});
	expect(latest(release.sha)?.output?.summary).toContain("run 800 attempt 1");
	expect(latest(release.sha)?.output?.summary).toContain(
		"a finished one waits for a maintainer to Retry or Clear it under Unread runs on Kixel Quest's factory page",
	);
	expect(latest(release.sha)?.output?.summary).not.toContain("Server Error");
	// What it keeps of the head reads as one that is not failing to code from before the hold.
	const kept = await runInDurableObject(object(), (_, state) => state.storage.get<string>(`release:${release.sha}`));
	expect((JSON.parse(kept ?? "") as { conclusion?: string }).conclusion).toBeUndefined();

	// A retry keeps the hold while its read still fails, then lets the release go once a retry reads.
	const retry = () => object().settleUnread({ run: 800, attempt: 1, action: "retry", person: 1 });
	expect(await retry()).toBe("done");
	await alarm(REPO);
	expect(latest(release.sha)).toMatchObject({ conclusion: null });
	expect(await gaveUp(fanout.index(env, REPO), REPO)).toHaveLength(1);
	github.down = null;
	expect(await retry()).toBe("done");
	await alarm(REPO);
	expect(await gaveUp(fanout.index(env, REPO), REPO)).toEqual([]);
	expect(latest(release.sha)).toMatchObject({ conclusion: "success" });
});

test("clearing a given-up default-branch run lets the release head it held pass, for a maintainer only", async () => {
	await maintainer();
	const release = await givenUp(801);
	const clear = (run: number, person: number) => object().settleUnread({ run, attempt: 1, action: "clear", person });
	// A run that is not listed, or anyone who does not maintain the repository, clears nothing.
	expect(await clear(999, 1)).toBe("stale");
	github.users.set("bob", 2);
	await auth.join(env, { id: 2, login: "bob" }, Date.now());
	await new Browser().signIn(github, "bob");
	expect(await clear(801, 2)).toBe("gone");
	expect(await gaveUp(fanout.index(env, REPO), REPO)).toHaveLength(1);
	expect(latest(release.sha)).toMatchObject({ conclusion: null });
	expect(await clear(801, 1)).toBe("done");
	await alarm(REPO);
	expect(await gaveUp(fanout.index(env, REPO), REPO)).toEqual([]);
	expect(latest(release.sha)).toMatchObject({ conclusion: "success" });
});

test("the factory page lists a given-up run with Retry and Clear for a maintainer, whose taps refuse anyone else or an unlisted attempt", async () => {
	const alice = await maintainer();
	const release = await givenUp(804);
	const page = await alice.page("/factory");
	expect(page).toContain('id="unread"');
	expect(page).toContain("holds releases");
	expect(page).toContain('href="#unread"');
	expect(page).toContain("https://github.com/moq-dev/example/actions/runs/804/attempts/1");
	expect(page).toContain("Clear run 804 attempt 1");
	const form = { repo: String(REPO), run: "804", attempt: "1", days: "7" };

	// Someone who does not maintain the repository sees no taps, and theirs are refused as if it were not there.
	github.users.set("bob", 2);
	await auth.join(env, { id: 2, login: "bob" }, Date.now());
	const bob = new Browser();
	await bob.signIn(github, "bob");
	expect(await bob.page("/factory")).not.toContain('action="/factory/runs/clear"');
	expect((await bob.post("/factory/runs/clear", form)).status).toBe(404);
	expect((await bob.post("/factory/runs/retry", form)).status).toBe(404);
	// An attempt no longer listed is stale.
	expect((await alice.post("/factory/runs/retry", { ...form, run: "999" })).status).toBe(409);
	expect((await alice.post("/factory/runs/clear", { ...form, run: "999" })).status).toBe(409);
	expect(await gaveUp(fanout.index(env, REPO), REPO)).toHaveLength(1);

	// Retry keeps it listed and holding while its read still fails.
	const retried = await alice.post("/factory/runs/retry", form);
	expect(retried.status).toBe(302);
	expect(retried.headers.get("Location")).toBe("/factory?days=7#unread");
	await alarm(REPO);
	expect(await gaveUp(fanout.index(env, REPO), REPO)).toHaveLength(1);
	expect(latest(release.sha)).toMatchObject({ conclusion: null });
	expect((await alice.post("/factory/runs/clear", form)).status).toBe(302);
	await alarm(REPO);
	expect(await alice.page("/factory")).not.toContain('id="unread"');
	expect(latest(release.sha)).toMatchObject({ conclusion: "success" });
});

test("a given-up run on another branch holds no release, and stays listed behind a newer successful run of its workflow", async () => {
	const sha = await github.commit(REPO, repo().commit, { "notes/60.md": "release\n" });
	const pull = github.setPull(REPO, { number: 60, head: "release-plz-1", sha });
	const started = new Date(Date.now()).toISOString();
	repo().runs.push({
		id: 802,
		sha: "f".repeat(40),
		status: "completed",
		conclusion: "success",
		started,
		branch: "feature",
	});
	github.down = "/actions/runs/802/attempts/1/jobs";
	await deliver("check_suite", { action: "completed", check_suite: github.suite(github.runSha(802)) });
	await deliver("pull_request", { action: "opened", pull_request: { number: 60, base: { ref: BASE } } });
	await elapse(object());
	vi.setSystemTime(Date.now() + GIVE_UP);
	await alarm(REPO);
	expect(await gaveUp(fanout.index(env, REPO), REPO)).toMatchObject([{ run: 802, main: false }]);
	expect(latest(pull.sha)).toMatchObject({ conclusion: "success" });
	// A later run of its workflow reads fine, and the older one stays listed.
	github.down = null;
	repo().runs.push({
		id: 803,
		sha: "e".repeat(40),
		status: "completed",
		conclusion: "success",
		started,
		branch: "feature",
	});
	await deliver("check_suite", { action: "completed", check_suite: github.suite(github.runSha(803)) });
	await alarm(REPO);
	expect(await gaveUp(fanout.index(env, REPO), REPO)).toMatchObject([{ run: 802, main: false }]);
	const page = await (await maintainer()).page("/factory");
	expect(page).toContain("https://github.com/moq-dev/example/actions/runs/802/attempts/1");
	expect(page).toContain("holds nothing");
	// Holding nothing, it is listed closed and flagged nowhere.
	expect(page).not.toContain('<details id="unread" open');
	expect(page).not.toContain('href="#unread"');
});

test("a release check names at most a few of the default-branch runs it holds, with a count of the rest", async () => {
	const sha = await github.commit(REPO, repo().commit, { "notes/60.md": "release\n" });
	const pull = github.setPull(REPO, { number: 60, head: "release-plz-1", sha });
	const started = new Date(Date.now()).toISOString();
	for (let id = 900; id < 912; id++)
		repo().runs.push({
			id,
			sha: "f".repeat(40),
			status: "completed",
			conclusion: "success",
			started,
			branch: BASE,
			event: "schedule",
		});
	github.down = "/attempts/1/jobs";
	await deliver("check_suite", { action: "completed", check_suite: github.suite("f".repeat(40)) });
	await deliver("pull_request", { action: "opened", pull_request: { number: 60, base: { ref: BASE } } });
	await elapse(object());
	vi.setSystemTime(Date.now() + GIVE_UP);
	await alarm(REPO);
	expect(await gaveUp(fanout.index(env, REPO), REPO)).toHaveLength(12);
	const summary = latest(pull.sha)?.output?.summary ?? "";
	expect(summary).toContain("- and 2 more");
	expect(summary.match(/^- \[run /gm)).toHaveLength(10);
});
