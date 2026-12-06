import { applyD1Migrations, env, runInDurableObject, SELF } from "cloudflare:test";
import { REVIEW_MARK } from "@kixel-ai/quest-core/core";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import * as auth from "../src/auth";
import { FULL, notify, PAGES, readersOf } from "../src/live";
import { Browser, main, ORIGIN } from "./browser";
import { FakeGitHub } from "./fake-github";
import { expectRebuilt, resetRaw } from "./raw";
import { attest } from "./review";
import { elapse } from "./runs";

const EXAMPLE = 100;
const OTHER = 101;
const INSTALLATION = 7;
const installation = { id: INSTALLATION, account: { login: "moq-dev" } };
/** `kixel-ai`, which alice belongs to and bob does not, holds the other repository. */
const second = { id: INSTALLATION + 1, account: { login: "kixel-ai" } };
let github: FakeGitHub;
let deliveries = 0;

const EXAMPLE_TREE = {
	"quest/README.md": "# Example\n\n## Goal\n\nShip it.\n",
	"quest/m0/README.md": "# m0\n\n## Goal\n\nThe first milestone.\n",
	"quest/m0/ready.md": "# [S] Ready\n\n## Goal\n\nStart me.\n",
	"quest/m0/blocked.md":
		"# [M] Blocked\n\n## Goal\n\nWait.\n\n## Required\n\n- [Ready](/quest/m0/ready.md) - goes first\n",
	"quest/m0/asks.md":
		"# [L] Asks\n\n## Goal\n\nDecide.\n\n## Waiting\n\n- Maintainer: pick a name\n- moq-dev/moq: release 1.0\n",
	"quest/m0/epic/README.md": "# Epic\n\n## Goal\n\nMany parts.\n",
	"quest/m0/epic/part.md": "# [XS] Part\n\n## Goal\n\nOne part.\n",
};

const OTHER_TREE = {
	"quest/README.md": "# Other\n\n## Goal\n\nShip it too.\n",
	"quest/m0/README.md": "# m0\n\n## Goal\n\nFirst.\n",
	"quest/m0/one.md": "# [S] One\n\n## Goal\n\nFirst.\n",
	"quest/m0/two.md": "# [S] Two\n\n## Goal\n\nSecond.\n\n## Required\n\n- [One](/quest/m0/one.md) - first\n",
};

async function deliver(event: string, payload: object): Promise<void> {
	const body = JSON.stringify({ sender: { login: "alice" }, ...payload });
	const res = await SELF.fetch(`${ORIGIN}/github/webhook`, {
		method: "POST",
		body,
		headers: {
			"X-GitHub-Event": event,
			"X-GitHub-Delivery": `delivery-${++deliveries}`,
			"X-Hub-Signature-256": await github.sign(body),
		},
	});
	expect(res.status).toBe(200);
}

function object(id: number) {
	return env.REPOSITORY.get(env.REPOSITORY.idFromName(String(id)));
}

async function settle(): Promise<void> {
	for (const id of [EXAMPLE, OTHER]) await elapse(object(id));
}

/** Moves the clock past when everyone's access was last read, so each person's next request reads it again. */
function later(): void {
	vi.setSystemTime(Date.now() + auth.ACCESS_AGE + 1);
}

function repository(id: number) {
	return { id, name: id === EXAMPLE ? "example" : "other", owner: { login: id === EXAMPLE ? "moq-dev" : "kixel-ai" } };
}

/** Every number on a page, by the list it opens; one list's numbers, wherever on the page, must agree. */
function numbers(html: string): Map<string, number> {
	const found = new Map<string, number>();
	for (const [, href, n] of html.matchAll(/<a [^>]*href="(\/list[^"]+)"[^>]*>(?:<(?:b|span)[^>]*>)?(\d+)/g)) {
		const key = (href ?? "").replaceAll("&amp;", "&");
		expect(found.get(key) ?? Number(n), key).toBe(Number(n));
		found.set(key, Number(n));
	}
	return found;
}

function count(html: string, kind: string, state?: string, repo?: string): number | undefined {
	const query = new URLSearchParams({ kind });
	if (state) query.set("state", state);
	if (repo) query.set("repo", repo);
	return numbers(html).get(`/list?${query}`);
}

/** Opens a page's socket, resolving on each message in turn. */
async function socket(browser: Browser): Promise<() => Promise<string>> {
	const res = await browser.fetch("/live", { headers: { Upgrade: "websocket", Origin: ORIGIN } });
	expect(res.status).toBe(101);
	const ws = res.webSocket;
	if (!ws) throw new Error("no socket");
	ws.accept();
	const queue: string[] = [];
	const waiting: ((data: string) => void)[] = [];
	ws.addEventListener("message", (event) => {
		const data = String(event.data);
		const next = waiting.shift();
		if (next) next(data);
		else queue.push(data);
	});
	return () => {
		const data = queue.shift();
		return data !== undefined ? Promise.resolve(data) : new Promise((resolve) => waiting.push(resolve));
	};
}

async function signIn(login: string): Promise<Browser> {
	const browser = new Browser();
	expect((await browser.signIn(github, login)).headers.get("Location")).toBe("/");
	return browser;
}

beforeAll(() => applyD1Migrations(env.DB, env.TEST_MIGRATIONS));

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"], now: new Date("2030-03-04T12:00:00Z") });
	github = new FakeGitHub();
	github.users.set("alice", 1);
	github.users.set("bob", 2);
	await github.useAppKey();
	vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => github.fetch(input, init));
	for (const id of [EXAMPLE, OTHER])
		for (const owner of [INSTALLATION, INSTALLATION + 1]) await object(id).remove(id, owner);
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
	for (const [id, login] of [
		[1, "alice"],
		[2, "bob"],
	] as const)
		await auth.join(env, { id, login }, Date.now());

	const example = await github.createRepo(EXAMPLE, "moq-dev", "example", EXAMPLE_TREE);
	const head = (n: number) => n.toString(16).padStart(40, "a");
	const at = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
	github.setPull(EXAMPLE, { number: 1, draft: true, head: "quest/m0/ready" });
	github.setPull(EXAMPLE, { number: 2, draft: true, body: "## Waiting\n\n- Maintainer: merge now or later?\n" });
	github.setPull(EXAMPLE, { number: 3 });
	// Reviewed at its head, as a maintainer's `quest review` status attests.
	const reviewed = await github.commit(EXAMPLE, example.commit, { "reviewed.txt": "reviewed\n" });
	github.setPull(EXAMPLE, {
		number: 4,
		sha: reviewed,
		body: `## Review\n\n${REVIEW_MARK}\n\n- Risk: low, \`docs only\`\n- Classified: low by default\n- Head: ${reviewed}\n${github.riskFileLine(EXAMPLE)}`,
	});
	github.setPull(EXAMPLE, { number: 5, autoMerge: at });
	github.setPull(EXAMPLE, { number: 6, queued: at });
	github.setPull(EXAMPLE, {
		number: 7,
		comments: [{ body: "Dropped.\n\n<!-- quest land: failed_checks -->", at }],
	});
	github.setChecks(EXAMPLE, head(7), [{ name: "test", conclusion: "failure" }]);
	// A claim by branch alone, with no PR.
	github.setBranch(EXAMPLE, "quest/m0/blocked", "b".repeat(40));

	// Issues: one untriaged, one a quest tracks (its label in any case), and one closed.
	github.issues.set(`${EXAMPLE}/20`, { title: "Untriaged bug", body: "", state: "OPEN" });
	github.issues.set(`${EXAMPLE}/21`, { title: "Tracked", body: "", state: "OPEN", labels: ["bug", "Quest"] });
	github.issues.set(`${EXAMPLE}/22`, { title: "Closed", body: "", state: "CLOSED" });

	await github.createRepo(OTHER, "kixel-ai", "other", OTHER_TREE);
	github.memberships.set("kixel-ai/bob", "none");
	github.setPull(OTHER, { number: 1, draft: true });
	github.setPull(OTHER, { number: 2 });

	github.installations.set(INSTALLATION, { account: "moq-dev", repositories: new Set([EXAMPLE]), suspended: false });
	github.installations.set(second.id, { account: "kixel-ai", repositories: new Set([OTHER]), suspended: false });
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

/** The App is installed, every repository is indexed, and alice is signed in. */
async function installed(): Promise<Browser> {
	await deliver("installation", { action: "created", installation });
	await deliver("installation", { action: "created", installation: second });
	await settle();
	const alice = await signIn("alice");
	// Pull request 4 is reviewed at its head, by a run its writer posts once the repository is indexed.
	await attest(github, EXAMPLE, 4);
	await settle();
	return alice;
}

test("the home page counts every state in total, each repository's attention items without zeros, and every number opens its list", async () => {
	const alice = await installed();
	const home = await alice.page();

	const expected = {
		quest: {
			"moq-dev/example": { claimed: 2, waiting: 1, ready: 1, blocked: 0 },
			"kixel-ai/other": { claimed: 0, waiting: 0, ready: 1, blocked: 1 },
		},
		pull: {
			"moq-dev/example": { queued: 1, dropped: 1, picked: 1, reviewed: 1, review: 1, waiting: 1, draft: 1 },
			"kixel-ai/other": { queued: 0, dropped: 0, picked: 0, reviewed: 0, review: 1, waiting: 0, draft: 1 },
		},
	};
	// A repository's row shows only the states that need steering, and only where some are in them.
	const rowStates: Record<string, string[]> = { quest: ["claimed", "ready"], pull: ["dropped", "waiting", "review"] };
	for (const [kind, byRepo] of Object.entries(expected)) {
		const states = Object.keys(byRepo["moq-dev/example"]);
		for (const state of states) {
			let sum = 0;
			for (const [repo, counts] of Object.entries(byRepo)) {
				const n = (counts as Record<string, number>)[state] ?? 0;
				const shown = rowStates[kind]?.includes(state) && n > 0 ? n : undefined;
				expect(count(home, kind, state, repo), `${repo} ${kind} ${state}`).toBe(shown);
				sum += n;
			}
			expect(count(home, kind, state), `total ${kind} ${state}`).toBe(sum);
		}
	}
	expect(count(home, "dropped")).toBe(1);
	expect(count(home, "quiet")).toBe(3);
	// The repository with more waiting on someone comes first.
	expect(home.indexOf(">moq-dev/example</a>")).toBeLessThan(home.indexOf(">kixel-ai/other</a>"));

	for (const [href, n] of numbers(home)) {
		const list = main(await alice.page(href));
		expect((list.match(/<li>/g) ?? []).length, href).toBe(n);
	}
});

test("the backlog counts each repository's untriaged issues and its open PRs as draft, ready, or merging", async () => {
	const alice = await installed();
	const home = await alice.page();
	const expected = {
		"moq-dev/example": { issue: 1, draft: 2, ready: 3, merging: 2 },
		"kixel-ai/other": { issue: 0, draft: 1, ready: 1, merging: 0 },
	};
	for (const [repo, n] of Object.entries(expected)) {
		expect(count(home, "issue", undefined, repo), `${repo} issues`).toBe(n.issue);
		for (const state of ["draft", "ready", "merging"] as const)
			expect(count(home, "open", state, repo), `${repo} ${state}`).toBe(n[state]);
	}
	expect(count(home, "issue")).toBe(1);
	expect(count(home, "open", "draft")).toBe(3);
	expect(count(home, "open", "ready")).toBe(4);
	expect(count(home, "open", "merging")).toBe(2);

	const issues = main(await alice.page("/list?kind=issue"));
	expect(issues).toContain('href="https://github.com/moq-dev/example/issues/20"');
	expect(issues).toContain("#20 Untriaged bug");
	expect(issues).not.toContain("Tracked");
	expect(issues).not.toContain("Closed");
	const merging = main(await alice.page("/list?kind=open&state=merging"));
	expect([...merging.matchAll(/<li><div[^>]*><a href="([^"]+)"/g)].map((m) => m[1])).toEqual([
		"/example/5",
		"/example/6",
	]);

	// Labelling the issue `quest` takes it off the backlog at the next sweep.
	const untriaged = github.issues.get(`${EXAMPLE}/20`);
	if (!untriaged) throw new Error("no issue 20");
	untriaged.labels = ["quest"];
	await object(EXAMPLE).sweep(Date.now());
	await settle();
	expect(count(await alice.page(), "issue")).toBe(0);
});

test("the stuck lists say what each waits on, why it was dropped, and how long each claim has been quiet", async () => {
	const alice = await installed();
	const waiting = await alice.page("/list?kind=quest&state=waiting");
	expect(waiting).toContain("Maintainer: pick a name");
	expect(waiting).toContain("moq-dev/moq: release 1.0");
	expect(waiting).toContain('href="/example/q/m0/asks"');
	const handed = await alice.page("/list?kind=pull&state=waiting");
	expect(handed).toContain("Maintainer: merge now or later?");
	expect(handed).toContain('href="/example/2"');

	const dropped = await alice.page("/list?kind=dropped");
	expect(dropped).toContain("dropped: failed checks");
	expect(dropped).toContain("failing: test");

	// The branch-only claim shows no activity, so it leads; then each draft by when it was last active.
	const quiet = main(await alice.page("/list?kind=quiet"));
	const links = [...quiet.matchAll(/<li><div[^>]*><a href="([^"]+)"/g)].map((m) => m[1]);
	expect(links).toEqual(["https://github.com/moq-dev/example/tree/quest/m0/blocked", "/example/1", "/other/1"]);
	expect(quiet).toContain("last active 0m ago");
});

test("pages read each repository's index from its object, and one that fails fails the page rather than hiding its rows", async () => {
	const alice = await installed();
	// D1 holds no index rows, so a page that read them there would show neither repository.
	for (const table of ["quests", "pulls", "prompts"])
		expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first("n"), table).toBe(0);
	const home = await alice.page();
	expect(count(home, "quest", "ready", "moq-dev/example")).toBe(1);
	expect(count(home, "quest", "ready", "kixel-ai/other")).toBe(1);
	const drafts = main(await alice.page("/list?kind=pull&state=draft"));
	expect(drafts).toContain('href="/example/1"');
	expect(drafts).toContain('href="/other/1"');

	// One repository's object failing its read fails each page that fans out to it.
	await runInDurableObject(object(OTHER), (_, state) => state.storage.sql.exec("ALTER TABLE pulls RENAME TO gone"));
	for (const path of ["/", "/list?kind=pull&state=draft", "/inbox"])
		expect((await alice.fetch(path)).status, path).toBe(500);
	// Acting on one prompt, or viewing one repository's inbox, reads only its own repository, so the other's failure does
	// not stop it; and a page that shows none of its rows shows the header's count as unknown rather than failing.
	expect((await alice.post(`/inbox/${EXAMPLE}/999999`, { text: "yes" })).status).toBe(404);
	expect((await alice.post(`/inbox/${EXAMPLE}/999999/dismiss`)).status).toBe(404);
	const scoped = await alice.page("/inbox?repo=moq-dev/example");
	// Its Repository filter still switches straight to the other, named without reading it, so it shows no count.
	expect(scoped).toMatch(/href="\/inbox\?[^"]*repo=kixel-ai%2Fother"[^>]*><span[^>]*>kixel-ai\/other<\/span><\/a>/);
	expect((await alice.post("/inbox/recommended", { take: `${EXAMPLE}:999999:Yes` })).status).toBe(302);
	expect(scoped).toContain('title="Could not be counted"');
	// An account page counts nothing.
	expect(await alice.page("/tokens")).not.toMatch(/Inbox<span/);
	// The same pages without it, for a person who cannot read it, still answer.
	const bob = await signIn("bob");
	expect((await bob.fetch("/")).status).toBe(200);

	await runInDurableObject(object(OTHER), (_, state) => state.storage.sql.exec("ALTER TABLE gone RENAME TO pulls"));
});

test("a webhook that readies a draft changes both numbers on an open page", async () => {
	const alice = await installed();
	const before = await alice.page();
	const next = await socket(alice);

	github.setPull(EXAMPLE, { number: 1, draft: false });
	await deliver("pull_request", {
		action: "ready_for_review",
		installation,
		repository: repository(EXAMPLE),
		pull_request: { number: 1 },
	});
	await settle();
	expect(await next()).toBe("changed");

	// The page reads itself again on that message.
	const after = await alice.page();
	expect(count(after, "pull", "draft")).toBe((count(before, "pull", "draft") ?? 0) - 1);
	for (const repo of ["moq-dev/example", undefined])
		expect(count(after, "pull", "review", repo)).toBe((count(before, "pull", "review", repo) ?? 0) + 1);
});

test("a person sees only the repositories of the accounts they belong to", async () => {
	await installed();
	const bob = await signIn("bob");
	const home = await bob.page();
	expect(home).toContain("moq-dev/example");
	expect(home).not.toContain("kixel-ai/other");
	expect(count(home, "quest", "ready")).toBe(1);
	expect(count(home, "pull", "review")).toBe(1);
	expect(await bob.page("/list?kind=pull&state=review")).not.toContain("kixel-ai/other");
	expect((await bob.fetch("/list?kind=pull&state=review&repo=kixel-ai/other")).status).toBe(404);
	expect(await readersOf(env, OTHER)).toEqual([1]);

	// Joining the account on GitHub sends this App no webhook; his next request once his memberships are old finds it.
	github.memberships.set("kixel-ai/bob", "member");
	expect(await bob.page()).not.toContain("kixel-ai/other");
	later();
	expect(await bob.page()).toContain("kixel-ai/other");
	expect((await readersOf(env, OTHER))?.sort()).toEqual([1, 2]);

	// Losing it hides the repository again, to him and his open page.
	const next = await socket(bob);
	github.memberships.set("kixel-ai/bob", "none");
	later();
	expect(await bob.page()).not.toContain("kixel-ai/other");
	const silent = new Promise<string>((resolve) => setTimeout(() => resolve("silent"), 5000));
	expect(await Promise.race([next(), silent])).toBe("changed");
});

test("a socket opens only for a signed-in page on this origin", async () => {
	const alice = await installed();
	expect((await new Browser().fetch("/live", { headers: { Upgrade: "websocket", Origin: ORIGIN } })).status).toBe(302);
	const res = await alice.fetch("/live", { headers: { Upgrade: "websocket", Origin: "https://evil.example" } });
	expect(res.status).toBe(403);
	expect((await alice.fetch("/live")).status).toBe(426);
});

test("one person keeps a bounded number of pages live, and the next is told why rather than retrying", async () => {
	await installed();
	// Someone no other test opens a page for, since an earlier test's sockets may still be open.
	github.users.set("dave", 4);
	const dave = await signIn("dave");
	/** Opens one of dave's pages' sockets, with the close code it ends with and the first message it hears. */
	const open = async () => {
		const res = await dave.fetch("/live", { headers: { Upgrade: "websocket", Origin: ORIGIN } });
		expect(res.status).toBe(101);
		const ws = res.webSocket;
		if (!ws) throw new Error("no socket");
		const closed = new Promise<number>((resolve) => ws.addEventListener("close", (event) => resolve(event.code)));
		const heard = new Promise<string>((resolve) =>
			ws.addEventListener("message", (event) => resolve(String(event.data))),
		);
		ws.accept();
		// Wrapped, since an async function returning a promise would wait for it.
		return { closed, heard };
	};
	const live = [];
	for (let i = 0; i < PAGES; i++) live.push(await open());
	expect(await (await open()).closed).toBe(FULL);
	await notify(env, [4]);
	expect(await Promise.all(live.map((page) => page.heard))).toEqual(live.map(() => "changed"));
});

test("an unknown list, page, or malformed repository is not found", async () => {
	const alice = await installed();
	for (const path of [
		"/list?kind=quest&state=nope",
		"/list?kind=nope",
		"/list?kind=quiet&state=ready",
		"/list?kind=quiet&repo=moq-dev",
		"/list?kind=quiet&repo=moq-dev/missing",
		"/list?kind=quiet&page=0",
		"/list?kind=quiet&page=01",
		"/list?kind=quiet&page=1.5",
		"/inbox?repo=moq-dev/missing",
	])
		expect((await alice.fetch(path)).status, path).toBe(404);
	// The list of what waited on the maintainer is the inbox now.
	for (const [path, to] of [
		["/list?kind=you", "/inbox"],
		["/list?kind=you&repo=moq-dev/example", "/inbox?repo=moq-dev%2Fexample"],
	]) {
		const res = await alice.fetch(path ?? "");
		expect([res.status, res.headers.get("Location")], path).toEqual([301, to]);
	}
});

test("a repository moving to another installation is read by the members of the account it moved to", async () => {
	const alice = await installed();
	github.installations.set(INSTALLATION, {
		account: "moq-dev",
		repositories: new Set([EXAMPLE, OTHER]),
		suspended: false,
	});
	github.installations.set(second.id, { account: "kixel-ai", repositories: new Set(), suspended: false });
	await deliver("installation", { action: "created", installation });
	await deliver("installation", { action: "created", installation: second });
	await settle();
	// Bob belongs to moq-dev alone, so he reads it there, and nobody of kixel-ai alone does.
	const bob = await signIn("bob");
	expect(await bob.page()).toContain("kixel-ai/other");
	expect(await alice.page()).toContain("kixel-ai/other");
});
