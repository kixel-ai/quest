// Every write quest makes to a GitHub PR: REST and GraphQL for opening, editing, commenting, and threads, and the
// label holds and landing `quest pr hold`, `ready`, `release`, and `land` make.
import {
	type Hold,
	type LandingReceipt,
	type Opening,
	type OpenPull,
	type Pick,
	type PullRequest,
	Refusal,
} from "@kixel-ai/quest-core/forge";
import { issueReferences } from "@kixel-ai/quest-core/issues";
import {
	type DecisionItem,
	decisions,
	type EditableSection,
	handedBack,
	type PrBodyOp,
	patchPrBody,
	sectionText,
} from "@kixel-ai/quest-core/pr-body";
import type { Settlement } from "@kixel-ai/quest-core/pr-body-policy";
import {
	CLOCK_SKEW,
	GitHub,
	type GitHubDependencies,
	GitHubReader,
	object,
	reading,
	repositoryPath,
	string,
	WRITE,
} from "@kixel-ai/quest-github/client";
import { checkBodyWrite, type PatchMeta, patchBody } from "./body";
import { type EnqueueOptions, enqueue } from "./enqueue";
import { release, type TakeOptions, take } from "./hold-lock";
import { type LandRequest, land } from "./land-flow";
import type { ClosingCheck, LandingCheck } from "./landed";
import { baseDecisions } from "./landing-gates";
import { finish } from "./ready";

/** The review thread a node ID names, with the PR it belongs to. */
const THREAD = `query($id: ID!) {
	node(id: $id) { __typename ... on PullRequestReviewThread { pullRequest { number repository { nameWithOwner } } } }
}`;

/** Writes to GitHub, as the token in `deps` may. What the caller should report, not retry, is a `Refusal`. */
export class GitHubWrites {
	readonly #github: GitHub;
	readonly #reader?: (repository: { owner: string; repo: string }) => Promise<GitHubReader>;

	/** `check` is the quest check run before readying or landing a head. */
	constructor(
		private readonly deps: GitHubDependencies,
		private readonly check: LandingCheck,
		reader?: (repository: { owner: string; repo: string }) => Promise<GitHubReader>,
		private readonly closing: ClosingCheck = async () => [],
	) {
		this.#github = new GitHub(deps);
		this.#reader = reader;
	}

	async #closingGuard(pull: PullRequest, closing: ReadonlySet<string>, meta: PatchMeta): Promise<void> {
		if (!closing.size || (meta.state !== undefined && meta.state !== "open")) return;
		const base = meta.base?.ref;
		const branch = meta.head?.ref;
		const sha = meta.head?.sha;
		if (!base || !branch || !sha)
			throw new Error("GitHub returned a pull request without base.ref, head.ref, or head.sha");
		const findings = await this.closing({
			remote: `https://github.com/${pull.owner}/${pull.repo}.git`,
			base,
			branch,
			sha,
			token: await (typeof this.deps.token === "function" ? this.deps.token() : this.deps.token),
			repository: `${pull.owner}/${pull.repo}`,
			closing,
		});
		if (findings.length) throw new Refusal(findings.map((finding) => finding.message).join("\n"));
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
			title,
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
		const reader = await this.#readerFor(pull);
		const path = `${repositoryPath(pull)}/pulls/${pull.number}`;
		await this.#github.request(path, {
			method: "PATCH",
			body: { state: "closed" },
			repeat: async () => {
				const row = object(await (await reader.request(path)).json());
				return row.state === "closed" ? Response.json(row) : undefined;
			},
		});
	}

	/** Replace a PR's title, body, or both. Body edits passed with `validate` are validated and conflict-aware. */
	async edit(
		pull: PullRequest,
		{ title, body, section }: { title: string | null; body: string | null; section?: EditableSection },
		options?: { validate?: true },
	): Promise<void> {
		const reader = await this.#readerFor(pull);
		if (body !== null && options?.validate) {
			await patchBody(
				this.#github,
				pull,
				(before, initial) => {
					if (
						before !== initial &&
						(section === undefined || sectionText(before, section) !== sectionText(initial, section))
					)
						throw new Refusal(
							"the PR body changed during this edit. Reread it or use --section to keep concurrent edits",
						);
					const next =
						section === undefined ? body : patchPrBody(before, [{ op: "replaceSection", section, text: body }]);
					checkBodyWrite(next, before, section);
					return next;
				},
				reader,
				async (edited, _before, meta) => {
					const text = section === undefined ? edited : body;
					await this.#closingGuard(pull, issueReferences(text, `${pull.owner}/${pull.repo}`, true), meta);
				},
			);
		}
		if (title === null && options?.validate) return;
		const path = `${repositoryPath(pull)}/pulls/${pull.number}`;
		const fields = {
			...(title === null ? {} : { title }),
			...(body === null || options?.validate ? {} : { body }),
		};
		await this.#github.request(path, {
			method: "PATCH",
			body: fields,
			repeat: async () => {
				const row = object(await (await reader.request(path)).json());
				return Object.entries(fields).every(([key, value]) => row[key] === value) ? Response.json(row) : undefined;
			},
		});
	}

	/** Apply `ops` to the PR's body as it is now, so an edit made since the caller read it stays, and return the result. */
	async patch(pull: PullRequest, ops: readonly PrBodyOp[]): Promise<string> {
		return this.#patch(pull, ops);
	}

	async #patch(
		pull: PullRequest,
		ops: readonly PrBodyOp[],
		verify?: (meta: PatchMeta) => void | Promise<void>,
	): Promise<string> {
		const reader = await this.#readerFor(pull);
		return patchBody(
			this.#github,
			pull,
			(body) => patchPrBody(body, ops),
			reader,
			async (_edited, _before, meta) => {
				await verify?.(meta);
				const text = ops
					.flatMap((op) => {
						switch (op.op) {
							case "append":
								return [op.item, ...(op.choices ?? [])];
							case "settle":
								return op.text === null ? [] : [op.text];
							case "prepend":
							case "replaceSection":
								return [op.text];
							case "cause":
								return [op.caused.why];
							default:
								return [];
						}
					})
					.join("\n");
				await this.#closingGuard(pull, issueReferences(text, `${pull.owner}/${pull.repo}`, true), meta);
			},
		);
	}

	/** Relabel one decision as its settler's and return it. The base says whether the orchestrator may. */
	async settle(pull: PullRequest, settlement: Omit<Settlement, "orchestrator">): Promise<DecisionItem> {
		const reader = await this.#readerFor(pull);
		const row = object(await (await reader.request(`${repositoryPath(pull)}/pulls/${pull.number}`)).json());
		const baseRef = string(object(row.base).ref);
		const { orchestrator } = await baseDecisions(reader, pull, baseRef);
		const body = await this.#patch(pull, [{ op: "settle", ...settlement, orchestrator }], (meta) => {
			if (!meta.base?.ref) throw new Error("GitHub returned a pull request without base.ref");
			if (meta.base.ref !== baseRef)
				throw new Refusal(
					`the base branch of ${pull.owner}/${pull.repo}#${pull.number} changed from ${baseRef} to ${meta.base.ref} while settling; retry`,
				);
		});
		// A settlement naming no index only ever refuses.
		return decisions(body)[settlement.index! - 1]!;
	}

	/** Comment on a PR, or reply in the review thread `thread` names; returns the comment's URL. */
	async comment(pull: PullRequest, { body, thread }: { body: string; thread: string | null }): Promise<string> {
		if (thread === null) {
			const reader = await this.#readerFor(pull);
			const target = object(await (await reader.request(`${repositoryPath(pull)}/pulls/${pull.number}`)).json());
			const fullName = string(object(object(target.base).repo).full_name).toLowerCase();
			const requested = `${pull.owner}/${pull.repo}`.toLowerCase();
			if (
				target.number !== pull.number ||
				(fullName !== requested && fullName !== (await reader.currentName(pull, { live: true })))
			)
				throw new Refusal(`${pull.owner}/${pull.repo}#${pull.number} is not the pull request being commented on`);
			const path = `${repositoryPath(pull)}/issues/${pull.number}/comments`;
			const before = new Set((await reader.all(`${path}?per_page=100`)).map((row) => Number(row.id)));
			const data = object(
				await (
					await this.#github.request(path, {
						body: { body },
						repeat: async (started) => {
							// The installation token's GraphQL viewer is its bot. REST /user requires a user token.
							const viewer = await this.#github.viewer();
							const since = new Date(started - CLOCK_SKEW).toISOString();
							const rows = await reader.all(`${path}?since=${since}&per_page=100`);
							const found = rows.find(
								(row) =>
									!before.has(Number(row.id)) &&
									row.body === body &&
									Date.parse(String(row.created_at)) >= started - CLOCK_SKEW &&
									row.user != null &&
									object(row.user).login === viewer,
							);
							return found === undefined ? undefined : Response.json(found, { status: 201 });
						},
					})
				).json(),
			);
			return string(data.html_url);
		}
		await this.#thread(pull, thread);
		const data = await this.#github.graphql(WRITE.addPullRequestReviewThreadReply, { id: thread, body });
		return string(object(object(data.addPullRequestReviewThreadReply).comment).url);
	}

	/** Resolve the review thread `thread` names, as `quest pr status` lists its ID. */
	async resolve(pull: PullRequest, thread: string): Promise<void> {
		await this.#thread(pull, thread);
		await this.#github.graphql(WRITE.resolveReviewThread, { id: thread });
	}

	/**
	 * Take a PR for this session, or with `token` keep the hold it names. Refuses while the PR is merged or closed,
	 * another session holds it, or (without `takeover`) it is a draft its starter still holds. Null for a fork author
	 * without write access upstream and did not supply a token.
	 */
	async hold(pull: PullRequest, token: string | null, options?: TakeOptions): Promise<Hold | null> {
		const reader = await this.#readerFor(pull);
		return take(pull, token, this.deps, options, async () => reader);
	}

	/**
	 * Mark a draft ready for review. A PR with a `## Waiting` section is labeled `quest:awaiting-pick`, so only a pick
	 * lands it (unless the base sets `[repo] decisions = "orchestrator"` and no wait is a physical `(action)`/`(PC)`
	 * step), and loses the section, which `cleared` reports when a human pick is still required. With `token`, as the
	 * session holding it, it keeps the hold it returns. Without one, it refuses while any session holds the PR.
	 */
	async ready(pull: PullRequest, token: string | null): Promise<{ hold: Hold | null; cleared: boolean }> {
		const reader = await this.#readerFor(pull);
		return finish(pull, token, this.deps, this.check, async () => reader);
	}

	/** Give up the hold `token` names; one already gone counts as given up. Works on a merged or closed PR too. */
	async release(pull: PullRequest, token: string): Promise<Hold> {
		const reader = await this.#readerFor(pull);
		return release(pull, token, this.deps, async () => reader);
	}

	/** Land the PR's head or request its landing, returning the observed disposition. */
	pick(
		pull: PullRequest,
		{ head, method, direct }: Pick,
		options: Partial<Omit<LandRequest, "sha" | "method" | "direct" | "check">> = {},
	): Promise<LandingReceipt> {
		return this.#pick(pull, { head, method, direct }, options);
	}

	async #pick(
		pull: PullRequest,
		{ head, method, direct }: Pick,
		options: Partial<Omit<LandRequest, "sha" | "method" | "direct" | "check">>,
	): Promise<LandingReceipt> {
		const reader = await this.#readerFor(pull);
		return land(pull, { sha: head, method: method ?? undefined, direct, check: this.check, ...options }, this.deps, {
			reader,
			repositoryReader: this.#reader,
		});
	}

	/** Land the PR `ready` left unheld with nobody picking it, or say why it needs a pick. */
	async enqueue(
		pull: PullRequest,
		options: Omit<EnqueueOptions, "check">,
	): Promise<LandingReceipt | { skipped: string }> {
		return enqueue(pull, { ...options, check: this.check }, this.deps, this.#reader);
	}

	async #readerFor(pull: PullRequest): Promise<GitHubReader> {
		return this.#reader === undefined ? new GitHubReader(reading(this.deps)) : this.#reader(pull);
	}

	/** Refuse a thread ID that names no review thread on `pull`, as one copied from another PR would. */
	async #thread(pull: PullRequest, id: string): Promise<void> {
		const reader = await this.#readerFor(pull);
		const node = (await reader.graphql(THREAD, { id })).node;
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
