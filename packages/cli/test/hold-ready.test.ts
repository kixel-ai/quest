// `quest ready`.

import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { commit, git } from "@kixel-ai/quest-core/test/git-history";
import { GitHubReader } from "@kixel-ai/quest-github/client";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import type { Output } from "../src/commands/cli";
import { main } from "../src/main";
import { checkpoint } from "../src/pr/checkpoint";
import { release, take } from "../src/pr/hold-lock";
import { land } from "../src/pr/land-flow";
import type * as landedModule from "../src/pr/landed";
import { finish } from "../src/pr/ready";
import { sessionRecord } from "../src/pr/session-holds";
import { GitHubWrites } from "../src/pr/writes";
import { clone, tip, UPSTREAM, upstream } from "./claim-fakes";
import { clean, FakePull, FORK, HEAD, PR, realCheck, refused, URL_ } from "./hold-fixture";
import { repository } from "./quest-repository";

/** A repository App reader, while read GraphQL on the personal writer token is unavailable. */
function splitPersonalAndApp(pull: FakePull) {
	const base = pull.deps();
	const route: typeof globalThis.fetch = async (input, init) => {
		const headers = new Headers(init?.headers);
		const query =
			init?.body === undefined ? "" : String((JSON.parse(String(init.body)) as { query?: unknown }).query ?? "");
		if (
			new URL(String(input)).pathname === "/graphql" &&
			headers.get("authorization") === "Bearer personal" &&
			query.trimStart().startsWith("query")
		)
			return Response.json({ errors: [{ message: "personal GraphQL quota exhausted" }] }, { status: 403 });
		return base.fetch(input, init);
	};
	return {
		personal: { ...base, token: "personal", fetch: route },
		reader: new GitHubReader({ ...base, readToken: "app", fetch: route }),
	};
}

describe("pr hold --checkpoint", () => {
	/** A held PR whose branch is checked out with `hook` as its pre-push hook, and one new file staged. */
	function work(hook: string | null = null) {
		const bare = upstream();
		const dir = clone(UPSTREAM, { [UPSTREAM]: bare });
		const pull = new FakePull();
		git(dir, "switch", "-q", "-c", pull.branch);
		pull.head = commit(dir, { "a.txt": "a\n" });
		git(dir, "push", "-q", "origin", pull.branch);
		if (hook !== null) writeFileSync(join(dir, ".git", "hooks", "pre-push"), `#!/bin/sh\n${hook}\n`, { mode: 0o755 });
		mkdirSync(join(dir, ".tmp"));
		writeFileSync(join(dir, ".tmp", "notes"), "scratch\n");
		writeFileSync(join(dir, "b.txt"), "b\n");
		git(dir, "add", "b.txt");
		const run = (waiting: string, token: string | null = pull.label("quest:active") ?? null) =>
			checkpoint(dir, PR, token, waiting, pull.deps(), { remote: "origin", takeover: false });
		return { bare, dir, pull, run };
	}

	test.each([true, false])("CLI checkpoints a starter or the session's own hold (starter: %s)", async (starter) => {
		const { dir, pull } = work();
		pull.draft = starter;
		stubEnv("GH_TOKEN", "token");
		stubEnv("ANTIGRAVITY_CONVERSATION_ID", "checkpoint");
		stubGlobal("fetch", pull.deps().fetch);
		const out: Output = { stdout: () => {}, stderr: () => {} };
		const args = ["--root", dir, "pr", "hold", URL_];
		try {
			const record = sessionRecord(process.env, PR)!;
			if (starter) args.push("--takeover=starter");
			else {
				expect(await main(args, out)).toBe(0);
				expect(record.read()?.token).toBe("LabeledEvent_1");
			}
			expect(await main([...args, "--checkpoint", "stuck"], out)).toBe(0);
			expect(pull.body).toContain("- Maintainer: stuck");
			expect(pull.labels).toEqual([]);
			expect(record.read()).toBeNull();
		} finally {
			unstubAllEnvs();
			unstubAllGlobals();
		}
	});

	test("checkpoint keeps read GraphQL on the repository App when the personal quota is exhausted", async () => {
		const { dir, pull } = work();
		const token = pull.label("quest:active")!;
		const { personal, reader } = splitPersonalAndApp(pull);
		const result = await checkpoint(dir, PR, token, "stuck", personal, { remote: "origin", takeover: false }, reader);
		expect(result).toMatchObject({ commit: "created", push: "pushed" });
		expect(pull.body).toContain("- Maintainer: stuck");
	});

	test("commits all but .tmp, drafts, pushes, records the wait, and gives up the hold", async () => {
		const { bare, dir, pull, run } = work();
		expect(await run("which retry policy?")).toEqual({ commit: "created", push: "pushed", output: "" });
		expect(tip(bare, pull.branch)).toBe(git(dir, "rev-parse", "HEAD"));
		expect(git(dir, "show", "--name-only", "--format=", "HEAD")).toBe("b.txt");
		expect(pull.draft).toBe(true);
		expect(pull.body).toBe("Summary.\n\n## Waiting\n\n- Maintainer: which retry policy?\n");
		expect(pull.labels).toEqual([]);
	});

	test("commits the whole checkout from a subdirectory, where .gitignore lists .tmp", async () => {
		const { dir, pull } = work();
		mkdirSync(join(dir, "sub"));
		writeFileSync(join(dir, ".gitignore"), "/.tmp/\n");
		git(dir, "add", ".gitignore");
		writeFileSync(join(dir, "a.txt"), "edited\n");
		const token = pull.label("quest:active")!;
		await checkpoint(join(dir, "sub"), PR, token, "stuck", pull.deps(), { remote: "origin", takeover: false });
		expect(git(dir, "show", "--name-only", "--format=", "HEAD").split("\n")).toEqual([".gitignore", "a.txt", "b.txt"]);
	});

	test("refuses an untracked file, naming it, until it is added or ignored", async () => {
		const { dir, pull, run } = work();
		writeFileSync(join(dir, ".env.local"), "TOKEN=x\n");
		expect(await refused(run("stuck"))).toEndWith("before a checkpoint: .env.local");
		expect(git(dir, "rev-parse", "HEAD")).toBe(pull.head);
		expect(pull.writes).toEqual([]);
	});

	test("without a hold, turns auto-merge off before pushing, and leaves a PR its queue is testing alone", async () => {
		const armed = work();
		armed.pull.autoMerge = { enabledAt: "2026-10-21T12:00:00Z" };
		await armed.run("stuck", null);
		expect(armed.pull.autoMerge).toBeNull();
		const testing = work();
		testing.pull.queueEntry = { state: "AWAITING_CHECKS" };
		expect(await refused(testing.run("stuck", null))).toContain("is testing in the merge queue");
		expect(testing.pull.writes).toEqual([]);
		expect(git(testing.dir, "status", "--porcelain")).toContain("b.txt");
	});

	test("passes over a failed check once, never a secret, and says so in the wait", async () => {
		const failed = work(
			'[ -n "$QUEST_DRAFT_CHECKPOINT" ] || { echo "Permissions policy violation: unload is not allowed in this document." >&2; echo "lint failed" >&2; exit 1; }',
		);
		expect(await failed.run("moq-dev/moq: a release")).toMatchObject({ push: "skipped" });
		expect(failed.pull.body).toContain("- moq-dev/moq: a release (pushed with QUEST_DRAFT_CHECKPOINT=1");
		expect(tip(failed.bare, failed.pull.branch)).toBe(git(failed.dir, "rev-parse", "HEAD"));
		const secret = work('[ -n "$QUEST_DRAFT_CHECKPOINT" ] || { echo "check: secret found" >&2; exit 1; }');
		expect(await secret.run("stuck")).toMatchObject({
			push: "blocked",
			output: expect.stringContaining("secret found"),
		});
		expect(tip(secret.bare, secret.pull.branch)).toBe(secret.pull.head);
		expect(secret.pull.body).toContain("push blocked, so commit");
		expect(secret.pull.labels).toEqual([]);
	});

	test("a refused commit still drafts, records why, and gives up the hold", async () => {
		const { dir, pull, run } = work();
		writeFileSync(join(dir, ".git", "hooks", "pre-commit"), "#!/bin/sh\necho 'lint failed' >&2\nexit 1\n", {
			mode: 0o755,
		});
		expect(await run("stuck")).toEqual({ commit: "refused", push: "none", output: "lint failed" });
		expect(pull.draft).toBe(true);
		expect(pull.body).toContain("- Maintainer: stuck (commit refused, so its changes are only in the worktree)");
		expect(pull.labels).toEqual([]);
		expect(git(dir, "status", "--porcelain")).toContain("b.txt");
	});

	test("refuses another session's PR and a checkout of other work, writing nothing", async () => {
		const { dir, pull, run } = work();
		pull.label("quest:active");
		expect(await refused(run("stuck", null))).toContain("quest:active");
		git(dir, "switch", "-q", "--detach", "origin/main");
		pull.labels = [];
		expect(await refused(run("stuck"))).toContain(`is not ${pull.branch}`);
		pull.labels = [];
		// Any repository but the head's own, another fork included, would take the push and leave the PR without it.
		pull.fork = true;
		for (const url of [UPSTREAM, UPSTREAM.replace("example", "other")]) {
			git(dir, "remote", "set-url", "origin", url);
			expect(await refused(run("stuck", null))).toContain("head repository");
		}
		expect(pull.writes).toEqual([]);
		expect(git(dir, "status", "--porcelain")).toContain("b.txt");
	});

	test("refuses an unresolved merge, whose conflict markers it would commit", async () => {
		const { dir, pull, run } = work();
		git(dir, "switch", "-q", "-c", "side", "origin/main");
		commit(dir, { "a.txt": "other\n" });
		git(dir, "switch", "-q", pull.branch);
		expect(() => git(dir, "merge", "-q", "side")).toThrow();
		expect(await refused(run("which side wins?"))).toContain("resolve the merge conflicts in a.txt");
		expect(git(dir, "rev-parse", "HEAD")).toBe(pull.head);
		expect(pull.writes).toEqual([]);
	});
});

describe("ready", () => {
	test.each([false, true])("refuses malformed Review before ready, changed during check: %s", async (changed) => {
		const pull = new FakePull();
		pull.draft = true;
		const invalid = "## Review\n\n<!-- no flagged decisions -->";
		if (!changed) pull.body = invalid;
		const writes = new GitHubWrites(pull.deps(), async () => {
			expect(changed).toBe(true);
			pull.body = invalid;
			return [];
		});
		const reason = await refused(writes.ready(PR, null));
		expect(reason).toContain("<!-- no flagged decisions -->");
		expect(reason).toContain("## Validation");
		expect(pull.writes).toEqual([]);
		expect(pull.draft).toBe(true);
	});

	test("checks committed objects against the stacked base even after a local quest deletion", async () => {
		const dir = repository();
		const pull = new FakePull();
		const path = `${pull.branch}.md`;
		const goal = "## Goal\n\nWork.\n";
		const quest = `# [S] Example\n\n${goal}\n## Closes\n\n- [#9](https://github.com/example/project/issues/9)\n`;
		commit(dir, { "quest/README.md": `# Project\n\n${goal}`, "quest/m0/README.md": `# First\n\n${goal}` });
		pull.baseRef = "stack";
		git(dir, "switch", "-c", pull.baseRef);
		pull.base = commit(dir, { [path]: quest });
		git(dir, "switch", "-c", pull.branch);
		pull.head = commit(dir, {});
		git(dir, "rm", path);
		const check = realCheck(dir);
		const writes = new GitHubWrites(pull.deps(), (head) => check({ ...head, remote: dir }));
		pull.draft = true;
		pull.body = "Summary.\n\n## Waiting\n\n- [x] Pick one.";
		for (const held of [false, true]) {
			const token = held ? pull.label("quest:active")! : null;
			const reason = await refused(writes.ready(PR, token));
			expect(reason).toContain(`${URL_} head ${pull.head} fails quest check against stack`);
			expect(reason).toContain("neither deletes nor edits");
			if (token) expect(reason).toContain(`as token ${token}`);
			expect(pull.writes).toEqual([]);
		}
		const token = pull.events[0].id;
		pull.head = commit(dir, { [path]: quest.replace("Work.", "Remainder.") });
		pull.body = "Fixes #9";
		expect(await refused(writes.ready(PR, token))).toContain("survives the merge");
		expect(pull.writes).toEqual([]);
		pull.body = "Summary.";
		await writes.ready(PR, token);
		expect(pull.draft).toBe(false);
		pull.head = commit(dir, { [path]: null });
		pull.draft = true;
		await writes.ready(PR, token);
		expect(pull.draft).toBe(false);
	});

	test("ready and merge check against the live base tip when GitHub's recorded base lags it", async () => {
		const dir = repository();
		const pull = new FakePull();
		const path = `${pull.branch}.md`;
		const quest = "# [S] Example\n\n## Goal\n\nWork.\n";
		pull.base = commit(dir, {
			"quest/README.md": "# Project\n\n## Goal\n\nWork.\n",
			"quest/m0/README.md": "# First\n\n## Goal\n\nWork.\n",
			[path]: quest,
		});
		// Unlike the deleted quest, so Git pairs neither with it as a rename.
		const added = (name: string) => `# [L] ${name}\n\n## Goal\n\n${`Something else for ${name}.\n`.repeat(20)}`;
		// A longer ref that `git ls-remote` also matches.
		git(dir, "branch", "a/refs/heads/main");
		commit(dir, { "quest/m0/landed.md": added("landed") });
		git(dir, "switch", "-q", "-c", pull.branch);
		pull.head = commit(dir, { [path]: null });
		pull.draft = true;
		const check = (head: landedModule.LandingHead) => realCheck(dir)({ ...head, remote: dir });
		await finish(PR, null, pull.deps(), check);
		expect(pull.draft).toBe(false);
		await land(PR, { sha: pull.head, check }, pull.deps());
		// A quest the head itself adds is still refused.
		pull.autoMerge = null;
		pull.head = commit(dir, { "quest/m0/new.md": added("new") });
		const reason = await refused(land(PR, { sha: pull.head, check }, pull.deps()));
		expect(reason).toContain("quest/m0/new.md: branch");
		expect(reason).not.toContain("quest/m0/landed.md");
	});

	test.each(["feature", "quest-plan/x", "quest-import/x", "quest/m0/absent"])(
		"allows %s without editing a quest",
		async (branch) => {
			const dir = repository();
			const pull = new FakePull();
			pull.branch = branch;
			pull.draft = true;
			pull.base = commit(dir, { "quest/README.md": "# Project\n\n## Goal\n\nWork.\n" });
			pull.head = commit(dir, {});
			await finish(PR, null, pull.deps(), (head) => realCheck(dir)({ ...head, remote: dir }));
			expect(pull.draft).toBe(false);
		},
	);

	test.each([{ head: FORK }, { base: FORK }, { baseRef: "release" }, { branch: "quest/other" }, { body: "Fixes #9" }])(
		"refuses changed inputs %j before writing",
		async (change) => {
			const pull = new FakePull();
			pull.draft = true;
			const reason = await refused(
				finish(PR, null, pull.deps(), async () => {
					Object.assign(pull, change);
					return [];
				}),
			);
			expect(reason).toContain("during quest check");
			expect(pull.writes).toEqual([]);
		},
	);

	test("uses the latest body and draft state after checking", async () => {
		const pull = new FakePull();
		pull.draft = true;
		await finish(PR, pull.label("quest:active")!, pull.deps(), async () => {
			pull.body = "Updated.\n\n## Waiting\n\n- [x] Pick one.";
			pull.draft = false;
			return [];
		});
		expect(pull.body.trim()).toBe("Updated.");
		expect(pull.writes).toEqual(["add quest:awaiting-pick", "edit body"]);
	});

	test("drops the Waiting section and marks the draft ready, keeping the hold", async () => {
		const pull = new FakePull();
		pull.draft = true;
		pull.body = "Summary.\n\n## Waiting\n\n1. [x] Pick one.\n\n## Validation\n\nTests pass.";
		const hold = await take(PR, null, pull.deps());
		expect(await finish(PR, hold!.token, pull.deps(), clean)).toEqual({ hold, cleared: true });
		expect(pull.body).toBe("Summary.\n\n## Validation\n\nTests pass.");
		expect(pull.draft).toBe(false);
		expect(pull.labels).toEqual(["quest:active", "quest:awaiting-pick"]);
		expect(pull.writes.slice(-3)).toEqual(["markPullRequestReadyForReview", "add quest:awaiting-pick", "edit body"]);
	});

	test.each(["markPullRequestReadyForReview", "createLabel", "addLabelsToLabelable", "updatePullRequest"])(
		"a failure at %s, then a retry, still leaves the PR for a pick",
		async (step) => {
			const pull = new FakePull();
			pull.draft = true;
			pull.body = "Summary.\n\n## Waiting\n\n- [x] Pick one.";
			const { token } = (await take(PR, null, pull.deps()))!;
			const unpicked = () => land(PR, { sha: pull.head, auto: true, check: clean }, pull.deps());
			pull.before[step] = () => {
				throw new Error("GitHub fell over");
			};
			await expect(finish(PR, token, pull.deps(), clean)).rejects.toThrow("GitHub fell over");
			// Whatever landed, the section or the label still says a person picks it.
			expect(pull.body).toContain("## Waiting");
			pull.before = {};
			await finish(PR, token, pull.deps(), clean);
			// The session stopped before it released its hold, so it runs quest pr ready once more.
			expect(await finish(PR, token, pull.deps(), clean)).toMatchObject({ cleared: false });
			await release(PR, token, pull.deps());
			expect(pull.body).toBe("Summary.");
			expect(await refused(unpicked())).toContain("quest:awaiting-pick");

			// A push, such as a conflict's merge, confirms nothing.
			pull.head = "9".repeat(40);
			expect(await refused(unpicked())).toContain("quest:awaiting-pick");
			// Nor does a coordinator's pick, which `quest pr land` makes.
			const pick = { head: pull.head, method: null, direct: false };
			const auto = new GitHubWrites(pull.deps(), clean).pick(PR, pick);
			expect(await refused(auto)).toContain("quest pr land --pick");
			expect(pull.autoMerge).toBeNull();
			pull.labels = [];
			expect(await unpicked()).toMatchObject({ outcome: "armed" });
		},
	);

	test("a checked-off ## Waiting section keeps anyone from landing it until quest pr ready removes it", async () => {
		const pull = new FakePull();
		pull.body = "Summary.\n\n## Waiting\n\n- [x] Pick one.";
		const request = { sha: pull.head, check: clean };
		for (const auto of [true, false])
			expect(await refused(land(PR, { ...request, auto }, pull.deps()))).toContain(
				`still has a ## Waiting section, which no pick lands; run quest pr ready ${URL_}`,
			);
		expect([pull.writes, pull.comments, pull.autoMerge]).toEqual([[], [], null]);
		pull.body = "Summary.";
		expect(await land(PR, request, pull.deps())).toMatchObject({ outcome: "armed" });
	});

	test("a description too complex to read is neither made ready nor landed until it is simplified", async () => {
		const pull = new FakePull();
		pull.body = `Summary.\n\n${"- ".repeat(4000)}a`;
		const body = pull.body;
		const request = { sha: pull.head, check: clean };
		for (const auto of [true, false])
			expect(await refused(land(PR, { ...request, auto }, pull.deps()))).toContain(
				`too much Markdown to read, so simplify it, then run quest pr ready ${URL_}`,
			);
		pull.draft = true;
		expect(await refused(new GitHubWrites(pull.deps(), clean).ready(PR, null))).toContain("too much Markdown to read");
		expect([pull.writes, pull.draft, pull.body, pull.autoMerge]).toEqual([[], true, body, null]);
	});

	test("quest pr land --pick removes quest:awaiting-pick once it lands the PR, and only warns when it cannot", async () => {
		for (const fails of [false, true]) {
			const pull = new FakePull();
			pull.pickLabelId = "P";
			pull.label("quest:awaiting-pick");
			if (fails)
				pull.before.removeLabelsFromLabelable = () => {
					throw new Error("no");
				};
			const warnings: string[] = [];
			const receipt = await land(PR, { sha: HEAD, auto: false, check: clean }, pull.deps(warnings));
			expect(receipt).toEqual({ head: HEAD, outcome: "armed" });
			expect(pull.labels).toEqual(fails ? ["quest:awaiting-pick"] : []);
			expect(warnings).toEqual(
				fails
					? [
							`${URL_} was picked, but quest:awaiting-pick is still on it: GitHub HTTP 403 for /repos/example/project/issues/7/labels/quest%3Aawaiting-pick; no`,
						]
					: [],
			);
		}
	});

	test("quest:awaiting-pick stays when the landing is refused, and is no hold", async () => {
		const pull = new FakePull();
		pull.pickLabelId = "P";
		pull.label("quest:awaiting-pick");
		expect(await refused(land(PR, { sha: FORK, check: clean }, pull.deps()))).toContain("head moved");
		expect(pull.labels).toEqual(["quest:awaiting-pick"]);
		const hold = await take(PR, null, pull.deps());
		await release(PR, hold!.token, pull.deps());
		expect(pull.labels).toEqual(["quest:awaiting-pick"]);
	});

	test("dropping Waiting keeps an edit another session made just before the write", async () => {
		const pull = new FakePull();
		pull.body = "Summary.\n\n## Waiting\n\n- [x] Pick one.";
		pull.before.updatePullRequest = () => {
			pull.before = {};
			pull.edit(`${pull.body}\n\n## Decisions\n\n- Agent: kept x`);
		};
		await finish(PR, pull.label("quest:active")!, pull.deps(), clean);
		expect(pull.body).toBe("Summary.\n\n## Decisions\n\n- Agent: kept x");
	});

	test("ready keeps read GraphQL on the repository App when the personal quota is exhausted", async () => {
		const pull = new FakePull();
		pull.draft = true;
		pull.body = "Summary.\n\n## Waiting\n\n- [x] Pick one.";
		const token = pull.label("quest:active")!;
		const { personal, reader } = splitPersonalAndApp(pull);
		const writes = new GitHubWrites(personal, clean, async () => reader);
		expect(await writes.ready(PR, token)).toMatchObject({ cleared: true });
		expect(pull.draft).toBe(false);
		expect(pull.body).toBe("Summary.");
	});

	test("automatic landing keeps read GraphQL on the repository App when the personal quota is exhausted", async () => {
		const pull = new FakePull();
		pull.allowAutoMerge = null;
		const { personal, reader } = splitPersonalAndApp(pull);
		const writes = new GitHubWrites(personal, clean, async () => reader);
		expect(await writes.pick(PR, { head: pull.head, method: "merge", direct: true })).toMatchObject({
			outcome: "merged",
		});
	});

	test("automatic landing reads existing auto-merge activity with the head repository reader", async () => {
		const pull = new FakePull();
		pull.allowAutoMerge = null;
		pull.headRepository = "stranger/project";
		pull.fork = true;
		pull.autoMerge = { enabledAt: "2026-10-21T12:00:00Z" };
		const base = pull.deps();
		const fetch: typeof globalThis.fetch = async (input, init) => {
			const url = new URL(String(input));
			const token = new Headers(init?.headers).get("authorization");
			if (url.pathname === "/repos/stranger/project/activity") {
				if (token === "Bearer base") return Response.json({ message: "Not Found" }, { status: 404 });
				if (token === "Bearer fork")
					return Response.json([
						{
							activity_type: "push",
							after: pull.head,
							timestamp: "2026-10-21T11:00:00Z",
						},
					]);
			}
			return base.fetch(input, init);
		};
		const baseReader = new GitHubReader({ ...base, fetch, readToken: "base" });
		const forkReader = new GitHubReader({ ...base, fetch, readToken: "fork" });
		const writes = new GitHubWrites({ ...base, token: "personal", fetch }, clean, async (repository) =>
			repository.owner === "stranger" ? forkReader : baseReader,
		);
		expect(await writes.pick(PR, { head: pull.head, method: "merge", direct: true })).toMatchObject({
			outcome: "merged",
		});
	});

	test("a draft its starter holds without a token loses its settled Waiting section too", async () => {
		const pull = new FakePull();
		pull.draft = true;
		pull.body = "Summary.\n\n## Waiting\n\n1. [x] Pick one.";
		expect(await finish(PR, null, pull.deps(), clean)).toEqual({ hold: null, cleared: true });
		expect(pull.draft).toBe(false);
		expect(pull.body).toBe("Summary.");
		expect(pull.writes).toEqual(["markPullRequestReadyForReview", "add quest:awaiting-pick", "edit body"]);
	});

	test('under [repo] decisions = "orchestrator", dropping decision-only ## Waiting skips quest:awaiting-pick while physical actions still stamp it', async () => {
		const decisionOnly = new FakePull();
		decisionOnly.manifestText = '[repo]\ndecisions = "orchestrator"\n';
		decisionOnly.draft = true;
		decisionOnly.body = "Summary.\n\n## Waiting\n\n- [x] Maintainer: pick one.\n";
		expect(await finish(PR, null, decisionOnly.deps(), clean)).toEqual({ hold: null, cleared: false });
		expect(decisionOnly.draft).toBe(false);
		expect(decisionOnly.body).toBe("Summary.");
		expect(decisionOnly.labels).toEqual([]);
		expect(decisionOnly.writes).toEqual(["markPullRequestReadyForReview", "edit body"]);

		const physical = new FakePull();
		physical.manifestText = '[repo]\ndecisions = "orchestrator"\n';
		physical.draft = true;
		physical.body = "Summary.\n\n## Waiting\n\n- [x] Maintainer (action): configure DNS.\n";
		expect(await finish(PR, null, physical.deps(), clean)).toEqual({ hold: null, cleared: true });
		expect(physical.labels).toEqual(["quest:awaiting-pick"]);
		expect(physical.writes).toEqual(["markPullRequestReadyForReview", "add quest:awaiting-pick", "edit body"]);
	});

	test("refuses, writing nothing, while a maintainer item is open, and drops one another party had", async () => {
		const pull = new FakePull();
		pull.draft = true;
		const token = pull.label("quest:active")!;
		for (const open of [
			"- Maintainer: pick one.",
			"- maintainer: keep it?",
			"- [ ] Maintainer (action): press it.",
			"Ask whether to keep x.",
		]) {
			pull.body = `Summary.\n\n## Waiting\n\n- [x] Maintainer: settled.\n${open.startsWith("-") ? open : `\n- ${open}`}`;
			const message = await refused(finish(PR, token, pull.deps(), clean));
			expect(message).toContain(open.replace(/^- (\[ \] )?/, ""));
			expect(message).not.toContain("settled.\n-");
		}
		expect(pull.draft).toBe(true);
		expect(pull.writes).toEqual([]);
		// One added while the head was checked counts too.
		pull.body = "Summary.";
		const late = finish(PR, token, pull.deps(), async () => {
			pull.body = "Summary.\n\n## Waiting\n\n- Maintainer: wait.";
			return [];
		});
		expect(await refused(late)).toContain("Maintainer: wait.");
		expect(pull.writes).toEqual([]);
		pull.body = "Summary.\n\n## Waiting\n\n- example/other: it releases.";
		expect(await finish(PR, token, pull.deps(), clean)).toMatchObject({ cleared: true });
	});

	test("without a token, refuses while a session holds it", async () => {
		const pull = new FakePull();
		await take(PR, null, pull.deps());
		pull.draft = true;
		const writes = pull.writes.length;
		expect(await refused(finish(PR, null, pull.deps(), clean))).toContain("is held by quest:active");
		expect(pull.draft).toBe(true);
		expect(pull.writes).toHaveLength(writes);
	});
});
