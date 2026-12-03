import { applyD1Migrations, env, runInDurableObject, SELF } from "cloudflare:test";
import {
	type ForgeCall,
	forgeJson,
	parseForgeAnswer,
	parseForgeInfo,
	REVIEW_MARK,
	type Status,
} from "@kixel-ai/quest-core/core";
import { pullRequestStatus } from "@kixel-ai/quest-core/github";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import * as auth from "../src/auth";
import * as fanout from "../src/fanout";
import { forget } from "../src/installation";
import { ago, FRESH, RECHECK, SETTLE } from "../src/reads";
import { RECORD, RETRY, UNKEPT } from "../src/rederive";
import { DERIVATION } from "../src/rederive.gen";
import { chooseSlug } from "../src/repos";
import { PAGE } from "../src/rounds";
import { RESERVE } from "../src/spend";
import { Browser, ORIGIN } from "./browser";
import { FakeGitHub } from "./fake-github";
import { issue } from "./issue";
import { expectRebuilt, resetRaw } from "./raw";
import { elapse } from "./runs";

/** Runs `op` on the SQL of `installation`'s gate. */
const inGate = <T>(installation: number, op: (sql: SqlStorage) => T) =>
	runInDurableObject(env.INSTALLATION.get(env.INSTALLATION.idFromName(String(installation))), (_, state) =>
		op(state.storage.sql),
	);

const EXAMPLE = 100;
/** The repository's index, in its object. */
const index = () => fanout.index(env, EXAMPLE);
const OTHER = 101;
const INSTALLATION = 7;
/** The installation of kixel-ai, which Alice belongs to and Bob does not, holding the other repository. */
const OTHER_INSTALLATION = 9;
const ALICE = 1;
const BOB = 2;
const TREE = {
	"quest/README.md": "# Example\n\n## Goal\n\nShip it.\n",
	...Object.fromEntries(
		["ready", "pushed", "landed", "free"].map((name) => [`quest/m0/${name}.md`, `# [S] ${name}\n\n## Goal\n\nIt.\n`]),
	),
};
const NOW = Date.parse("2030-03-04T12:00:00Z");
const PULL = { owner: "moq-dev", repo: "example", number: 1 };
let github: FakeGitHub;
let deliveries = 0;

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

/** Runs the reads the webhooks asked for, as each repository's alarm does. */
async function settle(): Promise<void> {
	for (const id of [EXAMPLE, OTHER]) await elapse(env.REPOSITORY.get(env.REPOSITORY.idFromName(String(id))));
}

/** A PR changed on GitHub, as its webhook says. */
async function edited(number: number): Promise<void> {
	await deliver("pull_request", {
		action: "edited",
		installation: { id: INSTALLATION },
		repository: { id: EXAMPLE },
		pull_request: { number, base: { ref: "main" } },
	});
}

/** A branch moved, as its webhook says. */
async function pushed(branch: string): Promise<void> {
	await deliver("push", {
		ref: `refs/heads/${branch}`,
		before: "0".repeat(40),
		after: "1".repeat(40),
		installation: { id: INSTALLATION },
		repository: { id: EXAMPLE },
	});
}

/** Asks for a read as `quest`'s Kixel Quest backend does. */
function ask(token: string, call: string, request: unknown): Promise<Response> {
	return SELF.fetch(`${ORIGIN}/forge/${call}`, {
		method: "POST",
		body: typeof request === "string" ? request : JSON.stringify(request),
		headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" },
	});
}

/** A read's answer, parsed with quest's own wire parser, and which source gave it. */
async function answer<C extends ForgeCall>(token: string, call: C, request: unknown) {
	const res = await ask(token, call, request);
	expect(res.status).toBe(200);
	return { source: res.headers.get("Quest-Read"), ...parseForgeAnswer(call, await res.json()) };
}

beforeAll(() => applyD1Migrations(env.DB, env.TEST_MIGRATIONS));

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
	github = new FakeGitHub();
	github.users.set("alice", ALICE);
	github.users.set("bob", BOB);
	await github.useAppKey();
	vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => github.fetch(input, init));
	for (const id of [EXAMPLE, OTHER])
		for (const owner of [INSTALLATION, OTHER_INSTALLATION])
			await env.REPOSITORY.get(env.REPOSITORY.idFromName(String(id))).remove(id, owner);
	// Each test's gates start having seen nothing.
	for (const installation of [INSTALLATION, 8])
		await inGate(installation, (sql) => {
			sql.exec("DELETE FROM gate_windows");
			sql.exec("DELETE FROM gate_spend");
			sql.exec("DELETE FROM gate_tickets");
		});
	await env.DB.batch(
		[
			"deliveries",
			"repositories",
			"repository_slug_choices",
			"installations",
			"sessions",
			"tokens",
			"record_tokens",
			"people",
			"app",
			"github_windows",
			"github_spend",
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
		NOW,
	);
	await auth.join(env, { id: ALICE, login: "alice" }, NOW);
	await auth.join(env, { id: BOB, login: "bob" }, NOW);
	await github.createRepo(EXAMPLE, "moq-dev", "example", TREE);
	await github.createRepo(OTHER, "moq-dev", "other", TREE);
	github.memberships.set("kixel-ai/bob", "none");
	github.setPull(EXAMPLE, { number: 1, draft: true, head: "quest/m0/ready" });
	github.setChecks(EXAMPLE, github.repos.get(EXAMPLE)?.pulls.get(1)?.sha ?? "", [
		{ name: "test", conclusion: "success" },
	]);
	github.setPull(OTHER, { number: 1 });
	github.installations.set(INSTALLATION, { account: "moq-dev", repositories: new Set([EXAMPLE]), suspended: false });
	github.installations.set(OTHER_INSTALLATION, {
		account: "kixel-ai",
		repositories: new Set([OTHER]),
		suspended: false,
	});
	for (const id of [INSTALLATION, OTHER_INSTALLATION])
		await deliver("installation", { action: "created", installation: { id } });
	await settle();
	// Signing in reads which repositories each can read.
	for (const login of ["alice", "bob"]) await new Browser().signIn(github, login);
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

test("GET /forge names the token's person and the repositories they can read", async () => {
	const forge = (token: string) => SELF.fetch(`${ORIGIN}/forge`, { headers: { Authorization: `Bearer ${token}` } });
	const alice = await forge(await issue(ALICE, "fedora", NOW));
	expect(parseForgeInfo(await alice.json())).toEqual({
		login: "alice",
		repositories: ["moq-dev/example", "moq-dev/other"],
		slugs: { "moq-dev/example": "example", "moq-dev/other": "other" },
	});
	const bob = await forge(await issue(BOB, "laptop", NOW));
	expect(parseForgeInfo(await bob.json())).toEqual({
		login: "bob",
		repositories: ["moq-dev/example"],
		slugs: { "moq-dev/example": "example" },
	});
	expect((await forge("not-a-token")).status).toBe(401);
});

test("an indexed status answers polls with no GitHub call, as GitHub would answer it", async () => {
	const token = await issue(ALICE, "fedora", NOW);
	const indexed = await answer(token, "status", { pull: PULL });
	expect(indexed.source).toBe("index");
	expect(indexed.value.checks.passed).toBe(1);
	expect(indexed.value.starterHold).not.toBeNull();

	const before = github.log.length;
	for (let i = 0; i < 100; i++) expect((await answer(token, "status", { pull: PULL })).source).toBe("index");
	expect(github.log.length).toBe(before);

	// A webhook says it changed, though nothing did: until the index reads it again, GitHub answers, and the same.
	await edited(1);
	const live = await answer(token, "status", { pull: PULL });
	expect(live.source).toBe("github");
	expect(live.asOf).toBeNull();
	expect(live.value).toEqual(indexed.value);
	// On the installation token, never a person's.
	const fallthrough = github.log.slice(before);
	expect(fallthrough.length).toBeGreaterThan(0);
	expect(new Set(fallthrough.map((call) => call.by))).toEqual(new Set(["installation"]));

	await settle();
	const again = await answer(token, "status", { pull: PULL });
	expect(again.source).toBe("index");
	expect(Date.parse(again.asOf ?? "")).toBeGreaterThan(NOW);
});

test("a status answers the review, risk, and author GitHub attests from either source, whatever runs were posted", async () => {
	const token = await issue(ALICE, "fedora", NOW);
	const repo = github.repos.get(EXAMPLE);
	const sha = repo?.pulls.get(1)?.sha;
	if (repo === undefined || sha === undefined) throw new Error("the fake GitHub has no pull 1");
	// A commit on the base, so a run can name its merge base.
	github.commits.set(sha, { files: new Map(repo.files), parents: [repo.commit], message: "change" });
	const file = github.riskFileLine(EXAMPLE);
	const riskFile = file.replace(/^- Risk file: (\S+)\n$/, "$1");
	// What quest's own GitHub backend reads, on the installation's token.
	const direct = () =>
		pullRequestStatus(PULL, {
			fetch: ((input, init) => github.fetch(input, init)) as typeof fetch,
			now: () => Date.now(),
			sleep: async () => {},
			readToken: github.installationToken(INSTALLATION),
			warn: () => {},
			quota: "fail" as const,
		});
	// Read live after a webhook, then from the index once it reads again: both answer what GitHub does.
	const both = async (): Promise<Status> => {
		await edited(1);
		const expected = await direct();
		const live = await answer(token, "status", { pull: PULL });
		expect(live.source).toBe("github");
		expect(live.value).toEqual(expected);
		await settle();
		const indexed = await answer(token, "status", { pull: PULL });
		expect(indexed.source).toBe("index");
		expect(indexed.value).toEqual(expected);
		return expected;
	};
	const attest = (state: "SUCCESS" | "FAILURE", verdict: string) => {
		vi.setSystemTime(Date.now() + 1);
		github.reviewStatuses.set(sha, {
			state,
			description: `Risk medium, risk file ${riskFile}: ${verdict}`,
			targetUrl: `https://github.com/moq-dev/example/compare/${repo.commit}...${sha}`,
			createdAt: new Date(Date.now()).toISOString(),
			creator: "alice",
		});
	};

	// A record, even a malformed one, is its author's text and counts for nothing: the status holds no review or risk.
	const record = `Changes it.\n\n## Review\n\n${REVIEW_MARK}\n\n`;
	for (const body of [
		`${record}- Risk: low, \`docs only\`\n- Classified: low by default\n- Head: ${sha}\n${file}`,
		`${record}- Risk:dire\n- Head: ${sha}\n`,
	]) {
		github.setPull(EXAMPLE, { number: 1, body });
		const read = await both();
		expect([read.reviewRecord, read.risk]).toEqual([null, null]);
	}

	// A passing \`quest review\` status with no run posted counts as GitHub reads it.
	attest("SUCCESS", "passed");
	const passed = await both();
	expect(passed.reviewRecord).toEqual({ state: "current", head: sha, localReview: true });
	expect(passed.risk).toMatchObject({ tier: "medium", state: "current" });

	// A row an older Worker wrote, without a field Quest's status now requires, is read from GitHub instead.
	await index().prepare("UPDATE pulls SET status = json_remove(status, '$.reviewRecord.head') WHERE number = 1").run();
	const legacy = await answer(token, "status", { pull: PULL });
	expect(legacy.source).toBe("github");
	expect(legacy.value.reviewRecord?.head).toBe(sha);

	// A posted pass never stands in for a newer failing status: the classifier tier it posted is not GitHub's answer.
	vi.setSystemTime(Date.now() + 1);
	const run = {
		repository: "moq-dev/example",
		number: 1,
		head: sha,
		base: { ref: "main", sha: repo.commit },
		risk: { tier: "low", reason: "posted", classified: "low", classifier: null },
		outcome: "passed",
		rounds: [
			{
				harness: "codex",
				model: "m",
				effort: "high",
				seat: "pick",
				session: "s",
				round: 1,
				score: 9,
				rationale: "Ok.",
				findings: [],
			},
		],
	};
	const res = await SELF.fetch(`${ORIGIN}/reviews`, {
		method: "POST",
		headers: { Authorization: `Bearer ${token}` },
		body: JSON.stringify({ runs: [run], outcomes: [] }),
	});
	expect(res.status).toBe(200);
	attest("FAILURE", "findings open");
	const failed = await both();
	expect([failed.reviewRecord, failed.risk]).toEqual([null, null]);

	// An author who cannot push is named as GitHub names them.
	repo.writers = new Set(["alice"]);
	github.setPull(EXAMPLE, { number: 1, user: "bob" });
	const outside = await both();
	expect(outside.author).toEqual({ login: "bob", access: "read" });
});

test("a status the index read too long ago is read from GitHub and read again", async () => {
	const token = await issue(ALICE, "fedora", NOW);
	// The PR gains a check with no webhook, as a reaction or a resolved thread would.
	const sha = github.repos.get(EXAMPLE)?.pulls.get(1)?.sha;
	if (sha === undefined) throw new Error("the fake GitHub has no pull 1");
	github.setChecks(EXAMPLE, sha, [
		{ name: "test", conclusion: "success" },
		{ name: "lint", conclusion: "success" },
	]);
	expect((await answer(token, "status", { pull: PULL })).value.checks.passed).toBe(1);

	vi.setSystemTime(NOW + FRESH + 1000);
	const stale = await answer(token, "status", { pull: PULL });
	expect(stale.source).toBe("github");
	expect(stale.value.checks.passed).toBe(2);

	await settle();
	const read = await answer(token, "status", { pull: PULL });
	expect(read.source).toBe("index");
	expect(read.value.checks.passed).toBe(2);
	expect(Date.parse(read.asOf ?? "")).toBeGreaterThan(NOW + FRESH);
});

test("an indexed status tells a hold's age from now", async () => {
	const token = await issue(ALICE, "fedora", NOW);
	const first = await answer(token, "status", { pull: PULL });
	const lastActive = Date.parse(first.value.starterHold?.lastActive ?? "");
	vi.setSystemTime(NOW + FRESH - 1);
	const later = await answer(token, "status", { pull: PULL });
	expect(later.source).toBe("index");
	expect(later.value.starterHold?.age).toBe(ago(NOW + FRESH - 1, lastActive));
	expect(ago(NOW, NOW - 90 * 60_000)).toBe("2 hours ago");
	expect(ago(NOW, NOW - 3 * 24 * 60 * 60_000)).toBe("3 days ago");
	expect(ago(NOW, NOW - 20_000)).toBe("just now");
});

test("a read the index does not hold falls through to GitHub on the installation token", async () => {
	const token = await issue(ALICE, "fedora", NOW);
	const before = github.log.length;
	// A branch outside the indexed quest tree.
	const held = await answer(token, "held", {
		sources: { upstream: { repository: { owner: "moq-dev", repo: "example" } } },
		branches: ["quest/m0/ready", "quest/m9/elsewhere"],
	});
	expect(held.source).toBe("github");
	expect(held.asOf).toBeNull();
	expect(held.value.claims.map((claim) => claim.branch)).toEqual(["quest/m0/ready"]);
	expect(new Set(github.log.slice(before).map((call) => call.by))).toEqual(new Set(["installation"]));

	// A closed PR has no row, so its status comes from GitHub too.
	github.setPull(EXAMPLE, { number: 1, state: "closed" });
	await edited(1);
	await settle();
	const closed = await answer(token, "status", { pull: PULL });
	expect(closed.source).toBe("github");
	expect((closed.value as Status).state).toBe("closed");
});

test("a read of a repository its token's person cannot read is refused", async () => {
	const bob = await issue(BOB, "laptop", NOW);
	expect((await ask(bob, "status", { pull: { owner: "moq-dev", repo: "other", number: 1 } })).status).toBe(404);
	expect((await ask(bob, "status", { pull: { owner: "moq-dev", repo: "nowhere", number: 1 } })).status).toBe(404);
	// Nor through a claim check's fork, when the fork is one indexed here.
	const fork = await ask(bob, "held", {
		sources: {
			upstream: { repository: { owner: "moq-dev", repo: "example" } },
			fork: { repository: { owner: "moq-dev", repo: "other" } },
		},
		branches: ["quest/m0/ready"],
	});
	expect(fork.status).toBe(404);
	expect(await fork.json()).toEqual({ error: "Not indexed here, or not readable by its sender: moq-dev/other." });
	expect((await ask("not-a-token", "status", { pull: PULL })).status).toBe(401);
});

test("a malformed read is refused before anything is read", async () => {
	const token = await issue(ALICE, "fedora", NOW);
	const before = github.log.length;
	expect((await ask(token, "status", "not json")).status).toBe(400);
	expect((await ask(token, "status", { pull: { ...PULL, extra: true } })).status).toBe(400);
	expect((await ask(token, "status", { pull: { ...PULL, number: 0 } })).status).toBe(400);
	// Forge writes have no route even if the request body is malformed.
	expect((await ask(token, "open", {})).status).toBe(404);
	expect(github.log.length).toBe(before);
});

/** Delivers `change` for PR `number`, then reads it, delivering `during` once its status read has begun. */
async function readDuring(number: number, action: string, during: () => Promise<void>): Promise<void> {
	let delivered = false;
	vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : input);
		if (!delivered && url.pathname === "/graphql") {
			delivered = true;
			await during();
		}
		return github.fetch(input, init);
	});
	await deliver("pull_request", {
		action,
		installation: { id: INSTALLATION },
		repository: { id: EXAMPLE },
		pull_request: { number, base: { ref: "main" } },
	});
	await settle();
	expect(delivered).toBe(true);
	vi.mocked(globalThis.fetch).mockImplementation((input, init) => github.fetch(input, init));
}

/** Asks the index to read a newly opened PR #2 on `release`, delivering `during` once its status read has begun. */
async function firstRead(during: () => Promise<void>): Promise<void> {
	const example = github.repos.get(EXAMPLE);
	example?.branches.set("release", example.commit);
	github.setPull(EXAMPLE, { number: 2, head: "feature", base: "release" });
	await readDuring(2, "opened", during);
}

test("a webhook during a pull request's first read keeps its answer from the index", async () => {
	const token = await issue(ALICE, "fedora", NOW);
	await firstRead(() => edited(2));
	expect((await answer(token, "status", { pull: { ...PULL, number: 2 } })).source).toBe("github");
});

test("a push to its base during a pull request's first read keeps its answer from the index until read again", async () => {
	const token = await issue(ALICE, "fedora", NOW);
	await firstRead(() => pushed("release"));
	expect((await answer(token, "status", { pull: { ...PULL, number: 2 } })).source).toBe("github");
	// The mark found no row to mark, so the read that wrote one asks for another.
	await settle();
	expect((await answer(token, "status", { pull: { ...PULL, number: 2 } })).source).toBe("index");
});

test("a check for a new head during the read after its push keeps the answer from the index until read again", async () => {
	const token = await issue(ALICE, "fedora", NOW);
	const head = "2".repeat(40);
	github.setPull(EXAMPLE, { number: 1, sha: head });
	// The row still holds the old head while the new one is read, so the check is found by the commit it names.
	await readDuring(1, "synchronize", () =>
		deliver("check_run", {
			action: "completed",
			installation: { id: INSTALLATION },
			repository: { id: EXAMPLE },
			check_run: { head_sha: head },
		}),
	);
	expect((await answer(token, "status", { pull: PULL })).source).toBe("github");
	await settle();
	expect((await answer(token, "status", { pull: PULL })).source).toBe("index");
});

test("a push to a pull request's base stops its status being served from the index", async () => {
	const token = await issue(ALICE, "fedora", NOW);
	expect((await answer(token, "status", { pull: PULL })).source).toBe("index");
	await pushed("main");
	expect((await answer(token, "status", { pull: PULL })).source).toBe("github");
	await settle();
	expect((await answer(token, "status", { pull: PULL })).source).toBe("index");
});

/**
 * alice's fork of moq-dev/example, indexed here under her own installation, #8: private, and one she pushes to, unless
 * told otherwise.
 */
async function aliceFork(options: { public?: boolean; reads?: boolean } = {}): Promise<void> {
	const FORK = 102;
	const fork = await github.createRepo(FORK, "alice", "example", TREE);
	fork.private = !options.public;
	if (options.reads) fork.writers = new Set();
	github.installations.set(8, { account: "alice", repositories: new Set([FORK]), suspended: false });
	expect(await chooseSlug(env, FORK, "alice-example")).toBeNull();
	await env.DB.prepare(
		"INSERT INTO accounts (github_id, login, added_at) VALUES (?, 'alice', 0) ON CONFLICT DO NOTHING",
	)
		.bind(ALICE)
		.run();
	await deliver("installation", { action: "created", installation: { id: 8, account: { login: "alice" } } });
	await elapse(env.REPOSITORY.get(env.REPOSITORY.idFromName(String(FORK))));
	await new Browser().signIn(github, "alice");
}

test("a claim read's fork indexed under another installation is read on that installation's token", async () => {
	await aliceFork();
	const token = await issue(ALICE, "fedora", NOW);
	const held = await answer(token, "held", {
		sources: {
			upstream: { repository: { owner: "moq-dev", repo: "example" } },
			fork: { repository: { owner: "alice", repo: "example" } },
		},
		branches: ["quest/m0/ready"],
	});
	expect(held.source).toBe("github");
});

/** What a read answered, and whether it minted installation 8 a token: spent that installation's limit, that is. */
async function _spentFork(read: () => Promise<Response>): Promise<{ response: Response; spent: boolean }> {
	await forget(env, 8);
	const before = github.log.length;
	const response = await read();
	const spent = github.log.slice(before).some((call) => call.path === "/app/installations/8/access_tokens");
	return { response, spent };
}

const _heldFork = (token: string) =>
	ask(token, "held", {
		sources: {
			upstream: { repository: { owner: "moq-dev", repo: "example" } },
			fork: { repository: { owner: "alice", repo: "example" } },
		},
		branches: ["quest/m0/ready"],
	});

test("an indexed status naming another repository's required workflow that has not reported is read from GitHub", async () => {
	const SECRET = 103;
	const secret = await github.createRepo(SECRET, "moq-dev", "secret", TREE);
	secret.private = true;
	secret.readers = new Set();
	github.installations.get(INSTALLATION)?.repositories.add(SECRET);
	github.repos.get(EXAMPLE)?.workflows.push({ repositoryId: SECRET, path: ".github/workflows/ci.yml" });
	// A token minted since, which reaches it.
	await forget(env, INSTALLATION);
	const token = await issue(ALICE, "fedora", NOW);
	await pushed("main");
	await settle();
	expect(
		await index()
			.prepare("SELECT status FROM pulls WHERE repository_id = ? AND number = ?")
			.bind(EXAMPLE, PULL.number)
			.first("status"),
	).toContain("moq-dev/secret");
	const res = await ask(token, "status", { pull: PULL });
	expect(res.headers.get("Quest-Read")).toBe("github");
	expect(await res.text()).not.toContain("moq-dev/secret");
});

test("a watch reads a pull request's head fork indexed under another installation on that installation's token", async () => {
	await aliceFork();
	github.setPull(EXAMPLE, { number: 3, head: "feature", repository: "alice/example" });
	const token = await issue(ALICE, "fedora", NOW);
	await ask(token, "watch", { pull: { ...PULL, number: 3 }, from: new Date(NOW).toISOString() });
	const activity = github.log.find((call) => call.path.startsWith("/repos/alice/example/activity"));
	expect(activity?.status).toBe(200);
});

test("a read reaching a repository indexed nowhere here reads it only while it is public", async () => {
	// The installation reaches it, but no webhook has indexed it yet.
	const secret = await github.createRepo(103, "moq-dev", "secret", TREE);
	github.installations.get(INSTALLATION)?.repositories.add(103);
	await forget(env, INSTALLATION);
	const token = await issue(ALICE, "fedora", NOW);
	const held = () =>
		ask(token, "held", {
			sources: {
				upstream: { repository: { owner: "moq-dev", repo: "example" } },
				fork: { repository: { owner: "moq-dev", repo: "secret" } },
			},
			branches: ["quest/m0/ready"],
		});
	const refused = await held();
	expect(refused.status).toBe(404);
	expect(await refused.json()).toEqual({ error: "Not indexed here, or not readable by its sender: moq-dev/secret." });
	expect(github.log.some((call) => call.path.startsWith("/repos/moq-dev/secret/") && call.status === 200)).toBe(false);
	secret.private = false;
	const read = await held();
	expect(read.status).toBe(200);
	expect(read.headers.get("Quest-Read")).toBe("github");
});

test("a read that tolerated a refused repository and then failed for another reason answers with that reason", async () => {
	// The base requires a workflow from a private repository indexed nowhere here, which status reads with a 404 allowed.
	const secret = await github.createRepo(103, "moq-dev", "secret", TREE);
	secret.private = true;
	const example = github.repos.get(EXAMPLE);
	example?.workflows.push({ repositoryId: 103, path: ".github/workflows/ci.yml" });
	github.setPull(EXAMPLE, { number: 3 });
	// Every request after that refusal is turned away for longer than a read waits.
	let refused = false;
	github.limit = (_method, path) => {
		if (path === "/repositories/103") refused = true;
		return refused && path !== "/repositories/103";
	};
	const token = await issue(ALICE, "fedora", NOW);
	const res = await ask(token, "status", { pull: { ...PULL, number: 3 } });
	expect(refused).toBe(true);
	expect(res.status).toBe(502);
	expect((await res.json<{ error: string }>()).error).toContain("wait 3600 seconds");
});

/** `cursor` without what the index notes in it, as quest's GitHub backend makes it. */
function plain(cursor: string): string {
	const bytes = Uint8Array.from(atob(cursor.slice(3).replaceAll("-", "+").replaceAll("_", "/")), (c) =>
		c.charCodeAt(0),
	);
	const { index: _, ...rest } = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
	const encoded = btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(rest))));
	return `q1.${encoded.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")}`;
}

/** PR #1's activity since `from`, as `quest wait` polls it. */
const watch = (token: string, from: string | null) => answer(token, "watch", { pull: PULL, from });

/**
 * Moves the clock to SETTLE past PR #1's last mark, as by the index's first read, which a watch read any sooner may
 * have missed. Marks are stamped later than any earlier, so earlier tests' clocks can leave them past NOW.
 */
async function quiet(): Promise<number> {
	const marked = await index()
		.prepare("SELECT marked_at FROM pulls WHERE repository_id = ? AND number = 1")
		.bind(EXAMPLE)
		.first<number | null>("marked_at");
	const at = Math.max(NOW, marked ?? 0) + SETTLE + 1;
	vi.setSystemTime(at);
	return at;
}

test("a watch of an unchanged pull request answers polls from the index with no GitHub call, as GitHub would", async () => {
	const token = await issue(ALICE, "fedora", NOW);
	const watched = await quiet();
	const first = await watch(token, new Date(NOW).toISOString());
	expect(first.source).toBe("github");
	expect(first.value.events).toEqual([]);
	const { cursor } = first.value;

	const before = github.log.length;
	for (let i = 0; i < 20; i++) {
		const poll = await watch(token, cursor);
		expect(poll.source).toBe("index");
		expect(poll.value).toEqual({ events: [], cursor, pollInterval: 0 });
	}
	expect(github.log.length).toBe(before);
	// quest's own cursor, as a wait that read GitHub directly printed it, is read from GitHub, which answers the same.
	const live = await watch(token, plain(cursor));
	expect(live.source).toBe("github");
	expect(live.value.events).toEqual([]);

	// Once the cursor's reactions are older than FRESH, they alone are read again, since no webhook reports one.
	vi.setSystemTime(watched + FRESH);
	const reread = github.log.length;
	expect((await watch(token, cursor)).source).toBe("index");
	expect(github.log.slice(reread).map((call) => `${call.path} ${call.by}`)).toEqual(["/graphql installation"]);

	// In case a webhook was lost, GitHub is read in full again after RECHECK.
	vi.setSystemTime(watched + RECHECK);
	const recheck = await watch(token, cursor);
	expect(recheck.source).toBe("github");
	expect((await watch(token, recheck.value.cursor)).source).toBe("index");
});

test("a watch reads GitHub after a webhook or a new reaction, and answers as GitHub does", async () => {
	const token = await issue(ALICE, "fedora", NOW);
	const watched = await quiet();
	const { cursor } = (await watch(token, new Date(NOW).toISOString())).value;

	// bob comments, and its webhook says so.
	const commentedAt = watched + 1000;
	vi.setSystemTime(commentedAt);
	github.setPull(EXAMPLE, {
		number: 1,
		comments: [{ body: "Looks good.", at: new Date(commentedAt).toISOString(), author: "bob" }],
	});
	await deliver("issue_comment", {
		action: "created",
		installation: { id: INSTALLATION },
		repository: { id: EXAMPLE },
		issue: { number: 1, pull_request: {} },
	});
	const commented = await watch(token, cursor);
	expect(commented.source).toBe("github");
	expect(commented.value.events.map((event) => `${event.type} ${event.actor}`)).toEqual(["commented bob"]);
	expect(commented.value.events).toEqual((await watch(token, plain(cursor))).value.events);

	// A read that began less than SETTLE after the webhook may not have seen it, so its cursor vouches for nothing.
	const settling = await watch(token, commented.value.cursor);
	expect(settling.source).toBe("github");
	expect(settling.value.events).toEqual([]);
	vi.setSystemTime(commentedAt + SETTLE + 1000);
	const settled = await watch(token, settling.value.cursor);
	expect(settled.source).toBe("github");
	expect((await watch(token, settled.value.cursor)).source).toBe("index");

	// bob reacts, which no webhook reports: the index answers from reactions younger than FRESH, then reads them again.
	const reacted = new Date(commentedAt + SETTLE + 2000).toISOString();
	vi.setSystemTime(Date.parse(reacted));
	github.setPull(EXAMPLE, { number: 1, reactions: [{ content: "THUMBS_UP", at: reacted, author: "bob" }] });
	expect((await watch(token, settled.value.cursor)).source).toBe("index");
	vi.setSystemTime(Date.parse(reacted) + FRESH);
	const reaction = await watch(token, settled.value.cursor);
	expect(reaction.source).toBe("github");
	expect(reaction.value.events.map((event) => `${event.type} ${event.actor}`)).toEqual(["reacted:thumbs_up bob"]);
	expect(reaction.value.events).toEqual((await watch(token, plain(settled.value.cursor))).value.events);
});

test("a watch the installation's reserve refuses from a cursor or point answers a later poll, not a 429", async () => {
	const token = await issue(ALICE, "fedora", NOW);
	const now = await quiet();
	const point = new Date(NOW).toISOString();
	const { cursor } = (await watch(token, point)).value;
	const reset = Math.floor(now / 1000) + 600;
	// A watch reads both of GitHub's limits.
	await inGate(INSTALLATION, (sql) => {
		for (const resource of ["core", "graphql"])
			sql.exec(
				"INSERT INTO gate_windows (resource, reset, quota, used) VALUES (?, ?, 5000, ?)",
				resource,
				reset,
				Math.ceil(5000 * (1 - RESERVE)) + 1,
			);
	});
	const before = github.log.length;
	// Cursors quest's own GitHub backend made read GitHub, so the gate refuses them as it does a point.
	for (const from of [point, plain(cursor)]) {
		const refused = await watch(token, from);
		expect(refused.source).toBe("index");
		expect(refused.value).toEqual({ events: [], cursor: from, pollInterval: 600_000 });
	}
	expect(github.log.length).toBe(before);
	// With no `from`, the push to start at is GitHub's to name.
	expect((await ask(token, "watch", { pull: PULL, from: null })).status).toBe(429);

	// A review posted meanwhile is reported by the first poll the gate admits, from the same cursor.
	const commentedAt = now + 1000;
	github.setPull(EXAMPLE, {
		number: 1,
		comments: [{ body: "Looks good.", at: new Date(commentedAt).toISOString(), author: "bob" }],
	});
	vi.setSystemTime((reset + 1) * 1000);
	const admitted = await watch(token, point);
	expect(admitted.source).toBe("github");
	expect(admitted.value.events.map((event) => `${event.type} ${event.actor}`)).toEqual(["commented bob"]);
});

test("a watch cursor the index made is one quest's GitHub backend reads as its own", async () => {
	const token = await issue(ALICE, "fedora", NOW);
	const { cursor } = (await watch(token, new Date(NOW).toISOString())).value;
	// A closed PR has no row, so GitHub answers, from the cursor as quest reads it.
	github.setPull(EXAMPLE, { number: 1, state: "closed" });
	await edited(1);
	await settle();
	const row = index().prepare("SELECT 1 FROM pulls WHERE repository_id = ? AND number = 1").bind(EXAMPLE);
	expect(await row.first()).toBeNull();
	expect((await watch(token, cursor)).source).toBe("github");
	// Another PR's cursor is refused, as GitHub's backend refuses it.
	expect((await ask(token, "watch", { pull: { ...PULL, number: 2 }, from: cursor })).status).toBe(400);
});

test("a comment on any of a repository's commits sends its watches to GitHub", async () => {
	const token = await issue(ALICE, "fedora", NOW);
	const watched = await quiet();
	const { cursor } = (await watch(token, new Date(NOW).toISOString())).value;
	expect((await watch(token, cursor)).source).toBe("index");
	// Its webhook names only the commit, which may be any of PR #1's.
	await deliver("commit_comment", {
		action: "created",
		comment: { commit_id: "9".repeat(40) },
		installation: { id: INSTALLATION },
		repository: { id: EXAMPLE },
	});
	expect((await watch(token, cursor)).source).toBe("github");
	vi.setSystemTime(watched + SETTLE + 1000);
	const read = await watch(token, cursor);
	expect((await watch(token, read.value.cursor)).source).toBe("index");
});

/** The quest branches in the indexed tree. */
const BRANCHES = ["ready", "pushed", "landed", "free"].map((name) => `quest/m0/${name}`);

/** A claim read of `branches` upstream, with the tips `quest` passes from its fetch of the upstream. */
function claimRead(tips: Map<string, string>, branches = BRANCHES): string {
	return forgeJson({ sources: { upstream: { repository: { owner: "moq-dev", repo: "example" }, tips } }, branches });
}

/** moq-dev/example's quest branches, as `quest` fetches them. */
function questTips(): Map<string, string> {
	return new Map([...(github.repos.get(EXAMPLE)?.branches ?? [])].filter(([branch]) => branch.startsWith("quest/")));
}

test("a claim read of indexed quest branches answers with no GitHub call, as GitHub would answer it", async () => {
	const token = await issue(ALICE, "fedora", NOW);
	// quest/m0/ready has PR #1; quest/m0/pushed is a claim pushed with no PR yet; quest/m0/landed is a merged PR's head.
	const repo = github.repos.get(EXAMPLE);
	if (!repo) throw new Error("missing example repository");
	repo.writers = new Set(["bob"]);
	await edited(1);
	github.repos.get(EXAMPLE)?.branches.set("quest/m0/pushed", "3".repeat(40));
	github.setPull(EXAMPLE, { number: 5, head: "quest/m0/landed", sha: "4".repeat(40), state: "closed", merged: true });
	await deliver("push", {
		ref: "refs/heads/quest/m0/pushed",
		created: true,
		deleted: false,
		installation: { id: INSTALLATION },
		repository: { id: EXAMPLE },
	});
	await settle();

	const indexed = await answer(token, "held", claimRead(questTips()));
	expect(indexed.source).toBe("index");
	expect(indexed.value.claims.map((claim) => `${claim.branch} ${claim.pull?.number ?? "-"}`)).toEqual([
		"quest/m0/pushed -",
		"quest/m0/ready 1",
	]);
	expect(indexed.value.claims.find((claim) => claim.pull?.number === 1)?.contributor).toBe("alice");
	expect(indexed.value.landed).toEqual(new Map([["quest/m0/landed", "4".repeat(40)]]));
	// A branch outside the tree sends the read to GitHub, which holds nothing more on it.
	const live = await answer(token, "held", claimRead(questTips(), [...BRANCHES, "quest/m9/elsewhere"]));
	expect(live.source).toBe("github");
	expect(indexed.value).toEqual(live.value);
	// Without tips, as from a caller that has not fetched, the index's own stand in for those GitHub reads.
	const untipped = forgeJson({
		sources: { upstream: { repository: { owner: "moq-dev", repo: "example" } } },
		branches: BRANCHES,
	});
	expect((await answer(token, "held", untipped)).value).toEqual(live.value);

	const before = github.log.length;
	for (let i = 0; i < 20; i++) expect((await answer(token, "held", claimRead(questTips()))).source).toBe("index");
	expect(github.log.length).toBe(before);

	// A tip the index did not find may be merged or not, which only GitHub says.
	const moved = new Map([...questTips(), ["quest/m0/pushed", "5".repeat(40)]]);
	expect((await answer(token, "held", claimRead(moved))).source).toBe("github");
	// A caller that has not fetched a branch holds nothing on it, as GitHub answers from that caller's tips.
	const unfetched = new Map([...questTips()].filter(([branch]) => branch !== "quest/m0/pushed"));
	const missing = await answer(token, "held", claimRead(unfetched));
	expect(missing.source).toBe("index");
	const fetched = await answer(token, "held", claimRead(unfetched, [...BRANCHES, "quest/m9/elsewhere"]));
	expect(missing.value).toEqual(fetched.value);
});

test("a claim read is answered from GitHub after a webhook until the index reads it again", async () => {
	const token = await issue(ALICE, "fedora", NOW);
	const source = async () => (await answer(token, "held", claimRead(questTips()))).source;
	expect(await source()).toBe("index");

	// A PR opens from a quest branch.
	github.setPull(EXAMPLE, { number: 6, head: "quest/m0/free" });
	await deliver("pull_request", {
		action: "opened",
		installation: { id: INSTALLATION },
		repository: { id: EXAMPLE },
		pull_request: { number: 6, base: { ref: "main" } },
	});
	expect(await source()).toBe("github");
	await settle();
	const opened = await answer(token, "held", claimRead(questTips()));
	expect(opened.source).toBe("index");
	expect(opened.value.claims.find((claim) => claim.branch === "quest/m0/free")?.pull?.number).toBe(6);

	// The claiming PR hands back: its row is read again, and with it the claim, with no claim read.
	github.setPull(EXAMPLE, { number: 1, body: "## Waiting\n\n- Maintainer: a pick\n" });
	await edited(1);
	expect(await source()).toBe("github");
	await settle();
	const handedBack = await answer(token, "held", claimRead(questTips()));
	expect(handedBack.source).toBe("index");
	const live = await answer(token, "held", claimRead(questTips(), [...BRANCHES, "quest/m9/elsewhere"]));
	expect(handedBack.value).toEqual(live.value);
	expect(live.value.claims.find((claim) => claim.branch === "quest/m0/ready")?.pull?.handedBack).toBe(true);

	// Claims read longer ago than RECHECK are read again, in case a webhook was lost.
	const read = await env.DB.prepare("SELECT claims_at FROM repositories WHERE id = ?")
		.bind(EXAMPLE)
		.first<number>("claims_at");
	vi.setSystemTime((read ?? NOW) + RECHECK);
	expect(await source()).toBe("github");
	await settle();
	expect(await source()).toBe("index");

	// The claiming PR takes its hand-back off, and that webhook is lost. A claim read since leaves its row alone, so
	// the row is read again once it is older than RECHECK.
	await edited(1);
	await settle();
	const reread = Date.now();
	github.setPull(EXAMPLE, { number: 1, body: "" });
	vi.setSystemTime(reread + RECHECK / 2);
	await deliver("push", {
		ref: "refs/heads/quest/m0/pushed",
		created: false,
		deleted: false,
		installation: { id: INSTALLATION },
		repository: { id: EXAMPLE },
	});
	await settle();
	const stale = await answer(token, "held", claimRead(questTips()));
	expect(stale.source).toBe("index");
	expect(stale.value.claims.find((claim) => claim.branch === "quest/m0/ready")?.pull?.handedBack).toBe(true);
	vi.setSystemTime(reread + RECHECK + 1000);
	expect(await source()).toBe("github");
	await settle();
	const current = await answer(token, "held", claimRead(questTips()));
	expect(current.source).toBe("index");
	expect(current.value.claims.find((claim) => claim.branch === "quest/m0/ready")?.pull?.handedBack).toBe(false);
});

const REPOSITORY = { repository: { owner: "moq-dev", repo: "example" } };
const OPEN_PULLS = "/repos/moq-dev/example/pulls?state=open&per_page=100";
const HOUR = 60 * 60 * 1000;

/** The requests to GitHub since `from` in the log, as `method path status`. */
const since = (from: number) => github.log.slice(from).map((call) => `${call.method} ${call.path} ${call.status}`);

/** What `person`'s reads were charged this hour on the installation, null for nothing. */
const charged = (person: number) =>
	inGate(
		INSTALLATION,
		(sql) =>
			sql
				.exec<{ points: number | null }>(
					"SELECT SUM(points) AS points FROM gate_spend WHERE github_id = ? AND hour = ?",
					person,
					Math.floor(Date.now() / HOUR),
				)
				.toArray()[0]?.points ?? null,
	);

test("identical reads share one GitHub request at once, and its answer until a webhook touches it or it ages", async () => {
	const alice = await issue(ALICE, "fedora", NOW);
	const bob = await issue(BOB, "laptop", NOW);
	const before = github.log.length;
	const [first, second] = await Promise.all([answer(alice, "pulls", REPOSITORY), answer(bob, "pulls", REPOSITORY)]);
	expect(second.value).toEqual(first.value);
	expect(since(before)).toEqual([`GET ${OPEN_PULLS} 200`]);
	// Charged to whichever sent it.
	expect(((await charged(ALICE)) ?? 0) + ((await charged(BOB)) ?? 0)).toBe(1);

	// Served again with no request, and as old as when it was read.
	vi.setSystemTime(NOW + FRESH / 2);
	const kept = await answer(alice, "pulls", REPOSITORY);
	expect(kept.value).toEqual(first.value);
	expect(kept.asOf).toBe(new Date(NOW).toISOString());
	expect(since(before)).toHaveLength(1);

	// A webhook touched the repository's pull requests: revalidated by its ETag, which costs no one anything.
	await edited(1);
	const spent = (await charged(ALICE)) ?? 0;
	const revalidated = await answer(alice, "pulls", REPOSITORY);
	expect(revalidated.value).toEqual(first.value);
	expect(revalidated.asOf).toBeNull();
	expect(since(before).slice(1)).toEqual([`GET ${OPEN_PULLS} 304`]);
	expect((await charged(ALICE)) ?? 0).toBe(spent);

	// Kept no longer than FRESH after it was read whole.
	vi.setSystemTime(NOW + FRESH);
	await answer(alice, "pulls", REPOSITORY);
	expect(since(before).slice(2)).toEqual([`GET ${OPEN_PULLS} 200`]);
	expect(await charged(ALICE)).toBe(spent + 1);
});

test("a shared GraphQL answer about one pull request is read again only after a webhook for that pull request", async () => {
	github.setPull(EXAMPLE, { number: 2 });
	const token = await issue(ALICE, "fedora", NOW);
	const before = github.log.length;
	const first = await answer(token, "view", { pull: PULL });
	const read = github.log.length;
	expect(read).toBeGreaterThan(before);
	expect(since(before).every((call) => call === "POST /graphql 200")).toBe(true);

	expect((await answer(token, "view", { pull: PULL })).value).toEqual(first.value);
	expect(github.log.length).toBe(read);
	await edited(2);
	await answer(token, "view", { pull: PULL });
	expect(github.log.length).toBe(read);
	await edited(1);
	expect((await answer(token, "view", { pull: PULL })).value).toEqual(first.value);
	expect(github.log.length - read).toBe(read - before);

	// A check on a commit no pull request is indexed at, as one just pushed, may be on any of them.
	const checked = github.log.length;
	await deliver("check_run", {
		action: "completed",
		check_run: { head_sha: "f".repeat(40) },
		installation: { id: INSTALLATION },
		repository: { id: EXAMPLE },
	});
	await answer(token, "view", { pull: PULL });
	expect(since(checked).filter((call) => call === "POST /graphql 200")).toHaveLength(read - before);

	// A push to any branch may change whether a pull request on it merges, whatever the index holds of its base.
	const pushed = github.log.length;
	await deliver("push", {
		ref: "refs/heads/elsewhere",
		created: false,
		deleted: false,
		installation: { id: INSTALLATION },
		repository: { id: EXAMPLE },
	});
	await answer(token, "view", { pull: PULL });
	expect(since(pushed).filter((call) => call === "POST /graphql 200")).toHaveLength(read - before);
});

test("below the installation's reserve a person's read is refused, while a webhook's read still runs", async () => {
	const token = await issue(ALICE, "fedora", NOW);
	const reset = Math.floor(NOW / 1000) + 600;
	const quota = 5000;
	// As the installation's latest response reported it.
	await inGate(INSTALLATION, (sql) =>
		sql.exec(
			"INSERT INTO gate_windows (resource, reset, quota, used) VALUES ('core', ?, ?, ?)",
			reset,
			quota,
			Math.ceil(quota * (1 - RESERVE)) + 1,
		),
	);
	const before = github.log.length;
	const refused = await ask(token, "pulls", REPOSITORY);
	expect(refused.status).toBe(429);
	expect(refused.headers.get("Retry-After")).toBe("600");
	expect(github.log.length).toBe(before);
	expect(await charged(ALICE)).toBeNull();

	github.setPull(EXAMPLE, { number: 1, draft: false, head: "quest/m0/ready" });
	await edited(1);
	await settle();
	expect(github.log.length).toBeGreaterThan(before);
	expect((await answer(token, "status", { pull: PULL })).value.draft).toBe(false);

	// Once the window resets, people are served again.
	vi.setSystemTime((reset + 1) * 1000);
	expect((await ask(token, "pulls", REPOSITORY)).status).toBe(200);
});

test("a writers read names each model's share of a pull request's writing sessions, for anyone who reads it", async () => {
	const iso = (ms: number) => new Date(ms).toISOString();
	const session = (id: string, role: string, model: string, cost: number, routing: unknown = null) => ({
		harness: "claude",
		session: id,
		parent: null,
		repository: "moq-dev/example",
		branch: null,
		quest: null,
		pulls: [1],
		role,
		models: [{ model, effort: "high", input: 1, cacheWrite: 0, cacheRead: 0, output: 1, cost, complete: true }],
		cost,
		complete: true,
		start: iso(NOW - 60_000),
		end: iso(NOW),
		waits: [],

		gated: null,
		shell: null,
		routing,
	});
	const sent = await SELF.fetch(`${ORIGIN}/records`, {
		method: "POST",
		body: JSON.stringify({
			records: [
				session("a", "implementing", "claude-sonnet-5-5", 3, {
					size: "S",
					picked: { harness: "claude", model: "claude-sonnet-5-5", effort: "high" },
					arm: "B",
					cohort: "m-writer-effort",
					passed: [],
				}),
				session("b", "iterating", "claude-opus-5-5", 1),
				// A review writes nothing.
				session("c", "reviewing", "claude-opus-5-5", 5),
			],
			breakages: [],
		}),
		headers: { Authorization: `Bearer ${await issue(ALICE, "laptop", NOW)}` },
	});
	expect(sent.status).toBe(200);

	// Bob, a member of moq-dev, reads it too, though Alice's sessions wrote it.
	await new Browser().signIn(github, "bob");
	const bob = await issue(BOB, "laptop", NOW);
	const read = await ask(bob, "writers", { pull: PULL });
	expect(read.status).toBe(200);
	expect(read.headers.get("Quest-Read")).toBe("index");
	expect(parseForgeAnswer("writers", await read.json())).toEqual({
		value: [
			{ harness: "claude", model: "claude-sonnet-5-5", effort: "high", arm: "B", cost: 3, complete: true },
			{ harness: "claude", model: "claude-opus-5-5", effort: "high", arm: null, cost: 1, complete: true },
		],
		asOf: null,
	});
	// A PR no session wrote names no one.
	expect(await (await ask(bob, "writers", { pull: { ...PULL, number: 2 } })).json()).toEqual({ value: [], asOf: null });
	// One Bob cannot read is refused, as are a malformed ask and one with no token issued here.
	expect((await ask(bob, "writers", { pull: { ...PULL, repo: "other" } })).status).toBe(404);
	expect((await ask(bob, "writers", { pull: PULL, extra: 1 })).status).toBe(400);
	expect((await ask("not-a-token", "writers", { pull: PULL })).status).toBe(401);
});

/** A posted review run on pull `number` of the example repository, `findings` raised by its one seat. */
function reviewRun(number: number, findings: unknown[] = [], reason = "posted") {
	const repo = github.repos.get(EXAMPLE);
	if (repo === undefined) throw new Error("the fake GitHub has no example repository");
	return {
		repository: "moq-dev/example",
		number,
		head: String(number).repeat(40).slice(0, 40),
		base: { ref: "main", sha: repo.commit },
		risk: { tier: "medium", reason, classified: "medium", classifier: null, riskFile: null },
		outcome: findings.length > 0 ? "findings open" : "passed",
		rounds: [
			{
				harness: "codex",
				model: "gpt-6.1-sol",
				effort: "high",
				seat: "pick",
				session: `s${number}`,
				round: 1,
				score: 7,
				rationale: "Lands.",
				findings,
			},
		],
		level: "M",
	};
}

/** Posts `runs` and `outcomes` as `token`'s `quest review` does, a millisecond on so each post sorts after the last. */
async function postReviews(token: string, runs: unknown[], outcomes: unknown[] = []): Promise<void> {
	vi.setSystemTime(Date.now() + 1);
	const res = await SELF.fetch(`${ORIGIN}/reviews`, {
		method: "POST",
		headers: { Authorization: `Bearer ${token}` },
		body: JSON.stringify({ runs, outcomes }),
	});
	expect(res.status, await res.clone().text()).toBe(200);
}

const WINDOW = { owner: "moq-dev", repo: "example" };

test("a reviews read pages a window's posted runs and settled outcomes by PR, leaving out PRs outside it", async () => {
	const token = await issue(ALICE, "fedora", NOW);
	const nit = { path: "a", start: 1, end: 1, severity: "low", title: "Nit", body: "Rename it." };
	const open = reviewRun(1, [nit, { ...nit, title: "Other" }]);
	await postReviews(token, [open]);
	const fixed = { repository: "moq-dev/example", number: 1, harness: "codex", session: "s1", round: 1 };
	await postReviews(token, [], [{ ...fixed, finding: 2, outcome: "fixed", reason: "Fixed in the next push." }]);
	const passed = { ...reviewRun(1), rounds: [{ ...reviewRun(1).rounds[0], round: 2 }] };
	await postReviews(token, [passed]);
	// Each run past half a page, so no two share one.
	const big = (number: number) => reviewRun(number, [], "x".repeat(PAGE / 2));
	for (const number of [2, 3, 4]) await postReviews(token, [big(number)]);
	// Outside the window.
	await postReviews(token, [reviewRun(5)]);

	const read = (numbers: number[], cursor: string | null) =>
		answer(token, "reviews", { repository: WINDOW, numbers, cursor });
	const window = [6, 4, 3, 2, 1];
	const first = await read(window, null);
	expect(first.source).toBe("index");
	expect(first.value.pulls.map((p) => p.number)).toEqual([1, 2]);
	// Each run reads back as posted, in the order posted, beside the outcome its finding now holds.
	expect(first.value.pulls[0]).toEqual({
		number: 1,
		runs: [open, passed],
		outcomes: [{ ...fixed, finding: 2, outcome: "fixed", reason: "Fixed in the next push." }],
	});
	expect(first.value.next).not.toBeNull();
	const second = await read(window, first.value.next);
	expect(second.value.pulls.map((p) => p.number)).toEqual([3]);
	const third = await read(window, second.value.next);
	expect(third.value).toEqual({ pulls: [{ number: 4, runs: [big(4)], outcomes: [] }], next: null });
	expect((await read([5], null)).value.pulls.map((p) => p.number)).toEqual([5]);
	expect((await read([7], null)).value).toEqual({ pulls: [], next: null });
});

test("a carried copy and its fix both read as settled beside a truly open finding", async () => {
	const token = await issue(ALICE, "fedora", NOW);
	const finding = { path: "a", start: 1, end: 1, severity: "high", title: "Off by one" };
	const first = reviewRun(1, [finding]);
	const second = {
		...first,
		rounds: [{ ...first.rounds[0], round: 2, findings: [finding, { ...finding, title: "New" }] }],
	};
	const third = {
		...first,
		rounds: [{ ...first.rounds[0], round: 3, findings: [{ ...finding, title: "Still open" }] }],
	};
	const key = { repository: first.repository, number: 1, harness: "codex", session: "s1", finding: 1 };
	const carried = { ...key, round: 1, outcome: "superseded", reason: "Carried to round 2." };
	const fixed = { ...key, round: 2, outcome: "fixed", reason: "Fixed in round 3." };
	const stillOpen = { ...carried, round: 2, finding: 2, reason: "Carried to round 3." };
	await postReviews(token, [first]);
	await postReviews(token, [second], [carried]);
	await postReviews(token, [third], [fixed, stillOpen]);
	const { value } = await answer(token, "reviews", { repository: WINDOW, numbers: [1], cursor: null });
	expect(value.pulls).toEqual([{ number: 1, runs: [first, second, third], outcomes: [carried, fixed, stillOpen] }]);
});

test("a newer ordered session replaces its sender's open findings in that seat, whatever arrives first", async () => {
	const token = await issue(ALICE, "fedora", NOW);
	const otherHost = await issue(ALICE, "other-host", NOW);
	const bob = await issue(BOB, "other-reviewer", NOW);
	const finding = { path: "a", start: 1, end: 1, severity: "medium", title: "Off by one" };
	const first = reviewRun(1, [finding, { ...finding, title: "Already fixed" }]);
	github.orders.set(first.head, [
		{ id: 300, creator: ALICE },
		{ id: 250, creator: ALICE },
		{ id: 200, creator: ALICE },
		{ id: 150, creator: BOB },
		{ id: 120, creator: ALICE },
		{ id: 100, creator: ALICE },
	]);
	const pick = first.rounds[0];
	const second = { ...pick, session: "second", seat: "second", findings: [finding] };
	const key = { repository: first.repository, number: 1, harness: pick.harness, session: pick.session, round: 1 };
	const fixed = { ...key, finding: 2, outcome: "fixed", reason: "Fixed before the reset." };
	await postReviews(token, [{ ...first, rounds: [pick, second], order: 100 }, reviewRun(2, [finding])]);
	await postReviews(token, [], [fixed]);
	// Another person's session replaces none of Alice's.
	await postReviews(bob, [{ ...first, rounds: [{ ...pick, session: "bob", findings: [finding] }], order: 150 }]);
	// A run with no order replaces nothing, so only its explicit outcomes settle anything.
	await postReviews(otherHost, [{ ...first, rounds: [{ ...pick, session: "unordered", findings: [finding] }] }]);
	const fresh = { ...first, rounds: [{ ...pick, session: "fresh", findings: [finding] }], order: 200 };
	await postReviews(otherHost, [fresh]);
	// A retry repeats the round's identity and order, so it replaces nothing more.
	await postReviews(otherHost, [fresh]);
	// A delayed upload of an older session finds the seat already held, so its own findings are replaced.
	await postReviews(token, [{ ...first, rounds: [{ ...pick, session: "late", findings: [finding] }], order: 120 }]);
	// A repeat of the oldest round under a later status keeps its first order, so it replaces nothing newer.
	await postReviews(token, [{ ...first, rounds: [pick], order: 300 }]);
	// A stale carry-forward response cannot erase a known fix.
	await postReviews(token, [], [{ ...fixed, outcome: "superseded", reason: "An older checkout carried it." }]);
	const replaced = "A newer review session replaced this seat's round.";
	const held = "A newer review session already holds this seat.";
	const { value } = await answer(token, "reviews", { repository: WINDOW, numbers: [1, 2], cursor: null });
	expect(value.pulls.map(({ outcomes }) => outcomes)).toEqual([
		[
			{ ...key, session: "late", finding: 1, outcome: "superseded", reason: held },
			{ ...key, finding: 1, outcome: "superseded", reason: replaced },
			fixed,
		],
		[],
	]);
	// The fresh session's later round of another session in its seat replaces it in turn; an explicit fix outranks that
	// supersession whichever the log holds first.
	const freshFix = { ...key, session: "fresh", finding: 1, outcome: "fixed", reason: "Fixed later." };
	// An acceptance gives an unordered round no order, so it never holds the seat against a newer session.
	const unordered = { ...first, rounds: [{ ...pick, session: "unordered", findings: [finding] }] };
	await postReviews(
		otherHost,
		[{ ...unordered, outcome: "findings accepted", order: 300 }],
		[{ ...key, session: "unordered", finding: 1, outcome: "deferred", reason: "Accepted." }],
	);
	await postReviews(otherHost, [
		{ ...first, rounds: [{ ...pick, session: "newest", findings: [finding] }], order: 250 },
	]);
	await postReviews(otherHost, [], [freshFix]);
	const after = await answer(token, "reviews", { repository: WINDOW, numbers: [1], cursor: null });
	expect(after.value.pulls[0].outcomes).toContainEqual(freshFix);
	expect(after.value.pulls[0].outcomes).not.toContainEqual(expect.objectContaining({ session: "newest" }));
});

test("a review run's order must be a quest review status its sender set on the head", async () => {
	const token = await issue(ALICE, "fedora", NOW);
	const run = reviewRun(1);
	github.orders.set(run.head, [
		{ id: 7, creator: BOB },
		{ id: 8, creator: ALICE, context: "ci" },
	]);
	for (const order of [7, 8]) {
		vi.setSystemTime(Date.now() + 1);
		const res = await SELF.fetch(`${ORIGIN}/reviews`, {
			method: "POST",
			headers: { Authorization: `Bearer ${token}` },
			body: JSON.stringify({ runs: [{ ...run, order }], outcomes: [] }),
		});
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ error: expect.stringContaining(`Status ${order} is not`) });
	}
});

test("an ordered review upload can be resent once GitHub lists its status", async () => {
	const token = await issue(ALICE, "fedora", NOW);
	const run = { ...reviewRun(1), order: 1 };
	// A full first page cannot establish whether the requested status is visible.
	const newer = Array.from({ length: 100 }, (_, i) => ({ id: 101 - i, creator: ALICE, context: "ci" }));
	github.orders.set(run.head, newer);
	const send = () =>
		SELF.fetch(`${ORIGIN}/reviews`, {
			method: "POST",
			headers: { Authorization: `Bearer ${token}` },
			body: JSON.stringify({ runs: [run], outcomes: [] }),
		});
	const window = { repository: WINDOW, numbers: [1], cursor: null };
	const pending = await send();
	expect(pending.status).toBe(503);
	expect(pending.headers.get("Retry-After")).toBe(String(auth.ACCESS_RETRY / 1000));
	expect((await answer(token, "reviews", window)).value.pulls).toEqual([]);

	vi.setSystemTime(Date.now() + auth.ACCESS_RETRY);
	github.orders.set(run.head, [...newer, { id: run.order, creator: ALICE }]);
	const stored = await send();
	expect(stored.status, await stored.clone().text()).toBe(200);
	expect((await answer(token, "reviews", window)).value.pulls).toEqual([{ number: 1, runs: [run], outcomes: [] }]);
});

test("a reviews read is refused when malformed, unauthenticated, or of a repository its person cannot read", async () => {
	const token = await issue(ALICE, "fedora", NOW);
	const ok = { repository: WINDOW, numbers: [1], cursor: null };
	for (const request of [
		{ ...ok, numbers: [] },
		{ ...ok, numbers: [1, 1] },
		{ ...ok, numbers: [0] },
		{ ...ok, numbers: Array.from({ length: 501 }, (_, i) => i + 1) },
		{ ...ok, cursor: "x" },
		{ ...ok, extra: 1 },
	])
		expect((await ask(token, "reviews", request)).status, JSON.stringify(request).slice(0, 80)).toBe(400);
	expect((await ask("not-a-token", "reviews", ok)).status).toBe(401);
	const bob = await issue(BOB, "laptop", NOW);
	expect((await ask(bob, "reviews", { ...ok, repository: { owner: "moq-dev", repo: "other" } })).status).toBe(404);
});

test("a repository's first derivation rebuilds runs an older Worker replayed in part before any read", async () => {
	const token = await issue(ALICE, "fedora", NOW);
	const run = reviewRun(1);
	await postReviews(token, [run]);
	// The posts replayed here by a Worker from before runs were kept whole, whose views no read had derived yet.
	await index().prepare("UPDATE review_records SET run = NULL").run();
	const object = env.REPOSITORY.get(env.REPOSITORY.idFromName(String(EXAMPLE)));
	await runInDurableObject(object, (_, state) => state.storage.delete("raw:derived"));
	const request = { repository: WINDOW, numbers: [1], cursor: null };
	expect((await answer(token, "reviews", request)).value.pulls).toEqual([{ number: 1, runs: [run], outcomes: [] }]);
});

test("a reviews read whose first derivation R2 fails to serve is retried shortly, not failed", async () => {
	const token = await issue(ALICE, "fedora", NOW);
	const run = reviewRun(1);
	await postReviews(token, [run]);
	const object = env.REPOSITORY.get(env.REPOSITORY.idFromName(String(EXAMPLE)));
	await runInDurableObject(object, (_, state) => state.storage.delete("raw:derived"));
	const get = env.RAW.get.bind(env.RAW);
	const unserved = vi.spyOn(env.RAW, "get").mockImplementation(async (key, options) => {
		const found = await get(key, options);
		const down = () => Promise.reject(new Error("R2 is down"));
		return found && Object.assign(found, { text: down, json: down });
	});
	const request = { repository: WINDOW, numbers: [1], cursor: null };
	const refused = await ask(token, "reviews", request);
	unserved.mockRestore();
	expect(refused.status).toBe(503);
	expect(refused.headers.get("Retry-After")).toBe("60");
	expect((await answer(token, "reviews", request)).value.pulls).toEqual([{ number: 1, runs: [run], outcomes: [] }]);
});

test("a reviews read refuses a window holding a run no rebuild kept whole, until a changed derivation rebuilds it", async () => {
	const token = await issue(ALICE, "fedora", NOW);
	const run = reviewRun(1);
	await postReviews(token, [run]);
	// As a Worker from before runs were kept whole derived it.
	await index().prepare("UPDATE review_records SET run = NULL").run();
	const request = { repository: WINDOW, numbers: [2, 1], cursor: null };
	const refused = await ask(token, "reviews", request);
	expect(refused.status).toBe(503);
	expect(refused.headers.get("Retry-After")).toBe("900");
	expect(await refused.text()).toContain("#1");
	// A window without it is served.
	expect((await answer(token, "reviews", { ...request, numbers: [2] })).value).toEqual({ pulls: [], next: null });

	// The deploy of a changed derivation: the object derived under another, and its first read rebuilds its views of the
	// posts log, recording that it holds every run whole. One whose rebuild failed lately serves the old views until it
	// is due again.
	const object = env.REPOSITORY.get(env.REPOSITORY.idFromName(String(EXAMPLE)));
	await runInDurableObject(object, (_, state) =>
		state.storage.put({
			"raw:derived": true,
			"raw:rederive-failed": { derivation: DERIVATION, at: Date.now() },
		}),
	);
	expect((await ask(token, "reviews", request)).status).toBe(503);
	vi.setSystemTime(Date.now() + RETRY);
	expect((await answer(token, "reviews", request)).value.pulls).toEqual([{ number: 1, runs: [run], outcomes: [] }]);
	const derived = () =>
		env.DB.prepare("SELECT derivation, unkept, error FROM posts_derived WHERE repository_id = ?").bind(EXAMPLE).first();
	expect(await derived()).toEqual({ derivation: DERIVATION, unkept: 0, error: null });
	expect(await runInDurableObject(object, (_, state) => state.storage.get("raw:rederive-failed"))).toBeUndefined();
	// The deploy's check passes until an object records a run it holds in part.
	expect((await env.DB.prepare(UNKEPT).all()).results).toEqual([]);
	await env.DB.prepare("UPDATE posts_derived SET unkept = 1 WHERE repository_id = ?").bind(EXAMPLE).run();
	expect((await env.DB.prepare(UNKEPT).all()).results).toEqual([
		{ repository_id: EXAMPLE, derivation: DERIVATION, unkept: 1, error: null },
	]);
	// An admin's rebuild records again how the views hold the runs.
	await object.rebuild(EXAMPLE);
	expect(await derived()).toEqual({ derivation: DERIVATION, unkept: 0, error: null });
	// An older report landing after it, such as a read's owed failure, leaves the newer one in place.
	await env.DB.prepare(RECORD).bind(EXAMPLE, "old", 1, "failed", 0).run();
	expect(await derived()).toEqual({ derivation: DERIVATION, unkept: 0, error: null });
});
