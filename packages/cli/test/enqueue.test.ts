// `cli_auto_enqueue`: what `quest pr ready` lands with nobody picking it.
import { expect, test } from "bun:test";
import type { Status } from "@kixel-ai/quest-core/forge";
import type { ChangedFile, EnqueueFacts } from "@kixel-ai/quest-core/pr-policy";
import { A, B, MERGE_BASE, page, pr, pull, reviewStatus, setup } from "@kixel-ai/quest-github/test/status-fakes";
import { enqueue, enqueueRefusal } from "../src/pr/enqueue";

const HEAD = "a".repeat(40);
const AT = "2026-12-20T00:00:00Z";
const check = (name: string, required = true) => ({ name, required, result: "pending", url: null });
const file = (path: string, added: string | null = "", previous: string | null = null): ChangedFile => ({
	path,
	previous,
	change: previous === null ? "modified" : "renamed",
	added,
});
const REVIEW = { state: "current", head: HEAD, askFirst: [] } as const;

type Given = Partial<Omit<EnqueueFacts, keyof Status>> & {
	status?: Partial<Omit<Status, "checks">>;
	checks?: Partial<Status["checks"]>;
};

/** A quest's clean, reviewed PR on a gated base, changed by `given`. */
function refusal({ status, checks, ...given }: Given = {}): string | null {
	return enqueueRefusal({
		title: "feat(cli): x",
		body: "",
		branch: "quest/m0/a",
		inBase: true,
		optOut: null,
		tracked: true,
		routine: null,
		files: [file("src/a.ts"), file("quest/m0/a.md")],
		resolvesThreads: false,
		gated: true,
		queued: false,
		ambiguousMethod: false,
		...given,
		url: "https://github.com/o/r/pull/1",
		author: { login: "writer", access: "write" },
		state: "open",
		draft: false,
		head: HEAD,
		mergeable: "mergeable",
		mergeState: "blocked",
		reviewDecision: null,
		autoMerge: null,
		mergeQueue: null,
		landingStopped: null,
		reviews: [],
		checkpoints: [],
		reviewRecord: { ...REVIEW, askFirst: [] },
		securityPass: null,
		securityPassExempt: false,
		decisions: "clear",
		reactions: [],
		threads: [],
		signals: [],
		afkUnsure: 0,
		holds: [],
		starterHold: null,
		idleSince: AT,
		idleAge: "1 day ago",
		idleReason: "actionable",
		locked: false,
		duplicates: [],
		...status,
		checks: { state: "success", passed: 1, failing: [], pending: [], expected: [], ...checks },
	});
}

const untracked = { tracked: false, branch: "quest-plan/x" };
test.each<[string, Given]>([
	["a clean quest PR", {}],
	["one whose required checks still run", { checks: { pending: [check("CI")] } }],
	["a queued base whose optional checks run", { queued: true, checks: { pending: [check("test", false)] } }],
	["one whose last pick failed in the queue", { checks: { failing: [check("quest queue", false)] } }],
	[
		"one the queue dropped for a cause since fixed",
		{ status: { landingStopped: { reason: "failed_checks", actor: "queue", at: AT, head: null, rerun: true } } },
	],
	[
		"one a writer pushed to after its pick",
		{ status: { landingStopped: { reason: "head_moved", actor: "queue", at: AT, head: HEAD, rerun: false } } },
	],
	[
		"one restored since GitHub refused the queue",
		{ status: { landingStopped: { reason: "restore_refused", actor: "queue", at: AT, head: B, rerun: false } } },
	],
	["a settled add-only plan", { ...untracked, routine: "plan" }],
	[
		"a parked quest without a review",
		{ ...untracked, routine: "park", status: { reviewRecord: null, decisions: undefined } },
	],
	[
		"a parked quest on an ungated base before anything reported",
		{ ...untracked, routine: "park", gated: false, status: { reviewRecord: null }, checks: { passed: 0 } },
	],
	["threads the base ignores", { status: { threads: [{} as never] } }],
	["a migration that only adds", { files: [file("db/migrations/2.sql", "ALTER TABLE a ADD COLUMN b Int8;")] }],
	["code that names a drop", { files: [file("src/a.ts", 'const x = "DROP TABLE a";')] }],
	["an ungated base whose checks all passed", { gated: false, checks: { passed: 2 } }],
	[
		"flagged minor review items settled by orchestrator when no Ask first tripped",
		{
			status: { decisions: "pending" },
			body: "## Review\n\n- `pick` `a.ts:1`: choose\n\n## Decisions\n\n- Orchestrator: `a.ts:1` stays\n",
		},
	],
	["CONTRIBUTING.md alone", { files: [file("CONTRIBUTING.md")] }],
])("lands %s", (_, given) => {
	expect(refusal(given)).toBeNull();
});

test.each<[string, Given, string]>([
	["a base that opted out", { optOut: "sets [repo] auto_merge = false" }, "auto_merge = false"],
	["an ungated base whose checks run", { gated: false, checks: { pending: [check("CI", false)] } }, "still running"],
	["a base without a queue whose optional checks run", { checks: { pending: [check("test", false)] } }, "test"],
	["an ungated base where only the review reported", { gated: false }, "none has reported"],
	[
		"a plan with an agent's own choice",
		{ ...untracked, routine: "plan", body: "## Decisions\n\n- Agent: a\n" },
		"did not pick",
	],
	[
		"a plan with an unpicked orchestrator choice",
		{ ...untracked, routine: "plan", body: "## Decisions\n\n- Orchestrator: a\n" },
		"did not pick",
	],
	["an ambiguous merge method", { ambiguousMethod: true }, "several merge methods"],
	[
		"a failure with no evidence of repair",
		{ status: { landingStopped: { reason: "failed_checks", actor: "queue", at: AT, head: null, rerun: false } } },
		"failed_checks",
	],
	["a draft", { status: { draft: true } }, "a draft"],
	["a merged PR", { status: { state: "merged" } }, "is merged"],
	["a queued PR", { status: { mergeQueue: { state: "queued", position: 1, enqueuedAt: AT } } }, "already queued"],
	[
		"an armed PR",
		{ status: { autoMerge: { method: "squash", enabledBy: "w", enabledAt: AT, head: HEAD } } },
		"already on",
	],
	["another session's hold", { status: { holds: [{} as never] } }, "holds it"],
	["a contributor", { status: { author: { login: "x", access: "read" } } }, "cannot push"],
	["a fork's branch posing as a quest's", { inBase: false }, "no base quest"],
	["a PR no quest covers", { tracked: false, branch: "feat/x" }, "no base quest"],
	["a release", { tracked: false, branch: "release-plz-1" }, "no base quest"],
	["a plan that is not settled", untracked, "no base quest"],
	["a conflict", { status: { mergeable: "conflicting" } }, "conflicting"],
	["mergeability not computed", { status: { mergeable: "unknown" } }, "unknown"],
	["a failed optional check", { checks: { failing: [check("CI", false)] } }, "checks failed: CI"],
	[
		"a manual dequeue",
		{ status: { landingStopped: { reason: "manual", actor: "writer", at: AT, head: null, rerun: false } } },
		"took it out",
	],
	[
		"a branch still on the queue's unlanded commit",
		{ status: { landingStopped: { reason: "restore_refused", actor: "queue", at: AT, head: HEAD, rerun: true } } },
		"must be restored",
	],
	[
		"a branch that may be on the queue's unlanded commit",
		{ status: { landingStopped: { reason: "restore_refused", actor: "queue", at: AT, head: null, rerun: false } } },
		"must be restored",
	],
	["no review", { status: { reviewRecord: null } }, "no passing quest review"],
	[
		"a review of another commit",
		{ status: { reviewRecord: { ...REVIEW, state: "diff-identical", askFirst: [] } } },
		"no passing",
	],
	["a review without the attestation", { status: { reviewRecord: { ...REVIEW, askFirst: null } } }, "attests nothing"],
	["a tripped gate", { status: { reviewRecord: { ...REVIEW, askFirst: ["irreversible"] } } }, "irreversible"],
	["flagged decisions", { status: { decisions: "pending" } }, "flagged decisions"],
	["a review lock", { status: { locked: true } }, "locks it"],
	[
		"a decision only an earlier clone's review flagged",
		{ body: "## Review\n\n- pick a.ts:1 choose\n" },
		"flagged decisions",
	],
	["an uncited review bullet", { body: "## Review\n\n- pick: a\n" }, 'Unrecognized ## Review content: "- pick: a"'],
	["an open wait", { body: "## Waiting\n\n- x\n" }, "## Waiting"],
	["an AFK (unsure)", { status: { afkUnsure: 1 } }, "AFK (unsure)"],
	["a signal", { status: { signals: [{ url: "https://x" } as never] } }, "held by https://x"],
	["changes requested", { status: { reviewDecision: "changes_requested" } }, "requested changes"],
	["threads the base resolves", { resolvesThreads: true, status: { threads: [{} as never] } }, "unresolved"],
	[
		"an unfinished Caused by",
		{ body: "## Caused by\n\n- [o/r#3](https://github.com/o/r/pull/3) - broke\n" },
		"Caused by",
	],
	["a breaking title", { title: "feat(api)!: x" }, "breaking"],
	["a breaking title before its scope", { title: "feat!(api): x" }, "breaking"],
	["more files than GitHub lists", { files: null }, "more files"],
	["a workflow", { files: [file(".github/workflows/a.yml")] }, "protected"],
	["a file moved out of a protected path", { files: [file("a.yml", "", ".github/actions/a.yml")] }, "protected"],
	["AGENTS.md", { files: [file("AGENTS.md")] }, "steers agents"],
	["shipped context", { files: [file("packages/cli/assets/context/rust.md")] }, "steers agents"],
	["shipped skill", { files: [file("packages/cli/assets/skills/plan.md")] }, "steers agents"],
	["a file moved out of agent rules", { files: [file("docs/old.md", "", "AGENTS.md")] }, "steers agents"],
	["CODEOWNERS", { files: [file(".github/CODEOWNERS")] }, "CODEOWNERS"],
	["a file moved out of CODEOWNERS", { files: [file("owners.txt", "", "CODEOWNERS")] }, "CODEOWNERS"],
	["a dropped table", { files: [file("db/2.sql", "drop\n  table a;")] }, "drops or truncates"],
	["a dropped column behind a comment", { files: [file("migrations/2.ts", "DROP /* old */ COLUMN a")] }, "drops"],
	["a truncated table", { files: [file("db/2.sql", "TRUNCATE a;")] }, "drops or truncates"],
	["a migration GitHub does not show", { files: [file("db/2.sql", null)] }, "no diff"],
])("leaves %s for a pick", (_, given, why) => {
	expect(refusal(given)).toContain(why);
});

test("a parked quest still waits on every gate but the review's", () => {
	const parked = { ...untracked, routine: "park" as const };
	const status = { reviewRecord: null };
	expect(refusal({ ...parked, status: { ...status, afkUnsure: 1 } })).toContain("AFK (unsure)");
	expect(refusal({ ...parked, status, optOut: "off" })).toBe("off");
	expect(refusal({ ...parked, status, body: "## Waiting\n\n- x\n" })).toContain("## Waiting");
});

/** Run `enqueue` against a quest's reviewed PR on GitHub, changed by the arguments; returns its result and mutations. */
async function landing({
	branch = "quest/m0/example",
	push = true,
	own = false,
	manifest = null as string | null,
	/** The head's `quest.toml`, null for one GitHub cuts short. */
	edited = manifest as string | null,
	title = "feat: x",
	asks = "none",
	files = ["src/a.ts"],
	findings = [] as { path: string; line: number; message: string }[],
	labels = [] as string[],
} = {}) {
	const mutations: string[] = [];
	const reads: string[] = [];
	const state = () =>
		pull({
			checks: page([]),
			reviews: page([]),
			threads: page([]),
			isMergeQueueEnabled: true,
			reviewDecision: null,
			mergeStateStatus: "CLEAN",
			isInMergeQueue: false,
			viewerCanLabel: true,
			viewerDidAuthor: false,
			isCrossRepository: false,
			labels: { nodes: labels.map((name) => ({ name })) },
		});
	const repository = {
		id: 1,
		full_name: "example/project",
		default_branch: "main",
		permissions: { push },
		allow_squash_merge: true,
	};
	const git = async (url: URL, init?: RequestInit) => {
		if (url.pathname === "/repos/example/project") return Response.json(repository);
		if (url.pathname === "/repos/example/project/pulls/1")
			return Response.json({
				number: 1,
				title,
				body: "Summary.",
				user: { login: "maintainer", type: "User" },
				author_association: "OWNER",
				base: { ref: "main", sha: B, repo: { id: 1 } },
				head: { ref: branch, sha: A, repo: { id: 1 } },
			});
		// The PR's own list lags a push, so only the head's compare counts.
		if (url.pathname.endsWith("/pulls/1/files")) return Response.json([]);
		// The head branched from the base's tip, by one merge base.
		const diff = new Headers(init?.headers).get("Accept") === "application/vnd.github.diff";
		if (url.pathname.includes("/compare/") && !diff)
			return Response.json({
				merge_base_commit: { sha: MERGE_BASE },
				files: files.map((filename) => ({ filename })),
				ahead_by: 0,
				behind_by: 0,
			});
		if (url.pathname !== "/graphql") return undefined;
		const { query, variables } = JSON.parse(String(init?.body));
		if (query.includes("statusCheckRollup") && query.includes("object(") && !query.includes("RequiredPosters"))
			return Response.json({
				data: { repository: { object: { statusCheckRollup: { contexts: page([]) } } } },
			});
		if (query.includes("query FileTexts(")) {
			const texts: Record<string, string | null> = {
				"main:quest.toml": manifest,
				"main:ci/quest.toml": '[tests.a]\ntier = "pr"\nrun = "a"\n',
				"main:quest/m0/example.md": "# [S] Example\n",
				[`${MERGE_BASE}:quest.toml`]: manifest,
				[`${A}:quest.toml`]: edited ?? "",
			};
			const blob = (at: string) =>
				texts[at] == null
					? null
					: { text: texts[at], isTruncated: edited === null && at === `${A}:quest.toml` && manifest !== null };
			const { owner: _owner, repo: _repo, ...files } = variables as Record<string, string>;
			reads.push(...Object.values(files));
			return Response.json({
				data: { repository: Object.fromEntries(Object.entries(files).map(([name, at]) => [name, blob(at)])) },
			});
		}
		if (query.includes("query LandingState("))
			return Response.json({
				data: { node: { headRefOid: A, merged: false, mergeQueueEntry: null, autoMergeRequest: null } },
			});
		const mutation = /^mutation[^{]*\{\s*(\w+)\(/.exec(query)?.[1];
		if (mutation === undefined) return undefined;
		mutations.push(`${mutation} ${variables.sha}`);
		const entry = { headCommit: { oid: B }, pullRequest: { headRefOid: A } };
		return Response.json({
			data: {
				[mutation]: { mergeQueueEntry: entry, pullRequest: { headRefOid: A, merged: false, mergeQueueEntry: entry } },
			},
		});
	};
	const { deps } = setup(Array.from({ length: 9 }, state), {
		statuses: { [A]: reviewStatus("SUCCESS", `Review: passed, asks ${asks}`, A) },
		rules: [{ type: "merge_queue" }],
		runs: [],
		files,
		git,
	});
	const picks: string[] = [];
	const options = {
		prefix: "",
		own: () => own,
		check: async () => findings as never,
		picked: (_id: number, repo: string, head: string) => picks.push(`${repo} ${head}`),
	};
	const result = await enqueue(pr, options, { ...deps, token: "token", credentialSource: undefined });
	return { result, mutations, picks, reads };
}

test("lands a clean quest PR through the base's merge queue, recording the pick", async () => {
	const { result, mutations, picks } = await landing();
	expect(result).toMatchObject({ outcome: "queued", head: A });
	expect(mutations).toEqual([`enqueuePullRequest ${A}`]);
	expect(picks).toEqual([`example/project ${A}`]);
});

test("lands on a base whose manifest includes another, read too", async () => {
	const { result } = await landing({ manifest: '[repo]\ninclude = ["ci/quest.toml"]\n' });
	expect(result).toMatchObject({ outcome: "queued" });
});

test("lands a routine quest.toml edit", async () => {
	const { result } = await landing({
		files: ["quest.toml"],
		manifest: '[repo]\nreview = "guarded"\n',
		edited: '[repo]\nreview = "guarded"\n\n[tests.a]\nrun = "true"\n',
	});
	expect(result).toMatchObject({ outcome: "queued" });
});

test.each([
	["a base that includes a manifest it lacks", { manifest: '[repo]\ninclude = ["gone/quest.toml"]\n' }, "no such file"],
	["a reader", { push: false }, "cannot push"],
	["the PR's own build", { own: true }, "installed quest"],
	[
		"an unconventional title its base refuses",
		{ title: "Add x", manifest: "[repo]\nconventional_titles = true\n" },
		"no Conventional Commit",
	],
	["a base that opts out", { manifest: "[repo]\nauto_merge = false\n" }, "auto_merge = false"],
	[
		"a quest.toml edit that drops the review guard, on a base that delegates decisions",
		{
			files: ["quest.toml"],
			manifest: '[repo]\ndecisions = "orchestrator"\nreview = "guarded"\n',
			edited: '[repo]\ndecisions = "orchestrator"\n',
		},
		'[repo] review from "guarded" to "sized"',
	],
	[
		"a quest.toml edit GitHub sends no text of",
		{ files: ["quest.toml"], manifest: "[repo]\n", edited: null },
		"could not provide its complete text",
	],
	["a guarded path the PR's own list lags behind", { files: ["CODEOWNERS"] }, "CODEOWNERS"],
	["a shipped skill edit", { files: ["packages/cli/assets/skills/plan.md"] }, "steers agents"],
	[
		"more files than GitHub lists",
		{ files: Array.from({ length: 300 }, (_, i) => `${i}.ts`) },
		"more files than GitHub lists",
	],
	["a tripped gate", { asks: "pivot" }, "pivot"],
	["one whose ## Waiting nobody confirmed", { labels: ["quest:awaiting-pick"] }, "quest:awaiting-pick"],
	["a failing quest check", { findings: [{ path: "quest/a.md", line: 1, message: "broken" }] }, "fails quest check"],
])("writes nothing for %s", async (_, given, why) => {
	const { result, mutations, picks } = await landing(given);
	expect(result).toEqual({ skipped: expect.stringContaining(why) });
	expect([mutations, picks]).toEqual([[], []]);
});

test("non-quest branches never read an arbitrary Markdown path on the base", async () => {
	const { reads, result } = await landing({ branch: "topic/example" });
	expect(reads).toEqual(["main:quest.toml", "main:release-plz.toml", "main:.release-plz.toml"]);
	expect(result).toHaveProperty("skipped");
});
