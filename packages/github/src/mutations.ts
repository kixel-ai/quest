// Writes and how to tell if GitHub acted on a request whose reply was lost.
import { type LandingReceipt, type Method, Refusal } from "@kixel-ai/quest-core/forge";
import { enabledHead } from "./activity";
import {
	CLOCK_SKEW,
	type GitHubDependencies,
	GitHubReader,
	mutates,
	type Repeat,
	type RepositoryReader,
	type RequestOptions,
	reading,
} from "./http";
import { manualPicked, pinned } from "./land-markers";
import { array, type ObjectValue, object, string } from "./response";
import { manualPicker } from "./signal-gates";

/** A client that reads and writes on the caller's own credential. */
export class GitHub extends GitHubReader {
	private readonly onLandingAttempt?: RequestOptions["onAttempt"];

	constructor(
		deps: GitHubDependencies,
		deadline = Infinity,
		private readonly retryMutations = true,
	) {
		super(reading(deps), deadline);
		this.onLandingAttempt = deps.onLandingAttempt?.bind(deps);
	}

	/** A request of any method, with {@link GitHubReader.send}'s retries. */
	override request(path: string, options: RequestOptions = {}): Promise<Response> {
		return this.send(path, options, (url, started) => this.repeatable(url, options, started));
	}

	/**
	 * How a request may repeat after a 5xx or a dropped connection. A GET reads and a PUT, PATCH, or
	 * DELETE sets state, so each repeats; so does adding labels. A merge is confirmed first by its
	 * pinned head, and a POST that creates something by what it created: a comment by its body, among
	 * those not already there before it, a pull request by its branch. Any other POST never repeats.
	 */
	private async repeatable(url: URL, options: RequestOptions, started: number): Promise<Repeat> {
		const method = options.method ?? (options.body === undefined ? "GET" : "POST");
		const body = typeof options.body === "object" && options.body !== null ? (options.body as ObjectValue) : {};
		const merge = /^(\/repos\/[^/]+\/[^/]+\/pulls\/\d+)\/merge$/.exec(url.pathname);
		if (method === "PUT" && merge) {
			return async () => {
				const pull = object(await (await this.request(merge[1])).json(), merge[1]);
				// Merged at another head is not this merge; repeating it gets GitHub's refusal for the caller.
				if (pull.merged !== true || typeof pull.merge_commit_sha !== "string") return;
				if (body.sha !== undefined && object(pull.head, `${merge[1]} head`).sha !== body.sha) return;
				return Response.json({
					merged: true,
					sha: pull.merge_commit_sha,
					message: "Pull Request successfully merged",
				});
			};
		}
		if (method !== "POST") return true;
		const issue = /^\/repos\/[^/]+\/[^/]+\/issues\/\d+\/(labels|comments)$/.exec(url.pathname);
		if (issue?.[1] === "labels") return true;
		if (issue?.[1] === "comments" && typeof body.body === "string") {
			const since = new Date(started - CLOCK_SKEW).toISOString();
			const identical = async () =>
				(await this.all(`${url.pathname}?since=${since}&per_page=100`)).filter((comment) => comment.body === body.body);
			// An identical comment already there, such as one from a requeued PR's earlier ejection, is not this one.
			const earlier = new Set((await identical()).map((comment) => comment.id));
			return async () => {
				const found = (await identical()).find((comment) => !earlier.has(comment.id));
				return found && Response.json(found, { status: 201 });
			};
		}
		const pulls = /^\/repos\/([^/]+)\/[^/]+\/pulls$/.exec(url.pathname);
		if (pulls && typeof body.head === "string") {
			const head = body.head.includes(":") ? body.head : `${pulls[1]}:${body.head}`;
			return async (started) => {
				const open = await this.list(`${url.pathname}?state=open&head=${encodeURIComponent(head)}&per_page=100`);
				const found = open.rows.find(
					(pull) => typeof pull.created_at === "string" && Date.parse(pull.created_at) >= started - CLOCK_SKEW,
				);
				return found && Response.json(found, { status: 201 });
			};
		}
		return false;
	}

	/**
	 * Run a GraphQL query, or a mutation: it repeats only once its effect is confirmed missing, and one
	 * confirmed to have taken effect returns the payload its caller needs.
	 */
	override async graphql(
		query: string,
		variables: ObjectValue,
		resend?: RequestOptions["resend"],
	): Promise<ObjectValue> {
		return this.operate(query, variables, await this.mutationRepeat(query, variables), resend);
	}

	/** Verify any existing auto-merge request, then report the pinned landing outcome. */
	async land(
		{ id, head, beforeMutation, ...pick }: LandingMutation,
		reader: GitHubReader = this,
		repositoryReader: RepositoryReader = async () => reader,
	): Promise<LandingReceipt> {
		const action = pick.action;
		const { mutation, query, fields } = LAND_MUTATIONS[action];
		const body = action === "arm" ? pick.body : undefined;
		const pull = object((await reader.graphql(LANDING_STATE, { id })).node, `pull request ${id}`);
		if (pull.headRefOid !== head)
			throw new Refusal(`GitHub pull request head moved to ${string(pull.headRefOid, "headRefOid")}`);
		if (pull.merged === true) return { head, outcome: "merged" };
		if (action !== "merge" && pull.mergeQueueEntry != null) return { head, outcome: "queued" };
		if (pull.autoMergeRequest != null) {
			// GitHub can return the current head alongside a request that survived a writer's push.
			const headRepository = pull.headRepository == null ? null : string(object(pull.headRepository).nameWithOwner);
			const slash = headRepository?.indexOf("/") ?? -1;
			const headReader =
				slash <= 0 || slash === headRepository!.length - 1
					? reader
					: await repositoryReader({ owner: headRepository!.slice(0, slash), repo: headRepository!.slice(slash + 1) });
			const armed = await enabledHead(headReader, pull, (warning) => this.deps.warn(warning));
			const hint = "disarm auto-merge and land it again";
			if (armed === null) throw new Refusal(`cannot verify which head has auto-merge enabled; ${hint}`);
			if (armed !== head) throw new Refusal(`auto-merge was enabled on ${armed}, but the pick is for ${head}; ${hint}`);
			const commitBody = object(pull.autoMergeRequest, "autoMergeRequest").commitBody;
			if (body !== undefined && (typeof commitBody !== "string" || pinned(commitBody) !== head))
				throw new Refusal(`the existing auto-merge request lacks the Quest queue pin for ${head}; ${hint}`);
			if (pick.action === "arm") {
				// A manual pick must be durable. Replace both unmarked and unverified requests.
				const verified = async () => {
					if (typeof commitBody !== "string" || !manualPicked(commitBody)) return false;
					const [owner, repo] = string(object(pull.repository).nameWithOwner).split("/");
					return manualPicker(reader, { owner: owner!, repo: repo! }, object(pull.autoMergeRequest).enabledBy);
				};
				if (body === undefined || !manualPicked(body) || (await verified())) {
					if (!armedMethod(pull, pick))
						throw new Refusal(
							`auto-merge was enabled with ${String(object(pull.autoMergeRequest).mergeMethod)}, but the pick is for ${pick.method.toUpperCase()}; ${hint}`,
						);
					return { head, outcome: "armed" };
				}
				await this.graphql(
					"mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }",
					{ id },
				);
			}
		}
		const variables =
			action === "enqueue" ? { id, sha: head } : { id, sha: head, method: pick.method.toUpperCase(), body };
		const observe = (pull: ObjectValue) => landingOutcome(pull, head, pick);
		let confirmed: LandingReceipt["outcome"] | undefined;
		const repeat = this.confirmPull(
			id,
			fields,
			(pull) => {
				confirmed = observe(pull);
				return confirmed !== undefined;
			},
			undefined,
			reader,
		);
		beforeMutation?.();
		const data = await this.operate(
			query,
			variables,
			this.retryMutations ? repeat : false,
			undefined,
			this.onLandingAttempt,
		);
		const result = data[mutation];
		let outcome = confirmed;
		if (outcome === undefined && result != null) {
			const payload = object(result, mutation);
			if (action === "enqueue") {
				// A queue entry's headCommit is the synthetic merge-group commit.
				const pull =
					payload.mergeQueueEntry == null
						? null
						: object(payload.mergeQueueEntry, `${mutation} mergeQueueEntry`).pullRequest;
				if (pull != null && object(pull).headRefOid === head) outcome = "queued";
			} else if (payload.pullRequest != null) outcome = observe(object(payload.pullRequest));
		}
		if (outcome === undefined) throw new Error(`GitHub ${mutation} did not confirm landing head ${head}`);
		return { head, outcome };
	}

	/**
	 * Repeat queries and confirm known mutations before retrying. Never repeat an unknown mutation.
	 * One pinned to `expectedHeadOid` is confirmed only at that head; at any other, its repeat gets
	 * GitHub's refusal for the caller.
	 */
	private async mutationRepeat(query: string, variables: ObjectValue): Promise<Repeat> {
		if (!mutates(query)) return true;
		if (!this.retryMutations) return false;
		if (query === WRITE.createLabel) {
			return async () => {
				const data = await this.graphql(
					`query($repository: ID!, $name: String!) { node(id: $repository) { ... on Repository { label(name: $name) { id } } } }`,
					variables,
				);
				const label = object(data.node, "repository").label;
				if (label !== null) return Response.json({ data: { createLabel: { label } } });
			};
		}
		if (query === WRITE.addComment)
			return this.confirmComment("PullRequest", variables, (node) => ({ addComment: { commentEdge: { node } } }));
		if (query === WRITE.addPullRequestReviewThreadReply)
			return this.confirmComment("PullRequestReviewThread", variables, (comment) => ({
				addPullRequestReviewThreadReply: { comment },
			}));
		if (query === WRITE.resolveReviewThread) {
			const id = string(variables.id, "review thread ID");
			return async () => {
				const data = await this.graphql(
					"query($id: ID!) { node(id: $id) { ... on PullRequestReviewThread { isResolved } } }",
					{ id },
				);
				if (object(data.node, `review thread ${id}`).isResolved === true)
					return Response.json({ data: { resolveReviewThread: { thread: { id } } } });
			};
		}
		if (query === WRITE.dequeuePullRequest) {
			// A merge leaves the queue too, so it is no dequeue: the repeat gets GitHub's refusal.
			return this.confirmPull(
				string(variables.id, "pull request ID"),
				"merged mergeQueueEntry { state }",
				(pull) => pull.merged === false && pull.mergeQueueEntry === null,
			);
		}
		if (query === WRITE.addLabelsToLabelable || query === WRITE.removeLabelsFromLabelable) {
			const label = string(variables.label, "label ID");
			return this.confirmPull(
				string(variables.id, "labelable ID"),
				`labels(first:100){nodes{id} pageInfo{hasNextPage}} ${query === WRITE.addLabelsToLabelable ? LABEL_EVENTS : ""}`,
				(pull) => {
					const labels = object(pull.labels, "labels");
					const present = array(labels.nodes, "labels.nodes").some((node) => node.id === label);
					if (!present && object(labels.pageInfo, "labels.pageInfo").hasNextPage !== false)
						throw new Error("cannot confirm label change from a partial label list");
					return present === (query === WRITE.addLabelsToLabelable);
				},
				(pull) => (query === WRITE.addLabelsToLabelable ? { addLabelsToLabelable: { labelable: pull } } : {}),
			);
		}
		const call = /^\s*mutation\b[^{]*\{\s*(\w+)\s*\(\s*input:\s*\{\s*pullRequestId:\s*\$(\w+)\b/.exec(query);
		const effect = call && Object.hasOwn(PULL_MUTATIONS, call[1]) ? PULL_MUTATIONS[call[1]] : undefined;
		const id = call && variables[call[2]];
		if (!effect || typeof id !== "string") return false;
		const pinned = /\bexpectedHeadOid:\s*\$(\w+)\b/.exec(query);
		const head = pinned ? variables[pinned[1]] : undefined;
		return this.confirmPull(
			id,
			effect.fields,
			(pull) => (head === undefined || pull.headRefOid === head) && effect.landed(pull),
		);
	}

	/**
	 * Confirm a comment posted on `variables.id`, a node of `type`, by its body, and answer with the `payload` of the one
	 * found. It anchors the search before posting, so an older identical comment never confirms this write.
	 */
	private async confirmComment(
		type: "PullRequest" | "PullRequestReviewThread",
		variables: ObjectValue,
		payload: (comment: ObjectValue) => ObjectValue,
	): Promise<Repeat> {
		const id = string(variables.id, `${type} ID`);
		const before = await this.graphql(
			`query($id: ID!) { node(id: $id) { ... on ${type} { comments(last: 1) { pageInfo { endCursor } } } } }`,
			{ id },
		);
		const cursor = object(
			object(object(before.node, `${type} ${id}`).comments, "comments").pageInfo,
			"comments.pageInfo",
		).endCursor;
		return async () => {
			let after = cursor === null ? null : string(cursor, "comments.pageInfo.endCursor");
			for (;;) {
				const data = await this.graphql(
					`query($id: ID!, $after: String) { node(id: $id) { ... on ${type} {
						comments(first: 100, after: $after) { nodes { body url } pageInfo { hasNextPage endCursor } }
					} } }`,
					{ id, after },
				);
				const comments = object(object(data.node, `${type} ${id}`).comments, "comments");
				const found = array(comments.nodes, "comments.nodes").find((comment) => comment.body === variables.body);
				if (found) return Response.json({ data: payload(found) });
				const page = object(comments.pageInfo, "comments.pageInfo");
				if (page.hasNextPage === false) return;
				after = string(page.endCursor, "comments.pageInfo.endCursor");
			}
		};
	}

	private confirmPull(
		id: string,
		fields: string,
		landed: (pull: ObjectValue) => boolean,
		payload: (pull: ObjectValue) => ObjectValue = () => ({}),
		reader: GitHubReader = this,
	): Repeat {
		const read = `query($id: ID!) { node(id: $id) { ... on PullRequest { headRefOid ${fields} } } }`;
		return async () => {
			const pull = object((await reader.graphql(read, { id })).node, `pull request ${id}`);
			return landed(pull) ? Response.json({ data: payload(pull) }) : undefined;
		};
	}
}

/** The newest events that added a label to a `PullRequest`, oldest first, up to the cursor `before` places. */
export const labelEventsPage = (before = "") => `timelineItems(last: 100${before}, itemTypes: [LABELED_EVENT]) {
	pageInfo { hasPreviousPage startCursor }
	nodes { __typename ... on LabeledEvent { id createdAt label { name } actor { login } } }
}`;
export const LABEL_EVENTS = labelEventsPage();
/** Exact mutation documents whose variable and result shapes the retry checks rely on. */
export const WRITE = {
	createLabel: `mutation($repository: ID!, $name: String!) {
		createLabel(input: { repositoryId: $repository, name: $name, color: "5319E7" }) { label { id } }
	}`,
	addLabelsToLabelable: `mutation($id: ID!, $label: ID!) {
		addLabelsToLabelable(input: { labelableId: $id, labelIds: [$label] }) {
			labelable { ... on PullRequest { ${LABEL_EVENTS} } }
		}
	}`,
	removeLabelsFromLabelable: `mutation($id: ID!, $label: ID!) {
		removeLabelsFromLabelable(input: { labelableId: $id, labelIds: [$label] }) { clientMutationId }
	}`,
	addComment: `mutation($id: ID!, $body: String!) {
		addComment(input: { subjectId: $id, body: $body }) { commentEdge { node { url } } }
	}`,
	addPullRequestReviewThreadReply: `mutation($id: ID!, $body: String!) {
		addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $id, body: $body }) { comment { url } }
	}`,
	resolveReviewThread: `mutation($id: ID!) {
		resolveReviewThread(input: { threadId: $id }) { thread { id } }
	}`,
	dequeuePullRequest: `mutation($id: ID!) {
		dequeuePullRequest(input: { id: $id }) { clientMutationId }
	}`,
};

/** The head and method of a landing mutation, with a custom commit body for a Quest queue signal. */
type LandingMutation = { id: string; head: string; beforeMutation?: () => void } & LandingPick;

const QUEUE_ENTRY = "mergeQueueEntry { id }";
const ARMED_FIELDS = `merged ${QUEUE_ENTRY} autoMergeRequest { mergeMethod commitBody } isMergeQueueEnabled`;
const LANDING_STATE = `query LandingState($id: ID!) { node(id: $id) { ... on PullRequest {
	headRefOid headRefName headRepository { nameWithOwner }
	repository { nameWithOwner } merged ${QUEUE_ENTRY} autoMergeRequest { enabledAt mergeMethod commitBody enabledBy { __typename login } } isMergeQueueEnabled
} } }`;
const LAND_MUTATIONS = {
	enqueue: {
		mutation: "enqueuePullRequest",
		query: `mutation($id: ID!, $sha: GitObjectID!) {
			enqueuePullRequest(input: { pullRequestId: $id, expectedHeadOid: $sha }) {
				mergeQueueEntry { pullRequest { headRefOid } }
			}
		}`,
		fields: `merged ${QUEUE_ENTRY}`,
	},
	arm: {
		mutation: "enablePullRequestAutoMerge",
		query: `mutation($id: ID!, $sha: GitObjectID!, $method: PullRequestMergeMethod!, $body: String) {
			enablePullRequestAutoMerge(input: { pullRequestId: $id, expectedHeadOid: $sha, mergeMethod: $method, commitBody: $body }) {
				pullRequest { headRefOid ${ARMED_FIELDS} }
			}
		}`,
		fields: ARMED_FIELDS,
	},
	merge: {
		mutation: "mergePullRequest",
		query: `mutation($id: ID!, $sha: GitObjectID!, $method: PullRequestMergeMethod!) {
			mergePullRequest(input: { pullRequestId: $id, expectedHeadOid: $sha, mergeMethod: $method }) {
				pullRequest { headRefOid merged }
			}
		}`,
		fields: "merged",
	},
} as const;

/** What a {@link LandingMutation} does, apart from the pull request it names. */
type LandingPick =
	| { action: "enqueue" }
	| { action: "arm"; method: Method; body?: string }
	| { action: "merge"; method: Method };

/**
 * Whether `pull`'s auto-merge request lands with the method picked. A `quest land` pin only signals its queue, and a
 * merge queue sets the request's method itself when it merges, so there the method decides nothing.
 */
function armedMethod(pull: ObjectValue, pick: Extract<LandingPick, { action: "arm" }>): boolean {
	return (
		pick.body !== undefined ||
		pull.isMergeQueueEnabled === true ||
		object(pull.autoMergeRequest, "autoMergeRequest").mergeMethod === pick.method.toUpperCase()
	);
}

function landingOutcome(pull: ObjectValue, head: string, pick: LandingPick) {
	if (pull.headRefOid !== head) return;
	if (pull.merged === true) return "merged";
	if (pick.action !== "merge" && pull.mergeQueueEntry != null) return "queued";
	if (
		pick.action === "arm" &&
		pull.autoMergeRequest != null &&
		(pick.body === undefined || object(pull.autoMergeRequest).commitBody === pick.body) &&
		armedMethod(pull, pick)
	)
		return "armed";
}

/**
 * Pull request mutations whose effect can be read back: the fields that show it, and whether
 * they do. Each takes its pull request as `pullRequestId`.
 */
const PULL_MUTATIONS: Record<string, { fields: string; landed(pull: ObjectValue): boolean }> = {
	closePullRequest: { fields: "closed", landed: (pull) => pull.closed === true },
	mergePullRequest: { fields: "merged", landed: (pull) => pull.merged === true },
	enqueuePullRequest: {
		fields: "merged mergeQueueEntry { state }",
		landed: (pull) => pull.merged === true || pull.mergeQueueEntry != null,
	},
	enablePullRequestAutoMerge: {
		fields: "merged autoMergeRequest { enabledAt } mergeQueueEntry { state }",
		landed: (pull) => pull.merged === true || pull.autoMergeRequest != null || pull.mergeQueueEntry != null,
	},
	disablePullRequestAutoMerge: {
		fields: "autoMergeRequest { enabledAt }",
		landed: (pull) => pull.autoMergeRequest === null,
	},
	convertPullRequestToDraft: { fields: "isDraft", landed: (pull) => pull.isDraft === true },
	markPullRequestReadyForReview: { fields: "isDraft", landed: (pull) => pull.isDraft === false },
};
