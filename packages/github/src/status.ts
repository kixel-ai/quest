// A pull request's current state on GitHub, as facts for an agent to judge: what `quest status` prints.
import {
	actor,
	array,
	currentChecks,
	GitHubReader,
	type GitHubReadDependencies,
	object,
	type ObjectValue,
	requirements,
	string,
	workflowKey,
} from "./client";
import { appOf, contextOutcome } from "./checks";
import { enabledHead } from "./activity";
import { EJECTED, LAND_CHECK } from "./land";
import {
	afkUnsure,
	spendStatus,
	type Check,
	type PullRequest,
	type Reaction,
	type Repository,
	type Review,
	type Signal,
	type Status,
	type Thread,
} from "@kixel-ai/quest-core";
import { readHoldStatus, readSnapshots, type Snapshot } from "./hold";
import { eachPull } from "./batch";
import { type Author, authorAccess, readSignals, requiredPosters } from "./signals";
import { login } from "./online-review";
import {
	countedReview,
	type ReviewStatus,
	reviewStatuses,
	reviewStatusesOf,
	passExempt,
	securityPass,
} from "./review-trust";

/** Timeline items that end landing: merge-queue removals, disabled auto-merge, and `quest-land` ejection comments. */
export const LANDING_TIMELINE = `timelineItems(last: 100, itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT, AUTO_MERGE_DISABLED_EVENT, ISSUE_COMMENT]) { nodes {
		__typename
		... on RemovedFromMergeQueueEvent { createdAt reason actor { login } }
		... on AutoMergeDisabledEvent { createdAt reasonCode actor { login } }
		... on IssueComment { createdAt body authorAssociation author { __typename login } }
	} }`;

/**
 * A PR's state, `number` a variable or a literal. Paged, each connection reads from its own cursor, and one already
 * read in full is skipped; otherwise each reads its first page.
 */
function stateOf(number: string, paged: boolean): string {
	const page = (cursor: string, more: string) => (paged ? `, after: $${cursor}) @include(if: $${more})` : ")");
	return `{
	url body author { __typename login } authorAssociation baseRefName baseRefOid state isDraft headRefOid headRefName mergeable mergeStateStatus reviewDecision
	baseRepository { id databaseId nameWithOwner }
	headRepository { id nameWithOwner }
	autoMergeRequest { enabledAt mergeMethod commitBody enabledBy { login } }
	mergeQueueEntry { state position enqueuedAt }
	${LANDING_TIMELINE}
	reactions(last: 100) { nodes { ...reaction } }
	commits(last: 1) { nodes { commit { oid statusCheckRollup { __typename
		contexts(first: 100${page("checks", "moreChecks")} {
			pageInfo { hasNextPage endCursor }
			nodes {
				__typename
				... on CheckRun {
					databaseId name status conclusion completedAt detailsUrl isRequired(pullRequestNumber: ${number})
					checkSuite { databaseId status app { databaseId } workflowRun { file { path repositoryName } } }
				}
				... on StatusContext { context state createdAt targetUrl isRequired(pullRequestNumber: ${number}) }
			}
		}
	} } } }
	reviews(first: 100${page("reviews", "moreReviews")} {
		pageInfo { hasNextPage endCursor }
		nodes { author { __typename login } state submittedAt url commit { oid } reactions(last: 100) { nodes { ...reaction } } }
	}
	reviewThreads(first: 100${page("threads", "moreThreads")} {
		pageInfo { hasNextPage endCursor }
		nodes {
			id isResolved isOutdated path line originalLine
			comments(last: 1) { nodes { author { login } url } }
		}
	}
}`;
}

const REACTION = "fragment reaction on Reaction { content createdAt user { login } }";

/** One query covers the PR, a page of each connection at a time. */
const STATUS = `query($owner: String!, $repo: String!, $number: Int!,
	$checks: String, $reviews: String, $threads: String,
	$moreChecks: Boolean!, $moreReviews: Boolean!, $moreThreads: Boolean!) {
	repository(owner: $owner, name: $repo) { pullRequest(number: $number) ${stateOf("$number", true)} }
}
${REACTION}`;

/** PR states per query, half the default chunk: each asks for up to 100 reviews of 100 reactions. */
const STATE_CHUNK = 10;

/** What a repository's base branch requires, as {@link requiredOf} read it for that repository and branch. */
export interface BaseNeeds extends Repository {
	branch: string;
	needs: Needs;
}

/** What a caller reading many PRs already read, so each status need not read it again. */
export interface Known {
	/** The PR's state node as its first page of each connection reads it, from {@link stateOf}. */
	state?: ObjectValue;
	/** Authors' access read for earlier PRs, by repository, login, and association, which this read adds to. */
	access?: Map<string, Promise<Author | null>>;
	/** What it read of the PR's base; the status throws when the PR's repository or base is another. */
	base?: BaseNeeds;
	/** Base requirements read for earlier PRs, by repository and base branch, which this read adds to. */
	required?: Map<string, Promise<Needs>>;
	/** The PR's hold snapshot, read again when the head has moved since. */
	snapshot?: Snapshot;
	/** The PR's {@link reviewStatuses}, read with `snapshot` and again along with it. */
	reviews?: ReviewStatus[];
	/** The PR's signals, verified writer comment bodies, and the head they were read on, read again when the head has moved since. */
	signals?: { head: string; signals: Signal[]; writerBodies: string[] };
	/** Pre-fetched non-coordinator lifetime spend (USD) for this PR, or null if unavailable. */
	spendUsd?: number | null;
}

/** Read the paged PR state, then the state commands’ ownership snapshot, reusing what `known` holds. */
export async function pullRequestStatus(
	pr: PullRequest,
	deps: GitHubReadDependencies,
	known: Known = {},
): Promise<Status> {
	const { base } = known;
	// GitHub's owner and repository names are case-insensitive.
	if (base !== undefined && `${base.owner}/${base.repo}`.toLowerCase() !== `${pr.owner}/${pr.repo}`.toLowerCase())
		throw new Error(
			`the requirements passed for ${pr.owner}/${pr.repo}#${pr.number} were read for ${base.owner}/${base.repo}`,
		);
	const github = new GitHubReader(deps);
	const cursors: Record<"checks" | "reviews" | "threads", string | null | undefined> = {
		checks: null,
		reviews: null,
		threads: null,
	};
	const contexts: ObjectValue[] = [];
	const reviewNodes: ObjectValue[] = [];
	const threadNodes: ObjectValue[] = [];
	let first: ObjectValue | undefined;
	let rollup: ObjectValue | null = null;
	// A cursor is null to read the first page and undefined once its list is complete.
	const page = (connection: unknown, key: keyof typeof cursors, into: ObjectValue[]) => {
		const list = object(connection);
		into.push(...array(list.nodes));
		const info = object(list.pageInfo);
		cursors[key] = info.hasNextPage === true ? string(info.endCursor) : undefined;
	};
	let prefetched = known.state;
	while (Object.values(cursors).some((cursor) => cursor !== undefined)) {
		const data =
			prefetched !== undefined
				? { repository: { pullRequest: prefetched } }
				: await github.graphql(STATUS, {
						owner: pr.owner,
						repo: pr.repo,
						number: pr.number,
						checks: cursors.checks ?? null,
						reviews: cursors.reviews ?? null,
						threads: cursors.threads ?? null,
						moreChecks: cursors.checks !== undefined,
						moreReviews: cursors.reviews !== undefined,
						moreThreads: cursors.threads !== undefined,
					});
		prefetched = undefined;
		const repository = data.repository;
		if (repository === null) throw new Error(`cannot read ${pr.owner}/${pr.repo}; check the repository and token`);
		const pull = object(repository).pullRequest;
		if (pull === null) throw new Error(`${pr.owner}/${pr.repo}#${pr.number} is not a pull request`);
		const current = object(pull);
		if (first === undefined) first = current;
		else if (current.headRefOid !== first.headRefOid)
			throw new Error("the PR head changed while reading its pages; rerun quest status");
		const commit = object(object(array(object(current.commits).nodes)[0]).commit);
		if (commit.oid !== current.headRefOid)
			throw new Error("the PR head changed during the query; rerun quest status");
		rollup = commit.statusCheckRollup === null ? null : object(commit.statusCheckRollup);
		if (cursors.checks !== undefined) {
			if (rollup === null) cursors.checks = undefined;
			else page(rollup.contexts, "checks", contexts);
		}
		if (cursors.reviews !== undefined) page(current.reviews, "reviews", reviewNodes);
		if (cursors.threads !== undefined) page(current.reviewThreads, "threads", threadNodes);
	}
	const baseRef = string(first!.baseRefName);
	if (base !== undefined && base.branch !== baseRef)
		throw new Error(
			`the PR's base is ${baseRef}, not the ${base.branch} whose requirements were read; read them again`,
		);
	// What was read before the head moved describes another head.
	const fresh = known.snapshot !== undefined && known.snapshot.head === first!.headRefOid;
	const ownership = await readHoldStatus(pr, deps, fresh ? known.snapshot : undefined);
	if (ownership.head !== first!.headRefOid)
		throw new Error("the PR head changed while reading its holds; rerun quest status");
	const head = string(first!.headRefOid);
	const { checks: current } = await currentChecks(github, pr, head, contexts);
	// Only an open PR can still merge, and a closed one's base may be gone.
	const needs: Needs =
		first!.state !== "OPEN"
			? { checks: [], workflows: [] }
			: (base?.needs ?? (await sharedRequirements(github, pr, baseRef, known.required)));
	const status = summarize(first!, rollup, current, needs, reviewNodes, threadNodes);
	// Read once per author for many PRs: they are read at the same moment, so none outlives a revocation.
	const who = `${`${pr.owner}/${pr.repo}`.toLowerCase()}\0${login(first!.author)}\0${String(first!.authorAssociation)}`;
	let access = known.access?.get(who);
	if (access === undefined) {
		access = authorAccess(github, pr, first!.author, first!.authorAssociation);
		known.access?.set(who, access);
	}
	status.author = await access;
	// The review that counts is a writer's `quest review` status, as the land gate reads it, so no edit of the body drops it.
	const pull = {
		...pr,
		base: baseRef,
		baseSha: typeof first!.baseRefOid === "string" ? first!.baseRefOid : undefined,
	};
	const reading = { report: true, merged: first!.state === "MERGED" };
	const reviews = fresh && known.reviews !== undefined ? known.reviews : await reviewStatuses(github, pull);
	const { counted, skipped } = await countedReview(github, pull, head, reviews, reading);
	const where = `${pr.owner}/${pr.repo}#${pr.number}`;
	if (skipped.length > 0) deps.warn(`${where}: a quest review status does not count: ${skipped.join("; ")}`);
	if (counted !== null && !counted.passed) {
		deps.warn(`${where}: the newest quest review status on the head's diff, on ${counted.oid}, did not pass`);
	}
	if (counted?.passed) {
		status.reviewRecord = {
			state: counted.state,
			head: counted.oid,
			localReview: counted.attested.outcome !== "passed with no local reviewer",
		};
		status.decisions = counted.attested.decisions ? "pending" : "clear";
	}
	// Indexed copies of this read lag body edits, so it reports a contributor's pass; landing reads it live again.
	// GitHub sends an empty body as "".
	if (status.author?.access !== "write") {
		// GraphQL's `Bot` is REST's `user.type === "Bot"`; any other actor type, or a deleted fork, needs a pass.
		const bot = first!.author != null && object(first!.author).__typename === "Bot";
		const headRepo = first!.headRepository == null ? null : string(object(first!.headRepository).id);
		const inBase = headRepo === string(object(first!.baseRepository).id);
		status.securityPassExempt = passExempt({ bot, inBase });
		status.securityPass = await securityPass(counted, typeof first!.body === "string" ? first!.body : "");
	}
	if (status.autoMerge !== null) status.autoMerge.head = await enabledHead(github, first!, deps.warn);
	const signaled =
		known.signals?.head === first!.headRefOid
			? known.signals
			: (await readSignals(github, pr, [pr.number], undefined, { unreadable: "contributor" })).get(pr.number)!;
	if (signaled.head !== first!.headRefOid)
		throw new Error("the PR head changed while reading its signals; rerun quest status");
	status.signals = signaled.signals;
	// An optional reviewer's findings are suggestions, so only a reviewer the base requires stops iteration.
	if (status.checkpoints.length > 0) {
		const required = await requiredPosters(github, pr, pr.number, first!.headRefOid);
		status.checkpoints = status.checkpoints.filter((due) =>
			required.has(login({ __typename: "Bot", login: due.reviewer })!),
		);
	}
	let spend: Status["spend"];
	if (status.state === "open" && (known.spendUsd !== undefined || deps.spend !== undefined)) {
		const target = spendTargetOf(pr, first!);
		const key = `${target.repository.toLowerCase()}#${target.number}`;
		const usd = known.spendUsd !== undefined ? known.spendUsd : ((await deps.spend!([target])).get(key) ?? null);
		if (usd !== null)
			spend = spendStatus(usd, typeof first!.body === "string" ? first!.body : "", signaled.writerBodies);
	}
	return {
		...status,
		...(spend === undefined ? {} : { spend }),
		holds: ownership.holds,
		starterHold: ownership.starter,
		duplicates: [],
	};
}

/**
 * Each of `pulls`' status, in order: their states' first pages, hold snapshots, newest review status pages, and signals
 * are read in queries per repository, and each base's requirements and author's access once, so many PRs cost far fewer queries than a status each.
 */
export async function pullRequestStatuses(pulls: PullRequest[], deps: GitHubReadDependencies): Promise<Status[]> {
	const github = new GitHubReader(deps);
	const states = await eachPull(github, pulls, {
		operation: "PullStates",
		select: (number) => stateOf(String(number), false),
		fragments: REACTION,
		chunk: STATE_CHUNK,
	});
	const snapshots = await readSnapshots(github, pulls);
	const reviews = await reviewStatusesOf(github, pulls);
	// Signals batch per repository too, sharing the reads of who can push.
	const signals = new Map<string, Map<number, { head: string; signals: Signal[]; writerBodies: string[] }>>();
	for (const pull of pulls) {
		const key = `${pull.owner}/${pull.repo}`.toLowerCase();
		if (signals.has(key)) continue;
		const numbers = pulls
			.filter((each) => `${each.owner}/${each.repo}`.toLowerCase() === key)
			.map((each) => each.number);
		signals.set(
			key,
			await readSignals(github, pull, [...new Set(numbers)], undefined, { unreadable: "contributor" }),
		);
	}
	const openSpends =
		deps.spend === undefined
			? null
			: await deps.spend(
					pulls.flatMap((pull, index) =>
						lower(states[index]!.state) === "open" ? [spendTargetOf(pull, states[index]!)] : [],
					),
				);
	const required = new Map<string, Promise<Needs>>();
	const access = new Map<string, Promise<Author | null>>();
	const statuses: Status[] = [];
	for (const [index, pull] of pulls.entries()) {
		const target = spendTargetOf(pull, states[index]!);
		const spendKey = `${target.repository.toLowerCase()}#${target.number}`;
		const known: Known = {
			state: states[index]!,
			access,
			required,
			snapshot: snapshots[index]!,
			reviews: reviews[index]!,
			signals: signals.get(`${pull.owner}/${pull.repo}`.toLowerCase())!.get(pull.number)!,
			...(openSpends === null ? {} : { spendUsd: openSpends.get(spendKey) ?? null }),
		};
		statuses.push(await pullRequestStatus(pull, deps, known));
	}
	return statuses;
}

/** {@link requiredOf}, shared through `required` with other PRs on the same repository and base. */
function sharedRequirements(
	github: GitHubReader,
	repository: Repository,
	branch: string,
	required: Map<string, Promise<Needs>> | undefined,
): Promise<Needs> {
	// GitHub's owner and repository names are case-insensitive; branch names are not.
	const key = `${`${repository.owner}/${repository.repo}`.toLowerCase()}\0${branch}`;
	let read = required?.get(key);
	if (read === undefined) {
		read = requiredOf(github, repository, branch);
		required?.set(key, read);
	}
	return read;
}

/** The checks and workflow files a base requires of a PR head. */
export interface Needs {
	/** Required checks, each from its app, or from any when `app` is null. */
	checks: { name: string; app: number | null }[];
	/** Workflow files that must pass as a whole, from {@link workflowKey}. */
	workflows: string[];
}

/** What `branch` requires of a PR head. The gate's own check is never on one, so it is left out. */
export async function requiredOf(github: GitHubReader, repository: Repository, branch: string): Promise<Needs> {
	const found = await requirements(github, repository, branch);
	return { checks: found.checks.filter((check) => check.name !== LAND_CHECK), workflows: found.workflows };
}

/** A check as a requirement matches it: its name, its app, and the workflow file a GitHub Actions job runs in. */
export interface Reported {
	name: string;
	/** The app behind a check run; null for a commit status. */
	app: number | null;
	/** The workflow file a GitHub Actions job runs in, from {@link workflowKey}. */
	workflow?: string;
}

/** A rollup context as a requirement matches it; queries ask for `checkSuite { workflowRun { file { path repositoryName } } }`. */
export function reported(context: ObjectValue): Reported {
	const run = context.__typename === "CheckRun" && context.checkSuite ? object(context.checkSuite).workflowRun : null;
	const file = run ? object(run).file : null;
	return {
		name: string(context.__typename === "CheckRun" ? context.name : context.context),
		app: appOf(context),
		...(file ? { workflow: workflowKey(string(object(file).repositoryName), string(object(file).path)) } : {}),
	};
}

/**
 * The required checks and workflows nothing on the head reports yet: a check by its name, from its app when
 * the requirement names one, as GitHub and `quest land` match it, and a workflow by its repository and path.
 */
export function unreported(found: Reported[], needs: Needs): string[] {
	return [
		...needs.checks
			.filter(
				(need) =>
					!found.some((entry) => entry.name === need.name && (need.app === null || entry.app === need.app)),
			)
			.map((need) => (need.app === null ? need.name : `${need.name} (from app ${need.app})`)),
		...needs.workflows.filter((key) => !found.some((entry) => entry.workflow === key)),
	];
}

/**
 * The PR's state from its pages. `current` holds the head's checks that count, from {@link currentChecks}; a
 * check is required when the base requires it or its workflow, and a requirement nothing reports is expected.
 */
function summarize(
	pull: ObjectValue,
	rollup: ObjectValue | null,
	current: ObjectValue[],
	needs: Needs,
	reviewNodes: ObjectValue[],
	threadNodes: ObjectValue[],
): Status {
	const head = string(pull.headRefOid);
	const url = string(pull.url);
	const missing = unreported(current.map(reported), needs);
	// The rollup's own state counts runs a newer run of the same check replaced.
	const checks: Status["checks"] = { state: null, passed: 0, failing: [], pending: [], expected: [] };
	for (const context of current) {
		const { check, outcome } = classifyCheck(context);
		const workflow = reported(context).workflow;
		if (workflow !== undefined && needs.workflows.includes(workflow)) check.required = true;
		if (outcome === "passed") checks.passed++;
		else if (check.result === "expected") checks.expected.push(check);
		else checks[outcome].push(check);
	}
	for (const name of missing) checks.expected.push({ name, required: true, result: "expected", url: null });
	if (checks.failing.length) checks.state = "failure";
	else if (checks.pending.length) checks.state = "pending";
	else if (checks.expected.length) checks.state = "expected";
	else if (rollup !== null) checks.state = "success";

	const reactions: Reaction[] = [];
	const reacted = (owner: ObjectValue, target: string) => {
		for (const row of array(object(owner.reactions).nodes))
			reactions.push({
				content: lower(row.content),
				actor: actor(row.user),
				createdAt: string(row.createdAt),
				url: target,
			});
	};
	reacted(pull, url);
	// A pending review is the viewer's unsubmitted draft, not a review.
	const submitted = reviewNodes.filter((row) => row.state !== "PENDING");
	const latest = new Map<string, Review>();
	for (const row of submitted) {
		reacted(row, string(row.url));
		const reviewer = actor(row.author);
		const commit = row.commit === null ? null : string(object(row.commit).oid);
		latest.delete(reviewer);
		latest.set(reviewer, {
			reviewer,
			state: lower(row.state),
			current: commit === head,
			commit,
			submittedAt: string(row.submittedAt),
			url: string(row.url),
		});
	}

	const threads = threadNodes
		.filter((row) => row.isResolved !== true)
		.map((row): Thread => {
			const comment = array(object(row.comments).nodes).at(-1);
			const line = row.line ?? row.originalLine;
			return {
				id: string(row.id),
				path: string(row.path),
				line: typeof line === "number" ? line : null,
				outdated: row.isOutdated === true,
				lastAuthor: comment === undefined ? "-" : actor(comment.author),
				url: comment === undefined ? url : string(comment.url),
			};
		});

	const autoMerge = pull.autoMergeRequest === null ? null : object(pull.autoMergeRequest);
	const queue = pull.mergeQueueEntry === null ? null : object(pull.mergeQueueEntry);
	return {
		url,
		author: null,
		state: lower(pull.state) as Status["state"],
		draft: pull.isDraft === true,
		head,
		mergeable: lower(pull.mergeable),
		mergeState: lower(pull.mergeStateStatus),
		reviewDecision: pull.reviewDecision === null ? null : lower(pull.reviewDecision),
		autoMerge:
			autoMerge === null
				? null
				: {
						method: lower(autoMerge.mergeMethod),
						enabledBy: actor(autoMerge.enabledBy),
						enabledAt: string(autoMerge.enabledAt),
						head: null,
					},
		mergeQueue:
			queue === null
				? null
				: { state: lower(queue.state), position: Number(queue.position), enqueuedAt: string(queue.enqueuedAt) },
		landingStopped: landingStoppedOf(pull),
		checks,
		reviews: [...latest.values()],
		checkpoints: checkpoints(head, submitted),
		reviewRecord: null,
		securityPass: null,
		securityPassExempt: false,
		reactions,
		threads,
		signals: [],
		afkUnsure: afkUnsure(typeof pull.body === "string" ? pull.body : ""),
		holds: [],
		starterHold: null,
		duplicates: [],
	};
}

/**
 * The design checkpoint `/quest-review` takes every third round, put on the head by an online reviewer: a bot that
 * approves or requests changes, which `quest status` keeps only when the base requires it as it does a finding's
 * reviewer, whose latest review is of the head
 * and whose latest verdict on the head, ignoring plain comments, is not an approval or a dismissal, in its third,
 * sixth, ... round. A dismissed review was an approval or a change
 * request, so it shows the bot gates too, as when a push dismisses its approval. A round is one commit it reviewed;
 * a design change the user picks at a checkpoint leaves the next one three rounds on, so nothing restarts the count.
 */
const GATING = ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"];

function checkpoints(head: string, submitted: ObjectValue[]): Status["checkpoints"] {
	const due: Status["checkpoints"] = [];
	const rounds = new Map<string, ObjectValue[]>();
	for (const row of submitted) {
		if (row.author == null || object(row.author).__typename !== "Bot") continue;
		const reviewer = actor(row.author);
		rounds.set(reviewer, [...(rounds.get(reviewer) ?? []), row]);
	}
	for (const [reviewer, rows] of rounds) {
		if (!rows.some((row) => GATING.includes(string(row.state)))) continue;
		const counted = rows.filter((row) => row.commit != null);
		const last = counted.at(-1);
		if (last === undefined || string(object(last.commit).oid) !== head) continue;
		const verdict = counted
			.filter((row) => string(object(row.commit).oid) === head && GATING.includes(string(row.state)))
			.at(-1);
		if (verdict?.state === "APPROVED" || verdict?.state === "DISMISSED") continue;
		const round = new Set(counted.map((row) => string(object(row.commit).oid))).size;
		if (round % 3 === 0) due.push({ reviewer, round, url: string(last.url) });
	}
	return due;
}

/**
 * The latest exit from the merge queue, auto-merge, or `quest land`'s queue on `pull` (selecting {@link LANDING_TIMELINE}),
 * or null while the PR has entered the queue or auto-merge at or after it.
 */
export function landingStoppedOf(pull: ObjectValue): Status["landingStopped"] {
	const autoMerge = pull.autoMergeRequest === null ? null : object(pull.autoMergeRequest);
	const queue = pull.mergeQueueEntry === null ? null : object(pull.mergeQueueEntry);
	const last = array(object(pull.timelineItems).nodes)
		.filter((node) => node.__typename !== "IssueComment" || ejection(node) !== null)
		.at(-1);
	// Entering the merge queue or auto-merge at or after the latest exit supersedes it. `quest land`'s
	// enqueue disables auto-merge just before enabling it again, often within the same second.
	const entered = [autoMerge?.enabledAt, queue?.enqueuedAt].flatMap((at) =>
		at == null ? [] : [Date.parse(string(at))],
	);
	const stopped =
		last !== undefined && !entered.some((at) => at >= Date.parse(string(last.createdAt))) ? last : undefined;
	return stopped === undefined
		? null
		: {
				reason: ejection(stopped) ?? lower(stopped.reason ?? stopped.reasonCode),
				actor: actor(stopped.actor ?? stopped.author),
				at: string(stopped.createdAt),
			};
}

/** Canonical base repository identity and PR number from GitHub's returned PR state. */
function spendTargetOf(
	pr: PullRequest,
	state: ObjectValue,
): { repository: string; repositoryId: number | null; number: number } {
	const baseRepo = state.baseRepository == null ? null : object(state.baseRepository);
	const repositoryId =
		typeof baseRepo?.databaseId === "number" && Number.isSafeInteger(baseRepo.databaseId) && baseRepo.databaseId > 0
			? baseRepo.databaseId
			: null;
	const repository =
		typeof baseRepo?.nameWithOwner === "string" && baseRepo.nameWithOwner !== ""
			? baseRepo.nameWithOwner
			: `${pr.owner}/${pr.repo}`;
	return { repository, repositoryId, number: pr.number };
}

/**
 * The reason in a `quest land` ejection comment, or null for any other comment. Only an app or a
 * person with write access speaks for the gate.
 */
function ejection(node: ObjectValue): string | null {
	if (node.__typename !== "IssueComment") return null;
	const author = node.author === null ? null : object(node.author);
	const trusted =
		author?.__typename === "Bot" || ["OWNER", "MEMBER", "COLLABORATOR"].includes(String(node.authorAssociation));
	return trusted && typeof node.body === "string" ? (EJECTED.exec(node.body)?.[1] ?? null) : null;
}

/**
 * A check run or commit status from a `statusCheckRollup` context, and whether it passed, failed, or
 * is still pending. `quest wait` shares this, so both commands agree on what passes.
 */
export function classifyCheck(context: ObjectValue): { check: Check; outcome: "passed" | "failing" | "pending" } {
	const run = context.__typename === "CheckRun";
	const outcome = contextOutcome(context);
	const check: Check = {
		name: string(run ? context.name : context.context),
		required: context.isRequired === true,
		result: run && outcome === "pending" ? lower(context.status) : lower(run ? context.conclusion : context.state),
		url: optional(run ? context.detailsUrl : context.targetUrl),
	};
	return { check, outcome };
}

function lower(value: unknown): string {
	return string(value).toLowerCase();
}

function optional(value: unknown): string | null {
	return value === null || value === undefined || value === "" ? null : string(value);
}
