// Every open PR's changed files and triage state, as GitHub lists them: what `gh pr list --json files` gives, without
// its cap, in one paginated sweep.

import type { FileChange, OpenPull, PullFiles, PullTriage, Repository } from "@kixel-ai/quest-core/forge";
import { type HoldEnds, isHoldLabel } from "@kixel-ai/quest-core/hold";
import {
	repoDecisionsChanged,
	repoDecisionsUnavailable,
	unreadableManifest,
} from "@kixel-ai/quest-core/manifest-decisions";
import { MANIFEST_FILE } from "@kixel-ai/quest-core/manifest-types";
import { afkUnsure, handBackWaits, handedBack } from "@kixel-ai/quest-core/pr-body";
import type { ChangedFile } from "@kixel-ai/quest-core/pr-policy";
import { type IdleFacts, idleReason } from "@kixel-ai/quest-core/pr-policy";
import { eachPull } from "./batch";
import {
	commitCheckContexts,
	contextOutcome,
	latestContexts,
	type Needs,
	ROLLUP_CONTEXT_FIELDS,
	reported,
	requiredContext,
} from "./checks";
import {
	array,
	ChangedWhileReading,
	type GitHubReader,
	link,
	type ObjectValue,
	object,
	repositoryPath,
	string,
} from "./client";
import { history, recursiveTree } from "./history";
import { HOLD_FIELDS, type HoldState, heldPull, holdStates, readHoldEvents } from "./hold";
import { IDLE_WORK, idleSince } from "./idle";
import { LAND_CHECK } from "./land";
import { login } from "./online-review";
import { REVIEW_CONTEXT } from "./review-trust";

/** The most files GitHub's REST API lists for a PR. */
const REST_LIMIT = 3000;

const FIELDS = `${HOLD_FIELDS}
url title changedFiles baseRefName baseRefOid headRefName headRefOid headRepository { nameWithOwner } createdAt updatedAt mergeable
autoMergeRequest { enabledAt }
mergeQueueEntry { id }
commits(last: 1) {
	nodes { commit { oid committedDate status { context(name: "${REVIEW_CONTEXT}") { state description createdAt } }
		statusCheckRollup { contexts(first: 100) { ${ROLLUP_CONTEXT_FIELDS()} } }
	} }
}
files(first: 100) { pageInfo { hasNextPage } nodes { path changeType } }
${IDLE_WORK}
baseRef {
	refUpdateRule { requiredStatusCheckContexts }
	rules(first: 100) { nodes { parameters {
		... on RequiredStatusChecksParameters { requiredStatusChecks { context integrationId } }
		... on WorkflowsParameters { workflows { path } }
	} } }
}`;

const SNAPSHOT = `query PullSnapshot($owner: String!, $repo: String!, $number: Int!) {
	repository(owner: $owner, name: $repo) {
		pullRequest(number: $number) { ${FIELDS} }
	}
}`;

// Twelve PRs per page keeps each page to one GraphQL point (1 + 12 * 8 = 97 connection requests).
const OPEN = `query OpenFiles($owner: String!, $repo: String!, $after: String) {
	repository(owner: $owner, name: $repo) {
		pullRequests(states: OPEN, first: 12, after: $after) {
			pageInfo { hasNextPage endCursor }
			nodes {
				${FIELDS}
			}
		}
	}
}`;

/**
 * The head's failed and running checks the base requires, without those nothing has reported yet. `isRequired` needs each PR's number, which a sweep does not
 * know yet, so the base's own rules say which checks are required.
 */
async function requiredChecks(
	github: GitHubReader,
	repository: Repository,
	node: ObjectValue,
	commit: ObjectValue,
): Promise<IdleFacts["checks"]> {
	if (node.baseRef == null || commit.statusCheckRollup == null) return { failing: [], pending: [] };
	const base = object(node.baseRef);
	const classic = base.refUpdateRule == null ? [] : object(base.refUpdateRule).requiredStatusCheckContexts;
	const required: Needs["checks"] = (Array.isArray(classic) ? classic : []).map((name) => ({
		name: String(name),
		app: null,
	}));
	const workflows: string[] = [];
	for (const rule of array(object(base.rules).nodes)) {
		const { requiredStatusChecks = [], workflows: files = [] } = object(rule.parameters ?? {});
		required.push(
			...array(requiredStatusChecks).map((check) => ({
				name: string(check.context),
				app: check.integrationId == null ? null : Number(check.integrationId),
			})),
		);
		workflows.push(...array(files).map((file) => string(file.path)));
	}
	const contexts = await commitCheckContexts(github, repository, string(commit.oid), commit.statusCheckRollup);
	const needs = { checks: required.filter(({ name }) => name !== LAND_CHECK), workflows };
	const counted = latestContexts(contexts).filter((context) => {
		if (context.state === "EXPECTED") return false;
		const entry = reported(context);
		// The sweep reads workflow paths from GraphQL, without resolving repository IDs.
		if (entry.workflow) entry.workflow = entry.workflow.slice(entry.workflow.indexOf(":") + 1);
		return requiredContext(entry, needs);
	});
	const of = (outcome: ReturnType<typeof contextOutcome>) =>
		counted
			.filter((context) => contextOutcome(context) === outcome)
			.map((context) => ({
				name: string(context.__typename === "CheckRun" ? context.name : context.context),
				required: true,
			}));
	return { failing: of("failing"), pending: of("pending") };
}

/** A change as GitHub names it, in GraphQL's `changeType` or REST's `status`. */
export function fileChange(name: unknown): FileChange {
	const kind = String(name).toLowerCase();
	if (kind === "added" || kind === "copied") return "added";
	if (kind === "removed" || kind === "deleted") return "removed";
	return kind === "renamed" ? "renamed" : "modified";
}

/** A REST file row as the landing policy reads it, including the added lines when GitHub returned a patch. */
export function changedFile(row: ObjectValue): ChangedFile {
	const patch = typeof row.patch === "string" ? row.patch : null;
	const lines = patch?.split("\n").filter((line) => line.startsWith("+"));
	return {
		path: string(row.filename),
		previous: typeof row.previous_filename === "string" ? row.previous_filename : null,
		change: fileChange(row.status),
		added: lines?.map((line) => line.slice(1)).join("\n") ?? (Number(row.additions) === 0 ? "" : null),
	};
}

/** `changes` as a PR's files and what it does to each. */
function changed(changes: [string, FileChange][]): Pick<PullFiles, "files" | "changes"> {
	return { files: changes.map(([path]) => path), changes: Object.fromEntries(changes) };
}

/** The triage state of one `OPEN` node. */
async function triage(
	github: GitHubReader,
	repository: Repository,
	node: ObjectValue,
	{ abandoned, holder }: HoldState,
): Promise<PullTriage> {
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
	const draft = node.isDraft === true;
	const back = handedBack(body);
	const autoMerge = node.autoMergeRequest != null;
	const inMergeQueue = node.mergeQueueEntry != null;
	const mergeable = string(node.mergeable).toLowerCase();
	return {
		draft,
		base: string(node.baseRefName),
		headRef: string(node.headRefName),
		headSha,
		author: login(node.author),
		updatedAt: string(node.updatedAt),
		idleSince: idleSince(node),
		idleReason: idleReason({
			holds: hold === null ? [] : [{ label: hold }],
			starterHold: draft && !back ? {} : null,
			abandoned,
			mergeQueue: node.mergeQueueEntry == null ? null : object(node.mergeQueueEntry),
			// This read does not say which head it was enabled on.
			autoMerge: autoMerge ? { head: null } : null,
			mergeable,
			head: headSha,
			checks:
				commit === undefined ? { failing: [], pending: [] } : await requiredChecks(github, repository, node, commit),
			waits: handBackWaits(body),
		}),
		mergeable,
		handedBack: back,
		afkUnsure: afkUnsure(body),
		hold,
		holdTakenAt: hold !== null && added !== undefined ? string(added.createdAt) : null,
		...(holder && { holder }),
		autoMerge,
		inMergeQueue,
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

class DiffLimitError extends Error {}

/** The unique merge base of a PR head and its target branch, or null when GitHub cannot establish one. */
export async function mergeBase(
	github: GitHubReader,
	repository: Repository,
	base: string,
	head: string,
): Promise<string | null> {
	return history(github, repository).mergeBase(base, head);
}

async function diff(
	github: GitHubReader,
	repository: Repository,
	head: string,
	baseSha: string,
): Promise<[string, FileChange][]> {
	const reader = history(github, repository);
	const merge = await reader.mergeBase(baseSha, head);
	if (merge === null) throw new DiffLimitError("cannot determine a unique merge base");
	if (merge === head) return [];
	const paths: [string, FileChange][] = [];
	let reads = 0;
	function add(path: string, change: FileChange) {
		if (paths.length >= MAX_PATHS) throw new DiffLimitError("too many changed paths");
		paths.push([path, change]);
	}
	function budget() {
		if (++reads > MAX_TREES) throw new DiffLimitError("too many Git tree reads");
	}
	async function walk(prefix: string, depth: number, before: string | undefined, after: string | undefined) {
		if (before === after) return;
		if (depth > MAX_DEPTH) throw new DiffLimitError("Git tree exceeds maximum depth");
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
				throw new DiffLimitError("Git tree exceeds maximum depth");
			const path = prefix + name;
			// A directory is no file itself, so one replacing a file removes it, and a file replacing one is added.
			const was = a !== undefined && a.type !== "tree";
			const is = b !== undefined && b.type !== "tree";
			if (was || is) add(path, !was ? "added" : !is ? "removed" : "modified");
			if (!flat && (a?.type === "tree" || b?.type === "tree"))
				await walk(
					`${path}/`,
					depth + 1,
					a?.type === "tree" ? a.oid : undefined,
					b?.type === "tree" ? b.oid : undefined,
				);
		}
	}
	await walk("", 0, await reader.root(merge), await reader.root(head));
	return paths;
}

/** A PR's triage state and changed files, and the snapshot of it they were read from: `node`, or a reread of it. */
async function pullFiles(
	github: GitHubReader,
	repository: Repository,
	node: ObjectValue,
	number: number,
	holding: HoldState,
	ends: HoldEnds | undefined,
): Promise<{ files: PullFiles; node: ObjectValue }> {
	for (let attempt = 0; ; attempt++) {
		const files = object(node.files);
		const state = await triage(github, repository, node, holding);
		const pull = { number, url: string(node.url), ...state };
		const capped = Number(node.changedFiles) >= REST_LIMIT;
		if (!capped && object(files.pageInfo).hasNextPage !== true)
			return {
				files: {
					...pull,
					...changed(array(files.nodes).map((file) => [string(file.path), fileChange(file.changeType)])),
				},
				node,
			};
		const baseSha = string(node.baseRefOid);
		// Skip 30 discarded pages for known large PRs. REST can still hit the cap if the count lags.
		const rest = capped ? null : await github.all(`${repositoryPath(repository)}/pulls/${number}/files?per_page=100`);
		const found: [string, FileChange][] =
			rest === null || rest.length >= REST_LIMIT
				? await diff(github, repository, state.headSha, baseSha)
				: rest.map((row) => [string(row.filename), fileChange(row.status)]);
		const live = await github.graphql(SNAPSHOT, { owner: repository.owner, repo: repository.repo, number });
		const reread = object(object(live.repository).pullRequest);
		if (reread.headRefOid === state.headSha && reread.baseRefOid === baseSha)
			return { files: { ...pull, ...changed(found) }, node };
		if (attempt > 0) throw new ChangedWhileReading("changed while listing files");
		node = reread;
		await readHoldEvents(github, { ...repository, number }, node);
		holding = (await holdStates([heldPull(node)], ends))[0]!;
	}
}

/** The most files GitHub's compare API lists. */
const COMPARE_LIMIT = 300;

/**
 * GitHub's rows for the files `sha` changes since its merge base with the branch `base`, or null for more than it lists.
 * It compares `sha` itself, since GitHub recomputes a PR's own file list only some time after a push.
 */
export async function headFiles(
	github: GitHubReader,
	repository: Repository,
	base: string,
	sha: string,
): Promise<ObjectValue[] | null> {
	const path = `${repositoryPath(repository)}/compare/${encodeURIComponent(base)}...${sha}`;
	const files = array(object(await (await github.request(path)).json()).files);
	return files.length >= COMPARE_LIMIT ? null : files;
}

/** Every changed path in a head, using Git trees when GitHub's compare endpoint hit its file limit. */
export async function headTreePaths(
	github: GitHubReader,
	repository: Repository,
	base: string,
	sha: string,
): Promise<string[] | null> {
	const files = await headFiles(github, repository, base, sha);
	let baseSha = base;
	if (files === null && !/^[a-f0-9]{40}$/i.test(base)) {
		const ref = object(
			await (
				await github.request(
					`${repositoryPath(repository)}/git/ref/heads/${base.split("/").map(encodeURIComponent).join("/")}`,
				)
			).json(),
		);
		baseSha = string(object(ref.object).sha);
	}
	return (await headChanges(github, repository, base, baseSha, sha, files))?.paths ?? null;
}

/**
 * Every path and file change `sha` makes since its merge base with `base`, both sides of a rename included in `paths`,
 * or null when past both GitHub's compare limit and the tree diff budget. `files` are the rows {@link headFiles} already
 * listed, null past its limit.
 */
export async function headChanges(
	github: GitHubReader,
	repository: Repository,
	base: string,
	baseSha: string,
	sha: string,
	files?: readonly ObjectValue[] | null,
): Promise<{ paths: string[]; changes: { path: string; previous: string | null; change: FileChange }[] } | null> {
	if (files === undefined) files = await headFiles(github, repository, base, sha);
	if (files !== null) {
		const changes = files.map((file) => ({
			path: string(file.filename),
			previous: typeof file.previous_filename === "string" ? file.previous_filename : null,
			change: fileChange(file.status),
		}));
		if (changes.some(({ change, previous }) => change === "renamed" && previous === null)) return null;
		return {
			paths: changes.flatMap(({ path, previous }) => (previous === null ? [path] : [path, previous])),
			changes,
		};
	}
	try {
		const entries = await diff(github, repository, sha, baseSha);
		return {
			paths: entries.map(([path]) => path),
			changes: entries.map(([path, change]) => ({ path, previous: null, change })),
		};
	} catch (error) {
		if (error instanceof DiffLimitError || (error instanceof Error && /no commit counts/.test(error.message)))
			return null;
		throw error;
	}
}

/** The most files one {@link fileTexts} query reads. */
const TEXT_CHUNK = 50;

/**
 * The text of each file in `paths` at `revision`, a commit or branch, by path; null for one that is not there. It fails
 * on a file GitHub cuts short or calls binary, whose text would mislead.
 */
export async function fileTexts(
	github: GitHubReader,
	{ owner, repo }: Repository,
	revision: string,
	paths: readonly string[],
): Promise<Map<string, string | null>> {
	const texts = new Map<string, string | null>();
	for (let at = 0; at < paths.length; at += TEXT_CHUNK) {
		const chunk = paths.slice(at, at + TEXT_CHUNK);
		const data = await github.graphql(
			`query FileTexts($owner: String!, $repo: String!, ${chunk.map((_, i) => `$f${i}: String!`).join(", ")}) {
	repository(owner: $owner, name: $repo) {
		${chunk.map((_, i) => `f${i}: object(expression: $f${i}) { ... on Blob { text isTruncated } }`).join("\n\t\t")}
	}
}`,
			{ owner, repo, ...Object.fromEntries(chunk.map((path, i) => [`f${i}`, `${revision}:${path}`])) },
		);
		const found = object(data.repository);
		for (const [i, path] of chunk.entries()) {
			const blob = found[`f${i}`] == null ? null : object(found[`f${i}`]);
			if (blob !== null && (typeof blob.text !== "string" || blob.isTruncated === true))
				throw new Error(`GitHub does not send ${path} at ${revision} as whole text`);
			texts.set(path, blob === null ? null : (blob.text as string));
		}
	}
	return texts;
}

const BASE_WORKFLOWS = `query BaseWorkflows($owner: String!, $repo: String!, $expression: String!) {
	repository(owner: $owner, name: $repo) {
		object(expression: $expression) {
			... on Tree {
				entries {
					name
					type
					object { ... on Blob { text isTruncated } }
				}
			}
		}
	}
}`;

const WORKFLOW_PATHS = `query WorkflowPaths($owner: String!, $repo: String!, $expression: String!) {
	repository(owner: $owner, name: $repo) {
		object(expression: $expression) {
			... on Tree {
				entries { name type }
			}
		}
	}
}`;

/**
 * Repository-relative paths of `.yml`/`.yaml` files under `.github/workflows` at `revision`.
 * Returns an empty set when the directory does not exist.
 */
export async function workflowPathsAt(
	github: GitHubReader,
	{ owner, repo }: Repository,
	revision: string,
): Promise<Set<string>> {
	const data = await github.graphql(WORKFLOW_PATHS, {
		owner,
		repo,
		expression: `${revision}:.github/workflows`,
	});
	const tree = data.repository == null ? null : object(data.repository).object;
	const paths = new Set<string>();
	if (tree == null) return paths;
	for (const entry of array(object(tree).entries ?? [])) {
		const name = typeof entry.name === "string" ? entry.name : "";
		if (entry.type === "blob" && /\.ya?ml$/i.test(name)) paths.add(`.github/workflows/${name}`);
	}
	return paths;
}

/**
 * Repository-relative paths of workflows GitHub Actions explicitly marks as not `active` (e.g. `disabled_manually`,
 * `disabled_inactivity`). Returns an empty set when the endpoint is unavailable (403/404) or omits workflows so an
 * incomplete listing never drops expected PR checks.
 */
export async function disabledWorkflowPaths(
	github: GitHubReader,
	repository: Repository,
): Promise<Set<string>> {
	const disabled = new Set<string>();
	let path: string | undefined = `${repositoryPath(repository)}/actions/workflows?per_page=100`;
	while (path) {
		const response = await github.request(path, { allow: [403, 404] });
		if (response.status === 403 || response.status === 404) return disabled;
		const body = object(await response.json());
		for (const row of array(body.workflows ?? [])) {
			const file = typeof row.path === "string" ? row.path : "";
			if (file !== "" && typeof row.state === "string" && row.state !== "" && row.state !== "active")
				disabled.add(file);
		}
		path = link(response, "next");
	}
	return disabled;
}

/**
 * Each `.yml`/`.yaml` workflow file under `.github/workflows` at `revision`, with its repository-relative path and text.
 * Returns `[]` when the directory does not exist, and skips truncated or non-text blobs.
 */
export async function baseWorkflows(
	github: GitHubReader,
	{ owner, repo }: Repository,
	revision: string,
): Promise<{ path: string; text: string }[]> {
	const data = await github.graphql(BASE_WORKFLOWS, {
		owner,
		repo,
		expression: `${revision}:.github/workflows`,
	});
	const tree = data.repository == null ? null : object(data.repository).object;
	if (tree == null) return [];
	const entries = array(object(tree).entries ?? []);
	const workflows: { path: string; text: string }[] = [];
	for (const entry of entries) {
		const name = typeof entry.name === "string" ? entry.name : "";
		if (entry.type !== "blob" || !/\.ya?ml$/i.test(name)) continue;
		const blob = entry.object == null ? null : object(entry.object);
		if (blob === null || typeof blob.text !== "string" || blob.isTruncated === true) continue;
		workflows.push({ path: `.github/workflows/${name}`, text: blob.text });
	}
	return workflows;
}

/** The PR's repository-decision change against its merge base, failing closed when GitHub cannot provide the manifest. */
export async function repoDecisionChange(
	github: GitHubReader,
	repository: Repository,
	base: string,
	head: string,
): Promise<string | null> {
	const ancestor = await mergeBase(github, repository, base, head);
	if (ancestor === null) return repoDecisionsUnavailable;
	try {
		const [baseText, headText] = await Promise.all([
			fileTexts(github, repository, ancestor, [MANIFEST_FILE]),
			fileTexts(github, repository, head, [MANIFEST_FILE]),
		]);
		const source = (text: string | null) => (text === null ? null : { kind: "file" as const, text });
		return repoDecisionsChanged(
			source(baseText.get(MANIFEST_FILE) ?? null),
			source(headText.get(MANIFEST_FILE) ?? null),
		);
	} catch (error) {
		if (unreadableManifest(error)) return repoDecisionsUnavailable;
		throw error;
	}
}

/** The PRs `numbers` name in `repository` that are open, with their triage state and changed files, by number. */
export async function namedPullFiles(
	github: GitHubReader,
	repository: Repository,
	numbers: readonly number[],
): Promise<PullFiles[]> {
	const nodes = await eachPull(
		github,
		numbers.map((number) => ({ ...repository, number })),
		// As many as a sweep's page.
		{ operation: "NamedFiles", select: () => `{ state ${FIELDS} }`, chunk: 12 },
	);
	const pulls = await filesOf(
		github,
		repository,
		nodes.filter((node) => node.state === "OPEN"),
	);
	return pulls.map(({ files }) => files).sort((a, b) => a.number - b.number);
}

/** Each of `nodes`, {@link FIELDS} of a PR, as {@link pullFiles} reads it. */
async function filesOf(
	github: GitHubReader,
	repository: Repository,
	nodes: ObjectValue[],
): Promise<{ files: PullFiles; node: ObjectValue }[]> {
	const ends = github.deps.holdEnds;
	for (const node of nodes) {
		await readHoldEvents(github, { ...repository, number: Number(node.number) }, node);
	}
	const holding = await holdStates(nodes.map(heldPull), ends);
	const pulls: { files: PullFiles; node: ObjectValue }[] = [];
	for (const [index, node] of nodes.entries()) {
		const number = Number(node.number);
		try {
			pulls.push(await pullFiles(github, repository, node, number, holding[index]!, ends));
		} catch (cause) {
			throw new Error(`PR #${number} ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
		}
	}
	return pulls;
}

/** Every open PR in `repository` with its triage state and changed files. */
export async function openPullFiles(github: GitHubReader, repository: Repository): Promise<PullFiles[]> {
	return (await openPullFilesAndPulls(github, repository)).files;
}

/** Every open PR's files and claim fields from one paginated sweep. */
export async function openPullFilesAndPulls(
	github: GitHubReader,
	repository: Repository,
): Promise<{ files: PullFiles[]; pulls: { pull: OpenPull; author: string | null }[] }> {
	const nodes: ObjectValue[] = [];
	for (let after: string | null = null, more = true; more; ) {
		const data = await github.graphql(OPEN, { owner: repository.owner, repo: repository.repo, after });
		if (data.repository === null)
			throw new Error(`cannot read ${repository.owner}/${repository.repo}; check the repository and token`);
		const list = object(object(data.repository).pullRequests);
		nodes.push(...array(list.nodes));
		const info = object(list.pageInfo);
		more = info.hasNextPage === true;
		after = more ? string(info.endCursor) : null;
	}
	const read = (await filesOf(github, repository, nodes)).sort((a, b) => a.files.number - b.files.number);
	return {
		files: read.map(({ files }) => files),
		// From the snapshot the files were read from, so both name one head.
		pulls: read.map(({ node }) => {
			const body = typeof node.body === "string" ? node.body : "";
			const headRepository = node.headRepository == null ? null : object(node.headRepository).nameWithOwner;
			const created = typeof node.createdAt === "string" ? Date.parse(node.createdAt) : 0;
			const updated = typeof node.updatedAt === "string" ? Date.parse(node.updatedAt) : 0;
			return {
				pull: {
					number: Number(node.number),
					url: string(node.url),
					title: string(node.title),
					branch: string(node.headRefName),
					base: string(node.baseRefName),
					head: headRepository == null ? null : string(headRepository),
					sha: string(node.headRefOid),
					draft: node.isDraft === true,
					created,
					updated,
					handedBack: handedBack(body),
					body,
				},
				author: login(node.author),
			};
		}),
	};
}
