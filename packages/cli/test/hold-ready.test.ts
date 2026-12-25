// `quest ready`.

import { describe, expect, test } from "bun:test";
import { commit, git } from "@kixel-ai/quest-core/test/git-history";
import { finish, land, release, take } from "../src/pr/hold";
import type * as landedModule from "../src/pr/landed";
import { GitHubWrites } from "../src/pr/writes";
import { clean, FakePull, FORK, HEAD, PR, realCheck, refused, URL_ } from "./hold-fixture";
import { repository } from "./quest-repository";

describe("ready", () => {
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
		pull.body = "Summary.\n\n## Waiting\n\n- Pick one.";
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
			pull.body = "Updated.\n\n## Waiting\n\n- Pick one.";
			pull.draft = false;
			return [];
		});
		expect(pull.body.trim()).toBe("Updated.");
		expect(pull.writes).toEqual(["add quest:awaiting-pick", "edit body"]);
	});

	test("drops the Waiting section and marks the draft ready, keeping the hold", async () => {
		const pull = new FakePull();
		pull.draft = true;
		pull.body = "Summary.\n\n## Waiting\n\n1. Pick one.\n\n## Validation\n\nTests pass.";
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
			pull.body = "Summary.\n\n## Waiting\n\n- Pick one.";
			const { token } = (await take(PR, null, pull.deps()))!;
			const unpicked = () => land(PR, { sha: pull.head, unpicked: true, check: clean }, pull.deps());
			pull.before[step] = () => {
				throw new Error("GitHub fell over");
			};
			await expect(finish(PR, token, pull.deps(), clean)).rejects.toThrow("GitHub fell over");
			// Whatever landed, the section or the label still says a person picks it.
			expect(pull.body).toContain("## Waiting");
			pull.before = {};
			await finish(PR, token, pull.deps(), clean);
			// The session stopped before it released its hold, so it runs quest ready once more.
			expect(await finish(PR, token, pull.deps(), clean)).toMatchObject({ cleared: false });
			await release(PR, token, pull.deps());
			expect(pull.body).toBe("Summary.");
			expect(await refused(unpicked())).toContain("quest:awaiting-pick");

			// A push, such as a conflict's merge, confirms nothing.
			pull.head = "9".repeat(40);
			expect(await refused(unpicked())).toContain("quest:awaiting-pick");
			// Nor does a coordinator's pick, which `quest merge --auto` makes.
			const pick = { head: pull.head, method: null, direct: false };
			const auto = new GitHubWrites(pull.deps(), clean).pick(PR, pick, { unpicked: true });
			expect(await refused(auto)).toContain("without --auto");
			expect(pull.autoMerge).toBeNull();
			pull.labels = [];
			expect(await unpicked()).toMatchObject({ outcome: "armed" });
		},
	);

	test("quest merge removes quest:awaiting-pick once it lands the PR, and only warns when it cannot", async () => {
		for (const fails of [false, true]) {
			const pull = new FakePull();
			pull.pickLabelId = "P";
			pull.label("quest:awaiting-pick");
			if (fails)
				pull.before.removeLabelsFromLabelable = () => {
					throw new Error("no");
				};
			const warnings: string[] = [];
			const receipt = await land(PR, { sha: HEAD, check: clean }, pull.deps(warnings));
			expect(receipt).toEqual({ head: HEAD, outcome: "armed" });
			expect(pull.labels).toEqual(fails ? ["quest:awaiting-pick"] : []);
			expect(warnings).toEqual(
				fails ? [`${URL_} was picked, but quest:awaiting-pick is still on it: GitHub GraphQL error: no`] : [],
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
		pull.body = "Summary.\n\n## Waiting\n\n- Pick one.";
		pull.before.updatePullRequest = () => {
			pull.before = {};
			pull.edit(`${pull.body}\n\n## Decisions\n\n- Agent: kept x`);
		};
		await finish(PR, pull.label("quest:active")!, pull.deps(), clean);
		expect(pull.body).toBe("Summary.\n\n## Decisions\n\n- Agent: kept x");
	});

	test("without a token, marks a draft ready and leaves its body, while no session holds it", async () => {
		const pull = new FakePull();
		pull.draft = true;
		pull.body = "Summary.\n\n## Waiting\n\n1. Pick one.";
		expect(await finish(PR, null, pull.deps(), clean)).toEqual({ hold: null, cleared: false });
		expect(pull.draft).toBe(false);
		expect(pull.body).toBe("Summary.\n\n## Waiting\n\n1. Pick one.");
		expect(pull.writes).toEqual(["markPullRequestReadyForReview", "add quest:awaiting-pick"]);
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
