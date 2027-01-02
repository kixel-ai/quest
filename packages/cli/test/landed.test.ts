// `quest check --base`: a PR from a quest's branch deletes or edits its quest.

import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { closingCheck, landed, landingCheck, treeCheck } from "../src/pr/landed";
import { checkout, REFERENCE_LINE, stubFindings } from "../src/quest/setup";
import { committedCheckout } from "../src/quest/tree";
import { initRepository, REFERENCE_WARNING, Tree, TWO, tempDir } from "./fixture";

const FINDING = "neither deletes nor edits its quest since main";

/** The baseline tree committed on `main`, then checked out on `branch`. */
function repo(branch: string): Tree {
	const tree = Tree.committed();
	git(tree, "switch", "--quiet", "-c", branch);
	return tree;
}

function git(tree: Tree, ...args: string[]): string {
	return execFileSync("git", ["-C", tree.path, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function commit(tree: Tree, message: string) {
	git(tree, "add", "--all");
	git(tree, "commit", "--quiet", "--allow-empty", "-m", message);
}

test("a quest branch that deletes its quest passes", async () => {
	const tree = repo("quest/m0/epic/one");
	// Finishing a quest edits only what it blocked, never its epic's README.
	tree.remove("quest/m0/epic/one.md").write("quest/m0/epic/two.md", "# [S] Two\n\n## Goal\n\nAnother quest.\n");
	commit(tree, "finish one");
	expect(await tree.run("check", "--base", "main")).toEqual({
		code: 0,
		stdout: "quest: 4 documents ok\n",
		stderr: REFERENCE_WARNING,
	});
});

test("a quest branch that leaves its quest untouched is a finding", async () => {
	const tree = repo("quest/m0/epic/one");
	tree.write("src.ts", "work\n");
	commit(tree, "work");
	const out = await tree.run("check", "--base", "main");
	expect(out.code).toBe(1);
	expect(out.stderr).toBe(
		REFERENCE_WARNING +
			`quest: quest/m0/epic/one.md: branch quest/m0/epic/one ${FINDING}; a PR that finishes a quest deletes it and ` +
			"every link to it, and one that leaves work rewrites it to what remains (`quest guide`, Execution)\n",
	);
	// A plain check is unchanged.
	expect((await tree.run("check")).code).toBe(0);
});

test("the working tree counts, before it is committed", async () => {
	const tree = repo("quest/m0/epic/one");
	expect((await tree.run("check", "--base", "main")).stderr).toContain(FINDING);
	tree.append("quest/m0/epic/one.md", "\nMore.\n");
	expect((await tree.run("check", "--base", "main")).code).toBe(0);
});

test("an epic's branch, its README's path without .md, is checked against its README", async () => {
	const tree = repo("quest/m0/epic/README");
	expect((await tree.run("check", "--base", "main")).stderr).toContain(
		`quest/m0/epic/README.md: branch quest/m0/epic/README ${FINDING}`,
	);
	tree.append("quest/m0/epic/README.md", "\nMore.\n");
	expect((await tree.run("check", "--base", "main")).code).toBe(0);
});

test("a branch naming no quest at the merge base needs no edit", async () => {
	const tree = repo("quest/m0/epic/three");
	tree.write("src.ts", "work\n");
	commit(tree, "work");
	expect((await tree.run("check", "--base", "main")).code).toBe(0);
});

describe("new quests on implementation branches", () => {
	const ADDS = "adds a quest since main";
	const NEW = "# [S] New\n\n## Goal\n\nNew.\n";

	/** The paths of `check --base main`'s findings that a quest was added. */
	async function adds(tree: Tree, ...args: string[]): Promise<string[]> {
		const out = await tree.run("check", "--base", "main", ...args);
		return out.stderr
			.split("\n")
			.filter((line) => line.includes(ADDS))
			.map((line) => line.split(": ")[1]!);
	}

	test("refuses a committed, staged, or untracked new quest, pointing to the fix", async () => {
		const tree = repo("quest/m0/epic/one");
		tree.append("quest/m0/epic/one.md", "\nMore.\n");
		tree.write("quest/m0/epic/committed.md", NEW);
		commit(tree, "add one");
		tree.write("quest/m0/staged.md", NEW);
		git(tree, "add", "quest/m0/staged.md");
		tree.write("quest/m0/epic/untracked.md", NEW);
		const out = await tree.run("check", "--base", "main");
		expect(out.code).toBe(1);
		expect(out.stderr).toContain(
			`quest: quest/m0/epic/committed.md: branch quest/m0/epic/one ${ADDS}; fetch the latest PR base first, ` +
				"then do the work in this PR or file a GitHub issue for it; add quests only on quest-plan/* or quest-import/* branches\n",
		);
		expect((await adds(tree)).sort()).toEqual([
			"quest/m0/epic/committed.md",
			"quest/m0/epic/untracked.md",
			"quest/m0/staged.md",
		]);
	});

	test("refuses a new quest on a branch whose quest is not at the merge base", async () => {
		const tree = repo("quest/m0/epic/three");
		tree.write("quest/m0/epic/three.md", NEW);
		commit(tree, "plan three");
		expect(await adds(tree)).toEqual(["quest/m0/epic/three.md"]);
	});

	test("allows non-quest files under quest/ and edits to other quests' links", async () => {
		const tree = repo("quest/m0/epic/one");
		tree.remove("quest/m0/epic/one.md");
		tree.write("quest/m0/epic/two.md", tree.read("quest/m0/epic/two.md").replace(/\n## Required[\s\S]*$/, "\n"));
		tree.write("quest/AGENTS.md", "rules\n").write("quest/notes.txt", "notes\n");
		expect(await adds(tree)).toEqual([]);
	});

	test("allows rolling the claimed quest over to another milestone, with the READMEs it needs", async () => {
		const tree = repo("quest/m0/epic/one");
		// As a recurring quest does: rm and recreate with a rewritten body, unlike the original.
		tree.remove("quest/m0/epic/one.md");
		tree.write("quest/m1/epic/one.md", "# [S] One again\n\n## Goal\n\nNext round.\n");
		tree.write("quest/m1/README.md", "# Next\n\n## Goal\n\nLater.\n");
		tree.write("quest/m1/epic/README.md", "# Epic\n\n## Goal\n\nLater.\n");
		tree.write("quest/m1/extra.md", NEW);
		expect(await adds(tree)).toEqual(["quest/m1/extra.md"]);
		commit(tree, "roll over");
		expect(await adds(tree)).toEqual(["quest/m1/extra.md"]);
		// One deletion moves one quest, not several copies.
		tree.remove("quest/m1/extra.md").write("quest/m2/epic/one.md", NEW);
		expect(await adds(tree)).toEqual(["quest/m2/epic/one.md"]);
	});

	test("allows moving another quest, as quest mv does", async () => {
		const tree = repo("quest/m0/epic/one");
		tree.append("quest/m0/epic/one.md", "\nMore.\n");
		tree.remove("quest/m0/epic/two.md").write("quest/m0/two.md", TWO);
		expect(await adds(tree)).toEqual([]);
	});

	test("skips a quest the base already has, as from a squash-landed plan the branch was stacked on", async () => {
		const tree = Tree.committed();
		git(tree, "switch", "--quiet", "-c", "quest-plan/three");
		tree.write("quest/m0/epic/three.md", NEW);
		commit(tree, "plan three");
		git(tree, "switch", "--quiet", "-c", "quest/m0/epic/one");
		tree.append("quest/m0/epic/one.md", "\nMore.\n");
		commit(tree, "work");
		git(tree, "switch", "--quiet", "main");
		git(tree, "merge", "--quiet", "--squash", "quest-plan/three");
		commit(tree, "squash-land the plan");
		git(tree, "switch", "--quiet", "quest/m0/epic/one");
		expect(await adds(tree)).toEqual([]);
	});

	test("refuses a milestone README unrelated to the rollover, and a rollover that keeps the original", async () => {
		const tree = repo("quest/m0/epic/one");
		tree.write("quest/m1/epic/one.md", NEW).write("quest/m2/README.md", "# M2\n\n## Goal\n\nLater.\n");
		expect((await adds(tree)).sort()).toEqual(["quest/m1/epic/one.md", "quest/m2/README.md"]);
	});

	test("allows a committed move to another milestone, which git would see as a rename", async () => {
		const tree = repo("quest/m0/epic/one");
		tree.write("quest/m1/README.md", "# Next\n\n## Goal\n\nLater.\n");
		commit(tree, "m1 on main");
		git(tree, "branch", "--quiet", "-f", "main");
		tree.write("quest/m1/epic/README.md", tree.read("quest/m0/epic/README.md"));
		commit(tree, "m1 epic on main");
		git(tree, "branch", "--quiet", "-f", "main");
		git(tree, "mv", "quest/m0/epic/one.md", "quest/m1/epic/one.md");
		commit(tree, "move one");
		expect(await adds(tree)).toEqual([]);
	});

	test("custom branches can plan quests until they also change tracked files outside quest/", async () => {
		const tree = repo("feat/work");
		const file = "quest/m0/new.md";
		tree.write(file, NEW);
		expect((await tree.run("check", "--base", "main")).code).toBe(0);
		commit(tree, "plan");
		expect((await tree.run("check", "--base", "main")).code).toBe(0);
		tree.write("src.ts", "work");
		expect((await tree.run("check", "--base", "main")).code).toBe(0);
		git(tree, "add", "src.ts");
		expect(await adds(tree, "--branch", "fix/work")).toEqual([file]);
		commit(tree, "work");
		expect(await adds(tree, "--branch", "chore/work")).toEqual([file]);
		tree.remove(file).remove("quest/m0/epic/two.md").write("quest/m0/two.md", TWO);
		expect((await tree.run("check", "--base", "main")).code).toBe(0);
	});

	test("allows initial adoption alongside repository setup", async () => {
		const tree = new Tree(initRepository());
		commit(tree, "before Quest");
		git(tree, "switch", "-qc", "chore/adopt-quest");
		tree.write("quest/README.md", "# Quests\n\n## Goal\n\nPlan.\n").write("AGENTS.md", "Instructions.\n");
		commit(tree, "adopt Quest");
		expect(await tree.run("check", "--no-stubs", "--base", "main")).toMatchObject({ code: 0, stderr: "" });
	});

	test("allows planning and automation branches even alongside code", async () => {
		const tree = repo("work");
		tree.write("quest/m0/abc.md", NEW).write("src.ts", "work");
		commit(tree, "plan");
		for (const prefix of ["quest-plan", "quest-import", "quest-run", "quest-land", "quest-sync", "takeover"])
			expect(await adds(tree, "--branch", `${prefix}/new`), prefix).toEqual([]);
		expect(await adds(tree, "--branch", "quest/m0/epic/one")).toEqual(["quest/m0/abc.md"]);
	});

	test("a detached batch skips branch policy and a revert can only restore a deleted quest", async () => {
		const tree = Tree.committed();
		const file = "quest/m0/epic/two.md";
		tree.remove(file).write("src.ts", "work");
		commit(tree, "finish");
		git(tree, "switch", "-qc", "revert-finish");
		git(tree, "revert", "--no-edit", "HEAD");
		expect((await tree.run("check", "--base", "main")).code).toBe(0);
		expect(landed(tree.path, "main", { branch: "revert-finish", head: "HEAD" })).toEqual([]);
		expect(await adds(tree, "--branch", "fix/restore")).toEqual([file]);
		tree.write("quest/m0/new.md", NEW).append(file, "\n- [Extra](/quest/m0/new.md)\n");
		expect((await adds(tree)).sort()).toEqual([file, "quest/m0/new.md"]);
		expect((await tree.run("check", "--base", "main", "--branch", "")).code).toBe(0);
	});
});

describe("Maintainer waits on quest-import branches", () => {
	const DECISION =
		"\n## Waiting\n\n- Maintainer: pick an approach?\n  - First (Recommended) - faster\n  - Second - simpler\n";
	const PROSE = "\n## Waiting\n\n- Maintainer: decide later\n";
	const ACTION = "\n## Waiting\n\n- Maintainer (action): publish release\n- Maintainer (PC): plug in capture card\n";
	const OUTSIDE = "\n## Waiting\n\n- moq-dev/moq: upstream release lands\n";

	test("refuses plain Maintainer decision and prose waits added on quest-import/*, allowing actions and outside waits", async () => {
		const tree = repo("quest-import/issues");
		tree.write("quest/m0/epic/decision.md", `# [S] Decision\n\n## Goal\n\nWork.\n${DECISION}`);
		tree.write("quest/m0/epic/prose.md", `# [S] Prose\n\n## Goal\n\nWork.\n${PROSE}`);
		tree.write("quest/m0/epic/action.md", `# [S] Action\n\n## Goal\n\nWork.\n${ACTION}`);
		tree.write("quest/m0/epic/outside.md", `# [S] Outside\n\n## Goal\n\nWork.\n${OUTSIDE}`);
		const out = await tree.run("check", "--base", "main");
		expect(out.code).toBe(1);
		expect(out.stderr).toContain("quest/m0/epic/decision.md:9: branch quest-import/issues adds a 'Maintainer:' item");
		expect(out.stderr).toContain("quest/m0/epic/prose.md:9: branch quest-import/issues adds a 'Maintainer:' item");
		expect(out.stderr).not.toContain("action.md");
		expect(out.stderr).not.toContain("outside.md");
		// Plain check without --base and quest-plan/* are unchanged.
		expect((await tree.run("check")).code).toBe(0);
		expect((await tree.run("check", "--base", "main", "--branch", "quest-plan/issues")).code).toBe(0);
	});

	test("ignores unchanged preexisting Maintainer waits on main, but refuses new ones added to existing quests", async () => {
		const tree = Tree.committed();
		tree.append("quest/m0/epic/one.md", DECISION);
		commit(tree, "preexisting maintainer wait on main");
		git(tree, "switch", "--quiet", "-c", "quest-import/fold");
		tree.append("quest/m0/epic/one.md", "\n## Related\n\n- [Two](/quest/m0/epic/two.md) - context\n");
		const unchanged = await tree.run("check", "--base", "main");
		expect(unchanged).toEqual({ code: 0, stdout: "quest: 5 documents ok\n", stderr: REFERENCE_WARNING });
		tree.append("quest/m0/epic/two.md", PROSE);
		const added = await tree.run("check", "--base", "main");
		expect(added.code).toBe(1);
		expect(added.stderr).toContain("quest/m0/epic/two.md:");
		expect(added.stderr).toContain("adds a 'Maintainer:' item");
		expect(added.stderr).not.toContain("quest/m0/epic/one.md");
	});
});

test("--branch overrides the current branch", async () => {
	const tree = repo("local-name");
	expect((await tree.run("check", "--base", "main")).code).toBe(0);
	expect((await tree.run("check", "--base", "main", "--branch", "quest/m0/epic/two")).stderr).toContain(
		`quest/m0/epic/two.md: branch quest/m0/epic/two ${FINDING}`,
	);
});

test("the base is compared from its merge base, not its tip", async () => {
	const tree = repo("quest/m0/epic/two");
	// main moves on and edits the quest; the branch itself never touched it.
	git(tree, "switch", "--quiet", "main");
	tree.append("quest/m0/epic/two.md", "\nUpstream.\n");
	commit(tree, "upstream");
	git(tree, "switch", "--quiet", "quest/m0/epic/two");
	expect((await tree.run("check", "--base", "main")).stderr).toContain(FINDING);
});

describe("findings the merge base already had", () => {
	const CLOSES = "\n## Closes\n\n- [#1](https://github.com/o/r/issues/1)\n";
	const EPIC = "quest/m0/epic/README.md";
	const WARNING = `quest: warning: already at the merge base with release: ${EPIC}:`;

	/** A long-lived `release` whose unsized epic README holds a `## Closes` a newer rule rejects, on branch `branch`. */
	function release(branch = "fix"): Tree {
		const tree = Tree.committed();
		git(tree, "switch", "--quiet", "-c", "release");
		tree.append(EPIC, CLOSES);
		commit(tree, "predates the rule");
		git(tree, "switch", "--quiet", "-c", branch);
		return tree;
	}
	const check = (tree: Tree, ...args: string[]) => tree.run("check", "--base", "release", ...args);

	test("warn with --base and still fail without it", async () => {
		const tree = release();
		tree.write("src.ts", "work\n");
		commit(tree, "unrelated");
		const out = await check(tree);
		expect(out.stderr.split("\n").filter(Boolean)).toEqual([
			REFERENCE_WARNING.trimEnd(),
			expect.stringContaining(WARNING),
		]);
		expect(out).toMatchObject({ code: 0, stdout: "quest: 5 documents add no findings since release\n" });
		expect((await tree.run("check")).code).toBe(1);
	});

	test("still match once lines shift or change endings", async () => {
		const tree = release();
		tree.write(EPIC, tree.read(EPIC).replace("## Goal\n", "## Goal\n\nOne more line.\n").replaceAll("\n", "\r\n"));
		expect(await check(tree)).toMatchObject({ code: 0, stderr: expect.stringContaining(WARNING) });
	});

	test("do not hide a finding the branch introduces, committed or not", async () => {
		const tree = release();
		tree.append("quest/m0/epic/two.md", "\nSee [gone](/quest/m0/gone.md).\n");
		const out = await check(tree);
		expect(out.code).toBe(1);
		expect(out.stdout).toBe("");
		expect(out.stderr).toContain(WARNING);
		expect(out.stderr).toMatch(/^quest: quest\/m0\/epic\/two\.md:\d+: link does not resolve/m);
		commit(tree, "dangle");
		expect((await check(tree)).code).toBe(1);
	});

	test("resolve links through the merge base's symbolic links, as on disk", async () => {
		const tree = release();
		tree.write("real/a.md", "a\n").append("quest/m0/epic/two.md", "\nSee [a](/docs/a.md) and [gone](/dangling).\n");
		symlinkSync("real", join(tree.path, "docs"), "dir");
		symlinkSync("nowhere", join(tree.path, "dangling"));
		commit(tree, "links");
		git(tree, "branch", "--force", "release");
		const old = await check(tree);
		expect(old).toMatchObject({ code: 0, stderr: expect.stringContaining("link does not resolve: /dangling") });
		tree.remove("real/a.md");
		const out = await check(tree);
		expect(out.code).toBe(1);
		expect(out.stderr).toMatch(/^quest: quest\/m0\/epic\/two\.md:\d+: link does not resolve: \/docs\/a\.md/m);
		expect(out.stderr).not.toMatch(/^quest: quest\S+ link does not resolve: \/dangling/m);
	});

	test("resolve links through a symlinked directory without another symlink", async () => {
		const tree = release();
		tree.write("real/a.md", "a\n").append("quest/m0/epic/two.md", "\nSee [a](/docs/a.md).\n");
		symlinkSync("real", join(tree.path, "docs"), "dir");
		commit(tree, "directory link");
		git(tree, "branch", "--force", "release");
		expect((await check(tree)).code).toBe(0);
		tree.remove("real/a.md");
		expect((await check(tree)).code).toBe(1);
	});

	test("still match once an edit elsewhere renames another quest in their message", async () => {
		const quest = (title: string, rest: string) => `# [S] ${title}\n\n## Goal\n\nWork on ${title}.\n${rest}`;
		const requires = (name: string) => `\n## Required\n\n- [${name}](/quest/${name}.md) - first\n`;
		const tree = release();
		for (const name of ["a", "b", "c"]) tree.write(`quest/${name}.md`, quest(name, CLOSES));
		tree.write("quest/x.md", quest("x", requires("y"))).write("quest/y.md", quest("y", requires("x")));
		commit(tree, "duplicates and a cycle");
		git(tree, "branch", "--force", "release");
		tree.remove("quest/a.md").write("quest/d.md", quest("d", requires("y")));
		const { stderr } = await check(tree);
		const failing = stderr.split("\n").filter((line) => !line.startsWith("quest: warning:"));
		expect(failing.filter((line) => /also lists|Required cycle/.test(line))).toEqual([]);
		expect(stderr).toContain("Required cycle: quest/x.md -> quest/y.md -> quest/x.md");
	});

	test("still match a path collision once the quest it names is finished", async () => {
		const quest = "# [S] Quest\n\n## Goal\n\nWork.\n";
		const tree = release();
		for (const name of ["foo", "foo/a", "foo/b"]) tree.write(`quest/${name}.md`, quest);
		commit(tree, "collision");
		git(tree, "branch", "--force", "release");
		tree.remove("quest/foo/a.md");
		const { stderr } = await check(tree);
		expect(stderr).toContain(
			"quest: warning: already at the merge base with release: quest/foo.md: quest path collides",
		);
		expect(stderr).not.toContain("quest: quest/foo.md: quest path collides");
	});

	test("do not excuse a quest branch that leaves its quest untouched", async () => {
		const out = await check(release("quest/m0/epic/one"));
		expect(out.code).toBe(1);
		expect(out.stderr).toContain(WARNING);
		expect(out.stderr).toContain("quest: quest/m0/epic/one.md: branch quest/m0/epic/one neither deletes");
	});

	test("are read in a tree below the repository's top level", async () => {
		const outer = new Tree();
		const tree = new Tree(join(outer.path, "example"));
		release().copy(tree.path);
		rmSync(join(tree.path, ".git"), { recursive: true });
		symlinkSync("one.md", join(tree.path, "quest/m0/epic/alias.md"));
		initRepository(outer.path);
		commit(outer, "nested");
		git(outer, "branch", "release");
		expect(await check(tree)).toMatchObject({ code: 0, stderr: expect.stringContaining(WARNING) });
	});

	describe("in the repository's own files", () => {
		const STUB = ".claude/skills/quest-import/SKILL.md";
		const OTHER = ".claude/skills/quest-merge";

		/** An initialized `release` after `change`, on another branch. */
		async function installed(change: (tree: Tree) => void): Promise<Tree> {
			const tree = Tree.committed();
			expect((await tree.run("init")).code).toBe(0);
			change(tree);
			commit(tree, "release");
			git(tree, "branch", "release");
			git(tree, "switch", "--quiet", "-c", "fix");
			return tree;
		}

		test("a missing or edited stub warns, and another one fails", async () => {
			const tree = await installed((tree) => tree.write(STUB, "my own\n").remove(OTHER));
			const out = await check(tree);
			expect(out.code).toBe(0);
			expect(out.stderr).toContain(`${STUB} is not a Quest stub`);
			expect(out.stderr).toContain(`${OTHER}/SKILL.md: is missing`);
			const edited = ".agents/skills/quest-import/SKILL.md";
			tree.write(edited, "mine too\n");
			const worse = await check(tree);
			expect(worse.code).toBe(1);
			expect(worse.stderr).toContain(`quest: ${edited} is not a Quest stub`);
			expect(worse.stderr).not.toContain(`quest: ${STUB}`);
		});

		test("a stub this release added to an initialized repository warns, and deleting one fails only against a base", async () => {
			const added = [".claude/skills", ".agents/skills"].map((dir) => `${dir}/quest-audit`);
			const tree = await installed((tree) => {
				for (const dir of added) tree.remove(dir);
			});
			for (const args of [[], ["--base", "release", "--branch", "fix"]]) {
				const out = await tree.run("check", ...args);
				expect(out.code).toBe(0);
				for (const dir of added) expect(out.stderr).toMatch(new RegExp(`warning: .*${dir}/SKILL\\.md: is missing`));
			}
			tree.remove(OTHER);
			expect(await check(tree)).toMatchObject({
				code: 1,
				stderr: expect.stringContaining(`quest: ${OTHER}/SKILL.md: is missing`),
			});
			expect(await tree.run("check")).toMatchObject({
				code: 0,
				stderr: expect.stringContaining(`quest: warning: ${OTHER}/SKILL.md: is missing`),
			});
			tree.remove(".agents/skills");
			expect((await tree.run("check")).code).toBe(1);
		});

		test("adopting Quest without its stubs fails, as a bare check does", async () => {
			const tree = await installed((tree) => {
				tree.write("AGENTS.md", "# Agents\n").remove(".claude").remove(".agents");
			});
			tree.write("AGENTS.md", `${REFERENCE_LINE}\n`);
			expect(await check(tree)).toMatchObject({
				code: 1,
				stderr: expect.stringMatching(/^quest: \S+SKILL\.md: is missing/),
			});
		});

		test("root files that are not UTF-8 are read as on disk", async () => {
			const tree = await installed((tree) => {
				tree.remove(OTHER);
				writeFileSync(join(tree.path, "CLAUDE.md"), Buffer.from([0xe9, 0x0a]));
			});
			expect(await check(tree)).toMatchObject({ code: 0, stderr: expect.stringContaining("is missing") });
		});

		test("a lost reference line warns, and losing it fails", async () => {
			const lose = (tree: Tree) => tree.write("AGENTS.md", "# Agents\n");
			expect(await check(await installed(lose))).toMatchObject({
				code: 0,
				stderr: expect.stringContaining("no line starts with"),
			});
			expect((await check(lose(await installed(() => {})))).code).toBe(1);
		});

		test("a manifest problem warns wherever its line moves, and another one fails", async () => {
			const bad = '[tests.a]\ntier = "pr"\n';
			const tree = await installed((tree) => tree.write("quest.toml", bad));
			tree.write("quest.toml", `# Moved.\n${bad}`);
			expect(await check(tree)).toMatchObject({ code: 0, stderr: expect.stringContaining("missing `run`") });
			tree.write("quest.toml", `${bad}[tests.b]\ntier = "pr"\n`);
			const out = await check(tree);
			expect(out.code).toBe(1);
			expect(out.stderr).toContain("quest: quest.toml: [tests.b]: missing `run`");
			expect(out.stderr).not.toContain("quest: quest.toml: [tests.a]");
		});

		test("a missing flake warns though fewer tasks need it, and a linked one fails", async () => {
			const task = (name: string) => `[tests.${name}]\ntier = "pr"\nrun = "x"\n`;
			const tree = await installed((tree) => tree.write("quest.toml", task("a") + task("b")));
			tree.write("quest.toml", task("a"));
			expect(await check(tree)).toMatchObject({ code: 0, stderr: expect.stringContaining("Nix is needed by a, but") });
			symlinkSync("missing.nix", join(tree.path, "flake.nix"));
			expect((await check(tree)).code).toBe(1);
		});

		test("a missing mise.lock warns though more tasks need it, and another problem fails", async () => {
			const task = (name: string) => `[tests.${name}]\ntier = "pr"\nrun = "x"\ntoolchain = "mise"\n`;
			const tree = await installed((tree) => {
				tree.write("quest.toml", task("a"));
				tree.write("mise.toml", "[tools]\n");
			});
			tree.write("quest.toml", task("a") + task("b"));
			expect(await check(tree)).toMatchObject({
				code: 0,
				stderr: expect.stringContaining("mise is needed by a, b, but"),
			});
			tree.write("mise.toml", "[env]\n");
			expect((await check(tree)).code).toBe(1);
		});

		test("the merge base's stubs are read through its links", async () => {
			const tree = await installed((tree) => {
				tree.remove(".claude/skills").remove(".agents/skills/quest-merge");
				symlinkSync("../.agents/skills", join(tree.path, ".claude/skills"), "dir");
			});
			expect(committedCheckout(tree.path, "release").real(".claude/skills")).toBe(".agents/skills");
			expect(stubFindings(committedCheckout(tree.path, "release"))).toEqual(stubFindings(checkout(tree.path)));
			expect((await check(tree)).code).toBe(0);
		});
	});

	test("a base that is no commit fails even off a quest branch", async () => {
		expect((await release().run("check", "--base", "nope")).stderr).toContain("no merge base between nope and HEAD");
	});
});

test("a detached HEAD needs --branch", async () => {
	const tree = repo("quest/m0/epic/one");
	git(tree, "switch", "--quiet", "--detach");
	const out = await tree.run("check", "--base", "main");
	expect(out.code).toBe(1);
	expect(out.stderr).toContain("HEAD is not on a branch; pass --branch");
});

test("an unknown base fails", async () => {
	const out = await repo("quest/m0/epic/one").run("check", "--base", "nope");
	expect(out.code).toBe(1);
	expect(out.stderr).toContain("no merge base between nope and HEAD");
});

test("--branch without --base is a usage error", async () => {
	expect((await Tree.baseline().run("check", "--branch", "quest/m0/epic/one")).code).toBe(2);
});

describe("quest pr land's landing check", () => {
	/** Check `branch`'s tip in `tree` as `quest pr land` would, fetching from `tree` into `root`. */
	function inspect(tree: Tree, branch: string, root = tempDir(), closing = new Set<string>()) {
		const sha = git(tree, "rev-parse", branch).trim();
		return landingCheck(root)({
			remote: tree.path,
			base: "main",
			branch,
			sha,
			token: "token",
			closing,
			repository: "example/project",
		});
	}
	function inspectClosing(tree: Tree, branch: string, closing: ReadonlySet<string>, root = tempDir()) {
		return closingCheck(root)({
			remote: tree.path,
			headRemote: tree.path,
			base: "main",
			branch,
			token: "token",
			repository: "example/project",
			closing,
		});
	}

	test("closingCheck does no git work when there are no closing keywords", async () => {
		await expect(
			closingCheck("/path/that/does/not/exist")({
				remote: "/path/that/does/not/exist",
				base: "main",
				branch: "missing",
				token: "token",
				repository: "example/project",
				closing: new Set(),
			}),
		).resolves.toEqual([]);
	});

	test.each(["", "nested/"])("a deletion-only retirement would break a Required link under %s", async (prefix) => {
		const tree = Tree.committed();
		if (prefix) {
			tree.write("nested/file", "");
			git(tree, "mv", "quest", "nested/quest");
			commit(tree, "move tree");
		}
		const sha = git(tree, "rev-parse", "main").trim();
		const findings = await landingCheck(tempDir())({
			remote: tree.path,
			base: "main",
			branch: "quest/m0/epic/one",
			sha,
			token: "token",
			closing: new Set(),
			repository: "example/project",
			retire: `${prefix}quest/m0/epic/one.md`,
		});
		expect(findings).toContainEqual(
			expect.objectContaining({
				path: `${prefix}quest/m0/epic/two.md`,
				message: expect.stringContaining("link does not resolve"),
			}),
		);
	});

	describe("issues tracked by quests", () => {
		const owner = "quest/m0/epic/one.md";
		const sibling = "quest/m0/epic/two.md";
		const branch = "fix/one";
		const issue = "example/project#7";
		const link = "[issue](https://github.com/Example/Project/issues/7)";
		const closes = `\n## Closes\n\n- ${link}\n`;

		function tracked() {
			const tree = Tree.committed().append(owner, closes);
			commit(tree, "track issue");
			git(tree, "switch", "--quiet", "-c", branch);
			return tree;
		}

		function closing(tree: Tree, issues = [issue]) {
			return inspect(tree, branch, tempDir(), new Set(issues));
		}

		test.each(["unchanged", "drops Closes"])("refuses when the owning quest %s", async (change) => {
			const tree = tracked();
			if (change === "drops Closes") tree.write(owner, tree.read(owner).replace(closes, ""));
			commit(tree, "partial work");
			expect(await closing(tree)).toEqual([
				{
					path: owner,
					line: change === "unchanged" ? expect.any(Number) : null,
					message: expect.stringContaining(issue),
				},
			]);
			expect(await inspectClosing(tree, branch, new Set([issue]))).toEqual([
				expect.objectContaining({ path: owner, message: expect.stringContaining("survives the merge") }),
			]);
			expect(await closing(tree, ["another/project#7"])).toEqual([]);
		});

		test.each([
			["matched by filename", "quest/m0/one.md", "# [M] Reworked\n\n## Goal\n\nA different implementation.\n"],
			["mentions the issue", "quest/m0/epic/moved.md", `# [M] Reworked\n\n## Goal\n\nFinish ${link}.\n`],
			["keeps the title", "quest/m0/epic/moved.md", "# [M] One\n\n## Goal\n\nA different implementation.\n"],
			["keeps the goal", "quest/m0/epic/moved.md", "# [M] Reworked\n\n## Goal\n\nA quest.\n"],
		] as const)("refuses when the replacement quest %s", async (_reason, path, replacement) => {
			const tree = tracked();
			tree.remove(owner).write(path, replacement);
			tree.write(sibling, TWO.replace(/\n## Required[\s\S]*/, ""));
			commit(tree, "move and rewrite the quest");
			expect(git(tree, "diff", "--name-status", "-M", "main", branch)).not.toMatch(/^R/m);
			expect(await closing(tree)).toEqual([{ path, line: null, message: expect.stringContaining(issue) }]);
		});

		test("refuses a Git rename with a changed title and goal and no issue link", async () => {
			const tree = Tree.committed();
			const plan = `\n## Plan\n\n${"Keep this distinctive implementation plan in the moved quest.\n".repeat(8)}`;
			tree.append(owner, `${plan}${closes}`);
			commit(tree, "track issue with a plan");
			git(tree, "switch", "--quiet", "-c", branch);
			const path = "quest/m0/epic/moved.md";
			tree.remove(owner).write(path, `# [S] Another title\n\n## Goal\n\nChanged goal.\n${plan}`);
			tree.write(sibling, TWO.replace(/\n## Required[\s\S]*/, ""));
			commit(tree, "rename with a rewrite");
			expect(git(tree, "diff", "--name-status", "-M", "main", branch)).toMatch(/^R/m);
			expect(await closing(tree)).toEqual([{ path, line: null, message: expect.stringContaining(issue) }]);
		});

		test("refuses when a surviving quest takes over Closes", async () => {
			const tree = tracked()
				.remove(owner)
				.write(sibling, TWO.replace(/\n## Required[\s\S]*/, closes));
			commit(tree, "transfer issue to surviving quest");
			expect(await closing(tree)).toEqual([
				{ path: sibling, line: expect.any(Number), message: expect.stringContaining(issue) },
			]);
		});

		test("allows completion alongside an unrelated quest", async () => {
			const tree = tracked()
				.remove(owner)
				.write(sibling, TWO.replace(/\n## Required[\s\S]*/, ""));
			tree.write("quest/m0/epic/new.md", "# [S] New\n\n## Goal\n\nUnrelated work.\n");
			commit(tree, "finish the quest");
			expect(await closing(tree)).toEqual([]);
		});

		test("checks a surviving owner added to the base since the PR branched", async () => {
			const tree = repo(branch);
			tree.append(sibling, "\n## Plan\n\nWork on the sibling.\n");
			commit(tree, "topic change");
			git(tree, "switch", "--quiet", "main");
			tree.append(owner, closes);
			commit(tree, "base starts tracking the issue");
			expect(await closing(tree)).toEqual([
				{ path: owner, line: expect.any(Number), message: expect.stringContaining(issue) },
			]);
		});

		test("checks issue ownership despite an unrelated merge conflict", async () => {
			const tree = tracked();
			tree.append(sibling, "\n## Plan\n\nTopic work.\n").write("src.ts", "topic\n");
			commit(tree, "topic changes");
			git(tree, "switch", "--quiet", "main");
			tree.append(owner, "\n## Plan\n\nBase work.\n").write("src.ts", "base\n");
			commit(tree, "conflicting base changes");

			expect(() => git(tree, "merge-tree", "--write-tree", "main", branch)).toThrow();
			expect(await closing(tree, ["another/project#7"])).toEqual([]);
			expect(await closing(tree)).toEqual([
				{ path: owner, line: expect.any(Number), message: expect.stringContaining(issue) },
			]);
		});
	});

	describe("a quest's own branch that finishes its quest", () => {
		const owner = "quest/m0/epic/one.md";
		const sibling = "quest/m0/epic/two.md";
		const issue = "example/project#7";
		const closes = "\n## Closes\n\n- [issue](https://github.com/Example/Project/issues/7)\n";
		const owed = [{ path: owner, line: null, message: expect.stringContaining(`Add \`Closes ${issue}\``) }];

		/** A claim of the quest owning the issue, its branch deleting that quest beside `work`. */
		function finished(branch = "quest/m0/epic/one", work = true) {
			const tree = Tree.committed().append(owner, closes);
			commit(tree, "track issue");
			git(tree, "switch", "--quiet", "-c", branch);
			tree.remove(owner).write(sibling, TWO.replace(/\n## Required[\s\S]*/, ""));
			if (work) tree.write("src.ts", "done\n");
			return tree;
		}

		test("must close the issue the quest owned", async () => {
			const tree = finished();
			commit(tree, "finish");
			const branch = "quest/m0/epic/one";
			expect(await inspect(tree, branch)).toEqual(owed);
			expect(await inspect(tree, branch, tempDir(), new Set(["example/project#8"]))).toEqual(owed);
			expect(await inspect(tree, branch, tempDir(), new Set([issue]))).toEqual([]);
		});

		test("owes nothing when a remaining quest takes the issue over", async () => {
			const tree = finished();
			tree.append(sibling, closes);
			commit(tree, "hand over");
			expect(await inspect(tree, "quest/m0/epic/one")).toEqual([]);
		});

		test("owes nothing when it only moves the quest", async () => {
			const tree = finished();
			tree.write("quest/m0/one.md", "# [M] Reworked\n\n## Goal\n\nAnother goal.\n");
			commit(tree, "move");
			expect(await inspect(tree, "quest/m0/epic/one")).toEqual([]);
		});

		test("owes nothing when it changes only quests, abandoning the quest", async () => {
			const tree = finished(undefined, false);
			commit(tree, "abandon");
			expect(await inspect(tree, "quest/m0/epic/one")).toEqual([]);
		});

		test.each(["retire/quest/m0/epic/one", "fix/one"])("asks nothing of %s", async (branch) => {
			const tree = finished(branch);
			commit(tree, "delete");
			expect(await inspect(tree, branch)).toEqual([]);
		});
	});

	test("a sync exempts only quests inherited from another parent in local and committed checks", async () => {
		const tree = repo("upstream");
		const synced = "quest/m0/synced.md";
		const authored = "quest/m0/authored.md";
		const branch = "chore/sync";
		const body = "# [S] New\n\n## Goal\n\nNew.\n";
		tree.write(synced, body).write("src.ts", "upstream work");
		commit(tree, "upstream plan");
		git(tree, "switch", "-qc", branch, "main");
		git(tree, "merge", "--no-ff", "--no-commit", "upstream");
		tree.write(authored, body);
		commit(tree, "sync and add a quest in the merge");
		tree.append("src.ts", "more work");
		commit(tree, "follow-up");
		expect((await inspect(tree, branch)).map((f) => f.path)).toEqual([authored]);
		const local = await tree.run("check", "--base", "main");
		expect(local.stderr).toContain(`${authored}: branch ${branch} adds a quest`);
		expect(local.stderr).not.toContain(synced);
		tree.remove(synced).remove(authored);
		commit(tree, "drop both quests");
		tree.write(synced, body);
		expect((await tree.run("check", "--base", "main")).stderr).toContain(`${synced}: branch ${branch} adds a quest`);
		commit(tree, "author a new quest at the same path");
		expect((await inspect(tree, branch)).map((f) => f.path)).toEqual([synced]);
	});

	test("reports both an untouched quest and an added quest", async () => {
		const tree = repo("quest/m0/epic/one");
		tree.write("quest/m0/new.md", "# [S] New\n\n## Goal\n\nNew.\n");
		commit(tree, "add only");
		const findings = await inspect(tree, "quest/m0/epic/one");
		expect(findings.map((finding) => [finding.path, finding.message])).toEqual([
			["quest/m0/epic/one.md", expect.stringContaining("neither deletes nor edits its quest since origin/main")],
			["quest/m0/new.md", expect.stringContaining("adds a quest since origin/main")],
		]);
	});

	test("reads the committed head, not a working tree", async () => {
		const tree = repo("quest/m0/epic/one");
		commit(tree, "nothing");
		// An uncommitted edit in the remote's own checkout is not part of the head.
		tree.append("quest/m0/epic/one.md", "\nMore.\n");
		expect(await inspect(tree, "quest/m0/epic/one")).toHaveLength(1);
	});

	test.skipIf(process.platform === "win32")(
		"reports a malformed quest.toml in the head's tree, and Nix tasks without its flake.nix",
		async () => {
			const tree = repo("fix/manifest");
			tree.write("quest.toml", '[tests.a]\ntier = "pr"\nrun = "x"\nbogus = 1\n');
			commit(tree, "manifest");
			expect((await inspect(tree, "fix/manifest")).map((finding) => [finding.path, finding.message])).toEqual([
				["quest.toml", "[tests.a]: unknown key `bogus`"],
			]);
			tree.write("quest.toml", '[repo]\ntask_cache = "public"\n[tests.a]\ntier = "pr"\nrun = "x"\n');
			commit(tree, "valid manifest");
			expect((await inspect(tree, "fix/manifest")).map((finding) => finding.message)).toEqual([
				expect.stringContaining("Nix is needed by a, but there is no flake.nix at its root"),
			]);
			symlinkSync("missing.nix", join(tree.path, "flake.nix"));
			commit(tree, "dangling flake");
			expect((await inspect(tree, "fix/manifest")).map((finding) => finding.message)).toEqual([
				expect.stringContaining("Nix is needed by a, but flake.nix is a symlink, not a regular file at its root"),
			]);
			rmSync(join(tree.path, "flake.nix"));
			tree.write("flake.nix", "{ }\n");
			commit(tree, "uncached flake");
			expect((await inspect(tree, "fix/manifest")).map((finding) => finding.message)).toEqual([
				expect.stringContaining("nixConfig must list https://nix.kixel.quest in extra-substituters"),
			]);
			tree.write(
				"flake.nix",
				'{ nixConfig.extra-substituters = [ "https://nix.kixel.quest" ]; nixConfig.extra-trusted-public-keys = [ "nix.kixel.quest-2:VxG5pPqlpBKsAoH+pudaBvTehL5DRBbkMtblKZnK8qY=" ]; }\n',
			);
			commit(tree, "cached flake");
			expect(await inspect(tree, "fix/manifest")).toEqual([]);
			// The commit holds a symlink as its target's path, which quest check refuses too.
			tree.write("ci/tasks.toml", '[tests.a]\ntier = "pr"\nrun = "x"\n');
			rmSync(join(tree.path, "quest.toml"));
			symlinkSync("ci/tasks.toml", join(tree.path, "quest.toml"));
			commit(tree, "linked manifest");
			expect((await inspect(tree, "fix/manifest")).map((finding) => finding.message)).toEqual([
				"must be a regular file, not a symlink",
			]);
		},
	);

	/** A tree whose `main` had a dangling link when `branch` left it, checked out on `branch`. */
	function brokenAtFork(branch: string): Tree {
		const tree = Tree.committed();
		tree.append("quest/m0/epic/one.md", "\n## Related\n\n- [Gone](/quest/m0/gone.md) - missing\n");
		commit(tree, "dangling link on main");
		git(tree, "switch", "--quiet", "-c", branch);
		return tree;
	}

	/** Fix `main`'s dangling link after the branch left it, as a later landing would. */
	function fixMain(tree: Tree, branch: string) {
		git(tree, "switch", "--quiet", "main");
		git(tree, "revert", "--no-edit", "HEAD");
		git(tree, "switch", "--quiet", branch);
	}

	test("skips a finding the merge base had, though the base fixed it since", async () => {
		const tree = brokenAtFork("fix/behind");
		tree.write("src.ts", "work\n");
		commit(tree, "work");
		fixMain(tree, "fix/behind");
		expect(await inspect(tree, "fix/behind")).toEqual([]);
	});

	test("reports a finding a behind head adds", async () => {
		const tree = brokenAtFork("fix/other");
		tree.append("quest/m0/epic/two.md", "\n## Related\n\n- [Lost](/quest/m0/lost.md) - missing\n");
		commit(tree, "another dangling link");
		// Up to date, the merge base is the base tip.
		expect((await inspect(tree, "fix/other")).map((finding) => finding.path)).toEqual(["quest/m0/epic/two.md"]);
		fixMain(tree, "fix/other");
		const findings = await inspect(tree, "fix/other");
		expect(findings.map((finding) => finding.path)).toEqual(["quest/m0/epic/two.md"]);
	});

	test("reports a new entry whose finding reads like one the base fixed", async () => {
		const tree = Tree.committed();
		tree.append("quest/m0/epic/two.md", "\n## Waiting\n\n- nobody named\n");
		commit(tree, "unattributed wait on main");
		git(tree, "switch", "--quiet", "-c", "fix/swap");
		tree.write("quest/m0/epic/two.md", tree.read("quest/m0/epic/two.md").replace("nobody named", "someone else"));
		commit(tree, "swap the wait");
		fixMain(tree, "fix/swap");
		expect((await inspect(tree, "fix/swap")).map((finding) => finding.path)).toEqual(["quest/m0/epic/two.md"]);
	});

	test("reports an entry the head changed below its opening line", async () => {
		const tree = Tree.committed();
		tree.append("quest/m0/epic/two.md", "\n## Waiting\n\n- nobody named\n  for one reason\n");
		commit(tree, "unattributed wait on main");
		git(tree, "switch", "--quiet", "-c", "fix/continued");
		tree.write("quest/m0/epic/two.md", tree.read("quest/m0/epic/two.md").replace("one reason", "another"));
		commit(tree, "reword the wait");
		fixMain(tree, "fix/continued");
		expect((await inspect(tree, "fix/continued")).map((finding) => finding.path)).toEqual(["quest/m0/epic/two.md"]);
	});

	test("reports a link below an entry's opening line once the head edits the entry", async () => {
		const tree = Tree.committed();
		tree.append("quest/m0/epic/two.md", "\n## Plan\n\n- first step\n  after [Gone](/quest/m0/gone.md)\n");
		commit(tree, "dangling link on main");
		git(tree, "switch", "--quiet", "-c", "fix/entry");
		tree.write("quest/m0/epic/two.md", tree.read("quest/m0/epic/two.md").replace("first step", "next step"));
		commit(tree, "reword the step");
		// The base fixes the link by adding its target, which leaves the head's lines alone.
		git(tree, "switch", "--quiet", "main");
		tree.write("quest/m0/gone.md", "# [S] Gone\n\n## Goal\n\nBack.\n");
		commit(tree, "add the target");
		git(tree, "switch", "--quiet", "fix/entry");
		expect((await inspect(tree, "fix/entry")).map((finding) => finding.message)).toEqual([
			"link does not resolve: /quest/m0/gone.md",
		]);
	});

	test("skips a finding whose entry changed only its line endings", async () => {
		const tree = Tree.committed();
		const path = "quest/m0/epic/two.md";
		tree.write(
			path,
			`${tree.read(path)}\n## Plan\n\n- first step\n  after [Gone](/quest/m0/gone.md)\n`.replaceAll("\n", "\r\n"),
		);
		commit(tree, "dangling link on main, in CRLF");
		git(tree, "switch", "--quiet", "-c", "fix/endings");
		tree.write(path, tree.read(path).replaceAll("\r\n", "\n"));
		commit(tree, "LF");
		expect(await inspect(tree, "fix/endings")).toEqual([]);
	});

	test("skips a finding the base tip has that the head carries without merging it", async () => {
		const tree = repo("fix/stacked");
		git(tree, "switch", "--quiet", "main");
		tree.append("quest/m0/epic/one.md", "\n## Related\n\n- [Gone](/quest/m0/gone.md) - missing\n");
		commit(tree, "dangling link on main");
		git(tree, "switch", "--quiet", "fix/stacked");
		tree.write("src.ts", "work\n");
		commit(tree, "work");
		git(tree, "cherry-pick", "main");
		// The head carries main's change on its own commit, so the merge base is main's parent.
		expect(git(tree, "merge-base", "main", "fix/stacked")).toBe(git(tree, "rev-parse", "main~"));
		expect(await inspect(tree, "fix/stacked")).toEqual([]);
	});

	test("reports a head whose quest tree it cannot read, though its merge base had the same", async () => {
		const tree = Tree.committed();
		writeFileSync(join(tree.path, "quest/m0/epic/one.md"), Buffer.from([0xff, 0xfe, 0x0a]));
		commit(tree, "unreadable quest on main");
		git(tree, "switch", "--quiet", "-c", "fix/unreadable");
		tree.write("src.ts", "work\n");
		commit(tree, "work");
		fixMain(tree, "fix/unreadable");
		expect((await inspect(tree, "fix/unreadable")).map((finding) => finding.path)).toEqual(["quest"]);
	});

	test("reports one more of a finding the merge base had", async () => {
		const tree = brokenAtFork("fix/again");
		tree.append("quest/m0/epic/one.md", "- [Gone](/quest/m0/gone.md) - missing\n");
		commit(tree, "the same dangling link");
		fixMain(tree, "fix/again");
		expect((await inspect(tree, "fix/again")).map((finding) => finding.path)).toEqual(["quest/m0/epic/one.md"]);
	});

	test("passes a head that branched before the base adopted quests", async () => {
		const tree = new Tree(initRepository());
		tree.write("README.md", "hi\n");
		// A placeholder file or a symlink is no quest document.
		tree.write("quest/.gitkeep", "");
		symlinkSync("../README.md", join(tree.path, "quest/roadmap.md"));
		commit(tree, "init");
		git(tree, "switch", "--quiet", "-c", "fix/early");
		tree.write("src.ts", "work\n");
		commit(tree, "work");
		git(tree, "switch", "--quiet", "main");
		Tree.baseline().copy(tree.path);
		commit(tree, "adopt quests");
		git(tree, "switch", "--quiet", "fix/early");
		expect(await inspect(tree, "fix/early")).toEqual([]);
	});

	test("fetches into a checkout's repository, writing none of its refs", async () => {
		const tree = repo("quest/m0/epic/one");
		tree.write("src.ts", "work\n");
		commit(tree, "work");
		const local = Tree.committed();
		const refs = git(local, "for-each-ref");
		expect(await inspect(tree, "quest/m0/epic/one", local.path)).toHaveLength(1);
		expect(git(local, "for-each-ref")).toBe(refs);
		// The head's objects arrived in the checkout's repository.
		git(local, "cat-file", "-e", git(tree, "rev-parse", "quest/m0/epic/one").trim());
	});

	test("does not borrow a shallow checkout's history", async () => {
		const tree = repo("quest/m0/epic/one");
		tree.append("quest/m0/epic/one.md", "\nMore.\n");
		commit(tree, "edit");
		const shallow = tempDir();
		execFileSync("git", ["clone", "--quiet", "--depth=1", `file://${tree.path}`, shallow], { stdio: "ignore" });
		expect(await inspect(tree, "quest/m0/epic/one", shallow)).toEqual([]);
		// It fetched nothing into the shallow checkout.
		expect(() => git(new Tree(shallow), "cat-file", "-e", git(tree, "rev-parse", "main").trim())).toThrow();
	});

	test("does not write to a checkout it cannot write", async () => {
		const tree = repo("quest/m0/epic/one");
		tree.append("quest/m0/epic/one.md", "\nMore.\n");
		commit(tree, "edit");
		const local = Tree.committed();
		chmodSync(join(local.path, ".git/objects"), 0o555);
		try {
			expect(await inspect(tree, "quest/m0/epic/one", local.path)).toEqual([]);
		} finally {
			chmodSync(join(local.path, ".git/objects"), 0o755);
		}
	});

	test("a head that adopts quests is checked", async () => {
		const tree = new Tree(initRepository());
		tree.write("README.md", "hi\n");
		commit(tree, "init");
		git(tree, "switch", "--quiet", "-c", "adopt");
		Tree.baseline().copy(tree.path);
		tree.append("quest/m0/epic/one.md", "\n## Related\n\n- [Gone](/quest/m0/gone.md) - missing\n");
		commit(tree, "adopt quests");
		expect((await inspect(tree, "adopt")).map((finding) => finding.path)).toEqual(["quest/m0/epic/one.md"]);
	});

	test("a head that removes every quest is a finding", async () => {
		const tree = repo("fix/purge");
		git(tree, "rm", "--quiet", "-r", "quest");
		commit(tree, "purge");
		const findings = await inspect(tree, "fix/purge");
		expect(findings).toEqual([{ path: "quest", line: null, message: expect.stringContaining("no quest documents") }]);
	});

	test("refuses plain Maintainer waits introduced on quest-import/* while keeping preexisting and action waits", async () => {
		const decision =
			"\n## Waiting\n\n- Maintainer: pick an approach?\n  - First (Recommended) - faster\n  - Second - simpler\n";
		const tree = Tree.committed().append("quest/m0/epic/one.md", decision);
		commit(tree, "preexisting wait on main");
		git(tree, "switch", "--quiet", "-c", "quest-import/triage");
		tree.write(
			"quest/m0/epic/action.md",
			"# [S] Action\n\n## Goal\n\nWork.\n\n## Waiting\n\n- Maintainer (action): publish release\n",
		);
		commit(tree, "action wait only");
		expect(await inspect(tree, "quest-import/triage")).toEqual([]);
		tree.write("quest/m0/epic/unsettled.md", `# [S] Unsettled\n\n## Goal\n\nWork.\n${decision}`);
		commit(tree, "unsettled decision wait");
		expect(await inspect(tree, "quest-import/triage")).toEqual([
			{
				path: "quest/m0/epic/unsettled.md",
				line: 9,
				message: expect.stringContaining("branch quest-import/triage adds a 'Maintainer:' item in '## Waiting'"),
			},
		]);
		// Allowed on quest-plan/* branches.
		git(tree, "switch", "--quiet", "-c", "quest-plan/triage");
		expect(await inspect(tree, "quest-plan/triage")).toEqual([]);
	});

	test("a base without quests does not use them", async () => {
		const path = initRepository();
		const tree = new Tree(path);
		tree.write("README.md", "hi\n");
		commit(tree, "init");
		git(tree, "switch", "--quiet", "-c", "quest/m0/anything");
		tree.write("src.ts", "work\n");
		commit(tree, "work");
		expect(await inspect(tree, "quest/m0/anything")).toEqual([]);
	});

	test("reuses parsed base findings across landing checks sharing a base", async () => {
		const tree = repo("quest/m0/epic/one");
		tree.write("quest.toml", "invalid = [\n");
		commit(tree, "one");
		git(tree, "switch", "--quiet", "-c", "quest/m0/epic/two", "main");
		tree.write("quest.toml", "invalid = [\n");
		commit(tree, "two");
		const base = git(tree, "rev-parse", "main").trim();
		let baseReads = 0;
		const check = landingCheck(tempDir(), (dir, commit, removed, links) => {
			if (commit === base) baseReads++;
			return treeCheck(dir, commit, removed, links);
		});
		const input = (branch: string) => ({
			remote: tree.path,
			base: "main",
			branch,
			sha: git(tree, "rev-parse", branch).trim(),
			token: "token",
			repository: "example/project",
			closing: new Set<string>(),
		});
		await check(input("quest/m0/epic/one"));
		await check(input("quest/m0/epic/two"));
		expect(baseReads).toBe(1);
	});

	test("fails on a head the remote does not have, and leaves no scratch repository", async () => {
		const tree = repo("quest/m0/epic/one");
		// A temporary directory of its own, since other processes make and remove scratch repositories in the host's.
		const scratch = tempDir();
		const state = tempDir();
		// os.tmpdir() reads TMPDIR on Unix and TEMP or TMP on Windows.
		const names = ["TMPDIR", "TEMP", "TMP"] as const;
		const host = names.map((name) => process.env[name]);
		for (const name of names) process.env[name] = scratch;
		try {
			const check = landingCheck(state)({
				remote: tree.path,
				base: "main",
				branch: "quest/m0/epic/one",
				sha: "c".repeat(40),
				token: "token",
				repository: "example/project",
				closing: new Set(),
			});
			await expect(check).rejects.toThrow("git fetch failed");
		} finally {
			names.forEach((name, i) => {
				if (host[i] === undefined) delete process.env[name];
				else process.env[name] = host[i];
			});
		}
		expect(readdirSync(scratch)).toEqual([]);
	});
});
