import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { REVIEW_MARK } from "@kixel-ai/quest-core/core";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import * as auth from "../src/auth";
import * as fanout from "../src/fanout";
import * as inbox from "../src/inbox";
import * as overview from "../src/overview";
import { HEADLINE_LIMIT, headline } from "../src/ui/kit";
import { Browser, main } from "./browser";
import { FakeGitHub } from "./fake-github";
import { issue } from "./issue";
import { resetRaw } from "./raw";
import { attest } from "./review";
import { alarm, drainQueues } from "./runs";

const REPO = 700;
const INSTALLATION = 70;
const ALICE = 1;
let github: FakeGitHub;
let deliveries = 0;
let alice: Browser;

const TREE = {
	"README.md": "# Example\n",
	"quest/README.md": "# Example\n\n## Goal\n\nShip it.\n",
	"quest/m0/README.md": "# m0\n\n## Goal\n\nFirst.\n",
	"quest/m0/asks.md":
		"# [M] Asks\n\n## Goal\n\nDecide.\n\n## Waiting\n\n- Maintainer: pick a name\n- Maintainer (PC): reboot fedora\n- moq-dev/moq: release 1.0\n",
};

const installation = { id: INSTALLATION, account: { login: "moq-dev" } };
const repository = { id: REPO, name: "example", owner: { login: "moq-dev" } };

async function deliver(event: string, payload: object): Promise<void> {
	const body = JSON.stringify({ sender: { login: "alice" }, installation, repository, ...payload });
	const res = await SELF.fetch("https://kixel.quest/github/webhook", {
		method: "POST",
		body,
		headers: {
			"X-GitHub-Event": event,
			"X-GitHub-Delivery": `overview-${++deliveries}`,
			"X-Hub-Signature-256": await github.sign(body),
		},
	});
	expect(res.status).toBe(200);
}

async function settle(): Promise<void> {
	await alarm(REPO);
	await drainQueues(REPO);
}

/** The number a link to `href` shows, wherever it is on the page; every link to it must show the same. */
function shown(html: string, href: string): number | undefined {
	const escaped = href.replaceAll("&", "&amp;").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const found = [...html.matchAll(new RegExp(`href="${escaped}"[^>]*>(?:<span[^>]*>)?(\\d+)`, "g"))].map((m) =>
		Number(m[1]),
	);
	expect(new Set(found).size, href).toBeLessThanOrEqual(1);
	return found[0];
}

/** Each inbox queue's count as `/inbox`'s tab for it says, or undefined where it shows none. */
function headed(html: string, queue: inbox.Queue): number | undefined {
	const found = new RegExp(`href="/inbox\\?tab=${queue}[^"]*"[^>]*>[^<]*<span[^>]*>(\\d+)</span>`).exec(html);
	return found ? Number(found[1]) : undefined;
}

beforeAll(() => applyD1Migrations(env.DB, env.TEST_MIGRATIONS));

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"], now: new Date("2030-03-04T12:00:00Z") });
	github = new FakeGitHub();
	github.users.set("alice", 1);
	await github.useAppKey();
	vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => github.fetch(input, init));
	await env.REPOSITORY.get(env.REPOSITORY.idFromName(String(REPO))).remove(REPO, INSTALLATION);
	await env.DB.batch(
		["record_tokens", "deliveries", "repositories", "installations", "sessions", "tokens", "people", "app"].map((t) =>
			env.DB.prepare(`DELETE FROM ${t}`),
		),
	);
	// The previous test's logs, which the repository's object would otherwise derive again once indexed anew.
	await resetRaw();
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
	const repo = github.repos.get(REPO);
	if (repo) repo.required = ["quest land", "ci"];

	// One card: reviewed at its head, green, into the served base.
	const head = await github.commit(REPO, repo?.commit ?? "", { "widget.txt": "widget\n" }, "widget");
	github.setChecks(REPO, head, [{ name: "ci", conclusion: "success" }]);
	github.setPull(REPO, {
		number: 1,
		head: "quest/m0/widget",
		sha: head,
		body: `Adds the widget.\n\n## Review\n\n${REVIEW_MARK}\n\n- Risk: low, \`docs only\`\n- Classified: low by default\n- Head: ${head}\n${github.riskFileLine(REPO)}`,
	});
	// A draft handed back with a decision and an action, and a fork's with a decision.
	github.setPull(REPO, {
		number: 2,
		draft: true,
		body: "## Waiting\n\n- Maintainer: merge now?\n- Maintainer (PC): plug in the camera\n",
	});
	github.setPull(REPO, {
		number: 3,
		draft: true,
		repository: "someone/example",
		body: "## Waiting\n\n- Maintainer: ask first?\n",
	});
	github.installations.set(INSTALLATION, { account: "moq-dev", repositories: new Set([REPO]), suspended: false });
	await deliver("installation", { action: "created" });
	await settle();

	await auth.join(env, { id: 1, login: "alice" }, Date.now());
	await env.DB.prepare("UPDATE people SET admin = 1 WHERE github_id = 1").run();
	alice = new Browser();
	expect((await alice.signIn(github, "alice")).headers.get("Location")).toBe("/");
	// The first pull request is reviewed at its head, by a run its writer posts once the repository is indexed.
	await attest(github, REPO, 1);
	await settle();
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

test("every inbox count on the home page is the inbox's, queue by queue, in total and per repository", async () => {
	const expected = { merge: 1, decisions: 2, actions: 2, forks: 1 };
	const tally = await overview.tally(env, ALICE, Date.now());
	expect(tally.total).toEqual(expected);
	expect(Object.fromEntries(tally.repos)).toEqual({ "moq-dev/example": expected });

	// The partition the counts are made of is the one the inbox lists by.
	const prompts = await inbox.list(env, ALICE);
	const kinds = Object.fromEntries(prompts.map((p) => [p.message, inbox.queueOf(p)]));
	expect(kinds).toEqual({
		"pick a name": "decisions",
		"reboot fedora": "actions",
		"merge now?": "decisions",
		"plug in the camera": "actions",
		"ask first?": "forks",
	});

	const home = await alice.page("/");
	const page = await alice.page("/inbox");
	const only = await alice.page("/inbox?repo=moq-dev/example");
	for (const [queue, n] of Object.entries(expected) as [inbox.Queue, number][]) {
		expect(shown(home, `/inbox?tab=${queue}`), queue).toBe(n);
		expect(shown(home, `/inbox?tab=${queue}&repo=moq-dev%2Fexample`), queue).toBe(n);
		expect(headed(page, queue), queue).toBe(n);
		expect(headed(only, queue), queue).toBe(n);
	}
	expect(home).toMatch(/>Waiting on you<\/a><span[^>]*>6<\/span>/);
	expect(home).toMatch(/>Inbox<span [^>]*>6<\/span>/);
	// Each repository opens its own factory page, which it can read.
	expect(home).toContain('href="/factory?repo=moq-dev%2Fexample"');
	expect((await alice.fetch("/factory?repo=moq-dev%2Fexample")).status).toBe(200);
	// Only decisions whose choice list recommends one take it together; prose, an action, or a fork's ask never does.
	expect(await alice.page("/inbox?tab=decisions")).not.toContain("Take every recommendation");
	const acting = main(await alice.page("/inbox?tab=actions&view=list"));
	expect(acting).toContain("reboot fedora");
	expect(acting).not.toContain("pick a name");
	// An action offers how it went, never a recommendation to take, on its card or by post.
	expect(acting).not.toContain('value="Take the recommendation"');
	const reboot = prompts.find((p) => p.message === "reboot fedora");
	expect(reboot?.options).toEqual(inbox.ACTION_OPTIONS);
	const refused = await alice.post(`/inbox/${reboot?.repositoryId}/${reboot?.id}`, {
		choice: "Take the recommendation",
	});
	expect(refused.status).toBe(400);
});

test("the inbox opens a repository's items by name, any case, only for its maintainers", async () => {
	const res = await alice.fetch("/inbox?repo=MOQ-DEV/example");
	expect(res.status).toBe(200);
	const only = await res.text();
	expect(headed(only, "decisions")).toBe(2);
	expect(headed(only, "forks")).toBe(1);
	expect((await alice.fetch("/inbox?repo=moq-dev/missing")).status).toBe(404);

	// An admin of this deployment who only reads the repository on GitHub has no inbox for it.
	github.repos.get(REPO)?.maintainers.delete("alice");
	await auth.readable(env, 1, Date.now());
	expect(shown(await alice.page("/"), "/inbox?tab=decisions&repo=moq-dev%2Fexample")).toBeUndefined();
	expect((await alice.fetch("/inbox?repo=moq-dev/example")).status).toBe(404);
	expect(await overview.tally(env, ALICE, Date.now())).toEqual({ total: overview.none(), repos: new Map() });
});

test("an upload of breakages tells the open pages of those who read its repository", async () => {
	const res = await alice.fetch("/live", { headers: { Upgrade: "websocket", Origin: "https://kixel.quest" } });
	const ws = res.webSocket;
	if (!ws) throw new Error("no socket");
	ws.accept();
	const told = new Promise<string>((resolve) => ws.addEventListener("message", (event) => resolve(String(event.data))));

	const token = await issue(1, "host", Date.now());
	const breakage = {
		repository: "moq-dev/example",
		culprit: null,
		fix: null,
		incident: "https://alerts.example/1",
		found: "canary",
		at: new Date(Date.now() - 60_000).toISOString(),
	};
	const sent = await SELF.fetch("https://kixel.quest/records", {
		method: "POST",
		body: JSON.stringify({ records: [], breakages: [breakage] }),
		headers: { Authorization: `Bearer ${token}` },
	});
	expect(sent.status).toBe(200);
	expect(await told).toBe("changed");
	expect((await overview.pulse(env, 1, Date.now())).day.broke).toBe(1);
});

test("a red push to the default branch tells open pages, even one read only when its check suite finished", async () => {
	const res = await alice.fetch("/live", { headers: { Upgrade: "websocket", Origin: "https://kixel.quest" } });
	const ws = res.webSocket;
	if (!ws) throw new Error("no socket");
	ws.accept();
	const told = new Promise<string>((resolve) => ws.addEventListener("message", (event) => resolve(String(event.data))));

	// It passed on the commit before, so the red run on "e" starts a break.
	for (const [id, sha, conclusion] of [
		[949, "d", "success"],
		[950, "e", "failure"],
		[951, "f", "failure"],
	] as const) {
		const started = new Date(Date.now() - (1000 - id) * 60_000).toISOString();
		const ended = new Date(Date.now() - (995 - id) * 60_000).toISOString();
		github.repos.get(REPO)?.runs.push({
			id,
			sha: sha.repeat(40),
			status: "completed",
			conclusion,
			event: "push",
			branch: "main",
			started,
			jobs: [{ name: "test", runner: "fedora", started, completed: ended, conclusion }],
		});
		// Their job deliveries were lost; only the suites' came.
		await deliver("check_suite", { action: "completed", check_suite: github.suite(sha.repeat(40)) });
	}
	await alarm(REPO);
	expect(await told).toBe("changed");
	expect((await overview.pulse(env, 1, Date.now())).day.broke).toBe(1);
});

test("a healthy home page has no attention section, and a failing read shows one line with the error behind it", async () => {
	expect(main(await alice.page("/"))).toContain('<div data-live-region="attention"></div>');

	github.down = "/repos/moq-dev/example";
	await deliver("push", { ref: "refs/heads/main" });
	await expect(settle()).rejects.toThrow();
	const failing = main(await alice.page("/"));
	expect(failing).toContain("Needs attention");
	expect(failing).toMatch(
		/Reading moq-dev\/example fails, so its counts may be stale<\/p><div[^>]*><div class="min-w-0"><p class="my-0">GitHub 502 on GET \/repos\/moq-dev\/example[^<]*: Server Error<\/p><details/,
	);
	expect(failing).toContain("Failing since 0m ago");
	// The table marks the row, and the raw response stays behind the disclosure.
	expect(failing).toMatch(/>moq-dev\/example<\/a><span [^>]*><span class="truncate">failing<\/span>/);
	const raw = failing.match(/\{&quot;message&quot;/g)?.length ?? 0;
	expect(raw).toBeGreaterThan(0);
	expect(failing.match(/<pre[^>]*>GitHub [A-Z]+ [^<]*\{&quot;message&quot;/g)?.length).toBe(raw);

	github.down = null;
	await deliver("push", { ref: "refs/heads/main" });
	await settle();
	expect(main(await alice.page("/"))).toContain('<div data-live-region="attention"></div>');
	expect(await env.DB.prepare("SELECT error, errored_at FROM repositories").first()).toEqual({
		error: null,
		errored_at: null,
	});
});

test("an error's headline is GitHub's own words, without its request id, on one bounded line", () => {
	const graphql = `GitHub POST /graphql: 502 ${JSON.stringify({
		data: null,
		errors: [
			{
				message:
					"Something went wrong while executing your query. Please include `C2E8:3B1F:1A2B3C:4D5E6F:65A1B2C3` when reporting this issue.",
			},
		],
	})}`;
	expect(headline(graphql)).toBe("GitHub 502 on POST /graphql: Something went wrong while executing your query.");
	expect(headline("GitHub GET /repos/a/b/pulls?per_page=100&page=3: 404 Not Found")).toBe(
		"GitHub 404 on GET /repos/a/b/pulls: Not Found",
	);
	expect(headline("ruleset main does not let the App bypass it\nmore detail")).toBe(
		"ruleset main does not let the App bypass it",
	);
	const long = headline(`x${"y".repeat(500)}`);
	expect([...long]).toHaveLength(HEADLINE_LIMIT);
	expect(long.endsWith("…")).toBe(true);
});

test("a queue pass that changes what the queue page shows tells its open pages", async () => {
	const res = await alice.fetch("/live", { headers: { Upgrade: "websocket", Origin: "https://kixel.quest" } });
	const ws = res.webSocket;
	if (!ws) throw new Error("no socket");
	ws.accept();
	const told = new Promise<string>((resolve) => ws.addEventListener("message", (event) => resolve(String(event.data))));

	const repo = github.repos.get(REPO);
	if (repo) repo.bypass = false;
	await deliver("repository_ruleset", { action: "edited", repository_ruleset: { id: 1 } });
	// Only the queue's pass runs, so the message is its own.
	await drainQueues(REPO);
	expect(await told).toBe("changed");
	expect(await alice.page("/queue")).toContain(">Not running</p>");
});

test("the queue and list pages are live, scroll nothing sideways, and the queue shows its checks as pills", async () => {
	for (const path of ["/queue", "/list?kind=pull&state=waiting"]) {
		const html = await alice.page(path);
		expect(html, path).toContain('<body data-person="1" data-live="">');
		expect(html, path).toMatch(/data-live-region="/);
		// Nothing sets a width a phone cannot hold.
		expect(main(html), path).not.toMatch(/\bw-\[\d{3,}px\]|min-w-\[\d{3,}/);
	}
	await fanout
		.index(env, REPO)
		.prepare(
			`INSERT INTO queue_candidates (repository_id, base, n, numbers, state, base_sha, sha, checks, updated_at)
			VALUES (?, 'main', 1, '[1]', 'testing', ?, ?, ?, ?)`,
		)
		.bind(
			REPO,
			"a".repeat(40),
			"b".repeat(40),
			JSON.stringify({ passed: ["lint"], failing: ["test"], pending: ["build"] }),
			Date.now(),
		)
		.run();
	const page = main(await alice.page("/queue"));
	const pills = [...page.matchAll(/title="([a-z]+): (passed|failing|pending)"/g)].map((m) => `${m[1]} ${m[2]}`);
	expect(pills).toEqual(["test failing", "build pending", "lint passed"]);
});

test("a slow or failing repository gives the part it last gave the person, recent enough, and the next read keeps its own", async () => {
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: new Date("2030-03-04T12:00:00Z") });
	// The Cache API is off in tests, so one that holds what it is given stands in for the data center's.
	const kept = new Map<string, string>();
	let put = Promise.withResolvers<void>();
	vi.spyOn(caches, "default", "get").mockReturnValue({
		match: async (key: string) => (kept.has(key) ? new Response(kept.get(key)) : undefined),
		put: async (key: string, res: Response) => {
			kept.set(key, await res.text());
			put.resolve();
		},
	} as unknown as Cache);
	const list = [
		{ id: 1, owner: "moq-dev", name: "fast" },
		{ id: 2, owner: "moq-dev", name: "slow" },
	];
	const keeping = { name: "test", person: ALICE };
	const read = (answers: Record<number, () => Promise<string>>) =>
		fanout.latest(env, keeping, list, (_, repo) => (answers[repo.id] as () => Promise<string>)());

	// With nothing kept, every repository is waited on, however long it takes.
	let late = Promise.withResolvers<string>();
	const first = read({ 1: async () => "fast 1", 2: () => late.promise });
	await vi.advanceTimersByTimeAsync(fanout.PATIENCE * 2);
	late.resolve("slow 1");
	expect(await first).toEqual(["fast 1", "slow 1"]);
	await put.promise;

	// Kept, a repository past its patience gives its last part, and the read that ends later is kept for the next, which
	// the person's open pages are told to make, since the late part differs from the one that stood in.
	const res = await alice.fetch("/live", { headers: { Upgrade: "websocket", Origin: "https://kixel.quest" } });
	const ws = res.webSocket;
	if (!ws) throw new Error("no socket");
	ws.accept();
	const told = new Promise<string>((resolve) => ws.addEventListener("message", (event) => resolve(String(event.data))));
	put = Promise.withResolvers();
	late = Promise.withResolvers();
	const second = read({ 1: async () => "fast 2", 2: () => late.promise });
	await vi.advanceTimersByTimeAsync(fanout.PATIENCE);
	expect(await second).toEqual(["fast 2", "slow 1"]);
	late.resolve("slow 2");
	await put.promise;
	expect(await told).toBe("changed");
	put = Promise.withResolvers();
	expect(await read({ 1: async () => "fast 3", 2: async () => "slow 3" })).toEqual(["fast 3", "slow 3"]);
	await put.promise;

	// A failing read gives the kept part too, until that part is older than it may be, when the failure fails the read.
	const failing = { 1: async () => "fast 4", 2: () => Promise.reject(new Error("Network connection lost.")) };
	vi.spyOn(console, "error").mockImplementation(() => {});
	expect(await read(failing)).toEqual(["fast 4", "slow 3"]);
	vi.setSystemTime(Date.now() + fanout.KEPT_AGE + 1);
	await expect(read(failing)).rejects.toThrow("Network connection lost.");

	// Each person's parts are their own.
	put = Promise.withResolvers();
	expect(await fanout.latest(env, { ...keeping, person: ALICE + 1 }, list, async () => "theirs")).toEqual([
		"theirs",
		"theirs",
	]);
	await put.promise;
	expect([...kept.keys()]).toHaveLength(2);
});
