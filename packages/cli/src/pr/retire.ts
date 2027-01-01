// The deletion-only PR that retires a quest claimed with `quest start --base`: `quest pr land` opens it into the default
// branch before that claim's PR lands on its base, so its open PR holds the quest once GitHub deletes the claim
// branch, and lands it only after that PR merged there.
import { branchQuest, parse, retireBranch, retirement } from "@kixel-ai/quest-core/doc";
import { type PullRequest, Refusal } from "@kixel-ai/quest-core/forge";
import { issueOwners } from "@kixel-ai/quest-core/issues";
import { retirementBody, retires } from "@kixel-ai/quest-core/pr-body";
import { landedHeads } from "@kixel-ai/quest-github/claims";
import {
	type GitHub,
	type GitHubReader,
	type ObjectValue,
	object,
	repositoryPath,
	string,
} from "@kixel-ai/quest-github/client";
import { fileTexts } from "@kixel-ai/quest-github/files";

/** Whether `head` changes nothing on `trunk` but deleting `quest`, as its diff from their merge base shows. */
async function deletesOnly(
	github: GitHubReader,
	path: string,
	trunk: string,
	head: string,
	quest: string,
): Promise<boolean> {
	const compared = object(
		await (await github.request(`${path}/compare/${encodeURIComponent(trunk)}...${head}`)).json(),
	);
	const files = (compared.files as ObjectValue[] | undefined) ?? [];
	return files.length === 1 && files[0]!.filename === quest && files[0]!.status === "removed";
}

/**
 * Where the quest claimed on `branch` sits in the repository at commit `sha`: `quest/<path>.md` in the quest tree at
 * the root or in one below it, as `quest start` from a nested tree names its branch without the tree's directory, or
 * `null` when no tree there has it. A tree is a directory holding `quest/README.md`.
 */
async function located(github: GitHubReader, path: string, sha: string, branch: string): Promise<string | null> {
	const quest = branchQuest(branch);
	const listed = object(await (await github.request(`${path}/git/trees/${sha}?recursive=1`)).json());
	if (listed.truncated === true)
		throw new Refusal(`${quest}: GitHub truncated the tree of ${sha}, so the quest's directory cannot be found`);
	const blobs = new Set(
		(listed.tree as ObjectValue[]).filter((entry) => entry.type === "blob").map((entry) => string(entry.path)),
	);
	const found = [...blobs].filter(
		(file) =>
			(file === quest || file.endsWith(`/${quest}`)) &&
			blobs.has(`${file.slice(0, file.length - quest.length)}quest/README.md`),
	);
	if (found.length > 1)
		throw new Refusal(`${branch} claims a quest in more than one quest tree at ${sha}: ${found.join(", ")}`);
	return found[0] ?? null;
}

type CheckDeletion = (branch: string, tip: string, path: string) => Promise<void>;

/**
 * Refuse to land `pull` until what its {@link retirement} needs holds, for the quest {@link located} on `trunk`'s tip.
 * A claim's PR into another base gets its quest's
 * retirement PR into `trunk` first: the open one from {@link retireBranch} when there is one and it only deletes the
 * quest, since a retry reuses it, else one built on `trunk`'s tip that only deletes the quest. It lands only once that
 * PR is open, so the quest stays held after GitHub deletes the claim branch. A retirement PR lands only into `trunk`,
 * with head `sha` only deleting the quest, once the claim's PR its body names merged into the base it names, by GitHub
 * or Kixel Quest's queue.
 */
export async function retire(
	github: GitHub,
	pull: PullRequest,
	{ url, branch, base, body }: { url: string; branch: string; base: string; body: string },
	sha: string,
	trunk: string,
	checkDeletion: CheckDeletion,
	reader: GitHubReader = github,
) {
	const needs = retirement(branch, base, trunk);
	if (needs.kind === "backport") await prepare(github, reader, pull, url, needs.branch, base, trunk, checkDeletion);
	if (needs.kind === "retirement") await merged(reader, pull, url, body, sha, needs.branch, base, trunk);
	return needs.kind;
}

async function prepare(
	github: GitHub,
	reader: GitHubReader,
	pull: PullRequest,
	url: string,
	branch: string,
	base: string,
	trunk: string,
	checkDeletion: CheckDeletion,
): Promise<void> {
	const path = repositoryPath(pull);
	const tip = object(await (await reader.request(`${path}/commits/${encodeURIComponent(trunk)}`)).json());
	const sha = string(tip.sha);
	const quest = await located(reader, path, sha, branch);
	// Already retired: no quest is left on the default branch for anyone to claim.
	if (quest === null) return;
	const head = retireBranch(branch);
	await checkDeletion(branch, sha, quest);
	const text = (await fileTexts(reader, pull, sha, [quest])).get(quest);
	if (text == null) throw new Refusal(`${url}: GitHub shows no text for ${quest} at ${sha}; land it again`);
	const issues = issueOwners(parse(quest, text)).map(({ issue }) => issue);
	const link = `https://github.com/${pull.owner}/${pull.repo}/blob/${trunk}/${quest}`;
	const body = retirementBody(link, quest, url, base, issues);
	const open = async () => {
		const query = new URLSearchParams({
			state: "open",
			head: `${pull.owner}:${head}`,
			base: trunk,
			per_page: "100",
		});
		return (await reader.all(`${path}/pulls?${query}`))[0] ?? null;
	};
	const adopt = async (found: ObjectValue) => {
		const number = Number(found.number);
		// The open PR holds the claim only while it still just deletes the quest, whoever pushed to it since.
		if (!(await deletesOnly(reader, path, trunk, string(object(found.head).sha), quest)))
			throw new Refusal(
				`${url} lands only once ${head} retires ${quest} on ${trunk}, but its open PR #${number} changes more ` +
					`than deleting it; fix or close that PR, then land it again`,
			);
		// A retry after its PR was closed and another opened from the same branch, or after it was retargeted, names
		// the PR and base landing now.
		const named = retires(String(found.body ?? ""), pull);
		if (named?.number !== pull.number || named.base !== base)
			await github.request(`${path}/pulls/${number}`, {
				method: "PATCH",
				body: { body },
				repeat: async () => {
					const current = object(await (await reader.request(`${path}/pulls/${number}`)).json());
					return current.body === body ? Response.json(current) : undefined;
				},
			});
	};
	const found = await open();
	if (found !== null) return adopt(found);
	const ref = await reader.request(`${path}/git/ref/heads/${head}`, { allow: [404] });
	// A branch left by an earlier attempt, or pushed by another one since, is reused only while it just deletes the quest.
	const reuse = async () => {
		if (!(await deletesOnly(reader, path, trunk, head, quest)))
			throw new Refusal(
				`${url} lands only once ${head} retires ${quest} on ${trunk}, but that branch changes more than deleting it; ` +
					`delete or fix the branch, then land it again`,
			);
	};
	if (ref.ok) await reuse();
	else {
		const tree = object(
			await (
				await github.request(`${path}/git/trees`, {
					body: {
						base_tree: string(object(object(tip.commit).tree).sha),
						tree: [{ path: quest, mode: "100644", type: "blob", sha: null }],
					},
				})
			).json(),
		);
		const commit = object(
			await (
				await github.request(`${path}/git/commits`, {
					body: { message: `chore(quest): retire ${quest}`, tree: string(tree.sha), parents: [sha] },
				})
			).json(),
		);
		const created = await github.request(`${path}/git/refs`, {
			body: { ref: `refs/heads/${head}`, sha: string(commit.sha) },
			allow: [422],
		});
		if (!created.ok) {
			const { message } = object(await created.json());
			if (message !== "Reference already exists")
				throw new Error(`GitHub refused to create ${head}: ${String(message ?? "HTTP 422")}`);
			await reuse();
		}
	}
	const opened = await github.request(`${path}/pulls`, {
		allow: [422],
		body: { title: `chore(quest): retire ${quest}`, head, base: trunk, body, draft: false },
	});
	// The claim must be visible as an open PR before the claim branch can go.
	const listed = await open();
	if (!opened.ok) {
		if (listed !== null) return adopt(listed);
		const { message } = object(await opened.json());
		throw new Error(`GitHub refused to open the retirement PR from ${head}: ${String(message ?? "HTTP 422")}`);
	}
	if (listed === null)
		throw new Refusal(`${url}: the retirement PR from ${head} is not listed open yet; land it again`);
}

/**
 * Whether `pull` is a valid retirement PR now: from this repository's own `retire/*` branch, only deleting its quest,
 * once the claim's PR its body names merged into the base it names.
 */
export async function retiring(
	reader: GitHubReader,
	pull: PullRequest,
	{ url, branch, base, body }: { url: string; branch: string; base: string; body: string },
	sha: string,
	trunk: string,
	strict = false,
): Promise<boolean> {
	const needs = retirement(branch, base, trunk);
	if (needs.kind !== "retirement") return false;
	try {
		await merged(reader, pull, url, body, sha, needs.branch, base, trunk);
		return true;
	} catch (error) {
		if (!strict && error instanceof Refusal) return false;
		throw error;
	}
}

async function merged(
	reader: GitHubReader,
	pull: PullRequest,
	url: string,
	body: string,
	sha: string,
	branch: string,
	base: string,
	trunk: string,
): Promise<void> {
	const quest = branchQuest(branch);
	if (base !== trunk) throw new Refusal(`${url} retires ${quest} only on ${trunk}, not ${base}`);
	const target = retires(body, pull);
	if (target === null || target.base === trunk)
		throw new Refusal(`${url} retires ${quest} but names no PR of ${branch} that must merge into another base first`);
	const path = repositoryPath(pull);
	const tip = string(object(await (await reader.request(`${path}/commits/${encodeURIComponent(trunk)}`)).json()).sha);
	const file = await located(reader, path, tip, branch);
	if (file === null) throw new Refusal(`${url} retires ${quest}, but ${trunk} has no such quest left to delete`);
	if (!(await deletesOnly(reader, path, trunk, sha, file)))
		throw new Refusal(`${url} retires ${quest} only by deleting it, but head ${sha} changes more than that`);
	const data = await reader.graphql(
		`query Backport($owner:String!, $repo:String!, $number:Int!) {
			repository(owner:$owner, name:$repo) {
				pullRequest(number:$number) {
					number url state headRefName headRefOid baseRefName mergeCommit { oid }
				}
			}
		}`,
		{ owner: pull.owner, repo: pull.repo, number: target.number },
	);
	const row = object(object(data.repository).pullRequest);
	const into = string(row.baseRefName);
	const from = string(row.headRefName);
	const named = string(row.url);
	if (from !== branch || into !== target.base)
		throw new Refusal(
			`${url} retires ${quest}, but ${named} is from ${from} into ${into}, not ${branch} into ${target.base}`,
		);
	if ((await landedHeads(reader, pull, row)).length === 0)
		throw new Refusal(`${url} retires ${quest} only once ${named} merges into ${into}; it has not`);
}
