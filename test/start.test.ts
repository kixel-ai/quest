// `quest start` and `quest unblocked --unclaimed`: claims on local bare
// remotes, with GitHub replayed in memory. URL rewrites (`insteadOf`) let a
// github.com remote name reach a local bare repository.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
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

import { afterEach, describe, expect, test } from "bun:test";

import { claims, openDrafts, target } from "../packages/cli/src/claims";
import { QUEUE_APP, landedComment } from "../packages/core/src/github/claims";
import { githubRepository, readRemote, remoteRepository } from "../packages/cli/src/github";
import { type GitHubDependencies, type ObjectValue, reading } from "../packages/core/src/github/client";
import { GitHubForge } from "../packages/core/src/github/forge";
import { type Output, main } from "../packages/cli/src/main";
import { Refusal, type Repository } from "../packages/core/src/core";
import { forgeFor } from "../packages/cli/src/forge";
import { pullModels } from "../packages/cli/src/review-record";
import { notUpstream, releaseQuest, startQuest } from "../packages/cli/src/start";
import { ago } from "../packages/core/src/github/hold";
import { EPIC_README, GIT_SETTINGS, TWO, Tree, configure, initRepository, template, tempDir } from "./fixture";
import { FakeKixelQuest, KIXEL, kixelEnv } from "./kixel-fakes";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "./stubs";

const ONE = "quest/m0/epic/one.md";
const BRANCH = "quest/m0/epic/one";
const UPSTREAM = "https://github.com/example/project.git";
const FORK = "https://github.com/me/project.git";

/** Where a claim from `work`, on the default branch, puts the worktree for `BRANCH`. */
function worktreeOf(work: string, branch = BRANCH): string {
	const hash = createHash("sha256").update(branch).digest("hex").slice(0, 8);
	return join(realpathSync.native(work), ".worktrees", `${branch.replaceAll("/", "-").slice(0, 100)}-${hash}`);
}

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** A bare repository whose default branch holds the baseline tree. */
const upstream = template((dir) => {
	git(dir, "clone", "-q", "--bare", Tree.committed().path, ".");
	configure(dir, GIT_SETTINGS);
});

/** The committed baseline, tracking origin's main, with no origin URL until `clone` sets one. */
const baselineClone = template((dir) => {
	Tree.committed(dir);
	git(dir, "remote", "add", "origin", upstream());
	git(dir, "fetch", "-q", "origin");
	git(dir, "branch", "-q", "--set-upstream-to", "origin/main");
	git(dir, "config", "--unset", "remote.origin.url");
});

/**
 * A clone of the baseline whose origin is `url`, rewritten to the bare
 * repositories in `routes`. Without routes, origin is a bare path.
 */
function clone(url: string, routes: Record<string, string> = {}): string {
	const dir = baselineClone();
	configure(dir, { "remote.origin.url": url });
	for (const [from, to] of Object.entries(routes)) configure(dir, { [`url.${to}.insteadOf`]: from });
	return dir;
}

interface Pull {
	number: number;
	base: string;
	head: { ref: string; sha?: string; repo: { full_name: string } | null };
	draft: boolean;
	state: string;
	merged_at?: string | null;
	/** The branch the PR targets, `main` unless given. */
	into?: string;
	/** Its conversation's comments. */
	comments?: ObjectValue[];
	body: string;
	created_at: string;
	updated_at: string;
	html_url: string;
}

/** GitHub's repositories and pull requests, in memory. */
class FakeGitHub {
	readonly repos = new Map<string, ObjectValue>();
	readonly pulls: Pull[] = [];
	/** The status of each `owner/repo/path` contents lookup on a default branch; any other path is a 404. */
	readonly files = new Map<string, number>([["example/project/quest/README.md", 200]]);
	/** The `tip...head` comparisons the forge answers `ahead` to, as for a head this clone never fetched. */
	readonly compares = new Set<string>();
	/** Runs after each PR is created, as when another claimer opens one at the same moment. */
	onCreate?: () => void;
	private clock = Date.now();

	constructor() {
		this.repo("example/project", { fork: false, default_branch: "main" });
	}

	repo(name: string, extra: ObjectValue): void {
		const [owner, repo] = name.split("/");
		this.repos.set(name, {
			id: this.repos.size + 1,
			owner: { login: owner },
			name: repo,
			full_name: name,
			clone_url: `https://github.com/${name}.git`,
			ssh_url: `git@github.com:${name}.git`,
			private: false,
			...extra,
		});
	}

	/** A fork of `parent`. */
	fork(name: string, parent = "example/project"): void {
		const [owner, repo] = parent.split("/");
		this.repo(name, {
			fork: true,
			default_branch: "main",
			parent: { owner: { login: owner }, name: repo, default_branch: "main", private: false },
		});
	}

	/** Open a PR as another contributor, `minutes` before now. */
	open(base: string, ref: string, headRepo: string, options: Partial<Pull> = {}): Pull {
		const number = this.pulls.length + 1;
		const pull: Pull = {
			number,
			base,
			head: { ref, repo: { full_name: headRepo } },
			draft: true,
			state: "open",
			body: "",
			created_at: new Date(this.clock++).toISOString(),
			updated_at: new Date(this.clock).toISOString(),
			html_url: `https://github.com/${base}/pull/${number}`,
			...options,
		};
		this.pulls.push(pull);
		return pull;
	}

	/** Close a PR from `ref` of `headRepo` whose head was `sha`, merged or not. */
	closed(headRepo: string, ref: string, sha: string, merged: boolean): Pull {
		return this.open("example/project", ref, headRepo, {
			head: { ref, sha, repo: { full_name: headRepo } },
			state: "closed",
			merged_at: merged ? new Date(this.clock).toISOString() : null,
		});
	}

	open_(base: string): Pull[] {
		return this.pulls.filter((pull) => pull.base === base && pull.state === "open");
	}

	/** The listing's `state` (default open) and `head` (`owner:ref`) filters. */
	private list(base: string, query: URLSearchParams): Pull[] {
		const state = query.get("state") ?? "open";
		const head = query.get("head");
		return this.pulls.filter(
			(pull) =>
				pull.base === base &&
				(state === "all" || pull.state === state) &&
				(head === null || `${pull.head.repo?.full_name.split("/")[0]}:${pull.head.ref}` === head),
		);
	}

	deps(): GitHubDependencies {
		return {
			fetch: async (input, init) => this.handle(new URL(String(input)), init ?? {}),
			now: () => this.clock,
			sleep: async () => undefined,
			token: "token",
			quota: "wait",
			warn: () => undefined,
		};
	}

	private handle(url: URL, init: RequestInit): Response {
		const method = init.method ?? "GET";
		const body = init.body ? (JSON.parse(String(init.body)) as ObjectValue) : {};
		const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status });
		let match = /^\/repos\/([^/]+\/[^/]+)$/.exec(url.pathname);
		if (match && method === "GET") {
			const repo = this.repos.get(match[1]);
			return repo ? json(200, repo) : json(404, { message: "Not Found" });
		}
		match = /^\/repos\/([^/]+\/[^/]+)\/contents\/(.+)$/.exec(url.pathname);
		if (match && method === "GET") {
			const status = this.files.get(`${match[1]}/${decodeURIComponent(match[2])}`) ?? 404;
			return json(status, status === 200 ? { type: "file", path: match[2] } : { message: "Not Found" });
		}
		match = /^\/repos\/([^/]+\/[^/]+)\/pulls$/.exec(url.pathname);
		// GitHub names the base branch where this fake keeps the base repository.
		if (match && method === "GET")
			return json(
				200,
				this.list(match[1], url.searchParams).map((pull) => ({ ...pull, base: { ref: pull.into ?? "main" } })),
			);
		if (match && method === "POST") {
			const [owner, ref] = String(body.head).includes(":") ? String(body.head).split(":") : [null, body.head];
			const headRepo = owner ? `${owner}/${match[1].split("/")[1]}` : match[1];
			const pull = this.open(match[1], String(ref), headRepo, {
				draft: body.draft === true,
				body: String(body.body),
				...(body.base === undefined || body.base === "main" ? {} : { into: String(body.base) }),
			});
			this.onCreate?.();
			return json(201, { ...pull, title: body.title, baseRef: body.base });
		}
		match = /^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/comments$/.exec(url.pathname);
		if (match && method === "GET") {
			const pull = this.pulls.find((p) => p.base === match![1] && p.number === Number(match![2]));
			return pull ? json(200, pull.comments ?? []) : json(404, { message: "Not Found" });
		}
		match = /^\/repos\/([^/]+\/[^/]+)\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40}|[\w./-]+)$/.exec(url.pathname);
		if (match && method === "GET")
			return this.compares.has(`${match[2]}...${match[3]}`)
				? json(200, { status: "ahead" })
				: json(404, { message: "Not Found" });
		match = /^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)$/.exec(url.pathname);
		if (match && method === "GET") {
			const pull = this.pulls.find((p) => p.base === match![1] && p.number === Number(match![2]));
			return pull
				? json(200, { state: pull.state, closed_at: null, pull_request: { merged_at: pull.merged_at ?? null } })
				: json(404, { message: "Not Found" });
		}
		if (url.pathname === "/graphql") {
			const { owner, repo, number, branch, base, commit } = body.variables as ObjectValue;
			const name = `${owner}/${repo}`;
			const result = (repository: object) => json(200, { data: { repository } });
			const page = (nodes: object[]) => ({ nodes, pageInfo: { hasNextPage: false } });
			const query = String(body.query);
			if (query.includes("ReviewPull"))
				return result({
					nameWithOwner: name,
					pullRequest: this.pulls.find((p) => p.base === name && p.number === number),
				});
			if (query.includes("OpenPulls") || query.includes("ClosedPulls")) {
				const pulls = this.pulls.filter(
					(p) =>
						p.base === name &&
						(branch === undefined ? p.state === "open" : p.state === "closed" && p.head.ref === branch),
				);
				return result({
					pullRequests: page(
						pulls.map((p) => ({
							number: p.number,
							url: p.html_url,
							state: p.merged_at ? "MERGED" : p.state.toUpperCase(),
							headRefName: p.head.ref,
							headRefOid: p.head.sha ?? "0".repeat(40),
							baseRefName: p.into ?? "main",
							headRepository: p.head.repo && { nameWithOwner: p.head.repo.full_name },
							isDraft: p.draft,
							createdAt: p.created_at,
							updatedAt: p.updated_at,
							body: p.body,
						})),
					),
				});
			}
			if (query.includes("LandingComments"))
				return result({
					pullRequest: {
						comments: page(this.pulls.find((p) => p.base === name && p.number === number)?.comments ?? []),
					},
				});
			if (query.includes("LandingBase"))
				return result({
					ref: {
						compare: this.compares.has(`${commit}...${String(base).slice("refs/heads/".length)}`)
							? { status: "BEHIND", headTarget: { oid: commit } }
							: null,
					},
				});
		}
		if (url.pathname === "/graphql" && /^query ReviewPreflight\b/.test(String(body.query))) {
			const { owner, name } = body.variables as { owner: string; name: string };
			const repo = this.repos.get(`${owner}/${name}`)!;
			return json(200, { data: { repository: { owner: repo.owner, name, databaseId: repo.id, ref: null } } });
		}
		if (url.pathname === "/graphql" && /^query WaitReferences\b/.test(String(body.query))) {
			const { owner, repo } = body.variables as { owner: string; repo: string };
			const repository: ObjectValue = {};
			const missing: number[] = [];
			for (const [, number] of String(body.query).matchAll(/issueOrPullRequest\(number: (\d+)\)/g)) {
				const pull = this.pulls.find((p) => p.base === `${owner}/${repo}` && p.number === Number(number));
				if (!pull) missing.push(Number(number));
				const merged = typeof pull?.merged_at === "string";
				repository[`n${number}`] = pull
					? {
							__typename: "PullRequest",
							state: merged ? "MERGED" : pull.state === "open" ? "OPEN" : "CLOSED",
							merged,
							mergedAt: pull.merged_at ?? null,
							closedAt: null,
						}
					: null;
			}
			const errors = missing.map((number) => ({
				type: "NOT_FOUND",
				message: `no issue or pull request ${number}`,
			}));
			return json(200, { data: { repository }, ...(errors.length > 0 ? { errors } : {}) });
		}
		match = /^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/.exec(url.pathname);
		if (match && method === "GET") {
			const pull = this.pulls.find((p) => p.base === match![1] && p.number === Number(match![2]));
			return pull ? json(200, pull) : json(404, { message: "Not Found" });
		}
		if (url.pathname === "/graphql") {
			const { owner, repo, number, id } = body.variables as ObjectValue;
			if (String(body.query).includes("WriteTarget")) {
				const index = this.pulls.findIndex((p) => p.base === `${owner}/${repo}` && p.number === number);
				return json(200, { data: { repository: { pullRequest: index < 0 ? null : { id: String(index) } } } });
			}
			if (String(body.query).includes("closePullRequest")) {
				this.pulls[Number(id)]!.state = "closed";
				return json(200, { data: {} });
			}
		}
		return json(404, { message: `no route for ${method} ${url.pathname}` });
	}
}

function deps(github: FakeGitHub, warnings: string[] = []) {
	return {
		github: () => github.deps(),
		forge: async () => new GitHubForge(reading(github.deps())),
		warn: (message: string) => warnings.push(message),
	};
}

/** Commit `files` in `work`, where `null` deletes one, and push them to origin's default branch. */
function land(work: string, files: Record<string, string | null>): void {
	for (const [path, text] of Object.entries(files)) {
		if (text === null) rmSync(join(work, path));
		else writeFileSync(join(work, path), text);
	}
	git(work, "add", "-A");
	git(work, "commit", "-q", "-m", "land");
	git(work, "push", "-q", "origin", "HEAD:refs/heads/main");
}

/** Claim `path` from `work` as `quest start` does, reading the upstream tree first. */
async function start(
	work: string,
	github: FakeGitHub,
	warnings: string[] = [],
	path = ONE,
	onto: string | null = null,
) {
	const dependencies = deps(github, warnings);
	return startQuest(work, await target(work, "origin", dependencies, onto), path, "[S] One", dependencies);
}

/** The branch tip on a bare repository, or "" when it is missing. */
function tip(bare: string, branch = BRANCH): string {
	return git(bare, "for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`);
}

/** Run the CLI and wait for it. */
async function cli(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
	let stdout = "";
	let stderr = "";
	const out: Output = { stdout: (text) => void (stdout += text), stderr: (text) => void (stderr += text) };
	const code = await main(args, out);
	return { code, stdout, stderr };
}

describe("start on GitHub", () => {
	test("claims a free quest with an empty commit and a draft PR", async () => {
		const bare = upstream();
		const github = new FakeGitHub();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		const started = await start(work, github);

		expect(started).toEqual({
			branch: BRANCH,
			sha: tip(bare),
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
		expect(github.pulls[0].body).toBe(`Claims [${ONE}](https://github.com/example/project/blob/main/${ONE}).`);
	});

	test("links the quest by its repository path when the tree is below the top level", async () => {
		const bare = initRepository(undefined, { bare: true });
		const work = tempDir();
		initRepository(work);
		mkdirSync(join(work, "sub"));
		cpSync(join(Tree.baseline().path, "quest"), join(work, "sub", "quest"), { recursive: true });
		git(work, "add", ".");
		git(work, "commit", "-q", "-m", "seed");
		git(work, "remote", "add", "origin", UPSTREAM);
		git(work, "config", `url.${bare}.insteadOf`, UPSTREAM);
		git(work, "push", "-q", "origin", "HEAD:refs/heads/main");
		const github = new FakeGitHub();

		await start(join(work, "sub"), github);
		expect(github.pulls[0].body).toBe(`Claims [${ONE}](https://github.com/example/project/blob/main/sub/${ONE}).`);
	});

	test("fast-forwards the quest branch a worktree already has checked out", async () => {
		const bare = upstream();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		git(work, "switch", "-q", "-c", BRANCH);
		const warnings: string[] = [];
		const started = await start(work, new FakeGitHub(), warnings);
		expect(warnings).toEqual([]);
		expect(git(work, "rev-parse", "HEAD")).toBe(started.sha);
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

	test("a detached checkout switches to the claim", async () => {
		const bare = upstream();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		git(work, "switch", "-q", "--detach");
		const started = await start(work, new FakeGitHub());
		expect(started.worktree).toBeNull();
		expect(git(work, "symbolic-ref", "HEAD")).toBe(`refs/heads/${BRANCH}`);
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

	test("reuses the worktree that has the branch checked out, wherever it lives", async () => {
		const bare = upstream();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		const elsewhere = join(tempDir(), "mine");
		git(work, "worktree", "add", "-q", "-b", BRANCH, elsewhere, "main");
		const warnings: string[] = [];
		const started = await start(work, new FakeGitHub(), warnings);
		expect(warnings).toEqual([]);
		expect(realpathSync.native(started.worktree!)).toBe(realpathSync.native(elsewhere));
		expect(git(elsewhere, "rev-parse", "HEAD")).toBe(started.sha);
		expect(existsSync(join(work, ".worktrees"))).toBe(false);
	});

	test("restores the worktree an earlier claim made once its branch is gone", async () => {
		const bare = upstream();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		const github = new FakeGitHub();
		const path = (await start(work, github)).worktree!;
		await releaseQuest(work, ONE, "origin", deps(github));
		git(path, "switch", "-q", "--detach");
		git(work, "branch", "-q", "-D", BRANCH);
		const second = await start(work, github);
		expect(second.worktree).toBe(path);
		expect(git(path, "rev-parse", "HEAD")).toBe(second.sha);
		expect(git(path, "symbolic-ref", "HEAD")).toBe(`refs/heads/${BRANCH}`);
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

	test("leaves a different branch at the expected path untouched", async () => {
		const bare = upstream();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		const path = worktreeOf(work);
		git(work, "worktree", "add", "-q", "-b", "other", path);
		await expect(start(work, new FakeGitHub())).rejects.toThrow(/refusing to adopt/);
		expect(git(path, "symbolic-ref", "HEAD")).toBe("refs/heads/other");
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
		await releaseQuest(work, ONE, "origin", deps(github));
		git(work, "config", "submodule.lib.url", sub);
		const started = await start(work, github);
		expect(started.worktree).toBe(path);
		expect(git(path, "rev-parse", "HEAD")).toBe(started.sha);
		expect(git(path, "symbolic-ref", "HEAD")).toBe(`refs/heads/${BRANCH}`);
		expect(readFileSync(join(path, "lib", "lib", ONE), "utf8")).toBe(readFileSync(join(inner, ONE), "utf8"));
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
		mkdirSync(worktreeOf(work), { recursive: true });
		await expect(start(work, new FakeGitHub())).rejects.toThrow(
			/^claimed quest\/m0\/epic\/one\.md at https:\/\/github\.com\/example\/project\/pull\/1, but no checkout is on quest\/m0\/epic\/one: .*refusing to adopt/,
		);
		expect(tip(bare)).not.toBe("");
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

	test("refuses a quest whose branch is already upstream", async () => {
		const bare = upstream();
		git(bare, "branch", BRANCH, "main");
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		await expect(start(work, new FakeGitHub())).rejects.toThrow(
			new Refusal(`${ONE} is held by branch ${BRANCH}, with no open PR`),
		);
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
		const github = new FakeGitHub();
		github.closed("example/project", BRANCH, git(elsewhere, "rev-parse", "HEAD"), true);
		const warnings: string[] = [];
		const started = await start(work, github, warnings);
		expect(warnings).toEqual([]);
		expect(realpathSync.native(started.worktree!)).toBe(realpathSync.native(elsewhere));
		expect(git(elsewhere, "rev-parse", "HEAD")).toBe(started.sha);
		expect(existsSync(join(elsewhere, "scratch.txt"))).toBe(true);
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

	test("restarting a checked-out branch keeps a staged edit whose file is restored in the working copy", async () => {
		const bare = upstream();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		const elsewhere = join(tempDir(), "mine");
		git(work, "worktree", "add", "-q", "-b", BRANCH, elsewhere, "main");
		git(elsewhere, "commit", "-q", "--allow-empty", "-m", "earlier");
		const file = git(elsewhere, "ls-files").split("\n")[0];
		const original = readFileSync(join(elsewhere, file), "utf8");
		writeFileSync(join(elsewhere, file), `${original}staged\n`);
		git(elsewhere, "add", file);
		writeFileSync(join(elsewhere, file), original);
		const github = new FakeGitHub();
		github.closed("example/project", BRANCH, git(elsewhere, "rev-parse", "HEAD"), true);
		await start(work, github);
		expect(git(elsewhere, "diff", "--cached", "--name-only")).toBe(file);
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
		git(
			elsewhere,
			"update-index",
			"--add",
			"--cacheinfo",
			`160000,${git(elsewhere, "rev-parse", "HEAD")},deps/lib`,
		);
		git(elsewhere, "commit", "-q", "-m", "pin a submodule");
		mkdirSync(join(elsewhere, "deps/lib"), { recursive: true });
		writeFileSync(join(elsewhere, "deps/lib/.git"), "gitdir: nowhere\n");
		const github = new FakeGitHub();
		github.closed("example/project", BRANCH, git(elsewhere, "rev-parse", "HEAD"), true);
		await expect(start(work, github)).rejects.toThrow(/submodule deps\/lib at a pin the base has moved/);
		expect(tip(bare)).toBe("");
		expect(github.open_("example/project")).toEqual([]);
	});

	test("a stale branch registered to a worktree that vanished is refused before any claim is pushed", async () => {
		const bare = upstream();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		const elsewhere = join(tempDir(), "mine");
		git(work, "worktree", "add", "-q", "-b", BRANCH, elsewhere, "main");
		const github = new FakeGitHub();
		rmSync(elsewhere, { recursive: true });
		await expect(start(work, github)).rejects.toThrow(/no longer exists; run git worktree prune/);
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

	for (const conflict of ["quest/m0/epic", `${BRANCH}/child`]) {
		test(`local branch ${conflict} blocks the claim before publication`, async () => {
			const bare = upstream();
			const work = clone(UPSTREAM, { [UPSTREAM]: bare });
			const github = new FakeGitHub();
			git(work, "branch", conflict);
			const before = git(work, "rev-parse", conflict);

			await expect(start(work, github)).rejects.toThrow(`local branch ${conflict} conflicts with ${BRANCH}`);
			expect(git(work, "rev-parse", conflict)).toBe(before);
			expect(tip(bare)).toBe("");
			expect(github.pulls).toEqual([]);
		});
	}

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

		const released = await releaseQuest(work, ONE, "origin", deps(github));
		expect(released).toEqual({ branch: BRANCH, closed: [started.url] });
		expect(tip(forkBare)).toBe("");
	});

	test("a fork whose parent keeps no quests claims on itself", async () => {
		const parentBare = initRepository(undefined, { bare: true });
		const forkBare = upstream();
		const github = new FakeGitHub();
		github.files.delete("example/project/quest/README.md");
		github.fork("me/project");
		const work = clone(FORK, { [FORK]: forkBare, [UPSTREAM]: parentBare });

		const started = await start(work, github);
		expect(started.url).toBe("https://github.com/me/project/pull/1");
		expect(tip(forkBare)).toBe(started.sha);
		expect(tip(parentBare)).toBe("");
		expect(github.pulls).toMatchObject([
			{ base: "me/project", head: { ref: BRANCH, repo: { full_name: "me/project" } } },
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

	test("looks up a parent's README below a directory whose name a URL would cut short", async () => {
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

		await start(join(work, dir), github);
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

	test("release deletes the empty claim branch and closes its PR", async () => {
		const bare = upstream();
		const github = new FakeGitHub();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		const started = await start(work, github);

		expect(await releaseQuest(work, ONE, "origin", deps(github))).toEqual({
			branch: BRANCH,
			closed: [started.url],
		});
		expect(tip(bare)).toBe("");
		expect(github.pulls[0].state).toBe("closed");
	});

	test("release refuses a branch with work on it", async () => {
		const bare = upstream();
		const github = new FakeGitHub();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		const { worktree } = await start(work, github);
		appendFileSync(join(worktree!, ONE), "\nWork in progress.\n");
		git(worktree!, "commit", "-q", "-m", "work", "--", ONE);
		git(worktree!, "push", "-q", "origin", `refs/heads/${BRANCH}:refs/heads/${BRANCH}`);

		await expect(releaseQuest(work, ONE, "origin", deps(github))).rejects.toThrow(
			new Refusal(
				`${BRANCH} on origin has work beyond its empty claim commit; close its PR yourself to abandon that work`,
			),
		);
		expect(tip(bare)).toBe(git(worktree!, "rev-parse", "HEAD"));
		expect(github.pulls[0].state).toBe("open");

		// An empty commit after the work, such as a CI retrigger, is not a claim either.
		git(worktree!, "commit", "-q", "--allow-empty", "-m", "retrigger");
		git(worktree!, "push", "-q", "origin", `refs/heads/${BRANCH}:refs/heads/${BRANCH}`);
		await expect(releaseQuest(work, ONE, "origin", deps(github))).rejects.toThrow(Refusal);
		expect(tip(bare)).toBe(git(worktree!, "rev-parse", "HEAD"));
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

describe("start on GitHub, read through the Kixel Quest serving it", () => {
	/** A clone of the GitHub repository, whose reads Kixel Quest serves, with each GitHub request recorded. */
	function served(): { bare: string; work: string; kixel: FakeKixelQuest; github: FakeGitHub; asked: string[] } {
		const kixel = new FakeKixelQuest();
		kixel.served = ["example/project"];
		const github = new FakeGitHub();
		const asked: string[] = [];
		for (const [name, value] of Object.entries(kixelEnv())) stubEnv(name, value);
		stubEnv("GH_TOKEN", "person");
		stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(String(input));
			if (url.origin === KIXEL) return kixel.fetch(input, init);
			asked.push(`${init?.method ?? "GET"} ${url.pathname}`);
			return github.deps().fetch(input, init);
		});
		const bare = upstream();
		return { bare, work: clone(UPSTREAM, { [UPSTREAM]: bare }), kixel, github, asked };
	}
	afterEach(() => {
		unstubAllEnvs();
		unstubAllGlobals();
	});

	test("claims and releases on open-PR lists from the forge, never a GitHub list or a minted token", async () => {
		const { bare, work, kixel, github, asked } = served();
		// The forge's list predates the new PR's webhook, so the claim stands without seeing its own PR there.
		const first = await cli("--root", work, "start", ONE);
		expect(first).toEqual({
			code: 0,
			stdout: `https://github.com/example/project/pull/1\n${worktreeOf(work)}\n`,
			stderr: "",
		});
		expect(kixel.calls.map(({ call }) => call)).toEqual(["held", "pulls"]);

		// Once the webhook lands, the forge lists it, and the release closes it on GitHub.
		kixel.add({ branch: BRANCH, draft: true, title: "One" });
		const released = await cli("--root", work, "start", "--release", ONE);
		expect(released.code, released.stderr).toBe(0);
		expect(tip(bare)).toBe("");
		expect(github.pulls[0]!.state).toBe("closed");
		expect(kixel.calls.map(({ call }) => call)).toEqual(["held", "pulls", "pulls"]);
		expect(kixel.requests.filter((request) => !/ \/forge(\/\w+)?$/.test(request))).toEqual([]);
		// The person's own token makes only the upstream lookups and the writes.
		expect(asked.filter((request) => request.startsWith("GET") && request.endsWith("/pulls"))).toEqual([]);
		expect(asked).toContain("POST /repos/example/project/pulls");
		expect(asked).toContain("POST /graphql");
	});

	test("an earlier PR only the list after the open sees keeps the claim, closing this one", async () => {
		const { bare, work, kixel, github } = served();
		// The racing claimer's PR is #1, so this one opens as #2.
		github.closed("example/project", "older", "b".repeat(40), true);
		const earlier = kixel.add({ branch: BRANCH, draft: true, created: 0 });
		// Opened elsewhere after the held check, as a racing claimer's is.
		kixel.pulls.pop();
		github.onCreate = () => kixel.pulls.push(earlier);
		const out = await cli("--root", work, "start", ONE);
		expect(out.code, out.stderr).toBe(3);
		expect(out.stderr).toContain(`${kixel.url(earlier.number)} claimed ${ONE} first`);
		expect(github.pulls[1]!.state).toBe("closed");
		expect(tip(bare)).toBe("");
	});

	test("a rate-limited list read takes the claim back and names when to retry", async () => {
		const { bare, work, kixel, github } = served();
		kixel.fail = { status: 429, error: "read budget spent", call: "pulls", retryAfter: "90" };
		const out = await cli("--root", work, "start", ONE);
		expect(out).toEqual({
			code: 1,
			stdout: "",
			stderr: `quest: Kixel Quest (${KIXEL}) failed POST /forge/pulls: it is rate limiting your requests (HTTP 429, read budget spent); try again in 90 seconds; rerun this command with QUEST_FORGE=github; leave it unset otherwise, since it spends your GitHub quota\n`,
		});
		expect(github.pulls[0]!.state).toBe("closed");
		expect(tip(bare)).toBe("");
	});

	test("a claim that cannot be taken back after a failed list read names both failures", async () => {
		const { work, kixel } = served();
		kixel.fail = { status: 429, error: "read budget spent", call: "pulls", retryAfter: "90" };
		const served_ = globalThis.fetch;
		stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) =>
			String(init?.body).includes("closePullRequest")
				? Response.json({ message: "Validation Failed" }, { status: 422 })
				: served_(input, init),
		);
		const out = await cli("--root", work, "start", ONE);
		expect(out.code).toBe(1);
		expect(out.stderr).toContain("try again in 90 seconds");
		expect(out.stderr).toContain("taking back the claim on https://github.com/example/project/pull/1 then failed");
	});

	test("quest review reads the branch and PR body directly from GitHub GraphQL", async () => {
		const { work, kixel, github: fake, asked } = served();
		// The forge's list predates the `## Models` record just written, which GitHub already has.
		kixel.add({ branch: "feature", body: "Does it." });
		fake.open("example/project", "feature", "example/project", { body: "Does it.\n\n## Models\n\n- Size: S\n" });
		// Through the stubbed fetch, which records each GitHub request.
		const github = () => ({ ...fake.deps(), fetch: globalThis.fetch });
		const forge = {
			env: process.env,
			fetch: globalThis.fetch,
			now: Date.now,
			sleep: async () => {},
			github,
			warn: () => {},
		};
		const deps = { github, forge: (repository: Repository) => forgeFor(repository, forge), warn: () => {} };
		expect(await pullModels(work, "origin/main", "feature", deps)).toEqual({ sizes: ["S"], implementers: [] });
		expect(kixel.calls).toEqual([]);
		expect(asked).toEqual(["POST /graphql", "POST /graphql", "POST /graphql"]);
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

	test("claims a quest whose tree is below the repository root", async () => {
		const bare = initRepository(undefined, { bare: true });
		const work = tempDir();
		initRepository(work);
		mkdirSync(join(work, "sub"));
		cpSync(join(Tree.baseline().path, "quest"), join(work, "sub", "quest"), { recursive: true });
		git(work, "add", ".");
		git(work, "commit", "-q", "-m", "seed");
		git(work, "remote", "add", "origin", bare);
		git(work, "push", "-q", "origin", "HEAD:refs/heads/main");

		const out = await cli("--root", join(work, "sub"), "start", ONE);
		expect(out.code, out.stderr).toBe(0);
		expect(out.stdout).toBe(`${BRANCH}\n${join(worktreeOf(work), "sub")}\n`);
		expect(tip(bare)).not.toBe("");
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

	test.each(["quest", `${BRANCH}/extra`])("refuses with exit 3 while branch %s is in the way", async (blocker) => {
		const { bare, work } = plain();
		git(bare, "branch", blocker, "main");
		const out = await cli("--root", work, "start", ONE);
		expect(out.code).toBe(3);
		expect(out.stderr).toContain(`\n- ${blocker}: whether it is a merged PR's head is unknown off GitHub\n`);
		// The blocker stays, and no claim branch was pushed.
		expect(git(bare, "for-each-ref", "--format=%(refname:short)", "refs/heads/")).toBe(`main\n${blocker}`);
	});

	test("releases the claim", async () => {
		const { bare, work } = plain();
		await cli("--root", work, "start", ONE);
		expect(await cli("--root", work, "start", "--release", ONE)).toEqual({
			code: 0,
			stdout: `deleted ${BRANCH}\n`,
			stderr: "",
		});
		expect(tip(bare)).toBe("");
		expect((await cli("--root", work, "start", "--release", ONE)).code).toBe(1);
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
			"quest/m0/epic/two.md": TWO.replace(/\n## Required\n[^]*$/, ""),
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
		forge: async () => new GitHubForge(reading(offline.github())),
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
		expect(github.pulls[0].body).toBe(`Claims [${ONE}](https://github.com/example/project/blob/main/${ONE}).`);

		// The same quest cannot be claimed again, for the default branch or the release.
		const other = clone(UPSTREAM, { [UPSTREAM]: bare });
		await expect(start(other, github)).rejects.toThrow(Refusal);
		await expect(start(other, github, [], ONE, "release")).rejects.toThrow(Refusal);

		// Without --base, release reads the branch the claim builds on from its open PR.
		expect(await releaseQuest(work, ONE, "origin", deps(github))).toEqual({
			branch: BRANCH,
			closed: [started.url],
		});
		expect(tip(bare)).toBe("");
	});

	test("an explicit default base refuses a release-based claim as work on it", async () => {
		const { bare } = diverged();
		const github = new FakeGitHub();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		await start(work, github, [], ONE, "release");
		await expect(releaseQuest(work, ONE, "origin", deps(github), "main")).rejects.toThrow(Refusal);
		expect(await releaseQuest(work, ONE, "origin", deps(github), "release")).toMatchObject({ branch: BRANCH });
	});

	for (const landed of ["main", "squash", "unlanded"]) {
		test(`cross-base retry from divergent main (${landed})`, async () => {
			const { bare, release, trunk } = diverged();
			const github = new FakeGitHub();
			const work = clone(UPSTREAM, { [UPSTREAM]: bare });
			git(work, "fetch", "-q", "origin", "main");
			git(work, "switch", "-q", "-c", BRANCH, trunk);
			if (landed !== "main") git(work, "commit", "-q", "--allow-empty", "-m", "earlier work");
			const earlier = git(work, "rev-parse", BRANCH);
			if (landed === "squash") github.closed("example/project", BRANCH, earlier, true);
			git(work, "switch", "-q", "main");
			const warnings: string[] = [];
			const started = await start(work, github, warnings, ONE, "release");
			expect(git(work, "rev-parse", `${started.sha}^@`)).toBe(release);
			if (landed === "unlanded") {
				expect(git(work, "rev-parse", BRANCH)).toBe(earlier);
				expect(warnings.join("\n")).toContain("do not merge");
				expect(warnings.join("\n")).toContain(started.sha);
			} else {
				expect(git(work, "rev-parse", BRANCH)).toBe(started.sha);
				expect(warnings).toEqual([]);
			}
		});
	}

	test("retrying a released default-branch claim with --base restarts it on the base branch", async () => {
		const { bare, release, trunk } = diverged();
		const github = new FakeGitHub();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		await start(work, github);
		await releaseQuest(work, ONE, "origin", deps(github));
		const warnings: string[] = [];
		const started = await start(work, github, warnings, ONE, "release");
		expect(warnings.filter((warning) => warning.includes("earlier attempt"))).toEqual([]);
		expect(git(work, "rev-parse", BRANCH)).toBe(started.sha);
		expect(git(bare, "rev-parse", `${started.sha}^@`)).toBe(release);
		expect(() => git(work, "merge-base", "--is-ancestor", trunk, BRANCH)).toThrow();
	});

	test("fails on a base branch the upstream lacks before pushing a claim", async () => {
		const bare = upstream();
		const github = new FakeGitHub();
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		await expect(start(work, github, [], ONE, "nope")).rejects.toThrow("has no branch nope");
		expect(tip(bare)).toBe("");
		expect(github.pulls).toEqual([]);
	});

	test("a fork pushes a base-branch claim to itself, built on the upstream's branch", async () => {
		const { bare, release } = diverged();
		const forkBare = upstream();
		const github = new FakeGitHub();
		github.fork("me/project");
		const work = clone(FORK, { [FORK]: forkBare, [UPSTREAM]: bare });
		const started = await start(work, github, [], ONE, "release");
		expect(tip(forkBare)).toBe(started.sha);
		expect(git(forkBare, "rev-parse", `${started.sha}^@`)).toBe(release);
		expect(tip(bare)).toBe("");
		expect(github.pulls).toMatchObject([{ into: "release", head: { repo: { full_name: "me/project" } } }]);
	});

	test("a claim whose PR merged into the base branch still holds while the default branch keeps the quest", async () => {
		const { bare, release } = diverged();
		git(bare, "branch", BRANCH, release);
		const github = new FakeGitHub();
		github.closed("example/project", BRANCH, release, true).into = "release";
		const work = clone(UPSTREAM, { [UPSTREAM]: bare });
		await expect(start(work, github)).rejects.toThrow(
			new Refusal(`${ONE} is held by branch ${BRANCH}, with no open PR`),
		);
		expect(tip(bare)).toBe(release);

		// Once the default branch retires the quest, nothing offers it again.
		git(work, "pull", "-q", "--ff-only", "origin", "main");
		land(work, { [ONE]: null });
		await expect(start(work, github)).rejects.toThrow(notUpstream(ONE));
	});
});
