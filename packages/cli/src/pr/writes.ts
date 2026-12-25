// Every write quest makes to a GitHub PR: REST and GraphQL for opening, editing, commenting, and threads, and the
// label holds and landing `quest iterate`, `ready`, `release`, and `merge` already make.
import {
	type Hold,
	handedBack,
	type LandingReceipt,
	type Opening,
	type OpenPull,
	type Pick,
	type PrBodyOp,
	type PullRequest,
	patchPrBody,
	Refusal,
} from "@kixel-ai/quest-core";
import {
	GitHub,
	type GitHubDependencies,
	object,
	repositoryPath,
	string,
	updatePull,
	WRITE,
} from "@kixel-ai/quest-github/client";
import { type EnqueueOptions, enqueue } from "./enqueue";
import { finish, type LandRequest, land, release, type TakeOptions, take } from "./hold";
import type { LandingCheck } from "./landed";

/** The review thread a node ID names, with the PR it belongs to. */
const THREAD = `query($id: ID!) {
	node(id: $id) { __typename ... on PullRequestReviewThread { pullRequest { number repository { nameWithOwner } } } }
}`;

/** Writes to GitHub, as the token in `deps` may. What the caller should report, not retry, is a `Refusal`. */
export class GitHubWrites {
	readonly #github: GitHub;

	/** `check` is the quest check run before readying or landing a head. */
	constructor(
		private readonly deps: GitHubDependencies,
		private readonly check: LandingCheck,
	) {
		this.#github = new GitHub(deps);
	}

	/** Open a PR, returned as `openPullRequests` lists it. */
	async open({ repository, head, branch, base, title, body, draft }: Opening): Promise<OpenPull> {
		const fork = head.owner !== repository.owner || head.repo !== repository.repo;
		// GitHub needs `head_repo` to tell apart two repositories of one owner, such as an organization's fork.
		const from = fork ? { head: `${head.owner}:${branch}`, head_repo: `${head.owner}/${head.repo}` } : { head: branch };
		const response = await this.#github.request(`${repositoryPath(repository)}/pulls`, {
			body: { title, ...from, base, draft, body },
		});
		const row = object(await response.json());
		return {
			number: Number(row.number),
			url: string(row.html_url),
			branch,
			base,
			head: `${head.owner}/${head.repo}`,
			draft,
			created: Date.parse(string(row.created_at)),
			updated: Date.parse(string(row.created_at)),
			handedBack: handedBack(body),
			body,
		};
	}

	/** Close a PR without merging it. */
	async close(pull: PullRequest): Promise<void> {
		await this.#github.graphql(
			`mutation($id: ID!) { closePullRequest(input: { pullRequestId: $id }) { clientMutationId } }`,
			{ id: await this.#id(pull) },
		);
	}

	/** Replace a PR's title, body, or both; null keeps one. */
	async edit(pull: PullRequest, { title, body }: { title: string | null; body: string | null }): Promise<void> {
		await updatePull(this.#github, await this.#id(pull), { title, body });
	}

	/** Apply `ops` to the PR's body as it is now, so an edit made since the caller read it stays, and return the result. */
	async patch(pull: PullRequest, ops: readonly PrBodyOp[]): Promise<string> {
		const data = await this.#github.graphql(
			`query BodyTarget($owner: String!, $repo: String!, $number: Int!) {
				repository(owner: $owner, name: $repo) { pullRequest(number: $number) { id body } }
			}`,
			{ owner: pull.owner, repo: pull.repo, number: pull.number },
		);
		const { id, body } = object(object(data.repository).pullRequest);
		// An empty body is a string too, which `string` refuses.
		if (typeof body !== "string") throw new Error("GitHub returned a pull request without a body");
		const patched = patchPrBody(body, ops);
		if (patched !== body) await updatePull(this.#github, string(id), { title: null, body: patched });
		return patched;
	}

	/** Comment on a PR, or reply in the review thread `thread` names; returns the comment's URL. */
	async comment(pull: PullRequest, { body, thread }: { body: string; thread: string | null }): Promise<string> {
		if (thread === null) {
			const data = await this.#github.graphql(WRITE.addComment, { id: await this.#id(pull), body });
			return string(object(object(object(data.addComment).commentEdge).node).url);
		}
		await this.#thread(pull, thread);
		const data = await this.#github.graphql(
			`mutation($id: ID!, $body: String!) {
				addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $id, body: $body }) { comment { url } }
			}`,
			{ id: thread, body },
		);
		return string(object(object(data.addPullRequestReviewThreadReply).comment).url);
	}

	/** Resolve the review thread `thread` names, as `quest status` lists its ID. */
	async resolve(pull: PullRequest, thread: string): Promise<void> {
		await this.#thread(pull, thread);
		await this.#github.graphql(
			"mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { id } } }",
			{ id: thread },
		);
	}

	/**
	 * Take a PR for this session, or with `token` keep the hold it names. Refuses while the PR is merged or closed,
	 * another session holds it, or (without `takeover`) it is a draft its starter still holds. Null for a fork author
	 * who cannot label their PR and did not supply a token.
	 */
	hold(pull: PullRequest, token: string | null, options?: TakeOptions): Promise<Hold | null> {
		return take(pull, token, this.deps, options);
	}

	/**
	 * Mark a draft ready for review. With `token`, as the session holding it: also drop its body's `## Waiting`
	 * section, which `cleared` reports, keeping the hold it returns. Without one, it refuses while any session holds the
	 * PR.
	 */
	ready(pull: PullRequest, token: string | null): Promise<{ hold: Hold | null; cleared: boolean }> {
		return finish(pull, token, this.deps, this.check);
	}

	/** Give up the hold `token` names; one already gone counts as given up. Works on a merged or closed PR too. */
	release(pull: PullRequest, token: string): Promise<Hold> {
		return release(pull, token, this.deps);
	}

	/** Land the PR's head or request its landing, returning the observed disposition. */
	pick(pull: PullRequest, { head, method, direct }: Pick, picked?: LandRequest["picked"]): Promise<LandingReceipt> {
		return land(pull, { sha: head, method: method ?? undefined, direct, check: this.check, picked }, this.deps);
	}

	/** Land the PR `ready` left unheld with nobody picking it, or say why it needs a pick. */
	enqueue(pull: PullRequest, options: Omit<EnqueueOptions, "check">): Promise<LandingReceipt | { skipped: string }> {
		return enqueue(pull, { ...options, check: this.check }, this.deps);
	}

	async #id({ owner, repo, number }: PullRequest): Promise<string> {
		const data = await this.#github.graphql(
			`query WriteTarget($owner: String!, $repo: String!, $number: Int!) {
				repository(owner: $owner, name: $repo) { pullRequest(number: $number) { id } }
			}`,
			{ owner, repo, number },
		);
		return string(object(object(data.repository).pullRequest).id);
	}

	/** Refuse a thread ID that names no review thread on `pull`, as one copied from another PR would. */
	async #thread(pull: PullRequest, id: string): Promise<void> {
		const node = (await this.#github.graphql(THREAD, { id })).node;
		const on = node === null || node === undefined ? null : object(node);
		const owner = on?.__typename === "PullRequestReviewThread" ? object(on.pullRequest) : null;
		const name = `${pull.owner}/${pull.repo}`.toLowerCase();
		if (
			owner === null ||
			Number(owner.number) !== pull.number ||
			string(object(owner.repository).nameWithOwner).toLowerCase() !== name
		)
			throw new Refusal(`${id} is not a review thread on ${name}#${pull.number}`);
	}
}
