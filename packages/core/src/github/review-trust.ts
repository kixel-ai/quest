// Which `quest review` commit statuses count: only one set on a commit of the PR by a user with write access to the base
// repository, bound to that commit's diff from its merge base. The land gate and `quest status` read the review from
// them alone, through one walk, so they cannot disagree.
import {
	BaseMerges,
	type PullRequest,
	type Repository,
	type ReviewRecord,
	type SecurityPass,
	protectedReason,
} from "../core";
import { eachPull } from "./batch";
import {
	GitHubDeadline,
	GitHubGraphQLError,
	link,
	type GitHubReader,
	type ObjectValue,
	array,
	object,
	repositoryPath,
	string,
} from "./client";
import { readActivity } from "./online-review";
import { permission } from "./permission";
import { history } from "./history";
import { canPush, pullAuthor } from "./signals";

/** The commit status context `quest review` sets on each head it records. */
export const REVIEW_CONTEXT = "quest review";

/**
 * A run's outcome as its status names it, including whether a local reviewer ran, which a standing pick needs, and
 * whether the maintainer accepted its open findings.
 */
export type Outcome = "passed" | "passed with no local reviewer" | "findings accepted" | "findings open";

/** A contributor PR's security pass as its review status attests it: the PR body the pass read, and its verdict. */
export interface Security {
	/** The {@link bodyDigest} of the PR body the review read. */
	body: string;
	/** `clear` when the run left no `Security pass:` finding open, accepted or not. */
	pass: "clear" | "failed";
}

/** Whether a finding's title marks it a security pass failure, which only a fix and a new review close. */
export const securityFinding = (title: string): boolean => /^security pass:/i.test(title.trim());

/**
 * The status description `quest review` sets: a contributor PR's security pass or the reviewed commit a
 * `quest review --carry` carries the pass of, its outcome, and the decision marker on a pass.
 * Open findings must stay unsuffixed so deployed readers recognize the failure.
 */
export function attestation(
	outcome: Outcome,
	unrecorded = false,
	bound?: Security | { carried: string },
	decisions = false,
): string {
	const passed = outcome !== "findings open";
	const suffix = `${unrecorded && passed ? ", unrecorded" : ""}${passed && decisions ? ", decisions" : ""}`;
	const pass = bound === undefined || "carried" in bound ? "" : `, body ${bound.body}, security ${bound.pass}`;
	const from =
		bound !== undefined && "carried" in bound && passed ? `, carried from ${bound.carried.slice(0, 12)}` : "";
	return `Review${pass}: ${outcome}${from}${suffix}`;
}

/**
 * The digest a review status binds a contributor's PR body by: the first 128 bits of its UTF-8 SHA-256, as 22
 * unpadded base64url characters, so a contributor who writes both bodies cannot find two that collide.
 */
export async function bodyDigest(body: string): Promise<string> {
	const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body)));
	return btoa(String.fromCharCode(...hash.subarray(0, 16)))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/, "");
}

/**
 * The status's target: the reviewed diff, from the merge base `from` to the head, which binds it to the base the
 * review read. The repository's name is lowercased, as GitHub matches it.
 */
export function reviewTarget(repository: Repository, from: string, sha: string): string {
	return `https://github.com/${repository.owner}/${repository.repo}/compare/${from}...${sha}`.toLowerCase();
}

const ATTESTED =
	// An older `quest` named the head's risk tier, its classifier's class, and the base's risk file first, which count
	// for nothing now, so a review it attested still counts once a host upgrades.
	/^(?:Review|Risk (?:low|medium|high)(?:, class [a-z0-9-]+)?(?:, risk file (?:[0-9a-f]{12}|none))?)(?:, body ([A-Za-z0-9_-]{22}), security (clear|failed))?: (?:(passed(?: with no local reviewer)?|findings accepted)(?:, carried from [0-9a-f]{12})?(, unrecorded)?(, decisions)?|findings open)$/;

/** The outcome of an unrecorded review status, when its description names one. */
export function unrecordedOutcome(description: unknown): Exclude<Outcome, "findings open"> | null {
	const match = typeof description === "string" ? ATTESTED.exec(description) : null;
	return match?.[4] === undefined ? null : (match[3] as Exclude<Outcome, "findings open">);
}

// A force push can remove an entire sequence of reviewed commits. Walk each old head against the current base,
// keeping these candidates out of the land gate: a removed review can hold a pick but never cover the new head.
const REWRITES = `query ReviewRewrites($owner: String!, $repo: String!, $number: Int!, $before: String) {
	repository(owner: $owner, name: $repo) { pullRequest(number: $number) {
		timelineItems(last: 100, before: $before, itemTypes: [HEAD_REF_FORCE_PUSHED_EVENT]) {
			pageInfo { hasPreviousPage startCursor }
			nodes { ... on HeadRefForcePushedEvent { beforeCommit { oid } } }
		}
	} }
}`;
const FORMER = `query FormerReviews($owner: String!, $repo: String!, $number: Int!, $head: String!, $before: String) {
	repository(owner: $owner, name: $repo) { pullRequest(number: $number) {
		baseRef { compare(headRef: $head) { commits(last: 100, before: $before) {
			pageInfo { hasPreviousPage startCursor }
			nodes { oid status { context(name: "${REVIEW_CONTEXT}") { id } } }
		} } }
	} }
}`;

// GraphQL connections can contain null nodes when an old commit is gone.
function availableNodes(nodes: unknown) {
	return array(Array.isArray(nodes) ? nodes.filter((node) => node !== null) : nodes);
}

async function* reviewedCommits(github: GitHubReader, pr: PullRequest) {
	for (const { oid } of await reviewStatuses(github, pr)) yield { sha: oid, former: false };
	const { owner, repo, number } = pr;
	const heads = new Set<string>();
	let before: string | null = null;
	for (;;) {
		const data = await github.graphql(REWRITES, { owner, repo, number, before });
		const events = object(object(object(data.repository).pullRequest).timelineItems);
		for (const event of availableNodes(events.nodes))
			if (event.beforeCommit != null) heads.add(string(object(event.beforeCommit).oid));
		const page = object(events.pageInfo);
		if (!page.hasPreviousPage) break;
		before = string(page.startCursor);
	}
	for (const head of heads) {
		before = null;
		for (;;) {
			let data;
			try {
				data = await github.graphql(FORMER, { owner, repo, number, head, before });
			} catch (error) {
				if (
					error instanceof GitHubGraphQLError &&
					error.types.every((type) => type === "NOT_FOUND" || type === "UNPROCESSABLE")
				)
					break;
				throw error;
			}
			const base = object(object(data.repository).pullRequest).baseRef;
			const compare = base == null ? null : object(base).compare;
			if (compare == null) break;
			const commits = object(object(compare).commits);
			for (const commit of availableNodes(commits.nodes))
				if (commit.status != null && object(commit.status).context != null)
					yield { sha: string(commit.oid).toLowerCase(), former: true };
			const page = object(commits.pageInfo);
			if (!page.hasPreviousPage) break;
			before = string(page.startCursor);
		}
	}
}

/**
 * Whether a writer's `quest review` status on any of `pr`'s commits, at any point in its history,
 * attests decisions flagged on the branch: they stay pending until the maintainer's pick, so a later review from a
 * checkout that never saw them must keep them. A newer status on the same commit hides an older one from the commits'
 * latest, so each reviewed commit's full list is read. Only a status bound to its commit's diff from the merge base
 * with the PR's current base counts, as the land gate binds one, so a shared commit's status on another PR, or one set
 * before a retarget, flags nothing here.
 */
export async function flaggedDecisions(github: GitHubReader, pr: PullRequest & { base: string }): Promise<boolean> {
	const reviewed = new Set<string>();
	const writers = new Map<string, boolean>();
	for await (const { sha, former } of reviewedCommits(github, pr)) {
		if (reviewed.has(sha)) continue;
		reviewed.add(sha);
		let path: string | undefined = `${repositoryPath(pr)}/commits/${sha}/statuses?per_page=100`;
		while (path) {
			const page = await github.request(path, { allow: former ? [404, 422] : [] });
			if (!page.ok) break;
			path = link(page, "next");
			for (const row of array(await page.json())) {
				if (row.context !== REVIEW_CONTEXT) continue;
				const description = typeof row.description === "string" ? row.description : "";
				if (ATTESTED.exec(description)?.[5] === undefined) continue;
				if (await bindingFault(github, pr, sha, row.target_url)) continue;
				const user = row.creator == null ? null : object(row.creator);
				const key = user === null ? "" : `${String(user.type)}:${String(user.login).toLowerCase()}`;
				if (!writers.has(key)) {
					// REST names the creator's kind `type`, where the gate's GraphQL read names it `__typename`.
					const creator = user === null ? null : { __typename: user.type, login: user.login };
					const fault = await writerFault(github, pr, sha, { creator });
					// A permission GitHub will not show says nothing either way, and dropping the hold on it is unsafe.
					if (fault?.unreadable) throw new Error(fault.why);
					writers.set(key, fault === null);
				}
				if (writers.get(key)) return true;
			}
		}
	}
	return false;
}

/** A PR comment, review body, or inline review comment by an account GitHub shows with write access to the PR's repository. */
export interface WriterComment {
	login: string;
	/** When GitHub says it was written or submitted. */
	at: string;
	/** An inline review comment's `path` or `path:line`; absent for a conversation comment or review body. */
	on?: string;
	body: string;
}

/** The most characters of writer comment bodies a review reads in all, so prompts stay bounded. */
export const WRITER_COMMENT_BUDGET = 60_000;

/**
 * `comments` within {@link WRITER_COMMENT_BUDGET} characters of body, plus an ellipsis on each body cut: every comment
 * stays, however old, since an early approval settles a choice as much as a late one, and only the bodies longer than
 * an equal share of what the shorter ones leave are cut, to that share, so a brief approval is never cut.
 */
export function boundComments(comments: WriterComment[], budget = WRITER_COMMENT_BUDGET): WriterComment[] {
	const lengths = comments.map((each) => each.body.length).sort((a, b) => a - b);
	let cap = Infinity;
	let left = budget;
	for (const [index, length] of lengths.entries()) {
		const share = Math.floor(left / (lengths.length - index));
		if (length > share) {
			cap = share;
			break;
		}
		left -= length;
	}
	return comments.map((each) => (each.body.length > cap ? { ...each, body: `${each.body.slice(0, cap)}…` } : each));
}

/**
 * The conversation comments, review bodies, and inline review comments on `pr` by users GitHub shows with write access
 * now, oldest first: what the shared review rules count as settling a decision, read here since a reviewer's sandbox
 * has no network to verify them.
 */
export async function writerComments(github: GitHubReader, pr: PullRequest): Promise<WriterComment[]> {
	const activity = (await readActivity(github, pr, [pr.number])).get(pr.number)!;
	if (activity.moved) throw new Error(`the head of PR #${pr.number} changed while it was read; retry`);
	const rows: { row: ObjectValue; at: unknown; on?: string }[] = [
		...activity.comments.map((row) => ({ row, at: row.createdAt })),
		...activity.reviews.map((row) => ({ row, at: row.submittedAt })),
	];
	for (const thread of activity.reviewThreads) {
		const path = string(thread.path);
		const on = typeof thread.line === "number" ? `${path}:${thread.line}` : path;
		for (const row of array(object(thread.comments).nodes)) rows.push({ row, at: row.createdAt, on });
	}
	const writers = new Map<string, boolean>();
	const found: WriterComment[] = [];
	for (const { row, at, on } of rows) {
		const body = typeof row.body === "string" ? row.body.trim() : "";
		const user = row.author == null ? null : object(row.author);
		if (body === "" || typeof at !== "string" || user === null || user.__typename !== "User") continue;
		const login = string(user.login);
		const association = row.authorAssociation;
		const key = `${login.toLowerCase()}:${String(association)}`;
		if (!writers.has(key)) writers.set(key, await canPush(github, pr, { login, bot: false, association }));
		if (!writers.get(key)) continue;
		found.push({ login, at, ...(on !== undefined && { on }), body });
	}
	return boundComments(found.sort((a, b) => Date.parse(a.at) - Date.parse(b.at)));
}

/** The most files GitHub's compare API lists. */
const FILE_LIMIT = 300;

/** A page of a PR's commits, each with its `quest review` status. */
const STATUSES_PAGE = `pageInfo { hasPreviousPage startCursor }
			nodes { commit { oid status { context(name: "${REVIEW_CONTEXT}") {
				id state description targetUrl createdAt creator { __typename login }
			} } } }`;

/** The `quest review` statuses on a PR's commits, a page at a time from the newest page. */
const STATUSES_QUERY = `query ReviewStatuses($owner: String!, $repo: String!, $number: Int!, $before: String) {
	repository(owner: $owner, name: $repo) { pullRequest(number: $number) {
		commits(last: 100, before: $before) { ${STATUSES_PAGE} }
	} }
}`;

/** A commit's latest `quest review` status, as GitHub returns it. */
export interface ReviewStatus {
	oid: string;
	status: ObjectValue;
}

/**
 * A deterministic regeneration the land watcher proved itself, which carries a review of the commit it regenerated:
 * `quest check --fix` it replayed byte for byte on `parent`, the head's only parent, or a `[land.generated]` pass whose
 * tree it validated and whose commit it wrote, on `parents`: the PR head it regenerated, then the base it merged, if
 * any. `earlier` lists, nearest first, the PR heads that head itself regenerated in turn, as the watcher's records show.
 */
export type Regeneration =
	{ kind: "check-fix"; parent: string } | { kind: "generated"; parents: string[]; earlier: string[] };

/**
 * Why `sha`, the head of `pr` about to land, must wait for a new `quest review` round, or null when it may land.
 * The newest `quest review` status a writer set on a commit of the PR whose diff is the head's, or that the head only
 * cleanly merged the base since, decides it: the head lands when that status passed, so a round that failed outweighs
 * an earlier pass of the same diff, and any push after the last review that changes the diff other than a clean merge of
 * the base, whoever made it, waits for a new one. Otherwise it waits only when its diff from its merge base with the
 * base touches a {@link protectedReason} path, on either side of a rename.
 *
 * `regenerated` names a regeneration the caller proved: a head no status of its own diff covers is then covered by the
 * regenerated commit's passing review, when GitHub names exactly the regeneration's parents as the head's: a
 * `quest check --fix` replay changes only the quest tree, and a `[land.generated]` pass only files the base's own command
 * derives from the reviewed tree and the merged base. Along a `[land.generated]` chain, the nearest earlier head any
 * review rated decides. Only the caller's own proof establishes a regeneration, so no status, whoever set it, ever
 * stands in for it, and a review of the head's own diff, passing or not, always outranks it.
 */
export async function unreviewedProtected(
	github: GitHubReader,
	pr: PullRequest & { base: string },
	sha: string,
	regenerated?: Regeneration,
): Promise<string | null> {
	const head = sha.toLowerCase();
	const statuses = await reviewStatuses(github, pr);
	const own = await coverage(github, pr, head, statuses);
	if (own.uncovered === null) return null;
	const reason = await pathProtected(github, pr, head);
	if (reason === null) return null;
	let carried = "";
	if (regenerated !== undefined) {
		const expected = (regenerated.kind === "check-fix" ? [regenerated.parent] : regenerated.parents).map((parent) =>
			parent.toLowerCase(),
		);
		const parent = expected[0]!;
		const parents = await commitParents(github, pr, head);
		if (own.counted !== null) carried = `; a review of its own diff outranks its regeneration of ${parent}`;
		else if (parents.join(" ") !== expected.join(" "))
			carried =
				regenerated.kind === "check-fix"
					? `; ${parent} is not its only parent, so its regeneration carries nothing`
					: `; its parents are not ${expected.join(" then ")}, so its [land.generated] regeneration carries nothing`;
		else {
			// Along a chain of regenerations the nearest head any review rated decides, else the first head's coverage.
			let link = parent;
			let before = await coverage(github, pr, link, statuses);
			for (const earlier of regenerated.kind === "generated" ? regenerated.earlier : []) {
				if (before.counted !== null) break;
				const next = await coverage(github, pr, earlier, statuses);
				if (next.counted !== null) [link, before] = [earlier, next];
			}
			if (before.uncovered === null) return null;
			carried = `; it regenerates ${link}, but for that commit ${before.uncovered}`;
		}
	}
	return `${sha} needs a review of its own, since ${reason}, and ${own.uncovered}${carried}`;
}

/** The review that counts for `head`, and why it leaves `head` uncovered, or null when it covers it. */
async function coverage(
	github: GitHubReader,
	pr: PullRequest & { base: string },
	head: string,
	statuses: ReviewStatus[],
): Promise<{ counted: Counted | null; uncovered: string | null }> {
	// `skipped` also says why reading the head's merges of the base failed, when it did.
	const { counted, skipped } = await countedReview(github, pr, head, statuses, { report: false, merged: false });
	return { counted, uncovered: uncoveredBy(head, statuses, counted, skipped) };
}

/** The parents of commit `sha`, lowercase, as GitHub lists them. */
async function commitParents(github: GitHubReader, pr: PullRequest, sha: string): Promise<string[]> {
	const commit = object(await (await github.request(`${repositoryPath(pr)}/git/commits/${sha}`)).json());
	return array(commit.parents).map((parent) => string(parent.sha).toLowerCase());
}

/**
 * What the passing review of `from`, a commit of `pr`, attests, for `quest review --carry` to carry to the head, or why it
 * carries nothing: the land gate's own reading, so the review must be a writer's pass, newest on its diff. `commits` are
 * those after `from` up to the head (`git rev-list <from>..<head>`).
 * A `quest review` status that did not pass refuses the carry when it is on one of them or set after the pass, since that
 * round's findings may hold for the head: a descendant's failed round can land before `from`'s slower pass.
 */
export async function carriedReview(
	github: GitHubReader,
	pr: PullRequest & { base: string },
	from: string,
	commits: string[],
): Promise<{ attested: Attested & { outcome: Exclude<Outcome, "findings open"> } } | { refused: string }> {
	const sha = from.toLowerCase();
	const since = new Set(commits.map((commit) => commit.toLowerCase()));
	const statuses = await reviewStatuses(github, pr);
	const { counted, skipped } = await countedReview(github, pr, sha, statuses, { report: false, merged: false });
	const uncovered = uncoveredBy(sha, statuses, counted, skipped);
	if (uncovered !== null) return { refused: `no passing review of ${sha} carries: ${uncovered}` };
	const set = Date.parse(string(counted!.status.createdAt));
	// A pass awaiting its post, as a carry that failed to post leaves, holds no findings.
	const failed = statuses.find(
		({ oid, status }) =>
			(since.has(oid) || Date.parse(string(status.createdAt)) > set) &&
			status.state !== "SUCCESS" &&
			unrecordedOutcome(status.description) === null,
	);
	if (failed !== undefined) {
		const which = since.has(failed.oid) ? `after ${sha}` : `set after ${sha}'s pass`;
		return {
			refused: `the ${REVIEW_CONTEXT} status on ${failed.oid}, ${which}, is ${String(failed.status.state).toLowerCase()}: ${String(failed.status.description)}`,
		};
	}
	const { attested } = counted!;
	const { outcome } = attested;
	// The gate counts no review with findings open as a pass, so this only narrows the type a carried run needs.
	if (outcome === "findings open") return { refused: `${sha}'s review has findings open` };
	return { attested: { ...attested, outcome } };
}

/**
 * Why the review {@link countedReview} found leaves `head` uncovered, or null when it passed and covers the head. A
 * handback names it, since the PR's checks list each status GitHub kept while the gate reads only each commit's newest,
 * and also checks its signer and diff.
 */
function uncoveredBy(
	head: string,
	statuses: ReviewStatus[],
	counted: Counted | null,
	skipped: string[],
): string | null {
	const also = skipped.length === 0 ? "" : ` (${skipped.join("; ")})`;
	if (counted === null) {
		const listed = statuses.some((each) => each.oid === head) ? "" : ` (GitHub lists none on ${head})`;
		return `no ${REVIEW_CONTEXT} status covers it${listed}${also}`;
	}
	const on = `the ${REVIEW_CONTEXT} status on ${counted.oid}`;
	const verdict = `${String(counted.status.state).toLowerCase()}: ${String(counted.status.description)}`;
	// Which status is newest on the head's diff is unresolved, so the message claims none is.
	if (counted.state !== "current" && counted.state !== "diff-identical")
		return `${on}, ${verdict}, may be outweighed by a newer status on a diff GitHub cannot compare${also}`;
	if (!counted.passed) return `${on}, the newest on its diff, is ${verdict}${also}`;
	return null;
}

/** The review that counts for a head: a writer's `quest review` status, and how its diff relates to the head's. */
export interface Counted {
	/** The commit the status is on. */
	oid: string;
	/** `current` on the head, `diff-identical` on another commit with the head's diff, `stale` on one with another diff, `unknown` when GitHub cannot compare them. */
	state: ReviewRecord["state"];
	/** Whether the status attests a recorded success: a newer round on the head's diff outweighs an earlier pass. */
	passed: boolean;
	attested: Attested;
	/** The status as GitHub returns it. */
	status: ObjectValue;
}

/** How {@link countedReview} reads: for the land gate, which fails closed, or for `quest status`, which reports. */
export interface Reading {
	/**
	 * A read that reports, not gates: a head no status covers falls back to the newest passing writer's status on another
	 * diff, `stale`, or `unknown` where a diff cannot be compared, which is also what a refused compare gives.
	 */
	report: boolean;
	/**
	 * Whether the PR is merged: a merge or rebase landing makes its merge base the head, so no status binds to one, and
	 * no earlier commit's diff compares against the base, so only a status on the head counts, and any other is `unknown`.
	 */
	merged: boolean;
}

/**
 * The review that counts for `head` from `statuses`, the PR's `quest review` statuses newest first: the newest writer's
 * status bound to a diff equal to the head's, or on a commit the head only cleanly merged the base since, so a round
 * that failed outweighs an earlier pass of the same diff. `skipped` says why each status that counts for none does not,
 * and `unread` why reading the head's merges of the base failed, which leaves a status they might carry unknown.
 */
export async function countedReview(
	github: GitHubReader,
	pr: PullRequest & { base: string },
	head: string,
	statuses: ReviewStatus[],
	{ report, merged }: Reading,
): Promise<{ counted: Counted | null; skipped: string[]; unread?: string }> {
	const skipped: string[] = [];
	const merges = new BaseMerges(history(github, pr), head);
	let unread: string | undefined;
	// Whether the head only merged the base since `sha`: another diff text, but no change of its own. It needs no diff,
	// so it also settles one GitHub cannot send.
	const carried = async (sha: string): Promise<boolean> => {
		try {
			return await merges.reaches(sha);
		} catch (error) {
			if (error instanceof GitHubDeadline || !(error instanceof Error)) throw error;
			if (unread === undefined)
				skipped.push(`cannot check whether ${head} only merged the base since ${sha}: ${error.message}`);
			unread ??= error.message;
			return false;
		}
	};
	const rest: { each: ReviewStatus; known: boolean }[] = [];
	const diffOf = async (sha: string): Promise<string | null> => {
		try {
			return await baseDiff(github, pr, sha);
		} catch (error) {
			// A deadline is the caller's to handle; a refused compare leaves one status unread, not the PR.
			if (!report || error instanceof GitHubDeadline || !(error instanceof Error)) throw error;
			skipped.push(`GitHub cannot compare ${sha} with ${pr.base}: ${error.message}`);
			return null;
		}
	};
	let diff: Promise<string | null> | undefined;
	for (const each of statuses) {
		if (each.oid !== head && merged) {
			rest.push({ each, known: false });
			continue;
		}
		if (each.oid !== head) {
			diff ??= diffOf(head);
			const own = await diff;
			const theirs = own === null ? null : await diffOf(each.oid);
			if ((own === null || theirs !== own) && !(await carried(each.oid))) {
				// A walk that failed may have stopped short of this commit, so it leaves the relation unknown.
				const known = own !== null && theirs !== null && unread === undefined;
				// The gate names it, since a handback otherwise hides why an earlier pass stopped counting; a report expects it.
				if (known && !report)
					skipped.push(`the ${REVIEW_CONTEXT} status on ${each.oid} covers another diff than ${head}'s`);
				rest.push({ each, known });
				continue;
			}
		}
		// Only a writer's status, bound to the diff it reviewed, says anything about the head.
		const bound = await boundStatus(github, pr, each.oid, each.status, !merged);
		if (typeof bound === "string") {
			skipped.push(bound);
			continue;
		}
		// A newer status whose diff cannot be compared may supersede this one, so it is not known to cover the head, unless
		// its creator is known not to be a writer. A permission that cannot be read leaves it doubted.
		let doubted = false;
		for (const other of rest) {
			if (other.known) continue;
			let fault: Awaited<ReturnType<typeof writerFault>> | undefined;
			try {
				fault = await writerFault(github, pr, other.each.oid, other.each.status);
			} catch (error) {
				// A status read, not the gate, goes on past a lookup GitHub fails, with the status in doubt.
				if (!report || error instanceof GitHubDeadline || !(error instanceof Error)) throw error;
				skipped.push(`cannot read who set the ${REVIEW_CONTEXT} status on ${other.each.oid}: ${error.message}`);
			}
			if (fault === undefined || fault === null || fault.unreadable) {
				if (fault?.unreadable) skipped.push(fault.why);
				doubted = true;
				break;
			}
		}
		const state = doubted ? "unknown" : each.oid === head ? "current" : "diff-identical";
		return {
			counted: {
				oid: each.oid,
				state,
				passed: each.status.state === "SUCCESS" && !bound.unrecorded,
				attested: bound,
				status: each.status,
			},
			skipped,
			unread,
		};
	}
	if (report)
		for (const { each, known } of rest) {
			if (each.status.state !== "SUCCESS") continue;
			const bound = await boundStatus(github, pr, each.oid, each.status, !merged);
			if (typeof bound === "string") skipped.push(bound);
			else if (!bound.unrecorded)
				return {
					counted: {
						oid: each.oid,
						state: known ? "stale" : "unknown",
						passed: true,
						attested: bound,
						status: each.status,
					},
					skipped,
					unread,
				};
		}
	return { counted: null, skipped, unread };
}

/**
 * The `quest review` statuses on `pr`'s commits, the most recently set first, since a checkout may review an older
 * commit after a newer one; GitHub lists at most 250 commits, so three pages.
 */
export function reviewStatuses(github: GitHubReader, pr: PullRequest): Promise<ReviewStatus[]> {
	return statusesFrom(github, pr);
}

/**
 * {@link reviewStatuses} of each of `pulls`, in order, their newest pages batched as {@link eachPull} reads them; only
 * a PR past 100 commits reads its older pages alone.
 */
export async function reviewStatusesOf(github: GitHubReader, pulls: PullRequest[]): Promise<ReviewStatus[][]> {
	const newest = await eachPull(github, pulls, {
		operation: "ReviewStatusPages",
		select: () => `{ commits(last: 100) { ${STATUSES_PAGE} } }`,
	});
	const found: ReviewStatus[][] = [];
	for (const [index, pull] of newest.entries())
		found.push(await statusesFrom(github, pulls[index]!, object(pull.commits)));
	return found;
}

/** {@link reviewStatuses}, from `newest`, the newest page of `pr`'s commits, when the caller already read it. */
async function statusesFrom(github: GitHubReader, pr: PullRequest, newest?: ObjectValue): Promise<ReviewStatus[]> {
	const found: ReviewStatus[] = [];
	for (let commits = newest, before: string | null = null; ; commits = undefined) {
		commits ??= object(
			object(
				object(
					(
						await github.graphql(STATUSES_QUERY, {
							owner: pr.owner,
							repo: pr.repo,
							number: pr.number,
							before,
						})
					).repository,
				).pullRequest,
			).commits,
		);
		for (const node of array(commits.nodes).reverse()) {
			const commit = object(node.commit);
			const status = commit.status == null ? null : object(commit.status).context;
			if (status != null) found.push({ oid: string(commit.oid).toLowerCase(), status: object(status) });
		}
		const page = object(commits.pageInfo);
		if (page.hasPreviousPage !== true) break;
		before = string(page.startCursor);
	}
	const set = (each: ReviewStatus) => Date.parse(string(each.status.createdAt));
	return found.sort((a, b) => set(b) - set(a));
}

/** A digest of `sha`'s diff from its merge base with the base, equal only for the same diff; null for one GitHub cannot diff. */
async function baseDiff(github: GitHubReader, pr: PullRequest & { base: string }, sha: string): Promise<string | null> {
	return github.digest(`${repositoryPath(pr)}/compare/${encodeURIComponent(pr.base)}...${sha}`, {
		accept: "application/vnd.github.diff",
		allow: [404, 406, 422],
	});
}

/**
 * Why `sha`'s diff from its merge base with the base needs a review of its own, or null: it touches a
 * {@link protectedReason} path, on either side of a rename.
 */
async function pathProtected(
	github: GitHubReader,
	pr: PullRequest & { base: string },
	sha: string,
): Promise<string | null> {
	// The compare of `sha` itself, since GitHub recomputes a PR's file list only some time after a push.
	const compared = object(
		await (await github.request(`${repositoryPath(pr)}/compare/${encodeURIComponent(pr.base)}...${sha}`)).json(),
	);
	const files = array(compared.files);
	if (files.length >= FILE_LIMIT) return `it changes at least ${FILE_LIMIT} files, more than GitHub lists`;
	return protectedReason(
		files.flatMap((row) => [
			string(row.filename),
			...(typeof row.previous_filename === "string" ? [row.previous_filename] : []),
		]),
	);
}

/**
 * What a `quest review` status attests: the run's outcome, whether its record is still unconfirmed, and a contributor
 * PR's security pass, absent from a writer's PR's status and from one set before statuses named it.
 */
export interface Attested {
	outcome: Outcome;
	unrecorded: boolean;
	/** The status ends in `, decisions`: the branch's reviewers flagged decisions no one has settled. */
	decisions?: true;
	security?: Security;
}

/**
 * Why the user who set a `quest review` status on `sha` cannot count, or null when they have write access. `unreadable`
 * marks a permission GitHub refused to show, which says nothing of whether they can write.
 */
async function writerFault(
	github: GitHubReader,
	pr: PullRequest,
	sha: string,
	status: ObjectValue,
): Promise<{ why: string; unreadable: boolean } | null> {
	const { creator } = status;
	const fault = (why: string, unreadable = false) => ({ why, unreadable });
	if (creator == null) return fault(`the account that set the ${REVIEW_CONTEXT} status on ${sha} is gone`);
	const { __typename: kind, login } = object(creator);
	const name = String(login);
	if (kind !== "User")
		return fault(`${name}, who set the ${REVIEW_CONTEXT} status on ${sha}, is a ${String(kind)}, not a user`);
	const result = await permission(github, pr, name);
	const setter = `${name}, who set the ${REVIEW_CONTEXT} status on ${sha}`;
	if ("unreadable" in result) return fault(`cannot read the permission of ${setter}: ${result.unreadable}`, true);
	if (result.kind === "no-write")
		return fault(`${setter}, has ${result.role} access to ${pr.owner}/${pr.repo}, not write`);
	return null;
}

/**
 * Why a `quest review` status on `sha` targeting `targetUrl` is not bound to `sha`'s diff from its merge base with the
 * PR's base, or null when it is: a retargeted PR, or a base reset under it, has another diff than the one reviewed, from
 * another merge base. A failed read throws.
 */
async function bindingFault(
	github: GitHubReader,
	pr: PullRequest & { base: string },
	sha: string,
	targetUrl: unknown,
): Promise<string | null> {
	const compared = await github.request(
		`/repos/${pr.owner}/${pr.repo}/compare/${encodeURIComponent(pr.base)}...${sha}?per_page=1`,
		{ allow: [404, 422] },
	);
	if (!compared.ok) return `GitHub cannot compare ${sha} with ${pr.base} (HTTP ${compared.status})`;
	const from = string(object(object(await compared.json()).merge_base_commit).sha);
	// The status lives in this repository, so its target's diff binds it, whatever name the reader's remote gives it.
	if (!String(targetUrl).toLowerCase().endsWith(`/compare/${from}...${sha}`))
		return `the ${REVIEW_CONTEXT} status on ${sha} attests another diff than ${pr.base}'s, from ${from}: ${String(targetUrl)}`;
	return null;
}

/**
 * What a writer's `quest review` status on `sha`, in any state, attests for its diff from the merge base with the PR's
 * base, or why it attests nothing.
 */
async function boundStatus(
	github: GitHubReader,
	pr: PullRequest & { base: string },
	sha: string,
	status: ObjectValue,
	bind: boolean,
): Promise<Attested | string> {
	const { description, targetUrl } = status;
	const fault = await writerFault(github, pr, sha, status);
	if (fault !== null) return fault.why;
	// A merged PR has no diff to compare: its merge base moved with the landing, so only its writer binds a status.
	if (bind) {
		let unbound: string | null;
		try {
			unbound = await bindingFault(github, pr, sha, targetUrl);
		} catch (error) {
			// A deadline is the caller's to handle; any other failure leaves the status unverified, not the PR unread.
			if (error instanceof GitHubDeadline || !(error instanceof Error)) throw error;
			return `GitHub cannot compare ${sha} with ${pr.base}: ${error.message}`;
		}
		if (unbound !== null) return unbound;
	}
	const attested = ATTESTED.exec(typeof description === "string" ? description : "");
	if (attested === null)
		return `the ${REVIEW_CONTEXT} status on ${sha} attests no review quest reads: ${String(description)}`;
	return {
		outcome: (attested[3] ?? "findings open") as Outcome,
		unrecorded: attested[4] !== undefined,
		...(attested[5] !== undefined && { decisions: true as const }),
		...(attested[1] !== undefined && {
			security: { body: attested[1], pass: attested[2] as Security["pass"] },
		}),
	};
}

/**
 * A contributor PR's security pass on `head` with PR body `body`: only a writer's `quest review` status on the head
 * itself counts, never one on another commit with its diff, since every new head needs a pass of its own. It is
 * `stale-body` once the body differs from the one the pass read, and `missing` when no such status names a pass.
 */
export async function securityPass(counted: Counted | null, body: string): Promise<SecurityPass> {
	const security = counted?.state === "current" ? counted.attested.security : undefined;
	if (security === undefined) return "missing";
	return security.body === (await bodyDigest(body)) ? security.pass : "stale-body";
}

/**
 * Whether a contributor's head needs no security pass: a bot's head in the base repository itself, since only an
 * installed App can push there, so it is its installer's, unlike a bot's fork or deleted fork.
 */
export function passExempt(author: { bot: boolean; inBase: boolean }): boolean {
	return author.bot && author.inBase;
}

/**
 * Whether `head`, the head of `pr`, may run on a maintainer's host or land: always when its author, as GitHub shows them
 * now, can push to the base or is {@link passExempt}; otherwise only once a security pass clears the
 * head and the PR body GitHub holds now, which `body` names so a caller can refuse a later edit. `uncleared` says why it
 * may not, or is null. Read live, since an indexed copy may lag a body edit or a fork's deletion.
 */
export async function contributorClearance(
	github: GitHubReader,
	pr: PullRequest & { base: string },
	head: string,
): Promise<{ trusted: true } | { trusted: false; login: string; body: string; uncleared: string | null }> {
	const author = await pullAuthor(github, pr, pr.number);
	if (author.writer || passExempt(author)) return { trusted: true };
	const sha = head.toLowerCase();
	const { counted, skipped } = await countedReview(github, pr, sha, await reviewStatuses(github, pr), {
		report: false,
		merged: false,
	});
	const pass = await securityPass(counted, author.body);
	const why =
		pass === "clear"
			? null
			: pass === "failed"
				? `its ${REVIEW_CONTEXT} status attests no clear pass, as for an open \`Security pass:\` finding, which must be fixed and reviewed again, or a run no reviewer made`
				: pass === "stale-body"
					? "its PR body changed since the security pass read it"
					: `no ${REVIEW_CONTEXT} status on ${sha} itself attests a security pass${skipped.length === 0 ? "" : ` (${skipped.join("; ")})`}`;
	return {
		trusted: false,
		login: author.login,
		body: author.body,
		uncleared:
			why === null
				? null
				: `${author.login} cannot push to ${pr.owner}/${pr.repo}, and the security pass on ${sha} is ${pass}: ${why}`,
	};
}
