// `quest review` posts each run to Kixel Quest and attests it with a `quest review` commit status on GitHub, on its
// branch's open PR.

import type { Repository } from "@kixel-ai/quest-core/forge";
import { changesCodeowners } from "@kixel-ai/quest-core/paths";
import type { ReviewedRun, ReviewUpload } from "@kixel-ai/quest-core/reviews";
import { eachPull } from "@kixel-ai/quest-github/batch";
import { landedHeads, openPullRequests, pullsFrom } from "@kixel-ai/quest-github/claims";
import {
	CLOCK_SKEW,
	GitHub,
	GitHubGraphQLError,
	GitHubHttpError,
	GitHubRateLimitError,
	type GitHubReader,
	type ObjectValue,
	object,
	repositoryPath,
	string,
	unanswered,
} from "@kixel-ai/quest-github/client";
import {
	attestation,
	bodyDigest,
	REVIEW_CONTEXT,
	reviewTarget,
	type Security,
	securityFinding,
	type WriterComment,
	writerComments,
} from "@kixel-ai/quest-github/review-trust";
import { authorAccess } from "@kixel-ai/quest-github/signals";
import { type Infer, s } from "@kixel-ai/quest-protocol/schema";
import { type ClaimDependencies, ensure, resolveRepo, same } from "../pr/claims";
import { type GitContext, parsePull, remoteRepository, requireRemote, resolveGitContext } from "../pr/github";
import { contains } from "../pr/land";
import { GitError, git } from "../sys/git";
import { version } from "../sys/version";
import { recorded } from "../telemetry/models-record";
import { parseBase } from "./base";
import { ReviewFailure, ReviewInputError, ReviewRefusal } from "./errors";
import type { HarnessName } from "./harness";
import { changesRules } from "./instructions";
import { postedOutcomes } from "./outcomes";
import type { ReviewStore } from "./state";
import {
	type Contributor,
	type Finding,
	type IdentifiedPull,
	openCount,
	type PostedOn,
	type PullModels,
	type ReviewResult,
	type Unneeded,
} from "./types";

/** The name an `Implementer:` line gives each harness. */
export const HARNESSES: Record<HarnessName, string> = {
	claude: "Claude Code",
	codex: "Codex",
	agy: "Antigravity",
};

/**
 * Whether a run passed its head: no finding open, including a reviewer's the run left out, or the findings were accepted.
 */
export const passed = ({
	rounds,
	tallies,
	accepted,
	partial,
}: Pick<ReviewResult, "partial" | "rounds" | "tallies" | "accepted">) =>
	!partial &&
	(accepted !== undefined ||
		(rounds.every((round) => round.findings.length === 0) && tallies.every((tally) => openCount(tally) === 0)));

const skipped = s.object({ skipped: s.string() });

const unattested = s.union(skipped, s.object({ refused: s.string() }));

/** Why `quest review` set no status on the head it recorded. */
type Unattested = Infer<typeof unattested>;

export const recordOutcome = s.union(
	s.object({
		url: s.string(),
		status: s.optional(unattested),
		/** Why nothing was posted, so the status alone records the run. */
		post: s.optional(skipped),
		/** The fork when the PR is its own rather than upstream's. */
		fork: s.optional(s.object({ repository: s.string(), id: s.number() })),
	}),
	skipped,
);

/**
 * Where a run's record went: the PR it was posted for, and why its status was not set, skipped for a token that cannot
 * push, whose status would count for nothing, else refused; or why nothing was posted.
 */
export type Recorded = Infer<typeof recordOutcome>;

/** A GitHub commit status's numeric ID, used to compare writes. */
function statusId(value: unknown): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
		throw new Error("GitHub returned a review status without a valid numeric ID");
	return value;
}

/** A single PR to size, review and attest, regardless of how it was selected. */
type ReviewPull = {
	url: string;
	/** The base repository as lowercase `owner/repo`, and the PR's number, as Kixel Quest names it. */
	repository: string;
	/** The base repository's GitHub ID. */
	repositoryId: number;
	number: number;
	/** The PR's base branch. */
	base: string;
	/** A fallback PR on the head fork, a private repository isolated from its public parent, or the usual upstream. */
	location: "fork" | "isolated" | "upstream";
	/** Whether the GitHub token can push to the PR's base repository, or null when GitHub omitted permissions. */
	canPush: boolean | null;
	/** Read-only GitHub client for the repository (App read token when available, else the caller's token). */
	reader: GitHubReader;
	/** The PR's body as it is now. */
	body(): Promise<string>;
	/** The tip of the PR's base branch on GitHub; null when GitHub does not name it. */
	baseTip: string | null;
	/** The merge base GitHub finds for `head` with the PR's base, as the land gate binds the status to; null when it cannot compare them. */
	mergeBase(head: string): Promise<string | null>;
	/** The PR author as the forge shows them now, with their push access; throws where the forge does not say. */
	author(): Promise<{ login: string; writer: boolean; body: string }>;
	/** Set the `quest review` status on `head`, for its diff from the merge base `from`, returning its id, or say why not. */
	attest(status: {
		head: string;
		from: string;
		state: "success" | "failure";
		description: string;
	}): Promise<Unattested | { id: number; node: string }>;
};

const PREFLIGHT = `query ReviewPreflight($owner: String!, $name: String!, $number: Int!, $pull: Boolean!, $ref: String!, $branch: Boolean!) {
	repository(owner: $owner, name: $name) {
		databaseId owner { login } name viewerPermission isPrivate isFork
		parent { owner { login } name isPrivate }
		ref(qualifiedName: $ref) @include(if: $branch) { target { oid } }
		pullRequest(number: $number) @include(if: $pull) {
			number state body author { __typename login } authorAssociation
			headRefName headRefOid baseRefName baseRef { target { oid } }
		}
	}
}`;

function notFound(error: unknown) {
	return error instanceof GitHubGraphQLError && error.types.length === 1 && error.types[0] === "NOT_FOUND";
}

/**
 * Where reviews of the remote `name` go, or null off GitHub, each repository read live by one GraphQL query, so a spent
 * REST quota never stops a review, with its PR numbered `selection` or its branch of that name.
 */
async function reviewRemote(context: GitContext, name: string, deps: ClaimDependencies, selection: number | string) {
	const client = () => new GitHub(deps.github());
	const pull = typeof selection === "number";
	const source = {
		async info({ owner, repo }: Repository) {
			const reader = await deps.reader({ owner, repo });
			const query = (include: boolean) =>
				reader.graphql(PREFLIGHT, {
					owner,
					name: repo,
					pull: include,
					number: pull ? selection : 0,
					branch: !pull,
					ref: `refs/heads/${selection}`,
				});
			// A number on the upstream need not exist on the fork. GitHub rejects the entire query in that case.
			const data = await query(pull).catch((error: unknown) => {
				if (pull && notFound(error)) return query(false);
				throw error;
			});
			const info = object(data.repository);
			const named = (node: ObjectValue) => ({ owner: string(object(node.owner).login), repo: string(node.name) });
			const id = info.databaseId;
			if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1)
				throw new Error(`GitHub names no ID for ${owner}/${repo}`);
			const parent = info.isFork === true && info.parent != null ? object(info.parent) : null;
			const pr = info.pullRequest == null ? null : object(info.pullRequest);
			const ref = pr ? pr.baseRef : info.ref;
			let push: boolean | null = null;
			try {
				const permissions = object(await (await client().request(repositoryPath({ owner, repo }))).json()).permissions;
				const pushPermission =
					permissions != null && typeof permissions === "object" ? object(permissions).push : undefined;
				push = typeof pushPermission === "boolean" ? pushPermission : null;
			} catch (error) {
				if (!(error instanceof GitHubRateLimitError) && !(error instanceof GitHubHttpError && error.status === 403))
					throw error;
			}
			return {
				repository: named(info),
				id,
				pr,
				/** The tip of the PR's base, or of the selected branch. */
				tip: ref == null ? null : string(object(object(ref).target).oid),
				parent: parent && named(parent),
				isolated: info.isPrivate === true && parent !== null && parent.isPrivate !== true,
				push,
			};
		},
		async has(repository: Repository, path: string) {
			const data = await (await deps.reader(repository))
				.graphql(
					`query QuestParent($owner:String!, $repo:String!, $file:String!) {
				repository(owner:$owner,name:$repo) { object(expression:$file) { oid } }
			}`,
					{ ...repository, file: `HEAD:${path}` },
				)
				.catch((error: unknown) => {
					if (notFound(error)) return { repository: null };
					throw error;
				});
			return data.repository !== null && object(data.repository).object !== null;
		},
	};
	// The remote's fetch URL determines the base even when it pushes to a private fork.
	const repo = await resolveRepo(context.prefix, requireRemote(context, name), source, { fetches: true });
	return repo && { ...repo, client: client(), remote: name };
}

type GitHubRemote = NonNullable<Awaited<ReturnType<typeof reviewRemote>>>;

async function snapshot(client: GitHubReader, repository: Repository, number: number): Promise<ObjectValue> {
	const data = await client.graphql(
		`query ReviewPull($owner:String!, $repo:String!, $number:Int!) {
		repository(owner:$owner, name:$repo) {
			nameWithOwner
			pullRequest(number:$number) {
				number state body author { __typename login } authorAssociation
				headRefOid baseRefName mergeCommit { oid }
			}
		}
	}`,
		{ ...repository, number },
	);
	const repo = object(data.repository);
	const pull = object(repo.pullRequest);
	const name = `${repository.owner}/${repository.repo}`;
	if (pull.number !== number)
		throw new Error(`GitHub returned a different PR for https://github.com/${name}/pull/${number}`);
	return { ...pull, nameWithOwner: string(repo.nameWithOwner) };
}

function bodyOf(data: ObjectValue) {
	return data.body === "" ? "" : string(data.body);
}

async function snapshotAuthor(client: GitHubReader, repository: Repository, data: ObjectValue) {
	const access = await authorAccess(client, repository, data.author, data.authorAssociation);
	return { login: access?.login ?? "ghost", writer: access?.access === "write", body: bodyOf(data) };
}

/** Resolve a named PR from one GitHub snapshot, without looking for a branch the checkout holds. */
export async function selectPull(root: string, value: string, baseRef: string | undefined, deps: ClaimDependencies) {
	const context = resolveGitContext(root);
	const base = baseRef === undefined ? undefined : parseBase(context, baseRef);
	const numeric = /^[1-9]\d*$/.test(value);
	const named = parsePull(value) ?? undefined;
	if (!numeric && named === undefined) throw new ReviewInputError("name the PR by its GitHub URL or number");
	const number = named?.number ?? Number(value);
	if (!Number.isSafeInteger(number)) throw new ReviewInputError("invalid PR number");
	const host = async (name: string) => {
		const github = await reviewRemote(context, name, deps, number);
		if (!github) throw new ReviewRefusal(`${name} is not on GitHub`);
		return github;
	};
	const initial = named === undefined ? await host(base?.remote ?? "origin") : undefined;
	const repository = named ?? initial!.up.repository;
	const name = `${repository.owner}/${repository.repo}`.toLowerCase();
	const matches = (remote: string) => {
		const repo = remoteRepository(requireRemote(context, remote)).repository;
		return repo !== null && same(repo, repository);
	};
	const remote = base?.remote ?? context.remoteNames.find(matches);
	const github = initial ?? (await host(remote ?? "origin"));
	const fork = !same(github.up.repository, repository);
	if (fork && !same(github.head.repository, repository)) throw new ReviewInputError(`--base does not target ${name}`);
	const url = `https://github.com/${name}/pull/${number}`;
	const data = (fork ? github.head : github.up).pr;
	if (data?.state !== "OPEN") throw new ReviewRefusal(`${url} is not open`);
	if (data.number !== number) throw new Error(`GitHub returned a different PR for ${url}`);
	const pullReader = await deps.reader(repository);
	const author = await snapshotAuthor(pullReader, repository, data);
	if (!remote || !matches(remote))
		throw new ReviewInputError(`no remote in this checkout fetches from ${name}; add one, or name it with --base`);
	const selected = {
		head: string(data.headRefOid),
		branch: string(data.headRefName),
		base: string(data.baseRefName),
	};
	if (!/^[0-9a-f]{40}$/.test(selected.head)) throw new Error(`invalid head SHA for ${url}`);
	if (parseBase(context, `${remote}/${selected.base}`).remote !== remote || (base && base.branch !== selected.base))
		throw new ReviewInputError(`--base must target ${name}'s ${selected.base} branch`);
	const pull = reviewPull(context.root, github, pullReader, { url, number }, selected.base, fork);
	return {
		...pull,
		ref: `${remote}/${selected.base}`,
		branch: selected.branch,
		head: selected.head,
		author: async () => author,
		body: async () => author.body,
		context,
		async verify(body: string | undefined) {
			const now = await snapshot(pullReader, repository, number);
			if (string(now.nameWithOwner).toLowerCase() !== name)
				throw new Error(`GitHub returned a different PR for ${url}`);
			if (now.state !== "OPEN") throw new ReviewRefusal(`${url} is not open`);
			if (now.headRefOid !== selected.head || now.baseRefName !== selected.base)
				throw new ReviewFailure(
					"head or base changed, rerun",
					`${url} changed head or base during review; review it again`,
				);
			if (body !== undefined && now.body !== body)
				throw new ReviewFailure(
					"PR body changed, rerun",
					`the PR body changed since this run read it, so ${url} needs a review that reads it`,
				);
		},
	};
}

export type ReviewSource = ClaimDependencies & { selected?: Awaited<ReturnType<typeof selectPull>> };

/**
 * The open PR from `branch` into the base `<remote>/<branch>` names, or why there is none: the one from the repository
 * the base's remote pushes to, else the only one from any repository whose head `HEAD` contains, as a maintainer's
 * checkout of a contributor's fork PR finds it. Read the body afresh after selecting the PR.
 */
async function openPull(
	context: GitContext,
	baseRef: string,
	branch: string,
	deps: ReviewSource,
): Promise<ReviewPull | { skipped: string; canPush: boolean | null }> {
	if (deps.selected) return deps.selected;
	const { remote, branch: base } = parseBase(context, baseRef);
	// Fresh, since push permission decides whether the review is recorded at all.
	const github = await reviewRemote(context, remote, deps, base);
	if (github === null) return { skipped: `${remote} is not on GitHub`, canPush: null };
	const head = github.head.repository;
	const repository = github.up.repository;
	const name = `${head.owner}/${head.repo}`.toLowerCase();
	if (github.head.isolated && !same(github.fetched.repository, head))
		return {
			skipped: `for a PR into ${name}, pass a base on a remote that fetches from it`,
			canPush: github.head.push,
		};
	const upReader = await deps.reader(repository);
	const candidates = pullsFrom(await openPullRequests(upReader, repository), branch).filter(
		(each) => each.base === base,
	);
	const own = candidates.find((each) => each.head?.toLowerCase() === name);
	// Another repository's PR counts only when this checkout holds its pushed head, so a stranger's PR from a
	// branch of the same name neither sets the round's size nor receives its record.
	const held = candidates.filter((each) => each.sha !== undefined && contains(context.root, each.sha, "HEAD"));
	let pull = own ?? (held.length === 1 ? held[0] : undefined);
	// A fork that works on itself opens its PRs there, never upstream: with none upstream, the head repository's own
	// PR from the branch into the same base takes the record, as `quest pr land` on that fork reads it.
	let fork = false;
	let pullReader: GitHubReader = upReader;
	// The base must be the fork's own branch, which the remote fetches only when it fetches from the fork itself.
	const fetchesHead = same(github.fetched.repository, head);
	if (pull === undefined && held.length === 0 && !same(head, repository) && fetchesHead) {
		const headReader = await deps.reader(head);
		pull = pullsFrom(await openPullRequests(headReader, head), branch).find(
			(each) => each.base === base && each.head?.toLowerCase() === name,
		);
		if (pull !== undefined) {
			fork = true;
			pullReader = headReader;
		}
	}
	if (pull === undefined)
		return {
			skipped:
				candidates.length === 0
					? `no open PR from ${branch} into ${base}${
							same(head, repository)
								? ""
								: fetchesHead
									? ` in ${repository.owner}/${repository.repo} or ${head.owner}/${head.repo}`
									: ` in ${repository.owner}/${repository.repo}; for a PR into ${head.owner}/${head.repo}, pass a base on a remote that fetches from it`
						}`
					: held.length === 0
						? `no open PR from ${branch} into ${base} from ${head.owner} or with a head this checkout holds: ${candidates.map((each) => each.url).join(", ")}`
						: `several open PRs from ${branch} into ${base} with heads this checkout holds, none from ${head.owner}: ${held.map((each) => each.url).join(", ")}`,
			canPush: github.up.push,
		};
	return reviewPull(context.root, github, pullReader, pull, base, fork);
}

function reviewPull(
	root: string,
	github: GitHubRemote,
	reader: GitHubReader,
	pull: { url: string; number: number },
	base: string,
	fork: boolean,
): ReviewPull {
	const { repository, id, push, tip, isolated } = fork ? github.head : github.up;
	return {
		url: pull.url,
		repository: `${repository.owner}/${repository.repo}`.toLowerCase(),
		repositoryId: id,
		number: pull.number,
		base,
		location: fork ? "fork" : isolated ? "isolated" : "upstream",
		canPush: push,
		reader,
		body: async () => bodyOf(await snapshot(reader, repository, pull.number)),
		baseTip: tip,
		// GraphQL Comparison exposes no merge base. Use the fork's live tip, even when the fetch URL is a mirror.
		mergeBase: async (sha) => {
			const data = await reader.graphql(
				`query ReviewBase($owner:String!, $repo:String!, $ref:String!) {
				repository(owner:$owner, name:$repo) { ref(qualifiedName:$ref) { target { oid } } }
			}`,
				{ ...repository, ref: `refs/heads/${base}` },
			);
			const ref = object(data.repository).ref;
			if (ref === null) return null;
			const oid = string(object(object(ref).target).oid);
			ensure(root, github.remote, oid);
			try {
				return git(root, ["merge-base", oid, sha]);
			} catch (error) {
				if (error instanceof GitError && error.status === 1) return null;
				throw error;
			}
		},
		author: async () => snapshotAuthor(reader, repository, await snapshot(reader, repository, pull.number)),
		// The status goes on the person's own token, which the land gate counts only when it can push.
		attest: async ({ head: sha, from, state, description }) => {
			const { client } = github;
			const target = reviewTarget(repository, from, sha);
			const post = () =>
				client.request(`${repositoryPath(repository)}/statuses/${sha}`, {
					body: { state, context: REVIEW_CONTEXT, description, target_url: target },
					allow: [403, 404, 422],
					// A lost response can hide a successful write. A prior failure can still be within clock skew.
					repeat: async (started) => {
						const { rows } = await client.list(`${repositoryPath(repository)}/commits/${sha}/statuses?per_page=100`);
						const latest = rows.find((row) => row.context === REVIEW_CONTEXT);
						if (!latest || Date.parse(string(latest.created_at)) < started - CLOCK_SKEW) return undefined;
						if (latest.state === state && latest.description === description && latest.target_url === target)
							return Response.json(latest, { status: 201 });
						return undefined;
					},
				});
			const response = await post().catch(async (error: unknown) => {
				// The reviewers already ran, so outlast one secondary limit rather than lose their verdict.
				if (!(error instanceof GitHubRateLimitError) || error.limitKind === "primary") throw error;
				client.deps.warn(`${error.message}; waiting to record the review`);
				await client.pause(error.retryAfterSeconds * 1000);
				return post();
			});
			if (response.ok) {
				const result = object(await response.json());
				return { id: statusId(result.id), node: string(result.node_id) };
			}
			const message = String(object(await response.json()).message);
			if (response.status === 422)
				return { refused: `GitHub refused the status on ${sha}: ${message}; push it, then review it again` };
			const name = `${repository.owner}/${repository.repo}`;
			const permissions = object(await (await client.request(repositoryPath(repository))).json()).permissions;
			return permissions != null && object(permissions).push === true
				? {
						refused: `GitHub refused the status (HTTP ${response.status}: ${message}); the token needs write access to ${name}'s commit statuses`,
					}
				: { skipped: `you cannot push to ${name}, so only a maintainer's round counts` };
		},
	};
}

/**
 * Whether `pull`, as Kixel Quest names it, landed ({@link landedHeads}), read from the PR itself on the person's token, as its body is, since
 * the forge's list holds only open PRs; it throws where GitHub cannot say.
 */
export async function pullMerged(pull: PostedOn, deps: ClaimDependencies): Promise<boolean> {
	const [owner, repo] = pull.repository.split("/");
	const repository = { owner, repo };
	const reader = await deps.reader(repository);
	return landed(reader, repository, pull.number);
}

/**
 * Which of `pulls`, as Kixel Quest names them, closed, merged or not. A repository GitHub cannot show, such as a deleted
 * one, only warns, as none of its PRs is known to have closed; an outage throws.
 */
export async function closedPulls(pulls: PostedOn[], deps: ClaimDependencies): Promise<PostedOn[]> {
	const closed: PostedOn[] = [];
	for (const repository of new Set(pulls.map((pull) => pull.repository))) {
		const [owner, repo] = repository.split("/") as [string, string];
		const asked = pulls.filter((pull) => pull.repository === repository);
		try {
			const states = await eachPull(
				await deps.reader({ owner, repo }),
				asked.map(({ number }) => ({ owner, repo, number })),
				{ operation: "PullStates", select: () => "{ state }" },
			);
			closed.push(...asked.filter((_, i) => ["CLOSED", "MERGED"].includes(string(states[i]!.state))));
		} catch (error) {
			if (unanswered(error)) throw error;
			deps.warn(`kept the reviewed heads of ${repository}'s PRs: ${(error as Error).message}`);
		}
	}
	return closed;
}

async function landed(github: GitHubReader, repository: Repository, number: number): Promise<boolean> {
	return (await landedHeads(github, repository, await snapshot(github, repository, number))).length > 0;
}

/** The `## Models` record of `branch`'s open PR into `baseRef`, or null when it has no PR. */
export async function pullModels(
	context: GitContext,
	baseRef: string,
	branch: string,
	deps: ReviewSource,
): Promise<PullModels | null> {
	const pull = await openPull(context, baseRef, branch, deps);
	if ("skipped" in pull) return null;
	return recorded(await pull.body());
}

/** `branch`'s open PR into `baseRef`, or null when it has none, for a run that posts nothing to name it by. */
export async function pullOn(
	context: GitContext,
	baseRef: string,
	branch: string,
	deps: ReviewSource,
): Promise<IdentifiedPull | null> {
	const pull = await openPull(context, baseRef, branch, deps);
	return "skipped" in pull
		? null
		: { repository: pull.repository, repositoryId: pull.repositoryId, number: pull.number };
}

/**
 * Read the author and PR body together so an acceptance can check the context of the last review, with the comments,
 * review bodies, and inline review comments writers left on the PR, oldest first, which a reviewer's sandbox cannot
 * verify.
 */
export async function reviewAuthor(
	context: GitContext,
	baseRef: string,
	branch: string,
	deps: ReviewSource,
): Promise<(Contributor & { writer: boolean; comments: WriterComment[] }) | null> {
	const pull = await openPull(context, baseRef, branch, deps);
	if ("skipped" in pull) return null;
	const [owner, repo] = pull.repository.split("/") as [string, string];
	const author = await pull.author();
	const comments =
		pull.canPush === false ? [] : await writerComments(pull.reader, { owner, repo, number: pull.number });
	return { ...author, comments };
}

/** Validate the GitHub PR and its base before starting reviewers. */
export async function requirePosting(
	context: GitContext,
	baseRef: string,
	branch: string,
	baseSha: string,
	deps: ReviewSource,
): Promise<IdentifiedPull | null> {
	const pull = await openPull(context, baseRef, branch, deps);
	if ("skipped" in pull) return null;
	if (pull.location !== "upstream") {
		// The fork's base is the remote's configured name, which a rewritten fetch URL, such as a mirror, may serve behind
		// the fork, so the base this checkout reviewed against could be one the fork's land gate no longer reads.
		const tip = pull.baseTip;
		if (tip !== null && tip !== baseSha)
			throw new Error(
				`${baseRef} is at ${baseSha}, but ${pull.repository}'s ${pull.base} is at ${tip}; fetch ${pull.base} from ${pull.repository} itself, then review again`,
			);
	}
	return { repository: pull.repository, repositoryId: pull.repositoryId, number: pull.number };
}

/**
 * Publish the final GitHub verdict once, hand the telemetry to the records queue, then mark the run committed in `store`,
 * which already holds its rounds. An acceptance is saved only here, once GitHub attests it.
 */
export async function commitReview(
	context: GitContext,
	reviewed: ReviewResult,
	store: Pick<ReviewStore, "markCommitted">,
	deps: ReviewSource & { env: NodeJS.ProcessEnv; fetch: typeof fetch } & {
		enqueue(upload: ReviewUpload, hold: boolean): Promise<string | null>;
	},
): Promise<Recorded> {
	// A clean or accepted lone retry cannot supersede a full review's status or settle its posted findings.
	if (
		reviewed.partial &&
		(reviewed.accepted !== undefined || reviewed.rounds.every((round) => round.findings.length === 0))
	)
		return { skipped: "this head needs every reviewer its level seats; run quest review without --harness" };
	const pull = await openPull(context, reviewed.base.ref, reviewed.branch, deps);
	if ("skipped" in pull) return { skipped: pull.skipped };
	// A PR that replaced the one the run was sized and seated for, as one opened upstream during the round, may need more
	// review than it got.
	if (
		reviewed.pull !== undefined &&
		(reviewed.pull.repository !== pull.repository || reviewed.pull.number !== pull.number)
	)
		throw new Error(
			`the round was sized for ${reviewed.pull.repository}#${reviewed.pull.number}, but ${reviewed.branch}'s open PR is now ${pull.url}; review it again`,
		);
	// A contributor PR opened after preflight missed the review of its body and the contributor rules.
	if (reviewed.pull === undefined && reviewed.body === undefined && !(await pull.author()).writer)
		throw new Error(`${pull.url} opened during review and needs a contributor security pass; review it again`);
	const { moved, body } = reviewed;
	await deps.selected?.verify(body);
	const outcome = runOutcome(reviewed);
	const { root } = context;
	const mergeBase = git(root, ["merge-base", reviewed.base.sha, reviewed.head]);
	const security = await securityOf(reviewed);
	// The fork's base is the remote's configured name, which a rewritten fetch URL, such as a mirror, may not serve, so
	// the merge base this checkout reviewed from must be the one the fork's land gate binds the status to.
	if (pull.location !== "upstream") {
		const theirs = await pull.mergeBase(reviewed.head);
		if (theirs !== null && theirs !== mergeBase)
			return {
				url: pull.url,
				fork: { repository: pull.repository, id: pull.repositoryId },
				status: {
					refused: `GitHub's merge base of ${reviewed.head} with ${pull.repository}'s ${pull.base} is ${theirs}, but this checkout reviewed it from ${mergeBase}; fetch ${pull.base} from ${pull.repository} itself, then review it again`,
				},
			};
	}
	// The branch's flagged decisions stay pending until the maintainer's pick, so every pass attests them.
	const decisions = !!reviewed.decisions?.length;
	const verdict =
		pull.canPush === false
			? { skipped: `you cannot push to ${pull.repository}, so only a maintainer's round counts` }
			: await pull.attest({
					head: reviewed.head,
					from: mergeBase,
					state: outcome === "findings open" ? "failure" : "success",
					description: attestation(outcome, security, { decisions, askFirst: reviewed.askFirst }),
				});
	const at = { repository: pull.repository, number: pull.number };
	// Pin sessions to the PR repository so upload never walks from a private fork to its public parent.
	const on = {
		url: pull.url,
		...(pull.location !== "upstream" && { fork: { repository: pull.repository, id: pull.repositoryId } }),
	};
	const accepted = reviewed.accepted !== undefined;
	const attested = "id" in verdict;
	// A moved head's status cannot order the source rounds a clean replay repeats, but always orders an acceptance, which
	// Kixel Quest never reads as the order of the rounds it accepts.
	const order = attested && (accepted || !moved) ? verdict.id : undefined;
	const result = attested ? on : { ...on, status: verdict };
	// An acceptance ran no new reviewer rounds, so if GitHub did not attest it, upload nothing.
	if (!attested && accepted) return result;
	// Reposting a session and round replaces its stored row. Keep it on the commit the reviewer actually read.
	const run = {
		...reviewRun(root, reviewed, {
			...at,
			base: pull.base,
			mergeBase: moved?.mergeBase ?? mergeBase,
			...(order !== undefined && { order }),
		}),
		...(accepted && { acceptedBy: reviewed.acceptedBy ?? "maintainer" }),
	};
	const hold = attested && outcome !== "findings open" && decisions;
	const recorded: Pick<ReviewedRun, "status" | "decisions"> = attested ? { status: verdict.node } : {};
	if (reviewed.decisions?.length)
		recorded.decisions = reviewed.decisions.map(({ file, line, title, body, seats }) => ({
			path: file,
			start: line,
			end: line,
			title,
			body,
			seats,
		}));
	const upload: ReviewUpload = {
		repositoryId: pull.repositoryId,
		runs: moved
			? [
					{
						...at,
						...recorded,
						head: reviewed.head,
						...reviewMetadata(root, reviewed, mergeBase, reviewed.head),
						base: { ref: pull.base, sha: mergeBase },
						outcome: accepted ? "findings accepted" : "passed",
						...(accepted && { acceptedBy: reviewed.acceptedBy ?? "maintainer" }),
						rulesVersion: version,
						rounds: [],
						carried: {
							from: moved.head,
							reason: reviewed.accepted ?? "Identical diff from the merge base.",
						},
					},
					{ ...run, ...recorded },
				]
			: [{ ...run, ...recorded }],
		outcomes: postedOutcomes(reviewed, at),
	};
	const skipped = await deps.enqueue(upload, hold);
	if (skipped === null || accepted) store.markCommitted({ result: reviewed, at: skipped === null ? at : null });
	return skipped === null ? result : { ...result, post: { skipped } };
}

/**
 * A contributor PR's security pass as a run left it, bound to the PR body it read; none for a writer's PR. It is clear
 * only when every reviewer reported it clear on this very head and none left a `Security pass:` finding open, whatever
 * else stays open, so a round of another head never clears this one, nor does a maintainer's acceptance: it must be
 * fixed and reviewed again.
 */
export async function securityOf(
	reviewed: Pick<ReviewResult, "partial" | "body" | "head" | "rounds">,
): Promise<Security | undefined> {
	if (reviewed.body === undefined) return undefined;
	const clear = reviewed.rounds.every(
		(round) =>
			round.head === reviewed.head &&
			round.securityPass === "clear" &&
			!round.findings.some((finding) => securityFinding(finding.title)),
	);
	return {
		body: await bodyDigest(reviewed.body),
		pass: !reviewed.partial && reviewed.rounds.length > 0 && clear ? "clear" : "failed",
	};
}

/** How a run left its head, as its status and post name it. */
function runOutcome(reviewed: ReviewResult) {
	if (!passed(reviewed)) return "findings open";
	if (reviewed.accepted !== undefined) return "findings accepted";
	return "passed";
}

/** The second reviewer a run did not need, as its post names it. */
function spared({ harness, model, effort }: Unneeded) {
	return { harness, model, effort };
}

function postedFinding({ file, line, severity, title, body }: Finding) {
	return { path: file, start: line, end: line, severity, title, body };
}

function reviewMetadata(root: string, reviewed: ReviewResult, base: string, head: string) {
	// A rename out of a guarded path counts as much as a rename into one.
	const paths = git(root, ["diff", "--no-renames", "--name-only", "-z", base, head, "--"]).split("\0");
	return {
		authorAccess: reviewed.body === undefined ? ("write" as const) : ("read" as const),
		changedCodeowners: changesCodeowners(paths),
		changedGithub: paths.some((path) => path.startsWith(".github/")),
		changedRules: changesRules(paths),
	};
}

/**
 * A run as Kixel Quest stores it, for PR `number` of `repository` into `base`, its head diffed from `mergeBase`, ordered
 * by the id of the status it set before posting, where it set one.
 */
function reviewRun(
	root: string,
	reviewed: ReviewResult,
	pull: { repository: string; number: number; base: string; mergeBase: string; order?: number },
): ReviewedRun {
	// Ingest keys a run by its first turn. Leave the CLI's finding order alone.
	const rounds = [...reviewed.rounds];
	const index = rounds.findIndex((round) => round.seat === reviewed.runSeat);
	if (index > 0) rounds.unshift(...rounds.splice(index, 1));
	return {
		repository: pull.repository,
		number: pull.number,
		head: reviewed.moved?.head ?? reviewed.head,
		...reviewMetadata(root, reviewed, pull.mergeBase, reviewed.moved?.head ?? reviewed.head),
		base: { ref: pull.base, sha: pull.mergeBase },
		outcome: runOutcome(reviewed),
		rulesVersion: version,
		...(reviewed.askFirst && { askFirst: reviewed.askFirst }),
		level: reviewed.level,
		...(reviewed.unneeded && { unneeded: spared(reviewed.unneeded) }),
		rounds: rounds.map((round) => ({
			harness: round.reviewer,
			model: round.model,
			effort: round.effort,
			seat: round.seat ?? "pick",
			session: round.session,
			round: round.round,
			score: round.score,
			rationale: round.rationale,
			findings: round.findings.map(postedFinding),
			notes: round.notes.map(postedFinding),
		})),
		...(pull.order !== undefined && { order: pull.order }),
	};
}
