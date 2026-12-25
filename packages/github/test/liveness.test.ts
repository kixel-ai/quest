import { expect, test } from "bun:test";

import { type Doc, parse } from "@kixel-ai/quest-core/doc";
import { evidence, type Facts, type GitHubFact, type Ref, references } from "@kixel-ai/quest-core/liveness";
import { handBackItems } from "@kixel-ai/quest-core/pr-body";
import { waiting } from "@kixel-ai/quest-core/unblocked";
import { waitItems } from "@kixel-ai/quest-core/waiting";
import { TODAY } from "@kixel-ai/quest-test-support/today";
import { GitHubReader, type ObjectValue } from "../src/client";
import { lookupReferences } from "../src/references";

const HERE = { owner: "kixel-ai", repo: "quest" };
const DRAFT = { repository: HERE, quests: true };

function tree(quests: Record<string, string>): Doc[] {
	return [
		parse("quest/README.md", "# Quests\n\n## Goal\n\nAll.\n"),
		parse("quest/m0/README.md", "# m0\n\n## Goal\n\nWork.\n"),
		...Object.entries(quests).map(([q, body]) => parse(`quest/m0/${q}`, `# [S] ${q}\n\n## Goal\n\nWork.\n${body}`)),
	];
}

const labels = (refs: Ref[]) =>
	refs.map((ref) =>
		ref.kind === "github"
			? `${ref.repository.owner}/${ref.repository.repo}#${ref.number}`
			: ref.kind === "quest"
				? ref.path
				: `${ref.condition} ${ref.value}`,
	);

test("references read link destinations the rendered text drops", () => {
	const [item] = handBackItems(
		"## Waiting\n\n- moq-dev/moq: [the fix](https://github.com/moq-dev/moq/pull/12) ships, then " +
			"[the epic][epic] goes on.\n  - and [the follow-up](/quest/m1/next.md#plan)\n\n[epic]: /quest/m0/epic/README.md\n",
	);
	expect(item.wait.text).toBe("the fix ships, then the epic goes on. and the follow-up");
	expect(item.links.map((link) => link.url)).toEqual([
		"https://github.com/moq-dev/moq/pull/12",
		"/quest/m0/epic/README.md",
		"/quest/m1/next.md#plan",
	]);
	expect(labels(references(item.source, item.links, DRAFT))).toEqual([
		"moq-dev/moq#12",
		"quest/m0/epic/README.md",
		"quest/m1/next.md",
	]);
});

test("references read URLs, shorthand, bare numbers, and plain quest paths, never a URL's path as either", () => {
	const text =
		"https://github.com/a/b/issues/3#issuecomment-9 and https://github.com/a/b/blob/main/c/d#12 and " +
		"moq-dev/moq#7, #8, issue #8 again, `quest/m0/x.md`, /quest/m0/y.md, and not src/quest/m0/z.md or &#9;";
	expect(labels(references(text, [], DRAFT))).toEqual([
		"a/b#3",
		"moq-dev/moq#7",
		"kixel-ai/quest#8",
		"quest/m0/x.md",
		"quest/m0/y.md",
	]);
	// A quest's own links are `quest check`'s, and a bare number names nothing without a repository.
	expect(labels(references(text, [], { repository: null, quests: false }))).toEqual(["a/b#3", "moq-dev/moq#7"]);
});

test("references read only the dates a condition names, and only real ones", () => {
	const text =
		"Decided 2026-11-01, as of 2026-11-02; wait until 2026-11-03, After 2026-11-04T10:00:00Z, " +
		"no earlier than 2026-11-05 12:30, before 2026-02-30, until 2026-13-01, after 2026-11-06.";
	expect(labels(references(text, [], DRAFT))).toEqual([
		"until 2026-11-03",
		"after 2026-11-04T10:00:00Z",
		"no earlier than 2026-11-05 12:30",
		"after 2026-11-06",
	]);
});

test("evidence reports stale references and passes over live or unreadable ones", () => {
	const refs = references(
		"a/b#1 a/b#2 a/b#3 a/b#4 a/b#5 a/b#6 /quest/m0/gone.md /quest/m0/here.md " +
			`until ${TODAY} after ${TODAY} before 2026-11-11 until 2026-11-09T00:00:00Z after 2099-01-01T00:00:00Z`,
		[],
		DRAFT,
	);
	const github = new Map<string, GitHubFact>([
		["a/b#1", { type: "pull", state: "merged", at: "2026-11-01T00:00:00Z" }],
		["a/b#2", { type: "pull", state: "closed", at: null }],
		["a/b#3", { type: "pull", state: "open", at: null }],
		["a/b#4", { type: "issue", state: "closed", reason: "NOT_PLANNED", at: "2026-11-02T00:00:00Z" }],
		["a/b#5", { type: "issue", state: "open", reason: null, at: null }],
		["a/b#6", { type: "unreadable", reason: "GitHub HTTP 404" }],
	]);
	const facts: Facts = {
		today: TODAY,
		now: Date.parse(`${TODAY}T12:00:00Z`),
		github,
		finished: new Set(["quest/m0/gone.md"]),
	};
	expect(evidence(refs, facts)).toEqual([
		{ kind: "pr-merged", ref: "a/b#1", detail: "merged 2026-11-01T00:00:00Z" },
		{ kind: "pr-closed", ref: "a/b#2", detail: "closed unmerged" },
		{ kind: "issue-closed", ref: "a/b#4", detail: "closed as not planned 2026-11-02T00:00:00Z" },
		{ kind: "quest-done", ref: "/quest/m0/gone.md", detail: "deleted from the upstream default branch" },
		{ kind: "date-passed", ref: TODAY, detail: `until ${TODAY}` },
		{ kind: "date-passed", ref: "2026-11-09T00:00:00Z", detail: "until 2026-11-09T00:00:00Z" },
	]);
});

test("a quest's waits keep their link destinations, without its other sections' links", () => {
	const [doc] = tree({
		"a.md":
			"\n## Waiting\n\n- moq-dev/moq: [the fix](https://github.com/moq-dev/moq/pull/12) ships.\n" +
			"- Maintainer: pick.\n  - [One](https://github.com/a/b/issues/1) (Recommended)\n  - Two\n\n" +
			"## Related\n\n- [Other](https://github.com/a/b/pull/9)\n",
	}).slice(-1);
	expect(waitItems(doc).map((item) => [item.wait.kind, item.links.map((link) => link.url)])).toEqual([
		["prose", ["https://github.com/moq-dev/moq/pull/12"]],
		// A decision keeps only the links its question shows.
		["decision", []],
	]);
});

test("waiting exposes a draft's problems, and with a check adds evidence to the kept waits only", () => {
	const docs = tree({
		"a.md": "\n## Waiting\n\n- moq-dev/moq: [#5](https://github.com/moq-dev/moq/pull/5) merges.\n",
		"b.md": "\n## Waiting\n\n- moq-dev/moq: #6 merges, see /quest/m0/a.md.\n",
	});
	const draft = {
		url: "https://github.com/kixel-ai/quest/pull/9",
		branch: "quest/m0/a",
		body: "## Waiting\n\n- Maintainer: pick.\n  - A (Recommended)\n  - B (Recommended)\n- Maintainer: after [x](/quest/m0/x.md) and #4.\n",
	};
	const plain = waiting(docs, TODAY, { drafts: [draft] });
	expect(plain.map((quest) => [quest.pr ?? quest.path, quest.problems, "evidence" in quest.waits[0]])).toEqual([
		[
			"https://github.com/kixel-ai/quest/pull/9",
			[{ line: 4, message: "a choice list marks exactly one choice '(Recommended)'" }],
			false,
		],
		["quest/m0/a.md", [], false],
		["quest/m0/b.md", [], false],
	]);

	const seen: string[][] = [];
	const checked = waiting(docs, TODAY, {
		drafts: [draft],
		limit: 2,
		check: {
			repository: HERE,
			evidence: (refs) => {
				seen.push(labels(refs));
				return refs.length === 0 ? [] : [{ kind: "pr-merged", ref: labels(refs)[0], detail: "merged" }];
			},
		},
	});
	// The draft's quest path counts, a quest's never does, the link text #5 is the link's, and b.md is past the limit.
	expect(seen).toEqual([[], ["kixel-ai/quest#4", "quest/m0/x.md"], ["moq-dev/moq#5"]]);
	expect(checked.map((quest) => quest.waits.map((wait) => wait.evidence))).toEqual([
		[[], [{ kind: "pr-merged", ref: "kixel-ai/quest#4", detail: "merged" }]],
		[[{ kind: "pr-merged", ref: "moq-dev/moq#5", detail: "merged" }]],
	]);
});

/** A GitHub that answers `WaitReferences` queries and issue reads from `world`, logging each request. */
function fakeGitHub(world: {
	graphql: (variables: ObjectValue, query: string) => ObjectValue;
	issues: Record<string, ObjectValue>;
}) {
	const requests: string[] = [];
	const fetch = (async (input: string | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		if (url.pathname === "/graphql") {
			const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: ObjectValue };
			requests.push(
				`graphql ${variables.owner}/${variables.repo} ${(query.match(/: issueOrPullRequest/g) ?? []).length}`,
			);
			return Response.json(world.graphql(variables, query));
		}
		requests.push(`GET ${url.pathname}`);
		const issue = world.issues[url.pathname];
		return issue ? Response.json(issue) : Response.json({ message: "Not Found" }, { status: 404 });
	}) as typeof globalThis.fetch;
	const reader = new GitHubReader({
		fetch,
		now: () => 0,
		sleep: async () => undefined,
		readToken: "token",
		warn: () => undefined,
		quota: "fail",
	});
	return { reader, requests };
}

test("lookupReferences batches each repository's numbers into one query, and reads REST where GraphQL refuses", async () => {
	const { reader, requests } = fakeGitHub({
		graphql: (variables) =>
			variables.owner === "a"
				? {
						data: {
							repository: {
								n1: {
									__typename: "PullRequest",
									state: "MERGED",
									merged: true,
									mergedAt: "2026-11-01T00:00:00Z",
									closedAt: "x",
								},
								n2: {
									__typename: "PullRequest",
									state: "OPEN",
									merged: false,
									mergedAt: null,
									closedAt: null,
								},
								n3: {
									__typename: "Issue",
									state: "CLOSED",
									stateReason: "COMPLETED",
									closedAt: "2026-11-02T00:00:00Z",
								},
							},
						},
					}
				: {
						data: { repository: { n4: null, n5: null } },
						errors: [
							{
								type: "NOT_FOUND",
								message: "Could not resolve to an issue or pull request with the number of 5.",
							},
						],
					},
		issues: {
			"/repos/c/d/issues/4": {
				state: "closed",
				closed_at: "2026-11-03T00:00:00Z",
				pull_request: { merged_at: null },
			},
		},
	});
	const ref = (owner: string, repo: string, number: number) =>
		({ kind: "github", repository: { owner, repo }, number }) as const;
	const facts = await lookupReferences(reader, [
		ref("a", "b", 3),
		ref("a", "b", 1),
		ref("A", "B", 2),
		ref("c", "d", 4),
		ref("c", "d", 5),
	]);
	expect(requests).toEqual(["graphql a/b 3", "graphql c/d 2", "GET /repos/c/d/issues/4", "GET /repos/c/d/issues/5"]);
	expect(Object.fromEntries(facts)).toEqual({
		"a/b#1": { type: "pull", state: "merged", at: "2026-11-01T00:00:00Z" },
		"a/b#2": { type: "pull", state: "open", at: null },
		"a/b#3": { type: "issue", state: "closed", reason: "COMPLETED", at: "2026-11-02T00:00:00Z" },
		"c/d#4": { type: "pull", state: "closed", at: "2026-11-03T00:00:00Z" },
		"c/d#5": { type: "unreadable", reason: "GitHub HTTP 404" },
	});
});

test("references keep a bare number beside a shorthand one, read dot-named repositories, and normalize quest links", () => {
	expect(labels(references("after #42 and moq-dev/moq#42 merge", [], DRAFT))).toEqual([
		"moq-dev/moq#42",
		"kixel-ai/quest#42",
	]);
	expect(
		labels(references("owner/.github#3", [{ url: "https://github.com/owner/.github/pull/4", text: "four" }], DRAFT)),
	).toEqual(["owner/.github#4", "owner/.github#3"]);
	expect(
		labels(
			references(
				"see these",
				["/quest/m0/./fix.md", "/quest/m0/new%20plan.md", "/docs/x.md", "/quest/m0/bad%00.md"].map((url) => ({
					url,
					text: "x",
				})),
				DRAFT,
			),
		),
	).toEqual(["quest/m0/fix.md", "quest/m0/new plan.md"]);
});

test("a check reads an outside party's bare numbers in its repository, skips a decision's choices, and keeps only kept items' problems", () => {
	const docs = tree({ "a.md": "\n## Waiting\n\n- moq-dev/moq: #812 merges.\n" });
	const draft = {
		url: "https://github.com/kixel-ai/quest/pull/9",
		branch: "quest/m0/a",
		body:
			"## Waiting\n\n- Maintainer: ship after #3?\n  - Now (Recommended)\n  - Wait until 2026-11-01 for #4\n" +
			"- Maintainer (PC): which camera?\n  - Front (Recommended)\n  - Back\n",
	};
	const seen: string[][] = [];
	const found = waiting(docs, TODAY, {
		drafts: [draft],
		pc: false,
		check: {
			repository: HERE,
			evidence: (refs) => {
				seen.push(labels(refs));
				return [];
			},
		},
	});
	expect(seen).toEqual([["kixel-ai/quest#3"], ["moq-dev/moq#812"]]);
	expect(found.map((quest) => quest.problems)).toEqual([[], []]);
});

test("a bare number a link shows as its text is that link's, and one written beside it is the repository's", () => {
	const link = { url: "https://github.com/moq-dev/moq/pull/42", text: "#42" };
	expect(labels(references("wait for #42", [link], DRAFT))).toEqual(["moq-dev/moq#42"]);
	expect(labels(references("wait for #42 and #42", [link], DRAFT))).toEqual(["moq-dev/moq#42", "kixel-ai/quest#42"]);
	expect(labels(references("wait for #42", [{ ...link, text: "the moq fix" }], DRAFT))).toEqual([
		"moq-dev/moq#42",
		"kixel-ai/quest#42",
	]);
});

test("a draft decision's choice links are options, not references", () => {
	const [decision] = handBackItems(
		"## Waiting\n\n- Maintainer: backport [the fix](https://github.com/a/b/pull/1)?\n" +
			"  - Yes (Recommended) - reuse [the backport](https://github.com/a/b/pull/2)\n  - No\n",
	);
	expect(decision.wait.kind).toBe("decision");
	expect(decision.links).toEqual([{ url: "https://github.com/a/b/pull/1", text: "the fix" }]);
});
