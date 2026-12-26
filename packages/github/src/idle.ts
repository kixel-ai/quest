// When work last happened on an open PR, read from its own GraphQL node so it costs no request.
import { isHoldLabel } from "@kixel-ai/quest-core/hold";
import { array, type ObjectValue, object, string } from "./client";
import { REVIEW_CONTEXT } from "./review-trust";

/** The `PullRequest` commit fields {@link idleSince} reads inside `commits(last: 1) { nodes { commit { ... } } }`. */
export const IDLE_COMMIT = `committedDate status { context(name: "${REVIEW_CONTEXT}") { createdAt } }`;

/** The `PullRequest` timeline and timestamp fields {@link idleSince} reads without duplicating `commits(last: 1)`. */
export const IDLE_WORK = `createdAt updatedAt
work: timelineItems(last: 100, itemTypes: [ISSUE_COMMENT, PULL_REQUEST_REVIEW, LABELED_EVENT, UNLABELED_EVENT, HEAD_REF_FORCE_PUSHED_EVENT]) {
	nodes {
		__typename
		... on IssueComment { createdAt authorAssociation author { __typename } }
		... on PullRequestReview { submittedAt authorAssociation author { __typename } }
		... on LabeledEvent { createdAt label { name } }
		... on UnlabeledEvent { createdAt label { name } }
		... on HeadRefForcePushedEvent { createdAt }
	}
}`;

/** When a timeline event was work: a hold change, a force push, or a person with a role in the repository posting. */
function workedAt(event: ObjectValue): unknown {
	switch (event.__typename) {
		case "LabeledEvent":
		case "UnlabeledEvent":
			return isHoldLabel(string(object(event.label).name)) ? event.createdAt : null;
		case "HeadRefForcePushedEvent":
			return event.createdAt;
		default: {
			// The association stands in for write access, which only a lookup per author would confirm.
			const person = event.author != null && object(event.author).__typename === "User";
			if (!person || !["OWNER", "MEMBER", "COLLABORATOR"].includes(String(event.authorAssociation))) return null;
			// A review reply is a review of its own; an unsubmitted one has no time.
			return event.__typename === "PullRequestReview" ? event.submittedAt : event.createdAt;
		}
	}
}

/** When each piece of work GitHub dated itself happened on `pull`: {@link idleSince}'s, but for its opening and commits. */
function datedWork(pull: ObjectValue): string[] {
	const commit = object(object(array(object(pull.commits).nodes).at(-1)).commit);
	const review = commit.status == null ? null : object(commit.status).context;
	return [review == null ? null : object(review).createdAt, ...array(object(pull.work).nodes).map(workedAt)]
		.filter((at) => at != null)
		.map((at) => string(at, "pull request activity time"));
}

/**
 * Whether work happened on `pull` after `time`, by the times GitHub assigns alone: a commit's date is its author's to
 * set, so a push counts here only once it is reviewed or forced.
 */
export function workedSince(pull: ObjectValue, time: number): boolean {
	return datedWork(pull).some((at) => Date.parse(at) > time);
}

/**
 * When work last happened on `pull`, selected with {@link IDLE_WORK} and {@link IDLE_COMMIT}: its opening, latest
 * push, hold change, `quest review` status on the head, or comment or review by a person with a role in the
 * repository. GitHub does not say when a commit was pushed, so its commit date stands in, capped at the PR's last
 * update since its author sets it.
 */
export function idleSince(pull: ObjectValue): string {
	const updated = string(pull.updatedAt);
	const commit = object(object(array(object(pull.commits).nodes).at(-1)).commit);
	const committed = string(commit.committedDate);
	return [
		string(pull.createdAt),
		Date.parse(committed) > Date.parse(updated) ? updated : committed,
		...datedWork(pull),
	].reduce((latest, at) => (Date.parse(at) > Date.parse(latest) ? at : latest));
}
