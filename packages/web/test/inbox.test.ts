import {
	applyD1Migrations,
	createExecutionContext,
	createScheduledController,
	env,
	SELF,
	waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import * as auth from "../src/auth";
import * as fanout from "../src/fanout";
import * as inbox from "../src/inbox";
import worker from "../src/index";
import { Browser } from "./browser";
import { FakeGitHub } from "./fake-github";
import { expectRebuilt, resetRaw } from "./raw";
import { drainAll, elapse, sweepFails } from "./runs";

const REPO = 100;
/** The repository's index, in its object. */
const index = () => fanout.index(env, REPO);
const INSTALLATION = 7;
let github: FakeGitHub;
let deliveries = 0;
let alice: Browser;

const TREE = {
	"quest/README.md": "# Example\n\n## Goal\n\nShip it.\n",
	"quest/m0/README.md": "# m0\n\n## Goal\n\nFirst.\n",
	"quest/m0/asks.md":
		"# [L] Asks\n\n## Goal\n\nDecide.\n\n## Plan\n\nNames are hard.\n\n## Waiting\n\n- Maintainer: pick a name\n  - kixel (Recommended) - short\n  - quest\n- moq-dev/moq: release 1.0\n",
	"quest/m0/after.md": "# [S] After\n\n## Goal\n\nNext.\n\n## Required\n\n- [Asks](/quest/m0/asks.md) - its name\n",
	"quest/m1/README.md": "# m1\n\n## Goal\n\nLater.\n",
	"quest/m1/later.md": "# [S] Later\n\n## Goal\n\nWait.\n\n## Waiting\n\n- Maintainer: decide later\n",
};

/** Draft #1's item as its prompt asks it, which an answer's comment quotes. */
const MERGE = "merge now or later? Choices: Now (Recommended); Later";

const installation = { id: INSTALLATION, account: { login: "moq-dev" } };
const repository = { id: REPO, name: "example", owner: { login: "moq-dev" } };

async function deliver(event: string, payload: object): Promise<void> {
	const body = JSON.stringify({ sender: { login: "alice" }, ...payload });
	const res = await SELF.fetch("https://kixel.quest/github/webhook", {
		method: "POST",
		body,
		headers: {
			"Content-Type": "application/json",
			"X-GitHub-Event": event,
			"X-GitHub-Delivery": `delivery-${++deliveries}`,
			"X-Hub-Signature-256": await github.sign(body),
		},
	});
	expect(res.status).toBe(200);
}

/** Runs the reads the webhooks asked for, as the repository's alarm does. */
function settle(): Promise<boolean> {
	return elapse(env.REPOSITORY.get(env.REPOSITORY.idFromName(String(REPO))));
}

/** Runs the slow reconcile, as the cron does; a failed read fails it. */
async function sweep(): Promise<void> {
	const ctx = createExecutionContext();
	await worker.scheduled(createScheduledController({ cron: "*/15 * * * *" }), env, ctx);
	await waitOnExecutionContext(ctx);
	await drainAll();
}

async function push(files: Record<string, string | null>): Promise<void> {
	await github.push(REPO, files);
	await deliver("push", { ref: "refs/heads/main", installation, repository });
	await settle();
}

/** Every prompt row, by message. */
async function prompts() {
	const { results } = await index()
		.prepare("SELECT id, quest, pull, message, present, answer, answered_by FROM prompts ORDER BY id")
		.all<{
			id: number;
			quest: string | null;
			pull: number | null;
			message: string;
			present: number;
			answer: string | null;
			answered_by: number | null;
		}>();
	// By question, a decision's choices left out.
	return Object.fromEntries(results.map((row) => [row.message.replace(/ Choices: .*$/s, ""), row]));
}

async function id(message: string): Promise<number> {
	const found = (await prompts())[message];
	if (!found) throw new Error(`no prompt "${message}"`);
	return found.id;
}

/** The messages the inbox shows as waiting, in its order, from its prompts' tabs as lists. */
async function shown(browser = alice): Promise<string[]> {
	const messages: string[] = [];
	for (const tab of ["decisions", "actions", "forks"]) {
		const html = await browser.page(`/inbox?tab=${tab}&view=list`);
		for (const m of html.matchAll(
			/<li data-item="prompt-[^"]+"[\s\S]*?class="block min-w-0 truncate font-medium">([^<]*)<\/a>/g,
		))
			messages.push(m[1] ?? "");
	}
	return messages;
}

/** The waiting prompts' messages in the inbox's order, across its queues. */
async function ordered(): Promise<string[]> {
	return (await inbox.list(env, 1)).map(inbox.question);
}

/** A PR's comments, each answer's hidden send marker checked and dropped. */
function comments(number: number) {
	return (github.repos.get(REPO)?.pulls.get(number)?.comments ?? []).map((comment) => {
		const marker = /\n<!-- kixel\.quest answer [\w-]+ -->\n$/;
		if (comment.author !== undefined) expect(comment.body).toMatch(marker);
		return { ...comment, body: comment.body.replace(marker, "") };
	});
}

beforeAll(() => applyD1Migrations(env.DB, env.TEST_MIGRATIONS));

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"], now: new Date("2030-03-04T12:00:00Z") });
	github = new FakeGitHub();
	github.users.set("alice", 1);
	github.users.set("bob", 2);
	await github.useAppKey();
	vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => github.fetch(input, init));
	await env.REPOSITORY.get(env.REPOSITORY.idFromName(String(REPO))).remove(REPO, INSTALLATION);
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
	await github.createRepo(REPO, "moq-dev", "example", TREE);
	// A handed-back draft carrying a quest, one carrying none, a draft its starter holds, and a ready PR's leftover.
	github.setPull(REPO, {
		number: 1,
		draft: true,
		head: "quest/m0/asks",
		body: "Done.\n\n## Waiting\n\n- Maintainer: merge now or later?\n  - Now (Recommended)\n  - Later\n",
	});
	github.setPull(REPO, {
		number: 2,
		draft: true,
		repository: "someone/example",
		body: "## Waiting\n\n- Maintainer: ask @carol first?\n  - Yes (Recommended)\n  - No\n",
	});
	github.setPull(REPO, { number: 3, draft: true, body: "Working on it." });
	github.setPull(REPO, { number: 4, body: "## Waiting\n\n- Maintainer: stale\n" });
	github.installations.set(INSTALLATION, { account: "moq-dev", repositories: new Set([REPO]), suspended: false });
	await deliver("installation", { action: "created", installation });
	await settle();

	await auth.join(env, { id: 1, login: "alice" }, Date.now());
	await env.DB.prepare("UPDATE people SET admin = 1 WHERE github_id = 1").run();
	alice = new Browser();
	expect((await alice.signIn(github, "alice")).headers.get("Location")).toBe("/");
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

test("a reconcile sweep's reads are attributed to routes, each of a shape the route table knows", async () => {
	// The fake sends no rate limit headers, without which a response is attributed to no window.
	let used = 0;
	vi.mocked(fetch).mockImplementation(async (input, init) => {
		const res = await github.fetch(input, init);
		const headers = new Headers(res.headers);
		if (res.status !== 304) used++;
		const resource = new URL(String(input)).pathname === "/graphql" ? "graphql" : "core";
		for (const [name, value] of Object.entries({ resource, limit: "5000", used, reset: 1_900_000_000 }))
			headers.set(`x-ratelimit-${name}`, String(value));
		return new Response(res.body, { status: res.status, headers });
	});
	await env.DB.batch(
		["github_windows", "github_spend", "github_routes"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
	);
	// The next day's, which reads everything it can, over a base and a pull request that moved without a delivery.
	await github.push(REPO, { "quest/m0/added.md": "# [S] Added\n\n## Goal\n\nIt.\n" });
	github.setPull(REPO, { number: 3, draft: true, body: "Still working on it." });
	vi.setSystemTime(Date.now() + 24 * 3600 * 1000);
	await sweep();
	const { results } = await env.DB.prepare(
		"SELECT route, requests FROM github_routes WHERE caller = 'reconcile' ORDER BY route",
	).all<{ route: string; requests: number }>();
	expect(results.length).toBeGreaterThan(0);
	expect(results.filter((r) => r.route.includes("UNKNOWN"))).toEqual([]);
	// A second way to the same count: what the routes cost is what `github_spend` holds.
	const sum = (table: string) =>
		env.DB.prepare(`SELECT SUM(requests) AS n FROM ${table} WHERE caller = 'reconcile'`).first<number>("n");
	expect(await sum("github_routes")).toBeGreaterThan(0);
	expect(await sum("github_routes")).toBe(await sum("github_spend"));
});

test("each maintainer item of a quest and of a handed-back draft appears once, in quest waiting's order", async () => {
	const order = ["pick a name", "merge now or later?", "decide later", "ask @carol first?"];
	expect(await shown()).toEqual(order);
	expect(await alice.page("/")).toMatch(/>Inbox<span [^>]*>4<\/span>/);

	// Reading everything again changes nothing.
	await push({ "README.md": "# Example\n" });
	expect(await shown()).toEqual(order);
	expect(Object.keys(await prompts())).toHaveLength(4);
});

test("answering a draft's item posts one comment as the person and marks the prompt answered", async () => {
	const prompt = await id("merge now or later?");
	expect((await alice.post(`/inbox/${REPO}/${prompt}`, { choice: "", text: "  Merge now.  " })).status).toBe(400);
	const res = await alice.post(`/inbox/${REPO}/${prompt}`, { text: "  Merge now.  " });
	expect(res.status).toBe(302);
	expect(comments(1)).toEqual([{ body: `> ${MERGE}\n\nMerge now.\n`, at: expect.any(String), author: "alice" }]);
	expect((await prompts())["merge now or later?"]).toMatchObject({
		answer: JSON.stringify({ choice: null, text: "Merge now." }),
		answered_by: 1,
	});
	expect(await shown()).not.toContain("merge now or later?");
	expect(await alice.page("/inbox?tab=history&past=answered")).toContain("Merge now.");

	// A second submit, as from a double tap, posts nothing more.
	expect((await alice.post(`/inbox/${REPO}/${prompt}`, { choice: "Now" })).status).toBe(404);
	// The comment's own webhook re-reads the draft, which still holds the item until its session acts on it.
	await deliver("issue_comment", {
		action: "created",
		installation,
		repository,
		issue: { number: 1, pull_request: {} },
	});
	await settle();
	expect(comments(1)).toHaveLength(1);
	expect(await shown()).not.toContain("merge now or later?");

	// A quest's item needs no comment.
	expect((await alice.post(`/inbox/${REPO}/${await id("pick a name")}`, { text: "kixel" })).status).toBe(302);
	expect(github.log.filter((r) => r.method === "POST" && r.path.includes("/comments"))).toHaveLength(1);
});

test("a draft's answer GitHub took but the index failed to record is recorded on the retry, not posted twice", async () => {
	const prompt = await id("merge now or later?");
	await index()
		.prepare(
			"CREATE TRIGGER down BEFORE UPDATE OF answered_at ON prompts BEGIN SELECT RAISE(ABORT, 'the index is down'); END",
		)
		.run();
	expect((await alice.post(`/inbox/${REPO}/${prompt}`, { text: "Merge now." })).status).toBe(502);
	expect(comments(1).map((c) => c.body)).toEqual([`> ${MERGE}\n\nMerge now.\n`]);
	expect(await shown()).toContain("merge now or later?");
	await index().prepare("DROP TRIGGER down").run();

	// Answered again differently, it records the answer GitHub already holds and says so.
	const res = await alice.post(`/inbox/${REPO}/${prompt}`, { choice: "Now" });
	expect(res.status).toBe(409);
	expect(await res.text()).toContain("An earlier answer was already posted on the draft");
	expect(comments(1)).toHaveLength(1);
	expect((await prompts())["merge now or later?"]).toMatchObject({
		answer: JSON.stringify({ choice: null, text: "Merge now." }),
		answered_by: 1,
	});
	expect(await shown()).not.toContain("merge now or later?");
});

test("taking every recommendation says which drafts kept an earlier answer GitHub already took", async () => {
	const prompt = await id("merge now or later?");
	await index()
		.prepare(
			"CREATE TRIGGER down BEFORE UPDATE OF answered_at ON prompts BEGIN SELECT RAISE(ABORT, 'the index is down'); END",
		)
		.run();
	expect((await alice.post(`/inbox/${REPO}/${prompt}`, { text: "Merge now." })).status).toBe(502);
	await index().prepare("DROP TRIGGER down").run();
	// The person who sent it has since been removed.
	await index()
		.prepare("UPDATE prompts SET sending = json_set(sending, '$.person', 999) WHERE id = ?")
		.bind(prompt)
		.run();

	const res = await alice.fetch("/inbox/recommended", {
		method: "POST",
		body: new URLSearchParams([["take", `${REPO}:${prompt}:Now`]]),
		headers: { Origin: "https://kixel.quest" },
	});
	expect(res.status).toBe(409);
	expect(await res.text()).toContain("merge now or later?: An earlier answer was already posted on the draft");
	expect(comments(1)).toHaveLength(1);
	expect((await prompts())["merge now or later?"]).toMatchObject({
		answer: JSON.stringify({ choice: null, text: "Merge now." }),
		answered_by: null,
	});
});

test("a draft's answer whose comment GitHub refused is posted on the retry, though an older one has its words", async () => {
	// The same answer to the same item, from an earlier time the draft asked it.
	const old = {
		body: `> ${MERGE}\n\nMerge now.\n\n<!-- kixel.quest answer earlier -->\n`,
		at: "",
		author: "alice",
	};
	github.setPull(REPO, { number: 1, comments: [old] });
	const prompt = await id("merge now or later?");
	github.down = "/issues/1/comments";
	expect((await alice.post(`/inbox/${REPO}/${prompt}`, { text: "Merge now." })).status).toBe(502);
	github.down = null;
	expect(comments(1)).toHaveLength(1);
	expect((await alice.post(`/inbox/${REPO}/${prompt}`, { text: "Merge now." })).status).toBe(302);
	expect(comments(1).map((c) => c.body)).toEqual([`> ${MERGE}\n\nMerge now.\n`, `> ${MERGE}\n\nMerge now.\n`]);
});

test("answering tells the open pages of the repository's maintainers", async () => {
	const res = await alice.fetch("/live", { headers: { Upgrade: "websocket", Origin: "https://kixel.quest" } });
	expect(res.status).toBe(101);
	const ws = res.webSocket;
	if (!ws) throw new Error("no socket");
	ws.accept();
	const told = new Promise((resolve) => ws.addEventListener("message", resolve, { once: true }));
	expect((await alice.post(`/inbox/${REPO}/${await id("pick a name")}`, { text: "kixel" })).status).toBe(302);
	await told;
	expect(await alice.page("/")).toMatch(/>Inbox<span [^>]*>3<\/span>/);
});

test("an answer must be one of the options or the person's own words, within its limit", async () => {
	const prompt = await id("pick a name");
	expect((await alice.post(`/inbox/${REPO}/${prompt}`, { choice: "Something else" })).status).toBe(400);
	expect((await alice.post(`/inbox/${REPO}/${prompt}`, { text: "   " })).status).toBe(400);
	expect((await alice.post(`/inbox/${REPO}/${prompt}`, { text: "x".repeat(4001) })).status).toBe(400);
	expect((await prompts())["pick a name"]?.answer).toBeNull();
});

/** The inbox's card for prompt `id`, as a link to it opens it in its tab's deck. */
async function card(id: number): Promise<string> {
	const html = await alice.page(`/inbox?item=prompt-${REPO}-${id}`);
	const start = html.indexOf(`id="prompt-${REPO}-${id}"`);
	expect(start, `prompt ${id}'s card`).toBeGreaterThan(-1);
	return html.slice(start, html.indexOf("</section>", start));
}

/** The decisions' preview of taking every recommendation. */
function preview(): Promise<string> {
	return alice.page("/inbox?tab=decisions&take=1");
}

/** The choices a card's buttons offer, as their HTML spells them. */
function choices(html: string): string[] {
	return [...html.matchAll(/name="choice" value="([^"]*)"/g)].map((m) => m[1] ?? "");
}

test("a decision offers its choices with the recommended one marked, an action how it went, and prose only words", async () => {
	await push({
		"quest/m1/later.md": `${TREE["quest/m1/later.md"]}- Maintainer (PC): reboot fedora\n- Maintainer (PC): wipe fedora\n`,
	});
	const html = await preview();
	expect(html).not.toContain("Take the recommendation");

	const decision = await card(await id("pick a name"));
	expect(choices(decision)).toEqual(["kixel", "quest"]);
	expect(decision).toMatch(/value="kixel" class="[^"]*bg-fg/);
	expect(decision).not.toMatch(/value="quest" class="[^"]*bg-fg/);
	expect(decision.match(/Recommended/g)).toHaveLength(1);
	expect(decision).toContain("short");

	const action = await card(await id("reboot fedora"));
	expect(choices(action)).toEqual(["Done", "Drop"]);
	// Its Skip defers it, and takes the deck's `s` from Next.
	expect(action).toMatch(/\/defer" data-key="s"[^>]*>\s*Skip</);
	expect(await alice.page(`/inbox?item=prompt-${REPO}-${await id("reboot fedora")}`)).toMatch(
		/rel="next" data-key="j" /,
	);
	expect(action).toMatch(/value="Drop"[^>]*data-confirm="Drop this wait\?/);
	expect(action).not.toContain("Recommended");

	const prose = await card(await id("decide later"));
	expect(choices(prose)).toEqual([]);
	expect(prose).toContain(">Defer<");
	expect(prose).toContain('name="text"');

	// Neither an action nor prose is taken with every recommendation.
	const takes = [...html.matchAll(/name="take" value="-?\d+:(\d+):/g)].map((m) => Number(m[1]));
	expect(takes).toEqual([await id("pick a name"), await id("merge now or later?")]);

	// An action's report takes a note beside it.
	const reboot = await id("reboot fedora");
	expect((await alice.post(`/inbox/${REPO}/${reboot}`, { choice: "Drop", text: "sold it" })).status).toBe(302);
	expect((await prompts())["reboot fedora"]?.answer).toBe(JSON.stringify({ choice: "Drop", text: "sold it" }));
});

test("an action stored with older labels offers today's, so Drop still confirms", async () => {
	await push({ "quest/m1/later.md": `${TREE["quest/m1/later.md"]}- Maintainer (PC): reboot fedora\n` });
	const prompt = await id("reboot fedora");
	const old = ["Done / I'll do it now", "Drop the wait"].map((label) => ({
		label,
		description: null,
		recommended: false,
	}));
	await index().prepare("UPDATE prompts SET options = ? WHERE id = ?").bind(JSON.stringify(old), prompt).run();
	const action = await card(prompt);
	expect(choices(action)).toEqual(["Done", "Drop"]);
	expect(action).toMatch(/value="Drop"[^>]*data-confirm="Drop this wait\?/);
	expect((await alice.post(`/inbox/${REPO}/${prompt}`, { choice: "Drop the wait" })).status).toBe(400);
});

test("a prompt stored with the generic recommendation of before offers no choice until the index rewrites it", async () => {
	const prompt = await id("decide later");
	await index()
		.prepare("UPDATE prompts SET kind = 'decision', options = ? WHERE id = ?")
		.bind(JSON.stringify([{ label: "Take the recommendation", recommended: true }]), prompt)
		.run();
	const html = await preview();
	expect(choices(await card(prompt))).toEqual([]);
	expect(html).not.toContain(`name="take" value="${REPO}:${prompt}:`);
	expect((await alice.post(`/inbox/${REPO}/${prompt}`, { choice: "Take the recommendation" })).status).toBe(400);
	expect((await alice.post(`/inbox/${REPO}/${prompt}`, { text: "Later." })).status).toBe(302);
});

test("deferring hides a prompt from the person's inbox and counts until its time passes or its item changes", async () => {
	const prompt = await id("decide later");
	expect((await alice.post(`/inbox/${REPO}/${prompt}/defer`, { kind: "prose", days: "2" })).status).toBe(400);
	expect((await alice.post(`/inbox/${REPO}/${prompt}/defer`, { kind: "prose", days: "1" })).status).toBe(302);
	expect(await shown()).toEqual(["pick a name", "merge now or later?", "ask @carol first?"]);
	expect(await alice.page("/")).toMatch(/>Inbox<span [^>]*>3<\/span>/);
	expect(await alice.page("/inbox?tab=history&past=deferred")).toContain(`action="/inbox/${REPO}/${prompt}/undefer"`);
	// Deferred, it is not answered from a page left open on it.
	expect((await alice.post(`/inbox/${REPO}/${prompt}`, { text: "Now." })).status).toBe(404);
	// Another maintainer's inbox still holds it.
	const bob = new Browser();
	await bob.signIn(github, "bob");
	expect(await shown(bob)).toContain("decide later");

	// Its day passes.
	vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000);
	expect(await shown()).toContain("decide later");

	// Deferred again, it comes back by hand.
	expect((await alice.post(`/inbox/${REPO}/${prompt}/defer`, { kind: "prose", days: "7" })).status).toBe(302);
	expect(await shown()).not.toContain("decide later");
	expect((await alice.post(`/inbox/${REPO}/${prompt}/undefer`)).status).toBe(302);
	expect(await shown()).toContain("decide later");
	expect((await alice.post(`/inbox/${REPO}/${prompt}/undefer`)).status).toBe(404);

	// Deferred again, it comes back once its item asks as another kind.
	expect((await alice.post(`/inbox/${REPO}/${prompt}/defer`, { kind: "prose", days: "7" })).status).toBe(302);
	await push({
		"quest/m1/later.md": TREE["quest/m1/later.md"].replace(
			"Maintainer: decide later",
			"Maintainer (action): decide later",
		),
	});
	expect(await shown()).toContain("decide later");
	expect(await id("decide later")).toBe(prompt);
	// A page left open on it as prose defers nothing.
	expect((await alice.post(`/inbox/${REPO}/${prompt}/defer`, { kind: "prose", days: "1" })).status).toBe(404);
	expect(await shown()).toContain("decide later");
	await push({ "quest/m1/later.md": TREE["quest/m1/later.md"] });

	// Deferred again, it comes back reworded, as a new prompt.
	expect((await alice.post(`/inbox/${REPO}/${prompt}/defer`, { kind: "prose", days: "3" })).status).toBe(302);
	await push({ "quest/m1/later.md": TREE["quest/m1/later.md"].replace("decide later", "decide much later") });
	expect(await shown()).toContain("decide much later");
	expect((await alice.post(`/inbox/${REPO}/${prompt}/defer`, { kind: "prose", days: "1" })).status).toBe(404);
});

test("a queue tab reads only what waits, which its header counts, and the history tab reads what left", async () => {
	const prompt = await id("decide later");
	expect((await alice.post(`/inbox/${REPO}/${prompt}/defer`, { kind: "prose", days: "1" })).status).toBe(302);
	const parts = (res: Response) =>
		(res.headers.get("Server-Timing") ?? "").split(", ").map((part) => part.split(";")[0]);
	const queue = await alice.fetch("/inbox");
	expect(parts(queue)).toEqual(expect.arrayContaining(["prompts", "ready", "problems"]));
	// Neither the skipped cards nor a header read beside the page's own.
	expect(parts(queue)).not.toContain("skipped");
	expect(parts(queue)).not.toContain("header");
	const page = await queue.text();
	expect(page).toMatch(/>Inbox<span [^>]*>3<\/span>/);
	expect(page).not.toContain(`action="/inbox/${REPO}/${prompt}/undefer"`);
	const history = await alice.fetch("/inbox?tab=history&past=deferred");
	expect(parts(history)).toContain("skipped");
	const past = await history.text();
	expect(past).toMatch(/>Inbox<span [^>]*>3<\/span>/);
	expect(past).toContain(`action="/inbox/${REPO}/${prompt}/undefer"`);
	// One repository's page counts every repository's inbox in its header, beside its own reads.
	expect(parts(await alice.fetch("/inbox?repo=moq-dev/example"))).toContain("header");
});

test("an answer's comment breaks mentions in the item and in its author's choice, never in the person's words", () => {
	const body = inbox.comment("ask @carol?", { choice: "ping @carol", text: "cc @dave" }, "send");
	expect(body).toBe("> ask @\u200bcarol?\n\nping @\u200bcarol\n\ncc @dave\n\n<!-- kixel.quest answer send -->\n");
});

test("Explain it first shows a draft's summary and the Goal and Plan of its quest or the prompt's own", async () => {
	const draft = await card(await id("merge now or later?"));
	expect(draft).toContain("Explain it first");
	expect(draft).toContain("<p>Done.</p>");
	expect(draft).toContain(">quest/m0/asks.md</a>");
	expect(draft).toContain("<p>Decide.</p>");
	expect(draft).toContain("<p>Names are hard.</p>");

	const quest = await card(await id("decide later"));
	expect(quest).toContain("<p>Wait.</p>");
	expect(quest).not.toContain("Pull request");

	const fork = await card(await id("ask @carol first?"));
	expect(fork).toContain("Its body has no summary.");
	expect(fork).toContain("Its branch claims no quest");
});

test("taking every recommendation answers each decision its preview showed with the choice it showed", async () => {
	const fork = await card(await id("ask @carol first?"));
	expect(fork).toContain("from a fork, so only answered on its own");
	// A fork's author wrote its `(Recommended)`, so its card marks no choice as the one to take.
	expect(fork).toContain('value="Yes"');
	expect(fork).not.toContain("Recommended");
	expect(await card(await id("pick a name"))).toContain("Recommended");
	expect(await alice.page("/inbox?tab=decisions")).toContain("Take every recommendation (2)");
	const html = await preview();
	// The preview names each decision's repository, title, and choice; never the fork's, nor prose, which has none.
	const takes = [...html.matchAll(/name="take" value="([^"]+)"/g)].map((m) => m[1] ?? "");
	expect(takes).toEqual([`${REPO}:${await id("pick a name")}:kixel`, `${REPO}:${await id("merge now or later?")}:Now`]);
	expect(html).toContain("Take every recommendation (2)");
	expect(html).toContain('moq-dev/example · [L] Asks: <span class="md">pick a name</span> → <strong>kixel</strong>');
	expect(html).toContain(
		'moq-dev/example · #1 PR 1: <span class="md">merge now or later?</span> → <strong>Now</strong>',
	);
	// An item that arrives after the page was shown is not taken unseen, nor is the fork's if its id is sent, nor
	// prose's, nor a choice other than the recommended one.
	await push({
		"quest/m1/later.md": `${TREE["quest/m1/later.md"]}- Maintainer: one more\n  - A (Recommended)\n  - B\n`,
	});
	takes.push(
		`${REPO}:${await id("ask @carol first?")}:Yes`,
		`${REPO}:${await id("decide later")}:Take the recommendation`,
		`${REPO}:${await id("one more")}:B`,
	);

	const body = new URLSearchParams(takes.map((value) => ["take", value]));
	const res = await alice.fetch("/inbox/recommended", {
		method: "POST",
		body,
		headers: { Origin: "https://kixel.quest" },
	});
	expect(res.status).toBe(302);
	const rows = await prompts();
	expect(rows["pick a name"]?.answer).toBe(JSON.stringify({ choice: "kixel", text: null }));
	expect(rows["merge now or later?"]?.answer).toBe(JSON.stringify({ choice: "Now", text: null }));
	for (const message of ["decide later", "one more", "ask @carol first?"]) expect(rows[message]?.answer).toBeNull();
	expect(await shown()).toEqual(["decide later", "one more", "ask @carol first?"]);
	expect(comments(1).map((c) => c.body)).toEqual([`> ${MERGE}\n\nNow\n`]);
	expect(comments(2)).toEqual([]);

	// Answered on its own, a mention in someone else's text pings no one.
	await alice.post(`/inbox/${REPO}/${await id("ask @carol first?")}`, { choice: "Yes" });
	expect(comments(2).map((c) => c.body)).toEqual(["> ask @\u200bcarol first? Choices: Yes (Recommended); No\n\nYes\n"]);
});

test("an item removed from its quest or draft drops its prompt, and an answered one keeps its answer", async () => {
	expect((await alice.post(`/inbox/${REPO}/${await id("decide later")}`, { text: "Not yet." })).status).toBe(302);

	await push({
		"quest/m0/asks.md": "# [L] Asks\n\n## Goal\n\nDecide.\n",
		"quest/m1/later.md": "# [S] Later\n\n## Goal\n\nWait.\n",
	});
	github.setPull(REPO, { number: 1, draft: false });
	await deliver("pull_request", { action: "ready_for_review", installation, repository, pull_request: { number: 1 } });
	await settle();

	expect(await shown()).toEqual(["ask @carol first?"]);
	const rows = await prompts();
	expect(rows["pick a name"]).toBeUndefined();
	expect(rows["merge now or later?"]).toBeUndefined();
	expect(rows["decide later"]).toMatchObject({
		present: 0,
		answer: JSON.stringify({ choice: null, text: "Not yet." }),
	});
	expect(await alice.page("/inbox?tab=history&past=answered")).not.toContain("Not yet.");

	// A page left open names a prompt since removed; a later prompt never takes its id.
	const removed = await id("ask @carol first?");
	github.setPull(REPO, { number: 2, body: "Done." });
	await deliver("pull_request", { action: "edited", installation, repository, pull_request: { number: 2 } });
	await settle();
	await push({ "quest/m0/asks.md": `${TREE["quest/m0/asks.md"]}- Maintainer: a new question\n` });
	expect(await id("a new question")).toBeGreaterThan(removed);
	expect((await alice.post(`/inbox/${REPO}/${removed}`, { text: "Yes." })).status).toBe(404);
	expect((await prompts())["a new question"]?.answer).toBeNull();
});

test("an answered item that leaves and comes back is asked anew", async () => {
	const draft = await id("merge now or later?");
	const quest = await id("decide later");
	expect((await alice.post(`/inbox/${REPO}/${draft}`, { text: "Merge now." })).status).toBe(302);
	expect((await alice.post(`/inbox/${REPO}/${quest}`, { text: "Not yet." })).status).toBe(302);

	// The draft goes ready and the quest drops its item.
	github.setPull(REPO, { number: 1, draft: false });
	await deliver("pull_request", { action: "ready_for_review", installation, repository, pull_request: { number: 1 } });
	await settle();
	await push({ "quest/m1/later.md": "# [S] Later\n\n## Goal\n\nWait.\n" });
	const rows = await prompts();
	expect(rows["merge now or later?"]).toBeUndefined();
	expect(rows["decide later"]).toMatchObject({
		present: 0,
		answer: JSON.stringify({ choice: null, text: "Not yet." }),
	});

	// Both come back with the same words.
	github.setPull(REPO, { number: 1, draft: true });
	await deliver("pull_request", {
		action: "converted_to_draft",
		installation,
		repository,
		pull_request: { number: 1 },
	});
	await settle();
	await push({ "quest/m1/later.md": TREE["quest/m1/later.md"] });
	expect(await shown()).toEqual(["pick a name", "merge now or later?", "decide later", "ask @carol first?"]);
	const again = await prompts();
	expect(again["merge now or later?"]).toMatchObject({ present: 1, answer: null });
	expect(again["decide later"]).toMatchObject({ present: 1, answer: null });
	expect(again["merge now or later?"]?.id).toBeGreaterThan(draft);
	expect(again["decide later"]?.id).toBeGreaterThan(quest);
	// A page left open on the old question answers nothing.
	expect((await alice.post(`/inbox/${REPO}/${quest}`, { text: "Yes." })).status).toBe(404);
});

test("a sweep whose later read failed still rewrites the prompts once it succeeds", async () => {
	// The push arrives without its webhook, and the claim read after the tree read fails.
	await github.push(REPO, { "quest/m0/asks.md": `${TREE["quest/m0/asks.md"]}- Maintainer: arrived quietly\n` });
	github.down = "/git/matching-refs/";
	await sweepFails(sweep);
	github.down = null;
	await sweep();
	expect(await shown()).toContain("arrived quietly");
});

test("a draft whose row is gone before its prompts are rewritten is not taken with every recommendation", async () => {
	await index().prepare("DELETE FROM pulls WHERE repository_id = ? AND number = 1").bind(REPO).run();
	const html = await preview();
	const ids = [...html.matchAll(/name="take" value="-?\d+:(\d+):/g)].map((m) => Number(m[1]));
	expect(ids).toEqual([await id("pick a name")]);
});

test("someone who reads and pushes to the repository but does not maintain it never sees or answers its prompts", async () => {
	github.repos.get(REPO)?.maintainers.delete("bob");
	const bob = new Browser();
	expect((await bob.signIn(github, "bob")).headers.get("Location")).toBe("/");
	expect(await shown(bob)).toEqual([]);
	expect(await bob.page("/inbox")).toContain("Nothing waits on you.");
	expect(await bob.page("/")).toMatch(/>Inbox<span [^>]*>0<\/span>/);

	const prompt = await id("merge now or later?");
	expect((await bob.post(`/inbox/${REPO}/${prompt}`, { text: "Mine now." })).status).toBe(404);
	expect((await bob.post("/inbox/recommended", { take: `${REPO}:${prompt}:Now` })).status).toBe(302);
	expect((await prompts())["merge now or later?"]?.answer).toBeNull();
	expect(comments(1)).toEqual([]);
});

test("a draft's answer is not posted once its person stops maintaining the repository while it is sent", async () => {
	const prompt = await id("merge now or later?");
	// An earlier send GitHub never took, so this one reads the draft's comments before posting.
	await index()
		.prepare("UPDATE prompts SET sending = ? WHERE id = ?")
		.bind(JSON.stringify({ answer: { choice: null, text: "Later." }, person: 1, send: "lost" }), prompt)
		.run();
	github.beforeRequest = async (method, path) => {
		if (method !== "GET" || !path.endsWith("/issues/1/comments")) return false;
		await env.DB.prepare("UPDATE org_memberships SET role = ? WHERE github_id = 1").bind("member").run();
		return true;
	};
	expect((await alice.post(`/inbox/${REPO}/${prompt}`, { text: "Merge now." })).status).not.toBe(302);
	expect(comments(1)).toEqual([]);
	expect((await prompts())["merge now or later?"]?.answer).toBeNull();
});

test("a person whose token GitHub refuses is signed out and their answer is not stored", async () => {
	github.revokeUser(1);
	const res = await alice.post(`/inbox/${REPO}/${await id("merge now or later?")}`, { text: "Merge now." });
	expect(res.headers.get("Location")).toBe("/");
	expect((await prompts())["merge now or later?"]?.answer).toBeNull();
	expect(comments(1)).toEqual([]);
});

test("a tree quest check rejects still has its prompts, out of order, and the inbox says why", async () => {
	// A PR finished `after.md` while another added a link to it, as merges leave until `quest check --fix`.
	await push({
		"quest/m0/after.md": null,
		"quest/m1/later.md": `${TREE["quest/m1/later.md"]}\n## Required\n\n- [After](/quest/m0/after.md)\n`,
	});
	expect(await settle()).toBe(false);
	expect(await alice.page("/inbox")).toMatch(
		/moq-dev\/example<\/h4><ul[^>]*><li[^>]*>Its quest tree fails quest check/,
	);
	// Unranked, the blocked quest's item follows the rest.
	expect(await ordered()).toEqual(["pick a name", "merge now or later?", "ask @carol first?", "decide later"]);

	await push({ "quest/m1/later.md": TREE["quest/m1/later.md"] });
	expect(await alice.page("/inbox")).not.toContain("fails quest check");
	expect(await ordered()).toEqual(["pick a name", "merge now or later?", "decide later", "ask @carol first?"]);
});

/** Posts a form from an inbox page, as a browser does: its address in the `Referer` header. */
function postFrom(page: string, path: string, form: Record<string, string>): Promise<Response> {
	return alice.fetch(path, {
		method: "POST",
		body: new URLSearchParams(form),
		headers: { Origin: "https://kixel.quest", Referer: `https://kixel.quest${page}` },
	});
}

/** A live region's markup, as the page script compares it. */
function region(html: string, id: string): string {
	const start = html.indexOf(`<div data-live-region="${id}">`);
	expect(start, id).toBeGreaterThan(-1);
	const next = html.indexOf("<div data-live-region=", start + 1);
	return html.slice(start, next < 0 ? html.indexOf("</main>") : next);
}

test("the deck shows one item of its tab, and acting on it moves on to the one it showed next", async () => {
	await push({ "quest/m1/later.md": `${TREE["quest/m1/later.md"]}- Maintainer: one more\n` });
	const [pick, merge, later] = [await id("pick a name"), await id("merge now or later?"), await id("decide later")];
	const html = await alice.page("/inbox");
	// Decisions open, as the first queue with anything; the fork's ask waits in its own tab.
	expect(html).toMatch(/href="\/inbox\?tab=decisions" aria-current="page"[^>]*>Decisions<span[^>]*>4<\/span>/);
	expect(html).toMatch(/href="\/inbox\?tab=forks"[^>]*>Forks<span[^>]*>1<\/span>/);
	expect(html).toMatch(/href="\/inbox\?tab=actions"[^>]*>Human actions<span[^>]*>0<\/span>/);
	expect(html.match(/<section id="prompt-/g)).toHaveLength(1);
	expect(html).toContain(`id="prompt-${REPO}-${pick}"`);
	expect(html).toContain(">1 of 4<");
	const next = `/inbox?tab=decisions&item=prompt-${REPO}-${merge}&next=prompt-${REPO}-${later}&at=2`;
	expect(html).toContain(`href="${next.replaceAll("&", "&amp;")}" rel="next" data-key="j s"`);
	// The bar takes the recommended choice by name, never a generic recommendation.
	expect(html).toContain(`form="answer-${REPO}-${pick}" name="choice" value="kixel"`);

	// The item ahead of the shown one is answered elsewhere; deferring the shown one moves on to the one the deck
	// showed after it, not to whatever now sits at its old place.
	expect((await alice.post(`/inbox/${REPO}/${pick}`, { choice: "kixel" })).status).toBe(302);
	const deferred = await postFrom(next, `/inbox/${REPO}/${merge}/defer`, { kind: "decision", days: "1" });
	expect(deferred.headers.get("Location")).toBe(next);
	const after = await alice.page(next);
	expect(after).toContain(`id="prompt-${REPO}-${later}"`);
	expect(after).toContain(">1 of 2<");
	// Answered from a deck that names no item, the same place shows the item after it.
	const res = await postFrom("/inbox?tab=decisions", `/inbox/${REPO}/${later}`, { text: "Later." });
	expect(res.headers.get("Location")).toBe("/inbox?tab=decisions");
	expect(await alice.page("/inbox?tab=decisions")).toContain(`id="prompt-${REPO}-${await id("one more")}"`);
	// A post from anywhere else returns to the inbox.
	expect((await postFrom("/queue", `/inbox/${REPO}/${merge}/undefer`, {})).headers.get("Location")).toBe("/inbox");

	expect((await alice.fetch("/inbox?tab=spam")).status).toBe(400);
});

test("filters cut every tab by risk tier and size, and their counts follow", async () => {
	// The draft carries the [L] quest, as its card would; `decide later` is [S]; the fork's claims none.
	const sized = await alice.page("/inbox?size=L");
	expect(sized).toMatch(/>Decisions<span[^>]*>2<\/span>/);
	expect(sized).toMatch(/>Forks<span[^>]*>0<\/span>/);
	expect(sized).toContain(">Clear filters<");
	expect(await alice.page("/inbox?size=S&view=list")).toMatch(/>Decisions<span[^>]*>1<\/span>/);
	// No prompt here records a risk tier, so a tier filter leaves nothing.
	expect(await alice.page("/inbox?tab=decisions&risk=high")).toContain("Nothing in Decisions matches these filters.");
	expect((await alice.fetch("/inbox?risk=severe")).status).toBe(400);

	// The history's filters choose from what it holds.
	expect(
		(await alice.post(`/inbox/${REPO}/${await id("decide later")}/defer`, { kind: "prose", days: "1" })).status,
	).toBe(302);
	const history = await alice.page("/inbox?tab=history&past=deferred");
	expect(history).toMatch(/>moq-dev\/example<\/span><span[^>]*>1<\/span>/);
	expect(history).toMatch(/size=S[^"]*"[^>]*><span[^>]*>S<\/span><span[^>]*>1<\/span>/);
});

test("a list pages 300 prompts 25 at a time, and the page stays small", async () => {
	const many = Array.from({ length: 300 }, (_, i) => `- Maintainer: question ${i}\n  - Yes (Recommended)\n  - No\n`);
	await push({ "quest/m1/later.md": `${TREE["quest/m1/later.md"]}${many.join("")}` });
	const focus = await alice.page("/inbox");
	expect(focus).toContain(">1 of 303<");
	expect(focus.match(/<section id="prompt-/g)).toHaveLength(1);
	const list = await alice.page("/inbox?view=list");
	expect(list.match(/<li data-item="/g)).toHaveLength(25);
	expect(list).toContain("Page 1 of 13");
	const last = await alice.page("/inbox?view=list&page=99");
	expect(last.match(/<li data-item="/g)).toHaveLength(3);
	expect(last).toContain("Page 13 of 13");
	// Each list row opens its item in the deck at its place.
	expect(list).toContain(
		`href="/inbox?tab=decisions&amp;item=prompt-${REPO}-${await id("question 0")}&amp;next=prompt-${REPO}-${await id("question 1")}&amp;at=4"`,
	);
	for (const html of [focus, list]) expect(html.length).toBeLessThan(50_000);
	// The bulk preview is its own page, out of the deck's and list's way.
	expect(focus).toContain("Take every recommendation (302)…");
	expect(focus).not.toContain('name="take"');
	expect((await alice.page("/inbox?tab=decisions&take=1")).match(/name="take"/g)).toHaveLength(302);
});

test("an item arriving updates the counts and the deck's bar, and leaves the focused card as it was", async () => {
	const pick = await id("pick a name");
	const at = `/inbox?item=prompt-${REPO}-${pick}`;
	const before = await alice.page(at);
	await push({ "quest/m1/later.md": `${TREE["quest/m1/later.md"]}- Maintainer: one more\n` });
	const after = await alice.page(at);
	// The card and its bar are one region, named for the item, so the bar never acts on another. The page script holds
	// back a region whose form has unsent input, so an answer being written there is kept.
	const item = `inbox-item-prompt-${REPO}-${pick}`;
	const card = (html: string) => region(html, item).split("</section>")[0];
	expect(card(after)).toBe(card(before));
	expect(region(before, item)).toContain(">1 of 3<");
	expect(region(after, item)).toContain(">1 of 4<");
	expect(region(after, item)).toMatch(/data-here="[^"]*item=prompt-[^"]*at=1"/);
	expect(region(after, "inbox-controls")).not.toBe(region(before, "inbox-controls"));
	expect(region(after, "inbox-controls")).toMatch(/>Decisions<span[^>]*>4<\/span>/);
	expect(after).toContain('<body data-person="1" data-live="">');
});
