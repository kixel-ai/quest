// Claims on local bare remotes, with GitHub replayed in memory. URL rewrites (`insteadOf`) let a github.com remote name
// reach a local bare repository.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GitHub, type GitHubDependencies, type ObjectValue } from "@kixel-ai/quest-github/client";
import type { Output } from "../src/commands/cli";
import { main } from "../src/main";
import { target } from "../src/pr/claims";
import { startQuest } from "../src/pr/start";
import { configure, describedOutput, GIT_SETTINGS, Tree, template } from "./fixture";

export const ONE = "quest/m0/epic/one.md";
export const BRANCH = "quest/m0/epic/one";
export const UPSTREAM = "https://github.com/example/project.git";
export const FORK = "https://github.com/me/project.git";

/** Where a claim from `work`, on the default branch, puts the worktree for `BRANCH`. */
export function worktreeOf(work: string, branch = BRANCH): string {
	const hash = createHash("sha256").update(branch).digest("hex").slice(0, 8);
	return join(realpathSync.native(work), ".worktrees", `${branch.replaceAll("/", "-").slice(0, 100)}-${hash}`);
}

export function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** A bare repository whose default branch holds the baseline tree. */
export const upstream = template((dir) => {
	git(dir, "clone", "-q", "--bare", Tree.committed().path, ".");
	configure(dir, GIT_SETTINGS);
});

/** The committed baseline, tracking origin's main, with no origin URL until `clone` sets one. */
export const baselineClone = template((dir) => {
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
export function clone(url: string, routes: Record<string, string> = {}): string {
	const dir = baselineClone();
	configure(dir, { "remote.origin.url": url });
	for (const [from, to] of Object.entries(routes)) configure(dir, { [`url.${to}.insteadOf`]: from });
	return dir;
}

export interface Pull {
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
export class FakeGitHub {
	/** The open issues labeled `quest`, as `QuestIssues` lists them. */
	questIssues: ObjectValue[] = [];
	readonly repos = new Map<string, ObjectValue>();
	readonly pulls: Pull[] = [];
	/** The status of each `owner/repo/path` contents lookup on a default branch; any other path is a 404. */
	readonly files = new Map<string, number>([["example/project/quest/README.md", 200]]);
	/** The `tip...head` comparisons the forge answers `ahead` to, as for a head this clone never fetched. */
	readonly compares = new Set<string>();
	/** Runs after each PR is created, as when another claimer opens one at the same moment. */
	onCreate?: () => void;
	/** The bare repository behind `example/project`, whose branches then give its open PRs their heads. */
	bare?: string;
	/** The rules on every branch. */
	rules: ObjectValue[] = [];
	/** Whether GitHub refuses to open PRs. */
	refusing = false;
	/** Whether GitHub refuses to list open PRs. */
	unlisted = false;
	/** Labels on each PR, by number. */
	readonly labels = new Map<number, string[]>();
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

	/** Follow the branches as GitHub does: a push moves an open PR's head, and a deleted branch closes it. */
	protected follow(bare: string): void {
		for (const pull of this.open_("example/project")) {
			const sha = tip(bare, pull.head.ref);
			if (sha === "") pull.state = "closed";
			else pull.head.sha = sha;
		}
	}

	protected handle(url: URL, init: RequestInit): Response {
		if (this.bare !== undefined) this.follow(this.bare);
		const method = init.method ?? "GET";
		const body = init.body ? (JSON.parse(String(init.body)) as ObjectValue) : {};
		const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status });
		let match = /^\/repos\/([^/]+\/[^/]+)$/.exec(url.pathname);
		if (match && method === "GET") {
			const repo = this.repos.get(match[1]);
			return repo ? json(200, repo) : json(404, { message: "Not Found" });
		}
		if (url.pathname === "/user" && method === "GET") return json(200, { login: "writer" });
		if (/\/rules\/branches\/[^/]+$/.test(url.pathname)) return json(200, this.rules);
		if (/\/branches\/[^/]+$/.test(url.pathname)) return json(200, { protected: false });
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
		if (match && method === "POST" && this.refusing) return json(422, { message: "Validation Failed" });
		if (match && method === "POST") {
			const [owner, ref] = String(body.head).includes(":") ? String(body.head).split(":") : [null, body.head];
			const headRepo = owner ? `${owner}/${match[1].split("/")[1]}` : match[1];
			const pull = this.open(match[1], String(ref), headRepo, {
				draft: body.draft === true,
				body: String(body.body),
				...(body.base === undefined || body.base === "main" ? {} : { into: String(body.base) }),
			});
			if (this.bare !== undefined) this.follow(this.bare);
			this.onCreate?.();
			return json(201, { ...pull, title: body.title, baseRef: body.base });
		}
		match = /^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/comments$/.exec(url.pathname);
		if (match && method === "GET") {
			const pull = this.pulls.find((p) => p.base === match![1] && p.number === Number(match![2]));
			return pull ? json(200, pull.comments ?? []) : json(404, { message: "Not Found" });
		}
		if (match && method === "POST") {
			const pull = this.pulls.find((p) => p.base === match![1] && p.number === Number(match![2]));
			if (pull === undefined) return json(404, { message: "Not Found" });
			const id = 1 + Math.max(0, ...(pull.comments ?? []).map((comment) => Number(comment.id)));
			const comment = {
				id,
				body: String(body.body),
				user: { login: "writer", type: "User" },
				created_at: new Date().toISOString(),
				html_url: `${pull.html_url}#issuecomment-${id}`,
			};
			pull.comments = [...(pull.comments ?? []), comment];
			return json(201, comment);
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
			if (query.includes("OpenPulls") && this.unlisted) return json(403, { message: "Forbidden" });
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
							title: "Work",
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
		if (url.pathname === "/graphql" && /^query QuestIssues\b/.test(String(body.query)))
			return json(200, {
				data: { repository: { issues: { pageInfo: { hasNextPage: false }, nodes: this.questIssues } } },
			});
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
		if (match && method === "PATCH") {
			const pull = this.pulls.find((p) => p.base === match![1] && p.number === Number(match![2]));
			if (pull === undefined) return json(404, { message: "Not Found" });
			if (body.state === "closed") pull.state = "closed";
			if (typeof body.body === "string") pull.body = body.body;
			return json(200, { ...pull, number: pull.number, full_name: match[1], state: pull.state });
		}
		if (match && method === "GET") {
			const pull = this.pulls.find((p) => p.base === match![1] && p.number === Number(match![2]));
			return pull
				? json(200, { ...pull, base: { ref: pull.into ?? "main", repo: { full_name: pull.base } }, mergeable: true })
				: json(404, { message: "Not Found" });
		}
		if (url.pathname === "/graphql" && String(body.query).includes("HoldOwnership")) {
			const { owner, repo, number } = body.variables as ObjectValue;
			const pull = this.pulls.find((p) => p.base === `${owner}/${repo}` && p.number === number)!;
			const labels = (this.labels.get(pull.number) ?? []).map((name) => ({ name }));
			return json(200, {
				data: {
					repository: {
						id: "R",
						databaseId: 1,
						active: null,
						awaitingPick: null,
						pullRequest: {
							number,
							id: String(this.pulls.indexOf(pull)),
							url: pull.html_url,
							state: pull.merged_at ? "MERGED" : pull.state.toUpperCase(),
							title: "Work",
							isDraft: pull.draft,
							body: pull.body,
							updatedAt: pull.updated_at,
							baseRefName: pull.into ?? "main",
							baseRefOid: "0".repeat(40),
							headRefName: pull.head.ref,
							headRefOid: pull.head.sha,
							mergeStateStatus: "CLEAN",
							labels: { nodes: labels },
							timelineItems: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] },
							claim: { nodes: [] },
							baseRepository: { databaseId: 1 },
							author: { __typename: "User", login: "writer" },
						},
					},
				},
			});
		}
		return json(404, { message: `no route for ${method} ${url.pathname} ${String(body.query ?? "").slice(0, 80)}` });
	}
}

export function deps(github: FakeGitHub, warnings: string[] = []) {
	return {
		github: () => github.deps(),
		reader: async () => new GitHub(github.deps()),
		warn: (message: string) => warnings.push(message),
	};
}

/** Commit `files` in `work`, where `null` deletes one, and push them to origin's default branch. */
export function land(work: string, files: Record<string, string | null>): void {
	for (const [path, text] of Object.entries(files)) {
		if (text === null) rmSync(join(work, path));
		else writeFileSync(join(work, path), text);
	}
	git(work, "add", "-A");
	git(work, "commit", "-q", "-m", "land");
	git(work, "push", "-q", "origin", "HEAD:refs/heads/main");
}

/** Claim `path` from `work` as `quest start` does, reading the upstream tree first. */
export async function start(
	work: string,
	github: FakeGitHub,
	warnings: string[] = [],
	path = ONE,
	onto: string | null = null,
	claimed?: Parameters<typeof startQuest>[5],
) {
	const dependencies = deps(github, warnings);
	return startQuest(work, await target(work, "origin", dependencies, onto), path, "[S] One", dependencies, claimed);
}

/** The branch tip on a bare repository, or "" when it is missing. */
export function tip(bare: string, branch = BRANCH): string {
	return git(bare, "for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`);
}

/** Run the CLI and wait for it. */
export async function cli(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
	let stdout = "";
	let stderr = "";
	const out: Output = {
		stdout: (text) => {
			stdout += text;
		},
		stderr: (text) => {
			stderr += text;
		},
	};
	const code = await main(args, out);
	await describedOutput(args, stdout);
	return { code, stdout, stderr };
}
