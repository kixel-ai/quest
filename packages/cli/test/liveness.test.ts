import { expect, test } from "bun:test";
import { GitHub } from "@kixel-ai/quest-github/client";
import { checkWaits } from "../src/pr/liveness";
import { load } from "../src/quest/tree";
import { FakeGitHub, git } from "./claim-fakes";
import { Tree } from "./fixture";

test("a draft sees a side branch's deletion, but not a reused path that was later renamed", async () => {
	const tree = Tree.committed();
	const gone = "quest/m0/gone.md";
	const reused = "quest/m0/reused.md";
	tree.write(gone, "gone\n").write(reused, "first\n");
	const run = (...args: string[]) => git(tree.path, ...args);
	run("add", ".");
	run("commit", "-qm", "add quests");
	run("switch", "-qc", "finish");
	run("rm", "-q", gone, reused);
	run("commit", "-qm", "finish quests");
	run("switch", "-q", "main");
	tree.write("unrelated", "main\n");
	run("add", "unrelated");
	run("commit", "-qm", "advance main");
	run("merge", "--no-ff", "-qm", "merge finish", "finish");
	tree.write(reused, "# [S] New work\n\n## Goal\n\nWork.\n");
	run("add", reused);
	run("commit", "-qm", "reuse name");
	run("mv", reused, "quest/m0/new.md");
	run("commit", "-qm", "move new work");
	const drafts = [
		{
			branch: "feature",
			url: "https://github.com/example/project/pull/1",
			body: `## Waiting\n\n- Maintainer: after /${gone}, /${reused}, and /quest/m0/new.md.\n`,
		},
	];
	const waits = await checkWaits(
		tree.path,
		{ repository: { owner: "example", repo: "project" } },
		load(tree.path),
		drafts,
		{
			reader: async () => new GitHub(new FakeGitHub().deps()),
			today: "2026-12-26",
			now: 0,
			base: () => "HEAD",
			warn: () => {},
		},
	);
	expect(waits[0].waits[0].evidence).toEqual([
		{ kind: "quest-done", ref: `/${gone}`, detail: "deleted from the upstream default branch" },
	]);
});
