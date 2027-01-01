import { expect, describe as group, test } from "bun:test";
import { collaboratorPermission } from "@kixel-ai/quest-test-support/collaborator";
import { GitHubReader } from "../src/client";
import type { Activity } from "../src/online-review";
import { authorOf, canPush, landPicked, readSignals, signals, tookOver } from "../src/signals";

const HEAD = "h".repeat(40);
const OLD = "o".repeat(40);
/** Heads as a comment names them. */
const HEX = "a1".repeat(20);
const OTHER = "b2".repeat(20);
const URL_ = "https://github.com/acme/proj/pull/1";
const WRITERS = new Set(["maintainer"]);
const bot = (login: string) => ({ __typename: "Bot", login });
const person = { __typename: "User", login: "maintainer" };
const reader = { __typename: "User", login: "drive-by" };
const review = (id: string, author: object, body: string, at: string, commit = HEAD) => ({
	id,
	url: `${URL_}#pullrequestreview-${id}`,
	author,
	body,
	submittedAt: at,
	commit: { oid: commit },
});
const reply = (author: object, body: string, review: string | null, id = "c") => ({
	author,
	body,
	url: `${URL_}#discussion_r${id}`,
	pullRequestReview: review === null ? null : { id: review },
});
const thread = (comments: object[], resolved = false) => ({
	isResolved: resolved,
	comments: { pageInfo: { hasNextPage: false }, nodes: comments },
});
const comment = (author: object, body: string, at: string, id: string) => ({
	author,
	body,
	createdAt: at,
	url: `${URL_}#issuecomment-${id}`,
});
const activity = (pull: Partial<Activity>): Activity => ({
	head: HEAD,
	committed: "2026-11-10T17:00:00Z",
	reviews: [],
	reviewThreads: [],
	comments: [],
	...pull,
});

group("signals", () => {
	test("an online reviewer's thread on the head holds it until a writer replies or it is resolved", () => {
		const pull = activity({
			reviews: [
				review("r1", bot("rabbit"), "Actionable comments posted: 3", "2026-11-10T17:05:00Z"),
				review("r2", bot("rabbit"), "Old pass.", "2026-11-10T16:00:00Z", OLD),
			],
			reviewThreads: [
				thread([reply(bot("rabbit"), "<!-- marker -->\n\n**<img src=x> Minor**\n\nLeaks the handle.", "r1", "1")]),
				thread([reply(bot("rabbit"), "Answered.", "r1", "2"), reply(person, "Declined: closed below.", null)]),
				thread([reply(bot("rabbit"), "Resolved.", "r1", "3")], true),
				// A bot's reply, or one by an account that cannot push, answers nothing.
				thread([reply(bot("rabbit"), "Botted.", "r1", "4"), reply(bot("frog"), "Agreed.", null)]),
				thread([reply(bot("rabbit"), "Drive-by.", "r1", "5"), reply(reader, "Fixed.", null)]),
				// On an earlier head: a push since answers it.
				thread([reply(bot("rabbit"), "Stale.", "r2", "6")]),
				// A person's own review is no online reviewer's.
				thread([reply(person, "Hmm.", null, "7")]),
			],
		});
		expect(signals(pull, WRITERS).map((signal) => [signal.url, signal.text])).toEqual([
			[`${URL_}#discussion_r1`, "Minor"],
			[`${URL_}#discussion_r4`, "Botted."],
			[`${URL_}#discussion_r5`, "Drive-by."],
		]);
	});

	test("a named reviewer's own replies under a writer's account answer nothing", () => {
		const named = "Automated review by review (OpenAI)\n\nOne thread.";
		const pull = activity({
			reviews: [
				review("r1", person, named, "2026-11-10T17:05:00Z"),
				review("r2", person, named, "2026-11-10T17:06:00Z"),
			],
			reviewThreads: [
				thread([reply(person, "Bug.", "r1", "1"), reply(person, "Still.", "r2")]),
				// A reply posted alone sits in an empty-bodied review, so its own body names the reviewer.
				thread([
					reply(person, "Bug.", "r1", "2"),
					reply(person, "Automated review by review (OpenAI)\n\nStill not fixed.", "r3"),
				]),
			],
		});
		pull.reviews.push(review("r3", person, "", "2026-11-10T17:07:00Z"));
		expect(signals(pull, WRITERS)).toHaveLength(2);
	});

	test("a body finding on the head holds it until a writer's later comment links that pass", () => {
		const body = [
			"Automated review by review (OpenAI)",
			"",
			"1. **[P2] Share handover credit across predecessors** — [rs/a.rs:311](https://x). Long.",
			"2. **[P3] Name the timeout**",
		].join("\n");
		const pull = activity({ reviews: [review("r1", person, body, "2026-11-10T17:05:00Z")] });
		expect(signals(pull, WRITERS).map((signal) => [signal.author, signal.text])).toEqual([
			["review (OpenAI)", "share handover credit across predecessors"],
			["review (OpenAI)", "name the timeout"],
		]);
		// Before the pass, by a bot or a reader, or linking nothing: no answer.
		pull.comments = [
			comment(person, "Fixed in abc.", "2026-11-10T17:01:00Z", "1"),
			comment(bot("watcher"), `Declined, see ${URL_}#pullrequestreview-r1`, "2026-11-10T17:06:00Z", "2"),
			comment(reader, "Declined: not a bug.", "2026-11-10T17:06:00Z", "3"),
			comment(person, "Moot after merging main.", "2026-11-10T17:07:00Z", "4"),
		];
		expect(signals(pull, WRITERS)).toHaveLength(2);
		pull.comments.push(comment(person, `See ${URL_}#pullrequestreview-r1: both refuted.`, "2026-11-10T17:08:00Z", "5"));
		expect(signals(pull, WRITERS)).toEqual([]);
		// An answer word alone cannot tell which finding it meant.
		pull.comments.pop();
		pull.comments.push(comment(person, "Declined: the caller already checks.", "2026-11-10T17:08:00Z", "5"));
		expect(signals(pull, WRITERS)).toHaveLength(2);
	});

	test("an answer clears only the passes it links, even once a linked pass is superseded", () => {
		const pull = activity({
			reviews: [
				review("a", bot("rabbit"), "[P1] Guard null", "2026-11-10T17:05:00Z"),
				review("b", bot("frog"), "[P2] Name it", "2026-11-10T17:06:00Z"),
			],
			comments: [comment(person, `Declined ${URL_}#pullrequestreview-a: checked above.`, "2026-11-10T17:07:00Z", "1")],
		});
		expect(signals(pull, WRITERS).map((signal) => signal.text)).toEqual(["name it"]);
		pull.reviews.push(review("c", bot("rabbit"), "No findings.", "2026-11-10T17:08:00Z"));
		expect(signals(pull, WRITERS).map((signal) => signal.text)).toEqual(["name it"]);
	});

	test("a reviewer's latest pass over the head is the one that holds it", () => {
		const pull = activity({
			reviews: [
				review("r1", bot("rabbit"), "[P1] Guard null", "2026-11-10T17:05:00Z"),
				review("r2", bot("rabbit"), "No findings.", "2026-11-10T17:10:00Z"),
				review("r3", bot("frog"), "[P2] Old head", "2026-11-10T16:00:00Z", OLD),
			],
		});
		expect(signals(pull, WRITERS)).toEqual([]);
	});

	test("a named pass under a person's account supersedes none under a bot's of the same name", () => {
		const named = (finding: string) => `Automated review by Claude\n\n${finding}`;
		const pull = activity({
			reviews: [
				review("r1", bot("claude"), named("[P1] Guard null"), "2026-11-10T17:05:00Z"),
				review("r2", person, named("[P2] Rename it"), "2026-11-10T17:10:00Z"),
			],
		});
		expect(signals(pull, WRITERS).map(({ text, poster }) => [text, poster])).toEqual([
			["guard null", "claude[bot]"],
			["rename it", null],
		]);
	});

	test("a later pass that only opens threads supersedes an earlier body's findings", () => {
		const pull = activity({
			reviews: [
				review("r1", bot("rabbit"), "[P1] Guard null", "2026-11-10T17:05:00Z"),
				review("r2", bot("rabbit"), "", "2026-11-10T17:10:00Z"),
				review("r3", bot("rabbit"), "", "2026-11-10T17:11:00Z"),
			],
			// r3 only replies, so it is no pass.
			reviewThreads: [thread([reply(bot("rabbit"), "New.", "r2", "1"), reply(bot("rabbit"), "More.", "r3")], true)],
		});
		expect(signals(pull, WRITERS)).toEqual([]);
		pull.reviewThreads = [
			thread([reply(bot("rabbit"), "Reply only.", "r1", "1"), reply(bot("rabbit"), "More.", "r3")], true),
		];
		expect(signals(pull, WRITERS).map((signal) => signal.text)).toEqual(["guard null"]);
	});

	test("a writer's marked decision newer than the head's commit holds it until a writer links it", () => {
		const decision = comment(
			person,
			"  **Maintainer decision** (2026-11-10): raise the timeout.\n\nDetails.",
			"2026-11-10T17:12:00Z",
			"9",
		);
		const pull = activity({
			comments: [
				decision,
				// Before the head's commit: the head may apply it.
				comment(person, "Maintainer decision: older.", "2026-11-10T16:00:00Z", "1"),
				// Not a writer's, quoted, or not opening with the marker.
				comment(bot("rabbit"), "Maintainer decision: bot.", "2026-11-10T17:13:00Z", "2"),
				comment(reader, "Maintainer decision: me.", "2026-11-10T17:13:00Z", "3"),
				comment(person, "> Maintainer decision: quoted.\n\nApplied.", "2026-11-10T17:13:00Z", "4"),
				comment(person, "```\nMaintainer decision: fenced.\n```", "2026-11-10T17:13:00Z", "10"),
				comment(person, "`Maintainer decision` lines hold a head.", "2026-11-10T17:13:00Z", "11"),
				comment(person, "    Maintainer decision: indented code.", "2026-11-10T17:13:00Z", "12"),
				comment(person, "\tMaintainer decision: tabbed code.", "2026-11-10T17:13:00Z", "13"),
				comment(person, "Per the Maintainer decision, ...", "2026-11-10T17:13:00Z", "5"),
			],
		});
		expect(signals(pull, WRITERS)).toEqual([
			{
				kind: "decision",
				url: `${URL_}#issuecomment-9`,
				author: "maintainer",
				text: "Maintainer decision (2026-11-10): raise the timeout.",
			},
		]);
		// A head committed after it answers it, as does a writer's later comment linking it; a bot's or reader's does not.
		expect(signals({ ...pull, committed: "2026-11-10T17:20:00Z" }, WRITERS)).toEqual([]);
		pull.comments.push(comment(bot("watcher"), `Held by ${URL_}#issuecomment-9`, "2026-11-10T17:14:00Z", "6"));
		pull.comments.push(comment(reader, `Done: ${URL_}#issuecomment-9`, "2026-11-10T17:14:00Z", "7"));
		expect(signals(pull, WRITERS)).toHaveLength(1);
		pull.comments.push(comment(person, `Covered by the head: ${URL_}#issuecomment-9`, "2026-11-10T17:15:00Z", "8"));
		expect(signals(pull, WRITERS)).toEqual([]);
	});

	test("an Orchestrator decision comment holds the head like Maintainer decision", () => {
		const orch = comment(person, "Orchestrator decision: change default to X.", "2026-11-10T17:12:00Z", "21");
		const pull = activity({ comments: [orch] });
		expect(signals(pull, WRITERS)).toEqual([
			{
				kind: "decision",
				url: `${URL_}#issuecomment-21`,
				author: "maintainer",
				text: "Orchestrator decision: change default to X.",
			},
		]);
	});

	test("a named review counts only under a bot's or a writer's account", () => {
		const pull = activity({
			reviews: [
				review("r1", person, "Automated review by review (OpenAI)\n\n[P1] Guard null", "2026-11-10T17:05:00Z"),
				review("r2", reader, "Automated review by review (OpenAI)\n\nNo findings.", "2026-11-10T17:06:00Z"),
			],
		});
		expect(signals(pull, WRITERS).map((signal) => signal.text)).toEqual(["guard null"]);
	});

	test("a head that carries a pick forward keeps the pick's findings and the decisions since it", () => {
		const pull = activity({
			committed: "2026-11-10T18:00:00Z",
			reviews: [review("r1", bot("rabbit"), "[P1] Guard null", "2026-11-10T17:30:00Z", OLD)],
			comments: [
				comment(person, "Maintainer decision: before the pick.", "2026-11-10T16:30:00Z", "1"),
				comment(person, "Maintainer decision: while it ran.", "2026-11-10T17:40:00Z", "2"),
			],
		});
		expect(signals(pull, WRITERS)).toEqual([]);
		const carried = { heads: [OLD], picked: "2026-11-10T17:00:00Z" };
		expect(signals(pull, WRITERS, carried).map((signal) => [signal.kind, signal.text])).toEqual([
			["finding", "guard null"],
			["decision", "Maintainer decision: while it ran."],
		]);
	});

	test("a late pass over a carried head leaves the current head's findings, and a dismissed review holds nothing", () => {
		const pull = activity({
			reviews: [
				review("r1", bot("rabbit"), "[P1] Guard null\n[P2] Guard null", "2026-11-10T17:30:00Z"),
				review("r2", bot("rabbit"), "No findings.", "2026-11-10T17:40:00Z", OLD),
				{ ...review("r3", bot("frog"), "[P1] Leaks", "2026-11-10T17:35:00Z"), state: "DISMISSED" },
			],
		});
		const carried = { heads: [OLD], picked: "2026-11-10T17:00:00Z" };
		expect(signals(pull, WRITERS, carried).map((signal) => signal.text)).toEqual(["guard null", "guard null"]);
	});

	test("an answer links a whole anchor, not the start of a longer one", () => {
		const pull = activity({
			reviews: [review("1", bot("rabbit"), "[P1] Guard null", "2026-11-10T17:05:00Z")],
			comments: [
				comment(person, "Maintainer decision: add it.", "2026-11-10T17:06:00Z", "9"),
				comment(person, `See ${URL_}#pullrequestreview-12 and #issuecomment-90.`, "2026-11-10T17:07:00Z", "2"),
			],
		});
		expect(signals(pull, WRITERS)).toHaveLength(2);
		pull.comments.push(comment(person, `See #pullrequestreview-1, and #issuecomment-9.`, "2026-11-10T17:08:00Z", "3"));
		expect(signals(pull, WRITERS)).toEqual([]);
	});

	test("a URL without an anchor is answered only by a link to all of it", () => {
		const url = `${URL_}/reviews/71`;
		const finding = { ...review("71", bot("rabbit"), "[P1] Guard null", "2026-11-10T17:05:00Z"), url };
		// It ends in the URL's last character, which once passed for its anchor.
		const pull = activity({
			reviews: [finding],
			comments: [comment(person, "Rebased onto step 1.", "2026-11-10T17:06:00Z", "2")],
		});
		expect(signals(pull, WRITERS)).toHaveLength(1);
		pull.comments.push(comment(person, `Refuted: ${url}.`, "2026-11-10T17:07:00Z", "3"));
		expect(signals(pull, WRITERS)).toEqual([]);
	});
});

group("canPush and writersOf", () => {
	const repo = { owner: "acme", repo: "proj" };

	/** Fake GitHub whose REST `/collaborators/{login}/permission` answers from `rest` (or 404). */
	function fakeGitHub(options: {
		rest?: Record<string, string | number>;
		pull?: Partial<Activity>;
		/** The base's active ruleset rules. */
		rules?: object[];
		/** Whether the PR merged and its base is gone. */
		merged?: boolean;
	}) {
		const calls: string[] = [];
		const client = new GitHubReader({
			readToken: "token",
			quota: "fail",
			now: () => 0,
			sleep: async () => {},
			warn: () => {},
			fetch: async (input, init) => {
				const path = new URL(String(input)).pathname;
				const direct = /^\/repos\/acme\/proj\/collaborators\/([^/]+)\/permission$/.exec(path);
				if (direct) {
					const name = decodeURIComponent(direct[1]!);
					calls.push(`rest:${name}`);
					return collaboratorPermission(options.rest?.[name]);
				}
				if (path === "/repos/acme/proj/branches/main" && !options.merged)
					return Response.json({ protection: { enabled: false } });
				if (path === "/repos/acme/proj/rules/branches/main") return Response.json(options.rules ?? []);
				if (path === "/repositories/1") return Response.json({ full_name: "acme/proj" });
				if (path.startsWith("/apps/")) {
					calls.push(path);
					const id = { rabbit: 7, frog: 8, "github-actions": 15368 }[path.slice("/apps/".length)];
					return id === undefined ? Response.json({ message: "Not Found" }, { status: 404 }) : Response.json({ id });
				}
				const body = JSON.parse(String(init?.body));
				// Nothing has reported on the head yet.
				if (String(body.query).includes("query RequiredPostersBatch("))
					return Response.json({ data: { repository: { c0: { statusCheckRollup: null } } } });
				if (String(body.query).includes("p1: pullRequest(number: 1)")) {
					const empty = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
					return Response.json({
						data: {
							repository: {
								p1: {
									state: options.merged ? "MERGED" : "OPEN",
									baseRefName: "main",
									headRefOid: HEAD,
									commits: {
										nodes: [{ commit: { oid: HEAD, committedDate: "2026-11-10T17:00:00Z" } }],
									},
									reviews: { ...empty, nodes: options.pull?.reviews ?? [] },
									reviewThreads: { ...empty, nodes: options.pull?.reviewThreads ?? [] },
									comments: { ...empty, nodes: options.pull?.comments ?? [] },
								},
							},
						},
					});
				}
				throw new Error(`unexpected request ${path}`);
			},
		});
		return { client, calls };
	}

	const user = (login: string, association: string, bot = false) => ({ login, bot, association });

	test("checks collaborator permission for CONTRIBUTOR and NONE via direct REST permission checks", async () => {
		const { client, calls } = fakeGitHub({
			rest: { owner: "admin", writer: "write", reader: "read", hidden: 403, broken: 500 },
		});
		for (const [login, association, pushes] of [
			["owner", "CONTRIBUTOR", true],
			["writer", "NONE", true],
			["reader", "CONTRIBUTOR", false],
			["stranger", "NONE", false],
		] as const)
			expect(await canPush(client, repo, user(login, association)), login).toBe(pushes);
		expect(calls).toEqual(["rest:owner", "rest:writer", "rest:reader", "rest:stranger"]);
		const unreadable = "cannot read the permission of hidden";
		for (const association of ["CONTRIBUTOR", "NONE"]) {
			// Default mode ("throw", used by landing gates) keeps unreadable permissions fatal for every association.
			await expect(canPush(client, repo, user("hidden", association))).rejects.toThrow(unreadable);
			// Contributor mode fails closed to false on 403, while MEMBER/COLLABORATOR and 500 still throw.
			expect(await canPush(client, repo, user("hidden", association), "contributor")).toBe(false);
		}
		for (const association of ["MEMBER", "COLLABORATOR"])
			await expect(canPush(client, repo, user("hidden", association), "contributor")).rejects.toThrow(unreadable);
		await expect(canPush(client, repo, user("broken", "CONTRIBUTOR"), "contributor")).rejects.toThrow();
	});

	test("short-circuits bots, OWNER, empty logins, and ghost without querying GitHub", async () => {
		const { client, calls } = fakeGitHub({});
		expect(await canPush(client, repo, user("kixelated", "OWNER"))).toBe(true);
		for (const given of [user("dependabot[bot]", "OWNER", true), user("", "OWNER"), user("ghost", "NONE")])
			expect(await canPush(client, repo, given)).toBe(false);
		expect(await canPush(client, repo, user("Ghost", "OWNER"))).toBe(false);
		expect(calls).toEqual([]);
	});

	test("authorOf resolves org owners masked as CONTRIBUTOR via REST permission and keeps ghost read-only", async () => {
		const { client, calls } = fakeGitHub({ rest: { kixelated: "admin", outside: "read" } });
		const base = { repo: { id: 1 } };
		const head = { repo: { id: 1 } };
		expect(
			await authorOf(client, repo, {
				user: { login: "kixelated", type: "User" },
				author_association: "CONTRIBUTOR",
				body: "Fix.",
				base,
				head,
			}),
		).toEqual({ login: "kixelated", bot: false, writer: true, body: "Fix.", inBase: true });
		expect(
			await authorOf(client, repo, {
				user: { login: "outside", type: "User" },
				author_association: "NONE",
				body: "Fork.",
				base,
				head: { repo: { id: 2 } },
			}),
		).toEqual({ login: "outside", bot: false, writer: false, body: "Fork.", inBase: false });
		expect(
			await authorOf(client, repo, {
				user: null,
				author_association: "NONE",
				body: "",
				base,
				head: { repo: null },
			}),
		).toEqual({ login: "ghost", bot: false, writer: false, body: "", inBase: false });
		expect(calls).toEqual(["rest:kixelated", "rest:outside"]);
	});

	test("readSignals and tookOver recognize org-owner decisions masked as CONTRIBUTOR and deduplicate per login", async () => {
		const { client, calls } = fakeGitHub({
			rest: { kixelated: "admin", reader: "read" },
			pull: {
				comments: [
					{
						...comment(
							{ __typename: "User", login: "kixelated" },
							"Maintainer decision: takeover",
							"2026-11-10T17:10:00Z",
							"1",
						),
						authorAssociation: "CONTRIBUTOR",
					},
					{
						...comment({ __typename: "User", login: "kixelated" }, "Follow-up note.", "2026-11-10T17:11:00Z", "2"),
						authorAssociation: "NONE",
					},
					{
						...comment(
							{ __typename: "User", login: "reader" },
							"Maintainer decision: ignore me",
							"2026-11-10T17:12:00Z",
							"3",
						),
						authorAssociation: "CONTRIBUTOR",
					},
					{
						...comment({ __typename: "User", login: "direct-owner" }, "Note.", "2026-11-10T17:13:00Z", "4"),
						authorAssociation: "NONE",
					},
					{
						...comment({ __typename: "User", login: "direct-owner" }, "Another.", "2026-11-10T17:14:00Z", "5"),
						authorAssociation: "OWNER",
					},
				],
			},
		});
		const found = (await readSignals(client, repo, [1])).get(1)!;
		expect(found.signals).toEqual([
			{
				kind: "decision",
				url: `${URL_}#issuecomment-1`,
				author: "kixelated",
				text: "Maintainer decision: takeover",
			},
		]);
		// kixelated appeared with CONTRIBUTOR and NONE -> queried once; direct-owner had OWNER -> never queried.
		expect(calls).toEqual(["rest:kixelated", "rest:reader"]);
		expect(await tookOver(client, repo, 1)).toBe(true);
	});

	test("Orchestrator decision: takeover never authorizes contributor takeover", async () => {
		const { client } = fakeGitHub({
			pull: {
				comments: [
					{
						...comment(person, "Orchestrator decision: takeover", "2026-11-10T17:10:00Z", "22"),
						authorAssociation: "OWNER",
					},
				],
			},
		});
		expect(await tookOver(client, repo, 1)).toBe(false);
	});

	const picks = (...bodies: [author: object, association: string, body: string][]) =>
		fakeGitHub({
			rest: { outsider: "read" },
			pull: {
				comments: bodies.map(([author, authorAssociation, body], index) => ({
					...comment(author, body, `2026-11-10T17:1${index}:00Z`, String(index)),
					authorAssociation,
				})),
			},
		}).client;

	test("a pick of a head to land holds nothing, while every other decision still does and picks nothing", async () => {
		const picked = picks([person, "OWNER", `Maintainer decision: land ${HEX}\n\nWorth the break.`]);
		expect((await readSignals(picked, repo, [1])).get(1)!.signals).toEqual([]);
		expect(await landPicked(picked, repo, 1, [HEX])).toBe(true);
		expect(await landPicked(picked, repo, 1, [OTHER, HEX.toUpperCase()])).toBe(true);
		expect(await landPicked(picked, repo, 1, [OTHER])).toBe(false);
		expect(await landPicked(picked, repo, 1, [])).toBe(false);
		for (const body of [
			"Maintainer decision: rename the flag before landing",
			`Maintainer decision: land ${HEX} once the flag is renamed`,
			`Maintainer decision: land ${HEX.slice(0, 12)}`,
		]) {
			const held = picks([person, "OWNER", body]);
			expect((await readSignals(held, repo, [1])).get(1)!.signals).toMatchObject([{ kind: "decision" }]);
			expect(await landPicked(held, repo, 1, [HEX])).toBe(false);
		}
	});

	test("a pick of an unreviewed head holds nothing and settles nothing a review asks", async () => {
		const client = picks([person, "OWNER", `Maintainer decision: land unreviewed ${HEX}`]);
		expect((await readSignals(client, repo, [1])).get(1)!.signals).toEqual([]);
		expect(await landPicked(client, repo, 1, [HEX])).toBe(false);
	});

	test("only a person who can push picks a head", async () => {
		const body = `Maintainer decision: land ${HEX}`;
		const outsider = { __typename: "User", login: "outsider" };
		for (const association of ["NONE", "CONTRIBUTOR"])
			expect(await landPicked(picks([outsider, association, body]), repo, 1, [HEX])).toBe(false);
		expect(await landPicked(picks([bot("helper"), "COLLABORATOR", body]), repo, 1, [HEX])).toBe(false);
		expect(await landPicked(picks([outsider, "NONE", body], [person, "OWNER", body]), repo, 1, [HEX])).toBe(true);
	});

	test("a finding posted before its required check starts holds when the base's rules name its app", async () => {
		const findings = (rules: object[], merged = false) => {
			const names = ["rabbit", "frog", "github-actions", "private"];
			const reviews = names.map((name) => review(name, bot(name), `[P1] By ${name}`, "2026-11-10T17:05:00Z"));
			const { client, calls } = fakeGitHub({ rules, merged, pull: { reviews } });
			return readSignals(client, repo, [1]).then((read) => ({
				authors: read.get(1)!.signals.map(({ author }) => author),
				calls,
			}));
		};
		const checks = (integration_id: number | null) => ({
			type: "required_status_checks",
			parameters: { required_status_checks: [{ context: "Rabbit", integration_id }] },
		});
		const workflows = {
			type: "workflows",
			parameters: { workflows: [{ repository_id: 1, path: ".github/workflows/review.yml" }] },
		};
		expect((await findings([checks(7)])).authors).toEqual(["rabbit[bot]"]);
		expect((await findings([workflows])).authors).toEqual(["github-actions[bot]"]);
		// Any workflow posts as Actions, so its required job names no reviewer, such as one only the queue runs.
		expect((await findings([checks(15368)])).authors).toEqual([]);
		// A check any app may post names no reviewer, and a merged PR's base may be gone.
		expect(await findings([checks(null)])).toEqual({ authors: [], calls: [] });
		expect(await findings([checks(7)], true)).toEqual({ authors: [], calls: [] });
	});

	test("landing readSignals throws on unreadable permissions, while contributor mode keeps NONE from shadowing MEMBER", async () => {
		const outsideOnly = fakeGitHub({
			rest: { outsider: 403 },
			pull: {
				comments: [
					{
						...comment(
							{ __typename: "User", login: "outsider" },
							"Maintainer decision: hold this",
							"2026-11-10T17:10:00Z",
							"1",
						),
						authorAssociation: "CONTRIBUTOR",
					},
				],
			},
		});
		// Landing read (default unreadable: "throw") must never silently drop a decision when permission is unreadable.
		await expect(readSignals(outsideOnly.client, repo, [1])).rejects.toThrow("cannot read the permission of outsider");
		// Contributor-facing status read fails closed to no decision when the token cannot read collaborators.
		expect(
			(await readSignals(outsideOnly.client, repo, [1], undefined, { unreadable: "contributor" })).get(1)!.signals,
		).toEqual([]);

		// Even in contributor mode, a NONE review before a MEMBER decision for the same login must not shadow MEMBER.
		const mixed = fakeGitHub({
			rest: { maintainer: 403 },
			pull: {
				reviews: [
					{
						...review("r1", { __typename: "User", login: "maintainer" }, "Note.", "2026-11-10T17:05:00Z"),
						authorAssociation: "NONE",
					},
				],
				comments: [
					{
						...comment(
							{ __typename: "User", login: "maintainer" },
							"Maintainer decision: keep waiting",
							"2026-11-10T17:10:00Z",
							"2",
						),
						authorAssociation: "MEMBER",
					},
				],
			},
		});
		await expect(readSignals(mixed.client, repo, [1], undefined, { unreadable: "contributor" })).rejects.toThrow(
			"cannot read the permission of maintainer",
		);
	});
});
