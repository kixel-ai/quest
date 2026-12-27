// Finding where a checkout's claims live, through its git remotes, and reading them there as
// `packages/github/src/claims.ts` decides them. Commands that must not disturb held work look here first,
// and `quest start` records a claim the same way, judging readiness by the upstream tree.

import {
	type Claim,
	type Holdings,
	InputError,
	type OpenPull,
	type PullRequest,
	type Repository,
} from "@kixel-ai/quest-core/forge";
import { type AuthoredPull, held as heldOn, openPullRequests, questBranches } from "@kixel-ai/quest-github/claims";
import {
	GitHub,
	type GitHubDependencies,
	GitHubRateLimitError,
	type GitHubReader,
	METADATA_TTL,
	object,
	RENAME_TTL,
	repositoryPath,
	string,
} from "@kixel-ai/quest-github/client";
import { type Snapshot, snapshot } from "../quest/tree";
import { git } from "../sys/git";
import { parsePull, type Remote, readRemote, remoteRepository, requireRemote } from "./github";

/** The client to read a repository with. */
type ReaderOf = (repository: Repository) => Promise<GitHubReader>;

export interface ClaimDependencies {
	/** The person's own token, which writes. Called only when the remote is on GitHub, so other hosts need no token. */
	github(): GitHubDependencies;
	/** What reads a repository: its App read token's client when there is one, else the person's own. */
	reader: ReaderOf;
	warn(message: string): void;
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

/** What {@link resolveRepo} needs of a repository, as GitHub names it now. */
interface RepoInfo {
	repository: Repository;
	id: number;
	/** The repository it forks, when it is a fork. */
	parent: Repository | null;
	/** A private fork of a public parent. */
	isolated: boolean;
	/** Whether the token can push to it; null when GitHub does not say. */
	push: boolean | null;
}

/** How to read repositories: {@link restSource}'s cached metadata, or a query that reads more along with it. */
interface RepoSource<Info extends RepoInfo> {
	info(repository: Repository): Promise<Info>;
	/** Whether the default branch has `path`. Only its absence says no; any other failure throws. */
	has(repository: Repository, path: string): Promise<boolean>;
}

/** A repository as {@link restSource} reads it, with its default branch and clone URLs. */
interface RestInfo extends RepoInfo {
	defaultBranch: string;
	https: string;
	ssh: string;
}

/** Where a remote's work goes on GitHub, as {@link resolveRepo} finds it. */
interface RepoContext<Info extends RepoInfo> {
	/** The repository the remote fetches from. */
	fetched: Info;
	/** The repository the remote pushes to: `fetched` itself, or another such as a fork. */
	head: Info;
	/** Where PRs open and claims are checked: `fetched`, a fork ancestor of it, or an isolated `head`. */
	up: Info;
}

/**
 * Where the work of `remote` goes, or null off GitHub. It walks from the remote's repository up to each parent whose
 * default branch holds the quest tree's README, and stops at the first parent without one; a failed lookup fails
 * rather than stops the walk. A private fork of a public parent keeps its work to itself, so pushing to one decides
 * where work goes, unless `fetches` asks only where what the remote fetches goes, as for a review's base.
 */
export async function resolveRepo<Info extends RepoInfo>(
	root: string,
	remote: Remote,
	source: RepoSource<Info>,
	{ fetches = false } = {},
): Promise<RepoContext<Info> | null> {
	const { repository } = remoteRepository(remote);
	if (repository === null) return null;
	// A push URL off GitHub can open no PR, so it falls back to the fetched repository.
	const pushed = remoteRepository(remote, true).repository ?? undefined;
	// The README where this checkout's tree sits, which may be below the top level.
	return walk(source, repository, pushed, git(root, ["rev-parse", "--show-prefix"]), fetches);
}

/** {@link resolveRepo} for a checkout fetching from `repository`, pushing to `pushed`, whose tree sits at `prefix`. */
async function walk<Info extends RepoInfo>(
	source: RepoSource<Info>,
	repository: Repository,
	pushed: Repository | undefined,
	prefix: string,
	fetches = false,
): Promise<RepoContext<Info>> {
	const fetched = await source.info(repository);
	const head = pushed === undefined || same(pushed, fetched.repository) ? fetched : await source.info(pushed);
	// Pushing to a private fork of a public parent, such as fetching the parent and pushing to its security advisory's
	// fork, works on that fork alone.
	if (head.isolated && !fetches) return { fetched, head, up: head };
	let up = fetched;
	// Never cross from a private repository to a public parent, so its work is never attributed to, or probed on, it.
	while (up.parent !== null && !up.isolated && (await source.has(up.parent, `${prefix}quest/README.md`)))
		up = await source.info(up.parent);
	return { fetched, head, up };
}

/** Read each repository over REST with what `reader` gives for it, its metadata up to `ttl` old, or live without one. */
function restSource(
	reader: ReaderOf,
	ttl: number | undefined,
	push?: (repository: Repository, read: GitHubReader, info: RestInfo) => Promise<boolean | null | undefined>,
): RepoSource<RestInfo> {
	return {
		info: async (repository) => {
			const readClient = await reader(repository);
			const info = await repositoryInfo(readClient, repository, ttl);
			const permission = push === undefined ? undefined : await push(repository, readClient, info);
			return permission === undefined ? info : { ...info, push: permission };
		},
		has: async (repository, path) => {
			const encoded = path.split("/").map(encodeURIComponent).join("/");
			const github = await reader(repository);
			const response = await github.request(`${repositoryPath(repository)}/contents/${encoded}`, { allow: [404] });
			return response.status !== 404;
		},
	};
}

/**
 * The PRs `values` name, each a GitHub PR URL, or a number in the repository origin's PRs open on. Only a number
 * reads GitHub, once for all of them.
 */
export async function resolvePulls(root: string, values: string[], reader: ReaderOf): Promise<PullRequest[]> {
	let upstream: Repository | undefined;
	const pulls: PullRequest[] = [];
	for (const value of values) {
		const named = parsePull(value);
		if (named !== null) pulls.push(named);
		else if (/^[1-9]\d*$/.test(value)) {
			upstream ??= await originUpstream(root, reader);
			pulls.push({ ...upstream, number: Number(value) });
		} else throw new InputError("expected a GitHub pull request URL or a PR number in origin's upstream");
	}
	return pulls;
}

/** The repository origin's PRs open on, failing as a bad argument where there is none to read a number in. */
async function originUpstream(root: string, reader: ReaderOf): Promise<Repository> {
	const outside = `a bare PR number is read from origin's upstream in ${root}; pass the full GitHub PR URL, or run inside a checkout or name one with --root`;
	let origin: Remote | null;
	try {
		origin = readRemote(root, "origin");
	} catch {
		origin = null;
	}
	if (origin === null) throw new InputError(`${root} is not a checkout with an origin remote: ${outside}`);
	const context = await resolveRepo(root, origin, restSource(reader, METADATA_TTL));
	if (context === null) throw new InputError(`origin does not name a github.com repository: ${outside}`);
	return context.up.repository;
}

/**
 * The upstream of `remote`, as {@link resolveRepo} finds it. An ancestor is reached with the same URL scheme as the
 * remote. Off GitHub, the remote is its own upstream. It is read live, since it says who may push, unless a caller that
 * only finds the repository allows metadata up to `ttl` old, such as {@link METADATA_TTL}.
 */
export async function upstream(root: string, remote: Remote, deps: ClaimDependencies, ttl?: number): Promise<Upstream> {
	// Read repository data with its scoped App token. The person's REST metadata lookup only supplies push permission.
	let client: GitHub | undefined;
	const own = async () => (client ??= new GitHub(deps.github()));
	const source = restSource(deps.reader, ttl, async (repository, read) => {
		if (ttl !== undefined) return undefined;
		if (typeof read.deps.readToken === "string" && read.deps.readToken === deps.github().token) return undefined;
		try {
			const row = object(await (await (await own()).request(repositoryPath(repository))).json());
			const permissions = row.permissions;
			const push = permissions != null && typeof permissions === "object" ? object(permissions).push : undefined;
			return typeof push === "boolean" ? push : null;
		} catch (error) {
			if (error instanceof GitHubRateLimitError) return null;
			throw error;
		}
	});
	const context = await resolveRepo(root, remote, source);
	if (context === null) {
		return {
			git: remote.name,
			get push() {
				return remote.used().push;
			},
			github: null,
		};
	}
	const { fetched, head, up } = context;
	const prefix = git(root, ["rev-parse", "--show-prefix"]);
	const { owner, repo } = up.repository;
	return {
		// Reach an ancestor the way the remote is reached, so the same credentials work.
		// An isolated fork the remote only pushes to is reached the way it pushes there.
		git:
			up === fetched
				? remote.name
				: up === head
					? remote.used().push
					: /^https:/.test(remoteRepository(remote).url)
						? up.https
						: up.ssh,
		get push() {
			return remote.used().push;
		},
		github: {
			client: await own(),
			fetched: fetched.repository,
			repository: up.repository,
			repositoryId: up.id,
			head: head.repository,
			headId: head.id,
			push: up.push,
			headPush: head.push,
			isolated: up.isolated,
			defaultBranch: up.defaultBranch,
			prefix,
			link: (path) => {
				const encoded = (prefix + path).split("/").map(encodeURIComponent).join("/");
				return `https://github.com/${owner}/${repo}/blob/${up.defaultBranch}/${encoded}`;
			},
		},
	};
}

/** The branch `remote`'s HEAD names, as `git ls-remote --symref` reports it. */
export function defaultBranch(root: string, remote: string): string {
	const match = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(git(root, ["ls-remote", "--symref", remote, "HEAD"]));
	if (match === null) throw new Error(`${remote} names no default branch`);
	return match[1]!;
}

/**
 * The repository a checkout of `repository`, whose tree sits at `prefix`, opens its PRs on, as {@link resolveRepo}
 * finds it, with its GitHub ID, and whether it is `fixed`: only a repository that is no fork opens its PRs on itself whatever its
 * parents adopt, where a fork's moves to its upstream once that keeps the quest tree. Only reuse a fixed destination Kixel Quest still
 * serves. Read fresh before dropping records or following a fork's parent.
 */
export async function destination(
	client: GitHub,
	repository: Repository,
	prefix: string,
	{ pushed, served, reader }: { pushed?: Repository; served?: Repository; reader?: ReaderOf } = {},
): Promise<{ repository: Repository; id: number; fixed: boolean; isolated: boolean }> {
	if (served && !pushed) {
		const cached = await repositoryInfo(
			reader === undefined ? client : await reader(repository),
			repository,
			RENAME_TTL,
		);
		if (cached.parent === null && same(cached.repository, served))
			return { repository: cached.repository, id: cached.id, fixed: true, isolated: false };
	}
	const { fetched, up } = await walk(restSource(reader ?? (async () => client), undefined), repository, pushed, prefix);
	return { repository: up.repository, id: up.id, fixed: fetched.parent === null && !pushed, isolated: up.isolated };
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
	client: GitHubReader,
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
async function repositoryInfo(client: GitHubReader, named: Repository, ttl: number | undefined): Promise<RestInfo> {
	const response = await client.request(repositoryPath(named), { ttl });
	return parseRepository(named, await response.json());
}

function parseRepository(named: Repository, value: unknown): RestInfo {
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
		parent: parent && { owner: string(object(parent.owner).login), repo: string(parent.name) },
		isolated: info.private && parent !== null && parent.private === false,
		push: permissions !== null && typeof permissions.push === "boolean" ? permissions.push : null,
	};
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
	return up === null ? [] : (await held(root, up, branches, deps)).claims;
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
	const up = await upstream(root, remote, deps, METADATA_TTL);
	if (up.github === null) deps.warn(`${name} is not on GitHub, so only its branches were checked for claims`);
	return up;
}

/**
 * Which of `branches` someone holds, as GitHub decides it. `tips` are the upstream's
 * `quest/*` branches, when already read; the fork's are read through git too. Off GitHub, every
 * branch pushed upstream holds its quest.
 */
export async function held(
	root: string,
	up: Upstream,
	branches: string[],
	deps: ClaimDependencies,
	tips: Map<string, string> = remoteBranches(root, up.git),
	pulls?: AuthoredPull[],
): Promise<Holdings> {
	if (up.github === null)
		return {
			claims: [...new Set(branches)]
				.sort()
				.filter((branch) => tips.has(branch))
				.map((branch) => ({ branch, url: null, pull: null, contributor: null })),
			landed: new Map(),
		};
	const { client, repository, head } = up.github;
	if (same(head, repository))
		return heldOn(await deps.reader(repository), { upstream: { repository, tips, pulls } }, branches, deps.reader);
	// A read token covers one repository, so two are read with the person's own.
	const fork = { repository: head, tips: remoteBranches(root, up.push) };
	return heldOn(client, { upstream: { repository, tips, pulls }, fork }, branches, deps.reader);
}

/**
 * The open drafts in the upstream of the remote `name`, from any head
 * repository. Without the remote, off GitHub,
 * or when GitHub cannot be reached or refuses, it warns that they were
 * skipped and returns none, leaving the caller the quest tree.
 */
export async function openDrafts(root: string, name: string, deps: ClaimDependencies): Promise<OpenPull[]> {
	const remote = readRemote(root, name);
	if (remote === null) {
		deps.warn(`no ${name} remote, so draft PRs were skipped`);
		return [];
	}
	try {
		const up = await upstream(root, remote, deps, METADATA_TTL);
		if (up.github === null) {
			deps.warn(`${name} is not on GitHub, so draft PRs were skipped`);
			return [];
		}
		const { repository } = up.github;
		const pulls = await openPullRequests(await deps.reader(repository), repository);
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

/** The tip of `branch` on `remote` (a name or URL), or null when it has none. */
export function remoteTip(root: string, remote: string, branch: string): string | null {
	return listRemote(root, remote, [`refs/heads/${branch}`]).get(`refs/heads/${branch}`) ?? null;
}

/** The tip of `branch` on `remote` (a name or URL), fetched so it can be built on; fails when there is no such branch. */
export function upstreamTip(root: string, remote: string, branch: string): string {
	const tip = remoteTip(root, remote, branch);
	if (tip === null) throw new Error(`${remote} has no branch ${branch}`);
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
