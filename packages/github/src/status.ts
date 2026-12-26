// A pull request's current state on GitHub, as facts for an agent to judge: what `quest pr status` prints.

import type {
	Check,
	PullRequest,
	Reaction,
	Repository,
	Review,
	Signal,
	Status,
	Thread,
} from "@kixel-ai/quest-core/forge";
import { afkUnsure, handBackWaits } from "@kixel-ai/quest-core/pr-body";
import { idleReason } from "@kixel-ai/quest-core/pr-policy";
import { headBefore, reportedHead } from "./activity";
import { eachPull } from "./batch";
import { appOf, contextOutcome } from "./checks";
import { QUEUE_APP } from "./claims";
import {
	actor,
	array,
	ChangedWhileReading,
	currentChecks,
	type GitHubReadDependencies,
	GitHubReader,
	type ObjectValue,
	object,
	repositoryPath,
	requirements,
	string,
	unanswered,
	workflowKey,
} from "./client";
import { abandoned, ago, readHoldStatus, readSnapshots, type Snapshot } from "./hold";
import { IDLE_COMMIT, IDLE_WORK, idleSince, workedSince } from "./idle";
import { EJECTED, LAND_CHECK } from "./land";
import { isBot, login } from "./online-review";
import {
	countedReview,
	passExempt,
	type ReviewStatus,
	reviewStatuses,
	reviewStatusesOf,
	securityPass,
} from "./review-trust";
import { type Author, authorAccess, canPush, readSignals, requiredApps, requiredPosters } from "./signals";
import { readBack } from "./timeline";

/** The newest comments up to the cursor `before` places, among them `quest-land`'s ejections. */
const landingComments = (
	before = "",
) => `landingComments: timelineItems(last: 100${before}, itemTypes: [ISSUE_COMMENT]) {
		pageInfo { hasPreviousPage startCursor }
		nodes { __typename ... on IssueComment { fullDatabaseId createdAt body authorAssociation author { __typename login } } }
	}`;

/**
 * Timeline items that end landing: merge-queue removals and disabled auto-merge, apart from the comments that would
 * push them out of a shared page, and `quest-land`'s ejection comments.
 */
const LANDING_TIMELINE = `exits: timelineItems(last: 100, itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT, AUTO_MERGE_DISABLED_EVENT]) { nodes {
		__typename
		... on RemovedFromMergeQueueEvent { createdAt reason actor { login } }
		... on AutoMergeDisabledEvent { createdAt reasonCode actor { __typename login } }
	} }
	${landingComments()}`;

/**
 * A PR's state, `number` a variable or a literal. Paged, each connection reads from its own cursor, and one already
 * read in full is skipped; otherwise each reads its first page. Multi-PR unpaged batches ask for 10 reviews and
 * threads per PR; single-PR reads and paged follow-ups ask for 40 (87 connection requests, still 1 GraphQL point).
 */
function stateOf(number: string, paged: boolean, batched = false): string {
	const page = (cursor: string, more: string) => (paged ? `, after: $${cursor}) @include(if: $${more})` : ")");
	const limit = !paged && batched ? 10 : 40;
	return `{
	url body author { __typename login } authorAssociation baseRefName state isDraft headRefOid headRefName mergeable mergeStateStatus reviewDecision
	baseRepository { id databaseId nameWithOwner }
	headRepository { id nameWithOwner }
	autoMergeRequest { enabledAt mergeMethod commitBody enabledBy { login } }
	mergeQueueEntry { state position enqueuedAt }
	${LANDING_TIMELINE}
	${IDLE_WORK}
	reactions(last: 100) { nodes { ...reaction } }
	commits(last: 1) { nodes { commit { oid ${IDLE_COMMIT} statusCheckRollup { __typename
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
	reviews(first: ${limit}${page("reviews", "moreReviews")} {
		pageInfo { hasNextPage endCursor }
		nodes { author { __typename login } state submittedAt url commit { oid } reactions(last: 100) { nodes { ...reaction } } }
	}
	reviewThreads(first: ${limit}${page("threads", "moreThreads")} {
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

/** PR states per query: multi-PR batches ask for 10 reviews of reactions and 10 review threads (single-PR reads and follow-up pages ask for 40). */
const STATE_CHUNK = 10;

/** Map work concurrently while retaining input order and failing the whole batch on one error. */
export async function boundedMap<T, R>(
	items: readonly T[],
	concurrency: number,
	map: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error("concurrency must be a positive integer");
	const results = new Array<R>(items.length);
	let next = 0;
	const worker = async () => {
		for (;;) {
			const index = next++;
			if (index >= items.length) return;
			results[index] = await map(items[index]!, index);
		}
	};
	await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
	return results;
}

/** What a repository's base branch requires, as {@link requiredOf} read it for that repository and branch. */
interface BaseNeeds extends Repository {
	branch: string;
	needs: GatedNeeds;
}

/** What a caller reading many PRs already read, so each status need not read it again. */
interface Known {
	/** The PR's state node as its first page of each connection reads it, from {@link stateOf}. */
	state?: ObjectValue;
	/** Authors' access read for earlier PRs, by repository, login, and association, which this read adds to. */
	access?: Map<string, Promise<Author | null>>;
	/** What it read of the PR's base; the status throws when the PR's repository or base is another. */
	base?: BaseNeeds;
	/** Base requirements read for earlier PRs, by repository and base branch, which this read adds to. */
	required?: Map<string, Promise<GatedNeeds>>;
	/** The PR's hold snapshot, read again when the head has moved since. */
	snapshot?: Snapshot;
	/** The PR's {@link reviewStatuses}, read with `snapshot` and again along with it. */
	reviews?: ReviewStatus[];
	/** The PR's signals and the head they were read on, read again when the head has moved since. */
	signals?: { head: string; signals: Signal[] };
	/** Whether `snapshot`'s hold is {@link abandoned}. */
	abandoned?: boolean;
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
			throw new ChangedWhileReading("the PR head changed while reading its pages; rerun quest pr status");
		const commit = object(object(array(object(current.commits).nodes)[0]).commit);
		if (commit.oid !== current.headRefOid)
			throw new ChangedWhileReading("the PR head changed during the query; rerun quest pr status");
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
		throw new ChangedWhileReading("the PR head changed while reading its holds; rerun quest pr status");
	const head = string(first!.headRefOid);
	const { checks: current } = await currentChecks(github, pr, head, contexts);
	// Only an open PR can still merge, and a closed one's base may be gone.
	const needs: GatedNeeds =
		first!.state !== "OPEN"
			? { checks: [], workflows: [], landApps: [] }
			: (base?.needs ?? (await sharedRequirements(github, pr, baseRef, known.required)));
	if (first!.state === "OPEN") await readEjections(github, pr, first!, needs.landApps);
	const status = summarize(first!, rollup, current, needs, reviewNodes, threadNodes);
	status.landingStopped = await landingStoppedOf(github, pr, first!, needs.landApps);
	// Read once per author for many PRs: they are read at the same moment, so none outlives a revocation.
	const who = `${`${pr.owner}/${pr.repo}`.toLowerCase()}\0${login(first!.author)}\0${String(first!.authorAssociation)}`;
	let access = known.access?.get(who);
	if (access === undefined) {
		access = authorAccess(github, pr, first!.author, first!.authorAssociation);
		known.access?.set(who, access);
	}
	status.author = await access;
	// The review that counts is a writer's `quest review` status, as the land gate reads it, so no edit of the body drops it.
	const pull = { ...pr, base: baseRef };
	const reading = {
		report: true,
		merged: first!.state === "MERGED",
		allowGenerated: status.author?.access === "write",
	};
	const reviews = fresh && known.reviews !== undefined ? known.reviews : await reviewStatuses(github, pull);
	const { counted, skipped, unread } = await countedReview(github, pull, head, reviews, reading);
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
			askFirst: counted.attested.askFirst,
		};
		// Without a pass the check could decide, only a new review can cover the head.
		if (unread !== undefined && counted.state === "unknown") status.reviewUnread = unread;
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
	if (status.autoMerge !== null) status.autoMerge.head = await reportedHead(github, first!, deps.warn);
	const signaled =
		known.signals?.head === first!.headRefOid
			? known.signals
			: (await readSignals(github, pr, [pr.number], undefined, { unreadable: "contributor" })).get(pr.number)!;
	if (signaled.head !== first!.headRefOid)
		throw new ChangedWhileReading("the PR head changed while reading its signals; rerun quest pr status");
	status.signals = signaled.signals;
	// An optional reviewer's findings are suggestions, so only a reviewer the base requires stops iteration.
	if (status.checkpoints.length > 0) {
		const required = await requiredPosters(github, pr, pr.number, first!.headRefOid);
		const poster = (due: Status["checkpoints"][number]) => login({ __typename: "Bot", login: due.reviewer })!;
		const unvouched = status.checkpoints.map(poster).filter((name) => !required.has(name));
		const named = await requiredApps(github, needs, unvouched);
		status.checkpoints = status.checkpoints.filter((due) => required.has(poster(due)) || named.has(poster(due)));
	}
	if (status.state === "open") {
		const [ended] =
			fresh && known.abandoned !== undefined ? [known.abandoned] : await abandoned([ownership.held], deps.holdEnds);
		const stopped = status.landingStopped;
		if (stopped !== null) {
			const at = Date.parse(stopped.at);
			stopped.answered = workedSince(first!, at) || (await pushedSince(github, first!, at, deps.warn));
		}
		status.idleSince = idleSince(first!);
		status.idleAge = ago(deps.now(), Date.parse(status.idleSince));
		status.locked = status.checkpoints.length > 0;
		status.idleReason = idleReason({
			...status,
			holds: ownership.holds,
			starterHold: ownership.starter,
			abandoned: ended!,
			waits: handBackWaits(typeof first!.body === "string" ? first!.body : ""),
		});
	}
	return {
		...status,
		awaitingPick: ownership.awaitingPick,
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
		select: (number, count) => stateOf(String(number), false, count > 1),
		fragments: REACTION,
		chunk: STATE_CHUNK,
	});
	const snapshots = await readSnapshots(github, pulls);
	const ended = await abandoned(
		snapshots.map(({ state, held }) => (state === "OPEN" ? held : null)),
		deps.holdEnds,
	);
	const reviews = await reviewStatusesOf(github, pulls);
	// Signals batch per repository too, sharing the reads of who can push.
	const signals = new Map<string, Map<number, { head: string; signals: Signal[] }>>();
	for (const pull of pulls) {
		const key = `${pull.owner}/${pull.repo}`.toLowerCase();
		if (signals.has(key)) continue;
		const numbers = pulls
			.filter((each) => `${each.owner}/${each.repo}`.toLowerCase() === key)
			.map((each) => each.number);
		signals.set(key, await readSignals(github, pull, [...new Set(numbers)], undefined, { unreadable: "contributor" }));
	}
	const required = new Map<string, Promise<GatedNeeds>>();
	const access = new Map<string, Promise<Author | null>>();
	const statuses = await boundedMap(pulls, 8, async (pull, index) => {
		const known: Known = {
			state: states[index]!,
			access,
			required,
			snapshot: snapshots[index]!,
			abandoned: ended[index]!,
			reviews: reviews[index]!,
			signals: signals.get(`${pull.owner}/${pull.repo}`.toLowerCase())!.get(pull.number)!,
		};
		return pullRequestStatus(pull, deps, known);
	});
	return statuses;
}

/** {@link requiredOf}, shared through `required` with other PRs on the same repository and base. */
function sharedRequirements(
	github: GitHubReader,
	repository: Repository,
	branch: string,
	required: Map<string, Promise<GatedNeeds>> | undefined,
): Promise<GatedNeeds> {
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

/** {@link Needs} with who may speak for the gate, as {@link requiredOf} reads them. */
interface GatedNeeds extends Needs {
	/** The Apps the base takes the gate's own check from, so the ones `quest-land` runs as there; null for any App. */
	landApps: (number | null)[];
}

/** What `branch` requires of a PR head. The gate's own check is never on one, so only its Apps are kept. */
export async function requiredOf(github: GitHubReader, repository: Repository, branch: string): Promise<GatedNeeds> {
	const found = await requirements(github, repository, branch);
	return {
		checks: found.checks.filter((check) => check.name !== LAND_CHECK),
		workflows: found.workflows,
		landApps: found.checks.filter(({ name }) => name === LAND_CHECK).map(({ app }) => app),
	};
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
				(need) => !found.some((entry) => entry.name === need.name && (need.app === null || entry.app === need.app)),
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
		landingStopped: null,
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
		idleSince: null,
		idleAge: null,
		idleReason: null,
		duplicates: [],
	};
}

/**
 * The design checkpoint an online reviewer puts on the head every third round: a bot that
 * approves or requests changes, which `quest pr status` keeps only when the base requires it as it does a finding's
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

/** When `pull` last entered auto-merge and the merge queue, for each it is in. */
function enteredAt(pull: ObjectValue): number[] {
	const autoMerge = pull.autoMergeRequest === null ? null : object(pull.autoMergeRequest);
	const queue = pull.mergeQueueEntry === null ? null : object(pull.mergeQueueEntry);
	return [autoMerge?.enabledAt, queue?.enqueuedAt].flatMap((at) => (at == null ? [] : [Date.parse(string(at))]));
}

/**
 * Read `pull`'s comments back to its latest ejection, or to where one could no longer be the exit that stands: before
 * another exit, or before the PR entered the queue or auto-merge.
 */
async function readEjections(
	github: GitHubReader,
	pr: PullRequest,
	pull: ObjectValue,
	landApps: GatedNeeds["landApps"],
): Promise<void> {
	const exit = array(object(pull.exits).nodes).at(-1);
	const settled = Math.max(...enteredAt(pull), exit === undefined ? -Infinity : Date.parse(string(exit.createdAt)));
	await readBack(github, pr, pull, "landingComments", landingComments, async (comments) => {
		for (const comment of comments) {
			if (Date.parse(string(comment.createdAt)) < settled) return true;
			const reason = ejection(comment);
			if (reason === null) continue;
			const name = login(comment.author);
			const id = String(comment.fullDatabaseId ?? `${comment.createdAt}:${name}`);
			const decisions = (pull.ejectionTrust as Map<string, boolean> | undefined) ?? new Map();
			let trust = decisions.get(id);
			if (trust === undefined && name !== null) {
				trust = await speaksForGate(github, pr, pull, comment, name, landApps);
				decisions.set(id, trust);
				pull.ejectionTrust = decisions;
			}
			if (trust === true) {
				return true;
			}
		}
		return false;
	});
}

/** The reason in a `quest land` ejection comment, without trusting its author. */
function ejection(node: ObjectValue): string | null {
	return node.__typename === "IssueComment" ? (EJECTED.exec(String(node.body ?? ""))?.[1] ?? null) : null;
}

/** Whether `pull`'s head changed after `time`, as GitHub dates pushes; false while it cannot tell. */
async function pushedSince(
	github: GitHubReader,
	pull: ObjectValue,
	time: number,
	warn: (message: string) => void,
): Promise<boolean> {
	const what = "the head its landing stopped at";
	try {
		const before = await headBefore(github, pull, time, what, warn);
		return before !== null && before !== pull.headRefOid;
	} catch (error) {
		if (!unanswered(error)) throw error;
		warn(`cannot read the push activity, so ${what} is unknown: ${(error as Error).message}`);
		return false;
	}
}

/**
 * The latest exit from the merge queue, auto-merge, or `quest land`'s queue on `pull` (selecting {@link LANDING_TIMELINE}),
 * or null while the PR has entered the queue or auto-merge at or after it. Only a comment carrying the ejection marker
 * and newer than that entry costs a read of its author, once each.
 */
async function landingStoppedOf(
	github: GitHubReader,
	repository: Repository,
	pull: ObjectValue,
	landApps: GatedNeeds["landApps"],
): Promise<Status["landingStopped"]> {
	const entered = enteredAt(pull);
	const exits = array(object(pull.exits).nodes);
	const comments = array(object(pull.landingComments).nodes)
		.map((node) => ({ node, reason: EJECTED.exec(String(node.body ?? ""))?.[1] }))
		.filter(({ reason }) => reason !== undefined) as { node: ObjectValue; reason: string }[];
	const candidates = [
		...exits.map((node, order) => ({ node, reason: node.reason ?? node.reasonCode, order })),
		...comments.map((candidate, order) => ({ ...candidate, order: exits.length + order })),
	].sort((a, b) => Date.parse(string(b.node.createdAt)) - Date.parse(string(a.node.createdAt)) || b.order - a.order);
	const trusted = new Map<string, boolean>();
	let latest: (typeof candidates)[number] | undefined;
	for (const candidate of candidates) {
		if (candidate.reason === null || candidate.reason === undefined) continue;
		if (entered.some((at) => at >= Date.parse(string(candidate.node.createdAt)))) return null;
		if (candidate.node.__typename === "IssueComment") {
			const name = login(candidate.node.author);
			if (name === null) continue;
			const id = String(candidate.node.fullDatabaseId ?? `${candidate.node.createdAt}:${name}`);
			const decision = (pull.ejectionTrust as Map<string, boolean> | undefined)?.get(id);
			if (decision === true) {
				latest = candidate;
				break;
			}
			if (decision === false) continue;
			let speaks = trusted.get(name);
			if (speaks === undefined) {
				speaks = await speaksForGate(github, repository, pull, candidate.node, name, landApps);
				trusted.set(name, speaks);
			}
			if (!speaks) continue;
		}
		latest = candidate;
		break;
	}
	if (latest === undefined || entered.some((at) => at >= Date.parse(string(latest.node.createdAt)))) return null;
	return {
		reason: lower(latest.reason),
		actor: actor(latest.node.actor ?? latest.node.author),
		at: string(latest.node.createdAt),
		answered: false,
	};
}
/**
 * Whether the ejection comment `node` by `name` speaks for the gate: a person's who can push, Kixel Quest's queue's, or
 * one posted by an App in `landApps`. GraphQL names no App ID on a comment, so a bot's is read from REST. A base that
 * takes the gate's check from any App trusts a bot that disabled the PR's auto-merge, as the gate does before it
 * comments: only write access, or being the PR's author, allows that.
 */
async function speaksForGate(
	github: GitHubReader,
	repository: Repository,
	pull: ObjectValue,
	node: ObjectValue,
	name: string,
	landApps: GatedNeeds["landApps"],
): Promise<boolean> {
	if (!isBot(node.author))
		return canPush(github, repository, { login: name, bot: false, association: node.authorAssociation }, "contributor");
	if (name === QUEUE_APP) return true;
	if (
		landApps.includes(null) &&
		name !== login(pull.author) &&
		array(object(pull.exits).nodes).some(
			(event) => event.__typename === "AutoMergeDisabledEvent" && login(event.actor) === name,
		)
	)
		return true;
	if (!landApps.some((app) => app !== null)) return false;
	const response = await github.request(
		`${repositoryPath(repository)}/issues/comments/${string(node.fullDatabaseId)}`,
		{ allow: [404] },
	);
	// Deleted since the timeline was read.
	if (response.status === 404) return false;
	const app = object(await response.json()).performed_via_github_app;
	return app != null && landApps.includes(Number(object(app).id));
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
