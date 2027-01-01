// `quest-land --dependabot` against a fake of the GitHub records it reads: PRs, their timelines, and branch pushes.
import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "@kixel-ai/quest-cli/test/fixture";
import type { Finding } from "@kixel-ai/quest-core/rules";
import type { GitHubDependencies } from "@kixel-ai/quest-github/client";
import { pin } from "@kixel-ai/quest-github/land";
import type { BotRules } from "../src/bot";
import { DEPENDABOT_STATE, Dependabot, REFUSAL_TTL } from "../src/land-dependabot";

const REPOSITORY = { owner: "upstream", repo: "project" };
const [A, B, C] = ["a", "b", "c"].map((digit) => digit.repeat(40)) as [string, string, string];
const MINUTE = 60_000;
const START = Date.parse("2026-12-01T12:00:00Z");
/** The defaults: nothing denied, and nothing held allowed. */
const RULES: BotRules = { deny: [], allow: [], allowMajor: false };

interface Pull {
	number: number;
	head: string;
	base: string;
	author: string;
	draft: boolean;
	state: "OPEN" | "CLOSED" | "MERGED";
	files: string[];
	/** Who made its last commit. */
	committer: string;
	/** How big a bump that commit says it makes. */
	bump: string;
	labels: string[];
	updated: number;
	armed?: { at: number; body: string };
	queued?: number;
	/** When each request to land it was made. */
	picks: { at: number; by: string; queued?: true }[];
	reviewDecision?: string;
	pushes: { sha: string; at: number }[];
	/** The conclusion of each head's one check; it is still running when absent. */
	checks: Record<string, "SUCCESS" | "FAILURE">;
	/** A maintainer's `quest review` passed its head. */
	reviewed?: boolean;
}

/** One base's GitHub, on GitHub's merge queue or the watcher's own. */
class Fake {
	now = START;
	pulls: Pull[] = [];
	readonly mutations: string[] = [];
	readonly requests: string[] = [];
	findings: Finding[] = [];
	/** Called as each request arrives, with its path or GraphQL operation. */
	before: (request: string) => void = () => {};
	/** Rules beyond the queue's own. */
	extra: object[] = [];
	/** GitHub's refusal of a landing request, if it refuses. */
	refuse?: string;
	/** The base's `quest.toml`. */
	manifest?: string;
	/** Unresolved review threads on each PR. */
	threads = 0;

	constructor(readonly mode: "github" | "own") {}

	open(change: Partial<Pull> = {}): Pull {
		const pull: Pull = {
			number: this.pulls.length + 1,
			head: A,
			base: "main",
			author: "dependabot[bot]",
			draft: false,
			state: "OPEN",
			files: ["Cargo.toml"],
			bump: "minor",
			committer: "dependabot[bot]",
			labels: [],
			updated: this.now,
			picks: [],
			pushes: [{ sha: A, at: this.now - MINUTE }],
			checks: {},
			...change,
		};
		this.pulls.push(pull);
		return pull;
	}

	/** A push, across which GitHub keeps auto-merge. */
	push(pull: Pull, head: string, change: Partial<Pull> = {}): void {
		this.now += MINUTE;
		Object.assign(pull, { head, updated: this.now, queued: undefined, ...change });
		pull.pushes.push({ sha: head, at: this.now });
		this.now += MINUTE;
	}

	/** A request on the current head, a person's by default. */
	pick(pull: Pull, by = "maintainer"): void {
		this.now += MINUTE;
		this.arm(pull, this.mode === "own" ? pin(pull.head) : "", by);
	}

	/** An entry in GitHub's queue, which it makes of an armed PR in the name of whoever armed it. */
	enqueue(pull: Pull, by: string): void {
		this.now += MINUTE;
		pull.queued = this.now;
		pull.armed = undefined;
		pull.picks.push({ at: this.now, by, queued: true });
	}

	private arm(pull: Pull, body: string, by: string): void {
		pull.armed = { at: this.now, body };
		pull.picks.push({ at: this.now, by });
		pull.updated = this.now;
	}

	get deps(): GitHubDependencies {
		return {
			token: "fake",
			quota: "wait",
			now: () => this.now,
			sleep: async () => {},
			warn: () => {},
			fetch: (async (input, init) => {
				const url = new URL(String(input));
				if (url.pathname !== "/graphql") {
					this.requests.push(url.pathname);
					this.before(url.pathname);
					return this.rest(url);
				}
				const { query, variables } = JSON.parse(String(init?.body));
				const name = /^\s*mutation[^{]*\{\s*(\w+)/.exec(query)?.[1] ?? /query (\w+)/.exec(query)?.[1] ?? query;
				this.requests.push(name);
				this.before(name);
				return Response.json(this.graphql(name, query, variables));
			}) as typeof fetch,
		};
	}

	private rest(url: URL): Response {
		const tail = url.pathname.replace("/repos/upstream/project", "");
		if (tail === "") return Response.json({ id: 1, full_name: "upstream/project", default_branch: "main" });
		if (tail === "/branches/main") return Response.json({ protected: true, protection: { enabled: false } });
		if (tail === "/rules/branches/main")
			return Response.json([
				this.mode === "github"
					? { type: "merge_queue" }
					: {
							type: "required_status_checks",
							parameters: { required_status_checks: [{ context: "quest land" }] },
						},
				...this.extra,
			]);
		if (tail.startsWith("/collaborators/maintainer/"))
			return Response.json({ permission: "admin", role_name: "admin" });
		if (tail.startsWith("/collaborators/")) return Response.json({ permission: "none", role_name: "none" });
		if (tail === "/pulls")
			return Response.json(
				this.pulls
					.filter((pull) => pull.state === "OPEN" && pull.base === url.searchParams.get("base"))
					.map((pull) => this.row(pull)),
			);
		if (tail === "/activity") {
			const pull = this.pulls.find(
				(each) => `topic-${each.number}` === url.searchParams.get("ref")?.replace("refs/heads/", ""),
			)!;
			return Response.json(
				[...pull.pushes].reverse().map(({ sha, at }, index, { length }) => ({
					activity_type: index === length - 1 ? "branch_creation" : "force_push",
					before: [...pull.pushes].reverse()[index + 1]?.sha ?? "0".repeat(40),
					after: sha,
					actor: { login: pull.author, type: "Bot" },
					timestamp: new Date(at).toISOString(),
				})),
			);
		}
		if (tail.startsWith("/compare/")) {
			const pull = this.pulls.find(
				({ head, pushes }) => tail.endsWith(head) || pushes.some(({ sha }) => tail.endsWith(sha)),
			)!;
			return Response.json({
				status: "ahead",
				merge_base_commit: { sha: C },
				files: pull.files.map((filename) => ({ filename, status: "modified" })),
			});
		}
		const [, number, part] = /^\/pulls\/(\d+)(?:\/(\w+))?$/.exec(tail) ?? [];
		const pull = this.pulls.find((each) => each.number === Number(number));
		if (!pull) return Response.json({ message: `Not Found: ${tail}` }, { status: 404 });
		if (part === "files") return Response.json(pull.files.map((filename) => ({ filename })));
		if (part === "commits")
			return Response.json([
				{
					sha: pull.head,
					author: { login: pull.committer },
					committer: { login: "web-flow" },
					commit: {
						message: `bump a\n\n---\nupdated-dependencies:\n- dependency-name: a\n  update-type: version-update:semver-${pull.bump}\n...\n`,
						verification: { verified: true },
					},
				},
			]);
		return Response.json(this.row(pull));
	}

	private row(pull: Pull) {
		const repo = { id: 1, full_name: "upstream/project", default_branch: "main" };
		return {
			number: pull.number,
			node_id: `PR_${pull.number}`,
			state: pull.state === "OPEN" ? "open" : "closed",
			merged: pull.state === "MERGED",
			draft: pull.draft,
			body: "",
			user: { login: pull.author, type: "Bot" },
			author_association: "NONE",
			head: { sha: pull.head, ref: `topic-${pull.number}`, repo },
			base: { ref: pull.base, repo },
			auto_merge: pull.armed ? { merge_method: "squash" } : null,
			updated_at: new Date(pull.updated).toISOString(),
			changed_files: pull.files.length,
			commits: 1,
		};
	}

	private graphql(name: string, query: string, variables: Record<string, unknown>): object {
		const pull = this.pulls.find((each) => `PR_${each.number}` === variables.id || each.number === variables.number)!;
		const empty = { pageInfo: { hasNextPage: false, hasPreviousPage: false, endCursor: null }, nodes: [] };
		const entry = () => (pull.queued ? { id: "MQE", state: "QUEUED", pullRequest: { headRefOid: pull.head } } : null);
		const live = () => ({
			number: pull.number,
			id: `PR_${pull.number}`,
			url: `https://github.com/upstream/project/pull/${pull.number}`,
			title: "bump a",
			body: "",
			isDraft: pull.draft,
			author: { __typename: "Bot", login: "dependabot" },
			baseRepository: { databaseId: 1 },
			state: pull.state,
			merged: pull.state === "MERGED",
			updatedAt: new Date(pull.updated).toISOString(),
			baseRefName: pull.base,
			baseRefOid: C,
			headRefName: `topic-${pull.number}`,
			headRefOid: pull.head,
			headRepository: { nameWithOwner: "upstream/project" },
			mergeStateStatus: pull.checks[pull.head] === "SUCCESS" ? "CLEAN" : "BLOCKED",
			reviewDecision: pull.reviewDecision ?? null,
			isMergeQueueEnabled: this.mode === "github",
			isInMergeQueue: pull.queued !== undefined,
			mergeQueueEntry: entry(),
			autoMergeRequest: pull.armed
				? { enabledAt: new Date(pull.armed.at).toISOString(), commitBody: pull.armed.body }
				: null,
			labels: { nodes: pull.labels.map((label) => ({ name: label })) },
			timelineItems: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] },
			claim: { nodes: [] },
			picks: {
				pageInfo: { hasPreviousPage: false },
				nodes: pull.picks.map(({ at, by, queued }) => ({
					__typename: queued ? "AddedToMergeQueueEvent" : "AutoMergeEnabledEvent",
					createdAt: new Date(at).toISOString(),
					actor: { login: by },
				})),
			},
		});
		const changed = () => ({
			data: { [name]: { mergeQueueEntry: entry(), pullRequest: live(), clientMutationId: null } },
		});
		switch (name) {
			case "HoldOwnership":
				return {
					data: { repository: { id: "R", databaseId: 1, active: null, awaitingPick: null, pullRequest: live() } },
				};
			case "FileTexts":
				return {
					data: {
						repository: { f0: this.manifest === undefined ? null : { text: this.manifest, isTruncated: false } },
					},
				};
			case "DependabotPicks":
			case "LandingState":
				return { data: { viewer: { login: "gate[bot]" }, node: live() } };
			case "ReviewStatuses": {
				const context = {
					state: "SUCCESS",
					description: "Review: passed, asks none",
					targetUrl: `https://github.com/upstream/project/compare/${C}...${pull.head}`,
					createdAt: new Date(START).toISOString(),
					creator: { __typename: "User", login: "maintainer" },
				};
				const nodes = pull.reviewed ? [{ commit: { oid: pull.head, status: { context } } }] : [];
				return { data: { repository: { pullRequest: { commits: { ...empty, nodes } } } } };
			}
			case "disablePullRequestAutoMerge":
				if (!pull.armed) return { errors: [{ type: "UNPROCESSABLE", message: "auto-merge is not enabled" }] };
				pull.armed = undefined;
				this.mutations.push(`disarm ${pull.number}`);
				return changed();
			case "dequeuePullRequest":
				pull.queued = undefined;
				this.mutations.push(`dequeue ${pull.number}`);
				return changed();
			case "enablePullRequestAutoMerge":
			case "enqueuePullRequest":
				expect(variables.sha).toBe(pull.head);
				if (this.refuse) return { errors: [{ type: "UNPROCESSABLE", message: this.refuse }] };
				this.mutations.push(`${name === "enqueuePullRequest" ? "enqueue" : "arm"} ${pull.number} ${pull.head[0]}`);
				if (name === "enqueuePullRequest") {
					pull.queued = this.now;
					pull.picks.push({ at: this.now, by: "gate", queued: true });
				} else this.arm(pull, typeof variables.body === "string" ? variables.body : "", "gate");
				return changed();
		}
		if (query.includes("reviewThreads(first: 100, after: $after)")) {
			const nodes = Array.from({ length: this.threads }, () => ({ isResolved: false }));
			return { data: { node: { reviewThreads: { ...empty, nodes } } } };
		}
		const [, number] = /\bp(\d+): pullRequest\(/.exec(query) ?? [];
		if (number) {
			const { head } = this.pulls.find((each) => each.number === Number(number))!;
			const commits = { nodes: [{ commit: { oid: head, committedDate: new Date(START).toISOString() } }] };
			const activity = { headRefOid: head, commits, reviews: empty, reviewThreads: empty, comments: empty };
			return { data: { repository: { [`p${number}`]: activity } } };
		}
		if (query.includes("statusCheckRollup")) {
			const conclusion = this.pulls.map((each) => each.checks[String(variables.oid)]).find(Boolean);
			const run = {
				__typename: "CheckRun",
				databaseId: 1,
				name: "test",
				status: conclusion ? "COMPLETED" : "IN_PROGRESS",
				conclusion: conclusion ?? null,
				completedAt: conclusion ? new Date(START).toISOString() : null,
				detailsUrl: "https://ci.test/1",
				checkSuite: { databaseId: 1, status: "COMPLETED", app: { databaseId: 1 }, workflowRun: null },
			};
			return { data: { repository: { object: { statusCheckRollup: { contexts: { ...empty, nodes: [run] } } } } } };
		}
		throw new Error(`unexpected query: ${query}`);
	}
}

describe("on the own queue", () => {
	let fake: Fake;
	let state: string;
	let rules: BotRules;
	let step: Dependabot;
	/** A daemon started on the same state. */
	const restart = () => {
		step = new Dependabot({
			repository: REPOSITORY,
			base: "main",
			state,
			rules,
			check: async () => fake.findings,
		});
	};
	/** One pass a minute after the last, returning what it logged. */
	const pass = async () => {
		fake.now += MINUTE;
		return step.pass(fake.deps);
	};
	const recorded = () => JSON.parse(readFileSync(join(state, DEPENDABOT_STATE), "utf8")).requested;

	beforeEach(() => {
		fake = new Fake("own");
		state = tempDir();
		rules = RULES;
		restart();
	});

	test("requests a head once, pinned for the own queue, and leaves other PRs alone", async () => {
		const pull = fake.open();
		fake.open({ author: "octocat" });
		fake.open({ author: "renovate[bot]" });
		fake.open({ draft: true });
		fake.open({ base: "dev" });
		expect(await pass()).toEqual([`dependabot 1 ${A}: armed`]);
		expect(pull.armed?.body).toBe(pin(A));
		expect(await pass()).toEqual([]);
		restart();
		expect(await pass()).toEqual([]);
		expect(fake.mutations).toEqual(["arm 1 a"]);
	});

	test("logs a handoff once and reads the PR again only once its head or the rules change", async () => {
		rules = { ...RULES, deny: ["**/Cargo.toml"] };
		restart();
		const pull = fake.open();
		expect(await pass()).toEqual([expect.stringContaining("needs a maintainer: it changes Cargo.toml")]);
		const reads = () => fake.requests.filter((path) => path.includes("/compare/")).length;
		expect(await pass()).toEqual([]);
		expect(reads()).toBe(1);
		fake.extra = [{ type: "deletion" }];
		expect(await pass()).toEqual([]);
		expect(reads()).toBe(2);
		fake.push(pull, B, { files: ["package.json"] });
		expect(await pass()).toEqual([`dependabot 1 ${B}: armed`]);
	});

	test.each<[string, Partial<Pull>, Partial<BotRules>]>([
		["a lockfile", { files: ["Cargo.toml", "Cargo.lock"] }, { allow: ["**/Cargo.lock"] }],
		["a flake input", { files: ["flake.lock"] }, { allow: ["flake.lock"] }],
		["a major bump", { bump: "major" }, { allowMajor: true }],
	])("requests %s only once the operator allows it", async (_, change, allowed) => {
		fake.open(change);
		expect(await pass()).toEqual([expect.stringContaining("needs a maintainer: ")]);
		expect(fake.mutations).toEqual([]);
		rules = { ...RULES, ...allowed };
		restart();
		expect(await pass()).toEqual([`dependabot 1 ${A}: armed`]);
		expect(fake.mutations).toEqual(["arm 1 a"]);
	});

	test("one PR it cannot vouch for leaves the rest to go on", async () => {
		const pull = fake.open();
		fake.open({ head: B, pushes: [{ sha: B, at: START }] });
		fake.before = (path) => {
			if (path.endsWith(`/compare/main...${A}`)) pull.head = C;
		};
		expect(await pass()).toEqual([expect.stringContaining("commit listing does not end"), `dependabot 2 ${B}: armed`]);
	});

	test.each(["HoldOwnership", "DependabotPicks"])("a retarget before %s requests nothing", async (operation) => {
		const pull = fake.open();
		fake.before = (request) => {
			if (request === operation) pull.base = "dev";
		};
		expect(await pass()).toHaveLength(1);
		expect(fake.mutations).toEqual([]);
	});

	test("a held PR is requested once the hold clears", async () => {
		const pull = fake.open({ labels: ["quest:active"] });
		expect(await pass()).toEqual([expect.stringContaining("is held by quest:active")]);
		expect(await pass()).toEqual([]);
		Object.assign(pull, { labels: [], updated: fake.now });
		await pass();
		expect(fake.mutations).toEqual(["arm 1 a"]);
	});

	test("a failed check is refused without spending the head, which a passing rerun requests once", async () => {
		const pull = fake.open({ checks: { [A]: "FAILURE" } });
		expect(await pass()).toEqual([expect.stringContaining("failed a check")]);
		pull.checks[A] = "SUCCESS";
		fake.now += REFUSAL_TTL;
		await pass();
		await pass();
		expect(fake.mutations).toEqual(["arm 1 a"]);
	});

	test("a quest check finding is refused", async () => {
		fake.open();
		fake.findings = [{ path: "quest/a.md", line: null, message: "broken" }];
		expect(await pass()).toEqual([expect.stringContaining("fails quest check")]);
		expect(fake.mutations).toEqual([]);
	});

	test("a request GitHub refuses spends nothing", async () => {
		fake.open();
		fake.refuse = "Auto merge is not allowed for this repository";
		expect(await pass()).toEqual([expect.stringContaining("not allowed")]);
		expect(recorded()).toEqual({ 1: [] });
		fake.refuse = undefined;
		fake.now += REFUSAL_TTL;
		await pass();
		expect(fake.mutations).toEqual(["arm 1 a"]);
	});

	test("requested changes refuse a PR without spending its head", async () => {
		const pull = fake.open({ reviewDecision: "CHANGES_REQUESTED" });
		expect(await pass()).toEqual([expect.stringContaining("a reviewer requested changes")]);
		Object.assign(pull, { reviewDecision: undefined, updated: fake.now });
		await pass();
		expect(fake.mutations).toEqual(["arm 1 a"]);
	});

	test("an unresolved thread refuses a PR without spending its head, where the base requires resolution", async () => {
		fake.open();
		fake.threads = 1;
		fake.extra = [{ type: "pull_request", parameters: { required_review_thread_resolution: true } }];
		expect(await pass()).toEqual([expect.stringContaining("unresolved review threads")]);
		fake.threads = 0;
		fake.now += REFUSAL_TTL;
		await pass();
		expect(fake.mutations).toEqual(["arm 1 a"]);
	});

	test("a base that opts out of unpicked landings gets none until it opts back in", async () => {
		fake.open();
		fake.manifest = "[repo]\nauto_merge = false\n";
		expect(await pass()).toEqual([expect.stringContaining("sets [repo] auto_merge = false")]);
		expect(await pass()).toEqual([]);
		fake.manifest = undefined;
		await pass();
		expect(fake.mutations).toEqual(["arm 1 a"]);
	});

	test("a head dequeued since is not requested again, even after a restart, a reopen, or a push back to it", async () => {
		const pull = fake.open();
		await pass();
		pull.armed = undefined;
		await pass();
		restart();
		await pass();
		pull.state = "CLOSED";
		await pass();
		pull.state = "OPEN";
		await pass();
		expect(fake.mutations).toEqual(["arm 1 a"]);
		fake.push(pull, B);
		await pass();
		pull.armed = undefined;
		fake.push(pull, A);
		await pass();
		expect(fake.mutations).toEqual(["arm 1 a", "arm 1 b"]);
	});

	test("heads are kept while a PR is closed, and forgotten once it merges", async () => {
		const closed = fake.open();
		const merged = fake.open({ head: B, pushes: [{ sha: B, at: START }] });
		await pass();
		closed.state = "CLOSED";
		merged.state = "MERGED";
		await pass();
		expect(recorded()).toEqual({ 1: [A] });
		const reads = fake.requests.length;
		await pass();
		// A closed PR is not asked about again.
		expect(fake.requests.slice(reads)).toEqual(["/repos/upstream/project/pulls"]);
	});

	test.each(["LandingState", "enablePullRequestAutoMerge"])(
		"a stop in %s only spends an attempted landing",
		async (stage) => {
			fake.open();
			const stop = new AbortController();
			fake.before = (request) => {
				if (request === stage) stop.abort();
			};
			await expect(step.pass({ ...fake.deps, signal: stop.signal })).rejects.toMatchObject({ name: "AbortError" });
			expect(recorded()).toEqual({ 1: stage === "LandingState" ? [] : [A] });
			fake.before = () => {};
			restart();
			await pass();
			expect(fake.mutations).toEqual(["arm 1 a"]);
		},
	);

	test("stopping during a refused mutation's quota wait releases the claim", async () => {
		fake.open();
		const stop = new AbortController();
		const deps = fake.deps;
		await expect(
			step.pass({
				...deps,
				signal: stop.signal,
				fetch: (async (input, init) =>
					String(init?.body).includes("enablePullRequestAutoMerge")
						? Response.json({ errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] })
						: deps.fetch(input, init)) as typeof fetch,
				sleep: async () => {
					stop.abort();
					throw stop.signal.reason;
				},
			}),
		).rejects.toMatchObject({ name: "AbortError" });
		expect(recorded()).toEqual({ 1: [] });
		restart();
		await pass();
		expect(fake.mutations).toEqual(["arm 1 a"]);
	});

	test("a crash around the request never repeats it", async () => {
		fake.open();
		fake.before = (request) => {
			if (request !== "enablePullRequestAutoMerge") return;
			// Saved before GitHub is asked.
			expect(recorded()).toEqual({ 1: [A] });
			throw new TypeError("fetch failed");
		};
		await step.pass(fake.deps);
		fake.before = () => {};
		restart();
		await pass();
		expect(fake.mutations).toEqual([]);
	});

	test("a person's pick, made and withdrawn between passes, is never remade", async () => {
		const pull = fake.open();
		fake.pick(pull);
		pull.armed = undefined;
		fake.now += MINUTE;
		expect(await pass()).toEqual([expect.stringContaining("already requested")]);
		expect(recorded()).toEqual({ 1: [A] });
		fake.push(pull, B);
		await pass();
		expect(fake.mutations).toEqual(["arm 1 b"]);
	});

	test("a person's pick made while the gates run is left alone", async () => {
		const pull = fake.open();
		let picked = false;
		fake.before = (request) => {
			if (request !== "DependabotPicks" || picked) return;
			picked = true;
			fake.pick(pull);
			fake.now += MINUTE;
		};
		expect(await pass()).toEqual([expect.stringContaining("already requested")]);
		expect(fake.mutations).toEqual([]);
		expect(pull.armed).toBeDefined();
	});

	test("waits while GitHub has not listed the push an earlier pick must be told from", async () => {
		const pull = fake.open();
		fake.pick(pull);
		pull.armed = undefined;
		fake.push(pull, B);
		pull.reviewed = true;
		const pushed = pull.pushes.pop()!;
		expect(await pass()).toEqual([expect.stringContaining("cannot tell yet")]);
		pull.pushes.push(pushed);
		await pass();
		expect(fake.mutations).toEqual(["arm 1 b"]);
	});

	test("a push over a request replaces it when eligible, even one a person made", async () => {
		const pull = fake.open();
		fake.pick(pull);
		await pass();
		expect(fake.mutations).toEqual([]);
		fake.push(pull, B);
		expect(await pass()).toEqual([
			`dependabot 1 ${B}: turned off the auto-merge enabled on ${A}`,
			`dependabot 1 ${B}: armed`,
		]);
		expect(fake.mutations).toEqual(["disarm 1", "arm 1 b"]);
	});

	test.each([
		["refused", { committer: "octocat" }],
		["held", { labels: ["quest:active"] }],
	])("a push over a request turns it off when the PR is %s, and leaves a person's new one", async (_, change) => {
		const pull = fake.open();
		await pass();
		fake.push(pull, B, change);
		await pass();
		expect(fake.mutations).toEqual(["arm 1 a", "disarm 1"]);
		expect(pull.armed).toBeUndefined();
		fake.pick(pull);
		await pass();
		await pass();
		expect(fake.mutations).toEqual(["arm 1 a", "disarm 1"]);
		expect(pull.armed).toBeDefined();
	});

	test("turns off only the request it read", async () => {
		const pull = fake.open();
		await pass();
		fake.push(pull, B);
		let reads = 0;
		fake.before = (request) => {
			// A person arms the new head between the two reads.
			if (request === "DependabotPicks" && ++reads === 2) fake.pick(pull);
		};
		await pass();
		expect(fake.mutations).toEqual(["arm 1 a"]);
		expect(pull.armed).toBeDefined();
	});

	test("leaves a head the watcher pushed for its own pick", async () => {
		const pull = fake.open();
		await pass();
		fake.push(pull, B);
		writeFileSync(join(state, "retry-1.json"), JSON.stringify({ pick: "p", heads: [B], retried: false }));
		expect(await pass()).toEqual([]);
		expect(fake.mutations).toEqual(["arm 1 a"]);
	});
});

describe("on GitHub's merge queue", () => {
	const NATIVE = expect.stringContaining("needs a maintainer: its base lands through GitHub's merge queue");
	const start = () => {
		const fake = new Fake("github");
		const rules = { ...RULES, allow: ["**"], allowMajor: true };
		const step = new Dependabot({
			repository: REPOSITORY,
			base: "main",
			state: tempDir(),
			rules,
			check: async () => [],
		});
		const pass = async () => {
			fake.now += MINUTE;
			return step.pass(fake.deps);
		};
		return { fake, pull: fake.open(), pass };
	};

	test("requests nothing, whatever is allowed, and says so once a head", async () => {
		const { fake, pull, pass } = start();
		// Even one ready to merge, which would otherwise be queued at once.
		pull.checks[A] = "SUCCESS";
		expect(await pass()).toEqual([NATIVE]);
		expect(await pass()).toEqual([]);
		fake.push(pull, B);
		expect(await pass()).toEqual([NATIVE]);
		expect(fake.mutations).toEqual([]);
	});

	test("requests nothing even where the base also requires the watcher's own check", async () => {
		const { fake, pass } = start();
		const parameters = { required_status_checks: [{ context: "quest land" }] };
		fake.extra = [{ type: "required_status_checks", parameters }];
		expect(await pass()).toEqual([NATIVE]);
		expect(fake.mutations).toEqual([]);
	});

	test("leaves a person's request on the current head, and turns it off after a push", async () => {
		const { fake, pull, pass } = start();
		fake.pick(pull);
		expect(await pass()).toEqual([]);
		expect(fake.mutations).toEqual([]);
		fake.push(pull, B);
		expect(await pass()).toEqual([expect.stringContaining(`turned off the auto-merge enabled on ${A}`), NATIVE]);
		await pass();
		expect(fake.mutations).toEqual(["disarm 1"]);
	});

	test("waits while GitHub cannot tell which head auto-merge was enabled on", async () => {
		const { fake, pull, pass } = start();
		fake.pick(pull);
		fake.push(pull, B);
		const pushed = pull.pushes.pop()!;
		expect(await pass()).toEqual([expect.stringContaining("waiting for GitHub to tell")]);
		expect(fake.mutations).toEqual([]);
		pull.pushes.push(pushed);
		await pass();
		expect(fake.mutations).toEqual(["disarm 1"]);
	});

	test("dequeues a pushed head GitHub queued for the watcher's request on an earlier one", async () => {
		const { fake, pull, pass } = start();
		// The watcher arms a head when it repairs a person's pick.
		fake.pick(pull, "gate");
		fake.push(pull, B);
		fake.enqueue(pull, "gate");
		const pushed = pull.pushes.pop()!;
		expect(await pass()).toContainEqual(expect.stringContaining("waiting for GitHub to tell"));
		expect(fake.mutations).toEqual([]);
		pull.pushes.push(pushed);
		expect(await pass()).toContainEqual(expect.stringContaining("took it out of the merge queue"));
		await pass();
		expect(fake.mutations).toEqual(["dequeue 1"]);
	});

	test.each([
		["the watcher's request on this head put it there", "gate", "gate", false],
		["a person queued it", "gate", "maintainer", true],
		["a person armed it", "maintainer", "gate", true],
	])("leaves a queued head when %s", async (_, armer, queuer, pushed) => {
		const { fake, pull, pass } = start();
		fake.pick(pull, armer);
		if (pushed) fake.push(pull, B);
		fake.enqueue(pull, queuer);
		await pass();
		await pass();
		expect(fake.mutations).toEqual([]);
		expect(pull.queued).toBeDefined();
	});
});

test("a base no queue tests gets no request", async () => {
	const fake = new Fake("own");
	fake.open();
	const deps = fake.deps;
	const check = { type: "required_status_checks", parameters: { required_status_checks: [{ context: "CI" }] } };
	const fetch = (async (input, init) =>
		String(input).includes("/rules/branches/")
			? Response.json([check])
			: deps.fetch(input, init)) as typeof globalThis.fetch;
	const options = { repository: REPOSITORY, base: "main", state: tempDir(), rules: RULES, check: async () => [] };
	expect(await new Dependabot(options).pass({ ...deps, fetch })).toEqual([]);
	expect(fake.mutations).toEqual([]);
});
