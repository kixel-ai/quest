import { applyD1Migrations, env, runInDurableObject, SELF } from "cloudflare:test";
import { parse } from "@kixel-ai/quest-core/core";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import * as auth from "../src/auth";
import { record } from "../src/decisions";
import * as fanout from "../src/fanout";
import { ACTION_OPTIONS, type Option, question, wanted } from "../src/inbox";
import { SITTING } from "../src/repository";
import { Browser } from "./browser";
import { FakeGitHub, type FakePull } from "./fake-github";
import { expectRebuilt, resetRaw } from "./raw";
import { drainQueues, elapse, pokeQueue } from "./runs";

const REPO = 500;
/** The repository's index, in its object. */
const index = () => fanout.index(env, REPO);
const INSTALLATION = 50;
const BASE = "main";
const CANDIDATE = "quest-queue/main/candidate";

/** The repository's CI fails the queue's candidate under test, which drops the decision pull request in it. */
async function failCandidate(): Promise<void> {
	const sha = repo().branches.get(CANDIDATE);
	if (!sha) throw new Error("no candidate under test");
	github.setChecks(REPO, sha, [{ name: "ci", conclusion: "failure" }]);
	await deliver("check_run", { action: "completed", check_run: { head_sha: sha } });
	await drain();
}
let github: FakeGitHub;
let deliveries = 0;
let alice: Browser;

const ASKS = `# [L] Asks

## Goal

Decide.

## Plan

Earlier thinking.

## Waiting

- Maintainer: pick a name,
  short or long
  - Short (Recommended) - fits the badge
  - Long
- moq-dev/moq: release 1.0
- Maintainer: ship it?
`;
const LATER =
	"# [S] Later\n\n## Goal\n\nWait.\n\n## Waiting\n\n- Maintainer (action): decide later\n\n## Related\n\n- [Asks](/quest/m0/asks.md)\n";
const TREE = {
	"README.md": "# Example\n",
	"quest/README.md": "# Example\n\n## Goal\n\nShip it.\n",
	"quest/m0/README.md": "# m0\n\n## Goal\n\nFirst.\n",
	"quest/m0/asks.md": ASKS,
	"quest/m1/README.md": "# m1\n\n## Goal\n\nLater.\n",
	"quest/m1/later.md": LATER,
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
			"X-GitHub-Delivery": `decisions-${++deliveries}`,
			"X-Hub-Signature-256": await github.sign(body),
		},
	});
	expect(res.status).toBe(200);
}

/** Runs the repository's alarm: the reads webhooks asked for, then the decisions due. */
function settle(): Promise<boolean> {
	return elapse(env.REPOSITORY.get(env.REPOSITORY.idFromName(String(REPO))));
}

/** Runs the queue's passes until it asks for no other. */
async function drain(): Promise<void> {
	await drainQueues(REPO);
}

function repo() {
	const found = github.repos.get(REPO);
	if (!found) throw new Error("no fake repository");
	return found;
}

/** The pull requests the control plane opened, newest last. */
function opened(): FakePull[] {
	return [...repo().pulls.values()].filter((p) => p.head.startsWith("decisions/"));
}

/** The sitting ends and the repository's alarm runs. */
async function sittingEnds(): Promise<void> {
	vi.setSystemTime(Date.now() + SITTING);
	await settle();
}

async function push(files: Record<string, string | null>): Promise<void> {
	await github.push(REPO, files);
	await deliver("push", { ref: "refs/heads/main" });
	await settle();
}

async function prompts() {
	const { results } = await index()
		.prepare("SELECT id, message, present, answer, decision, recorded_at, returned FROM prompts ORDER BY id")
		.all<{
			id: number;
			message: string;
			present: number;
			answer: string | null;
			decision: number | null;
			recorded_at: number | null;
			returned: string | null;
		}>();
	// By question, a decision's choices left out.
	return Object.fromEntries(results.map((row) => [row.message.replace(/ Choices: .*$/s, ""), row]));
}

async function id(message: string): Promise<number> {
	const found = (await prompts())[message];
	if (!found) throw new Error(`no prompt "${message}"`);
	return found.id;
}

/** The waiting messages the inbox shows, from its prompts' tabs as lists. */
async function shown(): Promise<string[]> {
	const messages: string[] = [];
	for (const tab of ["decisions", "actions", "forks"]) {
		const html = await alice.page(`/inbox?tab=${tab}&view=list`);
		for (const m of html.matchAll(
			/<li data-item="prompt-[^"]+"[\s\S]*?class="block min-w-0 truncate font-medium">([^<]*)<\/a>/g,
		))
			messages.push(m[1] ?? "");
	}
	return messages;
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
	repo().required = ["quest land", "ci"];
	github.installations.set(INSTALLATION, { account: "moq-dev", repositories: new Set([REPO]), suspended: false });
	await deliver("installation", { action: "created" });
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

test("one sitting's answers become one pull request in the person's name, which the queue lands once green", async () => {
	expect(await shown()).toEqual(["pick a name, short or long", "ship it?", "decide later"]);
	const base = repo().commit;
	expect(
		(await alice.post(`/inbox/${REPO}/${await id("pick a name, short or long")}`, { text: "Short:\n\n## Required" }))
			.status,
	).toBe(302);
	// Answers keep the sitting open: the first answer's minutes pass, but the next came within them.
	vi.setSystemTime(Date.now() + SITTING - 1000);
	await settle();
	expect(
		(await alice.post(`/inbox/${REPO}/${await id("decide later")}`, { choice: "Done / I'll do it now" })).status,
	).toBe(302);
	vi.setSystemTime(Date.now() + SITTING - 1000);
	await settle();
	expect(opened()).toEqual([]);
	await sittingEnds();

	const [pull, ...more] = opened();
	expect(more).toEqual([]);
	if (!pull) throw new Error("no decision pull request");
	expect(pull).toMatchObject({
		user: "alice",
		state: "open",
		draft: false,
		title: "quest: record alice's 2 decisions",
	});
	expect(pull.body).toContain("## Review\n\nNo model reviewed this: no model wrote it.");
	const commit = github.commits.get(pull.sha);
	expect(commit).toMatchObject({ parents: [base], author: "alice" });
	const changed = [...(commit?.files ?? [])].filter(
		([path, text]) => github.commits.get(base)?.files.get(path) !== text,
	);
	expect(Object.fromEntries(changed)).toEqual({
		"quest/m0/asks.md": `# [L] Asks

## Goal

Decide.

## Plan

Decided 2030-03-04 (alice, kixel.quest inbox) on "pick a name, short or long - Short (Recommended) - fits the badge - Long": ✅ "Short: ## Required".

Earlier thinking.

## Waiting

- moq-dev/moq: release 1.0
- Maintainer: ship it?
`,
		"quest/m1/later.md": `# [S] Later

## Goal

Wait.

## Plan

Decided 2030-03-04 (alice, kixel.quest inbox) on "decide later": ✅ Done / I'll do it now.

## Related

- [Asks](/quest/m0/asks.md)
`,
	});
	const rows = await prompts();
	expect(rows["decide later"]).toMatchObject({ decision: pull.number, recorded_at: null });
	expect(await alice.page("/inbox?tab=history&past=answered")).toContain(`/pull/${pull.number}">#${pull.number}</a>`);

	// The queue tests it on its own, with no pick, no review, and no check on its head.
	await deliver("pull_request", { action: "opened", pull_request: { number: pull.number, base: { ref: BASE } } });
	await drain();
	const entry = () =>
		fanout
			.index(env, REPO)
			.prepare("SELECT state, source, picked_by FROM queue_entries WHERE number = ?")
			.bind(pull.number)
			.first();
	expect(await entry()).toMatchObject({ state: "testing", source: "own", picked_by: "decision" });
	const tested = repo().branches.get(CANDIDATE) as string;
	expect(tested).toBeDefined();
	github.setChecks(REPO, tested, [{ name: "ci", conclusion: "success" }]);
	await deliver("check_run", { action: "completed", check_run: { head_sha: tested } });
	await drain();
	expect(repo().commit).toBe(tested);
	expect(pull.merged).toBe(true);
	expect(pull.autoMerge).toBeNull();

	// The landing's push re-reads the tree: the items are gone and the inbox shows the answers as recorded.
	await deliver("push", { ref: "refs/heads/main" });
	await settle();
	const after = await prompts();
	expect(after["decide later"]).toMatchObject({ present: 0, recorded_at: Date.now() });
	expect(after["pick a name, short or long"]).toMatchObject({ present: 0, recorded_at: Date.now() });
	expect(await shown()).toEqual(["ship it?"]);
	expect(await alice.page("/inbox?tab=history&past=recorded")).toContain("decide later");
});

test("an answer whose item changed before its pull request opens returns to the inbox", async () => {
	const prompt = await id("ship it?");
	expect((await alice.post(`/inbox/${REPO}/${prompt}`, { text: "Yes." })).status).toBe(302);
	await push({ "quest/m0/asks.md": ASKS.replace("ship it?", "ship it now?") });
	await sittingEnds();
	expect(opened()).toEqual([]);
	expect((await prompts())["ship it?"]).toMatchObject({
		present: 0,
		decision: null,
		returned: "its item changed in its quest after it was answered, as when it was reworded or removed",
	});
	expect(await shown()).toContain("ship it now?");
	expect(await alice.page("/inbox?tab=history&past=returned")).toContain("Not recorded: its item changed");

	expect((await alice.post(`/inbox/${REPO}/${prompt}/dismiss`)).status).toBe(302);
	expect((await prompts())["ship it?"]).toBeUndefined();
	expect((await alice.post(`/inbox/${REPO}/${prompt}/dismiss`)).status).toBe(404);
});

test("an answer whose person stopped maintaining the repository before the sitting ended returns to the inbox", async () => {
	expect((await alice.post(`/inbox/${REPO}/${await id("ship it?")}`, { text: "Yes." })).status).toBe(302);
	await env.DB.prepare("UPDATE org_memberships SET role = ? WHERE github_id = 1").bind("member").run();
	await sittingEnds();
	expect(opened()).toEqual([]);
	expect((await prompts())["ship it?"]?.returned).toContain("alice no longer maintains");
});

test("a decision pull request whose person stops maintaining the repository as it opens closes unrecorded", async () => {
	expect((await alice.post(`/inbox/${REPO}/${await id("ship it?")}`, { text: "Yes." })).status).toBe(302);
	// The downgrade lands while GitHub opens the pull request, after the maintain check that came before it.
	vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
		const url = input instanceof Request ? input.url : String(input);
		const method = init?.method ?? (input instanceof Request ? input.method : "GET");
		if (method === "POST" && new URL(url).pathname.endsWith("/pulls"))
			await env.DB.prepare("UPDATE org_memberships SET role = ? WHERE github_id = 1").bind("member").run();
		return github.fetch(input, init);
	});
	await sittingEnds();
	expect(opened().map((p) => p.state)).toEqual(["closed"]);
	expect(await index().prepare("SELECT 1 FROM own_pulls WHERE kind = 'decision'").first()).toBeNull();
	expect((await prompts())["ship it?"]).toMatchObject({ decision: null });
	expect((await prompts())["ship it?"]?.returned).toContain("alice no longer maintains");
});

test("an answer whose edit quest check rejects is refused at once", async () => {
	const res = await alice.post(`/inbox/${REPO}/${await id("ship it?")}`, { text: "See [this](/quest/m0/missing.md)." });
	expect(res.status).toBe(409);
	expect(await res.text()).toContain("quest check rejects the result");
	expect((await prompts())["ship it?"]).toMatchObject({ answer: null });
	await sittingEnds();
	expect(opened()).toEqual([]);
});

test("a decision pull request the queue drops closes, and its answers wait again with why", async () => {
	expect((await alice.post(`/inbox/${REPO}/${await id("ship it?")}`, { text: "Yes." })).status).toBe(302);
	await sittingEnds();
	const [pull] = opened();
	if (!pull) throw new Error("no decision pull request");
	await pokeQueue(REPO, BASE);
	await drain();
	await failCandidate();
	// The queue's drop comment re-reads the PR.
	await deliver("issue_comment", { action: "created", issue: { number: pull.number, pull_request: {} } });
	await settle();
	expect(repo().pulls.get(pull.number)?.state).toBe("closed");
	expect((await prompts())["ship it?"]).toMatchObject({
		present: 1,
		answer: null,
		decision: null,
	});
	expect((await prompts())["ship it?"]?.returned).toMatch(
		new RegExp(
			`^Your answer "Yes\\." was not recorded: the queue dropped #${pull.number}: required checks failed on main at \\w+ with it, in \\w+: ci$`,
		),
	);
	expect(await shown()).toContain("ship it?");

	// Answered again, it travels in a new pull request on the base as it is now.
	expect((await alice.post(`/inbox/${REPO}/${await id("ship it?")}`, { text: "Yes." })).status).toBe(302);
	await sittingEnds();
	expect(opened().filter((p) => p.state === "open")).toHaveLength(1);
});

test("a decision pull request pushed to returns its answers, and a sitting under way outlasts its settling", async () => {
	expect((await alice.post(`/inbox/${REPO}/${await id("ship it?")}`, { text: "Yes." })).status).toBe(302);
	await sittingEnds();
	const [pull] = opened();
	if (!pull) throw new Error("no decision pull request");
	// Another answer starts a sitting while the first pull request is open.
	expect((await alice.post(`/inbox/${REPO}/${await id("decide later")}`, { text: "Yes." })).status).toBe(302);
	const pushed = await github.commit(REPO, pull.sha, { "README.md": "# Updated\n" });
	github.setPull(REPO, { number: pull.number, sha: pushed });
	await deliver("pull_request", { action: "synchronize", pull_request: { number: pull.number, base: { ref: BASE } } });
	await settle();
	expect(repo().pulls.get(pull.number)?.state).toBe("open");
	expect((await prompts())["ship it?"]?.returned).toContain(`#${pull.number}'s head moved to ${pushed}`);
	// The sitting still has its minutes, so nothing opens yet.
	expect(opened()).toHaveLength(1);
	await sittingEnds();
	expect(opened()).toHaveLength(2);
});

test("a pull request another author opened on a decision-shaped branch gets no such treatment", async () => {
	const sha = await github.commit(REPO, repo().commit, { "quest/m0/asks.md": "# [L] Asks\n\n## Goal\n\nGone.\n" });
	github.setPull(REPO, { number: 1, head: "decisions/alice-abcdefgh", sha, user: "bob" });
	github.setChecks(REPO, sha, [{ name: "ci", conclusion: "success" }]);
	await deliver("pull_request", { action: "opened", pull_request: { number: 1, base: { ref: BASE } } });
	await settle();
	await drain();
	expect(await fanout.index(env, REPO).prepare("SELECT * FROM queue_entries").all()).toMatchObject({ results: [] });
	expect(repo().branches.get(CANDIDATE)).toBeUndefined();
});

test("a person signed out by the time the sitting ends gets their answers back", async () => {
	expect((await alice.post(`/inbox/${REPO}/${await id("ship it?")}`, { text: "Yes." })).status).toBe(302);
	github.revokeUser(1);
	vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
	await settle();
	expect(opened()).toEqual([]);
	expect((await prompts())["ship it?"]?.returned).toContain("alice is signed out of kixel.quest");
});

test("record removes the Waiting heading with its last item and starts a Plan where there is none", () => {
	const options: Option[] = [];
	const answer = { choice: null, text: "Yes" };
	const decision = (message: string) => ({ message, options, answer, by: "alice", day: "2030-03-04" });
	const texts = new Map([
		["quest/README.md", "# Root\n\n## Goal\n\nAll.\n"],
		["quest/a.md", "# [S] A\n\n## Goal\n\nA.\n\n## Waiting\n\n- Maintainer: one\n- Maintainer: two\n"],
	]);
	expect(record(texts, new Map([["quest/a.md", [decision("one"), decision("two")]]]))).toEqual(
		new Map([
			[
				"quest/a.md",
				"# [S] A\n\n## Goal\n\nA.\n\n## Plan\n\n" +
					'Decided 2030-03-04 (alice, kixel.quest inbox) on "one": ✅ "Yes".\n\n' +
					'Decided 2030-03-04 (alice, kixel.quest inbox) on "two": ✅ "Yes".\n',
			],
		]),
	);
	expect(record(texts, new Map([["quest/a.md", [decision("three")]]]))).toBe('quest/a.md no longer asks "three"');
	// Prose about the waits goes with the section once nothing waits.
	const prose = new Map([
		["quest/README.md", "# Root\n\n## Goal\n\nAll.\n"],
		["quest/a.md", "# [S] A\n\n## Goal\n\nA.\n\n## Waiting\n\nBoth on the vendor.\n\n- Maintainer: one\n"],
	]);
	expect(record(prose, new Map([["quest/a.md", [decision("one")]]]))).toEqual(
		new Map([
			[
				"quest/a.md",
				'# [S] A\n\n## Goal\n\nA.\n\n## Plan\n\nDecided 2030-03-04 (alice, kixel.quest inbox) on "one": ✅ "Yes".\n',
			],
		]),
	);
	// A tree that already fails, as one still linking a finished quest, takes an answer that adds nothing wrong.
	texts.set("quest/c.md", "# [S] C\n\n## Goal\n\nC.\n\n## Required\n\n- [Done](/quest/done.md)\n");
	expect(record(texts, new Map([["quest/a.md", [decision("one")]]]))).toBeInstanceOf(Map);
	expect(record(texts, new Map([["quest/b.md", [decision("one")]]]))).toBe("quest/b.md is gone");
});

test("record checks a link against what the repository holds at its top and under quest/", () => {
	const texts = new Map([
		["quest/README.md", "# Root\n\n## Goal\n\nAll.\n"],
		["quest/a.md", "# [S] A\n\n## Goal\n\nA.\n\n## Waiting\n\n- Maintainer: one\n"],
	]);
	const paths = new Set(["README.md", "quest", "quest/README.md", "quest/a.md", "quest/diagram.svg"]);
	const said = (text: string) =>
		new Map([
			["quest/a.md", [{ message: "one", options: [], answer: { choice: null, text }, by: "alice", day: "2030-03-04" }]],
		]);
	expect(record(texts, said("See [it](/quest/diagram.svg)."), paths)).toBeInstanceOf(Map);
	expect(record(texts, said("See [it](/missing.md)."), paths)).toContain("quest check rejects the result");
	expect(record(texts, said("See [it](/quest/gone.md)."), paths)).toContain("quest check rejects the result");
	expect(record(texts, said("Back to [the root](/)."), paths)).toBeInstanceOf(Map);
});

test("the pull request breaks mentions in the items it quotes, since it is posted in the person's name", async () => {
	await push({ "quest/m0/asks.md": ASKS.replace("ship it?", "ask @carol to ship it?") });
	const prompt = await id("ask @carol to ship it?");
	expect((await alice.post(`/inbox/${REPO}/${prompt}`, { text: "Yes." })).status).toBe(302);
	await sittingEnds();
	const [pull] = opened();
	expect(pull?.body).toContain("ask @​carol to ship it?");
	expect(pull?.body).not.toContain("ask @carol");
	expect(github.commits.get(pull?.sha ?? "")?.message).toContain("ask @​carol to ship it?");
});

test("a decision pull request dropped for a conflict is written again on the new base, not asked again", async () => {
	expect((await alice.post(`/inbox/${REPO}/${await id("ship it?")}`, { text: "Yes." })).status).toBe(302);
	await sittingEnds();
	const [first] = opened();
	if (!first) throw new Error("no decision pull request");
	github.setChecks(REPO, first.sha, [{ name: "ci", conclusion: "success" }]);
	// Another PR first rewrites the Plan line the decision is written above, which GitHub cannot merge by lines.
	await push({ "quest/m0/asks.md": ASKS.replace("Earlier thinking.", "Earlier thinking, revised.") });
	await pokeQueue(REPO, BASE);
	await drain();
	await deliver("issue_comment", { action: "created", issue: { number: first.number, pull_request: {} } });
	await settle();
	expect(repo().pulls.get(first.number)?.state).toBe("closed");
	const again = opened().filter((p) => p.state === "open");
	expect(again).toHaveLength(1);
	expect(github.commits.get(again[0]?.sha ?? "")?.parents).toEqual([repo().commit]);
	expect((await prompts())["ship it?"]).toMatchObject({ returned: null, decision: again[0]?.number });
});

test("a decision pull request merged into another base records nothing", async () => {
	expect((await alice.post(`/inbox/${REPO}/${await id("ship it?")}`, { text: "Yes." })).status).toBe(302);
	await sittingEnds();
	const [pull] = opened();
	if (!pull) throw new Error("no decision pull request");
	github.setPull(REPO, { number: pull.number, state: "closed", merged: true, base: "release" });
	await deliver("pull_request", { action: "closed", pull_request: { number: pull.number, base: { ref: "release" } } });
	await settle();
	expect((await prompts())["ship it?"]).toMatchObject({ recorded_at: null, answer: null });
	expect((await prompts())["ship it?"]?.returned).toContain(`#${pull.number} was merged into release, not main`);
});

test("a decision pull request the queue drops but someone merges first records its answers", async () => {
	expect((await alice.post(`/inbox/${REPO}/${await id("ship it?")}`, { text: "Yes." })).status).toBe(302);
	await sittingEnds();
	const [pull] = opened();
	if (!pull) throw new Error("no decision pull request");
	await pokeQueue(REPO, BASE);
	await drain();
	await failCandidate();
	expect(repo().pulls.get(pull.number)?.state).toBe("open");
	github.setPull(REPO, { number: pull.number, state: "closed", merged: true });
	await deliver("pull_request", { action: "closed", pull_request: { number: pull.number, base: { ref: BASE } } });
	await settle();
	expect((await prompts())["ship it?"]).toMatchObject({ recorded_at: Date.now(), returned: null });
});

test("a decision pull request merged by hand after Update branch records its answers", async () => {
	expect((await alice.post(`/inbox/${REPO}/${await id("ship it?")}`, { text: "Yes." })).status).toBe(302);
	await sittingEnds();
	const [pull] = opened();
	if (!pull) throw new Error("no decision pull request");
	const updated = await github.commit(REPO, pull.sha, { "README.md": "# Updated\n" });
	github.setPull(REPO, { number: pull.number, sha: updated, state: "closed", merged: true });
	await deliver("pull_request", { action: "closed", pull_request: { number: pull.number, base: { ref: BASE } } });
	await settle();
	expect((await prompts())["ship it?"]).toMatchObject({ recorded_at: Date.now(), returned: null });
});

test("a decision pull request merged at a later commit that undoes its edit records nothing", async () => {
	expect((await alice.post(`/inbox/${REPO}/${await id("ship it?")}`, { text: "Yes." })).status).toBe(302);
	await sittingEnds();
	const [pull] = opened();
	if (!pull) throw new Error("no decision pull request");
	const undone = await github.commit(REPO, pull.sha, { "quest/m0/asks.md": ASKS });
	github.setPull(REPO, { number: pull.number, sha: undone, state: "closed", merged: true });
	await deliver("pull_request", { action: "closed", pull_request: { number: pull.number, base: { ref: BASE } } });
	await settle();
	expect((await prompts())["ship it?"]).toMatchObject({ recorded_at: null, answer: null });
	expect((await prompts())["ship it?"]?.returned).toContain(`which lost its answers' edit to quest/m0/asks.md`);
});

test("a decision pull request merged after Update branch brought another edit to the same quest records its answers", async () => {
	expect((await alice.post(`/inbox/${REPO}/${await id("ship it?")}`, { text: "Yes." })).status).toBe(302);
	await sittingEnds();
	const [pull] = opened();
	if (!pull) throw new Error("no decision pull request");
	const decided = github.commits.get(pull.sha)?.files.get("quest/m0/asks.md") ?? "";
	expect(decided).toContain("Decided");
	const updated = await github.commit(REPO, pull.sha, {
		"quest/m0/asks.md": decided.replace("Decide.", "Decide well."),
	});
	github.setPull(REPO, { number: pull.number, sha: updated, state: "closed", merged: true });
	await deliver("pull_request", { action: "closed", pull_request: { number: pull.number, base: { ref: BASE } } });
	await settle();
	expect((await prompts())["ship it?"]).toMatchObject({ recorded_at: Date.now(), returned: null });
});

test("a decision pull request merged at a later commit that drops only its decision line records nothing", async () => {
	expect((await alice.post(`/inbox/${REPO}/${await id("ship it?")}`, { text: "Yes." })).status).toBe(302);
	await sittingEnds();
	const [pull] = opened();
	if (!pull) throw new Error("no decision pull request");
	const decided = github.commits.get(pull.sha)?.files.get("quest/m0/asks.md") ?? "";
	const dropped = decided.replace(/^Decided .*\n\n/m, "");
	expect(dropped).not.toBe(decided);
	const updated = await github.commit(REPO, pull.sha, { "quest/m0/asks.md": dropped });
	github.setPull(REPO, { number: pull.number, sha: updated, state: "closed", merged: true });
	await deliver("pull_request", { action: "closed", pull_request: { number: pull.number, base: { ref: BASE } } });
	await settle();
	expect((await prompts())["ship it?"]?.returned).toContain(`which lost its answers' edit to quest/m0/asks.md`);
});

test("a push racing the close of a dropped decision pull request opens it again", async () => {
	expect((await alice.post(`/inbox/${REPO}/${await id("ship it?")}`, { text: "Yes." })).status).toBe(302);
	await sittingEnds();
	const [pull] = opened();
	if (!pull) throw new Error("no decision pull request");
	await pokeQueue(REPO, BASE);
	await drain();
	await failCandidate();
	// Someone pushes just as settling closes it, after its read.
	const pushed = await github.commit(REPO, pull.sha, { "README.md": "# Fixed\n" });
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const res = await github.fetch(input, init);
		const url = input instanceof Request ? input.url : String(input);
		if (init?.method === "PATCH" && url.endsWith(`/pulls/${pull.number}`) && String(init.body).includes("closed"))
			github.setPull(REPO, { number: pull.number, sha: pushed });
		return res;
	});
	await deliver("issue_comment", { action: "created", issue: { number: pull.number, pull_request: {} } });
	await settle();
	expect(repo().pulls.get(pull.number)?.state).toBe("open");
	expect((await prompts())["ship it?"]?.returned).toContain(`#${pull.number}'s head moved to ${pushed}`);
});

test("a decision pull request merged at a head force-pushed away from its answers records nothing", async () => {
	expect((await alice.post(`/inbox/${REPO}/${await id("ship it?")}`, { text: "Yes." })).status).toBe(302);
	await sittingEnds();
	const [pull] = opened();
	if (!pull) throw new Error("no decision pull request");
	const other = await github.commit(REPO, repo().commit, { "README.md": "# Other\n" });
	github.setPull(REPO, { number: pull.number, sha: other, state: "closed", merged: true });
	await deliver("pull_request", { action: "closed", pull_request: { number: pull.number, base: { ref: BASE } } });
	await settle();
	expect((await prompts())["ship it?"]).toMatchObject({ recorded_at: null, answer: null });
	expect((await prompts())["ship it?"]?.returned).toContain(`#${pull.number} was merged at ${other}`);
});

test("a decision pull request whose answers returned never lands, even force-pushed back to its old head", async () => {
	expect((await alice.post(`/inbox/${REPO}/${await id("ship it?")}`, { text: "Yes." })).status).toBe(302);
	await sittingEnds();
	const [pull] = opened();
	if (!pull) throw new Error("no decision pull request");
	const original = pull.sha;
	const pushed = await github.commit(REPO, original, { "README.md": "# Updated\n" });
	github.setPull(REPO, { number: pull.number, sha: pushed });
	await deliver("pull_request", { action: "synchronize", pull_request: { number: pull.number, base: { ref: BASE } } });
	await settle();
	expect((await prompts())["ship it?"]?.returned).toContain(`#${pull.number}'s head moved`);

	github.setPull(REPO, { number: pull.number, sha: original });
	github.setChecks(REPO, original, [{ name: "ci", conclusion: "success" }]);
	await deliver("pull_request", { action: "synchronize", pull_request: { number: pull.number, base: { ref: BASE } } });
	await drain();
	expect(repo().branches.get(CANDIDATE)).toBeUndefined();
	expect(
		await fanout.index(env, REPO).prepare("SELECT 1 FROM queue_entries WHERE number = ?").bind(pull.number).first(),
	).toBeNull();
});

test("a decision pull request the queue drops but someone pushes to first stays open for them", async () => {
	expect((await alice.post(`/inbox/${REPO}/${await id("ship it?")}`, { text: "Yes." })).status).toBe(302);
	await sittingEnds();
	const [pull] = opened();
	if (!pull) throw new Error("no decision pull request");
	await pokeQueue(REPO, BASE);
	await drain();
	await failCandidate();
	const pushed = await github.commit(REPO, pull.sha, { "README.md": "# Fixed\n" });
	github.setPull(REPO, { number: pull.number, sha: pushed });
	await deliver("issue_comment", { action: "created", issue: { number: pull.number, pull_request: {} } });
	await settle();
	expect(repo().pulls.get(pull.number)?.state).toBe("open");
	expect((await prompts())["ship it?"]?.returned).toContain(`#${pull.number}'s head moved to ${pushed}`);
});

test("a decision pull request retargeted to another gated base never lands itself there", async () => {
	expect((await alice.post(`/inbox/${REPO}/${await id("ship it?")}`, { text: "Yes." })).status).toBe(302);
	await sittingEnds();
	const [pull] = opened();
	if (!pull) throw new Error("no decision pull request");
	repo().gated.add("release");
	repo().branches.set("release", repo().commit);
	github.setPull(REPO, { number: pull.number, base: "release" });
	github.setChecks(REPO, pull.sha, [{ name: "ci", conclusion: "success" }]);
	await deliver("pull_request", { action: "edited", pull_request: { number: pull.number, base: { ref: "release" } } });
	await pokeQueue(REPO, "release");
	await drainQueues(REPO);
	expect(
		await fanout.index(env, REPO).prepare("SELECT 1 FROM queue_entries WHERE number = ?").bind(pull.number).first(),
	).toBeNull();

	// Nor does another base's landing, however it came about, record answers the default branch never got.
	await index()
		.prepare(
			`INSERT INTO queue_entries (repository_id, base, number, title, url, head, source, picked_at, state, updated_at)
			VALUES (?, 'release', ?, '', '', ?, 'own', '', 'landed', 0)`,
		)
		.bind(REPO, pull.number, pull.sha)
		.run();
	await settle();
	expect((await prompts())["ship it?"]).toMatchObject({ recorded_at: null, decision: pull.number });
});

test("a kept batch whose item left and came back between tries is not opened", async () => {
	expect((await alice.post(`/inbox/${REPO}/${await id("ship it?")}`, { text: "Yes." })).status).toBe(302);
	github.down = "/git/refs";
	await sittingEnds();
	github.down = null;
	expect(opened()).toEqual([]);
	await push({ "quest/m0/asks.md": ASKS.replace("- Maintainer: ship it?\n", "") });
	await push({ "quest/m0/asks.md": ASKS });
	vi.setSystemTime(Date.now() + 60_000);
	await settle();
	expect(opened()).toEqual([]);
	expect((await prompts())["ship it?"]).toMatchObject({ answer: null, decision: null, returned: null });
});

test("a kept batch whose person revoked the App gives their answers back, rather than waiting on them", async () => {
	expect((await alice.post(`/inbox/${REPO}/${await id("ship it?")}`, { text: "Yes." })).status).toBe(302);
	github.down = "/git/refs";
	await sittingEnds();
	github.down = null;
	expect(opened()).toEqual([]);
	github.revokeUser(1);
	vi.setSystemTime(Date.now() + auth.ACCESS_AGE + 1);
	await settle();
	expect(opened()).toEqual([]);
	expect((await prompts())["ship it?"]?.returned).toContain("GitHub refused to record it as alice");
});

test("a kept batch whose pull request was already recorded only finishes its cleanup", async () => {
	const prompt = await id("ship it?");
	expect((await alice.post(`/inbox/${REPO}/${prompt}`, { text: "Yes." })).status).toBe(302);
	await sittingEnds();
	const [pull] = opened();
	if (!pull) throw new Error("no decision pull request");
	// A try recorded the pull request, then stopped before forgetting its batch.
	const object = env.REPOSITORY.get(env.REPOSITORY.idFromName(String(REPO)));
	await runInDurableObject(object, async (_, state) => {
		await state.storage.put("decisions:batch", {
			person: 1,
			login: "alice",
			ids: [prompt],
			commit: pull.sha,
			branch: pull.head,
			title: pull.title,
			body: pull.body,
		});
		await state.storage.put("due:index", Date.now());
		await state.storage.setAlarm(Date.now());
	});
	// The answerer signed out since, which the cleanup must not need.
	github.revokeUser(1);
	vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
	await settle();
	expect(repo().pulls.get(pull.number)?.state).toBe("open");
	expect((await prompts())["ship it?"]).toMatchObject({ decision: pull.number, returned: null });
	await runInDurableObject(object, async (_, state) => {
		expect(await state.storage.get("decisions:batch")).toBeUndefined();
	});
});

test("a sitting of more answers than D1 binds or a pull request body holds still becomes one pull request", async () => {
	const many = Array.from(
		{ length: 120 },
		(_, i) => `- Maintainer: question ${i} ${"why ".repeat(150)}\n  - Yes (Recommended)\n  - No\n`,
	).join("");
	await push({ "quest/m0/asks.md": `${ASKS}${many}` });
	const html = await alice.page("/inbox?tab=decisions&take=1");
	const ids = [...html.matchAll(/name="take" value="(-?\d+:\d+:[^"]+)"/g)].map((m) => m[1] ?? "");
	expect(ids.length).toBeGreaterThan(120);
	const res = await alice.fetch("/inbox/recommended", {
		method: "POST",
		body: new URLSearchParams(ids.map((value) => ["take", value])),
		headers: { Origin: "https://kixel.quest" },
	});
	expect(res.status).toBe(302);
	await sittingEnds();
	const [pull, ...more] = opened();
	expect(more).toEqual([]);
	const row = await index()
		.prepare("SELECT COUNT(*) AS n FROM prompts WHERE decision = ?")
		.bind(pull?.number ?? 0)
		.first<{ n: number }>();
	expect(row?.n).toBe(ids.length);
	expect(pull?.body).toMatch(/- and \d+ more, each in the diff/);
});

test("a decision's prompt offers its choices, and the one taken is recorded with the rest rejected", () => {
	const texts = new Map([
		["quest/README.md", "# Root\n\n## Goal\n\nAll.\n"],
		[
			"quest/a.md",
			"# [S] A\n\n## Goal\n\nA.\n\n## Waiting\n\n- Maintainer: which [store](/quest/README.md)?\n  - D1 (Recommended) - already bound\n  - KV\n  - R2\n- Maintainer (PC): reboot fedora\n- Maintainer: anything else?\n",
		],
	]);
	const docs = [...texts].map(([path, text]) => parse(path, text));
	const [store, reboot, prose] = wanted(docs, [], "2030-03-04").prompts;
	expect(store).toMatchObject({
		message: "which store? Choices: D1 (Recommended) - already bound; KV; R2",
		kind: "decision",
		options: [
			{ label: "D1", description: "already bound", recommended: true },
			{ label: "KV", description: null, recommended: false },
			{ label: "R2", description: null, recommended: false },
		],
	});
	expect(question({ message: store?.message ?? "", kind: "decision", options: store?.options ?? [] })).toBe(
		"which store?",
	);
	expect(reboot).toMatchObject({ kind: "action", options: ACTION_OPTIONS });
	expect(prose).toMatchObject({ kind: "prose", options: [] });

	const day = { by: "alice", day: "2030-03-04" };
	const decisions = [
		{ message: store?.message ?? "", options: store?.options ?? [], answer: { choice: "KV", text: null }, ...day },
		{ message: "reboot fedora", options: ACTION_OPTIONS, answer: { choice: "Drop the wait", text: "sold it" }, ...day },
		{ message: "anything else?", options: [], answer: { choice: null, text: "No." }, ...day },
	];
	expect(record(texts, new Map([["quest/a.md", decisions]]))).toEqual(
		new Map([
			[
				"quest/a.md",
				"# [S] A\n\n## Goal\n\nA.\n\n## Plan\n\n" +
					'Decided 2030-03-04 (alice, kixel.quest inbox) on "which [store](/quest/README.md)?": ✅ KV (rejected: D1; R2).\n\n' +
					'Decided 2030-03-04 (alice, kixel.quest inbox) on "reboot fedora": ✅ Drop the wait: "sold it".\n\n' +
					'Decided 2030-03-04 (alice, kixel.quest inbox) on "anything else?": ✅ "No.".\n',
			],
		]),
	);
});
