// Reading who holds a PR: its `quest:*` labels, the events that added them, and a draft its starter still holds.
// Taking and releasing holds stays in the CLI.

import type { HoldFact, PullRequest, StarterHold, Status } from "@kixel-ai/quest-core/forge";
import {
	ACTIVE_LABEL,
	AWAITING_PICK_LABEL,
	type HeldPull,
	type HoldEnds,
	isHoldLabel,
	latestHold,
} from "@kixel-ai/quest-core/hold";
import { handedBack } from "@kixel-ai/quest-core/pr-body";
import { eachPull } from "./batch";
import {
	array,
	type GitHubReader,
	LABEL_EVENTS,
	labelEventsPage,
	type ObjectValue,
	object,
	repositoryPath,
	string,
} from "./client";
import { lacksApproval } from "./merge";
import { type ViewerAccess, viewerAccess } from "./permission";
import { readBack } from "./timeline";

/** What {@link heldPull} reads of a `PullRequest`; a query may select the same fields again. */
export const HOLD_FIELDS = `number isDraft body author { __typename login } baseRepository { databaseId }
labels(first: 100) { nodes { name } }
${LABEL_EVENTS}
claim: commits(first: 1) { nodes { commit { oid } } }`;

/** The PR, its `quest:*` labels, and the timeline events that add a label. */
const FIELDS = `{
	${HOLD_FIELDS}
	id url title state updatedAt baseRefName baseRefOid headRefName headRefOid mergeStateStatus reviewDecision isMergeQueueEnabled isInMergeQueue
	mergeQueueEntry { state } autoMergeRequest { enabledAt }
	isCrossRepository headRepository { nameWithOwner }
}`;

const READ = `query HoldOwnership($owner: String!, $repo: String!, $number: Int!) {
	repository(owner: $owner, name: $repo) { id databaseId active: label(name: "${ACTIVE_LABEL}") { id } awaitingPick: label(name: "${AWAITING_PICK_LABEL}") { id } pullRequest(number: $number) ${FIELDS} }
}`;

/** A timeline event on a PR, as the hold reader reads it: when, and the label it added. */
export interface LabelEvent {
	id: string;
	time: number;
	/** The label it added; `null` for any other event. */
	label: string | null;
}

/** A PR and its hold labels, as one read sees them. */
export interface Snapshot {
	id: string;
	url: string;
	state: "OPEN" | "CLOSED" | "MERGED";
	draft: boolean;
	title: string;
	body: string;
	updatedAt: string;
	base: string;
	/** The base commit GitHub last recorded for the PR, which can lag the branch's tip. */
	baseSha: string;
	/** The head branch's name. */
	branch: string;
	head: string;
	mergeState: string;
	/** GitHub's review decision (`approved`, `changes_requested`, `review_required`), or null when none applies. */
	reviewDecision: string | null;
	/**
	 * The base requires an approval the PR lacks, such as an online reviewer's that a ruleset requires. An admin's
	 * token may merge or enqueue past it, so only auto-merge, which waits for it, may pick such a head.
	 */
	unapproved: boolean;
	queue: boolean;
	/** Whether the PR is in its base's merge queue. */
	queued: boolean;
	/** Its merge queue entry's state, such as `AWAITING_CHECKS`, or null outside a merge queue. */
	queueState: string | null;
	/** Whether auto-merge is on, which also queues it for `quest land`. */
	autoMerge: boolean;
	/** Whether its head branch is in another repository, such as a fork. */
	crossRepository: boolean;
	/** Whether a bot, such as an installed App, opened it. */
	bot: boolean;
	/** The `owner/repo` that holds its head branch, or null once deleted. */
	headRepository: string | null;
	/** The hold labels on the PR. */
	labels: string[];
	/** Whether it carries {@link AWAITING_PICK_LABEL}, so nothing lands it without a pick. */
	awaitingPick: boolean;
	/** Oldest first. */
	events: LabelEvent[];
	/** The hold on it, or null when it has none whose taking was read. */
	held: HeldPull | null;
}

/** The PR head a hold read saw, whether it awaits a pick, its holds, and its starter's hold on a draft not handed back. */
interface HoldReport {
	head: string;
	awaitingPick: boolean;
	holds: HoldFact[];
	starter: StarterHold | null;
	/** The hold itself, for {@link holdStates}. */
	held: HeldPull | null;
}

/** The repository's node ID for each label quest adds, null for one it has not created. */
export type LabelIds = Record<typeof ACTIVE_LABEL | typeof AWAITING_PICK_LABEL, string | null>;

/** What {@link readSnapshot} also reads of one PR. */
interface SingleSnapshot extends Snapshot {
	repositoryId: number;
	repositoryNode: string;
	labelIds: LabelIds;
	/** The fork author's upstream access when they are the viewer and it is known. */
	forkAuthorAccess: ViewerAccess | null;
}

/** Ask for the viewer's own access only on their fork PR. */
async function forkAuthorAccess(
	github: GitHubReader,
	pr: PullRequest,
	author: string | null,
): Promise<ViewerAccess | null> {
	if (author === null || author.toLowerCase() !== (await github.viewer()).toLowerCase()) return null;
	if (github.deps.viewerAccess) return github.deps.viewerAccess(pr);
	// A token that reads for someone else knows only its own access.
	return github.deps.viewer === undefined ? viewerAccess(github, pr) : null;
}

/** Read `pr` and its hold labels. */
export async function readSnapshot(github: GitHubReader, pr: PullRequest): Promise<SingleSnapshot> {
	const data = await github.graphql(READ, {
		owner: pr.owner,
		repo: pr.repo,
		number: pr.number,
	});
	const repository = data.repository;
	if (repository === null) {
		throw new Error(`cannot read ${pr.owner}/${pr.repo}; check the repository and token`);
	}
	const pull = object(repository).pullRequest;
	if (pull === null) throw new Error(`${pr.owner}/${pr.repo}#${pr.number} is not a pull request`);
	const { id, databaseId, active, awaitingPick } = object(repository);
	const row = object(pull);
	await readHoldEvents(github, pr, row);
	const labelId = (label: unknown) => (label === null ? null : string(object(label).id));
	const snapshot = snapshotOf(row);
	return {
		...snapshot,
		repositoryId: Number(databaseId),
		repositoryNode: string(id),
		labelIds: { [ACTIVE_LABEL]: labelId(active), [AWAITING_PICK_LABEL]: labelId(awaitingPick) },
		forkAuthorAccess: snapshot.crossRepository ? await forkAuthorAccess(github, pr, login(row.author)) : null,
	};
}

/** Each of `pulls` and its hold labels, in order, batched as {@link eachPull} reads them. */
export async function readSnapshots(github: GitHubReader, pulls: PullRequest[]): Promise<Snapshot[]> {
	const rows = await eachPull(github, pulls, { operation: "HoldOwnerships", select: () => FIELDS });
	for (const [index, row] of rows.entries()) await readHoldEvents(github, pulls[index]!, row);
	return rows.map(snapshotOf);
}

/** Read hold ownership directly from a PR node selected with {@link HOLD_FIELDS}. */
export async function readHoldFromNode(github: GitHubReader, pr: PullRequest, row: ObjectValue): Promise<HoldReport> {
	await readHoldEvents(github, pr, row);
	const labels = array(object(row.labels).nodes).map((label) => string(label.name));
	const events = labelEvents(row);
	const state = string(row.state);
	const holds =
		state !== "OPEN"
			? []
			: labels.filter(isHoldLabel).map((label): HoldFact => {
					const event = latestHold(events, label);
					return {
						label,
						token: event?.id ?? null,
						takenAt: event ? new Date(event.time).toISOString() : null,
						age: event ? ago(github.deps.now(), event.time) : null,
						eventUrl: null,
					};
				});
	if (state === "OPEN" && holds.some((hold) => hold.token !== null)) {
		// REST publishes event URLs and the same node IDs the ownership tokens use.
		for (const event of await github.all(`${repositoryPath(pr)}/issues/${pr.number}/events?per_page=100`)) {
			const hold = holds.find((candidate) => candidate.token === event.node_id);
			if (hold && event.event === "labeled" && object(event.label).name === hold.label)
				hold.eventUrl = string(event.url);
		}
	}
	const starter =
		state === "OPEN" && row.isDraft === true && !handedBack(typeof row.body === "string" ? row.body : "")
			? {
					lastActive: string(row.updatedAt),
					age: ago(github.deps.now(), Date.parse(string(row.updatedAt))),
					url: string(row.url),
				}
			: null;
	return {
		head: string(row.headRefOid),
		awaitingPick: labels.includes(AWAITING_PICK_LABEL),
		holds,
		starter,
		held: heldPull(row),
	};
}

/**
 * Read `row`'s label events, selected with {@link HOLD_FIELDS}, back to the one that added each hold label it carries,
 * so later labels never hide a hold's taking.
 */
export async function readHoldEvents(github: GitHubReader, pr: PullRequest, row: ObjectValue): Promise<void> {
	const held = array(object(row.labels).nodes)
		.map(({ name }) => string(name))
		.filter(isHoldLabel);
	await readBack(github, pr, row, "timelineItems", labelEventsPage, (events) =>
		held.every((name) => events.some((event) => event.label != null && object(event.label).name === name)),
	);
}

function snapshotOf(row: ObjectValue): Snapshot {
	const labels = array(object(row.labels).nodes).map((label) => string(label.name));
	return {
		id: string(row.id),
		url: string(row.url),
		state: string(row.state) as Snapshot["state"],
		draft: row.isDraft === true,
		title: string(row.title),
		body: typeof row.body === "string" ? row.body : "",
		updatedAt: string(row.updatedAt),
		base: string(row.baseRefName),
		baseSha: string(row.baseRefOid),
		branch: string(row.headRefName),
		head: string(row.headRefOid),
		mergeState: string(row.mergeStateStatus),
		reviewDecision: row.reviewDecision == null ? null : string(row.reviewDecision).toLowerCase(),
		unapproved: lacksApproval(row.reviewDecision),
		queue: row.isMergeQueueEnabled === true,
		queued: row.isInMergeQueue === true,
		queueState: row.mergeQueueEntry == null ? null : string(object(row.mergeQueueEntry).state),
		autoMerge: row.autoMergeRequest != null,
		crossRepository: row.isCrossRepository === true,
		bot: row.author != null && object(row.author).__typename === "Bot",
		headRepository: row.headRepository == null ? null : string(object(row.headRepository).nameWithOwner),
		labels: labels.filter(isHoldLabel),
		awaitingPick: labels.includes(AWAITING_PICK_LABEL),
		events: labelEvents(row),
		held: heldPull(row),
	};
}

/** The hold on a PR node selected with {@link HOLD_FIELDS}: its label's latest addition, else its starter's claim. */
export function heldPull(row: ObjectValue): HeldPull | null {
	const pull = { repositoryId: Number(object(row.baseRepository).databaseId), number: Number(row.number) };
	const label = array(object(row.labels).nodes)
		.map(({ name }) => string(name))
		.find(isHoldLabel);
	if (label !== undefined) {
		const added = array(object(row.timelineItems).nodes)
			.filter((each) => each.label != null && object(each.label).name === label)
			.at(-1);
		if (added === undefined) return null;
		return { ...pull, key: string(added.id), login: login(added.actor) };
	}
	if (row.isDraft !== true || handedBack(typeof row.body === "string" ? row.body : "")) return null;
	const [first] = array(object(row.claim).nodes);
	if (first === undefined) return null;
	return { ...pull, key: string(object(first.commit).oid), login: login(row.author) };
}

const login = (actor: unknown) => (actor == null ? null : string(object(actor).login));

export interface HoldState extends Pick<Status, "holder"> {
	abandoned: boolean;
}

/** The recorded owner and whether their session is proven ended, in PR order. */
export async function holdStates(holds: (HeldPull | null)[], ends: HoldEnds | undefined): Promise<HoldState[]> {
	const held = holds.filter((hold) => hold !== null);
	const found = ends && held.length ? await ends(held) : [];
	let index = 0;
	return holds.map((hold) => {
		if (!hold) return { abandoned: false };
		const result = found[index++];
		if (result && "ended" in result) return { abandoned: true };
		return { abandoned: false, holder: { owner: hold.login, session: result?.session ?? null } };
	});
}

/** Whether a PR is an open draft its starter still holds: one not handed back with `## Waiting`. */
export function starterHeld(snapshot: Snapshot): boolean {
	return snapshot.state === "OPEN" && snapshot.draft && !handedBack(snapshot.body);
}

/** The label events of a PR node selected with {@link LABEL_EVENTS}, oldest first. */
export function labelEvents(row: ObjectValue): LabelEvent[] {
	return array(object(row.timelineItems).nodes).map(event);
}

function event(row: ObjectValue): LabelEvent {
	const labeled = row.__typename === "LabeledEvent";
	return {
		id: string(row.id),
		time: Date.parse(string(row.createdAt)),
		label: labeled ? string(object(row.label).name) : null,
	};
}

/** How long ago `time` was, roughly: just now, minutes, hours, then days. */
export function ago(now: number, time: number): string {
	const minutes = Math.max(0, Math.round((now - time) / 60_000));
	if (minutes === 0) return "just now";
	const [count, unit] =
		minutes < 60
			? [minutes, "minute"]
			: minutes < 48 * 60
				? [Math.round(minutes / 60), "hour"]
				: [Math.round(minutes / 1440), "day"];
	return `${count} ${unit}${count === 1 ? "" : "s"} ago`;
}
