// The open issues labeled `quest`, and what became of the PRs they link, as `quest check --issues` reads them to name
// those no quest tracks. The links are evidence for triage, never proof that an issue is done.

import type { Repository } from "@kixel-ai/quest-core/forge";
import { pages } from "./claims";
import { array, type GitHubReader, type ObjectValue, object, string } from "./client";

/** One thing an issue's timeline shows; `unverified` is a link that cannot be read, or no link at all. */
export interface IssueLink {
	kind: "pr-merged" | "pr-closed" | "pr-open" | "reopened" | "transferred" | "unverified";
	/** The PR's URL, the event's time, the repository it came from, or why nothing was verified. */
	detail: string;
}

/** An open issue labeled `quest`. */
export interface QuestIssue {
	number: number;
	url: string;
	title: string;
	/** What it links, oldest first; never empty. */
	links: IssueLink[];
}

const PULL = "__typename ... on PullRequest { url state }";
const QUERY = `query QuestIssues($owner: String!, $repo: String!, $after: String) {
	repository(owner: $owner, name: $repo) {
		issues(states: OPEN, labels: ["quest"], first: 50, after: $after) {
			pageInfo { hasNextPage endCursor }
			nodes {
				number url title
				timelineItems(last: 100, itemTypes: [CROSS_REFERENCED_EVENT, CONNECTED_EVENT, CLOSED_EVENT, REOPENED_EVENT, TRANSFERRED_EVENT]) {
					pageInfo { hasPreviousPage }
					nodes {
						__typename
						... on CrossReferencedEvent { source { ${PULL} } }
						... on ConnectedEvent { subject { ${PULL} } }
						... on ClosedEvent { closer { ${PULL} } }
						... on ReopenedEvent { createdAt }
						... on TransferredEvent { fromRepository { nameWithOwner } }
					}
				}
			}
		}
	}
}`;

/** Every open issue in `repository` labeled `quest`, by number. */
export async function questIssues(github: GitHubReader, { owner, repo }: Repository): Promise<QuestIssue[]> {
	const found: QuestIssue[] = [];
	for await (const row of pages(async (after) => {
		const data = await github.graphql(QUERY, { owner, repo, after });
		return object(data.repository).issues;
	})) {
		const timeline = object(row.timelineItems);
		const links = new Map<string, IssueLink>();
		const add = (link: IssueLink) => links.set(`${link.kind} ${link.detail}`, link);
		if (object(timeline.pageInfo).hasPreviousPage === true)
			add({ kind: "unverified", detail: "GitHub lists only its last 100 links" });
		for (const event of array(timeline.nodes)) {
			const link = eventLink(event);
			if (link !== null) add(link);
		}
		if (links.size === 0) add({ kind: "unverified", detail: "it links no PR" });
		found.push({
			number: Number(row.number),
			url: string(row.url),
			title: string(row.title),
			links: [...links.values()],
		});
	}
	return found.sort((a, b) => a.number - b.number);
}

function eventLink(event: ObjectValue): IssueLink | null {
	switch (event.__typename) {
		case "ReopenedEvent":
			return { kind: "reopened", detail: string(event.createdAt) };
		case "TransferredEvent": {
			const from = event.fromRepository;
			return {
				kind: "transferred",
				detail: from == null ? "from a repository GitHub does not show" : `from ${string(object(from).nameWithOwner)}`,
			};
		}
		case "ClosedEvent":
			// A person's close names no closer.
			return event.closer == null ? null : pullLink(object(event.closer));
		default: {
			const source = event.source ?? event.subject;
			return source == null
				? { kind: "unverified", detail: "it has a link GitHub does not show" }
				: pullLink(object(source));
		}
	}
}

/** The state of a linked PR, or null for a linked issue or commit. */
function pullLink(node: ObjectValue): IssueLink | null {
	if (node.__typename !== "PullRequest") return null;
	const kind = node.state === "MERGED" ? "pr-merged" : node.state === "OPEN" ? "pr-open" : "pr-closed";
	return { kind, detail: string(node.url) };
}
