// Every open PR's changed files and triage state, as GitHub lists them: what `gh pr list --json files` gives, without
// its cap, in one paginated sweep.
import {
	type PullFiles,
	type PullTriage,
	type Repository,
	afkUnsure,
	handedBack,
	isHoldLabel,
} from "@kixel-ai/quest-core";
import { type GitHubReader, type ObjectValue, array, object, repositoryPath, string } from "./client";
import { history, recursiveTree } from "./history";
import { login } from "./online-review";
import { REVIEW_CONTEXT } from "./review-trust";

/** The most files GitHub's REST API lists for a PR. */
const REST_LIMIT = 3000;

const FIELDS = `number url changedFiles isDraft baseRefName baseRefOid headRefName headRefOid updatedAt mergeable body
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
files(first: 100) { pageInfo { hasNextPage } nodes { path } }`;

const SNAPSHOT = `query PullSnapshot($owner: String!, $repo: String!, $number: Int!) {
	repository(owner: $owner, name: $repo) {
		pullRequest(number: $number) { ${FIELDS} }
	}
}`;

const OPEN = `query OpenFiles($owner: String!, $repo: String!, $after: String) {
	repository(owner: $owner, name: $repo) {
		pullRequests(states: OPEN, first: 50, after: $after) {
			pageInfo { hasNextPage endCursor }
			nodes {
				${FIELDS}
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

// Bound work per capped PR even when many paths share the same tree object.
const MAX_TREES = 1000;
const MAX_DEPTH = 100;
const MAX_PATHS = 100_000;

async function diff(
	github: GitHubReader,
	repository: Repository,
	state: PullTriage,
	baseSha: string,
): Promise<string[]> {
	const reader = history(github, { ...repository, base: state.base, baseSha });
	const head = state.headSha;
	const merge = await reader.mergeBase(baseSha, head);
	if (merge === null) throw new Error("cannot determine a unique merge base");
	if (merge === head) return [];
	const paths: string[] = [];
	let reads = 0;
	function add(path: string) {
		if (paths.length >= MAX_PATHS) throw new Error("too many changed paths");
		paths.push(path);
	}
	function budget() {
		if (++reads > MAX_TREES) throw new Error("too many Git tree reads");
	}
	async function walk(prefix: string, depth: number, before: string | undefined, after: string | undefined) {
		if (before === after) return;
		if (depth > MAX_DEPTH) throw new Error("Git tree exceeds maximum depth");
		// A complete pair costs two reads even for a repo-wide edit. Discard truncated
		// listings and compare direct children, pruning identical subtrees by OID.
		async function read(oid: string | undefined, recursive: boolean) {
			if (oid === undefined) return;
			budget();
			return recursive ? recursiveTree(github, repository, oid) : reader.tree(oid);
		}
		let left = await read(before, true);
		let right = left === null ? null : await read(after, true);
		const flat = left !== null && right !== null;
		if (!flat) {
			left = await read(before, false);
			right = await read(after, false);
		}
		for (const name of new Set([...(left?.keys() ?? []), ...(right?.keys() ?? [])])) {
			const a = left?.get(name);
			const b = right?.get(name);
			if (a?.oid === b?.oid && a?.mode === b?.mode && a?.type === b?.type) continue;
			if (flat && depth + name.split("/").length - 1 > MAX_DEPTH)
				throw new Error("Git tree exceeds maximum depth");
			const path = prefix + name;
			if ((a && a.type !== "tree") || (b && b.type !== "tree")) add(path);
			if (!flat && (a?.type === "tree" || b?.type === "tree"))
				await walk(
					`${path}/`,
					depth + 1,
					a?.type === "tree" ? a.oid : undefined,
					b?.type === "tree" ? b.oid : undefined,
				);
		}
	}
	await walk("", 0, (await reader.commit(merge)).tree, (await reader.commit(head)).tree);
	return paths;
}

async function pullFiles(
	github: GitHubReader,
	repository: Repository,
	node: ObjectValue,
	number: number,
): Promise<PullFiles> {
	for (let attempt = 0; ; attempt++) {
		const files = object(node.files);
		const state = triage(node);
		const pull = { number, url: string(node.url), ...state };
		const capped = Number(node.changedFiles) >= REST_LIMIT;
		if (!capped && object(files.pageInfo).hasNextPage !== true)
			return { ...pull, files: array(files.nodes).map((file) => string(file.path)) };
		const baseSha = string(node.baseRefOid);
		// Skip 30 discarded pages for known large PRs. REST can still hit the cap if the count lags.
		const rest = capped
			? null
			: await github.all(`${repositoryPath(repository)}/pulls/${number}/files?per_page=100`);
		const changed =
			rest === null || rest.length >= REST_LIMIT
				? await diff(github, repository, state, baseSha)
				: rest.map((row) => string(row.filename));
		const live = await github.graphql(SNAPSHOT, { owner: repository.owner, repo: repository.repo, number });
		node = object(object(live.repository).pullRequest);
		if (node.headRefOid === state.headSha && node.baseRefOid === baseSha) return { ...pull, files: changed };
		if (attempt > 0) throw new Error("changed while listing files");
	}
}

/** Every open PR in `repository` with its triage state and changed files. */
export async function openPullFiles(github: GitHubReader, repository: Repository): Promise<PullFiles[]> {
	const pulls: PullFiles[] = [];
	for (let after: string | null = null, more = true; more;) {
		const data = await github.graphql(OPEN, { owner: repository.owner, repo: repository.repo, after });
		if (data.repository === null)
			throw new Error(`cannot read ${repository.owner}/${repository.repo}; check the repository and token`);
		const list = object(object(data.repository).pullRequests);
		for (const node of array(list.nodes)) {
			const number = Number(node.number);
			try {
				pulls.push(await pullFiles(github, repository, node, number));
			} catch (cause) {
				throw new Error(`PR #${number} ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
			}
		}
		const info = object(list.pageInfo);
		more = info.hasNextPage === true;
		after = more ? string(info.endCursor) : null;
	}
	return pulls.sort((a, b) => a.number - b.number);
}
