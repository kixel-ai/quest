// The deletion-only PR that retires a quest claimed with `quest start --base`: `quest merge` opens it into the default
// branch before that claim's PR lands on its base, so its open PR holds the quest once GitHub deletes the claim
// branch, and lands it only after that PR merged there.
import { type PullRequest, Refusal, branchQuest, claimBranch, retireBranch } from "@kixel-ai/quest-core/core";
import { landedHeads } from "@kixel-ai/quest-core/github/claims";
import { type GitHub, type ObjectValue, object, repositoryPath, string } from "@kixel-ai/quest-core/github/client";

/** The retirement PR's body for the quest at `path`, naming the PR at `url` that must first merge into `base`. */
export const retirementBody = (link: string, path: string, url: string, base: string) =>
	`Retires [${path}](${link}) once ${url} merges into \`${base}\`; until then this PR holds the quest's claim.`;

/** The PR number a retirement PR's body names in `repository`, as {@link retirementBody} writes it, or `null`. */
function retires(body: string, { owner, repo }: { owner: string; repo: string }): number | null {
	const match = / once https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+) merges into `/.exec(body);
	if (match === null || `${match[1]}/${match[2]}`.toLowerCase() !== `${owner}/${repo}`.toLowerCase()) return null;
	return Number(match[3]);
}

/** What landing a PR from `branch` into `base` needs first. */
export type Retirement =
	/** Nothing: a PR into the default branch, or one from no quest branch. */
	| { kind: "none" }
	/** A claim's PR into another base: its quest's retirement PR must be open first. */
	| { kind: "backport"; branch: string }
	/** A retirement PR: its claim's PR must have merged first. */
	| { kind: "retirement"; branch: string };

/** What landing a PR from `branch` into `base` needs first, on a repository whose default branch is `trunk`. */
export function retirement(branch: string, base: string, trunk: string): Retirement {
	const claimed = claimBranch(branch);
	if (claimed === null) return { kind: "none" };
	if (claimed !== branch) return { kind: "retirement", branch: claimed };
	return base === trunk ? { kind: "none" } : { kind: "backport", branch };
}

/**
 * Refuse to land `pull` until what its {@link retirement} needs holds. A claim's PR into another base gets its quest's
 * retirement PR into `trunk` first: the open one from {@link retireBranch} when there is one, since a retry reuses it,
 * else one built on `trunk`'s tip that only deletes the quest. It lands only once that PR is open, so the quest stays
 * held after GitHub deletes the claim branch. A retirement PR lands only into `trunk`, once the claim's PR its body
 * names merged into another base, by GitHub or Kixel Quest's queue.
 */
export async function retire(
	github: GitHub,
	pull: PullRequest,
	{ url, branch, base, body }: { url: string; branch: string; base: string; body: string },
	trunk: string,
): Promise<void> {
	const needs = retirement(branch, base, trunk);
	if (needs.kind === "backport") await prepare(github, pull, url, needs.branch, base, trunk);
	if (needs.kind === "retirement") await merged(github, pull, url, body, needs.branch, base, trunk);
}

async function prepare(
	github: GitHub,
	pull: PullRequest,
	url: string,
	branch: string,
	base: string,
	trunk: string,
): Promise<void> {
	const path = repositoryPath(pull);
	const quest = branchQuest(branch);
	const head = retireBranch(branch);
	const body = retirementBody(
		`https://github.com/${pull.owner}/${pull.repo}/blob/${trunk}/${quest}`,
		quest,
		url,
		base,
	);
	const open = async () => {
		const query = new URLSearchParams({
			state: "open",
			head: `${pull.owner}:${head}`,
			base: trunk,
			per_page: "100",
		});
		return (await github.all(`${path}/pulls?${query}`))[0] ?? null;
	};
	const found = await open();
	if (found !== null) {
		// A retry after its PR was closed and another opened from the same branch names the new one.
		if (retires(String(found.body ?? ""), pull) !== pull.number)
			await github.request(`${path}/pulls/${Number(found.number)}`, { method: "PATCH", body: { body } });
		return;
	}
	const ref = await github.request(`${path}/git/ref/heads/${head}`, { allow: [404] });
	if (ref.ok) {
		// A branch left by an earlier attempt is reused only while it still just deletes the quest.
		const compared = object(
			await (await github.request(`${path}/compare/${encodeURIComponent(trunk)}...${head}`)).json(),
		);
		const files = (compared.files as ObjectValue[] | undefined) ?? [];
		if (files.length !== 1 || files[0]!.filename !== quest || files[0]!.status !== "removed")
			throw new Refusal(
				`${url} lands only once ${head} retires ${quest} on ${trunk}, but that branch changes more than deleting it; ` +
					`delete or fix the branch, then land it again`,
			);
	} else {
		const tip = object(await (await github.request(`${path}/commits/${encodeURIComponent(trunk)}`)).json());
		const sha = string(tip.sha);
		const present = await github.request(`${path}/contents/${quest}?ref=${sha}`, { allow: [404] });
		// Already retired: no quest is left on the default branch for anyone to claim.
		if (!present.ok) return;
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
		await github.request(`${path}/git/refs`, { body: { ref: `refs/heads/${head}`, sha: string(commit.sha) } });
	}
	await github.request(`${path}/pulls`, {
		body: { title: `chore(quest): retire ${quest}`, head, base: trunk, body, draft: false },
	});
	// The claim must be visible as an open PR before the claim branch can go.
	if ((await open()) === null)
		throw new Refusal(`${url}: the retirement PR from ${head} is not listed open yet; land it again`);
}

async function merged(
	github: GitHub,
	pull: PullRequest,
	url: string,
	body: string,
	branch: string,
	base: string,
	trunk: string,
): Promise<void> {
	const quest = branchQuest(branch);
	if (base !== trunk) throw new Refusal(`${url} retires ${quest} only on ${trunk}, not ${base}`);
	const number = retires(body, pull);
	if (number === null)
		throw new Refusal(
			`${url} retires ${quest} but names no PR of ${branch} that must merge into another base first`,
		);
	const row = object(await (await github.request(`${repositoryPath(pull)}/pulls/${number}`)).json());
	const into = string(object(row.base).ref);
	const from = string(object(row.head).ref);
	const named = string(row.html_url);
	if (from !== branch || into === trunk)
		throw new Refusal(
			`${url} retires ${quest}, but ${named} is from ${from} into ${into}, not ${branch} into another base`,
		);
	if ((await landedHeads(github, pull, row)).length === 0)
		throw new Refusal(`${url} retires ${quest} only once ${named} merges into ${into}; it has not`);
}
