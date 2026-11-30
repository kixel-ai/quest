import { applyD1Migrations, env, runInDurableObject, SELF } from "cloudflare:test";
import { ACTIVE_LABEL, parseReviews, REVIEW_MARK } from "@kixel-ai/quest-core/core";
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import * as auth from "../src/auth";
import { brief } from "../src/cards";
import { settle as settleAnswers } from "../src/decisions";
import * as fanout from "../src/fanout";
import * as raw from "../src/raw";
import * as records from "../src/records";
import { Repository } from "../src/repository";
import { linked } from "../src/review";
import { postedRuns } from "../src/rounds";
import * as store from "../src/store";
import { Tokens } from "../src/tokens";
import * as views from "../src/views";
import { Browser } from "./browser";
import { FakeGitHub, type FakePull } from "./fake-github";
import { issue } from "./issue";
import { behindTheLog, emptyTables, expectRebuilt, resetRaw, viewsOf } from "./raw";
import { attest } from "./review";
import { drainQueues, passQueues, alarm as read } from "./runs";

const REPO = 600;
/** The repository's index, in its object. */
const index = () => fanout.index(env, REPO);
const INSTALLATION = 60;
const BASE = "main";
let github: FakeGitHub;
let deliveries = 0;
let alice: Browser;

const OWNER = "# [M] Owner\n\n## Goal\n\nOwn it.\n\n## Waiting\n\n- Maintainer: an old question\n";
const TREE = {
	"README.md": "# Example\n",
	"quest/README.md": "# Example\n\n## Goal\n\nShip it.\n",
	"quest/m0/README.md": "# m0\n\n## Goal\n\nFirst.\n",
	"quest/m0/owner.md": OWNER,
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
			"X-GitHub-Delivery": `cards-${++deliveries}`,
			"X-Hub-Signature-256": await github.sign(body),
		},
	});
	expect(res.status).toBe(200);
}

/** Runs the repository's alarm, then the queue's passes until it asks for no other. */
async function settle(): Promise<void> {
	await read(REPO);
	await drainQueues(REPO);
}

/** The repository's sweep, whose backstop pokes the queues the webhooks may have missed. */
async function sweepQueues(): Promise<void> {
	await env.REPOSITORY.get(env.REPOSITORY.idFromName(String(REPO))).sweep(Date.now());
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

/**
 * A body that summarizes the change, lists `followUps`, and records a review of `reviewed` at a low risk in class
 * `named`, `docs` unless given, none for null.
 */
function body(reviewed: string, followUps: string[] = [], named: string | null = "docs"): string {
	const listed = followUps.length === 0 ? "" : `## Follow-ups\n\n${followUps.join("\n")}\n\n`;
	const line = named === null ? "" : `- Class: \`${named}\`\n`;
	return `Adds the widget.\n\nIt is small.\n\n${listed}## Review\n\n${REVIEW_MARK}\n\n- Risk: low, \`docs only\`\n- Classified: low by default\n- Head: ${reviewed}\n${line}${github.riskFileLine(REPO)}`;
}

/** A body that records a review of `reviewed` at `tier`. */
function tiered(reviewed: string, tier: string): string {
	return `Changes it.\n\n## Review\n\n${REVIEW_MARK}\n\n- Risk: ${tier}, \`why\`\n- Classified: ${tier} by default\n- Head: ${reviewed}\n${github.riskFileLine(REPO)}`;
}

/**
 * Opens a pull request whose head adds `files` on the default branch, reviewed and green unless `pull` says otherwise,
 * with the body `body` writes for its head when given, whose record a writer's posted run repeats
 * unless `attested` is false or says otherwise.
 */
async function open(
	number: number,
	files: Record<string, string | null> = { [`widget-${number}.txt`]: "widget\n" },
	options: {
		followUps?: string[];
		pull?: Partial<FakePull>;
		checks?: string | null;
		body?: (head: string) => string;
		attested?: false | Parameters<typeof attest>[3];
	} = {},
): Promise<string> {
	const head = await github.commit(REPO, repo().commit, files, `widget ${number}`);
	github.setChecks(REPO, head, [{ name: "ci", conclusion: options.checks === undefined ? "success" : options.checks }]);
	github.setPull(REPO, {
		number,
		head: `quest/m0/widget-${number}`,
		sha: head,
		body: options.body ? options.body(head) : body(head, options.followUps),
		...options.pull,
	});
	if (options.attested !== false) await attest(github, REPO, number, options.attested);
	await deliver("pull_request", { action: "opened", pull_request: { number } });
	await settle();
	return head;
}

/**
 * Moves a pull request's branch to a new commit on its head, as a push does, reviewed there when `reviewed`, by a
 * posted run repeating its body's record.
 */
async function push(number: number, files: Record<string, string>, reviewed = true): Promise<string> {
	const head = await github.commit(REPO, pull(number).sha, files, "more");
	github.setChecks(REPO, head, [{ name: "ci", conclusion: "success" }]);
	github.setPull(REPO, { number, sha: head, ...(reviewed ? { body: body(head) } : {}) });
	if (reviewed) await attest(github, REPO, number);
	await deliver("pull_request", { action: "synchronize", pull_request: { number } });
	await settle();
	return head;
}

/** The pull requests the inbox's Merge ready tab lists a card for, and each card's head, as its deck shows it. */
async function cards(): Promise<Record<number, string>> {
	const list = await alice.page("/inbox?tab=merge&view=list");
	const numbers = [...list.matchAll(/<li data-item="pull-\d+-(\d+)"/g)].map((m) => Number(m[1]));
	const heads: [number, string][] = [];
	for (const number of numbers) {
		const html = section(await pageOf(number), number);
		heads.push([number, /name="head" value="([0-9a-f]{40})"/.exec(html)?.[1] ?? ""]);
	}
	return Object.fromEntries(heads);
}

/** The inbox with `number`'s card in its deck, as a link to the card opens it. */
function pageOf(number: number): Promise<string> {
	return alice.page(`/inbox?item=pull-${REPO}-${number}`);
}

/** What the inbox's card for `number` says it showed, as its Merge form posts it back. */
async function shownOf(number: number): Promise<string> {
	const page = await pageOf(number);
	const from = page.indexOf(`<section id="pull-${REPO}-${number}"`);
	const html = from < 0 ? "" : page.slice(from, page.indexOf("</section>", from));
	const value = html.match(/name="shown" value="([^"]*)"/)?.[1] ?? "";
	const entities: Record<string, string> = { quot: '"', "#39": "'", lt: "<", gt: ">", amp: "&" };
	return value.replace(/&(quot|#39|lt|gt|amp);/g, (_, name: string) => entities[name] ?? "");
}

/** A Merge tap, posting back what the card shows now unless `form` says otherwise. */
async function merge(number: number, form: Record<string, string>): Promise<Response> {
	const shown = form.shown ?? (await shownOf(number));
	return alice.post(`/inbox/pulls/${REPO}/${number}/merge`, { base: BASE, ...form, shown });
}

async function entry(number: number) {
	return index()
		.prepare("SELECT head, source, picked_by, state FROM queue_entries WHERE number = ?")
		.bind(number)
		.first<{ head: string; source: string; picked_by: string; state: string }>();
}

beforeAll(() => applyD1Migrations(env.DB, env.TEST_MIGRATIONS));

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"], now: new Date("2030-03-04T12:00:00Z") });
	github = new FakeGitHub();
	github.users.set("alice", 1);
	await github.useAppKey();
	vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => github.fetch(input, init));
	// Removing a repository keeps the taps and heads GitHub cannot give again, so each test starts from an empty object.
	await runInDurableObject(env.REPOSITORY.get(env.REPOSITORY.idFromName(String(REPO))), async (_, state) => {
		emptyTables(state.storage);
		await store.clear(state.storage, true, Date.now());
	});
	await env.REPOSITORY.get(env.REPOSITORY.idFromName(String(REPO))).remove(REPO, INSTALLATION);
	await env.DB.batch(
		[
			"closed_pulls",
			"breakages",
			"review_records",
			"review_rounds",
			"review_findings",
			"deliveries",
			"repositories",
			"installations",
			"sessions",
			"tokens",
			"people",
			"app",
		].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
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
	await runInDurableObject(env.INSTALLATION.get(env.INSTALLATION.idFromName(String(INSTALLATION))), (_, state) => {
		state.storage.sql.exec("DELETE FROM gate_spend");
	});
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

/** A card's markup on the inbox. */
function section(html: string, number: number): string {
	const start = html.indexOf(`<section id="pull-${REPO}-${number}"`);
	return start < 0 ? "" : html.slice(start, html.indexOf("</section>", start));
}

/** Delivers a pull request's edit, which has its repository read it again. */
async function edited(number: number): Promise<void> {
	await deliver("pull_request", { action: "edited", pull_request: { number } });
	await settle();
}

/** The merge intents, oldest first: each tap's head, how it stands, and why. */
async function intents() {
	return (await index().prepare("SELECT number, head, state, reason FROM merge_intents ORDER BY id").all()).results;
}

/** Runs the repository's alarm now, as when a merge intent falls due with no read of its pull request first. */
async function alarm(): Promise<void> {
	const object = env.REPOSITORY.get(env.REPOSITORY.idFromName(String(REPO)));
	await runInDurableObject(object, async (_, state) => {
		await state.storage.put("due:index", Date.now());
		await state.storage.setAlarm(Date.now());
	});
	await read(REPO);
}

test("every reviewed, green, ready pull request gets a card, whatever queue its base has", async () => {
	const ready = await open(1);
	await open(2, undefined, { pull: { draft: true } });
	const unreviewed = await github.commit(REPO, repo().commit, { "x.txt": "x\n" });
	await open(3, undefined, { pull: { body: body(unreviewed) } });
	await open(4, undefined, { pull: { labels: [ACTIVE_LABEL] } });
	// A required check still pending on the head is the candidate's to run, as pull requests run none.
	const pending = await open(5, undefined, { checks: null });
	await open(6, undefined, { checks: "failure" });
	// An optional check that does run on the head is waited for, as the candidate runs only required ones.
	const optional = await open(7);
	github.setChecks(REPO, optional, [
		{ name: "ci", conclusion: "success" },
		{ name: "lint", conclusion: null },
	]);
	await deliver("check_run", { action: "completed", check_run: { head_sha: optional } });
	// The release check is the queue's to read on the head, so it is waited for even though it is required.
	const required = repo().required;
	repo().required = [...required, "kixel.quest release"];
	const releasing = await open(8);
	github.setChecks(REPO, releasing, [
		{ name: "ci", conclusion: "success" },
		{ name: "kixel.quest release", conclusion: null },
	]);
	await deliver("check_run", { action: "completed", check_run: { head_sha: releasing } });
	await settle();
	expect(await cards()).toEqual({ 1: ready, 5: pending });
	expect(section(await pageOf(1), 1)).toContain(
		"As last read, main requires the queue&#39;s gate, so Merge pins this head for the queue.",
	);
	// The card, and the prompt the base's own quest asks.
	expect(await alice.page("/")).toMatch(/>Inbox<span [^>]*>3<\/span>/);

	// A base whose queue cannot run keeps its cards, each saying why, but a required check pending on a head is no longer
	// the candidate's to run.
	repo().required = required;
	repo().bypass = false;
	await deliver("repository_ruleset", { action: "edited" });
	await settle();
	expect(await cards()).toEqual({ 1: ready });
	const broken = section(await pageOf(1), 1);
	expect(broken).toContain(">Queue error</span>");
	expect(broken).toContain("does not let the App bypass it");
	expect(broken).toContain("which lands it once it runs again");

	// So does a base no queue serves, whose Merge lands the head directly.
	repo().bypass = true;
	repo().required = ["ci"];
	await deliver("repository_ruleset", { action: "edited" });
	await settle();
	expect(await cards()).toEqual({ 1: ready });
	const plain = section(await pageOf(1), 1);
	expect(plain).not.toContain("Queue error");
	expect(plain).toContain("As last read, no queue gates main, so Merge merges this head directly");
});

test("a card shows its size, risk, reviews, follow-ups, and context in sections, with its Markdown made safe", async () => {
	await github.push(REPO, {
		"quest/m0/widget-1.md":
			"# [L] Widget\n\n## Goal\n\nShip the **widget**.\n\n## Plan\n\nBuild it <script>alert(1)</script> [here](javascript:alert(1)).\n",
	});
	await deliver("push", { ref: "refs/heads/main" });
	await settle();
	const files = {
		"widget-1.txt": "widget\n",
		"quest/m0/later.md": "# [S] Later\n\n## Goal\n\nDo the **later** part.\n",
	};
	const record = [
		"Rewritten by `quest review` after each round.",
		"",
		"- Reviewer: Codex, gpt-6.1-sol, high effort",
		"- Session: `s1`, round 2",
		"- Score: 9/10, `Lands once the <b>test</b> is fixed.`",
		"- Rounds: 2; findings 3 (high 1, low 2): fixed 2, refuted 1, open 0",
		"",
		"- Reviewer: Codex, gpt-6.1-sol, medium effort, shadow",
		"- Session: `s2`, round 1",
		"- Score: 3/10, `Wrong approach.`",
		"- Rounds: 1; findings 0: fixed 0, refuted 0, open 0",
		"",
		"- Reviewer: Claude Code, claude-opus-5-5, high effort",
		"- Session: `s3`",
		"- Rounds: 1; findings 0: fixed 0, refuted 0, open 0",
	].join("\n");
	const head = await open(1, files, {
		body: (h) =>
			`Adds the <img src=x onerror=alert(1)> widget.\n\n## Follow-ups\n\n- [Later](/quest/m0/later.md) - the rest\n\n## Review\n\n${record}\n\n- Risk: medium, \`touches the queue\`\n- Classified: low by default\n- Head: ${h}\n${github.riskFileLine(REPO)}\n## Models\n\n- Size: XS\n`,
	});
	github.setPull(REPO, { number: 1, reviews: [{ author: "pullfrog", state: "APPROVED", commit: head }] });
	await edited(1);
	const card = section(await pageOf(1), 1);
	expect(card).not.toBe("");
	// The quest's size wins over the size the body records; the header leads with it, then the risk and reviews.
	const header = card.slice(0, card.indexOf("<h4"));
	expect(header).toMatch(
		/>L<\/span>[\s\S]*>Medium risk<\/span>[\s\S]*>Reviews: worth a look<\/span>[\s\S]*>1 follow-up</,
	);
	expect(card).toContain(`<a href="https://github.com/moq-dev/example/pull/1">#1 PR 1</a>`);
	expect(card).toContain(head.slice(0, 7));
	// Its risk reason, its reviewers' tallies, and GitHub's reviews, each in its section.
	expect(card).toContain(">touches the queue</p>");
	expect(card).toContain("Codex, gpt-6.1-sol, high effort</span>: 2 rounds, 3 findings: 2 fixed, 1 refuted");
	expect(card).toContain("(shadow, gates nothing): 1 round, no findings");
	// Each latest-round reviewer's score in its band's tone, with the rationale on demand as text, and no PR-wide round
	// count, which the record does not carry.
	expect(card).not.toContain("review round");
	expect(card).toMatch(/bg-info-soft[^"]*" title="lands once its findings are fixed"><span class="truncate">9\/10</);
	expect(card).toMatch(/bg-danger-soft[^"]*" title="the wrong approach"><span class="truncate">3\/10</);
	expect(card).toMatch(
		/<summary[^>]*>[\s\S]*9\/10[\s\S]*<\/summary>[\s\S]*Lands once the &lt;b&gt;test&lt;\/b&gt; is fixed\./,
	);
	// A reviewer from an earlier round shows its tally and no score.
	expect(card).toMatch(
		/<li><span class="font-medium">Claude Code, claude-opus-5-5, high effort<\/span>: 1 round, no findings<\/li>/,
	);
	expect(card).toContain("pullfrog approved");
	// The follow-up, with its Goal on demand and Keep chosen.
	expect(card).toContain("new quest</span>");
	expect(card).toMatch(/<summary[^>]*>Goal<\/summary>[\s\S]*Do the <strong>later<\/strong> part\./);
	expect(card).toMatch(/<input type="radio" class="sr-only" name="keep\.0" value="keep" checked/);
	// What explains it, behind one tap: its quest's Goal and Plan, and its review record.
	const explain = card.slice(card.indexOf("Explain it first"));
	expect(explain).toContain("Ship the <strong>widget</strong>.");
	expect(explain).toContain("Build it");
	expect(explain).toContain("Rewritten by <code>quest review</code> after each round.");
	// A stranger's Markdown is only ever text and http(s) links.
	expect(card).not.toMatch(/<script|<img|href="javascript/);
	expect(card).toContain("&lt;img src=x onerror=alert(1)&gt;");
	// Delete asks first; Merge and Skip do not.
	expect(card).toContain(
		`data-confirm="Close moq-dev/example#1 without merging? Its author is told who closed it." data-confirm-label="Delete"`,
	);
	expect(card.match(/data-confirm=/g)).toHaveLength(1);

	// With no quest, the size its body records.
	const other = await open(2, undefined, {
		pull: { head: "fix-it" },
		body: (h) => `${body(h)}\n## Models\n\n- Size: XS\n`,
	});
	const second = section(await pageOf(2), 2);
	expect(other).toBeTruthy();
	expect(second.slice(0, second.indexOf("<h4"))).toMatch(/>XS<\/span>[\s\S]*>Low risk<\/span>[\s\S]*>Review attested</);
	expect(second).not.toContain("Reviews pass");
	expect(second).toContain("Its branch claims no quest on main");
});

test("Merge picks the head on the card as the person, and the queue takes it", async () => {
	const head = await open(1);
	expect((await merge(1, { head })).status).toBe(302);
	expect(github.picks).toEqual([`alice #1 ${head}`]);
	expect(pull(1)).toMatchObject({ pinned: head, pickedBy: "alice" });
	expect(await cards()).toEqual({});
	await settle();
	expect(await entry(1)).toMatchObject({ head, source: "pick", picked_by: "alice" });
	expect(await taps()).toEqual([{ number: 1, action: "merge", github_id: 1 }]);
	expect(await intents()).toEqual([]);

	// The PR it lands records the tap whose pick landed it.
	await ci();
	expect(pull(1).merged).toBe(true);
	await deliver("pull_request", { action: "closed", pull_request: { number: 1 } });
	await settle();
	const closed = () =>
		viewsOf(REPO).prepare("SELECT tapped_by, merged_class FROM closed_pulls WHERE number = 1").first();
	expect(await closed()).toEqual({ tapped_by: 1, merged_class: null });

	// A closing read that beat the queue's record of the landing is read again by the day's sweep.
	await viewsOf(REPO).prepare("UPDATE closed_pulls SET tapped_by = NULL").run();
	const object = env.REPOSITORY.get(env.REPOSITORY.idFromName(String(REPO)));
	await runInDurableObject(object, (_, state) => state.storage.delete("statuses"));
	await object.sweep(Date.now());
	expect(await closed()).toEqual({ tapped_by: 1, merged_class: null });
});

test("Merge into a base the gate does not hold merges the head at once, and never arms auto-merge", async () => {
	// `quest queue` is a check like any other: only `quest land` hands a pick to a queue.
	repo().required = ["quest queue", "ci"];
	const head = await open(1);
	github.setChecks(REPO, head, [
		{ name: "ci", conclusion: "success" },
		{ name: "quest queue", conclusion: "success" },
	]);
	await edited(1);
	const tapped = Date.now();
	expect((await merge(1, { head })).status).toBe(302);
	expect(github.picks).toEqual([]);
	expect(github.merges).toEqual([`alice #1 ${head} SQUASH`]);
	expect(pull(1)).toMatchObject({ merged: true, mergedBy: "alice", autoMerge: null });
	expect(await cards()).toEqual({});
	expect(await intents()).toEqual([{ number: 1, head, state: "merged", reason: null }]);
	// The PR it merged records the tap that merged it, picked when it was tapped.
	const closed = await viewsOf(REPO).prepare("SELECT tapped_by, picked_at FROM closed_pulls WHERE number = 1").first();
	expect(closed).toEqual({ tapped_by: 1, picked_at: tapped });
});

test("Merge lands by a method the base's rules allow, and leaves a base in GitHub's own merge queue to GitHub", async () => {
	repo().required = ["ci"];
	repo().mergeMethods = ["merge"];
	const merged = await open(1);
	expect((await merge(1, { head: merged })).status).toBe(302);
	expect(github.merges).toEqual([`alice #1 ${merged} MERGE`]);

	// A base that came to use GitHub's own merge queue is left to it, by a tap before the index heard, and by its cards.
	const queued = await open(2);
	repo().mergeQueue = true;
	const refused = await merge(2, { head: queued });
	expect(refused.status).toBe(409);
	expect(await refused.text()).toContain("main uses GitHub's own merge queue, which a tap does not drive");
	expect(github.merges).toEqual([`alice #1 ${merged} MERGE`]);
	expect(pull(2)).toMatchObject({ merged: false, autoMerge: null, queued: null });
	expect(await intents()).toEqual([{ number: 1, head: merged, state: "merged", reason: null }]);
	// The refusal has its queue read the base again, so its cards go though no webhook came.
	await settle();
	expect(await cards()).toEqual({});
	// Its leaving GitHub's queue is read by the sweep, though no webhook says so.
	repo().mergeQueue = false;
	await sweepQueues();
	await settle();
	expect(await cards()).toEqual({ 2: queued });
	// So is a row a Worker from before the flag wrote, as after a deploy that failed past its migration.
	await index().prepare("UPDATE queues SET native = NULL").run();
	repo().mergeQueue = true;
	await sweepQueues();
	await settle();
	expect(await cards()).toEqual({});
	repo().mergeQueue = false;
	await sweepQueues();
	await settle();

	// A private repository on GitHub Free has no rulesets to read, which limits nothing.
	repo().mergeMethods = undefined;
	github.refuse = (_, path) =>
		path.includes("/rules/branches/")
			? { status: 403, message: "Upgrade to GitHub Pro or make this repository public to enable this feature." }
			: null;
	const free = await open(3);
	expect((await merge(3, { head: free })).status).toBe(302);
	expect(github.merges.at(-1)).toBe(`alice #3 ${free} SQUASH`);
});

test("a gate classic protection requires pins like a ruleset's, and the card says no queue here can serve it", async () => {
	repo().required = ["ci"];
	repo().classic = ["quest land"];
	await deliver("repository_ruleset", { action: "edited" });
	await settle();
	const head = await open(1);
	const card = section(await pageOf(1), 1);
	expect(card).toContain(">Queue error</span>");
	expect(card).toContain("has classic branch protection");
	expect(card).toContain("Merge pins this head for the queue, which lands it once it runs again");
	expect((await merge(1, { head })).status).toBe(302);
	expect(github.merges).toEqual([]);
	expect(pull(1)).toMatchObject({ pinned: head, merged: false });
});

test("a direct Merge reads the pull request again first, so a hold or signal since its card was read lands nothing", async () => {
	repo().required = ["ci"];
	const head = await open(1);
	// A session takes it, with no webhook yet.
	github.setPull(REPO, { number: 1, labels: [ACTIVE_LABEL] });
	const res = await merge(1, { head });
	expect(res.status).toBe(409);
	expect(await res.text()).toContain("its card changed since it was shown");
	expect(github.merges).toEqual([]);
	expect(await intents()).toEqual([]);
	expect(await cards()).toEqual({});
});

test("a hold marked after the fresh read stops a tap's or an intent's merge just before it is sent", async () => {
	repo().required = ["ci"];
	/** Marks the pull request as a hold's webhook does, once the merge path asks GitHub whether it can merge. */
	const markOnPick = async (query: string) => {
		if (!query.includes("query CardPick(")) {
			github.beforeGraphql = markOnPick;
			return;
		}
		await index().prepare("UPDATE pulls SET marked_at = status_at WHERE number = 1").run();
	};
	const head = await open(1);
	github.beforeGraphql = markOnPick;
	const res = await merge(1, { head });
	expect(res.status).toBe(409);
	expect(await res.text()).toContain("its card changed since it was shown");
	expect(github.merges).toEqual([]);

	await edited(1);
	github.setPull(REPO, { number: 1, mergeState: "BLOCKED" });
	await edited(1);
	await merge(1, { head });
	expect(await intents()).toMatchObject([{ state: "waiting" }]);
	github.setPull(REPO, { number: 1, mergeState: "CLEAN" });
	github.beforeGraphql = markOnPick;
	await edited(1);
	expect(github.merges).toEqual([]);
	expect(await intents()).toMatchObject([{ state: "waiting", reason: "a change since its read is still to be read" }]);
	// The read the mark asks for finds no hold, and the intent lands.
	vi.setSystemTime(Date.now() + 60_000);
	await edited(1);
	expect(github.merges).toEqual([`alice #1 ${head} SQUASH`]);
});

test("a hold's webhook whose row write has yet to land stops a tap's merge too", async () => {
	repo().required = ["ci"];
	const head = await open(1);
	// The session's label arrives as the tap asks GitHub whether it can merge, and its mark is not in the row yet.
	github.beforeGraphql = async function hold(query: string) {
		if (!query.includes("query CardPick(")) {
			github.beforeGraphql = hold;
			return;
		}
		github.setPull(REPO, { number: 1, labels: [ACTIVE_LABEL] });
		await deliver("pull_request", { action: "labeled", pull_request: { number: 1 }, label: { name: ACTIVE_LABEL } });
		await index().prepare("UPDATE pulls SET marked_at = NULL WHERE number = 1").run();
	};
	const res = await merge(1, { head });
	expect(res.status).toBe(409);
	expect(await res.text()).toContain("its card changed since it was shown");
	expect(github.merges).toEqual([]);
});

test("Merge pins auto-merge wherever the gate holds the base, even one Kixel Quest's queue cannot serve", async () => {
	repo().bypass = false;
	await deliver("repository_ruleset", { action: "edited" });
	await settle();
	const broken = await open(1);
	expect((await merge(1, { head: broken })).status).toBe(302);
	expect(pull(1)).toMatchObject({ pinned: broken, merged: false });
	expect(github.picks).toEqual([`alice #1 ${broken}`]);
	expect(github.merges).toEqual([]);
	expect(await intents()).toEqual([]);
	const tap = await index().prepare("SELECT picked_at FROM taps WHERE number = 1").first<{ picked_at: string }>();
	expect(tap?.picked_at).toBe(pull(1).autoMerge);
});

test("a Merge GitHub cannot land yet waits as a merge intent, and lands the head tapped once GitHub allows", async () => {
	repo().required = ["ci"];
	const head = await open(1, undefined, { pull: { mergeState: "BLOCKED" } });
	const tapped = Date.now();
	expect((await merge(1, { head })).status).toBe(302);
	expect(github.merges).toEqual([]);
	expect(github.picks).toEqual([]);
	expect(await cards()).toEqual({});
	expect(await intents()).toEqual([
		{ number: 1, head, state: "waiting", reason: "GitHub is waiting on a check or rule its base requires" },
	]);
	const page = await alice.page("/inbox?tab=merge");
	expect(page).toContain("<h3>Merging</h3>");
	expect(page).toContain(
		"Waiting since alice&#39;s tap 0m ago: GitHub is waiting on a check or rule its base requires",
	);

	// A read that finds it still blocked asks again and waits on, counting the read it made itself as asked.
	await edited(1);
	expect(github.merges).toEqual([]);
	const asked = await index()
		.prepare("SELECT i.tried_at >= u.status_at AS asked FROM merge_intents i JOIN pulls u ON u.number = i.number")
		.first();
	expect(asked).toEqual({ asked: 1 });
	// An approval its base requires but lacks waits too, though GitHub would let an admin merge past it.
	github.setPull(REPO, { number: 1, mergeState: "CLEAN", reviewDecision: "REVIEW_REQUIRED" });
	await edited(1);
	expect(github.merges).toEqual([]);
	expect(await intents()).toMatchObject([{ state: "waiting", reason: "it lacks an approval its base requires" }]);
	// So does a hold the index has yet to hear of, as its pull request is read again first.
	github.setPull(REPO, { number: 1, reviewDecision: "APPROVED", labels: [ACTIVE_LABEL] });
	await index().prepare("UPDATE merge_intents SET due_at = ?").bind(Date.now()).run();
	await alarm();
	expect(github.merges).toEqual([]);
	expect(await intents()).toMatchObject([{ state: "waiting", reason: expect.stringContaining("holds") }]);

	vi.setSystemTime(Date.now() + 60_000);
	github.setPull(REPO, { number: 1, labels: [] });
	await edited(1);
	expect(github.merges).toEqual([`alice #1 ${head} SQUASH`]);
	expect(pull(1)).toMatchObject({ merged: true, mergedBy: "alice" });
	expect(await intents()).toEqual([{ number: 1, head, state: "merged", reason: null }]);
	expect(await alice.page("/inbox?tab=merge")).not.toContain("<h3>Merging</h3>");
	// It counts as picked from the tap, and as merged by it.
	const closed = await viewsOf(REPO)
		.prepare("SELECT tapped_by, picked_at, queued_ms FROM closed_pulls WHERE number = 1")
		.first<{
			tapped_by: number;
			picked_at: number;
			queued_ms: number;
		}>();
	expect(closed).toMatchObject({ tapped_by: 1, picked_at: tapped });
	expect(closed?.queued_ms).toBeGreaterThanOrEqual(60_000);
});

test("Merge into a base named with a slash lands there, only once its head holds that base's tip", async () => {
	const main = repo().commit;
	const release = await github.commit(REPO, main, { "release.txt": "release\n" }, "release");
	repo().branches.set("release/2026", release);
	const behind = await open(1, undefined, { pull: { base: "release/2026" } });
	expect(await cards()).toEqual({ 1: behind });
	// A form from before a retarget names the base it showed, and lands nothing.
	expect((await merge(1, { head: behind })).status).toBe(409);
	// GitHub would merge a head only behind its base, which nothing built merged with it.
	const refused = await merge(1, { head: behind, base: "release/2026" });
	expect(refused.status).toBe(409);
	expect(await refused.text()).toContain("release/2026 moved past its head");
	expect(github.merges).toEqual([]);
	// So is one GitHub calls behind or conflicting, which only a push mends, rather than left waiting as an intent.
	for (const [mergeState, says] of [
		["BEHIND", "release/2026 moved past its head"],
		["DIRTY", "it conflicts with release/2026"],
	]) {
		github.setPull(REPO, { number: 1, mergeState });
		const stuck = await merge(1, { head: behind, base: "release/2026" });
		expect(stuck.status).toBe(409);
		expect(await stuck.text()).toContain(says);
	}
	expect(await intents()).toEqual([]);
	github.setPull(REPO, { number: 1, mergeState: "CLEAN" });
	const head = await github.commit(REPO, release, { "widget-1.txt": "widget\n" });
	github.setChecks(REPO, head, [{ name: "ci", conclusion: "success" }]);
	github.setPull(REPO, { number: 1, sha: head, body: body(head) });
	await attest(github, REPO, 1);
	await edited(1);
	expect((await merge(1, { head, base: "release/2026" })).status).toBe(302);
	expect(github.merges).toEqual([`alice #1 ${head} SQUASH`]);
	const landed = github.commits.get(repo().branches.get("release/2026") as string);
	expect(Object.fromEntries(landed?.files ?? [])).toMatchObject({
		"release.txt": "release\n",
		"widget-1.txt": "widget\n",
	});
	expect(repo().commit).toBe(main);
});

test("a base in GitHub's own queue by classic protection alone keeps its cards, and GitHub's live flag refuses a tap before any answers are pushed", async () => {
	repo().required = ["ci"];
	const files = { "quest/m0/owner.md": `${OWNER}- Maintainer: a new question\n` };
	const head = await open(1, files, { followUps: ["- [Owner](/quest/m0/owner.md) - asks"] });
	const shown = await shownOf(1);
	// No ruleset says so, so only the pull request itself reports it, which the card does not read.
	repo().classicQueue = true;
	await sweepQueues();
	await settle();
	expect(await cards()).toEqual({ 1: head });
	const refused = await merge(1, { "text.0.0": "Yes", head, shown });
	expect(refused.status).toBe(409);
	expect(await refused.text()).toContain("main uses GitHub's own merge queue");
	expect(pull(1).sha).toBe(head);
	expect(github.merges).toEqual([]);
	expect(await intents()).toEqual([]);
});

test("Merge leaves a gated base in GitHub's own queue by classic protection alone, and a pick no method serves keeps an older request", async () => {
	repo().required = ["quest land", "ci"];
	repo().classicQueue = true;
	const queued = await open(1);
	const refused = await merge(1, { head: queued });
	expect(refused.status).toBe(409);
	expect(await refused.text()).toContain("main uses GitHub's own merge queue");
	expect(github.picks).toEqual([]);

	repo().classicQueue = false;
	repo().mergeMethods = [];
	const head = await open(2);
	const older = new Date().toISOString();
	github.setPull(REPO, { number: 2, autoMerge: older, pinned: null, pickedBy: "bob" });
	const none = await merge(2, { head });
	expect(none.status).toBe(409);
	expect(await none.text()).toContain("main's rules allow no merge method");
	expect(pull(2)).toMatchObject({ autoMerge: older });
});

test("Merge takes no merge commit into a base whose history must be linear", async () => {
	repo().required = ["ci"];
	repo().mergeMethods = ["merge", "rebase"];
	repo().linear = true;
	const head = await open(1);
	expect((await merge(1, { head })).status).toBe(302);
	expect(github.merges).toEqual([`alice #1 ${head} REBASE`]);

	// Nor where classic protection requires it.
	repo().linear = false;
	repo().classicLinear = true;
	const classic = await open(2);
	expect((await merge(2, { head: classic })).status).toBe(302);
	expect(github.merges).toEqual([`alice #1 ${head} REBASE`, `alice #2 ${classic} REBASE`]);
});

test("a low-risk pull request whose class no gated queue lands keeps its card", async () => {
	repo().required = ["ci"];
	await riskFile(RISK);
	const head = await open(1, { "docs/guide.md": "guide\n", "notes.md": "notes\n" });
	expect(await cards()).toEqual({ 1: head });
	expect(await entry(1)).toBeNull();
	// Nor does a gated queue whose rules keep it from running, as classic protection's gate does.
	repo().required = ["quest land", "ci"];
	repo().classic = [];
	await sweepQueues();
	await settle();
	expect(await index().prepare("SELECT gated, refusal FROM queues").first()).toMatchObject({
		gated: 1,
		refusal: expect.stringContaining("classic branch protection"),
	});
	expect(await cards()).toEqual({ 1: head });
});

test("a merge intent stops once its tapper no longer maintains", async () => {
	repo().required = ["ci"];
	const head = await open(1, undefined, { pull: { mergeState: "BLOCKED" } });
	await merge(1, { head });
	// The deployment's admin flag decides nothing here.
	await env.DB.prepare("UPDATE people SET admin = 0 WHERE login = 'alice'").run();
	await edited(1);
	expect(await intents()).toMatchObject([{ state: "waiting" }]);
	// GitHub no longer lists her as an owner once the pass reads her membership, as it does when hers is old.
	await env.DB.prepare("UPDATE people SET members_at = ? WHERE login = 'alice'")
		.bind(Date.now() - auth.ACCESS_AGE - 1)
		.run();
	repo().maintainers.delete("alice");
	github.setPull(REPO, { number: 1, mergeState: "CLEAN" });
	await env.REPOSITORY.get(env.REPOSITORY.idFromName(String(REPO))).sweep(Date.now());
	expect(github.merges).toEqual([]);
	expect(await intents()).toMatchObject([{ state: "gone", reason: "alice no longer maintains moq-dev/example" }]);
});

test("a merge intent waits for a tapper who signed out everywhere", async () => {
	repo().required = ["ci"];
	// Bob's run reviews it, so blocking alice hides no post.
	github.users.set("bob", 3);
	repo().readers.add("bob");
	repo().writers = new Set(["alice", "bob"]);
	await new Browser().signIn(github, "bob");
	const head = await open(1, undefined, { pull: { mergeState: "BLOCKED" }, attested: { githubId: 3 } });
	await merge(1, { head });
	// Signed out everywhere, with her access due a listing that has no token to list with.
	await env.DB.prepare("DELETE FROM tokens WHERE github_id = 1").run();
	await env.DB.prepare("UPDATE people SET members_at = ? WHERE github_id = 1")
		.bind(Date.now() - auth.ACCESS_AGE - 1)
		.run();
	await edited(1);
	expect(await intents()).toMatchObject([
		{ state: "waiting", reason: "alice must sign in to kixel.quest again for it to merge" },
	]);
	// Nothing about her pull request changes once she signs in, so nothing is due before then.
	expect(await index().prepare("SELECT due_at FROM merge_intents").first("due_at")).toBeNull();
});

test("a merge intent whose pull request was retargeted ends", async () => {
	repo().required = ["ci"];
	const head = await open(1, undefined, { pull: { mergeState: "BLOCKED" } });
	await merge(1, { head });
	repo().branches.set("next", repo().commit);
	github.setPull(REPO, { number: 1, base: "next" });
	await edited(1);
	expect(await intents()).toMatchObject([{ state: "gone", reason: "its base moved to next" }]);
});

test("a merge intent reads its tapper's access again once it is old, as their own request would", async () => {
	repo().required = ["ci"];
	const head = await open(1, undefined, { pull: { mergeState: "BLOCKED" } });
	await merge(1, { head });
	// GitHub dropped alice to push, which only a new read of her access learns.
	repo().maintainers.delete("alice");
	await env.DB.prepare("UPDATE people SET members_at = ? WHERE github_id = 1")
		.bind(Date.now() - auth.ACCESS_AGE - 1)
		.run();
	github.setPull(REPO, { number: 1, mergeState: "CLEAN" });
	await edited(1);
	expect(github.merges).toEqual([]);
	expect(await intents()).toMatchObject([{ state: "gone", reason: "alice no longer maintains moq-dev/example" }]);
});

test("a merge intent for a contributor's PR lands while its tapper may merge", async () => {
	repo().required = ["ci"];
	// Mallory cannot push here; Carol, who can, posts its review.
	repo().writers = new Set(["alice", "carol"]);
	github.users.set("mallory", 2);
	const head = await open(1, undefined, { pull: { user: "mallory", mergeState: "BLOCKED" } });
	await merge(1, { head });
	// A tapper GitHub will not let merge here meets that on every retry, so the intent stops.
	repo().writers = new Set(["mallory", "carol"]);
	github.setPull(REPO, { number: 1, mergeState: "CLEAN" });
	// Within the time her access is trusted, so only GitHub's refusal stops it.
	await env.DB.prepare("UPDATE people SET members_at = ? WHERE github_id = 1").bind(Date.now()).run();
	await index().prepare("UPDATE merge_intents SET due_at = ?").bind(Date.now()).run();
	await alarm();
	expect(github.merges).toEqual([`alice #1 ${head} SQUASH`]);
	expect(await intents()).toMatchObject([
		{ state: "gone", reason: "GitHub refused the merge: alice cannot merge into moq-dev/example" },
	]);
});

test("a merge GitHub took though its answer was lost counts as the tap's, and one its tapper made by hand does not", async () => {
	repo().required = ["ci"];
	const first = await open(1, undefined, { pull: { mergeState: "BLOCKED" } });
	const second = await open(2, undefined, { pull: { mergeState: "BLOCKED" } });
	await merge(1, { head: first });
	await merge(2, { head: second });
	github.setPull(REPO, { number: 1, mergeState: "CLEAN" });
	github.loseMerge = "alice";
	await edited(1);
	expect(pull(1).merged).toBe(true);
	expect((await intents())[0]).toMatchObject({ state: "merged" });
	// The tapper merging the head it waits at on GitHub, with no merge of the tap's sent, is their own merge.
	github.setPull(REPO, { number: 2, state: "closed", merged: true, mergedBy: "alice" });
	await edited(1);
	await edited(2);
	expect(await intents()).toEqual([
		{ number: 1, head: first, state: "merged", reason: null },
		{ number: 2, head: second, state: "gone", reason: "it closed" },
	]);
	const closed = await viewsOf(REPO).prepare("SELECT number, tapped_by FROM closed_pulls ORDER BY number").all();
	expect(closed.results).toEqual([
		{ number: 1, tapped_by: 1 },
		{ number: 2, tapped_by: null },
	]);

	// Nor is a merge someone else's beat it to, though its own answer was lost.
	github.users.set("bob", 2);
	const third = await open(3, undefined, { pull: { mergeState: "BLOCKED" } });
	await merge(3, { head: third });
	github.setPull(REPO, { number: 3, mergeState: "CLEAN" });
	github.loseMerge = "bob";
	await edited(3);
	expect((await intents())[2]).toMatchObject({ number: 3, state: "gone", reason: "it is merged" });
});

test("a merge intent goes once its head or base moves, so a push or retarget after the tap never lands", async () => {
	repo().required = ["ci"];
	const head = await open(1, undefined, { pull: { mergeState: "BLOCKED" } });
	await merge(1, { head });
	const pushed = await push(1, { "more.txt": "more\n" });
	github.setPull(REPO, { number: 1, mergeState: "CLEAN" });
	await edited(1);
	expect(github.merges).toEqual([]);
	expect(pull(1).merged).toBe(false);
	expect(await intents()).toEqual([{ number: 1, head, state: "gone", reason: `its head moved to ${pushed}` }]);
	// Its card comes back at the new head, for a tap of its own, and the inbox says why the tap stopped.
	expect(await cards()).toEqual({ 1: pushed });
	const page = await alice.page("/inbox?tab=merge");
	expect(page).toMatch(/>Stopped<\/span>[\s\S]*Stopped waiting on alice&#39;s tap 0m ago: its head moved to/);
	expect(page.slice(page.indexOf("<h3>Merging</h3>"), page.indexOf("<h3>Merging</h3>") + 2000)).not.toContain(
		">Cancel</button>",
	);
	vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000 + 1);
	expect(await alice.page("/inbox?tab=merge")).not.toContain("<h3>Merging</h3>");

	// A push the index has not read yet goes too, as the intent reads its pull request before it merges.
	github.setPull(REPO, { number: 1, mergeState: "BLOCKED" });
	await merge(1, { head: pushed });
	expect((await intents()).at(-1)).toMatchObject({ head: pushed, state: "waiting" });
	expect(await alice.page("/inbox?tab=merge")).not.toContain(">Stopped</span>");
	const unseen = await github.commit(REPO, pushed, { "late.txt": "late\n" });
	github.setPull(REPO, { number: 1, sha: unseen, mergeState: "CLEAN" });
	await index().prepare("UPDATE merge_intents SET due_at = ?").bind(Date.now()).run();
	await alarm();
	expect(github.merges).toEqual([]);
	expect(pull(1).merged).toBe(false);
	expect((await intents()).at(-1)).toMatchObject({ state: "gone", reason: `its head moved to ${unseen}` });

	// So does one whose pull request now merges somewhere else.
	github.setChecks(REPO, unseen, [{ name: "ci", conclusion: "success" }]);
	github.setPull(REPO, { number: 1, body: body(unseen), mergeState: "BLOCKED" });
	await attest(github, REPO, 1);
	await edited(1);
	await merge(1, { head: unseen });
	repo().branches.set("release", repo().commit);
	github.setPull(REPO, { number: 1, base: "release", mergeState: "CLEAN" });
	await edited(1);
	expect(github.merges).toEqual([]);
	expect((await intents()).at(-1)).toMatchObject({ state: "gone", reason: "its base moved to release" });
});

test("a merge intent asks again soon while GitHub works out whether it can merge, and says why GitHub refused", async () => {
	repo().required = ["ci"];
	const head = await open(1, undefined, { pull: { mergeState: "UNKNOWN" } });
	await merge(1, { head });
	expect(await intents()).toEqual([
		{ number: 1, head, state: "waiting", reason: "GitHub is still working out whether it can merge" },
	]);
	const object = env.REPOSITORY.get(env.REPOSITORY.idFromName(String(REPO)));
	const due = await index().prepare("SELECT due_at FROM merge_intents").first<{ due_at: number }>();
	// An alarm another change brings forward leaves the retry set.
	await runInDurableObject(object, (_, state) => state.storage.setAlarm(Date.now()));
	await read(REPO);
	const alarmAt = await runInDurableObject(object, (_, state) => state.storage.getAlarm());
	expect(github.merges).toEqual([]);
	expect(await index().prepare("SELECT due_at FROM merge_intents").first()).toEqual(due);
	expect(alarmAt).toBe(due?.due_at);
	// Still unknown when asked again, it waits for the next read or the sweep rather than asking every minute.
	vi.setSystemTime(Date.now() + 61_000);
	await read(REPO);
	expect(await index().prepare("SELECT due_at FROM merge_intents").first()).toEqual({ due_at: null });
	github.setPull(REPO, { number: 1, mergeState: "CLEAN" });
	github.mergeRefusal = "Base branch was modified. Review and try the merge again.";
	await edited(1);
	expect(github.merges).toEqual([`alice #1 ${head} SQUASH`]);
	expect(await intents()).toEqual([
		{
			number: 1,
			head,
			state: "waiting",
			reason: "GitHub refused the merge: Base branch was modified. Review and try the merge again.",
		},
	]);
	// The sweep asks again though nothing was read since.
	await object.sweep(Date.now());
	expect(github.merges).toEqual([`alice #1 ${head} SQUASH`, `alice #1 ${head} SQUASH`]);
	expect(pull(1).merged).toBe(true);
	expect(await intents()).toMatchObject([{ state: "merged" }]);
});

test("answers recorded outside a queue wait for their commit's checks, and land that commit once they pass", async () => {
	repo().required = ["ci"];
	const files = { "quest/m0/owner.md": `${OWNER}- Maintainer: a new question\n` };
	const head = await open(1, files, { followUps: ["- [Owner](/quest/m0/owner.md) - asks"] });
	const shown = await shownOf(1);
	// GitHub fails every read of it after the push, so the index still shows the old head.
	github.beforeUpdateRefs = {
		branch: "quest/m0/widget-1",
		run: () => {
			github.down = "/pulls/1";
		},
	};
	expect((await merge(1, { "text.0.0": "Yes", head, shown })).status).toBe(302);
	const pushed = pull(1).sha;
	expect(github.commits.get(pushed)?.parents).toEqual([head]);
	expect(github.merges).toEqual([]);
	expect(await intents()).toEqual([
		{
			number: 1,
			head: pushed,
			state: "waiting",
			reason: "its checks have yet to run on the commit recording its follow-ups' answers",
		},
	]);
	// Until a read works, the index holds the head the tap saw, which cannot speak for the intent's.
	expect(await cards()).toEqual({ 1: head });
	await settle();
	await env.REPOSITORY.get(env.REPOSITORY.idFromName(String(REPO))).sweep(Date.now());
	expect(await intents()).toMatchObject([{ head: pushed, state: "waiting" }]);
	github.down = null;
	await settle();
	expect(await cards()).toEqual({});
	expect(await intents()).toMatchObject([{ head: pushed, state: "waiting" }]);

	// A failing check leaves it waiting.
	github.setChecks(REPO, pushed, [{ name: "ci", conclusion: "failure" }]);
	await deliver("check_run", { action: "completed", check_run: { head_sha: pushed } });
	await settle();
	expect(github.merges).toEqual([]);
	expect(await intents()).toMatchObject([{ state: "waiting", reason: expect.stringContaining("checks") }]);

	vi.setSystemTime(Date.now() + 60_000);
	github.setChecks(REPO, pushed, [{ name: "ci", conclusion: "success" }]);
	await deliver("check_run", { action: "completed", check_run: { head_sha: pushed } });
	await settle();
	expect(github.merges).toEqual([`alice #1 ${pushed} SQUASH`]);
	expect(await intents()).toMatchObject([{ state: "merged" }]);
});

test("a merge intent whose follow-ups changed at the same head stops, so no tap's consent is merged past", async () => {
	repo().required = ["ci"];
	const files = { "quest/m0/owner.md": `${OWNER}- Maintainer: a new question\n` };
	const head = await open(1, files, { followUps: ["- [Owner](/quest/m0/owner.md) - asks"] });
	const shown = await shownOf(1);
	expect((await merge(1, { "text.0.0": "Yes", head, shown })).status).toBe(302);
	const pushed = pull(1).sha;
	// A link added after the answers, then the checks pass.
	github.setPull(REPO, {
		number: 1,
		body: body(head, ["- [Owner](/quest/m0/owner.md) - asks", "- [Example](/quest/README.md) - linked later"]),
	});
	github.setChecks(REPO, pushed, [{ name: "ci", conclusion: "success" }]);
	await deliver("check_run", { action: "completed", check_run: { head_sha: pushed } });
	await settle();
	expect(github.merges).toEqual([]);
	expect(await intents()).toMatchObject([
		{
			head: pushed,
			state: "gone",
			reason: expect.stringContaining("quest/README.md, added after the answers recorded"),
		},
	]);
	expect(await cards()).toEqual({ 1: pushed });
});

test("Cancel stops the merge intent its page showed, and its card comes back", async () => {
	repo().required = ["ci"];
	const head = await open(1, undefined, { pull: { mergeState: "BLOCKED" } });
	await merge(1, { head });
	expect(await cards()).toEqual({});
	const shown = /name="id" value="(\d+)"/.exec(await alice.page("/inbox?tab=merge"))?.[1] as string;
	expect((await alice.post(`/inbox/pulls/${REPO}/1/cancel`, { id: "999" })).status).toBe(409);
	// Someone who does not maintain the repository neither sees it nor cancels it, even inside its object.
	const repository = env.REPOSITORY.get(env.REPOSITORY.idFromName(String(REPO)));
	expect(await repository.cancel(1, Number(shown), 999, Date.now())).toBe(false);
	await env.DB.prepare("UPDATE org_memberships SET role = ? WHERE github_id = 1").bind("member").run();
	expect(await alice.page("/inbox?tab=merge")).not.toContain("<h3>Merging</h3>");
	expect((await alice.post(`/inbox/pulls/${REPO}/1/cancel`, { id: shown })).status).toBe(404);
	await env.DB.prepare("UPDATE org_memberships SET role = ? WHERE github_id = 1").bind("admin").run();
	expect(await alice.page("/inbox?tab=merge")).toContain("<h3>Merging</h3>");
	expect((await alice.post(`/inbox/pulls/${REPO}/1/cancel`, { id: shown })).status).toBe(302);
	expect(await intents()).toEqual([{ number: 1, head, state: "gone", reason: "cancelled" }]);
	expect(await cards()).toEqual({ 1: head });
	// Whoever cancelled it knows why it stopped.
	expect(await alice.page("/inbox?tab=merge")).not.toContain("<h3>Merging</h3>");

	// Once its base requires the gate, an intent goes, so a tap pins instead.
	await merge(1, { head });
	expect((await intents()).at(-1)).toMatchObject({ state: "waiting" });
	// A page still showing the earlier intent cancels nothing, though the new one waits at the same head.
	expect((await alice.post(`/inbox/pulls/${REPO}/1/cancel`, { id: shown })).status).toBe(409);
	expect((await intents()).at(-1)).toMatchObject({ state: "waiting" });
	repo().required = ["quest land", "ci"];
	await edited(1);
	expect((await intents()).at(-1)).toMatchObject({
		state: "gone",
		reason: "main came to require the queue's gate; tap Merge again to pin it",
	});
	expect(github.merges).toEqual([]);
	expect(await cards()).toEqual({ 1: head });

	// So does one whose base came to use GitHub's own merge queue, though the base's card rule hides its card.
	repo().required = ["ci"];
	await deliver("repository_ruleset", { action: "edited" });
	await settle();
	await merge(1, { head });
	expect((await intents()).at(-1)).toMatchObject({ state: "waiting" });
	repo().mergeQueue = true;
	await deliver("repository_ruleset", { action: "edited" });
	await settle();
	await edited(1);
	expect((await intents()).at(-1)).toMatchObject({
		state: "gone",
		reason: "main uses GitHub's own merge queue, which a tap does not drive; queue it on GitHub",
	});
	expect(github.merges).toEqual([]);

	// And one classic protection put in GitHub's queue, which no ruleset shows: GitHub's live flag refuses its merge.
	repo().mergeQueue = false;
	await sweepQueues();
	await settle();
	await merge(1, { head });
	expect((await intents()).at(-1)).toMatchObject({ state: "waiting" });
	repo().classicQueue = true;
	await edited(1);
	expect((await intents()).at(-1)).toMatchObject({
		state: "gone",
		reason: "main uses GitHub's own merge queue, which a tap does not drive; queue it on GitHub",
	});
	expect(github.merges).toEqual([]);
});

test("a Merge tap whose pick was dropped and made again outside the inbox did not land its PR", async () => {
	const head = await open(1);
	expect((await merge(1, { head })).status).toBe(302);
	await settle();
	// Bob picks the same head again later, as `quest merge` would.
	vi.setSystemTime(Date.now() + 60_000);
	github.setPull(REPO, { number: 1, autoMerge: new Date().toISOString(), pinned: head, pickedBy: "bob" });
	await deliver("pull_request", { action: "edited", pull_request: { number: 1 } });
	await settle();
	expect(await entry(1)).toMatchObject({ head, source: "pick", picked_by: "bob" });
	await ci();
	expect(pull(1).merged).toBe(true);
	await deliver("pull_request", { action: "closed", pull_request: { number: 1 } });
	await settle();
	const closed = await viewsOf(REPO).prepare("SELECT tapped_by FROM closed_pulls WHERE number = 1").first();
	expect(closed).toEqual({ tapped_by: null });
	expect(await taps()).toEqual([{ number: 1, action: "merge", github_id: 1 }]);
});

/** The taps recorded, oldest first. */
async function taps() {
	return (await index().prepare("SELECT number, action, github_id FROM taps ORDER BY at, number").all()).results;
}

test("Merge records the follow-ups' answers on the branch and picks that head, with no second card", async () => {
	const files = {
		"quest/m0/alpha.md":
			"# [S] Alpha\n\n## Goal\n\nDo alpha.\n\n## Waiting\n\n- Maintainer: name it alpha or beta?\n  - alpha (Recommended) - shorter\n  - beta\n- Maintainer (action): rotate the key\n\n## Related\n\n- [Beta](/quest/m0/beta.md) - its sibling\n",
		"quest/m0/beta.md": "# [S] Beta\n\n## Goal\n\nDo beta.\n",
		"quest/m0/owner.md": `${OWNER}- Maintainer: a new question\n`,
		"widget.txt": "widget\n",
	};
	const followUps = [
		"- [Alpha](/quest/m0/alpha.md) - does alpha",
		"- [Beta](/quest/m0/beta.md) - does beta",
		"- [Owner](/quest/m0/owner.md) - asks a new question",
		"- [Elsewhere](https://github.com/moq-dev/quest/blob/main/quest/m0/x.md) - for /quest-plan there",
	];
	const head = await open(1, files, { followUps });
	expect(await cards()).toEqual({ 1: head });
	const html = section(await pageOf(1), 1);
	expect(html).toContain("name it alpha or beta?");
	expect(html).toMatch(/name="choice\.0\.0" value="alpha" checked/);
	expect(html).toContain('name="choice.0.0" value="beta"');
	expect(html).not.toContain("Take the recommendation");
	// An action is the maintainer's to take once it lands, so the card does not ask it.
	expect(html).not.toContain("rotate the key");
	expect(html).toContain("a new question");
	// The base already asked it, as a prompt of its own, so the card does not ask it again.
	expect(await alice.page("/inbox?tab=decisions&view=list")).toContain("an old question");
	expect(html).not.toContain("an old question");
	expect(html).not.toContain("Elsewhere");
	const shown = html.match(/name="shown" value="([^"]*)"/)?.[1]?.replaceAll("&quot;", '"') ?? "";

	expect((await merge(1, { head, shown: `${shown} `, "keep.1": "drop" })).status).toBe(400);
	const answers = {
		head,
		shown,
		"keep.0": "keep",
		"keep.1": "drop",
		"choice.0.0": "alpha",
		"text.2.0": "Do it my way",
	};
	// A decision takes only one of its own choices, and prose only words.
	expect((await merge(1, { ...answers, "choice.0.0": "gamma" })).status).toBe(400);
	expect((await merge(1, { ...answers, "text.2.0": " " })).status).toBe(400);
	const res = await merge(1, answers);
	expect(res.status).toBe(302);

	const pushed = pull(1).sha;
	expect(pushed).not.toBe(head);
	const commit = github.commits.get(pushed);
	expect(commit).toMatchObject({ parents: [head], author: "alice" });
	const alpha = commit?.files.get("quest/m0/alpha.md") ?? "";
	expect(alpha).toContain(
		'Decided 2030-03-04 (alice, kixel.quest inbox) on "name it alpha or beta?": ✅ alpha (rejected: beta).',
	);
	expect(alpha).toContain("## Waiting\n\n- Maintainer (action): rotate the key\n");
	expect(alpha).not.toContain("beta.md");
	expect(commit?.files.has("quest/m0/beta.md")).toBe(false);
	const owner = commit?.files.get("quest/m0/owner.md") ?? "";
	expect(owner).toContain('on "a new question": ✅ "Do it my way".');
	expect(owner).toContain("- Maintainer: an old question");
	expect(commit?.files.get("widget.txt")).toBe("widget\n");

	expect(github.picks).toEqual([`alice #1 ${pushed}`]);
	expect(pull(1).pinned).toBe(pushed);
	github.setChecks(REPO, pushed, [{ name: "ci", conclusion: "success" }]);
	await deliver("pull_request", { action: "synchronize", pull_request: { number: 1 } });
	await settle();
	expect(await cards()).toEqual({});
	// The review of the head the person saw carries: the queue holds the new head without asking for another.
	expect(await entry(1)).toMatchObject({ head: pushed, picked_by: "alice" });
	expect(["waiting", "queued", "testing", "landed"]).toContain((await entry(1))?.state);
});

test("a row whose follow-ups were read before decisions kept their choices takes no answer until read again", async () => {
	const files = { "quest/m0/owner.md": `${OWNER}- Maintainer: a new question\n` };
	const head = await open(1, files, { followUps: ["- [Owner](/quest/m0/owner.md) - asks"] });
	const legacy = {
		items: [{ path: "quest/m0/owner.md", title: null, change: "edit", goal: null, decisions: ["a new question"] }],
		error: null,
		mergeBase: head,
	};
	await index().prepare("UPDATE pulls SET follow_ups = ? WHERE number = 1").bind(JSON.stringify(legacy)).run();
	expect(section(await pageOf(1), 1)).toContain("read before decisions kept their choices");
	expect((await merge(1, { "text.0.0": "Yes", head })).status).toBe(409);
	expect(github.picks).toEqual([]);
});

test("a tap's answers wait on a fresh read, so a base that took in a follow-up's question since asks nothing", async () => {
	const asks = await github.commit(REPO, repo().commit, {
		"quest/m0/owner.md": `${OWNER}- Maintainer: a new question\n`,
	});
	const head = await github.commit(REPO, asks, { "widget-1.txt": "widget\n" });
	github.setChecks(REPO, head, [{ name: "ci", conclusion: "success" }]);
	github.setPull(REPO, {
		number: 1,
		head: "quest/m0/widget-1",
		sha: head,
		body: body(head, ["- [Owner](/quest/m0/owner.md) - asks"]),
	});
	await attest(github, REPO, 1);
	await deliver("pull_request", { action: "opened", pull_request: { number: 1 } });
	await settle();
	const shown = await shownOf(1);
	// Its base takes in the commit that asks, with no webhook the index has read, so its head stays where it was.
	repo().commit = asks;
	repo().files = new Map(github.commits.get(asks)?.files ?? []);
	// Its review still counts against the new base, so only the fresh read tells the card changed.
	await attest(github, REPO, 1);
	const res = await merge(1, { "text.0.0": "Yes", head, shown });
	expect(res.status).toBe(409);
	expect(await res.text()).toContain("its card changed since it was shown");
	expect(pull(1).sha).toBe(head);
	expect(github.merges).toEqual([]);
});

test("a row an earlier Worker wrote from a body's record gets no card until it is read again", async () => {
	const head = await open(1);
	expect(await cards()).toEqual({ 1: head });
	await index()
		.prepare("UPDATE pulls SET review_record = json_set(review_record, '$.source', 'body') WHERE number = 1")
		.run();
	expect(await cards()).toEqual({});
});

test("a cached review from before push verification stays out of the inbox until its PR is read again", async () => {
	const head = await open(1);
	expect(await cards()).toEqual({ 1: head });
	await index()
		.prepare("UPDATE pulls SET review_record = json_remove(review_record, '$.pushVerified') WHERE number = 1")
		.run();
	expect(await cards()).toEqual({});
	await edited(1);
	expect(await cards()).toEqual({ 1: head });
});

test("follow-ups the head cannot settle show why, and Merge picks nothing", async () => {
	const head = await open(1, undefined, { followUps: ["- [Missing](/quest/m0/missing.md) - never added"] });
	expect(await cards()).toEqual({ 1: head });
	const html = await alice.page("/inbox");
	expect(html).toContain("its Follow-ups link quest/m0/missing.md, which its head lacks");
	expect(html).not.toContain(">Merge</button>");
	const res = await merge(1, { head });
	expect(res.status).toBe(409);
	expect(github.picks).toEqual([]);
});

test("a pick that fails after the answers were pushed leaves the card at their commit, which a tap picks", async () => {
	const files = { "quest/m0/owner.md": `${OWNER}- Maintainer: a new question\n` };
	const head = await open(1, files, { followUps: ["- [Owner](/quest/m0/owner.md) - asks"] });
	repo().autoMergeAllowed = false;
	const res = await merge(1, { "text.0.0": "Yes", head });
	expect(res.status).toBe(409);
	expect(await res.text()).toContain("auto-merge disabled");
	const pushed = pull(1).sha;
	expect(github.commits.get(pushed)?.parents).toEqual([head]);

	github.setChecks(REPO, pushed, [{ name: "ci", conclusion: "success" }]);
	await deliver("check_run", { action: "completed", check_run: { head_sha: pushed } });
	await settle();
	expect(await cards()).toEqual({ 1: pushed });
	expect(await alice.page("/inbox")).toContain("answers are recorded at this head");

	// A link added after the answers is one no tap at this head asked about, so Merge waits for it.
	const later = ["- [Owner](/quest/m0/owner.md) - asks", "- [Example](/quest/README.md) - linked later"];
	github.setPull(REPO, { number: 1, body: body(head, later) });
	await deliver("pull_request", { action: "edited", pull_request: { number: 1 } });
	await settle();
	expect(await cards()).toEqual({ 1: pushed });
	expect(await alice.page("/inbox")).toContain("its Follow-ups link quest/README.md, added after the answers");
	repo().autoMergeAllowed = true;
	expect((await merge(1, { head: pushed })).status).toBe(409);
	expect(pull(1).pinned).toBeNull();
	github.setPull(REPO, { number: 1, body: body(head, ["- [Owner](/quest/m0/owner.md) - asks"]) });
	await deliver("pull_request", { action: "edited", pull_request: { number: 1 } });
	await settle();

	expect((await merge(1, { head: pushed })).status).toBe(302);
	expect(pull(1)).toMatchObject({ sha: pushed, pinned: pushed });
	expect(github.commits.get(pull(1).sha)?.parents).toEqual([head]);
});

test("a card standing on a review whose diff its head kept still stands at the answers' commit", async () => {
	const files = { "quest/m0/owner.md": `${OWNER}- Maintainer: a new question\n` };
	const reviewed = await open(1, files, { followUps: ["- [Owner](/quest/m0/owner.md) - asks"] });
	const head = await push(1, { "merged.txt": "from the base\n" }, false);
	github.setPull(REPO, { number: 1, body: body(reviewed, ["- [Owner](/quest/m0/owner.md) - asks"]) });
	github.diffs.set(reviewed, "same diff\n");
	github.diffs.set(head, "same diff\n");
	await deliver("pull_request", { action: "edited", pull_request: { number: 1 } });
	await settle();
	expect(await cards()).toEqual({ 1: head });

	repo().autoMergeAllowed = false;
	expect((await merge(1, { "text.0.0": "Yes", head })).status).toBe(409);
	const pushed = pull(1).sha;
	github.setChecks(REPO, pushed, [{ name: "ci", conclusion: "success" }]);
	await deliver("check_run", { action: "completed", check_run: { head_sha: pushed } });
	await settle();
	expect(await cards()).toEqual({ 1: pushed });
});

test("a contributor's or a bot's pull request gets a card and a tap picks it, as a writer's does", async () => {
	repo().writers = new Set(["alice"]);
	github.users.set("mallory", 2);
	const fork = await open(1, undefined, { pull: { user: "mallory", repository: "mallory/example" } });
	const contributor = await open(2, undefined, { pull: { user: "mallory" } });
	const bot = await open(3, undefined, { pull: { user: "dependabot[bot]" } });
	await open(4, undefined, { pull: { user: "mallory" }, attested: false });
	expect(await cards()).toEqual({ 1: fork, 2: contributor, 3: bot });

	// Whoever wrote them, a tap reads the review again, so one a later run found findings in since gets no pick.
	await attest(github, REPO, 2, { outcome: "findings open" });
	const refused = await merge(2, { head: contributor });
	expect(refused.status).toBe(409);
	expect(github.picks).toEqual([]);
	expect((await merge(3, { head: bot })).status).toBe(302);
	expect((await merge(1, { head: fork })).status).toBe(302);
	expect(github.picks).toEqual([`alice #3 ${bot}`, `alice #1 ${fork}`]);
});

test("a fork's card with a decision to answer has no Merge, since its answers cannot be pushed", async () => {
	const files = { "quest/m0/owner.md": `${OWNER}- Maintainer: a new question\n` };
	github.users.set("mallory", 2);
	const head = await open(1, files, {
		followUps: ["- [Owner](/quest/m0/owner.md) - asks"],
		pull: { user: "mallory", repository: "mallory/example" },
	});
	expect(await cards()).toEqual({ 1: head });
	const html = await alice.page("/inbox");
	const card = html.slice(html.indexOf('<section id="pull-600-1"')).split("</section>")[0] ?? "";
	expect(card).toContain("No Merge, since it is from a fork");
	expect(card).toContain("a new question");
	expect(card).not.toContain("<textarea");
	expect((await merge(1, { head })).status).toBe(409);
	expect(github.picks).toEqual([]);
});

test("a fork's card offers no Drop, which its branch could not take, while a branch's own card does", async () => {
	const files = { "quest/m0/beta.md": "# [S] Beta\n\n## Goal\n\nDo beta.\n" };
	const followUps = ["- [Beta](/quest/m0/beta.md) - does beta"];
	github.users.set("mallory", 2);
	const fork = await open(1, files, { followUps, pull: { user: "mallory", repository: "mallory/example" } });
	const own = await open(2, files, { followUps });
	expect(await cards()).toEqual({ 1: fork, 2: own });
	const card = async (n: number) => section(await pageOf(n), n);
	expect(await card(1)).toContain("quest/m0/beta.md");
	expect(await card(1)).not.toContain("Drop, deleting it");
	expect(await card(2)).toContain("Drop, deleting it");
});

test("only a writer's posted run gets a card or lands on its own, never a body's record", async () => {
	await riskFile(RISK);
	repo().writers = new Set(["alice"]);
	// Anyone who can open a pull request writes its body, so its record counts for nothing.
	const forged = await open(1, { "notes.md": "notes\n" }, { attested: false });
	expect(await cards()).toEqual({});
	expect(await entry(1)).toBeNull();

	// A writer's posted run reviews it, and lets it land on its own.
	await attest(github, REPO, 1);
	await deliver("pull_request", { action: "edited", pull_request: { number: 1 } });
	await settle();
	expect(await entry(1)).toMatchObject({ source: "class", head: forged });
});

test("a card needs only the quest review status on a head that reports no check, and a tap reads the review again", async () => {
	const head = await open(1);
	expect(await cards()).toEqual({ 1: head });
	// Pull requests run no checks: the attesting status is the head's only passing one, and the queue runs `ci` on the
	// candidate.
	github.setChecks(REPO, head, []);
	await deliver("status", { sha: head, state: "success", context: "quest review" });
	await settle();
	expect(await cards()).toEqual({ 1: head });

	// A new round raises its tier, or finds findings, after the card was read, and no webhook comes yet: a tap picks
	// nothing.
	for (const change of [
		async () => {
			github.setPull(REPO, { number: 1, body: tiered(head, "high") });
			await attest(github, REPO, 1);
		},
		() => attest(github, REPO, 1, { outcome: "findings open" }),
	]) {
		await change();
		const res = await merge(1, { head });
		expect(res.status).toBe(409);
		expect(await res.text()).toContain("no longer counts");
		expect(github.picks).toEqual([]);
		await settle();
	}
	expect(await cards()).toEqual({});
});

test("a tap after a push no webhook has reported yet is refused for the head, not the review", async () => {
	const head = await open(1);
	const moved = await github.commit(REPO, head, { "more.txt": "more\n" }, "more");
	github.setPull(REPO, { number: 1, sha: moved });
	const res = await merge(1, { head });
	expect(res.status).toBe(409);
	expect(await res.text()).toContain(`its head moved to ${moved}`);
	expect(github.picks).toEqual([]);
	await settle();
	expect(await cards()).toEqual({});
});

test("a tap is refused when the record or tier its card showed changed, even once the row caught up", async () => {
	const head = await open(1);
	const shown = await shownOf(1);
	github.setPull(REPO, { number: 1, body: tiered(head, "medium") });
	await attest(github, REPO, 1);
	await deliver("pull_request", { action: "edited", pull_request: { number: 1 } });
	await settle();
	expect(await cards()).toEqual({ 1: head });
	const res = await merge(1, { head, shown });
	expect(res.status).toBe(400);
	expect(await res.text()).toContain("changed since it was shown");
	expect(github.picks).toEqual([]);
	expect((await merge(1, { head })).status).toBe(302);
});

test("a tap is refused when a same-tier round rewrote the risk reason or review record its card showed", async () => {
	const head = await open(1);
	const record = (reason: string, finding: string) =>
		`Adds the widget.\n\n## Review\n\n${REVIEW_MARK}\n\n- Risk: low, \`${reason}\`\n- Classified: low by default\n- Head: ${head}\n- Findings: ${finding}\n${github.riskFileLine(REPO)}`;
	github.setPull(REPO, { number: 1, body: record("docs only", "none") });
	await attest(github, REPO, 1);
	await deliver("pull_request", { action: "edited", pull_request: { number: 1 } });
	await settle();
	for (const [reason, finding] of [
		["docs and a script", "none"],
		["docs and a script", "the script <deletes> a file"],
	] as const) {
		const shown = await shownOf(1);
		github.setPull(REPO, { number: 1, body: record(reason, finding) });
		await attest(github, REPO, 1);
		await deliver("pull_request", { action: "edited", pull_request: { number: 1 } });
		await settle();
		expect(await cards()).toEqual({ 1: head });
		const res = await merge(1, { head, shown });
		expect(res.status).toBe(400);
		expect(await res.text()).toContain("changed since it was shown");
		expect(github.picks).toEqual([]);
	}
	expect((await merge(1, { head })).status).toBe(302);
});

test("Merge pushes no answers onto a branch reset since the card was shown", async () => {
	const files = { "quest/m0/owner.md": `${OWNER}- Maintainer: a new question\n` };
	const head = await open(1, files, { followUps: ["- [Owner](/quest/m0/owner.md) - asks"] });
	const reset = repo().commit;
	expect(github.commits.get(head)?.parents).toEqual([reset]);
	github.beforeUpdateRefs = { branch: "quest/m0/widget-1", run: () => repo().branches.set("quest/m0/widget-1", reset) };
	const res = await merge(1, { "text.0.0": "Yes", head });
	expect(res.status).toBe(409);
	expect(await res.text()).toContain(`its branch quest/m0/widget-1 moved to ${reset}`);
	expect(repo().branches.get("quest/m0/widget-1")).toBe(reset);
	expect(github.picks).toEqual([]);
});

test("a tap whose follow-ups differ from the card's when its turn comes is refused", async () => {
	const files = { "quest/m0/owner.md": `${OWNER}- Maintainer: a new question\n` };
	const head = await open(1, files, { followUps: ["- [Owner](/quest/m0/owner.md) - asks"] });
	const now = Date.now();
	const token = await auth.userToken(env, 1, now);
	const shown = JSON.stringify([["quest/m0/owner.md", "edit", ["an earlier question"]]]);
	const answered = [{ path: "quest/m0/owner.md", keep: false, answers: [] }];
	const result = await env.REPOSITORY.get(env.REPOSITORY.idFromName(String(REPO))).merge(
		{ number: 1, person: 1, head, base: "main", shown, answered },
		token,
		now,
	);
	expect(result).toEqual({ refused: "the card changed since it was shown; look again" });
	expect(pull(1).sha).toBe(head);
	expect(github.picks).toEqual([]);
});

test("a push replaces the card, and a tap on the old head lands nothing", async () => {
	const first = await open(1);
	const second = await push(1, { "more.txt": "more\n" }, false);
	expect(await cards()).toEqual({});
	expect((await merge(1, { head: first })).status).toBe(409);
	github.setPull(REPO, { number: 1, body: body(second) });
	await attest(github, REPO, 1);
	await deliver("pull_request", { action: "edited", pull_request: { number: 1 } });
	await settle();
	expect(await cards()).toEqual({ 1: second });
	expect((await merge(1, { head: first })).status).toBe(409);
	expect(github.picks).toEqual([]);
	expect(pull(1).autoMerge).toBeNull();
});

test("Skip hides a card across new heads until someone lifts it", async () => {
	const head = await open(1);
	const other = await open(2);
	// A tap from a page a push has since outdated hides nothing.
	const stale = await github.commit(REPO, head, { "y.txt": "y\n" });
	expect((await alice.post(`/inbox/pulls/${REPO}/1/skip`, { head: stale })).status).toBe(409);
	expect(await cards()).toEqual({ 1: head, 2: other });
	// Nor does one by someone who does not maintain the repository, which says so.
	const repository = env.REPOSITORY.get(env.REPOSITORY.idFromName(String(REPO)));
	await env.DB.prepare("INSERT INTO people (github_id, login, added_at) VALUES (999, 'eve', 0)").run();
	expect(await repository.skip(1, 999, head, Date.now())).toBe(false);
	expect(await cards()).toEqual({ 1: head, 2: other });
	// Nor do a merge, a close, or a returned class, each of which checks inside the repository's object.
	const tap = { number: 1, person: 999, head, base: "main", shown: "", answered: [] };
	expect(await repository.merge(tap, "token", Date.now())).toBe("gone");
	expect(await repository.close(1, 999, head, "token", Date.now())).toBe("gone");
	const returned = { name: "docs", sha: "a".repeat(40), why: "", person: 999, token: "token", now: Date.now() };
	expect(await repository.returnClass(returned)).toBe("gone");
	expect(await cards()).toEqual({ 1: head, 2: other });
	expect((await alice.post(`/inbox/pulls/${REPO}/1/skip`, { head })).status).toBe(302);
	expect(await cards()).toEqual({ 2: other });
	expect(await alice.page("/inbox?tab=history&past=skipped")).toMatch(/#1 PR 1[\s\S]*skipped by alice/);
	expect(await alice.page("/")).toMatch(/>Inbox<span [^>]*>2<\/span>/);
	const next = await push(1, { "more.txt": "more\n" });
	expect(await cards()).toEqual({ 2: other });
	expect((await alice.post(`/inbox/pulls/${REPO}/1/lift`)).status).toBe(302);
	expect(await cards()).toEqual({ 1: next, 2: other });
	expect((await alice.post(`/inbox/pulls/${REPO}/1/lift`)).status).toBe(404);
});

test("a maintainer whose access is read as lower while a tap reads GitHub writes nothing", async () => {
	const head = await open(1);
	// Alice's access is read as push only when the tap first makes this request.
	const downgrade = (method: string, path: string) => {
		github.beforeRequest = async (m, p) => {
			if (m !== method || !p.startsWith(path)) return false;
			await env.DB.prepare("UPDATE org_memberships SET role = ? WHERE github_id = 1").bind("member").run();
			return true;
		};
	};
	const restore = () => env.DB.prepare("UPDATE org_memberships SET role = ? WHERE github_id = 1").bind("admin").run();
	downgrade("GET", "/repos/moq-dev/example/pulls/1");
	expect((await alice.post(`/inbox/pulls/${REPO}/1/delete`, { head })).status).toBe(409);
	expect(pull(1).state).toBe("open");
	expect(pull(1).comments).toEqual([]);
	await restore();
	// Into a queue's base, at its read of the base's rules, before the pick pins auto-merge.
	downgrade("GET", "/repos/moq-dev/example/rules/branches/main");
	expect((await merge(1, { head })).status).toBe(409);
	expect(github.picks).toEqual([]);
	await restore();
	// Into any other base, at the pick's read just before the merge.
	repo().required = ["ci"];
	await sweepQueues();
	await settle();
	downgrade("GET", "/repos/moq-dev/example/compare/");
	expect((await merge(1, { head })).status).toBe(409);
	expect(github.merges).toEqual([]);
	await restore();
	expect((await merge(1, { head })).status).toBe(302);
	expect(github.merges).toEqual([`alice #1 ${head} SQUASH`]);
});

test("Delete comments who chose to, then closes the pull request", async () => {
	const head = await open(1);
	const stale = await github.commit(REPO, head, { "y.txt": "y\n" });
	expect((await alice.post(`/inbox/pulls/${REPO}/1/delete`, { head: stale })).status).toBe(409);
	expect(pull(1).state).toBe("open");

	expect((await alice.post(`/inbox/pulls/${REPO}/1/delete`, { head })).status).toBe(302);
	expect(pull(1)).toMatchObject({ state: "closed", merged: false });
	expect(pull(1).comments).toEqual([
		expect.objectContaining({
			author: "alice",
			body: expect.stringContaining("Closed by alice from the kixel.quest inbox"),
		}),
	]);
	expect(await cards()).toEqual({});
	const closed = await viewsOf(REPO).prepare("SELECT number FROM closed_pulls WHERE number = 1").first();
	expect(closed).not.toBeNull();
	expect(github.picks).toEqual([]);
	// Only the Delete that closed it is a tap; the one refused for a stale head is not.
	expect(await taps()).toEqual([{ number: 1, action: "delete", github_id: 1 }]);
});

test("Delete closes nothing pushed after the card was shown, even a push whose webhook has not arrived", async () => {
	const head = await open(1);
	// Pushed with no webhook yet: the index still holds the card's head.
	const unseen = await github.commit(REPO, head, { "y.txt": "y\n" });
	github.setPull(REPO, { number: 1, sha: unseen });
	expect((await alice.post(`/inbox/pulls/${REPO}/1/delete`, { head })).status).toBe(409);
	expect(pull(1)).toMatchObject({ state: "open", comments: [] });

	// Pushed as the close went out: it opens again, saying why.
	const shown = await push(1, { "z.txt": "z\n" });
	expect(await cards()).toEqual({ 1: shown });
	const racing = await github.commit(REPO, shown, { "w.txt": "w\n" });
	github.beforeRequest = (method, path) => {
		if (method !== "PATCH" || !path.endsWith("/pulls/1")) return false;
		github.setPull(REPO, { number: 1, sha: racing });
		return true;
	};
	expect((await alice.post(`/inbox/pulls/${REPO}/1/delete`, { head: shown })).status).toBe(409);
	expect(pull(1)).toMatchObject({ state: "open", sha: racing });
	expect(pull(1).comments.map((c) => c.body)).toEqual([
		expect.stringContaining("Closed by alice"),
		expect.stringContaining(`Reopened: ${racing} was pushed`),
	]);
});

test("a Delete whose check after its close failed is finished by the next read, opening what a push reached", async () => {
	const shown = await open(1);
	const racing = await github.commit(REPO, shown, { "w.txt": "w\n" });
	github.beforeRequest = (method, path) => {
		if (method !== "PATCH" || !path.endsWith("/pulls/1")) return false;
		github.setPull(REPO, { number: 1, sha: racing });
		github.lose = (method, path) => method === "GET" && path.endsWith("/pulls/1");
		return true;
	};
	expect((await alice.post(`/inbox/pulls/${REPO}/1/delete`, { head: shown })).status).toBe(502);
	expect(pull(1)).toMatchObject({ state: "closed", sha: racing });
	await settle();
	expect(pull(1)).toMatchObject({ state: "open", sha: racing });
	expect(pull(1).comments.map((c) => c.body)).toEqual([
		expect.stringContaining("Closed by alice"),
		expect.stringContaining(`Reopened: ${racing} was pushed while alice's Delete closed this`),
	]);
	// The check is finished, so a later close stays closed.
	github.setPull(REPO, { number: 1, state: "closed" });
	await deliver("pull_request", { action: "closed", pull_request: { number: 1 } });
	await settle();
	expect(pull(1).state).toBe("closed");
});

test("a Delete whose close never happened leaves no check behind to reopen a later close", async () => {
	const head = await open(1);
	github.beforeRequest = (method, path) => {
		if (method !== "PATCH" || !path.endsWith("/pulls/1")) return false;
		github.down = "/pulls/1";
		return true;
	};
	expect((await alice.post(`/inbox/pulls/${REPO}/1/delete`, { head })).status).toBe(502);
	github.down = null;
	expect(pull(1).state).toBe("open");
	// A full read of the open pull requests, which reads none of them one by one, settles the check.
	await env.REPOSITORY.get(env.REPOSITORY.idFromName(String(REPO))).changed({ statuses: true });
	await settle();
	const later = await github.commit(REPO, head, { "w.txt": "w\n" });
	github.setPull(REPO, { number: 1, sha: later, state: "closed" });
	await deliver("pull_request", { action: "closed", pull_request: { number: 1 } });
	await settle();
	expect(pull(1).state).toBe("closed");
	expect(pull(1).comments.map((c) => c.body)).toEqual([expect.stringContaining("Closed by alice")]);
});

test("someone who only pushes to the repository sees no cards and cannot tap one, admin of this site or not", async () => {
	const head = await open(1);
	expect(await cards()).toEqual({ 1: head });
	// Losing maintain on GitHub takes effect at the first request once the access read is stale.
	github.repos.get(REPO)?.maintainers.delete("alice");
	expect(await cards()).toEqual({ 1: head });
	vi.setSystemTime(Date.now() + auth.ACCESS_AGE + 1);
	expect(await cards()).toEqual({});
	expect((await merge(1, { head })).status).toBe(404);
	expect((await alice.post(`/inbox/pulls/${REPO}/1/delete`, { head })).status).toBe(404);
	expect(github.picks).toEqual([]);
});

test("a card shows its tier at any level, and a record naming none counts for none", async () => {
	const medium = await open(1, undefined, { body: (h) => tiered(h, "medium") });
	const high = await open(2, undefined, { body: (h) => tiered(h, "high") });
	// A body's record counts for nothing, so one naming no tier gets no card, as one naming a tier does not either.
	await open(3, undefined, {
		body: (h) => `Changes it.\n\n## Review\n\n${REVIEW_MARK}\n\n- Head: ${h}\n`,
		attested: false,
	});
	expect(await cards()).toEqual({ 1: medium, 2: high });
	const card = async (n: number) => section(await pageOf(n), n);
	expect(await card(1)).toContain(">Medium risk</span>");
	expect(await card(2)).toContain(">High risk</span>");
	for (const n of [1, 2]) {
		expect(await card(n)).toContain(">Merge</button>");
		expect(await card(n)).not.toContain("No Merge");
	}

	expect((await merge(2, { head: high })).status).toBe(302);
	expect(github.picks).toEqual([`alice #2 ${high}`]);
});

test("the card's tier, and whether its record stands for the head, are what Quest's status counts", async () => {
	const reviewed = await open(1);
	const judged = async () => {
		const row = await index().prepare("SELECT risk, status FROM pulls WHERE number = 1").first<{
			risk: string;
			status: string;
		}>();
		return { ours: JSON.parse(row?.risk ?? "null"), quest: JSON.parse(row?.status ?? "{}").risk };
	};
	const edited = async () => {
		await deliver("pull_request", { action: "edited", pull_request: { number: 1 } });
		await settle();
	};
	let { ours, quest } = await judged();
	expect(ours).toMatchObject({ tier: "low", reason: "docs only", state: "current" });
	expect(ours).toEqual(quest);

	// An older head whose diff from the base this head keeps.
	const head = await push(1, { "merged.txt": "from the base\n" }, false);
	github.diffs.set(reviewed, "same diff\n");
	github.diffs.set(head, "same diff\n");
	await edited();
	({ ours, quest } = await judged());
	expect(ours.state).toBe("diff-identical");
	expect(ours).toEqual(quest);

	// An older head with another diff.
	github.diffs.set(head, "another diff\n");
	await edited();
	({ ours, quest } = await judged());
	expect(ours.state).toBe("stale");
	expect(ours).toEqual(quest);
});

const RISK = `# Risk

What others rely on here.

## Automatic

A low-risk change in one of these lands without a tap.

- \`docs\` (\`docs/\`, \`**/*.md\`) - prose nothing builds or runs
- \`tests\` (\`test/\`) - tests change nothing users rely on
- \`chore\` - a dependency bump, wherever its lockfile is
`;

/** Puts `text` in the base's risk file, as a merge to it does. */
async function riskFile(text: string, extra: Record<string, string> = {}): Promise<void> {
	await github.push(REPO, { "RISK.md": text, ...extra });
	await deliver("push", { ref: "refs/heads/main" });
	await settle();
}

/** The repository's CI passes the candidate under test. */
async function ci(): Promise<void> {
	const sha = repo().branches.get(`quest-queue/${BASE}/candidate`);
	if (!sha) throw new Error("no candidate under test");
	github.setChecks(REPO, sha, [{ name: "ci", conclusion: "success" }]);
	await deliver("check_run", { action: "completed", check_run: { head_sha: sha } });
	await settle();
}

test("a low-risk pull request whose every file falls in a listed class lands on its own, under that class", async () => {
	await riskFile(RISK);
	const head = await open(1, { "docs/guide.md": "guide\n", "notes.md": "notes\n" });
	expect(await cards()).toEqual({});
	expect(await entry(1)).toMatchObject({ head, source: "class", picked_by: "docs", state: "testing" });
	expect(github.picks).toEqual([]);
	expect(await alice.page("/queue")).toContain("merges on its own as docs");

	// Read again later at the same head, it keeps its place, so its candidate is not built again.
	const picked = () => index().prepare("SELECT picked_at FROM queue_entries WHERE number = 1").first();
	const at = await picked();
	vi.setSystemTime(Date.now() + 60_000);
	await deliver("pull_request", { action: "edited", pull_request: { number: 1 } });
	await settle();
	expect(await picked()).toEqual(at);
	expect(await entry(1)).toMatchObject({ state: "testing" });

	await ci();
	expect(pull(1).merged).toBe(true);
	await deliver("pull_request", { action: "closed", pull_request: { number: 1 } });
	await settle();
	const closed = () => viewsOf(REPO).prepare("SELECT merged_class, paths FROM closed_pulls WHERE number = 1").first();
	const recorded = { merged_class: "docs", paths: JSON.stringify(["docs/guide.md", "notes.md"]) };
	expect(await closed()).toEqual(recorded);
	// Edited after it merged, it is read again with the files it merged with.
	github.setPull(REPO, { number: 1, title: "Retitled" });
	await deliver("pull_request", { action: "edited", pull_request: { number: 1 } });
	await settle();
	expect(await closed()).toEqual(recorded);
	expect(await viewsOf(REPO).prepare("SELECT title FROM closed_pulls WHERE number = 1").first()).toEqual({
		title: "Retitled",
	});
});

test("automatic landing refuses an author who cannot push, including after the candidate is built", async () => {
	await riskFile(RISK);
	await open(1, { "docs/guide.md": "guide\n" }, { pull: { user: "bob" } });
	expect(await entry(1)).toMatchObject({ source: "class", state: "testing" });
	repo().writers = new Set(["alice"]);
	await ci();
	expect(pull(1).merged).toBe(false);

	await open(2, { "docs/other.md": "other\n" }, { pull: { user: "bob" } });
	expect(await entry(2)).toBeNull();
});

test("the factory page flags a class whose culprits rose, and a tap returns it through a pull request that lands itself", async () => {
	await riskFile(RISK);
	await open(1, { "docs/guide.md": "guide\n" });
	await ci();
	await deliver("pull_request", { action: "closed", pull_request: { number: 1 } });
	await settle();
	// The fake stamps its merge a moment past the frozen clock.
	vi.setSystemTime(Date.now() + 60_000);
	const factory = () => alice.page("/factory");
	expect(await factory()).toContain("On its own under a class");
	expect(await alice.page("/factory/pulls?days=7&set=landed:class")).toContain("landed on its own as docs");
	expect(await factory()).not.toContain("Return it to a tap?");

	// A later fix names it the culprit, a row no log holds.
	behindTheLog();
	await viewsOf(REPO)
		.prepare(
			`INSERT INTO breakages (repository_id, key, culprit, fix, incident, found, culprit_record, at, sender, received_at)
		VALUES (?, 'pull:1:2', 1, 2, NULL, 'person', NULL, ?, 1, ?)`,
		)
		.bind(REPO, Date.now() - 1000, Date.now())
		.run();
	const html = await factory();
	// Its first culprit, with nothing it covered merged the week before.
	expect(html).toContain("It broke with nothing it covers merged the period before. Return it to a tap?");
	expect(html).toContain("found by a person");
	const sha = /name="sha" value="([0-9a-f]{40})"/.exec(html)?.[1] ?? "";
	const form = { repo: String(REPO), class: "docs", sha, days: "7" };

	// A risk file blob the page did not show is refused, as is anyone who does not maintain the repository.
	expect((await alice.post("/factory/classes", { ...form, sha: "0".repeat(40) })).status).toBe(409);
	github.repos.get(REPO)?.maintainers.delete("alice");
	await auth.readable(env, 1, Date.now());
	expect((await alice.post("/factory/classes", form)).status).toBe(404);
	expect(await alice.page(`/factory?days=7`)).not.toContain('action="/factory/classes"');
	github.repos.get(REPO)?.maintainers.add("alice");
	await auth.readable(env, 1, Date.now());

	// A return branch someone else pushed to is theirs: it is left as it is.
	const branch = `risk/return-docs-${sha.slice(0, 12)}`;
	const theirs = await github.commit(REPO, repo().commit, { "src/x.ts": "x\n" });
	repo().branches.set(branch, theirs);
	const refused = await alice.post("/factory/classes", form);
	expect(refused.status).toBe(409);
	expect(await refused.text()).toContain("holds commits kixel.quest did not make");
	expect(repo().branches.get(branch)).toBe(theirs);
	// One at a commit the default branch holds, as the queue leaves one it landed, holds nothing to lose: it is moved,
	// but only from that head, so a push racing the move is kept.
	repo().branches.set(branch, repo().commit);
	github.beforeUpdateRefs = { branch, run: () => repo().branches.set(branch, theirs) };
	expect((await alice.post("/factory/classes", form)).status).toBe(409);
	expect(repo().branches.get(branch)).toBe(theirs);
	repo().branches.set(branch, repo().commit);
	// Alice's access read as push only while the tap reads the default branch makes no commit, branch, or pull request.
	github.beforeRequest = async (method, path) => {
		if (method !== "GET" || !path.startsWith("/repos/moq-dev/example/git/ref/heads/")) return false;
		await env.DB.prepare("UPDATE org_memberships SET role = ? WHERE github_id = 1").bind("member").run();
		return true;
	};
	const commits = github.commits.size;
	expect((await alice.post("/factory/classes", form)).status).toBe(409);
	expect(github.commits.size).toBe(commits);
	expect(repo().branches.get(branch)).toBe(repo().commit);
	await env.DB.prepare("UPDATE org_memberships SET role = ? WHERE github_id = 1").bind("admin").run();
	// Nor does one read as push while it reads the risk file it edits, after the check before its tree.
	github.beforeRequest = async (method, path) => {
		if (method !== "GET" || !path.startsWith("/repos/moq-dev/example/git/blobs/")) return false;
		await env.DB.prepare("UPDATE org_memberships SET role = ? WHERE github_id = 1").bind("member").run();
		return true;
	};
	expect((await alice.post("/factory/classes", form)).status).toBe(409);
	expect(github.beforeRequest).toBeNull();
	expect(github.commits.size).toBe(commits);
	expect(repo().branches.get(branch)).toBe(repo().commit);
	await env.DB.prepare("UPDATE org_memberships SET role = ? WHERE github_id = 1").bind("admin").run();

	expect((await alice.post("/factory/classes", form)).status).toBe(302);
	const opened = [...repo().pulls.values()].filter((p) => p.head.startsWith("risk/return-docs-"));
	expect(opened).toMatchObject([{ user: "alice", title: "risk: return docs to a tap", state: "open" }]);
	expect(github.commits.get(opened[0]?.sha ?? "")?.files.get("RISK.md")).toBe(
		RISK.replace("- `docs` (`docs/`, `**/*.md`) - prose nothing builds or runs\n", ""),
	);
	expect(await factory()).toContain("Returning it to a tap in");
	// A second tap finds the first's pull request.
	expect((await alice.post("/factory/classes", form)).status).toBe(302);
	expect([...repo().pulls.values()].filter((p) => p.head.startsWith("risk/return-docs-"))).toHaveLength(1);
	const own = () =>
		index().prepare("SELECT number, head, kind FROM own_pulls WHERE number = ?").bind(opened[0]?.number);
	const recorded = await own().first();
	expect(recorded).toEqual({ number: opened[0]?.number, head: opened[0]?.sha, kind: "return docs to a tap" });
	// An unrecorded pull request on the branch whose head no tap made, as anyone who can push could open, is refused.
	const object = env.REPOSITORY.get(env.REPOSITORY.idFromName(String(REPO)));
	const made = () => runInDurableObject(object, (_, state) => state.storage.get<string[]>(`returning:${branch}`));
	const awaited = (shas: string[]) =>
		runInDurableObject(object, (_, state) => state.storage.put(`returning:${branch}`, shas));
	// The commits the taps made, kept before the branch moves; the fake names the refused tap's identical commit alike.
	const tapped = await made();
	expect(tapped).toEqual([opened[0]?.sha]);
	await index().prepare("DELETE FROM own_pulls").run();
	await awaited([theirs]);
	expect((await alice.post("/factory/classes", form)).status).toBe(409);
	expect(await own().first()).toBeNull();
	// One that a tap opened but failed to record as the control plane's own, the next tap records.
	await awaited(tapped ?? []);
	expect((await alice.post("/factory/classes", form)).status).toBe(302);
	expect(await own().first()).toEqual(recorded);
	expect([...repo().pulls.values()].filter((p) => p.head.startsWith("risk/return-docs-"))).toHaveLength(1);

	// It lands as the person's decision once its checks pass, with no card and no pick.
	github.setChecks(REPO, opened[0]?.sha ?? "", [{ name: "ci", conclusion: "success" }]);
	await deliver("check_run", { action: "completed", check_run: { head_sha: opened[0]?.sha } });
	await settle();
	await ci();
	expect(repo().files.get("RISK.md")).not.toContain("- `docs`");
	expect(github.picks).toEqual([]);
});

test("a path outside its class's scope, a class its base does not list, a fork, or a change GitHub's list cuts short keeps its card", async () => {
	await riskFile(RISK, { "src/notes.txt": "notes\n" });
	const mixed = await open(1, { "docs/a.md": "a\n", "src/x.ts": "x\n" });
	// Docs and tests together fit no one class's scope.
	const spread = await open(2, { "docs/b.md": "b\n", "test/b.test.ts": "b\n" });
	const fork = await open(3, { "docs/c.md": "c\n" }, { pull: { repository: "alice/example" } });
	// A file moved into a scope from outside it changes both paths.
	const moved = await open(4, { "src/notes.txt": null, "docs/notes.txt": "notes\n" });
	// The risk file itself never lands on its own, so a class only its head lists lands nothing either.
	const extra = `${RISK}- \`extra\` - anything\n`;
	const risk = await open(5, { "docs/d.md": "d\n", "RISK.md": extra }, { body: (h) => body(h, [], "extra") });
	const medium = await open(6, { "docs/e.md": "e\n" }, { body: (h) => tiered(h, "medium") });
	// The record names no class, or one its base does not list, whatever its paths.
	const unnamed = await open(8, { "docs/g.md": "g\n" }, { body: (h) => body(h, [], null) });
	const unlisted = await open(9, { "docs/h.md": "h\n" }, { body: (h) => body(h, [], "notes") });
	// Its paths fit `tests`' scope, but its record names `docs`.
	const other = await open(10, { "test/c.test.ts": "c\n" });
	expect(await cards()).toEqual({
		1: mixed,
		2: spread,
		3: fork,
		4: moved,
		5: risk,
		6: medium,
		8: unnamed,
		9: unlisted,
		10: other,
	});

	github.compareFiles = Array.from({ length: 299 }, (_, i) => ({ filename: `docs/${i}.md`, status: "added" }));
	const capped = await open(7, { "docs/f.md": "f\n" });
	expect((await cards())[7]).toBe(capped);
	expect(await entry(7)).toBeNull();
});

test("a class lands on its own only into the default branch", async () => {
	await riskFile(RISK);
	// A release branch holding the same risk file: the record names no base, so a PR reviewed against the default branch
	// and retargeted here could otherwise land under a rule this branch never loosened.
	repo().branches.set("release", repo().commit);
	const head = await open(1, { "docs/guide.md": "guide\n" }, { pull: { base: "release" } });
	expect(await cards()).toEqual({ 1: head });
	expect(await index().prepare("SELECT merges FROM pulls WHERE number = 1").first()).toEqual({ merges: null });
});

test("a class picked into another branch by an older Worker does not land", async () => {
	await riskFile(RISK);
	repo().branches.set("release", repo().commit);
	repo().gated.add("release");
	await open(1, { "docs/guide.md": "guide\n" }, { pull: { base: "release" } });
	// The row as a Worker before the default-branch rule left it, under the risk file both branches hold.
	const risk = await env.DB.prepare("SELECT json_extract(risk, '$.sha') AS sha FROM repositories").first("sha");
	await index()
		.prepare("UPDATE pulls SET merges = json_object('class', 'docs', 'risk', ?, 'at', ?) WHERE number = 1")
		.bind(risk, new Date().toISOString())
		.run();
	await env.REPOSITORY.get(env.REPOSITORY.idFromName(String(REPO))).poke({ base: "release" });
	await passQueues(REPO, 5);
	expect(await entry(1)).toBeNull();
	expect(pull(1).merged).toBe(false);
});

test("a pull request whose base was ever changed needs a tap", async () => {
	await riskFile(RISK);
	// Retargeted onto the default branch, it may have been classified against another branch's risk file.
	const at = new Date().toISOString();
	const head = await open(1, { "docs/guide.md": "guide\n" }, { pull: { events: [{ event: "base_ref_changed", at }] } });
	expect(await entry(1)).toBeNull();
	expect(await index().prepare("SELECT merges FROM pulls WHERE number = 1").first()).toEqual({ merges: null });
	expect(await cards()).toEqual({ 1: head });
});

test("a class the base narrows takes a queued pull request out at once, and its record no longer counts", async () => {
	await riskFile(RISK);
	const head = await open(1, { "notes.md": "notes\n" });
	expect(await entry(1)).toMatchObject({ source: "class", state: "testing" });

	// The queue runs before the index reads the pull request again: the class came from a file the base changed.
	await github.push(REPO, { "RISK.md": RISK.replace(", `**/*.md`", "") });
	await deliver("push", { ref: "refs/heads/main" });
	await passQueues(REPO);
	expect(await entry(1)).toBeNull();
	await settle();
	expect(await entry(1)).toBeNull();
	// Classified against a risk file the base no longer has, the record covers the head no longer.
	expect(await cards()).toEqual({});
	github.setPull(REPO, { number: 1, body: body(head) });
	await attest(github, REPO, 1);
	await edited(1);
	expect(await cards()).toEqual({ 1: head });
});

test("a class whose rule the base rewords since a pull request branched needs a new review, and a record carried from an older head needs a tap", async () => {
	await riskFile(RISK);
	const head = await open(1, { "notes.md": "notes\n" });
	expect(await entry(1)).toMatchObject({ source: "class", state: "testing" });
	// The same name and scope, but a narrower rule than the one its classifier judged.
	await riskFile(RISK.replace("prose nothing builds or runs", "only typo fixes"));
	expect(await entry(1)).toBeNull();
	expect(await cards()).toEqual({});
	// Changed back, the file is as it branched, but its record may have been judged under the rule in between.
	await riskFile(RISK);
	expect(await entry(1)).toBeNull();
	expect(await cards()).toEqual({ 1: head });

	// A record carried to a later head whose diff is unchanged was classified at the older head.
	const reviewed = await open(2, { "docs/a.md": "a\n" });
	expect(await entry(2)).toMatchObject({ source: "class" });
	const later = await push(2, { "merged.txt": "from the base\n" }, false);
	github.diffs.set(reviewed, "same diff\n");
	github.diffs.set(later, "same diff\n");
	await deliver("pull_request", { action: "edited", pull_request: { number: 2 } });
	await settle();
	expect(await entry(2)).toBeNull();
	expect((await cards())[2]).toBe(later);
});

test("a record reviewed again into another class holds the landing until the index reads it", async () => {
	await riskFile(RISK);
	const head = await open(1, { "notes.md": "notes\n" });
	expect(await entry(1)).toMatchObject({ source: "class", picked_by: "docs", state: "testing" });
	// Still low, but the queue runs before any webhook says the record now names another class.
	github.setPull(REPO, { number: 1, body: body(head, [], "tests") });
	await attest(github, REPO, 1);
	const sha = repo().branches.get(`quest-queue/${BASE}/candidate`) ?? "";
	github.setChecks(REPO, sha, [{ name: "ci", conclusion: "success" }]);
	await deliver("check_run", { action: "completed", check_run: { head_sha: sha } });
	await passQueues(REPO, 5);
	expect(pull(1).merged).toBe(false);
	await deliver("pull_request", { action: "edited", pull_request: { number: 1 } });
	await settle();
	expect(pull(1).merged).toBe(false);
	expect(await cards()).toEqual({ 1: head });
});

test("a body edit that may raise the tier holds the landing until the index reads it, and then the card decides", async () => {
	await riskFile(RISK);
	const head = await open(1, { "notes.md": "notes\n" });
	expect(await entry(1)).toMatchObject({ source: "class", state: "testing" });

	// The candidate passes, but the queue runs before the index reads the body a maintainer's new round edited.
	github.setPull(REPO, { number: 1, body: tiered(head, "high") });
	await attest(github, REPO, 1);
	await deliver("pull_request", { action: "edited", pull_request: { number: 1 } });
	const sha = repo().branches.get(`quest-queue/${BASE}/candidate`) ?? "";
	github.setChecks(REPO, sha, [{ name: "ci", conclusion: "success" }]);
	await passQueues(REPO, 5);
	expect(pull(1).merged).toBe(false);

	await settle();
	expect(pull(1).merged).toBe(false);
	expect(await entry(1)).toBeNull();
	expect(await cards()).toEqual({ 1: head });
	expect(await alice.page("/inbox")).toContain(">High risk</span>");
});

test("a body edit marked while the queue lands a candidate holds the landing", async () => {
	await riskFile(RISK);
	await open(1, { "notes.md": "notes\n" });
	expect(await entry(1)).toMatchObject({ source: "class", state: "testing" });
	const sha = repo().branches.get(`quest-queue/${BASE}/candidate`) ?? "";
	github.setChecks(REPO, sha, [{ name: "ci", conclusion: "success" }]);
	await deliver("check_run", { action: "completed", check_run: { head_sha: sha } });
	// After this pass read its picks, as it reads the pick again before landing, a webhook marks the row.
	let marked: Promise<unknown> | null = null;
	github.beforeRequest = (method, path) => {
		if (method !== "GET" || !path.endsWith("/pulls/1")) return false;
		marked = index().prepare("UPDATE pulls SET marked_at = status_at + 1 WHERE number = 1").run();
		return true;
	};
	await passQueues(REPO);
	expect(marked).not.toBeNull();
	expect(pull(1).merged).toBe(false);
	expect(repo().commit).not.toBe(sha);
});

test("a body edit whose webhook never came holds the landing, as GitHub has it last before the push", async () => {
	await riskFile(RISK);
	const head = await open(1, { "notes.md": "notes\n" });
	expect(await entry(1)).toMatchObject({ source: "class", state: "testing" });
	github.setPull(REPO, { number: 1, body: tiered(head, "high") });
	await attest(github, REPO, 1);
	const sha = repo().branches.get(`quest-queue/${BASE}/candidate`) ?? "";
	github.setChecks(REPO, sha, [{ name: "ci", conclusion: "success" }]);
	await deliver("check_run", { action: "completed", check_run: { head_sha: sha } });
	await passQueues(REPO, 5);
	expect(pull(1).merged).toBe(false);

	// The queue asked the index to read it again, which clears its class.
	await settle();
	expect(pull(1).merged).toBe(false);
	expect(await entry(1)).toBeNull();
	expect(await cards()).toEqual({ 1: head });
});

test("a pull request merges on its own unless a check on its head fails, required or not", async () => {
	await riskFile(RISK);
	const head = await open(1, { "notes.md": "notes\n" }, { checks: "failure" });
	expect(await entry(1)).toBeNull();
	expect(await cards()).toEqual({});

	// Pull requests run no CI, so a required check its head never reports is the candidate's to run, but an optional one
	// that does run on the head is waited for.
	github.setChecks(REPO, head, [
		{ name: "ci", conclusion: null },
		{ name: "lint", conclusion: null },
	]);
	await deliver("check_run", { action: "completed", check_run: { head_sha: head } });
	await settle();
	expect(await entry(1)).toBeNull();

	github.setChecks(REPO, head, [
		{ name: "ci", conclusion: null },
		{ name: "lint", conclusion: "success" },
	]);
	await deliver("check_run", { action: "completed", check_run: { head_sha: head } });
	await settle();
	expect(await entry(1)).toMatchObject({ source: "class", state: "testing" });
});

test("a pull request a signal holds does not merge on its own until the signal is answered", async () => {
	await riskFile(RISK);
	const head = await open(
		1,
		{ "notes.md": "notes\n" },
		{ pull: { comments: [{ body: "Maintainer decision: keep the old name", at: "2030-03-04T12:30:00Z" }] } },
	);
	expect(await entry(1)).toBeNull();
	expect(await cards()).toEqual({});

	github.setPull(REPO, { number: 1, comments: [] });
	await deliver("issue_comment", { action: "deleted", issue: { number: 1, pull_request: {} } });
	await settle();
	expect(await entry(1)).toMatchObject({ head, source: "class", state: "testing" });
});

test("an unscoped class lands a low pull request on its record alone, but never one touching .github", async () => {
	await riskFile(RISK);
	const chore = (h: string) => body(h, [], "chore");
	const head = await open(1, { "src/x.ts": "x\n", "bun.lock": "lock\n" }, { body: chore });
	expect(await entry(1)).toMatchObject({ head, source: "class", picked_by: "chore" });
	const workflow = await open(2, { ".github/workflows/ci.yml": "on: push\n" }, { body: chore });
	expect(await cards()).toEqual({ 2: workflow });
});

test("the retired `## Merges on its own` list lands nothing", async () => {
	await riskFile("# Risk\n\n## Merges on its own\n\n- docs: `docs/` - prose\n");
	const head = await open(1, { "docs/a.md": "a\n" });
	expect(await cards()).toEqual({ 1: head });
	expect(await entry(1)).toBeNull();
});

test("a risk file that is a symlink lands nothing on its own", async () => {
	github.symlinks.add("RISK.md");
	await riskFile("docs/risk.md", { "docs/risk.md": RISK });
	const head = await open(1, { "notes.md": "notes\n" });
	expect(await cards()).toEqual({ 1: head });
	expect(await alice.page("/inbox")).toContain("It cannot merge on its own: RISK.md is a symlink");
});

test("a risk file that lists its classes wrongly lands nothing on its own, and the card says why", async () => {
	await riskFile(`${RISK}- just prose\n`);
	const head = await open(1, { "notes.md": "notes\n" });
	expect(await cards()).toEqual({ 1: head });
	expect(await alice.page("/inbox")).toContain("It cannot merge on its own: RISK.md:12: an `## Automatic` item is");
});

describe("pure parts", () => {
	test("a body's summary is its lead, else its Summary section, and its follow-ups are its own quests", () => {
		expect(brief("Lead.\n\n## Review\n\nReviewed it.\n")).toEqual({ summary: "Lead.", review: "Reviewed it." });
		expect(brief("## Summary\n\nWhat.\n\n## Validation\n\nRan.\n")).toEqual({ summary: "What.", review: null });
		// An example inside a fence is no section.
		expect(brief("Lead.\n\n```\n## Review\n\nnot this\n```\n").review).toBeNull();
		expect(brief("").summary).toBeNull();
		expect([...(brief("x".repeat(5000)).summary ?? "")].length).toBe(2000);
		expect(
			linked(
				"## Follow-ups\n\n- [A](/quest/m1/a.md) - a\n- [A again](/quest/m1/a.md)\n- [B](https://x.test/b.md)\n- c\n",
			),
		).toEqual(["quest/m1/a.md"]);
	});

	test("dropping an edited follow-up restores its base text, and a check the drop breaks refuses it", () => {
		const texts = new Map([
			["quest/README.md", "# R\n\n## Goal\n\nG.\n"],
			["quest/m0/README.md", "# m0\n\n## Goal\n\nG.\n"],
			["quest/m0/a.md", "# [S] A\n\n## Goal\n\nEdited.\n"],
			["quest/m0/b.md", "# [S] B\n\n## Goal\n\nB.\n\n## Required\n\n- [C](/quest/m0/c.md) - needs it\n"],
			["quest/m0/c.md", "# [S] C\n\n## Goal\n\nC.\n"],
		]);
		const restored = settleAnswers(texts, new Map([["quest/m0/a.md", "# [S] A\n\n## Goal\n\nOld.\n"]]), [
			{ path: "quest/m0/a.md", keep: false, decisions: [] },
		]);
		expect(restored).toEqual(new Map([["quest/m0/a.md", "# [S] A\n\n## Goal\n\nOld.\n"]]));
		const broken = "# [S] A\n\n## Goal\n\nOld.\n\n## Required\n\n- [Gone](/quest/m0/gone.md) - finished since\n";
		expect(
			settleAnswers(texts, new Map([["quest/m0/a.md", broken]]), [
				{ path: "quest/m0/a.md", keep: false, decisions: [] },
			]),
		).toMatch(/^quest check rejects the result:\nquest\/m0\/a\.md/);
		// Dropping a new quest removes the Required link to it, which leaves b unblocked, as `quest rm` does.
		const dropped = settleAnswers(texts, new Map([["quest/m0/c.md", null]]), [
			{ path: "quest/m0/c.md", keep: false, decisions: [] },
		]);
		expect(dropped).toEqual(
			new Map([
				["quest/m0/c.md", null],
				["quest/m0/b.md", "# [S] B\n\n## Goal\n\nB.\n"],
			]),
		);
	});
});

/** A body with a summary and `followUps` but no review record, as one `quest review` posts for instead. */
function plain(followUps: string[] = []): string {
	const listed = followUps.length === 0 ? "" : `\n\n## Follow-ups\n\n${followUps.join("\n")}\n`;
	return `Adds the widget.${listed}\n`;
}

/** One `quest review` run on `head`, from the base's `base`, as `quest review` posts it. */
function posted(
	head: string,
	base: string,
	over: {
		number?: number;
		tier?: string;
		reason?: string;
		class?: string | null;
		outcome?: string;
		rounds?: Record<string, unknown>[];
	} = {},
) {
	const tier = over.tier ?? "medium";
	return {
		repository: "moq-dev/example",
		number: over.number ?? 1,
		head,
		base: { ref: BASE, sha: base },
		risk: {
			tier,
			reason: over.reason ?? "posted reason",
			classified: tier,
			class: over.class ?? null,
			classifier: null,
		},
		outcome: over.outcome ?? "passed",
		rounds: over.rounds ?? [seat({})],
	};
}

/** One seat's round, Codex's pick at high effort unless `over` says otherwise. */
function seat(over: Record<string, unknown>): Record<string, unknown> {
	return {
		harness: "codex",
		model: "gpt-6.1-sol",
		effort: "high",
		seat: "pick",
		session: "s1",
		round: 1,
		score: 9,
		rationale: "Lands.",
		findings: [],
		...over,
	};
}

/**
 * Posts `runs` and `outcomes` with the token of `githubId`, alice unless named, as their `quest review` does, then lets
 * the index read what it marked.
 */
async function review(runs: unknown[], outcomes: unknown[] = [], githubId = 1): Promise<void> {
	const token = await issue(githubId, `host-${Math.random()}`, Date.now());
	const res = await SELF.fetch("https://kixel.quest/reviews", {
		method: "POST",
		headers: { Authorization: `Bearer ${token}` },
		body: JSON.stringify({ runs, outcomes }),
	});
	expect(await res.text()).toBe(JSON.stringify({ runs: runs.length, outcomes: outcomes.length }));
	await settle();
}

/** Sets how much of Alice's 50-point hourly review allowance one installation has used. */
async function spendReviewBudget(installationId: number, hour: number, points = 50): Promise<void> {
	const gate = env.INSTALLATION.get(env.INSTALLATION.idFromName(String(installationId)));
	await runInDurableObject(gate, (_, state) => {
		state.storage.sql.exec(
			`INSERT OR REPLACE INTO gate_spend (github_id, resource, hour, points, review_points)
			VALUES (1, 'core', ?, ?, ?)`,
			hour,
			points,
			points,
		);
	});
}

/** Another allowed account, with no repositories indexed yet. */
async function otherInstallation(): Promise<number> {
	const other = INSTALLATION + 1;
	github.installations.set(other, { account: "kixel-ai", repositories: new Set(), suspended: false });
	await env.DB.prepare(
		"INSERT INTO installations (id, account, account_id, updated_at) VALUES (?, 'kixel-ai', 355263551, 0)",
	)
		.bind(other)
		.run();
	return other;
}

/** The other account's indexed repository. */
async function indexOtherRepository(installationId: number): Promise<number> {
	const id = REPO + 1;
	await env.DB.prepare(
		`INSERT INTO repositories (id, installation_id, owner, name, default_branch) VALUES (?, ?, 'kixel-ai', 'elsewhere', 'main')`,
	)
		.bind(id, installationId)
		.run();
	return id;
}

describe("posted review rounds", () => {
	test("a review upload waits for its repository to confirm it can store verification", async () => {
		const base = repo().commit;
		const head = await open(1, undefined, { body: () => plain(), attested: false });
		const posting = Repository.prototype.posting;
		const legacy = vi.spyOn(Repository.prototype, "posting").mockImplementation(async function (
			this: Repository,
			entry,
			queries,
		) {
			const { key, refusal, results } = await posting.call(this, entry, queries);
			return { key, refusal, results };
		});
		const runs = [posted(head, base)];
		const token = await issue(1, "rollout host", Date.now());
		const response = await SELF.fetch("https://kixel.quest/reviews", {
			method: "POST",
			headers: { Authorization: `Bearer ${token}` },
			body: JSON.stringify({ runs, outcomes: [] }),
		});
		expect(response.status).toBe(503);
		expect(response.headers.get("Retry-After")).toBeTruthy();
		expect(await postedRuns(index(), REPO, 1)).toHaveLength(0);
		legacy.mockRestore();
		await review(runs);
		expect(await cards()).toEqual({ 1: head });
	});

	test("reviews wait for the membership object to support charging the uploader", async () => {
		const base = repo().commit;
		const head = await open(1, undefined, { body: () => plain(), attested: false });
		const refresh = vi.spyOn(Tokens.prototype, "reviewMembership");
		refresh.mockRejectedValueOnce(new TypeError('The RPC receiver does not implement "reviewMembership".'));
		const listings = github.listings.get("alice");
		const runs = [posted(head, base)];
		const token = await issue(1, "rollout host", Date.now());
		const response = await SELF.fetch("https://kixel.quest/reviews", {
			method: "POST",
			headers: { Authorization: `Bearer ${token}` },
			body: JSON.stringify({ runs, outcomes: [] }),
		});
		expect(response.status).toBe(503);
		expect(response.headers.get("Retry-After")).toBeTruthy();
		expect(github.listings.get("alice")).toBe(listings);
		expect(await postedRuns(index(), REPO, 1)).toHaveLength(0);
		refresh.mockRestore();
		await review(runs);
		expect(await cards()).toEqual({ 1: head });
	});

	test.each([60_000, auth.ACCESS_AGE + 60_000])(
		"a review quota refusal leaves ordinary membership reads available (%i ms)",
		async (elapsed) => {
			const base = repo().commit;
			const head = await open(1, undefined, { body: () => plain(), attested: false });
			vi.setSystemTime(Date.now() + elapsed);
			const now = Date.now();
			const hour = Math.floor(now / 3_600_000);
			await spendReviewBudget(INSTALLATION, hour);
			const listings = github.listings.get("alice");
			const token = await issue(1, "budget host", now);
			const response = await SELF.fetch("https://kixel.quest/reviews", {
				method: "POST",
				headers: { Authorization: `Bearer ${token}` },
				body: JSON.stringify({ runs: [posted(head, base)], outcomes: [] }),
			});
			expect(response.status).toBe(503);
			expect(Number(response.headers.get("Retry-After"))).toBe((hour + 1) * 3600 - Math.floor(now / 1000));
			expect(github.listings.get("alice")).toBe(listings);
			expect(await postedRuns(index(), REPO, 1)).toHaveLength(0);
			expect(await auth.reread(env, 1, now - 1, now)).toBe(true);
			expect(github.listings.get("alice")).toBe((listings ?? 0) + 1);
		},
	);

	test.each([60_000, auth.ACCESS_AGE + 60_000])(
		"a review can govern when an unrelated installation refuses its membership lookup (%i ms)",
		async (elapsed) => {
			const base = repo().commit;
			const head = await open(1, undefined, { body: () => plain(), attested: false });
			const other = await otherInstallation();
			vi.setSystemTime(Date.now() + elapsed);
			const hour = Math.floor(Date.now() / 3_600_000);
			await spendReviewBudget(other, hour);
			// Leave just enough for the login, membership, and push checks, once each.
			await spendReviewBudget(INSTALLATION, hour, 47);
			await review([posted(head, base)]);
			expect(await cards()).toEqual({ 1: head });
			expect(await env.DB.prepare("SELECT members_retry_at FROM people WHERE github_id = 1").first()).toEqual({
				members_retry_at: null,
			});
		},
	);

	test.each([false, true])(
		"a refused owner returns its delay without a cached membership (expired=%s)",
		async (expired) => {
			const other = await otherInstallation();
			if (expired) {
				await env.DB.prepare("INSERT INTO org_memberships VALUES (1, 355263551, 'member', ?)").bind(Date.now()).run();
			}
			await indexOtherRepository(other);
			vi.setSystemTime(Date.now() + (expired ? auth.MEMBERSHIP_GRACE : auth.ACCESS_AGE) + 60_000);
			const now = Date.now();
			const hour = Math.floor(now / 3_600_000);
			await spendReviewBudget(other, hour);
			const token = await issue(1, "owner budget host", now);
			for (const repository of ["kixel-ai/elsewhere", "kixel-ai/unknown"]) {
				const response = await SELF.fetch("https://kixel.quest/reviews", {
					method: "POST",
					headers: { Authorization: `Bearer ${token}` },
					body: JSON.stringify({ runs: [{ ...posted(repo().commit, repo().commit), repository }], outcomes: [] }),
				});
				expect(response.status).toBe(503);
				expect(Number(response.headers.get("Retry-After"))).toBe((hour + 1) * 3600 - Math.floor(now / 1000));
			}
			expect(
				await env.DB.prepare("SELECT 1 FROM org_memberships WHERE github_id = 1 AND account_id = 355263551").first(),
			).toBeNull();
		},
	);

	test("a quota refusal does not block an outcome for another readable repository", async () => {
		const base = repo().commit;
		const head = await open(1, undefined, { body: () => plain(), attested: false });
		const other = await otherInstallation();
		const id = await indexOtherRepository(other);
		const repository = "kixel-ai/elsewhere";
		const finding = { path: "widget-1.txt", start: 1, end: 1, severity: "medium", title: "Off by one" };
		const earlier = {
			...posted(head, base, { outcome: "findings open", rounds: [seat({ findings: [finding] })] }),
			repository,
		};
		await raw.append(env, records.POSTS, {
			kind: "reviews",
			at: Date.now(),
			context: { sender: 1, repositories: { [repository]: id }, writers: [] },
			body: JSON.stringify({ runs: [earlier], outcomes: [] }),
		});
		await records.derived(env, [id]);
		await env.DB.prepare("INSERT INTO org_memberships VALUES (1, 355263551, 'member', ?)").bind(Date.now()).run();
		vi.setSystemTime(Date.now() + 60_000);
		await spendReviewBudget(other, Math.floor(Date.now() / 3_600_000));
		await review(
			[posted(head, base)],
			[
				{
					repository,
					number: 1,
					harness: "codex",
					session: "s1",
					round: 1,
					finding: 1,
					outcome: "fixed",
					reason: "Fixed.",
				},
			],
		);
		expect(await cards()).toEqual({ 1: head });
		expect(
			await viewsOf(id)
				.prepare("SELECT outcome FROM review_findings WHERE id = 'post:codex:s1:1:1'")
				.first<string>("outcome"),
		).toBe("fixed");
	});

	test("a legacy writer's run stays as telemetry without governing, including on replay", async () => {
		const base = repo().commit;
		const head = await open(1, undefined, { body: () => plain(), attested: false });
		const run = posted(head, base);
		await raw.append(env, records.POSTS, {
			kind: "reviews",
			at: Date.now(),
			context: { sender: 1, repositories: { "moq-dev/example": REPO }, writers: [REPO] },
			body: JSON.stringify({ runs: [run], outcomes: [] }),
		});
		await records.derived(env, [REPO]);
		await deliver("pull_request", { action: "synchronize", pull_request: { number: 1 } });
		await settle();
		expect(await postedRuns(index(), REPO, 1)).toHaveLength(1);
		expect(await cards()).toEqual({});

		vi.setSystemTime(Date.now() + 60_000);
		await review([run]);
		expect(await cards()).toEqual({ 1: head });
	});

	test("a renamed personal repository owner can govern once GitHub confirms their current login", async () => {
		const base = repo().commit;
		const head = await open(1, undefined, { body: () => plain(), attested: false });
		// On a personal installation the membership refresh can rely on the owner's ID without updating their login.
		await env.DB.batch([
			env.DB.prepare("INSERT INTO accounts (github_id, login, added_at) VALUES (1, 'alice', 0)"),
			env.DB.prepare("UPDATE installations SET account_id = 1 WHERE id = ?").bind(INSTALLATION),
			env.DB.prepare("INSERT INTO org_memberships VALUES (1, 1, 'admin', ?)").bind(Date.now()),
		]);
		try {
			vi.setSystemTime(Date.now() + 60_000);
			github.users.delete("alice");
			github.users.set("renamed", 1);
			repo().writers = new Set(["renamed"]);
			github.nameFailures = 1;
			const runs = [posted(head, base)];
			const token = await issue(1, "renamed host", Date.now());
			const unavailable = await SELF.fetch("https://kixel.quest/reviews", {
				method: "POST",
				headers: { Authorization: `Bearer ${token}` },
				body: JSON.stringify({ runs, outcomes: [] }),
			});
			expect(unavailable.status).toBe(503);
			expect(unavailable.headers.get("Retry-After")).toBeTruthy();
			expect(await postedRuns(index(), REPO, 1)).toHaveLength(0);
			expect(await env.DB.prepare("SELECT login FROM people WHERE github_id = 1").first("login")).toBe("alice");
			await review(runs);
			expect(await cards()).toEqual({ 1: head });
		} finally {
			await env.DB.prepare("DELETE FROM accounts WHERE github_id = 1").run();
		}
	});

	test("only current repository writers' uploads govern, while organization members' runs are stored", async () => {
		const base = repo().commit;
		const head = await open(1, undefined, { body: () => plain(), attested: false });
		await review([posted(head, base)]);
		expect(await cards()).toEqual({ 1: head });

		repo().writers = new Set();
		vi.setSystemTime(Date.now() + 60_000);
		const finding = { path: "widget-1.txt", start: 1, end: 1, severity: "medium", title: "Off by one" };
		const run = posted(head, base, {
			outcome: "findings open",
			rounds: [seat({ round: 2, findings: [finding] })],
		});
		await review([run]);
		expect(await postedRuns(index(), REPO, 1)).toHaveLength(2);
		expect(await cards()).toEqual({ 1: head });

		repo().writers = new Set(["alice"]);
		vi.setSystemTime(Date.now() + 60_000);
		const retry = { ...run, rounds: [seat({ round: 3, findings: [finding] })] };
		github.down = "/collaborators/alice/permission";
		const token = await issue(1, "retrying host", Date.now());
		const unavailable = await SELF.fetch("https://kixel.quest/reviews", {
			method: "POST",
			headers: { Authorization: `Bearer ${token}` },
			body: JSON.stringify({ runs: [retry], outcomes: [] }),
		});
		expect(unavailable.status).toBe(503);
		expect(unavailable.headers.get("Retry-After")).toBeTruthy();
		expect(await postedRuns(index(), REPO, 1)).toHaveLength(2);
		github.down = null;
		await review([retry]);
		expect(await cards()).toEqual({});
	});

	test("push access to a repository that takes the indexed repository's old name cannot govern it", async () => {
		const base = repo().commit;
		const head = await open(1, undefined, { body: () => plain(), attested: false });
		repo().name = "renamed";
		repo().writers = new Set();
		const replacement = await github.createRepo(REPO + 1, "moq-dev", "example", TREE);
		replacement.writers = new Set(["alice"]);
		github.installations.get(INSTALLATION)?.repositories.add(replacement.id);
		await review([posted(head, base)]);
		expect(await postedRuns(index(), REPO, 1)).toHaveLength(1);
		expect(await cards()).toEqual({});
	});

	test("of one post's runs on a head, the last sent counts, past the tenth", async () => {
		const base = repo().commit;
		const head = await open(1, undefined, { body: () => plain(), attested: false });
		const runs = Array.from({ length: 11 }, (_, i) =>
			posted(head, base, { outcome: i === 10 ? "passed" : "findings open", rounds: [seat({ round: i + 1 })] }),
		);
		await review(runs);
		expect(await cards()).toEqual({ 1: head });
	});

	test("a head with neither a posted round nor a body record gets no card; a writer's run reviews it, its rounds in order", async () => {
		const base = repo().commit;
		const head = await open(1, undefined, { body: () => plain(), attested: false });
		expect(await cards()).toEqual({});

		const finding = { path: "widget-1.txt", start: 1, end: 1, severity: "medium", title: "Off by one" };
		await review([
			posted(head, base, {
				outcome: "findings open",
				rounds: [seat({ score: 4, rationale: "Rework.", findings: [finding] })],
			}),
		]);
		// Findings open review nothing, as a body record with one names no head.
		expect(await cards()).toEqual({});
		await review([
			posted(head, base, {
				outcome: "findings open",
				rounds: [seat({ round: 2, score: 6, rationale: "Closer.", findings: [finding] })],
			}),
		]);
		await review([posted(head, base, { rounds: [seat({ round: 3, score: 9, rationale: "Lands." })] })]);
		expect(await cards()).toEqual({ 1: head });
		let card = section(await pageOf(1), 1);
		expect(card).toContain(">posted reason</p>");
		expect(card).toContain(">Medium risk<");
		const at = ["4/10", "6/10", "9/10"].map((score) => card.indexOf(score));
		expect(at.every((i) => i >= 0)).toBe(true);
		expect(at).toEqual([...at].sort((a, b) => a - b));
		expect(card).toContain("Codex, gpt-6.1-sol, high effort</span>, round 1: 1 finding: 0 fixed, 0 refuted");
		expect(card).not.toContain("As the PR body's review record states");
		const row = await index().prepare("SELECT risk, review_record FROM pulls WHERE number = 1").first<{
			risk: string;
			review_record: string;
		}>();
		expect(JSON.parse(row?.risk ?? "null")).toMatchObject({
			tier: "medium",
			reason: "posted reason",
			state: "current",
		});
		expect(JSON.parse(row?.review_record ?? "null")).toEqual({
			state: "current",
			head,
			localReview: true,
			source: "post",
			pushVerified: true,
			at: expect.any(Number),
		});

		// A later outcome settles the first round's finding.
		const settled = {
			repository: "moq-dev/example",
			number: 1,
			harness: "codex",
			session: "s1",
			round: 1,
			finding: 1,
			outcome: "fixed",
			reason: "Fixed in the next round.",
		};
		await review([], [settled]);
		card = section(await pageOf(1), 1);
		expect(card).toContain("round 1: 1 finding: 1 fixed, 0 refuted");
		// Each finding shows on demand, with where it is and how it settled.
		expect(card).toContain("Off by one <code");
		expect(card).toContain("widget-1.txt:1</code>");
		// A host resending the round keeps what settled, while the finding is the same one.
		const outcome = async () =>
			(await viewsOf(REPO)
				.prepare("SELECT outcome FROM review_findings WHERE origin = 'post' AND id = ?")
				.bind("post:codex:s1:1:1")
				.first<string>("outcome")) ?? null;
		const first = posted(head, base, {
			outcome: "findings open",
			rounds: [seat({ score: 4, rationale: "Rework.", findings: [finding] })],
		});
		const roundAt = async () =>
			await viewsOf(REPO).prepare("SELECT at FROM review_rounds WHERE id = 'post:codex:s1:1'").first<number>("at");
		const firstAt = await roundAt();
		vi.setSystemTime(Date.now() + 60_000);
		await review([first]);
		expect(await outcome()).toBe("fixed");
		// A resent round keeps when it was first posted, as the workflow's review phase times it.
		expect(await roundAt()).toBe(firstAt);
		const moved = { ...finding, start: 2, end: 2 };
		await review([{ ...first, rounds: [seat({ score: 4, rationale: "Rework.", findings: [moved] })] }]);
		expect(await outcome()).toBe("uncertain");
		await review([], [settled]);
		await review([
			{ ...first, rounds: [seat({ score: 4, rationale: "Rework.", findings: [{ ...moved, title: "Other" }] })] },
		]);
		expect(await outcome()).toBe("uncertain");
		// A round resent with fewer findings drops the rest.
		await review([{ ...first, rounds: [seat({ score: 4, rationale: "Rework.", findings: [] })] }]);
		expect(await outcome()).toBeNull();
		// A finding nobody posted, or settled twice in one post, refuses the whole post.
		const token = await issue(1, "other", Date.now());
		const refused = await SELF.fetch("https://kixel.quest/reviews", {
			method: "POST",
			headers: { Authorization: `Bearer ${token}` },
			body: JSON.stringify({ runs: [], outcomes: [{ ...settled, finding: 2 }] }),
		});
		expect(refused.status).toBe(409);
	});

	test("a run classified against a risk file the base has since changed goes stale; one that names none counts", async () => {
		const base = repo().commit;
		const named = await open(1, undefined, { body: () => plain(), attested: false });
		const unnamed = await open(2, undefined, { body: () => plain(), attested: false });
		const riskFile = github.riskFileLine(REPO).slice("- Risk file: ".length).trim();
		const run = (head: string, number: number) => posted(head, base, { number });
		await review([{ ...run(named, 1), risk: { ...run(named, 1).risk, riskFile } }, run(unnamed, 2)]);
		expect(await cards()).toEqual({ 1: named, 2: unnamed });

		await github.push(REPO, { "RISK.md": RISK });
		await deliver("push", { ref: "refs/heads/main" });
		await settle();
		expect(await cards()).toEqual({ 2: unnamed });
		const row = await fanout
			.index(env, REPO)
			.prepare("SELECT review_record FROM pulls WHERE number = 1")
			.first<string>("review_record");
		expect(JSON.parse(row ?? "null")).toMatchObject({ state: "stale", head: named, source: "post" });
	});

	test("a classification-only post for a low head counts as its review", async () => {
		const base = repo().commit;
		github.users.set("bob", 3);
		github.users.set("carol", 4);
		await new Browser().signIn(github, "carol");
		const head = await open(1);
		expect(await cards()).toEqual({ 1: head });
		// A member's classification alone reviews the low head.
		await review(
			[
				posted(head, base, {
					tier: "low",
					reason: "only a widget",
					outcome: "passed with no local reviewer",
					rounds: [],
				}),
			],
			[],
			4,
		);
		expect(await cards()).toEqual({ 1: head });
		const row = await index().prepare("SELECT risk, review_record FROM pulls WHERE number = 1").first<{
			risk: string;
			review_record: string;
		}>();
		expect(JSON.parse(row?.risk ?? "null")).toMatchObject({ tier: "low", reason: "only a widget" });
		expect(JSON.parse(row?.review_record ?? "null")).toEqual({
			state: "current",
			head,
			localReview: false,
			source: "post",
			pushVerified: true,
			at: expect.any(Number),
		});
	});

	test("a body record written after an authorized post counts over it, and a later post over that", async () => {
		const base = repo().commit;
		const head = await open(1, undefined, { body: () => plain(), attested: false });
		await review([
			posted(head, base, {
				outcome: "findings open",
				rounds: [seat({ findings: [{ path: "a", start: 1, end: 2, severity: "low", title: "Nit" }] })],
			}),
		]);
		expect(await cards()).toEqual({});

		// A host still on an older quest writes the body an hour later, attesting it then.
		vi.setSystemTime(Date.now() + 60 * 60_000);
		github.setPull(REPO, { number: 1, body: body(head) });
		await attest(github, REPO, 1);
		await edited(1);
		expect(await cards()).toEqual({ 1: head });

		// A run posted after that attestation counts again.
		vi.setSystemTime(Date.now() + 60 * 60_000);
		await review([
			posted(head, base, {
				outcome: "findings open",
				rounds: [seat({ round: 2, findings: [{ path: "a", start: 1, end: 2, severity: "low", title: "Nit" }] })],
			}),
		]);
		expect(await cards()).toEqual({});

		// Rewording the body after it dates nothing: the record still counts from its attestation.
		vi.setSystemTime(Date.now() + 60 * 60_000);
		github.setPull(REPO, { number: 1, body: `Reworded.\n\n${body(head)}` });
		await edited(1);
		expect(await cards()).toEqual({});
	});

	test("a diff-identical head and a card-answer commit carry the posted review", async () => {
		const base = repo().commit;
		const files = { "quest/m0/owner.md": `${OWNER}- Maintainer: a new question\n` };
		const followUps = ["- [Owner](/quest/m0/owner.md) - asks"];
		const reviewed = await open(1, files, { body: () => plain(followUps), attested: false });
		await review([posted(reviewed, base)]);
		const head = await push(1, { "merged.txt": "from the base\n" }, false);
		github.diffs.set(reviewed, "same diff\n");
		github.diffs.set(head, "same diff\n");
		await edited(1);
		expect(await cards()).toEqual({ 1: head });
		const row = await index().prepare("SELECT risk FROM pulls WHERE number = 1").first<{ risk: string }>();
		expect(JSON.parse(row?.risk ?? "null")).toMatchObject({ state: "diff-identical" });

		// A host finishing an older checkout of another diff later changes nothing: its run applies to no live diff.
		const other = await github.commit(REPO, base, { "other.txt": "other\n" }, "an older checkout");
		github.diffs.set(other, "another diff\n");
		vi.setSystemTime(Date.now() + 1);
		await review([posted(other, base, { tier: "high", reason: "older", rounds: [seat({ session: "s2" })] })]);
		await edited(1);
		expect(await cards()).toEqual({ 1: head });
		const kept = await index().prepare("SELECT risk FROM pulls WHERE number = 1").first<{ risk: string }>();
		expect(JSON.parse(kept?.risk ?? "null")).toMatchObject({ tier: "medium", state: "diff-identical" });

		repo().autoMergeAllowed = false;
		expect((await merge(1, { "text.0.0": "Yes", head })).status).toBe(409);
		const pushed = pull(1).sha;
		github.setChecks(REPO, pushed, [{ name: "ci", conclusion: "success" }]);
		await deliver("check_run", { action: "completed", check_run: { head_sha: pushed } });
		await settle();
		expect(await cards()).toEqual({ 1: pushed });

		// Findings on the diff-identical head the tap saw take back what its answers carried.
		vi.setSystemTime(Date.now() + 60_000);
		const broken = { path: "a", start: 1, end: 1, severity: "high", title: "Broken" };
		await review([
			posted(head, base, { outcome: "findings open", rounds: [seat({ session: "s3", findings: [broken] })] }),
		]);
		expect(await cards()).toEqual({});
	});

	test("a run posted on a body record's head after its attestation is the review a card's answers carry", async () => {
		const base = repo().commit;
		const files = { "quest/m0/owner.md": `${OWNER}- Maintainer: a new question\n` };
		const reviewed = await open(1, files, { followUps: ["- [Owner](/quest/m0/owner.md) - asks"] });
		repo().autoMergeAllowed = false;
		expect((await merge(1, { "text.0.0": "Yes", head: reviewed })).status).toBe(409);
		const pushed = pull(1).sha;
		github.setChecks(REPO, pushed, [{ name: "ci", conclusion: "success" }]);
		await deliver("check_run", { action: "completed", check_run: { head_sha: pushed } });
		await settle();
		expect(await cards()).toEqual({ 1: pushed });

		// Findings on an older checkout of another diff say nothing of the head the tap saw.
		vi.setSystemTime(Date.now() + 60_000);
		const broken = { path: "a", start: 1, end: 1, severity: "high", title: "Broken" };
		const other = await github.commit(REPO, base, { "other.txt": "other\n" }, "an older checkout");
		await review([posted(other, base, { outcome: "findings open", rounds: [seat({ findings: [broken] })] })]);
		expect(await cards()).toEqual({ 1: pushed });

		vi.setSystemTime(Date.now() + 60_000);
		await review([
			posted(reviewed, base, { outcome: "findings open", rounds: [seat({ session: "s2", findings: [broken] })] }),
		]);
		expect(await cards()).toEqual({});
	});

	test("a stale run on another head posted after the body's attestation is the review a card's answers carry", async () => {
		const base = repo().commit;
		const files = { "quest/m0/owner.md": `${OWNER}- Maintainer: a new question\n` };
		await open(1, files, { followUps: ["- [Owner](/quest/m0/owner.md) - asks"] });
		const second = await push(1, { "more.txt": "more\n" }, false);
		vi.setSystemTime(Date.now() + 1);
		await review([posted(second, base)]);
		expect(await cards()).toEqual({ 1: second });
		repo().autoMergeAllowed = false;
		expect((await merge(1, { "text.0.0": "Yes", head: second })).status).toBe(409);
		const pushed = pull(1).sha;
		github.setChecks(REPO, pushed, [{ name: "ci", conclusion: "success" }]);
		await deliver("check_run", { action: "completed", check_run: { head_sha: pushed } });
		await settle();
		expect(await cards()).toEqual({ 1: pushed });

		vi.setSystemTime(Date.now() + 60_000);
		const broken = { path: "a", start: 1, end: 1, severity: "high", title: "Broken" };
		await review([
			posted(second, base, { outcome: "findings open", rounds: [seat({ round: 2, findings: [broken] })] }),
		]);
		expect(await cards()).toEqual({});
	});

	test("a body review of an answer commit, attested after a post dropped its pick, brings its card back", async () => {
		const base = repo().commit;
		const files = { "quest/m0/owner.md": `${OWNER}- Maintainer: a new question\n` };
		const followUps = ["- [Owner](/quest/m0/owner.md) - asks"];
		await open(1, files, { followUps });
		const second = await push(1, { "more.txt": "more\n" }, false);
		vi.setSystemTime(Date.now() + 1);
		await review([posted(second, base)]);
		repo().autoMergeAllowed = false;
		expect((await merge(1, { "text.0.0": "Yes", head: second })).status).toBe(409);
		const pushed = pull(1).sha;
		github.setChecks(REPO, pushed, [{ name: "ci", conclusion: "success" }]);
		await deliver("check_run", { action: "completed", check_run: { head_sha: pushed } });
		await settle();
		repo().autoMergeAllowed = true;
		expect((await merge(1, { head: pushed })).status).toBe(302);
		await settle();
		expect(await entry(1)).toMatchObject({ head: pushed, source: "pick" });

		// A failure posted on the head the tap saw takes back what the answer commit carried, and drops the pick.
		vi.setSystemTime(Date.now() + 60_000);
		const broken = { path: "a", start: 1, end: 1, severity: "high", title: "Broken" };
		await review([
			posted(second, base, { outcome: "findings open", rounds: [seat({ round: 2, findings: [broken] })] }),
		]);
		await ci();
		expect(await entry(1)).toMatchObject({ state: "dropped" });
		expect(await cards()).toEqual({});

		// A legacy review of the answer commit itself, attested after the drop, is a newer review that counts.
		vi.setSystemTime(Date.now() + 60_000);
		github.setPull(REPO, { number: 1, body: body(pushed, followUps, null) });
		await attest(github, REPO, 1);
		await edited(1);
		expect(await cards()).toEqual({ 1: pushed });
	});

	test("the newest run that applies to the live diff counts, past one for another base or a diff GitHub won't serve", async () => {
		const base = repo().commit;
		const record = async (number: number) =>
			JSON.parse(
				(await index()
					.prepare("SELECT review_record FROM pulls WHERE number = ?")
					.bind(number)
					.first<string>("review_record")) ?? "null",
			);
		const first = await open(1, undefined, { body: () => plain(), attested: false });
		await review([posted(first, base)]);
		// A later run on the same head that read another base leaves this base's review in place.
		vi.setSystemTime(Date.now() + 1);
		await review([{ ...posted(first, base, { outcome: "findings open" }), base: { ref: "other", sha: base } }]);
		expect(await cards()).toEqual({ 1: first });

		// A host finishing an older checkout of the same diff late, with findings, is the newest verdict on that diff.
		const second = await push(1, { "merged.txt": "from the base\n" }, false);
		for (const sha of [first, second]) github.diffs.set(sha, "same diff\n");
		vi.setSystemTime(Date.now() + 1);
		await review([posted(second, base)]);
		expect(await cards()).toEqual({ 1: second });
		vi.setSystemTime(Date.now() + 1);
		const broken = { path: "a", start: 1, end: 1, severity: "high", title: "Broken" };
		await review([posted(first, base, { outcome: "findings open", rounds: [seat({ round: 2, findings: [broken] })] })]);
		expect(await cards()).toEqual({});
		vi.setSystemTime(Date.now() + 1);
		await review([posted(first, base, { rounds: [seat({ round: 3 })] })]);
		expect(await cards()).toEqual({ 1: second });

		// A newer head whose diff GitHub won't serve says nothing, so the run that applies still counts.
		github.undiffable.add(second);
		const third = await push(1, { "again.txt": "again\n" }, false);
		github.diffs.set(third, "same diff\n");
		await edited(1);
		expect(await cards()).toEqual({ 1: third });
		expect(await record(1)).toMatchObject({ state: "diff-identical", head: first });

		// A stale run with findings open leaves no review a card's answers could carry.
		const other = await open(2, undefined, { body: () => plain(), attested: false });
		await review([
			posted(other, base, { number: 2, outcome: "findings open", rounds: [seat({ findings: [broken] })] }),
		]);
		await push(2, { "more.txt": "more\n" }, false);
		expect(await record(2)).toBeNull();
	});

	test("a class merge and the queue read the posted tier", async () => {
		await riskFile(RISK);
		const base = repo().commit;
		const head = await open(1, { "docs/a.md": "a\n" }, { body: () => plain(), attested: false });
		expect(await entry(1)).toBeNull();
		await review([
			posted(head, base, { tier: "low", class: "docs", outcome: "passed with no local reviewer", rounds: [] }),
		]);
		expect(await entry(1)).toMatchObject({ source: "class", head, picked_by: "docs" });
		await ci();
		expect(pull(1).merged).toBe(true);
	});

	test("a closed PR shows its posted rounds and tier, and one with none the score its body recorded", async () => {
		const base = repo().commit;
		const head = await open(1, undefined, { body: () => plain(), attested: false });
		await review([
			posted(head, base, {
				tier: "high",
				reason: "posted high",
				class: "docs",
				rounds: [seat({ score: 8, rationale: "Fine." })],
			}),
		]);
		// A later run on the head that read another base never counted, so it gives the closed PR no tier.
		vi.setSystemTime(Date.now() + 1);
		await review([
			{
				...posted(head, base, { tier: "low", reason: "other base", rounds: [seat({ session: "s3" })] }),
				base: { ref: "other", sha: base },
			},
		]);
		const scored = await open(2, undefined, {
			body: (h) =>
				`${body(h)}\n- Reviewer: Codex, gpt-6.1-sol, high effort\n- Session: \`s9\`, round 1\n- Score: 7/10, \`Body score.\`\n- Rounds: 1; findings 0: fixed 0, refuted 0, open 0\n`,
			attested: false,
		});
		for (const number of [1, 2]) {
			github.setPull(REPO, { number, state: "closed" });
			await deliver("pull_request", { action: "closed", pull_request: { number } });
		}
		await settle();
		expect(scored).toBeTruthy();
		const closed = await records.closedPulls(env, 1, { since: 0, until: Number.MAX_SAFE_INTEGER });
		const one = closed.find((c) => c.number === 1);
		const two = closed.find((c) => c.number === 2);
		expect(one).toMatchObject({ tier: "high", reason: "posted high", recordedClass: "docs" });
		expect(one?.rounds).toMatchObject([
			{ harness: "codex", session: "s1", round: 1, score: 8, rationale: "Fine." },
			{ session: "s3" },
		]);
		expect(two?.rounds).toEqual([]);
		expect(two?.reviewers).toMatchObject([{ score: 7, rationale: "Body score." }]);

		// A run posted after it closed, as a backfill's, leaves the tier it landed with, and marks its workflow points.
		await viewsOf(REPO).prepare("DELETE FROM workflow_marks").run();
		vi.setSystemTime(Date.now() + 60_000);
		await review([
			posted(head, base, { tier: "low", reason: "later", outcome: "passed with no local reviewer", rounds: [] }),
		]);
		const again = await records.closedPulls(env, 1, { since: 0, until: Number.MAX_SAFE_INTEGER });
		expect(again.find((c) => c.number === 1)).toMatchObject({ tier: "high", reason: "posted high" });
		// A later read of the closed PR, with no open row left, keeps the tier that counted when it closed.
		await edited(1);
		const reread = await records.closedPulls(env, 1, { since: 0, until: Number.MAX_SAFE_INTEGER });
		expect(reread.find((c) => c.number === 1)).toMatchObject({
			tier: "high",
			reason: "posted high",
			recordedClass: "docs",
		});
		const marks = await viewsOf(REPO)
			.prepare("SELECT count(*) AS n FROM workflow_marks WHERE number = 1")
			.first<number>("n");
		expect(marks).toBeGreaterThan(0);
	});

	test("a pick a writer's later post leaves unreviewed is dropped before it lands", async () => {
		const base = repo().commit;
		const head = await open(1, undefined, { body: () => plain(), attested: false });
		await review([posted(head, base)]);
		expect((await merge(1, { head })).status).toBe(302);
		await settle();
		expect(await entry(1)).toMatchObject({ head, source: "pick" });
		vi.setSystemTime(Date.now() + 1);
		const broken = { path: "a", start: 1, end: 1, severity: "high", title: "Broken" };
		await review([posted(head, base, { outcome: "findings open", rounds: [seat({ round: 2, findings: [broken] })] })]);
		await ci();
		expect(pull(1).merged).toBe(false);
		expect(await entry(1)).toMatchObject({ state: "dropped" });
		const drop = await index().prepare("SELECT reason FROM queue_drops WHERE number = 1").first<string>("reason");
		expect(drop).toBe("unreviewed");
		expect(await cards()).toEqual({});

		// A passing review after the drop brings its card back, even when disarming the pick finished after the review,
		// as a retried notice does.
		vi.setSystemTime(Date.now() + 60_000);
		await review([posted(head, base, { rounds: [seat({ round: 3 })] })]);
		await index()
			.prepare("UPDATE queue_entries SET updated_at = ? WHERE number = 1")
			.bind(Date.now() + 60_000)
			.run();
		expect(await cards()).toEqual({ 1: head });
	});

	test("a run whose reason fills nearly the whole post is stored and read back whole", async () => {
		const base = repo().commit;
		const head = await open(1, undefined, { body: () => plain(), attested: false });
		const run = posted(head, base, { reason: "x".repeat(1_020_000) });
		await review([run]);
		expect(await postedRuns(fanout.index(env, REPO), REPO, 1)).toEqual(
			parseReviews({ runs: [run], outcomes: [] }).runs,
		);
	});

	test("a run reads back with its calibration fields, and its own post may refute its finding but no one else's", async () => {
		const base = repo().commit;
		const head = await open(1, undefined, { body: () => plain(), attested: false });
		// An older client's run, which sends none of the calibration fields, reads back without them.
		const older = posted(head, base, {
			outcome: "findings open",
			rounds: [
				seat({ session: "s0", findings: [{ path: "a", start: null, end: null, severity: "low", title: "Nit" }] }),
			],
		});
		await review([older]);
		vi.setSystemTime(Date.now() + 60_000);
		const finding = { path: "widget-1.txt", start: 1, end: 2, severity: "medium", title: "Off by one" };
		const calibrated = {
			...posted(head, base, {
				rounds: [
					seat({
						findings: [{ ...finding, body: "The loop stops one short of the last widget." }],
						notes: [
							{ path: "widget-1.txt", start: null, end: null, severity: "low", title: "Name it", body: "Clearer." },
						],
					}),
					// A round with neither bodies nor notes, as a seat on an older release sends, and whose id sorts first.
					seat({ harness: "claude", model: "claude-opus-5-5", seat: "shadow", session: "s2", findings: [finding] }),
				],
			}),
			level: "M",
			rulesVersion: "quest 1.4.0",
			disputes: [
				{
					roundId: "codex:s1:1",
					finding: 1,
					...finding,
					body: "The loop stops one short of the last widget.",
					refutation: "The bound is inclusive.",
					reviewerReply: "It is exclusive.",
				},
			].map(({ severity: _, ...dispute }) => dispute),
			escalation: { cohort: "advisor-2026-11", arm: "A", startingLevel: "S", escalatedLevel: "M" },
		};
		// Arbitration refuted the pick's one finding, so the run passed with it; nothing of the run was stored before.
		const refuted = {
			repository: "moq-dev/example",
			number: 1,
			harness: "codex",
			session: "s1",
			round: 1,
			finding: 1,
			outcome: "refuted",
			reason: "Arbitration found the bound inclusive.",
		};
		await review([calibrated], [refuted]);
		// Accepting the older run's findings sends its round again, which the older run still reads back.
		vi.setSystemTime(Date.now() + 60_000);
		const accepted = { ...older, outcome: "findings accepted" };
		await review([accepted]);
		const read = () => postedRuns(fanout.index(env, REPO), REPO, 1);
		const parsed = (runs: Record<string, unknown>[]) =>
			runs.flatMap((run) => parseReviews({ runs: [run], outcomes: run === calibrated ? [refuted] : [] }).runs);
		expect(await read()).toEqual(parsed([older, calibrated, accepted]));
		const settled = () =>
			viewsOf(REPO).prepare("SELECT outcome, reason FROM review_findings WHERE id = 'post:codex:s1:1:1'").first();
		expect(await settled()).toEqual({ outcome: "refuted", reason: refuted.reason });

		// Another person settles neither the finding alice stored nor one in her round sent again in their own post.
		github.users.set("bob", 3);
		repo().readers.add("bob");
		await new Browser().signIn(github, "bob");
		const token = await issue(3, "bob's host", Date.now());
		const send = (runs: unknown[]) =>
			SELF.fetch("https://kixel.quest/reviews", {
				method: "POST",
				headers: { Authorization: `Bearer ${token}` },
				body: JSON.stringify({ runs, outcomes: [{ ...refuted, reason: "Bob says so." }] }),
			});
		const alone = await send([]);
		expect(alone.status).toBe(409);
		expect(await alone.text()).toContain("never posted");
		const resent = await send([calibrated]);
		expect(resent.status).toBe(409);
		expect(await resent.text()).toContain("Posted by another person");
		expect(await settled()).toEqual({ outcome: "refuted", reason: refuted.reason });

		// Alice's host corrects the diagnosis of the pick's finding in a later run, on the same lines and title: the current
		// rows take the correction and no longer count it refuted, while the passed run still reads back what it was
		// posted with.
		vi.setSystemTime(Date.now() + 60_000);
		const corrected = posted(head, base, {
			outcome: "findings open",
			rounds: [seat({ findings: [{ ...finding, body: "The loop runs one past the last widget." }] })],
		});
		await review([corrected]);
		const current = () =>
			viewsOf(REPO).prepare("SELECT title, body, outcome FROM review_findings WHERE id = 'post:codex:s1:1:1'").first();
		expect(await current()).toEqual({
			title: "Off by one",
			body: "The loop runs one past the last widget.",
			outcome: "uncertain",
		});
		const settle = (outcome: string) => review([], [{ ...refuted, outcome, reason: `Settled ${outcome}.` }]);
		await settle("fixed");
		// A host on an older release resends the same finding without its body, which keeps both the body and how it
		// settled.
		const resend = async (findings: Record<string, unknown>[]) => {
			vi.setSystemTime(Date.now() + 60_000);
			const run = posted(head, base, { outcome: "findings open", rounds: [seat({ findings })] });
			await review([run]);
			return run;
		};
		const bare = await resend([finding]);
		expect(await current()).toEqual({
			title: "Off by one",
			body: "The loop runs one past the last widget.",
			outcome: "fixed",
		});
		// One that puts another finding in its place drops the old body and settlement; that finding gaining its own body
		// later keeps how it settled since.
		const other = { ...finding, start: 5, end: 5, title: "Unchecked widget count" };
		const swapped = await resend([other]);
		expect(await current()).toEqual({ title: "Unchecked widget count", body: null, outcome: "uncertain" });
		await settle("deferred");
		const filled = await resend([{ ...other, body: "Nothing bounds how many widgets a post holds." }]);
		expect(await current()).toEqual({
			title: "Unchecked widget count",
			body: "Nothing bounds how many widgets a post holds.",
			outcome: "deferred",
		});
		const runs = parsed([older, calibrated, accepted, corrected, bare, swapped, filled]);
		expect(await read()).toEqual(runs);

		// A rebuild from the raw log reads every run back the same; one derived before runs were kept whole is refused
		// until a rebuild keeps it.
		const rebuild = async () => {
			for await (const done of views.rebuild(env)) expect(done.skipped, done.stream).toBe(0);
		};
		await rebuild();
		expect(await read()).toEqual(runs);
		await viewsOf(REPO).prepare("UPDATE review_records SET run = NULL WHERE outcome = 'passed'").run();
		await expect(read()).rejects.toThrow("#1's runs not yet kept whole by a rebuild of the posts log: 1");
		await rebuild();
		expect(await read()).toEqual(runs);
	});
});

/**
 * Merges the base, moved on by a commit of its own, into pull request `number`'s branch as GitHub's update-branch does,
 * green at the merge; the base's new commit and the merge. The fake's diffs name their head, so the merge's differs
 * from the reviewed head's unless `same` says the base touched none of its files.
 */
async function mergeBase(number: number, same = false): Promise<{ main: string; head: string }> {
	const main = await github.push(REPO, { "other.txt": "from the base\n" });
	await deliver("push", { ref: "refs/heads/main" });
	const reviewed = pull(number).sha;
	const head = await github.merge(REPO, reviewed, main);
	if (same) for (const sha of [reviewed, head]) github.diffs.set(sha, "the same diff\n");
	github.setChecks(REPO, head, [{ name: "ci", conclusion: "success" }]);
	github.setPull(REPO, { number, sha: head });
	await deliver("pull_request", { action: "synchronize", pull_request: { number } });
	await settle();
	return { main, head };
}

describe("a review carried across a clean merge of the base", () => {
	test.each([
		["changes its diff's text", false],
		["leaves its diff's text as it was", true],
	])("that %s keeps a low pull request landing on its own under its class", async (_, same) => {
		await riskFile(RISK);
		// Held by a failing check on its head, it does not land before the base moves.
		await open(1, { "docs/guide.md": "guide\n" }, { checks: "failure" });
		expect(await entry(1)).toBeNull();
		const { head } = await mergeBase(1, same);
		expect(await entry(1)).toMatchObject({ head, source: "class", picked_by: "docs", state: "testing" });
		await ci();
		expect(pull(1).merged).toBe(true);
	});

	test("keeps a card standing at the commit of its answers", async () => {
		const files = { "quest/m0/owner.md": `${OWNER}- Maintainer: a new question\n` };
		await open(1, files, { followUps: ["- [Owner](/quest/m0/owner.md) - asks"] });
		const { head } = await mergeBase(1);
		expect(await cards()).toEqual({ 1: head });
		expect(await pageOf(1)).toContain("which this head only merged the base into since");

		repo().autoMergeAllowed = false;
		expect((await merge(1, { "text.0.0": "Yes", head })).status).toBe(409);
		const pushed = pull(1).sha;
		expect(pushed).not.toBe(head);
		github.setChecks(REPO, pushed, [{ name: "ci", conclusion: "success" }]);
		await deliver("check_run", { action: "completed", check_run: { head_sha: pushed } });
		await settle();
		expect(await cards()).toEqual({ 1: pushed });
	});

	test("a pick waits while its quest review status cannot be read, but not on a walk of its merges that fails", async () => {
		await open(1);
		const { main, head } = await mergeBase(1);
		expect((await merge(1, { head })).status).toBe(302);
		await settle();
		expect(await entry(1)).toMatchObject({ head, source: "pick" });
		github.reviewStatuses.set(head, {
			state: "SUCCESS",
			description: "Risk low, class docs, risk file none: passed",
			targetUrl: `https://github.com/moq-dev/example/compare/${main}...${head}`,
			createdAt: new Date(Date.now()).toISOString(),
			creator: "alice",
		});

		// GitHub refuses to say who set the status: the pick waits rather than landing or dropping.
		github.downStatus = 422;
		github.down = "/collaborators/";
		// Each pass fails and comes due again, so the queue never settles.
		await expect(ci()).rejects.toThrow("queues never settled");
		expect(pull(1).merged).toBe(false);
		expect(await entry(1)).toMatchObject({ head, source: "pick" });

		// A walk of its merges that fails leaves the review counting by its diff alone, so the pick lands.
		github.down = "/git/commits/";
		await ci();
		expect(pull(1).merged).toBe(true);
	});

	test("yields to a newer failing quest review status, which drops its pick, until a later one passes", async () => {
		await open(1);
		const { main, head } = await mergeBase(1);
		expect(await cards()).toEqual({ 1: head });
		expect((await merge(1, { head })).status).toBe(302);
		await settle();
		expect(await entry(1)).toMatchObject({ head, source: "pick" });

		// A round on the merge fails, setting the status with no post, as when the post never arrived.
		const status = (state: "SUCCESS" | "FAILURE", file = "none") =>
			github.reviewStatuses.set(head, {
				state,
				description: `Risk low, class docs, risk file ${file}: ${state === "SUCCESS" ? "passed" : "findings open"}`,
				targetUrl: `https://github.com/moq-dev/example/compare/${main}...${head}`,
				createdAt: new Date(Date.now()).toISOString(),
				creator: "alice",
			});
		vi.setSystemTime(Date.now() + 1000);
		status("FAILURE");
		await ci();
		expect(pull(1).merged).toBe(false);
		expect(await entry(1)).toMatchObject({ state: "dropped" });
		const drop = await index().prepare("SELECT reason FROM queue_drops WHERE number = 1").first<string>("reason");
		expect(drop).toBe("unreviewed");
		expect(await cards()).toEqual({});

		// A pass classified against a risk file the base does not have dates nothing.
		vi.setSystemTime(Date.now() + 30_000);
		status("SUCCESS", "0123456789ab");
		await edited(1);
		expect(await cards()).toEqual({});

		// A later round passes, again with no post: the status dates the review, which is newer than the drop.
		vi.setSystemTime(Date.now() + 30_000);
		status("SUCCESS");
		await edited(1);
		expect(await cards()).toEqual({ 1: head });
	});
});
