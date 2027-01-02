// `quest start` and `quest unblocked --unclaimed`: claims on local bare
// remotes, with GitHub replayed in memory. URL rewrites (`insteadOf`) let a
// github.com remote name reach a local bare repository.

import { describe, expect, test } from "bun:test";
import {
	appendFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { Refusal, type Repository } from "@kixel-ai/quest-core/forge";
import { landedComment, QUEUE_APP } from "@kixel-ai/quest-github/claims";
import { GitHub } from "@kixel-ai/quest-github/client";
import { ago } from "@kixel-ai/quest-github/hold";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import { claims, openDrafts, resolvePulls } from "../src/pr/claims";
import { githubRepository, readRemote, remoteRepository } from "../src/pr/github";
import { abortQuest, type Claimed } from "../src/pr/start";
import {
	BRANCH,
	cli,
	clone,
	deps,
	FakeGitHub,
	FORK,
	git,
	land,
	ONE,
	type Pull,
	start,
	tip,
	UPSTREAM,
	upstream,
	worktreeOf,
} from "./claim-fakes";
import { configure, EPIC_README, initRepository, REFERENCE_WARNING, Tree, TWO, tempDir } from "./fixture";
import { KIXEL } from "./kixel-fakes";

describe("start on GitHub", () => {
	test("claims a free quest with an empty commit and a draft PR", async () => {
		const bare = upstream();
		const github = new FakeGitHub();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		const started = await start(work, github);

		expect(started).toEqual({
			branch: BRANCH,
			repositoryId: 1,
			sha: tip(bare),
			first: tip(bare),
			url: "https://github.com/example/project/pull/1",
			worktree: worktreeOf(work),
		});
		const base = git(bare, "rev-parse", "main");
		expect(git(bare, "rev-parse", `${started.sha}^`)).toBe(base);
		expect(git(bare, "rev-parse", `${started.sha}^{tree}`)).toBe(git(bare, "rev-parse", `${base}^{tree}`));
		expect(git(bare, "log", "-1", "--format=%B", started.sha)).toMatch(
			/^chore\(quest\): claim quest\/m0\/epic\/one\.md\n\nQuest-Claim: [0-9a-f]{16}$/,
		);
		expect(git(work, "status", "--porcelain")).toBe("");
		expect(git(work, "worktree", "list", "--porcelain")).not.toContain("locked");
		// The main clone stays on its default branch; the claim's worktree holds the branch.
		expect(git(work, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
		expect(git(worktreeOf(work), "symbolic-ref", "HEAD")).toBe(`refs/heads/${BRANCH}`);
		expect(git(worktreeOf(work), "rev-parse", "HEAD")).toBe(started.sha);
		expect(github.pulls).toMatchObject([
			{ base: "example/project", head: { ref: BRANCH, repo: { full_name: "example/project" } }, draft: true },
		]);
		expect(github.pulls[0].body).toBe(
			`Claims [${ONE}](https://github.com/example/project/blob/main/${ONE}).\n\n## Models\n\n- Size: S`,
		);
	});

	test("a checkout off the default branch switches to the claim, and no worktree is added", async () => {
		const bare = upstream();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		git(work, "switch", "-q", "-c", "other");
		const started = await start(work, new FakeGitHub());
		expect(started.worktree).toBeNull();
		expect(git(work, "symbolic-ref", "HEAD")).toBe(`refs/heads/${BRANCH}`);
		expect(git(work, "rev-parse", "HEAD")).toBe(started.sha);
		expect(existsSync(join(work, ".worktrees"))).toBe(false);
	});

	test("uses an external configured root without changing the main checkout's exclude", async () => {
		const bare = upstream();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		const external = tempDir();
		const exclude = join(work, ".git", "info", "exclude");
		const before = readFileSync(exclude, "utf8");
		stubEnv("QUEST_WORKTREES_DIR", external);
		try {
			const started = await start(work, new FakeGitHub());
			expect(started.worktree).not.toBeNull();
			expect(realpathSync.native(started.worktree!)).toContain(realpathSync.native(external));
			expect(readFileSync(exclude, "utf8")).toBe(before);
			expect(existsSync(join(work, ".worktrees"))).toBe(false);
		} finally {
			unstubAllEnvs();
		}
	});

	test("rejects a missing external root before publishing a claim", async () => {
		const bare = upstream();
		const github = new FakeGitHub();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		const missing = join(tempDir(), "not-mounted");
		stubEnv("QUEST_WORKTREES_DIR", missing);
		try {
			await expect(start(work, github)).rejects.toThrow(/worktree root does not exist/);
			expect(tip(bare)).toBe("");
			expect(github.pulls).toEqual([]);
			expect(existsSync(join(work, ".worktrees"))).toBe(false);
		} finally {
			unstubAllEnvs();
		}
	});

	test("a local branch from an earlier attempt gets a worktree, with a warning to replay only intended work", async () => {
		const bare = upstream();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		git(work, "switch", "-q", "-c", BRANCH);
		git(work, "commit", "-q", "--allow-empty", "-m", "unpushed attempt");
		git(work, "switch", "-q", "main");
		const before = git(work, "rev-parse", BRANCH);
		const warnings: string[] = [];
		const started = await start(work, new FakeGitHub(), warnings);
		expect(warnings).toEqual([
			`claimed, but local branch ${BRANCH} already exists from an earlier attempt; ` +
				`it is checked out in ${worktreeOf(work)}; do not merge divergent histories; ` +
				`replay only the intended work onto the claim commit ${started.sha} before pushing`,
		]);
		expect(started.worktree).toBe(worktreeOf(work));
		expect(git(work, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
		expect(git(started.worktree!, "symbolic-ref", "HEAD")).toBe(`refs/heads/${BRANCH}`);
		expect(git(work, "rev-parse", BRANCH)).toBe(before);
	});

	test("does not strand work committed on a detached HEAD at the expected path", async () => {
		const bare = upstream();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		const path = worktreeOf(work);
		git(work, "worktree", "add", "--detach", path, "main");
		appendFileSync(join(path, ONE), "work");
		git(path, "commit", "-qam", "local work");
		const tip = git(path, "rev-parse", "HEAD");
		await expect(start(work, new FakeGitHub())).rejects.toThrow(/refusing to adopt/);
		expect(git(path, "rev-parse", "HEAD")).toBe(tip);
	});

	test("retries recursive submodule initialization before attaching the claim branch", async () => {
		const bare = upstream();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		const sub = Tree.committed().path;
		const inner = Tree.committed().path;
		stubEnv("GIT_ALLOW_PROTOCOL", "file");
		for (const [repo, child] of [
			[sub, inner],
			[work, sub],
		] as const) {
			git(repo, process.platform === "win32" ? "submodule--helper" : "submodule", "add", "-q", child, "lib");
			git(repo, "commit", "-qm", "pin lib");
		}
		git(work, "push", "-q", "origin", "main");
		const github = new FakeGitHub();
		git(work, "config", "submodule.lib.url", join(work, "missing"));
		await expect(start(work, github)).rejects.toThrow(/no checkout is on/);
		const path = worktreeOf(work);
		expect(git(path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD");
		await abortQuest(work, ONE, "origin", deps(github));
		git(work, "config", "submodule.lib.url", sub);
		const started = await start(work, github);
		expect(started.worktree).toBe(path);
		expect(git(path, "rev-parse", "HEAD")).toBe(started.sha);
		expect(git(path, "symbolic-ref", "HEAD")).toBe(`refs/heads/${BRANCH}`);
		// Git for Windows sets core.autocrlf=true, so submodule checkout writes CRLF while Tree.committed writes LF.
		expect(readFileSync(join(path, "lib", "lib", ONE), "utf8").replaceAll("\r\n", "\n")).toBe(
			readFileSync(join(inner, ONE), "utf8"),
		);
	});

	test("protects the checkout's own default branch, which may differ from the upstream's", async () => {
		const bare = upstream();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		git(bare, "branch", "develop", "main");
		git(bare, "symbolic-ref", "HEAD", "refs/heads/develop");
		git(work, "fetch", "-q", "origin");
		git(work, "switch", "-q", "-c", "develop", "origin/develop");
		const started = await start(work, new FakeGitHub());
		expect(started.worktree).toBe(worktreeOf(work));
		expect(git(work, "symbolic-ref", "HEAD")).toBe("refs/heads/develop");
	});

	// Git for Windows keeps each branch as a file, so a name this long passes MAX_PATH in the bare repository.
	test.skipIf(process.platform === "win32")(
		"a branch too long for a filename still gets a worktree, named by its hash",
		async () => {
			const bare = upstream();
			const work = clone(UPSTREAM, { [UPSTREAM]: bare });
			const long = "a".repeat(245);
			land(work, {
				"quest/m0/epic/README.md": `${EPIC_README}- [Long](/quest/m0/epic/${long}.md)\n`,
				[`quest/m0/epic/${long}.md`]: "# [S] Long\n\n## Goal\n\nA long name.\n",
			});
			const branch = `quest/m0/epic/${long}`;
			const started = await start(work, new FakeGitHub(), [], `${branch}.md`);
			expect(started.worktree).toBe(worktreeOf(work, branch));
			expect(basename(started.worktree!).length).toBeLessThan(255);
			expect(git(started.worktree!, "symbolic-ref", "HEAD")).toBe(`refs/heads/${branch}`);
		},
	);

	test("says the claim stands when a worktree cannot be made", async () => {
		const bare = upstream();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		const path = worktreeOf(work);
		git(work, "worktree", "add", "-q", "-b", "other", path);
		const claims: Claimed[] = [];
		const failed = start(work, new FakeGitHub(), [], ONE, null, async (claim) => void claims.push(claim));
		await expect(failed).rejects.toThrow(
			/^claimed quest\/m0\/epic\/one\.md at https:\/\/github\.com\/example\/project\/pull\/1, but no checkout is on quest\/m0\/epic\/one: .*refusing to adopt/,
		);
		await expect(failed).rejects.toThrow("quest start --abort quest/m0/epic/one.md");
		// Its owner was recorded before the checkout, so the claim can be taken over once this session ends.
		const url = "https://github.com/example/project/pull/1";
		expect(claims).toEqual([{ branch: BRANCH, sha: tip(bare), first: tip(bare), url, repositoryId: 1 }]);
		expect(tip(bare)).not.toBe("");
		// Another branch's checkout at the expected path is left alone.
		expect(git(path, "symbolic-ref", "HEAD")).toBe("refs/heads/other");
	});

	test("reaches a fork's parent with the scheme a URL alias resolves to", async () => {
		const bare = upstream();
		const forkBare = upstream();
		const github = new FakeGitHub();
		github.fork("me/project");
		// `corp:me/project` expands to the fork's HTTPS URL, so the parent is read over HTTPS too.
		// The SSH form leads nowhere, so choosing it fails fast; pushes go to the fork's bare repository.
		const work = clone("corp:me/project.git", {
			[UPSTREAM]: bare,
			"git@github.com:example/project.git": join(tempDir(), "missing"),
		});
		git(work, "config", "url.https://github.com/.insteadOf", "corp:");
		git(work, "config", "remote.origin.pushurl", forkBare);
		const started = await start(work, github);
		expect(tip(forkBare)).toBe(started.sha);
	});

	test("replaces a branch whose tip a merged PR landed", async () => {
		const bare = upstream();
		git(bare, "branch", BRANCH, "main");
		const landed = tip(bare);
		const github = new FakeGitHub();
		github.closed("example/project", BRANCH, landed, true);
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });

		expect(await claims(work, "origin", [BRANCH], deps(github))).toEqual([]);
		const started = await start(work, github);
		expect(started.sha).not.toBe(landed);
		expect(tip(bare)).toBe(started.sha);
		expect(github.open_("example/project")).toMatchObject([{ head: { ref: BRANCH } }]);
	});

	/** A local `BRANCH` with two commits past main, as an earlier PR left it, checked out nowhere. */
	function leftover(work: string): { first: string; last: string } {
		git(work, "switch", "-q", "-c", BRANCH);
		git(work, "commit", "-q", "--allow-empty", "-m", "earlier one");
		const first = git(work, "rev-parse", "HEAD");
		git(work, "commit", "-q", "--allow-empty", "-m", "earlier two");
		const last = git(work, "rev-parse", "HEAD");
		git(work, "switch", "-q", "main");
		return { first, last };
	}

	test("a remainder starts from the base, not from the earlier PR's squash-merged local branch", async () => {
		const bare = upstream();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		const { last } = leftover(work);
		const github = new FakeGitHub();
		// GitHub deleted the remote branch when the earlier PR merged.
		github.closed("example/project", BRANCH, last, true);
		const warnings: string[] = [];
		const started = await start(work, github, warnings);
		expect(warnings).toEqual([]);
		expect(git(work, "rev-parse", BRANCH)).toBe(started.sha);
		expect(git(started.worktree!, "symbolic-ref", "HEAD")).toBe(`refs/heads/${BRANCH}`);
		expect(git(started.worktree!, "rev-parse", "HEAD")).toBe(started.sha);
		expect(git(work, "rev-list", "--count", `main..${BRANCH}`)).toBe("1");
	});

	test("a remainder starts from the base after the queue closed the earlier PR it landed", async () => {
		const bare = upstream();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		const { last } = leftover(work);
		const github = new FakeGitHub();
		// GitHub refused to move the head, so the queue closed the PR with its landing comment instead.
		const commit = git(bare, "rev-parse", "main");
		const body = landedComment("main", commit, last, "https://example");
		const marker = { author: { __typename: "Bot", login: QUEUE_APP }, body, lastEditedAt: null };
		github.closed("example/project", BRANCH, last, false).comments = [marker];
		github.compares.add(`${commit}...main`);
		const warnings: string[] = [];
		const started = await start(work, github, warnings);
		expect(warnings).toEqual([]);
		expect(git(work, "rev-parse", BRANCH)).toBe(started.sha);
		expect(git(work, "rev-list", "--count", `main..${BRANCH}`)).toBe("1");
	});

	test("a remainder takes over a stale branch another worktree has checked out, keeping its uncommitted changes", async () => {
		const bare = upstream();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		const elsewhere = join(tempDir(), "mine");
		git(work, "worktree", "add", "-q", "-b", BRANCH, elsewhere, "main");
		git(elsewhere, "commit", "-q", "--allow-empty", "-m", "earlier");
		writeFileSync(join(elsewhere, "scratch.txt"), "mine\n");
		// A staged edit whose file is restored in the working copy is kept too.
		const file = git(elsewhere, "ls-files").split("\n")[0];
		const original = readFileSync(join(elsewhere, file), "utf8");
		writeFileSync(join(elsewhere, file), `${original}staged\n`);
		git(elsewhere, "add", file);
		writeFileSync(join(elsewhere, file), original);
		const github = new FakeGitHub();
		github.closed("example/project", BRANCH, git(elsewhere, "rev-parse", "HEAD"), true);
		const warnings: string[] = [];
		const started = await start(work, github, warnings);
		expect(warnings).toEqual([]);
		expect(realpathSync.native(started.worktree!)).toBe(realpathSync.native(elsewhere));
		expect(git(elsewhere, "rev-parse", "HEAD")).toBe(started.sha);
		expect(existsSync(join(elsewhere, "scratch.txt"))).toBe(true);
		expect(git(elsewhere, "diff", "--cached", "--name-only")).toBe(file);
		expect(existsSync(join(work, ".worktrees"))).toBe(false);
	});

	test("a remainder takes over a stale branch the current checkout is on", async () => {
		const bare = upstream();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		const { last } = leftover(work);
		git(work, "switch", "-q", BRANCH);
		const github = new FakeGitHub();
		github.closed("example/project", BRANCH, last, true);
		const warnings: string[] = [];
		const started = await start(work, github, warnings);
		expect(warnings).toEqual([]);
		expect(started.worktree).toBeNull();
		expect(git(work, "symbolic-ref", "HEAD")).toBe(`refs/heads/${BRANCH}`);
		expect(git(work, "rev-parse", "HEAD")).toBe(started.sha);
	});

	test("a remainder from a checkout on another branch switches to the restarted branch", async () => {
		const bare = upstream();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		const { last } = leftover(work);
		git(work, "switch", "-q", "-c", "other");
		const github = new FakeGitHub();
		github.closed("example/project", BRANCH, last, true);
		const warnings: string[] = [];
		const started = await start(work, github, warnings);
		expect(warnings).toEqual([]);
		expect(git(work, "symbolic-ref", "HEAD")).toBe(`refs/heads/${BRANCH}`);
		expect(git(work, "rev-parse", "HEAD")).toBe(started.sha);
	});

	test("a merged PR head this clone never fetched still proves the local tip landed, by the forge's comparison", async () => {
		const bare = upstream();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		const { last } = leftover(work);
		const github = new FakeGitHub();
		// The queue pushed a fix before squash-merging, so the final head is not in this clone.
		const fetched = "f".repeat(40);
		github.closed("example/project", BRANCH, fetched, true);
		github.compares.add(`${last}...${fetched}`);
		const warnings: string[] = [];
		const started = await start(work, github, warnings);
		expect(warnings).toEqual([]);
		expect(git(work, "rev-parse", BRANCH)).toBe(started.sha);
	});

	test("a remainder from another branch returns the worktree that has the stale branch", async () => {
		const bare = upstream();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		const elsewhere = join(tempDir(), "mine");
		git(work, "worktree", "add", "-q", "-b", BRANCH, elsewhere, "main");
		git(elsewhere, "commit", "-q", "--allow-empty", "-m", "earlier");
		git(work, "switch", "-q", "-c", "other");
		const github = new FakeGitHub();
		github.closed("example/project", BRANCH, git(elsewhere, "rev-parse", "HEAD"), true);
		const warnings: string[] = [];
		const started = await start(work, github, warnings);
		expect(warnings).toEqual([]);
		expect(realpathSync.native(started.worktree!)).toBe(realpathSync.native(elsewhere));
		expect(git(elsewhere, "rev-parse", "HEAD")).toBe(started.sha);
	});

	test("a base that requires conventional titles still takes a plain heading, with a hint to rename the PR", async () => {
		const bare = upstream();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		writeFileSync(join(work, "release-plz.toml"), "");
		git(work, "add", "release-plz.toml");
		git(work, "commit", "-q", "-m", "release");
		git(work, "push", "-q", "origin", "HEAD:main");
		const warnings: string[] = [];
		const started = await start(work, new FakeGitHub(), warnings);
		expect(warnings).toEqual([expect.stringContaining(`quest pr edit ${started.url} --title`)]);
		expect(warnings[0]).toContain("release-plz.toml");
	});

	test("a base whose title policy cannot be read still records the claim, with a warning", async () => {
		const bare = upstream();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		land(work, { "quest.toml": "[repo]\nconventional_titles = true\n" });
		// Off the default branch, so the claim checks out nothing and only the policy read needs the blob.
		git(work, "switch", "-q", "-c", "other");
		// As a partial clone whose on-demand fetch fails.
		const blob = git(work, "rev-parse", "main:quest.toml");
		rmSync(join(work, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
		const warnings: string[] = [];
		const claims: Claimed[] = [];
		const started = await start(work, new FakeGitHub(), warnings, ONE, null, async (claim) => {
			expect(warnings).toEqual([]);
			claims.push(claim);
		});
		const { worktree, ...claim } = started;
		expect(claims).toEqual([claim]);
		expect(worktree).toBeNull();
		expect(git(work, "rev-parse", "HEAD")).toBe(tip(bare));
		expect(warnings).toEqual([
			expect.stringContaining(`claimed, but whether the base takes the title of ${started.url} is unknown: `),
		]);
	});

	test("a restart that would overwrite a local edit leaves the branch at its tip", async () => {
		const bare = upstream();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		const elsewhere = join(tempDir(), "mine");
		git(work, "worktree", "add", "-q", "-b", BRANCH, elsewhere, "main");
		const file = git(elsewhere, "ls-files").split("\n")[0];
		writeFileSync(join(elsewhere, file), "earlier\n");
		git(elsewhere, "commit", "-q", "-am", "earlier");
		const tipBefore = git(elsewhere, "rev-parse", "HEAD");
		writeFileSync(join(elsewhere, file), "edited\n");
		const github = new FakeGitHub();
		github.closed("example/project", BRANCH, tipBefore, true);
		await expect(start(work, github)).rejects.toThrow();
		expect(git(work, "rev-parse", BRANCH)).toBe(tipBefore);
		expect(readFileSync(join(elsewhere, file), "utf8")).toBe("edited\n");
		// Refused before the claim was pushed, so a retry is not told the quest is held.
		expect(tip(bare)).toBe("");
		expect(github.open_("example/project")).toEqual([]);
	});

	test("a PR merged into another branch does not make the local branch stale", async () => {
		const bare = upstream();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		const elsewhere = join(tempDir(), "mine");
		git(work, "worktree", "add", "-q", "-b", BRANCH, elsewhere, "main");
		git(elsewhere, "commit", "-q", "--allow-empty", "-m", "earlier");
		const github = new FakeGitHub();
		const earlier = git(elsewhere, "rev-parse", "HEAD");
		github.closed("example/project", BRANCH, earlier, true).into = "release";
		const warnings: string[] = [];
		await start(work, github, warnings);
		// Resumed as an earlier attempt, since the release landing may never have reached the default branch.
		expect(warnings.join("\n")).toContain("has diverged from the claim commit");
		expect(git(elsewhere, "rev-parse", "HEAD")).toBe(earlier);
	});

	test("a restart over a submodule whose pin the base moved is refused before any claim is pushed", async () => {
		const bare = upstream();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		const elsewhere = join(tempDir(), "mine");
		git(work, "worktree", "add", "-q", "-b", BRANCH, elsewhere, "main");
		git(elsewhere, "update-index", "--add", "--cacheinfo", `160000,${git(elsewhere, "rev-parse", "HEAD")},deps/lib`);
		git(elsewhere, "commit", "-q", "-m", "pin a submodule");
		mkdirSync(join(elsewhere, "deps/lib"), { recursive: true });
		writeFileSync(join(elsewhere, "deps/lib/.git"), "gitdir: nowhere\n");
		const github = new FakeGitHub();
		github.closed("example/project", BRANCH, git(elsewhere, "rev-parse", "HEAD"), true);
		await expect(start(work, github)).rejects.toThrow(/submodule deps\/lib at a pin the base has moved/);
		expect(tip(bare)).toBe("");
		expect(github.open_("example/project")).toEqual([]);
	});

	test("an unpushed attempt registered to a worktree that vanished is refused before any claim is pushed", async () => {
		const bare = upstream();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		const elsewhere = join(tempDir(), "mine");
		git(work, "worktree", "add", "-q", "-b", BRANCH, elsewhere, "main");
		git(elsewhere, "commit", "-q", "--allow-empty", "-m", "unpushed attempt");
		rmSync(elsewhere, { recursive: true });
		const github = new FakeGitHub();
		await expect(start(work, github)).rejects.toThrow(/no longer exists; run git worktree prune/);
		expect(tip(bare)).toBe("");
		expect(github.open_("example/project")).toEqual([]);
	});

	test("a local branch the base already holds restarts at the claim with no warning", async () => {
		const bare = upstream();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		git(work, "branch", BRANCH);
		const warnings: string[] = [];
		const started = await start(work, new FakeGitHub(), warnings);
		expect(warnings).toEqual([]);
		expect(git(work, "rev-parse", BRANCH)).toBe(started.sha);
	});

	test("a local branch above or below the claim's name blocks it before publication", async () => {
		const bare = upstream();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		const github = new FakeGitHub();
		for (const conflict of ["quest/m0/epic", `${BRANCH}/child`]) {
			git(work, "branch", conflict);
			const before = git(work, "rev-parse", conflict);
			await expect(start(work, github)).rejects.toThrow(`local branch ${conflict} conflicts with ${BRANCH}`);
			expect(git(work, "rev-parse", conflict)).toBe(before);
			git(work, "branch", "-q", "-D", conflict);
		}
		expect(tip(bare)).toBe("");
		expect(github.pulls).toEqual([]);
	});

	test("a local branch with commits past its merged PR is refused before any claim is pushed", async () => {
		const bare = upstream();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		const { first, last } = leftover(work);
		const github = new FakeGitHub();
		github.closed("example/project", BRANCH, first, true);
		await expect(start(work, github)).rejects.toThrow(/has commits after .* merged, which no merged PR covers/);
		expect(tip(bare)).toBe("");
		expect(github.open_("example/project")).toEqual([]);
		expect(git(work, "rev-parse", BRANCH)).toBe(last);
	});

	test("a branch whose PR closed unmerged, or that moved on after merging, still holds its quest", async () => {
		const bare = upstream();
		git(bare, "branch", BRANCH, "main");
		const github = new FakeGitHub();
		const closed = github.closed("example/project", BRANCH, tip(bare), false);
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		const held = new Refusal(`${ONE} is held by branch ${BRANCH}, with no open PR`);
		await expect(start(work, github)).rejects.toThrow(held);

		// A merged PR whose head is no longer the tip: the work pushed since has not landed.
		Object.assign(closed, { merged_at: closed.updated_at, head: { ...closed.head, sha: "0".repeat(40) } });
		await expect(start(work, github)).rejects.toThrow(held);
		expect(tip(bare)).toBe(git(bare, "rev-parse", "main"));
	});

	test("a fork replaces its own branch that a merged PR landed", async () => {
		const bare = upstream();
		const forkBare = upstream();
		git(forkBare, "branch", BRANCH, "main");
		const github = new FakeGitHub();
		github.fork("me/project");
		github.closed("me/project", BRANCH, tip(forkBare), true);
		const work = clone(FORK, { [FORK]: forkBare, [UPSTREAM]: bare });

		const started = await start(work, github);
		expect(tip(forkBare)).toBe(started.sha);
		expect(tip(bare)).toBe("");
	});

	test("pushes where the push URL points, as a fork, when the remote fetches from upstream", async () => {
		const bare = upstream();
		const forkBare = upstream();
		const github = new FakeGitHub();
		github.fork("me/project");
		const forkSsh = "git@github.com:me/project.git";
		const work = clone(UPSTREAM, { [UPSTREAM]: bare, [forkSsh]: forkBare });
		git(work, "config", "remote.origin.pushurl", forkSsh);

		const started = await start(work, github);
		expect(tip(forkBare)).toBe(started.sha);
		expect(tip(bare)).toBe("");
		expect(github.pulls).toMatchObject([
			{ base: "example/project", head: { ref: BRANCH, repo: { full_name: "me/project" } } },
		]);
		// The fork's branch is seen as a claim even before its PR is listed.
		github.pulls.length = 0;
		expect(await claims(work, "origin", [BRANCH], deps(github))).toEqual([
			{ branch: BRANCH, url: null, pull: null, contributor: null },
		]);
	});

	test("refuses a quest a fork's PR claims, and says whether it was handed back", async () => {
		const bare = upstream();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		const github = new FakeGitHub();
		const pull = github.open("example/project", BRANCH, "someone/project");
		const attempt = () => start(work, github);

		await expect(attempt()).rejects.toThrow(`${ONE} is held by ${pull.html_url} (draft, last active just now)`);
		pull.body = "Work so far.\n\n## Waiting\n\n1. Which name?\n";
		await expect(attempt()).rejects.toThrow(`held by ${pull.html_url} (draft, waiting,`);
		pull.draft = false;
		await expect(attempt()).rejects.toThrow(`held by ${pull.html_url} (ready for review,`);
		expect(tip(bare)).toBe("");
	});

	test("two claimers race: one push wins and the other is refused", async () => {
		const bare = upstream();
		const github = new FakeGitHub();
		const [a, b] = [clone(UPSTREAM, { [UPSTREAM]: bare }), clone(UPSTREAM, { [UPSTREAM]: bare })];
		const results = await Promise.allSettled([start(a, github), start(b, github)]);

		const won = results.filter((result) => result.status === "fulfilled");
		const lost = results.filter((result) => result.status === "rejected");
		expect(won).toHaveLength(1);
		expect(lost).toHaveLength(1);
		expect((lost[0] as PromiseRejectedResult).reason).toBeInstanceOf(Refusal);
		expect(tip(bare)).toBe((won[0] as PromiseFulfilledResult<{ sha: string }>).value.sha);
		expect(github.open_("example/project")).toHaveLength(1);
	});

	test("a fork PR opened first keeps the claim; the later PR closes and its branch goes", async () => {
		const bare = upstream();
		const github = new FakeGitHub();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		let fork: Pull | undefined;
		github.onCreate = () => {
			github.onCreate = undefined;
			fork = github.open("example/project", BRANCH, "someone/project", {
				created_at: new Date(Date.now() - 3_600_000).toISOString(),
			});
		};

		await expect(start(work, github)).rejects.toThrow(
			`${fork?.html_url ?? "https://github.com/example/project/pull/2"} claimed ${ONE} first; closed https://github.com/example/project/pull/1`,
		);
		expect(github.open_("example/project").map((pull) => pull.number)).toEqual([2]);
		expect(tip(bare)).toBe("");
	});

	/** Refuse deletions on `bare`, as a remote that fails partway through a rollback. */
	const keepBranches = (bare: string) => configure(bare, { "receive.denyDeletes": "true" });

	test("a lost race closes the later PR even when its branch cannot be deleted", async () => {
		const bare = upstream();
		const github = new FakeGitHub();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		keepBranches(bare);
		github.onCreate = () => {
			github.onCreate = undefined;
			github.open("example/project", BRANCH, "someone/project", {
				created_at: new Date(Date.now() - 3_600_000).toISOString(),
			});
		};
		const lost = start(work, github);
		await expect(lost).rejects.toThrow(Refusal);
		await expect(lost).rejects.toThrow(/pull\/2 claimed .* first; .*was not deleted from origin.*quest start --abort/s);
		expect(github.open_("example/project").map((pull) => pull.number)).toEqual([2]);
	});

	test("a failed race check or open reports its own error first, whatever the rollback did", async () => {
		const bare = upstream();
		const github = new FakeGitHub();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		keepBranches(bare);
		github.onCreate = () => {
			github.unlisted = true;
		};
		await expect(start(work, github)).rejects.toThrow(/^GitHub HTTP 403 .*was not deleted from origin/s);
		expect(github.pulls.map((pull) => pull.state)).toEqual(["closed"]);

		const refusing = new FakeGitHub();
		refusing.refusing = true;
		const other = upstream();
		keepBranches(other);
		await expect(start(clone(UPSTREAM, { [UPSTREAM]: other }), refusing)).rejects.toThrow(
			/^GitHub HTTP 422 .*was not deleted from origin/s,
		);
	});

	test("release closes the draft an interrupted release left without a branch, only while it holds no work", async () => {
		const bare = upstream();
		const github = new FakeGitHub();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		const { sha, worktree } = await start(work, github);
		const [pull] = github.pulls;
		git(bare, "update-ref", "-d", `refs/heads/${BRANCH}`);
		appendFileSync(join(worktree!, ONE), "\nWork in progress.\n");
		git(worktree!, "commit", "-q", "-m", "work", "--", ONE);
		pull!.head.sha = git(worktree!, "rev-parse", "HEAD");
		await expect(abortQuest(work, ONE, "origin", deps(github))).rejects.toThrow("has work beyond");
		expect(pull!.state).toBe("open");

		pull!.head.sha = sha;
		expect(await abortQuest(work, ONE, "origin", deps(github))).toEqual({
			branch: BRANCH,
			remote: "origin",
			deleted: false,
			closed: [pull!.html_url],
			localBranch: true,
			worktree: worktreeOf(work),
		});
		expect(pull!.state).toBe("closed");
		await expect(abortQuest(work, ONE, "origin", deps(github))).rejects.toThrow("no branch");
	});

	test("a fork pushes to itself and opens the PR on its parent", async () => {
		const bare = upstream();
		const forkBare = upstream();
		const github = new FakeGitHub();
		github.fork("me/project");
		const work = clone(FORK, { [FORK]: forkBare, [UPSTREAM]: bare });

		const started = await start(work, github);
		expect(tip(forkBare)).toBe(started.sha);
		expect(tip(bare)).toBe("");
		expect(github.pulls).toMatchObject([
			{ base: "example/project", head: { ref: BRANCH, repo: { full_name: "me/project" } } },
		]);

		// Another clone of the upstream sees the fork's claim.
		const other = clone(UPSTREAM, { [UPSTREAM]: bare });
		await expect(start(other, github)).rejects.toThrow(Refusal);

		const released = await abortQuest(work, ONE, "origin", deps(github));
		expect(released).toEqual({
			branch: BRANCH,
			remote: "origin",
			deleted: true,
			closed: [started.url],
			localBranch: true,
			worktree: worktreeOf(work),
		});
		expect(github.pulls[0].state).toBe("closed");
		expect(tip(forkBare)).toBe("");
	});

	test("a bare PR number on a fork names the upstream's PR, walking once for all of them", async () => {
		const github = new FakeGitHub();
		github.fork("me/project");
		const asked: string[] = [];
		const reader = async (repository: Repository) => {
			asked.push(`${repository.owner}/${repository.repo}`);
			return new GitHub(github.deps());
		};
		const work = clone(FORK, { [FORK]: upstream() });
		const fork = "https://github.com/me/project/pull/3";
		expect(await resolvePulls(work, ["7", fork, "8"], reader)).toEqual([
			{ owner: "example", repo: "project", number: 7 },
			{ owner: "me", repo: "project", number: 3 },
			{ owner: "example", repo: "project", number: 8 },
		]);
		// Each repository is read through its own reader, since an App's read token covers only one.
		expect(asked).toEqual(["me/project", "example/project", "example/project"]);
		await expect(resolvePulls(work, ["0"], reader)).rejects.toThrow("expected a GitHub pull request URL");
		// A fork whose parent keeps no quests opens its PRs on itself.
		github.files.delete("example/project/quest/README.md");
		expect(await resolvePulls(work, ["7"], reader)).toEqual([{ owner: "me", repo: "project", number: 7 }]);
	});

	test.each([
		["fetching and pushing to", FORK],
		["pushing to", UPSTREAM],
	])("a bare PR number in a checkout %s a private fork of a public parent stays on that fork", async (_, fetches) => {
		const github = new FakeGitHub();
		github.repo("me/project", {
			fork: true,
			private: true,
			default_branch: "main",
			parent: { owner: { login: "example" }, name: "project", private: false },
		});
		const work = clone(fetches, { [fetches]: upstream() });
		git(work, "remote", "set-url", "--push", "origin", FORK);
		expect(await resolvePulls(work, ["7"], async () => new GitHub(github.deps()))).toEqual([
			{ owner: "me", repo: "project", number: 7 },
		]);
	});

	test.each([
		["keeps no quests", "me/project", false],
		["keeps quests too", "example/project", true],
	])("a fork of a fork with quests whose parent %s claims on %s", async (_, expected, rooted) => {
		const bares: Record<string, string> = { "example/project": upstream(), "me/project": upstream() };
		const ownBare = upstream();
		const github = new FakeGitHub();
		if (!rooted) github.files.delete("example/project/quest/README.md");
		github.files.set("me/project/quest/README.md", 200);
		github.fork("me/project");
		github.fork("them/project", "me/project");
		const own = "https://github.com/them/project.git";
		const work = clone(own, { [own]: ownBare, [FORK]: bares["me/project"], [UPSTREAM]: bares["example/project"] });

		const started = await start(work, github);
		expect(tip(ownBare)).toBe(started.sha);
		for (const bare of Object.values(bares)) expect(tip(bare)).toBe("");
		expect(github.pulls).toMatchObject([
			{ base: expected, head: { ref: BRANCH, repo: { full_name: "them/project" } } },
		]);
	});

	test("claims for a tree below the top level, in a directory whose name a URL would cut short", async () => {
		const parentBare = initRepository(undefined, { bare: true });
		const forkBare = initRepository(undefined, { bare: true });
		const dir = "sub#1";
		const work = tempDir();
		initRepository(work);
		mkdirSync(join(work, dir));
		cpSync(join(Tree.baseline().path, "quest"), join(work, dir, "quest"), { recursive: true });
		git(work, "add", ".");
		git(work, "commit", "-q", "-m", "seed");
		git(work, "remote", "add", "origin", FORK);
		git(work, "config", `url.${forkBare}.insteadOf`, FORK);
		git(work, "config", `url.${parentBare}.insteadOf`, UPSTREAM);
		git(work, "push", "-q", "origin", "HEAD:refs/heads/main");
		git(work, "push", "-q", UPSTREAM, "HEAD:refs/heads/main");
		const github = new FakeGitHub();
		github.files.delete("example/project/quest/README.md");
		github.files.set(`example/project/${dir}/quest/README.md`, 200);
		github.fork("me/project");

		const started = await start(join(work, dir), github);
		expect(started.worktree).toBe(join(worktreeOf(work), dir));
		expect(github.pulls[0].body).toBe(
			`Claims [${ONE}](https://github.com/example/project/blob/main/${encodeURIComponent(dir)}/${ONE}).\n\n## Models\n\n- Size: S`,
		);
		expect(github.pulls).toMatchObject([
			{ base: "example/project", head: { ref: BRANCH, repo: { full_name: "me/project" } } },
		]);
	});

	test("a failed lookup of a parent's README fails rather than picking an upstream", async () => {
		const bare = upstream();
		const forkBare = upstream();
		const github = new FakeGitHub();
		github.files.set("example/project/quest/README.md", 401);
		github.fork("me/project");
		const work = clone(FORK, { [FORK]: forkBare, [UPSTREAM]: bare });

		await expect(start(work, github)).rejects.toThrow(
			"GitHub HTTP 401 for /repos/example/project/contents/quest/README.md",
		);
		expect(tip(forkBare)).toBe("");
		expect(github.pulls).toEqual([]);
	});

	test("refuses a quest missing from the upstream default branch", async () => {
		const bare = upstream();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		const extra = "quest/m0/epic/three.md";
		writeFileSync(join(work, extra), "# [S] Three\n\n## Goal\n\nOnly local.\n");
		await expect(start(work, new FakeGitHub(), [], extra)).rejects.toThrow(
			new Refusal(`${extra} is not on the upstream default branch; update your checkout`),
		);
		expect(tip(bare, "quest/m0/epic/three")).toBe("");
	});

	test("names a branch named after the epic's directory, says whether it merged, and leaves it", async () => {
		const bare = upstream();
		// A planning PR's branch named after the epic: git cannot also hold the child's claim beneath it.
		git(bare, "branch", "quest/m0/epic", "main");
		const blocker = tip(bare, "quest/m0/epic");
		const github = new FakeGitHub();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		const refusal = (state: string) =>
			new Refusal(
				`${ONE} cannot be claimed: git cannot hold ${BRANCH} on origin beside a branch named after its directory or inside it:\n` +
					`- quest/m0/epic: ${state}\n` +
					"Stop and report this; do not delete or rename a branch in the way.",
			);

		await expect(start(work, github)).rejects.toThrow(refusal("not a merged PR's head"));
		const pull = github.closed("example/project", "quest/m0/epic", blocker, true);
		await expect(start(work, github)).rejects.toThrow(refusal(`the head of ${pull.html_url}, which merged`));
		expect(tip(bare, "quest/m0/epic")).toBe(blocker);
		expect(tip(bare)).toBe("");
		expect(github.open_("example/project")).toEqual([]);
	});

	test("release refuses a branch with work on it", async () => {
		const bare = upstream();
		const github = new FakeGitHub();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		const { worktree } = await start(work, github);
		appendFileSync(join(worktree!, ONE), "\nWork in progress.\n");
		git(worktree!, "commit", "-q", "-m", "work", "--", ONE);
		git(worktree!, "push", "-q", "origin", `refs/heads/${BRANCH}:refs/heads/${BRANCH}`);

		await expect(abortQuest(work, ONE, "origin", deps(github))).rejects.toThrow(
			new Refusal(
				`${BRANCH} on origin has work beyond its empty claim commit; close its PR yourself to abandon that work`,
			),
		);
		expect(tip(bare)).toBe(git(worktree!, "rev-parse", "HEAD"));
		expect(github.pulls[0].state).toBe("open");

		// An empty commit after the work, such as a CI retrigger, is not a claim either.
		git(worktree!, "commit", "-q", "--allow-empty", "-m", "retrigger");
		git(worktree!, "push", "-q", "origin", `refs/heads/${BRANCH}:refs/heads/${BRANCH}`);
		await expect(abortQuest(work, ONE, "origin", deps(github))).rejects.toThrow(Refusal);
		expect(tip(bare)).toBe(git(worktree!, "rev-parse", "HEAD"));
	});

	test("abort via CLI omits remote deletion when the remote branch is already gone and only closes the draft PR", async () => {
		const bare = upstream();
		const github = new FakeGitHub();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		stubEnv("GH_TOKEN", "token");
		stubGlobal("fetch", github.deps().fetch);
		try {
			const started = await cli("--root", work, "start", ONE);
			expect(started.code, started.stderr).toBe(0);
			const [pull] = github.pulls;
			pull!.head.sha = git(work, "rev-parse", BRANCH);
			git(bare, "update-ref", "-d", `refs/heads/${BRANCH}`);
			expect(await cli("--root", work, "start", "--abort", ONE)).toEqual({
				code: 0,
				stdout:
					`closed ${pull!.html_url}\n` +
					`kept local branch ${BRANCH} in ${worktreeOf(work)} (stays for reuse or manual cleanup)\n`,
				stderr: "",
			});
			expect(pull!.state).toBe("closed");
		} finally {
			unstubAllEnvs();
			unstubAllGlobals();
		}
	});

	test("same-base start -> abort -> start reuses the untouched linked worktree cleanly with no warning", async () => {
		const bare = upstream();
		const github = new FakeGitHub();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		const first = await start(work, github);
		const wt = first.worktree!;
		await abortQuest(work, ONE, "origin", deps(github));

		// Re-starting from the main checkout reuses the linked worktree cleanly.
		const warnings: string[] = [];
		const second = await start(work, github, warnings);
		expect(warnings).toEqual([]);
		expect(realpathSync.native(second.worktree!)).toBe(realpathSync.native(wt));
		expect(second.sha).not.toBe(first.sha);
		expect(git(wt, "rev-parse", "HEAD")).toBe(second.sha);
		expect(git(wt, "symbolic-ref", "HEAD")).toBe(`refs/heads/${BRANCH}`);

		// Advance main, abort, and re-start from inside the linked worktree itself.
		land(work, { "notes.txt": "upstream advance\n" });
		await abortQuest(wt, ONE, "origin", deps(github));
		const innerWarnings: string[] = [];
		const third = await start(wt, github, innerWarnings);
		expect(innerWarnings).toEqual([]);
		expect(third.worktree).toBeNull();
		expect(git(wt, "rev-parse", "HEAD")).toBe(third.sha);
		expect(readFileSync(join(wt, "notes.txt"), "utf8").replaceAll("\r\n", "\n")).toBe("upstream advance\n");
	});

	test("same-base start -> abort -> start reuses a direct checkout and a local-only branch cleanly", async () => {
		const bare = upstream();
		const github = new FakeGitHub();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		git(work, "switch", "-q", "-c", "other");
		const first = await start(work, github);
		expect(first.worktree).toBeNull();
		expect(git(work, "symbolic-ref", "HEAD")).toBe(`refs/heads/${BRANCH}`);

		const released = await abortQuest(work, ONE, "origin", deps(github));
		expect(released).toEqual({
			branch: BRANCH,
			remote: "origin",
			deleted: true,
			closed: [first.url],
			localBranch: true,
			worktree: realpathSync.native(work),
		});

		// Re-starting while still on the quest branch reuses it with no divergence warning.
		const warnings: string[] = [];
		const second = await start(work, github, warnings);
		expect(warnings).toEqual([]);
		expect(second.worktree).toBeNull();
		expect(git(work, "rev-parse", "HEAD")).toBe(second.sha);

		// Switching off the quest branch leaves only the local ref; re-starting still restarts it cleanly.
		await abortQuest(work, ONE, "origin", deps(github));
		git(work, "switch", "-q", "other");
		const refOnlyWarnings: string[] = [];
		const third = await start(work, github, refOnlyWarnings);
		expect(refOnlyWarnings).toEqual([]);
		expect(third.worktree).toBeNull();
		expect(git(work, "symbolic-ref", "HEAD")).toBe(`refs/heads/${BRANCH}`);
		expect(git(work, "rev-parse", "HEAD")).toBe(third.sha);
	});

	test("abort and same-base restart preserve uncommitted changes and refuse before pushing on conflict", async () => {
		const bare = upstream();
		const github = new FakeGitHub();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		const first = await start(work, github);
		const wt = first.worktree!;

		// Staged edit, unstaged edit, and untracked file in the linked worktree.
		const tracked = git(wt, "ls-files").split("\n")[0]!;
		const original = readFileSync(join(wt, tracked), "utf8");
		writeFileSync(join(wt, tracked), `${original}staged\n`);
		git(wt, "add", tracked);
		writeFileSync(join(wt, tracked), `${original}staged\nunstaged\n`);
		writeFileSync(join(wt, "scratch.txt"), "keep me\n");

		await abortQuest(work, ONE, "origin", deps(github));
		expect(readFileSync(join(wt, "scratch.txt"), "utf8")).toBe("keep me\n");
		expect(readFileSync(join(wt, tracked), "utf8")).toBe(`${original}staged\nunstaged\n`);
		expect(git(wt, "diff", "--cached", "--name-only")).toBe(tracked);

		// Same-base restart keeps staged, unstaged, and untracked edits intact with zero warnings.
		const warnings: string[] = [];
		const second = await start(work, github, warnings);
		expect(warnings).toEqual([]);
		expect(git(wt, "rev-parse", "HEAD")).toBe(second.sha);
		expect(readFileSync(join(wt, "scratch.txt"), "utf8")).toBe("keep me\n");
		expect(readFileSync(join(wt, tracked), "utf8")).toBe(`${original}staged\nunstaged\n`);
		expect(git(wt, "diff", "--cached", "--name-only")).toBe(tracked);

		// If main modifies the same file, restart refuses before pushing rather than overwriting local edits.
		await abortQuest(work, ONE, "origin", deps(github));
		land(work, { [tracked]: "upstream change\n" });
		await expect(start(work, github)).rejects.toThrow();
		expect(tip(bare)).toBe("");
		expect(github.open_("example/project")).toEqual([]);
		expect(readFileSync(join(wt, tracked), "utf8")).toBe(`${original}staged\nunstaged\n`);
	});

	test("abort and restart never discard unpushed local commits, non-claim empty commits, or amended claims", async () => {
		const bare = upstream();
		const github = new FakeGitHub();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });

		// 1. Unpushed real commit on top of the claim.
		const first = await start(work, github);
		const wt = first.worktree!;
		appendFileSync(join(wt, ONE), "\nUnpushed local commit.\n");
		git(wt, "commit", "-q", "-m", "local work", "--", ONE);
		const localCommit = git(wt, "rev-parse", "HEAD");
		await abortQuest(work, ONE, "origin", deps(github));
		expect(git(wt, "rev-parse", "HEAD")).toBe(localCommit);
		const warnings: string[] = [];
		const second = await start(work, github, warnings);
		expect(git(wt, "rev-parse", "HEAD")).toBe(localCommit);
		expect(warnings.join("\n")).toContain("has diverged from the claim commit");
		expect(warnings.join("\n")).toContain(second.sha);

		// 2. Non-claim empty commit on top of the claim.
		await abortQuest(work, ONE, "origin", deps(github));
		git(wt, "reset", "--hard", "-q", first.sha);
		git(wt, "commit", "-q", "--allow-empty", "-m", "user empty commit");
		const emptyTip = git(wt, "rev-parse", "HEAD");
		const emptyWarnings: string[] = [];
		await start(work, github, emptyWarnings);
		expect(git(wt, "rev-parse", "HEAD")).toBe(emptyTip);
		expect(emptyWarnings.join("\n")).toContain("has diverged from the claim commit");

		// 3. Amended claim commit carrying file changes (still has Quest-Claim trailer, different tree).
		await abortQuest(work, ONE, "origin", deps(github));
		git(wt, "reset", "--hard", "-q", first.sha);
		appendFileSync(join(wt, ONE), "\nAmended onto claim.\n");
		git(wt, "commit", "-q", "--amend", "--no-edit", "--", ONE);
		const amendedTip = git(wt, "rev-parse", "HEAD");
		const amendedWarnings: string[] = [];
		await start(work, github, amendedWarnings);
		expect(git(wt, "rev-parse", "HEAD")).toBe(amendedTip);
		expect(amendedWarnings.join("\n")).toContain("has diverged from the claim commit");
	});

	test("parked claim start -> abort -> start reuses cleanly while parked, and preserves local parked commits if parked branch vanishes", async () => {
		const bare = upstream();
		const github = new FakeGitHub();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });

		// Create a parked commit and reference it in the quest.
		git(work, "switch", "-q", "-c", "parked-seed");
		appendFileSync(join(work, ONE), "\nParked work.\n");
		git(work, "commit", "-q", "-m", "parked work", "--", ONE);
		const parkedSha = git(work, "rev-parse", "HEAD");
		const parkedBranch = "parked/m0/epic/one";
		git(work, "push", "-q", "origin", `HEAD:refs/heads/${parkedBranch}`);
		git(work, "switch", "-q", "main");
		land(work, {
			[ONE]: `${readFileSync(join(work, ONE), "utf8")}\n## Plan\n\nParked: ${parkedBranch} @ ${parkedSha}\n`,
		});

		const first = await start(work, github);
		const wt = first.worktree!;
		expect(git(wt, "rev-parse", "HEAD^")).toBe(parkedSha);
		await abortQuest(work, ONE, "origin", deps(github));
		expect(tip(bare, parkedBranch)).toBe(parkedSha);

		// Re-starting while parked/* still matches reuses wt cleanly with no divergence warning.
		const warnings: string[] = [];
		const second = await start(work, github, warnings);
		expect(warnings.filter((w) => w.includes("diverged") || w.includes("earlier attempt"))).toEqual([]);
		expect(git(wt, "rev-parse", "HEAD")).toBe(second.sha);
		expect(git(wt, "rev-parse", "HEAD^")).toBe(parkedSha);

		// If the remote parked/* branch disappears after abort, do not discard the local parked commits on restart.
		await abortQuest(work, ONE, "origin", deps(github));
		git(bare, "update-ref", "-d", `refs/heads/${parkedBranch}`);
		const missingWarnings: string[] = [];
		await start(work, github, missingWarnings);
		expect(git(wt, "rev-parse", "HEAD")).toBe(second.sha);
		expect(missingWarnings.join("\n")).toContain("has diverged from the claim commit");
	});
});

describe("start on a remote at Kixel Quest", () => {
	const REMOTE = `${KIXEL}/example/project.git`;

	// Kixel Quest hosts no repository, so its URL is any other forge's: only the branch is pushed, and Kixel Quest is never asked.
	test("pushes the claim branch without a PR", async () => {
		const asked: string[] = [];
		stubGlobal("fetch", async (input: string | URL | Request) => {
			asked.push(String(input));
			throw new Error("asked the network");
		});
		try {
			const bare = upstream();
			const work = clone(REMOTE, { [REMOTE]: bare });
			expect(await cli("--root", work, "start", ONE)).toEqual({
				code: 0,
				stdout: `${BRANCH}\n${worktreeOf(work)}\n`,
				stderr: "quest: origin is not on GitHub, so the claim branch was pushed without a PR\n",
			});
			expect(tip(bare)).toBe(git(work, "rev-parse", BRANCH));
			expect(asked).toEqual([]);
		} finally {
			unstubAllGlobals();
		}
	});
});

describe("start on another forge", () => {
	/** A clone whose origin is a plain bare repository path. */
	function plain(): { bare: string; work: string } {
		const bare = upstream();
		return { bare, work: clone(bare) };
	}

	test("pushes the claim branch without a PR, then refuses a second claim", async () => {
		const { bare, work } = plain();
		const first = await cli("--root", work, "start", ONE);
		expect(first).toEqual({
			code: 0,
			stdout: `${BRANCH}\n${worktreeOf(work)}\n`,
			stderr: "quest: origin is not on GitHub, so the claim branch was pushed without a PR\n",
		});
		expect(tip(bare)).not.toBe("");

		const second = await cli("--root", work, "start", `/${ONE}`);
		expect(second.code).toBe(3);
		expect(second.stderr).toContain(`quest: ${ONE} is held by branch ${BRANCH}, with no open PR\n`);
	});

	test("fails on a malformed upstream tree before pushing a claim", async () => {
		const { bare, work } = plain();
		// A misspelled `## Required` hides the blocker from the readiness check.
		land(work, { "quest/m0/epic/two.md": TWO.replace("## Required", "## Requires") });
		const out = await cli("--root", work, "start", "quest/m0/epic/two.md");
		expect(out.code).toBe(1);
		expect(out.stderr).toContain("unknown '## Requires'");
		expect(tip(bare, "quest/m0/epic/two")).toBe("");
	});

	test("refuses a blocked quest with exit 3", async () => {
		const { bare, work } = plain();
		const out = await cli("--root", work, "start", "quest/m0/epic/two.md");
		expect(out.code).toBe(3);
		expect(out.stderr).toContain("quest: quest/m0/epic/two.md is blocked;");
		expect(tip(bare, "quest/m0/epic/two")).toBe("");
	});

	test("refuses a waiting quest, and --cleared claims it only while every wait is an outside party's", async () => {
		const { bare, work } = plain();
		const quest = join(work, ONE);
		const body = readFileSync(quest, "utf8");
		land(work, { [ONE]: `${body}\n## Waiting\n\n- moq-dev/moq: a release.\n` });
		const waiting = await cli("--root", work, "start", ONE);
		expect(waiting.code).toBe(3);
		expect(waiting.stdout).toBe("Waiting: moq-dev/moq: a release.\n");
		expect(waiting.stderr).toContain("quest start --cleared");
		expect(tip(bare)).toBe("");

		// A Maintainer item on an epic above holds it back whatever --cleared vouches for.
		const epic = join(work, "quest/m0/epic/README.md");
		land(work, {
			"quest/m0/epic/README.md": `${readFileSync(epic, "utf8")}\n## Waiting\n\n- Maintainer (action): log in.\n`,
		});
		const maintainer = await cli("--root", work, "start", "--cleared", ONE);
		expect(maintainer.code).toBe(3);
		expect(maintainer.stdout).toContain("quest/m0/epic/README.md\n  Waiting: Maintainer (action): log in.\n");
		expect(tip(bare)).toBe("");

		land(work, { "quest/m0/epic/README.md": EPIC_README });
		const cleared = await cli("--root", work, "start", "--cleared", ONE);
		expect(cleared.code, cleared.stderr).toBe(0);
		expect(tip(bare)).not.toBe("");
		// Its waits stay on the base until the claim lands, and the claim is still offered for takeover.
		expect((await cli("--root", work, "unblocked", "--unclaimed")).stderr).toContain(
			`quest: skipped ${ONE}: held by branch ${BRANCH}, with no open PR\n`,
		);
	});

	test("refuses a quest this host's OS cannot run, by its own Hosts or an epic's, unless forced", async () => {
		const { bare, work } = plain();
		const other = process.platform === "darwin" ? "linux" : "macos";
		land(work, { "quest/m0/epic/README.md": `${EPIC_README}\n## Hosts\n\n- ${other}\n` });
		const refused = await cli("--root", work, "start", ONE);
		expect(refused.code).toBe(3);
		expect(refused.stderr).toContain(`not ${other}, as ## Hosts of quest/m0/epic/README.md requires`);
		expect(tip(bare)).toBe("");
		expect((await cli("--root", work, "start", "--force", ONE)).code).toBe(0);
		expect(tip(bare)).not.toBe("");
	});

	test("refuses with exit 3 while a branch below the claim is in the way", async () => {
		const blocker = `${BRANCH}/extra`;
		const { bare, work } = plain();
		git(bare, "branch", blocker, "main");
		const out = await cli("--root", work, "start", ONE);
		expect(out.code).toBe(3);
		expect(out.stderr).toContain(`\n- ${blocker}: whether it is a merged PR's head is unknown off GitHub\n`);
		// The blocker stays, and no claim branch was pushed.
		expect(git(bare, "for-each-ref", "--format=%(refname:short)", "refs/heads/")).toBe(`main\n${blocker}`);
	});

	test("releases the claim and reports remote deletion separately from retained local state", async () => {
		const { bare, work } = plain();
		await cli("--root", work, "start", ONE);
		const wt = worktreeOf(work);
		expect(await cli("--root", work, "start", "--abort", ONE)).toEqual({
			code: 0,
			stdout:
				`deleted ${BRANCH} on origin\n` + `kept local branch ${BRANCH} in ${wt} (stays for reuse or manual cleanup)\n`,
			stderr: "",
		});
		expect(tip(bare)).toBe("");
		// Local branch and linked worktree remain intact.
		expect(existsSync(wt)).toBe(true);
		expect(git(wt, "symbolic-ref", "HEAD")).toBe(`refs/heads/${BRANCH}`);
		expect((await cli("--root", work, "start", "--abort", ONE)).code).toBe(1);

		// When only the local branch exists (no linked worktree checked out on it), report only the branch.
		git(work, "worktree", "remove", wt);
		const restarted = await cli("--root", work, "start", ONE);
		expect(restarted.code, restarted.stderr).toBe(0);
		git(work, "worktree", "remove", wt);
		expect(await cli("--root", work, "start", "--abort", ONE)).toEqual({
			code: 0,
			stdout: `deleted ${BRANCH} on origin\nkept local branch ${BRANCH} (stays for reuse or manual cleanup)\n`,
			stderr: "",
		});

		// When the linked worktree directory vanished without pruning, do not report the missing path as retained.
		await cli("--root", work, "start", ONE);
		rmSync(wt, { recursive: true });
		expect(await cli("--root", work, "start", "--abort", ONE)).toEqual({
			code: 0,
			stdout: `deleted ${BRANCH} on origin\nkept local branch ${BRANCH} (stays for reuse or manual cleanup)\n`,
			stderr: "",
		});
		git(work, "worktree", "prune");

		// When neither local branch nor worktree exists (e.g. aborted from another clone), omit the local line.
		const other = clone(bare);
		git(other, "remote", "rename", "origin", "upstream");
		await cli("--root", work, "start", ONE);
		expect(await cli("--root", other, "start", "--abort", "--remote", "upstream", ONE)).toEqual({
			code: 0,
			stdout: `deleted ${BRANCH} on upstream\n`,
			stderr: "",
		});
	});

	test("unblocked --unclaimed drops held quests and lists them on stderr", async () => {
		const { bare, work } = plain();
		// Two ready quests, so the filter leaves one.
		land(work, {
			"quest/m0/epic/README.md": `${EPIC_README}- [Three](/quest/m0/epic/three.md)\n`,
			"quest/m0/epic/three.md": "# [S] Three\n\n## Goal\n\nAlso ready.\n",
		});
		git(bare, "branch", BRANCH, "main");

		expect(await cli("--root", work, "unblocked", "--unclaimed")).toEqual({
			code: 0,
			stdout: "0\tquest/m0/epic/three.md\n",
			stderr:
				"quest: origin is not on GitHub, so only its branches were checked for claims\n" +
				`quest: skipped ${ONE}: held by branch ${BRANCH}, with no open PR\n`,
		});
		expect((await cli("--root", work, "unblocked", "--unclaimed", "--remote", "nope")).stderr).toBe(
			"quest: no nope remote, so claims were not checked\n",
		);
	});

	test("readiness comes from the upstream tree, not a checkout behind it", async () => {
		const { bare, work } = plain();
		const behind = clone(bare);
		// Upstream finished One: it deleted the quest and its links, so Two is ready there.
		land(work, {
			"quest/m0/epic/README.md": EPIC_README.replace("- [One](/quest/m0/epic/one.md)\n", ""),
			"quest/m0/epic/two.md": TWO.replace(/\n## Required\n[\s\S]*$/, ""),
			[ONE]: null,
		});

		expect(await cli("--root", behind, "unblocked")).toMatchObject({ stdout: `1\t${ONE}\n` });
		expect(await cli("--root", behind, "unblocked", "--unclaimed")).toEqual({
			code: 0,
			stdout: "0\tquest/m0/epic/two.md\n",
			stderr: "quest: origin is not on GitHub, so only its branches were checked for claims\n",
		});
		const finished = await cli("--root", behind, "start", ONE);
		expect(finished.code).toBe(3);
		expect(finished.stderr).toBe(`quest: ${ONE} is not on the upstream default branch; update your checkout\n`);
		const ready = await cli("--root", behind, "start", "quest/m0/epic/two.md");
		expect(ready.code, ready.stderr).toBe(0);
		expect(tip(bare, "quest/m0/epic/two")).not.toBe("");
	});
});

test("openDrafts reads the upstream's open drafts from a fork's clone, by number", async () => {
	const bare = upstream();
	const github = new FakeGitHub();
	github.fork("me/project");
	const work = clone(FORK, { [FORK]: initRepository(undefined, { bare: true }), [UPSTREAM]: bare });
	github.open("example/project", "quest/m0/b", "someone/project", { body: "## Waiting\n\n- Maintainer: pick.\n" });
	github.open("example/project", "quest/m0/a", "example/project");
	github.open("example/project", "feature", "example/project", { draft: false });
	github.open("me/project", "quest/m0/c", "me/project");
	const warnings: string[] = [];
	const drafts = await openDrafts(work, "origin", deps(github, warnings));
	expect(drafts.map((pull) => [pull.number, pull.branch, pull.body])).toEqual([
		[1, "quest/m0/b", "## Waiting\n\n- Maintainer: pick.\n"],
		[2, "quest/m0/a", ""],
	]);
	expect(warnings).toEqual([]);
});

test("waiting lists a draft's items under its URL, ranked as the quest it carries", async () => {
	const bare = upstream();
	const github = new FakeGitHub();
	const work = clone(UPSTREAM, { [UPSTREAM]: bare });
	appendFileSync(join(work, ONE), "\n## Waiting\n\n- moq-dev/moq: a release.\n");
	github.open("example/project", "quest/m0/epic/two", "example/project", {
		body: "Work.\n\n## Waiting\n\n- Maintainer: pick a name.\n",
	});
	stubEnv("GH_TOKEN", "token");
	stubGlobal("fetch", github.deps().fetch);
	try {
		expect(await cli("--root", work, "waiting")).toEqual({
			code: 0,
			stdout:
				"0\t0\t0\tblocked\thttps://github.com/example/project/pull/1\tMaintainer: pick a name.\n" +
				`1\t1\t0\tready\t${ONE}\tmoq-dev/moq: a release.\n`,
			stderr: "",
		});
	} finally {
		unstubAllEnvs();
		unstubAllGlobals();
	}
});

test("waiting --check adds evidence from GitHub, the upstream tree, and dates, and exposes a draft's problems", async () => {
	const bare = upstream();
	const github = new FakeGitHub();
	const work = clone(UPSTREAM, { [UPSTREAM]: bare });
	const merged = github.closed("example/project", "fix", "a".repeat(40), true);
	// Upstream finished Gone, moved Moved out of the epic, and moved Rewritten while rewriting it past rename
	// detection, while New is one the draft has yet to add.
	land(work, {
		"quest/m0/epic/gone.md": "# [S] Gone\n\n## Goal\n\nGone.\n",
		"quest/m0/epic/moved.md": "# [S] Moved\n\n## Goal\n\nMoved.\n",
		"quest/m0/epic/rewritten.md": "# [S] Rewritten\n\n## Goal\n\nThe first plan, with nothing kept.\n",
	});
	land(work, { "quest/m0/epic/gone.md": null });
	land(work, { "quest/m0/epic/moved.md": null, "quest/m0/moved.md": "# [S] Moved\n\n## Goal\n\nMoved.\n" });
	land(work, {
		"quest/m0/epic/rewritten.md": null,
		"quest/m0/rewritten.md": "# [M] Another title\n\n## Goal\n\nA wholly different goal.\n\n## Plan\n\n- Steps.\n",
	});
	appendFileSync(
		join(work, ONE),
		`\n## Waiting\n\n- moq-dev/moq: [the fix](https://github.com/example/project/pull/${merged.number}) merges, ` +
			"no earlier than 2026-01-01, as of 2099-01-01.\n",
	);
	const draft = github.open("example/project", "quest/m0/epic/two", "example/project", {
		body:
			"Work.\n\n## Waiting\n\n- Maintainer: retry once [one](/quest/m0/epic/one.md), [new](/quest/m0/epic/./new.md), and [gone](/quest/m0/epic/gone.md) land, after #7 and quest/../../outside.md, not [moved](/quest/m0/epic/moved.md) or [rewritten](/quest/m0/epic/rewritten.md).\n" +
			"- Maintainer: pick.\n  - A (Recommended)\n  - B (Recommended)\n",
	});
	stubEnv("GH_TOKEN", "token");
	stubGlobal("fetch", github.deps().fetch);
	try {
		const json = await cli("--root", work, "waiting", "--check", "--json");
		const problem = "line 7: '## Waiting' a choice list marks exactly one choice '(Recommended)'; read as prose";
		expect(json.stderr).toBe(
			"quest: cannot read example/project#7 (GitHub HTTP 404), so waits naming it are unverified\n" +
				`quest: ${draft.html_url}: ${problem}\n`,
		);
		expect(JSON.parse(json.stdout)).toEqual([
			{
				path: "quest/m0/epic/two.md",
				pr: draft.html_url,
				dependents: 0,
				ready: false,
				gates: { alone: 0, jointly: 0 },
				waits: [
					{
						line: 5,
						party: "Maintainer",
						kind: "prose",
						text: "retry once one, new, and gone land, after #7 and quest/../../outside.md, not moved or rewritten.",
						evidence: [
							{
								kind: "quest-done",
								ref: "/quest/m0/epic/gone.md",
								detail: "deleted from the upstream default branch",
							},
						],
					},
					{
						line: 6,
						party: "Maintainer",
						kind: "prose",
						text: "pick. A (Recommended) B (Recommended)",
						evidence: [],
					},
				],
				problems: [{ line: 7, message: "a choice list marks exactly one choice '(Recommended)'" }],
			},
			{
				path: ONE,
				hosts: { os: [], arch: [], nix: false },
				pr: null,
				dependents: 1,
				ready: true,
				gates: { alone: 1, jointly: 0 },
				waits: [
					{
						line: expect.any(Number),
						party: "moq-dev/moq",
						kind: "prose",
						text: "the fix merges, no earlier than 2026-01-01, as of 2099-01-01.",
						evidence: [
							{
								kind: "pr-merged",
								ref: `example/project#${merged.number}`,
								detail: expect.stringMatching(/^merged /),
							},
							{ kind: "date-passed", ref: "2026-01-01", detail: "no earlier than 2026-01-01" },
						],
					},
				],
				problems: [],
			},
		]);
		const plain = await cli("--root", work, "waiting", "--check");
		expect(plain.stdout).toBe(
			`0\t0\t0\tblocked\t${draft.html_url}\tquest-done /quest/m0/epic/gone.md\tMaintainer: retry once one, new, and gone land, after #7 and quest/../../outside.md, not moved or rewritten.\n` +
				`0\t0\t0\tblocked\t${draft.html_url}\t-\tMaintainer: pick. A (Recommended) B (Recommended)\n` +
				`1\t1\t0\tready\t${ONE}\tpr-merged example/project#${merged.number}, date-passed 2026-01-01\tmoq-dev/moq: the fix merges, no earlier than 2026-01-01, as of 2099-01-01.\n`,
		);
	} finally {
		unstubAllEnvs();
		unstubAllGlobals();
	}
});

test("check --issues lists the labeled issues no quest mentions, and fails only for the tree's own findings", async () => {
	const github = new FakeGitHub();
	const work = clone(UPSTREAM, { [UPSTREAM]: upstream() });
	const issue = (number: number, title = "Orphan") => ({
		number,
		url: `https://github.com/example/project/issues/${number}`,
		title,
		timelineItems: {
			pageInfo: { hasPreviousPage: false },
			nodes: [
				{
					__typename: "CrossReferencedEvent",
					source: { __typename: "PullRequest", url: "https://github.com/example/project/pull/9", state: "MERGED" },
				},
				{ __typename: "ReopenedEvent", createdAt: "2026-12-01T00:00:00Z" },
			],
		},
	});
	github.questIssues = [issue(3), issue(4), issue(5, "Tab\there")];
	appendFileSync(
		join(work, ONE),
		"\n## Closes\n\n- [#3](https://github.com/example/project/issues/3)\n\n## Related\n\n- [#4](https://github.com/Example/Project/issues/4)\n",
	);
	stubEnv("GH_TOKEN", "token");
	stubGlobal("fetch", github.deps().fetch);
	const listed =
		"https://github.com/example/project/issues/5\tpr-merged https://github.com/example/project/pull/9, reopened 2026-12-01T00:00:00Z\tTab here\n";
	try {
		const sound = await cli("--root", work, "check", "--issues");
		expect(sound).toEqual({
			code: 0,
			stdout: expect.stringMatching(/^quest: \d+ documents ok\n/),
			stderr: REFERENCE_WARNING,
		});
		expect(sound.stdout).toEndWith(` ok\n${listed}`);
		appendFileSync(join(work, ONE), "- [gone](/quest/gone.md)\n");
		expect(await cli("--root", work, "check", "--issues")).toEqual({
			code: 1,
			stdout: listed,
			stderr: expect.stringContaining("/quest/gone.md"),
		});
	} finally {
		unstubAllEnvs();
		unstubAllGlobals();
	}
	expect((await cli("--root", work, "check", "--remote", "origin")).code).toBe(2);
});

test("check --issues fails off GitHub", async () => {
	const work = clone(upstream());
	const { code, stderr } = await cli("--root", work, "check", "--issues");
	expect([code, stderr]).toEqual([
		1,
		`${REFERENCE_WARNING}quest: --issues reads GitHub, and origin is not on GitHub\n`,
	]);
});

test("waiting --check fails rather than skipping drafts off GitHub", async () => {
	const work = clone(upstream());
	expect(await cli("--root", work, "waiting", "--check")).toEqual({
		code: 1,
		stdout: "",
		stderr: "quest: --check reads GitHub, and origin is not on GitHub\n",
	});
});

test("openDrafts skips drafts with a warning when GitHub cannot be read", async () => {
	const work = clone(UPSTREAM, { [UPSTREAM]: upstream() });
	const warnings: string[] = [];
	const offline = {
		github: () => {
			throw new Error("set GH_TOKEN or GITHUB_TOKEN, or sign in with gh auth login");
		},
		reader: async () => new GitHub(offline.github()),
		warn: (message: string) => warnings.push(message),
	};
	expect(await openDrafts(work, "origin", offline)).toEqual([]);
	expect(await openDrafts(clone(upstream()), "origin", offline)).toEqual([]);
	expect(await openDrafts(work, "nope", offline)).toEqual([]);
	expect(warnings).toEqual([
		"draft PRs were skipped: set GH_TOKEN or GITHUB_TOKEN, or sign in with gh auth login",
		"origin is not on GitHub, so draft PRs were skipped",
		"no nope remote, so draft PRs were skipped",
	]);
});

test("claims reports the earliest open PR on each branch", async () => {
	const bare = upstream();
	const github = new FakeGitHub();
	const work = clone(UPSTREAM, { [UPSTREAM]: bare });
	const first = github.open("example/project", BRANCH, "a/project");
	github.open("example/project", BRANCH, "b/project");
	github.open("example/project", "feature", "example/project");
	const held = await claims(work, "origin", [BRANCH, "quest/m0/epic/two"], deps(github));
	expect(held).toEqual([
		{ branch: BRANCH, url: first.html_url, pull: expect.objectContaining({ number: 1 }), contributor: null },
	]);
});

test("claims from a fork count the parent's branches and PRs, and the fork's own", async () => {
	const bare = upstream();
	const forkBare = initRepository(undefined, { bare: true });
	const github = new FakeGitHub();
	github.fork("me/project");
	const work = clone(FORK, { [FORK]: forkBare, [UPSTREAM]: bare });
	git(bare, "branch", "quest/m0/a", "main");
	git(work, "push", "-q", "origin", "HEAD:refs/heads/quest/m0/b");
	const pull = github.open("example/project", "quest/m0/c", "someone/project");
	const own = github.open("me/project", "quest/m0/d", "me/project");

	const held = await claims(
		work,
		"origin",
		["quest/m0/a", "quest/m0/b", "quest/m0/c", "quest/m0/d", "quest/m0/e"],
		deps(github),
	);
	expect(held.map((claim) => [claim.branch, claim.url])).toEqual([
		["quest/m0/a", null],
		["quest/m0/b", null],
		["quest/m0/c", pull.html_url],
		["quest/m0/d", own.html_url],
	]);
});

test("githubRepository reads HTTPS, ssh://, and scp-like remote URLs", () => {
	const repository = { owner: "example", repo: "project" };
	for (const url of [
		"https://github.com/example/project.git",
		"https://github.com/example/project",
		"https://x-access-token:secret@github.com/example/project.git",
		"https://github.com/example/project/",
		"ssh://git@github.com/example/project.git",
		"ssh://git@github.com:22/example/project",
		"git@github.com:example/project.git",
		"org-123@github.com:example/project.git",
		// An scp-like remote without its user, as token-max exports one after stripping userinfo.
		"github.com:example/project.git",
	]) {
		expect(githubRepository(url), url).toEqual(repository);
	}
	for (const url of [
		"https://gitlab.com/example/project.git",
		"https://github.com.evil.example/example/project",
		"git@github.com:example",
		"notgithub.com:example/project",
		"/srv/git/project.git",
	]) {
		expect(githubRepository(url), url).toBeNull();
	}
});

test("readRemote reads configured URLs, and rewritten ones as git uses them", () => {
	const dir = initRepository();
	expect(readRemote(dir, "origin")).toBeNull();
	// A name with regex characters matches only itself.
	configure(dir, { "remote.a.b+.url": "https://github.com/example/other.git" });
	expect(readRemote(dir, "a.b")).toBeNull();
	expect(readRemote(dir, "a.b+")?.used()).toEqual({
		fetch: "https://github.com/example/other.git",
		push: "https://github.com/example/other.git",
	});

	configure(dir, {
		"remote.origin.url": "https://github.com/example/project.git",
		"remote.origin.pushurl": "https://github.com/me/project.git",
	});
	const plain = readRemote(dir, "origin")!;
	expect(plain.configured).toEqual({
		fetch: "https://github.com/example/project.git",
		push: "https://github.com/me/project.git",
	});
	expect(plain.used()).toEqual({
		fetch: "https://github.com/example/project.git",
		push: "https://github.com/me/project.git",
	});
	expect(remoteRepository(plain).repository).toEqual({ owner: "example", repo: "project" });
	expect(remoteRepository(plain, true).repository).toEqual({ owner: "me", repo: "project" });

	// A rewrite to another host still names GitHub by the configured URL, and git applies it.
	configure(dir, { "url.C:\\srv\\git\\.insteadOf": "https://github.com/" });
	const rewritten = readRemote(dir, "origin")!;
	expect(rewritten.used()).toEqual({
		fetch: "C:\\srv\\git\\example/project.git",
		push: "C:\\srv\\git\\me/project.git",
	});
	expect(remoteRepository(rewritten)).toEqual({
		url: "https://github.com/example/project.git",
		repository: { owner: "example", repo: "project" },
	});
});

test("readRemote uses the first of several URLs, as git does, with or without rewrites", () => {
	const dir = initRepository();
	git(dir, "remote", "add", "origin", "https://github.com/example/first.git");
	git(dir, "config", "--add", "remote.origin.url", "https://github.com/example/second.git");
	git(dir, "config", "--add", "remote.origin.pushurl", "https://github.com/me/first.git");
	git(dir, "config", "--add", "remote.origin.pushurl", "https://github.com/me/second.git");
	const first = { fetch: "https://github.com/example/first.git", push: "https://github.com/me/first.git" };
	expect(readRemote(dir, "origin")!.used()).toEqual(first);
	// A partial clone's filter follows its fetch URL in `git remote -v`.
	git(dir, "config", "remote.origin.promisor", "true");
	git(dir, "config", "remote.origin.partialclonefilter", "blob:none");
	git(dir, "config", "url.https://github.com/.insteadOf", "https://example.invalid/");
	expect(readRemote(dir, "origin")!.used()).toEqual(first);
});

test("ago rounds to minutes, hours, then days", () => {
	const now = Date.parse("2026-10-21T12:00:00Z");
	expect(ago(now, now - 10_000)).toBe("just now");
	expect(ago(now, now - 60_000)).toBe("1 minute ago");
	expect(ago(now, now - 3 * 3_600_000)).toBe("3 hours ago");
	expect(ago(now, now - 3 * 86_400_000)).toBe("3 days ago");
});

describe("start --base on GitHub", () => {
	/** An upstream whose `release` branch has a commit main lacks, and main one release lacks, with both tips. */
	function diverged(): { bare: string; release: string; trunk: string } {
		const bare = upstream();
		const scratch = clone(UPSTREAM, { [UPSTREAM]: bare });
		git(scratch, "switch", "-q", "-c", "release");
		writeFileSync(join(scratch, "RELEASE"), "release only\n");
		git(scratch, "add", "RELEASE");
		git(scratch, "commit", "-q", "-m", "release only");
		git(scratch, "push", "-q", "origin", "release");
		git(scratch, "switch", "-q", "main");
		land(scratch, { TRUNK: "main only\n" });
		return { bare, release: git(bare, "rev-parse", "release"), trunk: git(bare, "rev-parse", "main") };
	}

	test("builds the claim on the base branch and opens the draft against it, keeping one claim", async () => {
		const { bare, release, trunk } = diverged();
		const github = new FakeGitHub();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		const started = await start(work, github, [], ONE, "release");

		// The claim's only parent is the release tip, with its tree, so the PR's diff starts empty and carries no main commit.
		expect(git(bare, "rev-parse", `${started.sha}^@`)).toBe(release);
		expect(git(bare, "rev-parse", `${started.sha}^{tree}`)).toBe(git(bare, "rev-parse", `${release}^{tree}`));
		expect(() => git(bare, "merge-base", "--is-ancestor", trunk, started.sha)).toThrow();
		expect(github.pulls).toMatchObject([{ base: "example/project", into: "release", draft: true }]);
		// The quest is linked where it lives, on the default branch.
		expect(github.pulls[0].body).toBe(
			`Claims [${ONE}](https://github.com/example/project/blob/main/${ONE}).\n\n## Models\n\n- Size: S`,
		);

		// The same quest cannot be claimed again, for the default branch or the release.
		const other = clone(UPSTREAM, { [UPSTREAM]: bare });
		await expect(start(other, github)).rejects.toThrow(Refusal);
		await expect(start(other, github, [], ONE, "release")).rejects.toThrow(Refusal);

		// Against the default branch, the release's commits are work on the claim.
		await expect(abortQuest(work, ONE, "origin", deps(github), "main")).rejects.toThrow(Refusal);
		// Without --base, release reads the branch the claim builds on from its open PR.
		expect(await abortQuest(work, ONE, "origin", deps(github))).toEqual({
			branch: BRANCH,
			remote: "origin",
			deleted: true,
			closed: [started.url],
			localBranch: true,
			worktree: worktreeOf(work),
		});
		expect(tip(bare)).toBe("");
	});

	for (const landed of ["main", "squash"]) {
		test(`cross-base retry from divergent main (${landed})`, async () => {
			const { bare, release, trunk } = diverged();
			const github = new FakeGitHub();
			const work = clone(UPSTREAM, { [UPSTREAM]: bare });
			git(work, "fetch", "-q", "origin", "main");
			git(work, "switch", "-q", "-c", BRANCH, trunk);
			if (landed === "squash") {
				git(work, "commit", "-q", "--allow-empty", "-m", "earlier work");
				github.closed("example/project", BRANCH, git(work, "rev-parse", BRANCH), true);
			}
			git(work, "switch", "-q", "main");
			const warnings: string[] = [];
			const started = await start(work, github, warnings, ONE, "release");
			expect(git(work, "rev-parse", `${started.sha}^@`)).toBe(release);
			expect(git(work, "rev-parse", BRANCH)).toBe(started.sha);
			expect(warnings).toEqual([]);
		});
	}

	test("retrying a released default-branch claim with --base restarts it on the base branch", async () => {
		const { bare, release, trunk } = diverged();
		const github = new FakeGitHub();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		await start(work, github);
		await abortQuest(work, ONE, "origin", deps(github));
		const warnings: string[] = [];
		const started = await start(work, github, warnings, ONE, "release");
		expect(warnings.filter((warning) => warning.includes("earlier attempt"))).toEqual([]);
		expect(git(work, "rev-parse", BRANCH)).toBe(started.sha);
		expect(git(bare, "rev-parse", `${started.sha}^@`)).toBe(release);
		expect(() => git(work, "merge-base", "--is-ancestor", trunk, BRANCH)).toThrow();

		// Retrying the released --base claim on the same --base also restarts cleanly with zero warnings.
		await abortQuest(work, ONE, "origin", deps(github));
		const sameBaseWarnings: string[] = [];
		const retried = await start(work, github, sameBaseWarnings, ONE, "release");
		expect(sameBaseWarnings).toEqual([]);
		expect(git(work, "rev-parse", BRANCH)).toBe(retried.sha);
		expect(git(bare, "rev-parse", `${retried.sha}^@`)).toBe(release);
	});

	test("fails on a base branch the upstream lacks before pushing a claim", async () => {
		const bare = upstream();
		const github = new FakeGitHub();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		await expect(start(work, github, [], ONE, "nope")).rejects.toThrow("has no branch nope");
		expect(tip(bare)).toBe("");
		expect(github.pulls).toEqual([]);
	});
});
