// Finding where a checkout's claims live, through its git remotes, and reading them there as
// `packages/core/src/github/claims.ts` decides them. Commands that must not disturb held work look here first,
// and `quest start` records a claim the same way, judging readiness by the upstream tree.
import { git } from "./git";
import { type Remote, readRemote, remoteRepository, requireRemote } from "./github";
import {
	type GitHubDependencies,
	GitHub,
	METADATA_TTL,
	RENAME_TTL,
	object,
	repositoryPath,
	string,
} from "@kixel-ai/quest-core/github/client";
import type { Claim, Forge, ForgeWrites, Holdings, OpenPull, Repository } from "@kixel-ai/quest-core/core";
import { mergedHolds, questBranches } from "@kixel-ai/quest-core/github/claims";
import { landingCheck } from "./landed";
import { GitHubWrites } from "./writes";
import { type Snapshot, snapshot } from "./tree";
import type { Merged } from "./worktree";

export interface ClaimDependencies {
	/** Called only when the remote is on GitHub, so other forges need no token. */
	github(): GitHubDependencies;
	/** The forge answering reads of a repository on GitHub, such as its claims and open PRs. */
	forge(repository: Repository): Promise<Forge>;
	warn(message: string): void;
}

/**
 * Whether the GitHub upstream holding a repository's origin claims merged a PR whose head is or descends from a
 * commit. Only a commit no local ref reaches asks, so other removals need no token.
 */
export function forgeMerged(deps: ClaimDependencies): Merged {
	return async (repository, commit) => {
		const origin = readRemote(repository, "origin");
		if (origin === null) return false; // No forge to ask.
		const up = await upstream(repository, origin, deps);
		return up.github !== null && mergedHolds(up.github.client, up.github.repository, commit);
	};
}

/** The GitHub repository an upstream's PRs and claims live on. */
export interface Hosting {
	/** Where PRs open and claims are checked. */
	repository: Repository;
	/** The repository the remote pushes to: `repository` itself, or a fork. */
	head: Repository;
	defaultBranch: string;
	/** Where this checkout's tree sits in the repository: empty at the top level, else a path ending in `/`. */
	prefix: string;
	/** The forge answering reads of `repository`, chosen on first use. */
	forge(): Promise<Forge>;
	/** The forge taking writes to `repository`, created on first use. */
	writes(): ForgeWrites;
	/** A link to `path` on the default branch. */
	link(path: string): string;
}

/**
 * Where claims live: the furthest repository up the remote's fork chain that
 * keeps quests, so a contributor's fork claims on the project it came from,
 * while a fork with its own quest tree claims on itself.
 */
export interface Upstream {
	/** The remote's name, or the upstream's URL when that is an ancestor; git reads upstream branches from it. */
	git: string;
	/** The URL the remote pushes to, where a claim branch is pushed. Read from git on first use. */
	readonly push: string;
	/**
	 * Where PRs open and claims are checked, with the GitHub client, the repository the remote fetches from, as
	 * GitHub names it now, and whether the token can push to the upstream or head repository (null when omitted);
	 * null off GitHub, where the claim branch is pushed without a PR.
	 */
	github:
		| (Hosting & {
				client: GitHub;
				fetched: Repository;
				/** The GitHub IDs of the upstream and head repositories. */
				repositoryId: number;
				headId: number;
				push: boolean | null;
				headPush: boolean | null;
				/**
				 * Whether `repository` is a private fork of a public parent, such as a security advisory's temporary
				 * fork, whose sessions, PRs, and reviews must never be attributed to that parent.
				 */
				isolated: boolean;
		  })
		| null;
}

/**
 * The upstream of `remote`. On GitHub, it walks from the remote's repository
 * up to each parent whose default branch holds the quest tree's README, and
 * stops at the first parent without one; a failed lookup fails rather than
 * stops the walk. An ancestor is reached with the same URL scheme as the
 * remote. Off GitHub, the remote is its own upstream. The head repository is where the
 * remote pushes, which may be a fork even when it fetches from upstream. Repository metadata may be up to
 * {@link METADATA_TTL} old.
 */
export async function upstream(root: string, remote: Remote, deps: ClaimDependencies): Promise<Upstream> {
	const ttl = METADATA_TTL;
	const source = remoteRepository(remote);
	if (source.repository === null) {
		return {
			git: remote.name,
			get push() {
				return remote.used().push;
			},
			github: null,
		};
	}

	const client = new GitHub(deps.github());
	const self = await repositoryInfo(client, source.repository, ttl);
	// Push somewhere other than the fetched repository, such as a fork, and that is the head; a push
	// URL off GitHub can open no PR, so it falls back to the fetched repository.
	const pushed = remoteRepository(remote, true).repository;
	const headInfo =
		pushed === null || same(pushed, self.repository) ? self : await repositoryInfo(client, pushed, ttl);
	const head = headInfo.repository;
	// The README where this checkout's tree sits, which may be below the top level.
	const prefix = git(root, ["rev-parse", "--show-prefix"]);
	// Pushing to a private fork of a public parent, such as fetching the parent and pushing to its security advisory's
	// fork, works on that fork alone.
	const up = headInfo.isolated ? headInfo : await base(client, self, prefix, ttl);
	let forge: Promise<Forge> | undefined;
	let writes: ForgeWrites | undefined;
	const { owner, repo } = up.repository;
	const github = {
		client,
		fetched: self.repository,
		repository: up.repository,
		repositoryId: up.id,
		head,
		headId: headInfo.id,
		push: up.push,
		headPush: headInfo.push,
		isolated: up.isolated,
		defaultBranch: up.defaultBranch,
		prefix,
		forge: () => (forge ??= deps.forge(up.repository)),
		writes: () => (writes ??= new GitHubWrites(deps.github(), landingCheck(root))),
		link: (path: string) =>
			`https://github.com/${owner}/${repo}/blob/${up.defaultBranch}/${encodeURI(prefix + path)}`,
	};
	return {
		// Reach an ancestor the way the remote is reached, so the same credentials work.
		// An isolated fork the remote only pushes to is reached the way it pushes there.
		git:
			up === self
				? remote.name
				: up === headInfo
					? remote.used().push
					: /^https:/.test(source.url)
						? up.https
						: up.ssh,
		get push() {
			return remote.used().push;
		},
		github,
	};
}

/** The branch `remote`'s HEAD names, as `git ls-remote --symref` reports it. */
export function defaultBranch(root: string, remote: string): string {
	const match = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(git(root, ["ls-remote", "--symref", remote, "HEAD"]));
	if (match === null) throw new Error(`${remote} names no default branch`);
	return match[1]!;
}

type Info = Awaited<ReturnType<typeof repositoryInfo>>;

/**
 * `self`, or the nearest fork ancestor whose default branch keeps the quest tree at `prefix`. The walk never crosses
 * from a private repository to a public parent, so a private fork's work is never attributed to, or probed on, it.
 */
async function base(client: GitHub, self: Info, prefix: string, ttl: number | undefined): Promise<Info> {
	let up = self;
	while (up.parent !== null && !up.isolated && (await has(client, up.parent.repository, `${prefix}quest/README.md`)))
		up = await repositoryInfo(client, up.parent.repository, ttl);
	return up;
}

/**
 * The repository a checkout of `repository`, whose tree sits at `prefix`, opens its PRs on, as `upstream` finds it,
 * with its GitHub ID, and whether it is `fixed`: only a repository that is no fork opens its PRs on itself whatever its
 * parents adopt, where a fork's moves to its upstream once that keeps the quest tree. Only reuse a fixed destination Kixel Quest still
 * serves. Read fresh before dropping records or following a fork's parent.
 */
export async function destination(
	client: GitHub,
	repository: Repository,
	prefix: string,
	{ pushed, served }: { pushed?: Repository; served?: Repository } = {},
): Promise<{ repository: Repository; id: number; fixed: boolean; isolated: boolean }> {
	if (served && !pushed) {
		const cached = await repositoryInfo(client, repository, RENAME_TTL);
		if (cached.parent === null && same(cached.repository, served))
			return { repository: cached.repository, id: cached.id, fixed: true, isolated: false };
	}
	const self = await repositoryInfo(client, repository, undefined);
	const head =
		pushed === undefined || same(pushed, self.repository) ? self : await repositoryInfo(client, pushed, undefined);
	const up = head.isolated ? head : await base(client, self, prefix, undefined);
	return { repository: up.repository, id: up.id, fixed: self.parent === null && !pushed, isolated: up.isolated };
}

/** An unreadable target cannot be ruled out as a private fork, so its sessions also stay separate. */
export async function isolatedFrom(client: GitHub, repository: Repository, destinationId: number): Promise<boolean> {
	const response = await client.request(repositoryPath(repository), {
		allow: [403, 404, 451],
		ttl: METADATA_TTL,
	});
	if (!response.ok) return true;
	const target = parseRepository(repository, await response.json());
	return target.isolated && target.id !== destinationId;
}

/** `repository` as GitHub names it now, following a rename or transfer, with its ID. */
export async function currentRepository(
	client: GitHub,
	repository: Repository,
): Promise<{ repository: Repository; id: number }> {
	const { repository: named, id } = await repositoryInfo(client, repository, METADATA_TTL);
	return { repository: named, id };
}

/**
 * A repository as GitHub names it, its ID, default branch and clone URLs, its parent and the parent's visibility when it
 * is a fork, whether it is a private fork of a public parent, and push permission, served from the cache unasked within
 * `ttl`. Missing visibility fails, since it decides what may be attributed upstream.
 */
async function repositoryInfo(client: GitHub, named: Repository, ttl: number | undefined) {
	const response = await client.request(repositoryPath(named), { ttl });
	return parseRepository(named, await response.json());
}

function parseRepository(
	named: Repository,
	value: unknown,
): {
	repository: Repository;
	id: number;
	defaultBranch: string;
	https: string;
	ssh: string;
	parent: { repository: Repository; private: boolean } | null;
	/** A private fork of a public parent. */
	isolated: boolean;
	push: boolean | null;
} {
	const info = object(value);
	const parent = info.fork === true && info.parent !== undefined && info.parent !== null ? object(info.parent) : null;
	const permissions =
		info.permissions != null && typeof info.permissions === "object" ? object(info.permissions) : null;
	if (typeof info.id !== "number" || !Number.isSafeInteger(info.id) || info.id < 1)
		throw new Error(`GitHub names no ID for ${repositoryPath(named)}`);
	if (typeof info.private !== "boolean") throw new Error(`GitHub names no visibility for ${repositoryPath(named)}`);
	if (parent !== null && typeof parent.private !== "boolean")
		throw new Error(`GitHub names no visibility for ${repositoryPath(named)}'s parent`);
	return {
		repository: { owner: string(object(info.owner).login), repo: string(info.name) },
		id: info.id,
		defaultBranch: string(info.default_branch),
		https: string(info.clone_url),
		ssh: string(info.ssh_url),
		parent:
			parent === null
				? null
				: {
						repository: { owner: string(object(parent.owner).login), repo: string(parent.name) },
						private: parent.private === true,
					},
		isolated: info.private && parent !== null && parent.private === false,
		push: permissions !== null && typeof permissions.push === "boolean" ? permissions.push : null,
	};
}

/** Whether `repository`'s default branch has `path`. Only a 404 says no; any other failure throws. */
export async function has(client: GitHub, repository: Repository, path: string): Promise<boolean> {
	const encoded = path.split("/").map(encodeURIComponent).join("/");
	const response = await client.request(`${repositoryPath(repository)}/contents/${encoded}`, { allow: [404] });
	return response.status !== 404;
}

/** Whether two names are the same repository; GitHub ignores case. */
export function same(a: Repository, b: Repository): boolean {
	return a.owner.toLowerCase() === b.owner.toLowerCase() && a.repo.toLowerCase() === b.repo.toLowerCase();
}

/** The `quest/*` branches on `remote` (a name or URL), with their tips. Plain git, so it works with any forge. */
export function remoteBranches(root: string, remote: string): Map<string, string> {
	return questBranches(listRemote(root, remote, ["refs/heads/quest/*"]));
}

/** The refs on `remote` matching `patterns`, by name, with their tips. */
function listRemote(root: string, remote: string, patterns: string[]): Map<string, string> {
	const refs = new Map<string, string>();
	for (const line of git(root, ["ls-remote", remote, ...patterns]).split("\n")) {
		if (line === "") continue;
		const [sha, ref] = line.split("\t");
		refs.set(ref, sha);
	}
	return refs;
}

/**
 * Which of `branches` someone holds: pushed to `remote` or its upstream, or the
 * head of an open PR in either. Without the remote it warns and checks nothing;
 * off GitHub it checks branches only.
 */
export async function claims(
	root: string,
	remote: string,
	branches: string[],
	deps: ClaimDependencies,
): Promise<Claim[]> {
	const up = await reach(root, remote, deps);
	return up === null ? [] : (await held(root, up, branches)).claims;
}

/**
 * The upstream of `remote` for reading claims, warning, when off GitHub,
 * that only branches count. Without the remote it warns and returns `null`.
 */
export async function reach(root: string, name: string, deps: ClaimDependencies): Promise<Upstream | null> {
	const remote = readRemote(root, name);
	if (remote === null) {
		deps.warn(`no ${name} remote, so claims were not checked`);
		return null;
	}
	const up = await upstream(root, remote, deps);
	if (up.github === null) deps.warn(`${name} is not on GitHub, so only its branches were checked for claims`);
	return up;
}

/**
 * Which of `branches` someone holds, as the upstream's forge decides it. `tips` are the upstream's
 * `quest/*` branches, when already read; the fork's are read through git too. Off GitHub, every
 * branch pushed upstream holds its quest.
 */
export async function held(
	root: string,
	up: Upstream,
	branches: string[],
	tips: Map<string, string> = remoteBranches(root, up.git),
): Promise<Holdings> {
	if (up.github === null)
		return {
			claims: [...new Set(branches)]
				.sort()
				.filter((branch) => tips.has(branch))
				.map((branch) => ({ branch, url: null, pull: null, contributor: null })),
			landed: new Map(),
		};
	const { repository, head } = up.github;
	const forge = await up.github.forge();
	const sources = {
		upstream: { repository, tips },
		...(same(head, repository) ? {} : { fork: { repository: head, tips: remoteBranches(root, up.push) } }),
	};
	return (await forge.held(sources, branches)).value;
}

/**
 * The open drafts in the upstream of the remote `name`, from any head
 * repository. Reading them needs a forge, so without the remote, off GitHub,
 * or when the forge cannot be reached or refuses, it warns that they were
 * skipped and returns none, leaving the caller the quest tree.
 */
export async function openDrafts(root: string, name: string, deps: ClaimDependencies): Promise<OpenPull[]> {
	const remote = readRemote(root, name);
	if (remote === null) {
		deps.warn(`no ${name} remote, so draft PRs were skipped`);
		return [];
	}
	try {
		const up = await upstream(root, remote, deps);
		if (up.github === null) {
			deps.warn(`${name} is not on GitHub, so draft PRs were skipped`);
			return [];
		}
		const pulls = (await (await up.github.forge()).pulls(up.github.repository)).value;
		return pulls.filter((pull) => pull.draft).sort((a, b) => a.number - b.number);
	} catch (error) {
		deps.warn(`draft PRs were skipped: ${error instanceof Error ? error.message : String(error)}`);
		return [];
	}
}

/**
 * Where a claim lands: the remote, its upstream, and the upstream default branch's tip and quest tree, which decide
 * readiness, and the other upstream branch the claim builds on and opens its PR against, when one was chosen.
 */
export interface Target extends UpstreamRefs {
	remote: string;
	up: Upstream;
	tree: Snapshot;
	/** The non-default upstream branch, such as a release branch, and its fetched tip; `null` builds on the default branch. */
	onto: { branch: string; tip: string } | null;
}

/**
 * The target for claims pushed to `remote`, read from the fetched upstream default branch, building on the upstream
 * branch `onto` when given, which must exist.
 */
export async function target(
	root: string,
	remote: string,
	deps: ClaimDependencies,
	onto: string | null = null,
): Promise<Target> {
	const up = await upstream(root, requireRemote(root, remote), deps);
	const refs = upstreamRefs(root, up.git);
	const tree = snapshot(root, refs.base, deps.warn);
	return {
		remote,
		up,
		...refs,
		tree,
		onto: onto === null ? null : { branch: onto, tip: upstreamTip(root, up.git, onto) },
	};
}

/** The tip of `branch` on `remote` (a name or URL), fetched so it can be built on; fails when there is no such branch. */
export function upstreamTip(root: string, remote: string, branch: string): string {
	const tip = listRemote(root, remote, [`refs/heads/${branch}`]).get(`refs/heads/${branch}`);
	if (tip === undefined) throw new Error(`${remote} has no branch ${branch}`);
	ensure(root, remote, tip);
	return tip;
}

/** What the upstream holds, read with one `ls-remote`. */
interface UpstreamRefs {
	/** The default branch's tip, fetched so it can be read and built on. */
	base: string;
	/** The `quest/*` branches, with their tips. */
	branches: Map<string, string>;
}

/** The refs of `remote` (a name or URL) that claims read. */
export function upstreamRefs(root: string, remote: string): UpstreamRefs {
	const refs = listRemote(root, remote, ["HEAD", "refs/heads/quest/*"]);
	const base = refs.get("HEAD");
	if (!base) throw new Error(`${remote} has no default branch`);
	ensure(root, remote, base);
	return { base, branches: questBranches(refs) };
}

/** Make `sha` from `remote` available locally. */
export function ensure(root: string, remote: string, sha: string): void {
	try {
		git(root, ["cat-file", "-e", `${sha}^{commit}`]);
	} catch {
		git(root, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", remote, sha]);
	}
}
