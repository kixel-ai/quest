// Every open PR's changed files and triage state, as GitHub lists them: what `gh pr list --json files` gives, without
// its cap, in one paginated sweep.
import { type PullFiles, type PullTriage, type Repository, afkUnsure, handedBack, isHoldLabel } from "../core";
import { type GitHubReader, type ObjectValue, array, object, repositoryPath, string } from "./client";
import { login } from "./online-review";
import { REVIEW_CONTEXT } from "./review-trust";

/** The most files GitHub's REST API lists for a PR. */
const REST_LIMIT = 3000;

/** An open PR with its triage state and the files it changes. */
interface OpenFiles extends Required<PullFiles> {
	/** The list may be cut: GitHub lists no more files than its cap, and this PR reaches it. */
	cut: boolean;
}

const OPEN = `query OpenFiles($owner: String!, $repo: String!, $after: String) {
	repository(owner: $owner, name: $repo) {
		pullRequests(states: OPEN, first: 50, after: $after) {
			pageInfo { hasNextPage endCursor }
			nodes {
				number url isDraft baseRefName headRefName headRefOid updatedAt mergeable body
				author { __typename login }
				labels(first: 100) { nodes { name } }
				timelineItems(last: 100, itemTypes: [LABELED_EVENT]) {
					nodes { ... on LabeledEvent { createdAt label { name } } }
				}
				autoMergeRequest { enabledAt }
				mergeQueueEntry { id }
				commits(last: 1) {
					nodes { commit { oid status { context(name: "${REVIEW_CONTEXT}") { state description } } } }
				}
				files(first: 100) { pageInfo { hasNextPage } nodes { path } }
			}
		}
	}
}`;

/** The triage state of one `OPEN` node. */
function triage(node: ObjectValue): PullTriage {
	const headSha = string(node.headRefOid);
	const hold =
		array(object(node.labels).nodes)
			.map((label) => string(label.name))
			.find(isHoldLabel) ?? null;
	// The latest addition of the label; none when it fell outside the events read, so a stale hold is never hidden.
	const added = array(object(node.timelineItems).nodes)
		.filter((event) => event.label != null && object(event.label).name === hold)
		.at(-1);
	const commit = array(object(node.commits).nodes).map((each) => object(each.commit))[0];
	// The head's own status only: one on an earlier commit says nothing about it.
	const context =
		commit !== undefined && string(commit.oid) === headSha && commit.status != null
			? object(commit.status).context
			: null;
	const status = context == null ? null : object(context);
	const body = typeof node.body === "string" ? node.body : "";
	return {
		draft: node.isDraft === true,
		base: string(node.baseRefName),
		headRef: string(node.headRefName),
		headSha,
		author: login(node.author),
		updatedAt: string(node.updatedAt),
		mergeable: string(node.mergeable).toLowerCase(),
		handedBack: handedBack(body),
		afkUnsure: afkUnsure(body),
		hold,
		holdTakenAt: hold !== null && added !== undefined ? string(added.createdAt) : null,
		autoMerge: node.autoMergeRequest != null,
		inMergeQueue: node.mergeQueueEntry != null,
		reviewStatus:
			status === null
				? null
				: {
						state: string(status.state).toLowerCase(),
						description: typeof status.description === "string" ? status.description : null,
					},
	};
}

/** Every open PR in `repository` with its triage state and changed files. */
async function openFiles(github: GitHubReader, repository: Repository): Promise<OpenFiles[]> {
	const pulls: OpenFiles[] = [];
	for (let after: string | null = null, more = true; more;) {
		const data = await github.graphql(OPEN, { owner: repository.owner, repo: repository.repo, after });
		if (data.repository === null)
			throw new Error(`cannot read ${repository.owner}/${repository.repo}; check the repository and token`);
		const list = object(object(data.repository).pullRequests);
		for (const node of array(list.nodes)) {
			const files = object(node.files);
			const number = Number(node.number);
			// GraphQL lists at most 100 files; REST lists up to 3,000, and a PR it fills to that may have more.
			const rest =
				object(files.pageInfo).hasNextPage === true
					? await github.all(`${repositoryPath(repository)}/pulls/${number}/files?per_page=100`)
					: null;
			const changed =
				rest?.map((row) => string(row.filename)) ?? array(files.nodes).map((file) => string(file.path));
			pulls.push({
				number,
				url: string(node.url),
				...triage(node),
				files: changed,
				cut: rest !== null && rest.length >= REST_LIMIT,
			});
		}
		const info = object(list.pageInfo);
		more = info.hasNextPage === true;
		after = more ? string(info.endCursor) : null;
	}
	return pulls;
}

/** `openFiles` by number. */
export async function openPullFiles(github: GitHubReader, repository: Repository): Promise<PullFiles[]> {
	const pulls = await openFiles(github, repository);
	// Fail loud: a cut list would hide a PR touching a path.
	const cut = pulls.find((pull) => pull.cut);
	if (cut) throw new Error(`PR #${cut.number} changes at least ${REST_LIMIT} files, more than GitHub lists`);
	return pulls.sort((a, b) => a.number - b.number).map(({ cut: _, ...pull }) => pull);
}
