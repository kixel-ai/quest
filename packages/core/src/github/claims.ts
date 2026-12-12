// Who holds a quest on GitHub: its claim branch upstream or in the head fork, unless that branch is a
// merged PR's head, or the earliest open PR from a branch of that name in either.
import {
	type Claim,
	type ClaimSource,
	type ClaimSources,
	type Holdings,
	type OpenPull,
	type Repository,
	handedBack,
	landed,
} from "../core";
import { METADATA_TTL, array, type GitHubReader, type ObjectValue, object, repositoryPath, string } from "./client";
import { QUEUE_CHECK } from "./land";

/** The permissions that can push. */
const WRITE = ["admin", "maintain", "write"];

/** Every open PR in `repository`, from any head repository. */
export async function openPullRequests(github: GitHubReader, repository: Repository): Promise<OpenPull[]> {
	return (await authored(github, repository)).map(({ pull }) => pull);
}

/** Every open PR in `repository` with its author's login, `null` where GitHub names no user (a deleted one reads as `ghost`). */
async function authored(
	github: GitHubReader,
	repository: Repository,
): Promise<{ pull: OpenPull; author: string | null }[]> {
	const rows = await github.all(`${repositoryPath(repository)}/pulls?state=open&per_page=100`);
	return rows.map((row) => {
		const user = row.user === null || row.user === undefined ? null : object(row.user);
		return { pull: openPull(row), author: user === null ? null : string(user.login) };
	});
}

function openPull(row: ObjectValue): OpenPull {
	const head = object(row.head);
	const repo = head.repo === null || head.repo === undefined ? null : object(head.repo);
	return {
		number: Number(row.number),
		url: string(row.html_url),
		branch: string(head.ref),
		base: string(object(row.base).ref),
		head: repo === null ? null : string(repo.full_name),
		...(typeof head.sha === "string" ? { sha: head.sha } : {}),
		draft: row.draft === true,
		created: Date.parse(string(row.created_at)),
		updated: Date.parse(string(row.updated_at)),
		handedBack: typeof row.body === "string" && handedBack(row.body),
		body: typeof row.body === "string" ? row.body : "",
	};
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
export async function claimBranches(github: GitHubReader, repository: Repository): Promise<Map<string, string>> {
	const rows = await github.all(`${repositoryPath(repository)}/git/matching-refs/heads/quest/`);
	return questBranches(new Map(rows.map((row) => [string(row.ref), string(object(row.object).sha)])));
}

/**
 * Which of `branches` someone holds: the earliest open PR from it in either source, else its branch in
 * either. A branch whose tip is the head of a PR merged into the default branch holds nothing: its work landed. One
 * merged only into another branch, such as a release, still holds its quest, which the default branch keeps until a
 * deletion-only PR retires it. A closed PR the queue
 * landed counts as merged ({@link landedHeads}); any other closed, unmerged PR's branch still holds its quest,
 * since that work may be wanted back. A fork's own branches and PRs
 * count, so a claim pushed there is seen before its PR opens. Tips a source leaves out are read here.
 */
export async function held(github: GitHubReader, sources: ClaimSources, branches: string[]): Promise<Holdings> {
	const { upstream, fork } = sources;
	const read = async (source: ClaimSource) => ({
		repository: source.repository,
		tips: source.tips ?? (await claimBranches(github, source.repository)),
	});
	const listed = fork ? [upstream, fork] : [upstream];
	const [all, rows] = await Promise.all([
		Promise.all(listed.map(read)),
		Promise.all(listed.map((source) => authored(github, source.repository))).then((each) => each.flat()),
	]);
	const pulls = rows.map(({ pull }) => pull);
	const authors = new Map(rows.map(({ pull, author }) => [pull.url, author]));
	const access = new Map<string, Promise<boolean | null>>();
	const contributor = async (pull: OpenPull): Promise<string | null> => {
		const author = authors.get(pull.url) ?? null;
		if (author === null) return null;
		let writes = access.get(author);
		if (writes === undefined) access.set(author, (writes = canPush(github, upstream.repository, author)));
		return (await writes) === false ? author : null;
	};
	const pushTo = all[all.length - 1];
	const landed = new Map<string, string>();
	let trunk: Promise<string> | undefined;
	const defaultBranch = () => (trunk ??= defaultBranchOf(github, upstream.repository));
	const holds = async (branch: string): Promise<Claim | null> => {
		const pull = pullsFrom(pulls, branch)[0] ?? null;
		if (pull !== null) return { branch, url: pull.url, pull, contributor: await contributor(pull) };
		let holding = false;
		for (const source of all) {
			const tip = source.tips.get(branch);
			if (tip === undefined) continue;
			const into = await defaultBranch();
			if ((await mergedPull(github, upstream.repository, source.repository, branch, tip, into)) !== null) {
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

/**
 * Whether `login` can push to `repository`, or `null` when the reader may not see collaborator permissions, as
 * GitHub answers someone who cannot push themselves.
 */
async function canPush(github: GitHubReader, repository: Repository, login: string): Promise<boolean | null> {
	const response = await github.request(
		`${repositoryPath(repository)}/collaborators/${encodeURIComponent(login)}/permission`,
		{ allow: [403, 404] },
	);
	if (response.status === 403) return null;
	// Someone who is no collaborator, a bot or a deleted account included, cannot push.
	if (response.status === 404) return false;
	return WRITE.includes(string(object(await response.json()).permission));
}

/** The head commit, URL, and base branch of each PR from `head`'s `branch` that landed in `repository`, once per head it landed at ({@link landedHeads}). */
export async function mergedPulls(
	github: GitHubReader,
	repository: Repository,
	head: Repository,
	branch: string,
): Promise<{ head: string; url: string; base: string }[]> {
	const query = new URLSearchParams({ state: "closed", head: `${head.owner}:${branch}`, per_page: "100" });
	const rows = await github.all(`${repositoryPath(repository)}/pulls?${query}`);
	const heads = await Promise.all(rows.map((row) => landedHeads(github, repository, row)));
	return rows.flatMap((row, i) =>
		heads[i]!.map((sha) => ({ head: sha, url: string(row.html_url), base: string(object(row.base).ref) })),
	);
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
 * another App whose own queue check is on the head the comment names, as a `quest land watch` running as that App
 * posts on each head it tests. A `[bot]` login names one App, and only that App can post a check run as itself.
 */
async function receipts(
	github: GitHubReader,
	repository: Repository,
	number: number,
): Promise<{ commit: string; tested: string }[]> {
	const path = repositoryPath(repository);
	const comments = await github.all(`${path}/issues/${number}/comments?per_page=100`);
	const found: { commit: string; tested: string }[] = [];
	for (const comment of comments) {
		if (comment.user == null || comment.updated_at !== comment.created_at) continue;
		const marker = LANDED.exec(String(comment.body ?? ""));
		if (marker === null) continue;
		const receipt = { commit: marker[1]!, tested: marker[2]! };
		const app = comment.performed_via_github_app == null ? null : object(comment.performed_via_github_app).id;
		if (object(comment.user).login === QUEUE_APP) found.push(receipt);
		else if (typeof app === "number" && string(object(comment.user).login).endsWith("[bot]")) {
			const query = new URLSearchParams({ check_name: QUEUE_CHECK, app_id: String(app), per_page: "1" });
			const response = await github.request(`${path}/commits/${receipt.tested}/check-runs?${query}`);
			if (Number(object(await response.json()).total_count) > 0) found.push(receipt);
		}
	}
	return found;
}

/**
 * The heads at which the PR `row`, as REST returns it, landed in `repository`, none when it did not: its head when
 * GitHub marked it merged, with the head Kixel Quest's queue tested when the queue moved its branch to the squash
 * commit that landed; or, when it is closed and the queue, which closes a PR whose head it cannot move, commented that
 * it landed it, both the head the queue tested and the commit that landed, provided the PR's head is still one of them
 * and that commit is on its base. A PR pushed to after the queue's comment holds work that did not land, and a comment
 * someone edited since is not the queue's word.
 */
export async function landedHeads(github: GitHubReader, repository: Repository, row: ObjectValue): Promise<string[]> {
	const head = () => string(object(row.head).sha);
	if (typeof row.merged_at === "string") {
		// GitHub's merge made a commit of its own, so no queue moved the branch to the commit that landed.
		if (typeof row.merge_commit_sha === "string" && row.merge_commit_sha !== head()) return [head()];
		const moved = (await receipts(github, repository, Number(row.number))).find(({ commit }) => commit === head());
		return moved && moved.tested !== head() ? [moved.tested, head()] : [head()];
	}
	if (row.state !== "closed") return [];
	for (const { commit, tested } of await receipts(github, repository, Number(row.number))) {
		if (head() !== commit && head() !== tested) continue;
		if (await reaches(github, repository, commit, string(object(row.base).ref))) return [tested, commit];
	}
	return [];
}

/**
 * Whether a merged PR in `repository` had `commit` as its head or below it, as when `quest land` merged the base into
 * the head before squashing, or landed at `commit` as {@link landedHeads} reads it, as when Kixel Quest's queue
 * squashed a head and moved the branch past it or closed its PR; false for a commit GitHub does not have.
 */
export async function mergedHolds(github: GitHubReader, repository: Repository, commit: string): Promise<boolean> {
	const data = await github.graphql(
		"query($owner: String!, $name: String!, $oid: GitObjectID!) { repository(owner: $owner, name: $name) { " +
			"object(oid: $oid) { ... on Commit { associatedPullRequests(first: 100) { nodes { number state merged headRefOid mergeCommit { oid } } } } } } }",
		{ owner: repository.owner, name: repository.repo, oid: commit },
	);
	const found = object(data.repository).object;
	const pulls = found === null || found === undefined ? undefined : object(found).associatedPullRequests;
	if (pulls === null || pulls === undefined) return false; // Unknown, or not a commit.
	const path = repositoryPath(repository);
	for (const pull of array(object(pulls).nodes)) {
		if (pull.merged !== true && pull.state !== "CLOSED") continue;
		const head = string(pull.headRefOid);
		if (pull.merged === true) {
			if (head === commit) return true;
			// Association alone is no proof the merged head still reaches the commit, such as after a force push.
			// Comparing from the head leaves no commits or files to send when it does.
			const response = await github.request(`${path}/compare/${head}...${commit}`, { allow: [404] });
			if (response.ok && Number(object(await response.json()).ahead_by) === 0) return true;
			// GitHub's merge made a commit of its own, so no queue moved the branch, and no receipt names another head.
			if (pull.mergeCommit != null && object(pull.mergeCommit).oid !== head) continue;
		}
		const row = object(await (await github.request(`${path}/pulls/${Number(pull.number)}`)).json());
		if ((await landedHeads(github, repository, row)).includes(commit)) return true;
	}
	return false;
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
 * `null`. A PR merged into another branch, such as a release, is not counted.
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
