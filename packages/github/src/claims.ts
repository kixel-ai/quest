// Who holds a quest on GitHub: its claim branch upstream or in the head fork, unless that branch is a
// merged PR's head, or the earliest open PR from a branch of that name, else from its retirement branch, in either.

import { landed } from "@kixel-ai/quest-core/claim";
import { retireBranch } from "@kixel-ai/quest-core/doc";
import type { Claim, ClaimSource, ClaimSources, Holdings, OpenPull, Repository } from "@kixel-ai/quest-core/forge";
import { handedBack } from "@kixel-ai/quest-core/pr-body";
import { eachPull } from "./batch";
import { array, type GitHubReader, METADATA_TTL, type ObjectValue, object, repositoryPath, string } from "./client";
import { QUEUE_CHECK } from "./land";
import { login } from "./online-review";
import { permission } from "./permission";

/** What {@link openPull} reads of a PR, and its author. */
const OPEN_FIELDS = `number url title headRefName baseRefName headRefOid headRepository { nameWithOwner }
isDraft createdAt updatedAt body author { __typename login }`;

/** A PR node of {@link OPEN_FIELDS}. */
function openPull(row: ObjectValue): OpenPull {
	const body = row.body === "" ? "" : string(row.body);
	return {
		number: Number(row.number),
		url: string(row.url),
		title: string(row.title),
		branch: string(row.headRefName),
		base: string(row.baseRefName),
		head: row.headRepository === null ? null : string(object(row.headRepository).nameWithOwner),
		sha: string(row.headRefOid),
		draft: row.isDraft === true,
		created: Date.parse(string(row.createdAt)),
		updated: Date.parse(string(row.updatedAt)),
		handedBack: handedBack(body),
		body,
	};
}

export interface AuthoredPull {
	pull: OpenPull;
	author: string | null;
}

/** The PRs `numbers` name in `repository` that are open. */
export async function namedPullRequests(
	github: GitHubReader,
	repository: Repository,
	numbers: readonly number[],
): Promise<OpenPull[]> {
	const rows = await eachPull(
		github,
		numbers.map((number) => ({ ...repository, number })),
		{ operation: "NamedPulls", select: () => `{ state ${OPEN_FIELDS} }` },
	);
	return rows.filter((row) => row.state === "OPEN").map(openPull);
}

/** The numbers of the open PRs from a branch of `repository` that starts with `prefix` and ends with `suffix`. */
export async function pullsBetween(
	github: GitHubReader,
	repository: Repository,
	prefix: string,
	suffix: string,
): Promise<number[]> {
	const found: number[] = [];
	for await (const ref of pages(async (after) => {
		const data = await github.graphql(
			`query BranchPulls($owner:String!, $repo:String!, $prefix:String!, $suffix:String!, $after:String) {
			repository(owner:$owner, name:$repo) {
				refs(refPrefix:$prefix, query:$suffix, first:100, after:$after) {
					pageInfo { hasNextPage endCursor }
					nodes { name associatedPullRequests(states:OPEN, first:10) { nodes { number } } }
				}
			}
		}`,
			{ ...repository, prefix: `refs/heads/${prefix}`, suffix, after },
		);
		return object(data.repository).refs;
	}))
		if (string(ref.name).endsWith(suffix))
			found.push(...array(object(ref.associatedPullRequests).nodes).map(({ number }) => Number(number)));
	return found;
}

/** Every open PR in `repository`, from any head repository. */
export async function openPullRequests(github: GitHubReader, repository: Repository): Promise<OpenPull[]> {
	return (await authoredPullRequests(github, repository)).map(({ pull }) => pull);
}

/** Every open PR in `repository` with its author's login, `null` when GraphQL returns no author. */
export async function authoredPullRequests(github: GitHubReader, repository: Repository): Promise<AuthoredPull[]> {
	const rows = [];
	for await (const row of pages(async (after) => {
		const data = await github.graphql(
			`query OpenPulls($owner:String!, $repo:String!, $after:String) {
			repository(owner:$owner, name:$repo) {
				pullRequests(states:OPEN, first:100, after:$after) {
					pageInfo { hasNextPage endCursor }
					nodes { ${OPEN_FIELDS} }
				}
			}
		}`,
			{ ...repository, after },
		);
		return object(data.repository).pullRequests;
	})) {
		rows.push({ pull: openPull(row), author: login(row.author) });
	}
	return rows;
}

/** Every node of a paginated GraphQL connection `read` reads from a cursor. */
export async function* pages(read: (after: string | null) => Promise<unknown>) {
	let after: string | null = null;
	for (;;) {
		const page = object(await read(after));
		yield* array(page.nodes);
		const info = object(page.pageInfo);
		if (info.hasNextPage === false) return;
		after = string(info.endCursor);
	}
}

/** The open PRs from `branch`, earliest first: the first one holds the claim. */
export function pullsFrom(pulls: OpenPull[], branch: string): OpenPull[] {
	return pulls.filter((pull) => pull.branch === branch).sort((a, b) => a.created - b.created || a.number - b.number);
}

/** The `quest/*` branches among `refs`, full ref names with their tips, by branch name. */
export function questBranches(refs: Map<string, string>): Map<string, string> {
	const branches = new Map<string, string>();
	for (const [ref, sha] of refs)
		if (ref.startsWith("refs/heads/quest/")) branches.set(ref.slice("refs/heads/".length), sha);
	return branches;
}

/** The `quest/*` branches of `repository`, with their tips. */
async function claimBranches(github: GitHubReader, repository: Repository): Promise<Map<string, string>> {
	const rows = await github.all(`${repositoryPath(repository)}/git/matching-refs/heads/quest/`);
	return questBranches(new Map(rows.map((row) => [string(row.ref), string(object(row.object).sha)])));
}

/**
 * Which of `branches` someone holds: the earliest open PR from it in either source, else its branch in
 * either. A branch whose tip is the head of a PR merged into the default branch holds nothing: its work landed. One
 * merged only into another branch, such as a release, still holds its quest, which the default branch keeps until a
 * deletion-only PR retires it; that PR, open from {@link retireBranch}, holds the quest too, so it stays held once
 * GitHub deletes the merged branch. A closed PR the queue
 * landed counts as merged ({@link landedHeads}); any other closed, unmerged PR's branch still holds its quest,
 * since that work may be wanted back. A fork's own branches and PRs
 * count, so a claim pushed there is seen before its PR opens. Tips a source leaves out are read here.
 */
export async function held(
	github: GitHubReader,
	sources: ClaimSources,
	branches: string[],
	reader: (repository: Repository) => Promise<GitHubReader> = async () => github,
): Promise<Holdings> {
	const { upstream, fork } = sources;
	const read = async (source: ClaimSource) => {
		const readClient = await reader(source.repository);
		return {
			repository: source.repository,
			reader: readClient,
			tips: source.tips ?? (await claimBranches(readClient, source.repository)),
		};
	};
	const listed = fork ? [upstream, fork] : [upstream];
	const [all, rows] = await Promise.all([
		Promise.all(listed.map(read)),
		Promise.all(
			listed.map((source) =>
				source.pulls === undefined
					? reader(source.repository).then((read) => authoredPullRequests(read, source.repository))
					: source.pulls,
			),
		).then((each) => each.flat()),
	]);
	const pulls = rows.map(({ pull }) => pull);
	const authors = new Map(rows.map(({ pull, author }) => [pull.url, author]));
	const access = new Map<string, ReturnType<typeof permission>>();
	const contributor = async (pull: OpenPull): Promise<string | null> => {
		const author = authors.get(pull.url) ?? null;
		if (author === null) return null;
		let writes = access.get(author);
		if (writes === undefined) {
			writes = permission(all[0]!.reader, upstream.repository, author);
			access.set(author, writes);
		}
		const result = await writes;
		return "kind" in result && result.kind === "no-write" ? author : null;
	};
	const pushTo = all[all.length - 1];
	const landed = new Map<string, string>();
	let trunk: Promise<string> | undefined;
	const defaultBranch = () => (trunk ??= defaultBranchOf(all[0]!.reader, upstream.repository));
	const holds = async (branch: string): Promise<Claim | null> => {
		const pull = pullsFrom(pulls, branch)[0] ?? pullsFrom(pulls, retireBranch(branch))[0] ?? null;
		if (pull !== null) return { branch, url: pull.url, pull, contributor: await contributor(pull) };
		let holding = false;
		for (const source of all) {
			const tip = source.tips.get(branch);
			if (tip === undefined) continue;
			const into = await defaultBranch();
			// Closed PRs are listed in the upstream repository, even when the branch came from its fork. Keep using
			// the upstream reader here, since the fork reader may be unable to see upstream's private history.
			if ((await mergedPull(all[0]!.reader, upstream.repository, source.repository, branch, tip, into)) !== null) {
				if (source === pushTo) landed.set(branch, tip);
			} else {
				holding = true;
			}
		}
		return holding ? { branch, url: null, pull: null, contributor: null } : null;
	};
	const found = await Promise.all([...new Set(branches)].sort().map(holds));
	return { claims: found.filter((claim): claim is Claim => claim !== null), landed };
}

/** `repository`'s default branch, as GitHub names it within {@link METADATA_TTL}. */
async function defaultBranchOf(github: GitHubReader, repository: Repository): Promise<string> {
	const response = await github.request(repositoryPath(repository), { ttl: METADATA_TTL });
	return string(object(await response.json()).default_branch);
}

/** The head commit, URL, and base branch of each PR from `head`'s `branch` that landed in `repository`, once per head it landed at ({@link landedHeads}). */
export async function mergedPulls(
	github: GitHubReader,
	repository: Repository,
	head: Repository,
	branch: string,
): Promise<{ head: string; url: string; base: string }[]> {
	const pulls = [];
	const name = `${head.owner}/${head.repo}`.toLowerCase();
	for await (const row of pages(async (after) => {
		const data = await github.graphql(
			`query ClosedPulls($owner:String!, $repo:String!, $branch:String!, $after:String) {
			repository(owner:$owner, name:$repo) {
				pullRequests(states:[CLOSED,MERGED], headRefName:$branch, first:100, after:$after) {
					pageInfo { hasNextPage endCursor }
					nodes { number url state headRefOid baseRefName headRepository { nameWithOwner } mergeCommit { oid } }
				}
			}
		}`,
			{ ...repository, branch, after },
		);
		return object(data.repository).pullRequests;
	})) {
		// headRefName matches across forks, including unrelated branches of the same name.
		if (row.headRepository === null || string(object(row.headRepository).nameWithOwner).toLowerCase() !== name)
			continue;
		for (const sha of await landedHeads(github, repository, row))
			pulls.push({ head: sha, url: string(row.url), base: string(row.baseRefName) });
	}
	return pulls;
}

/** The login Kixel Quest's queue comments as: a `[bot]` login names one GitHub App, so no one else can post as it. */
export const QUEUE_APP = "kixel-quest[bot]";

/**
 * The queue's landing comment: its fixed opening, then the hidden line naming the commit that landed and the PR head
 * the queue tested. The opening keeps a marker line inside another of its comments, such as a drop's quoted check
 * names, from counting.
 */
const LANDED =
	/^Landed on [^\n]* by Kixel Quest's queue\.\r?\n\r?\n<!-- quest land: landed ([0-9a-f]{40}) ([0-9a-f]{40}) -->$/;

/** The queue's landing comment, which {@link landedHeads} reads, for `commit` landed on `base` from the PR head `tested`. */
export const landedComment = (base: string, commit: string, tested: string, url: string) =>
	`Landed on ${base} as [${commit.slice(0, 7)}](${url}) by Kixel Quest's queue.\n\n${landedMarker(commit, tested)}`;

/** The hidden line of the queue's landing comment for `commit`, landed from the PR head `tested`. */
export const landedMarker = (commit: string, tested: string) => `<!-- quest land: landed ${commit} ${tested} -->`;

/**
 * The commit and tested head each unedited landing comment on PR `number` names, from Kixel Quest's queue, or from
 * another App whose own queue check is on the head the comment names, as a `quest-land` running as that App
 * posts on each head it tests. A `[bot]` login names one App, and only that App can post a check run as itself.
 */
async function receipts(
	github: GitHubReader,
	repository: Repository,
	number: number,
): Promise<{ commit: string; tested: string }[]> {
	const found: { commit: string; tested: string }[] = [];
	for await (const comment of pages(async (after) => {
		const data = await github.graphql(
			`query LandingComments($owner:String!, $repo:String!, $number:Int!, $after:String) {
			repository(owner:$owner, name:$repo) {
				pullRequest(number:$number) {
					comments(first:100, after:$after) {
						pageInfo { hasNextPage endCursor }
						nodes { body lastEditedAt author { __typename login } }
					}
				}
			}
		}`,
			{ ...repository, number, after },
		);
		return object(object(data.repository).pullRequest).comments;
	})) {
		if (comment.lastEditedAt !== null || comment.author == null || object(comment.author).__typename !== "Bot")
			continue;
		const marker = LANDED.exec(String(comment.body ?? ""));
		if (marker === null) continue;
		const receipt = { commit: marker[1]!, tested: marker[2]! };
		const bot = login(comment.author);
		if (bot === QUEUE_APP || (await checked(github, repository, receipt.tested, bot))) found.push(receipt);
	}
	return found;
}

// GraphQL names a bot by its App slug, not the App's numeric database ID.
async function checked(github: GitHubReader, repository: Repository, oid: string, bot: string | null) {
	for await (const context of pages(async (after) => {
		const data = await github.graphql(
			`query QueueChecks($owner:String!, $repo:String!, $oid:GitObjectID!, $after:String) {
			repository(owner:$owner, name:$repo) {
				object(oid:$oid) { ... on Commit {
					statusCheckRollup { contexts(first:100, after:$after) {
						pageInfo { hasNextPage endCursor }
						nodes { ... on CheckRun { name checkSuite { app { slug } } } }
					} }
				} }
			}
		}`,
			{ ...repository, oid, after },
		);
		const commit = object(data.repository).object;
		const rollup = commit == null ? null : object(commit).statusCheckRollup;
		return rollup == null ? { nodes: [], pageInfo: { hasNextPage: false } } : object(rollup).contexts;
	})) {
		if (context.name !== QUEUE_CHECK || context.checkSuite == null) continue;
		const app = object(context.checkSuite).app;
		if (app != null && `${string(object(app).slug)}[bot]` === bot) return true;
	}
	return false;
}

/**
 * The heads at which the PR `row`, as GraphQL returns it, landed in `repository`, none when it did not: its head when
 * GitHub marked it merged, with the head Kixel Quest's queue tested when the queue moved its branch to the squash
 * commit that landed; or, when it is closed and the queue, which closes a PR whose head it cannot move, commented that
 * it landed it, both the head the queue tested and the commit that landed, provided the PR's head is still one of them
 * and that commit is on its base. A PR pushed to after the queue's comment holds work that did not land, and a comment
 * someone edited since is not the queue's word.
 */
export async function landedHeads(github: GitHubReader, repository: Repository, row: ObjectValue): Promise<string[]> {
	const head = () => string(row.headRefOid);
	if (row.state === "MERGED") {
		// GitHub's merge made a commit of its own, so no queue moved the branch to the commit that landed.
		if (row.mergeCommit != null && string(object(row.mergeCommit).oid) !== head()) return [head()];
		const moved = (await receipts(github, repository, Number(row.number))).find(({ commit }) => commit === head());
		return moved && moved.tested !== head() ? [moved.tested, head()] : [head()];
	}
	if (row.state !== "CLOSED") return [];
	for (const { commit, tested } of await receipts(github, repository, Number(row.number))) {
		if (head() !== commit && head() !== tested) continue;
		const data = await github.graphql(
			`query LandingBase($owner:String!, $repo:String!, $base:String!, $commit:String!) {
			repository(owner:$owner, name:$repo) {
				ref(qualifiedName:$base) { compare(headRef:$commit) { status headTarget { oid } } }
			}
		}`,
			{ ...repository, base: `refs/heads/${string(row.baseRefName)}`, commit },
		);
		const ref = object(data.repository).ref;
		const comparison = ref == null ? null : object(ref).compare;
		if (comparison == null) continue;
		const { status, headTarget } = object(comparison);
		if ((status === "BEHIND" || status === "IDENTICAL") && object(headTarget).oid === commit) return [tested, commit];
	}
	return [];
}

/** Whether commit `head` is `tip` or descends from it, as `repository` compares them; false when it does not hold `tip`. */
export async function reaches(
	github: GitHubReader,
	repository: Repository,
	tip: string,
	head: string,
): Promise<boolean> {
	const response = await github.request(`${repositoryPath(repository)}/compare/${tip}...${head}?per_page=1`, {
		allow: [404, 422],
	});
	if (!response.ok) return false;
	const status = string(object(await response.json()).status);
	return status === "ahead" || status === "identical";
}

/**
 * The URL of the PR from `head`'s `branch` that merged into `repository`'s `into` branch with `tip` as its head, or
 * `null`.
 */
export async function mergedPull(
	github: GitHubReader,
	repository: Repository,
	head: Repository,
	branch: string,
	tip: string,
	into: string,
): Promise<string | null> {
	const pulls = (await mergedPulls(github, repository, head, branch)).filter(({ base }) => base === into);
	const pull = landed(
		tip,
		pulls.map(({ head, url }) => ({ head, merged: true, url })),
	);
	return pull?.url ?? null;
}
