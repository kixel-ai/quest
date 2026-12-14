// `quest start`: claim a ready quest by pushing an empty claim commit to its
// branch and opening a draft PR from it right away, and release that claim
// while nothing but the claim commit is on the branch.
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { type Claim, type OpenPull, Refusal, questBranch } from "@kixel-ai/quest-core/core";
import {
	type ClaimDependencies,
	type Hosting,
	type Target,
	type Upstream,
	defaultBranch,
	ensure,
	forgeMerged,
	held,
	remoteBranches,
	upstream,
	upstreamRefs,
	upstreamTip,
} from "./claims";
import { agentHeld } from "./agent";
import { GitError, git } from "./git";
import { requireRemote } from "./github";
import { ago } from "@kixel-ai/quest-core/github/hold";
import { Worktrees, branchCheckout, canonical, derivedDefaults, mainCheckout, waiting } from "./worktree";
import { mergedPull, mergedPulls, pullsFrom, reaches } from "@kixel-ai/quest-core/github/claims";

export interface Started {
	branch: string;
	/** The claim commit, also the local branch's tip when that branch was free. */
	sha: string;
	/** The draft PR; `null` off GitHub. */
	url: string | null;
	/**
	 * The directory in a worktree on `branch` that matches the one `quest start` ran in, to work in, when that
	 * checkout stayed on the default branch, or another worktree already had the branch checked out; `null` when
	 * it moved onto the claim.
	 */
	worktree: string | null;
}

/** The refusal for a quest the upstream default branch lacks: finished upstream, or not merged yet. */
export function notUpstream(path: string): Refusal {
	return new Refusal(`${path} is not on the upstream default branch; update your checkout`);
}

function conflicts(branch: string, name: string): boolean {
	return branch.startsWith(`${name}/`) || name.startsWith(`${branch}/`);
}

/**
 * Claim `path`, a quest ready in the target's upstream tree. Throws `Refusal`
 * when someone else holds it or the upstream tree lacks it. A branch left by
 * a merged PR holds nothing, so the claim replaces it with a lease on its tip.
 */
export async function startQuest(
	root: string,
	{ remote, up, base, branches, tree, onto }: Target,
	path: string,
	title: string,
	deps: ClaimDependencies,
): Promise<Started> {
	const branch = questBranch(path);
	if (!tree.docs.some((doc) => doc.path === path)) throw notUpstream(path);
	const { claims, landed } = await held(root, up, [branch], branches);
	const [claim] = claims;
	if (claim) throw new Refusal(`${path} is held by ${describe(claim.branch, claim.pull, Date.now())}`);
	// The claim builds on the chosen branch, such as a release, while readiness and the claim ref stay the default branch's.
	const parent = onto?.tip ?? base;
	const into = onto?.branch ?? null;
	// Decided before the push, so a refusal leaves no claim behind.
	const conflict = git(root, ["for-each-ref", "--format=%(refname:strip=2)", "refs/heads/quest"])
		.split("\n")
		.find((name) => conflicts(branch, name));
	if (conflict)
		throw new Refusal(
			`local branch ${conflict} conflicts with ${branch}; stop and report this without deleting or renaming it`,
		);
	const stale = await staleLocal(root, up, parent, into, branch);
	const holder = checkedOut(root).get(`refs/heads/${branch}`);
	if (holder !== undefined && !existsSync(holder))
		throw new Refusal(
			`local branch ${branch} is checked out in ${holder}, which no longer exists; run git worktree prune, or move it back, then start again`,
		);
	// A nonce keeps two claimers on the same base, identity, and second from building the same commit.
	const nonce = randomBytes(8).toString("hex");
	const sha = git(root, [
		"commit-tree",
		`${parent}^{tree}`,
		"-p",
		parent,
		"-m",
		`chore(quest): claim ${path}`,
		"-m",
		`Quest-Claim: ${nonce}`,
	]);
	// Before the push, so a local edit the restart would overwrite leaves no claim behind.
	if (stale !== null && holder !== undefined) {
		const module = movedSubmodule(holder, stale, sha);
		if (module !== null) {
			throw new Refusal(
				`local branch ${branch} is checked out in ${holder} with submodule ${module} at a pin the base has moved; ` +
					`remove that worktree and the branch, then start again`,
			);
		}
		git(holder, ["read-tree", "-m", "-u", "--dry-run", stale, sha]);
	}
	// The lease expects the landed tip, or no branch at all.
	try {
		push(
			root,
			remote,
			[`--force-with-lease=refs/heads/${branch}:${landed.get(branch) ?? ""}`, `${sha}:refs/heads/${branch}`],
			`someone pushed ${branch} first`,
		);
	} catch (error) {
		if (error instanceof Refusal) throw error;
		const message = await obstructed(root, up, remote, path, branch);
		throw message === null ? error : new Refusal(message);
	}

	let url: string | null = null;
	if (up.github === null) {
		deps.warn(`${remote} is not on GitHub, so the claim branch was pushed without a PR`);
	} else {
		url = await openDraft(root, up.github, remote, path, title, branch, sha, into);
	}

	let worktree: string | null;
	try {
		if (stale !== null) restart(root, branch, stale, sha);
		// The repository the claim was pushed to, such as a fork, names the default branch; it may differ from the upstream's.
		const top = await place(root, defaultBranch(root, up.push), branch, sha, deps);
		// A quest tree below the repository root is found again at the same place in the worktree.
		worktree = top === null ? null : join(top, git(root, ["rev-parse", "--show-prefix"]).replace(/\/$/, ""));
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(
			`claimed ${path}${url === null ? "" : ` at ${url}`}, but no checkout is on ${branch}: ${message}`,
		);
	}
	return { branch, sha, url, worktree };
}

/**
 * The tip of a local `branch` left by an earlier PR that landed, which the claim starts over from the base
 * instead of resuming, or `null` when there is none or it is an earlier attempt to resume. A tip the base
 * holds, or that a merged PR from the branch had as its head or below it, has nothing the base lacks; a squash
 * merge leaves the base without the PR's commits, so only the forge says. A tip with commits past a merged
 * PR's head holds work no PR landed, and is refused rather than discarded.
 */
async function staleLocal(
	root: string,
	up: Upstream,
	base: string,
	into: string | null,
	branch: string,
): Promise<string | null> {
	const ref = `refs/heads/${branch}`;
	if (!succeeds(root, ["rev-parse", "--verify", "--quiet", ref])) return null;
	const tip = git(root, ["rev-parse", ref]);
	if (succeeds(root, ["merge-base", "--is-ancestor", tip, base])) return tip;
	// A released empty claim built on another branch, as when a claim on the default branch is retried with --base,
	// holds nothing, and resuming it would carry that branch's commits into the PR.
	const parents = git(root, ["rev-list", "--parents", "-n", "1", tip]).split(" ").slice(1);
	if (
		parents.length === 1 &&
		git(root, ["rev-parse", `${tip}^{tree}`]) === git(root, ["rev-parse", `${parents[0]}^{tree}`]) &&
		/^Quest-Claim: /m.test(git(root, ["log", "-1", "--format=%B", tip])) &&
		!succeeds(root, ["merge-base", "--is-ancestor", parents[0], base])
	)
		return tip;
	const github = up.github;
	if (github === null) return null;
	// Only landings on the branch the claim builds on count: a PR merged into another may not have reached it.
	const target = into ?? github.defaultBranch;
	const merged = (await mergedPulls(github.client, github.repository, github.head, branch)).filter(
		({ base: landed }) => landed === target,
	);
	const local = merged.filter(({ head }) => succeeds(root, ["cat-file", "-e", `${head}^{commit}`]));
	if (local.some(({ head }) => succeeds(root, ["merge-base", "--is-ancestor", tip, head]))) return tip;
	// A head this clone never fetched, as when the queue pushed a fix before merging, is compared on the forge.
	for (const { head } of merged) {
		if (!local.some((each) => each.head === head) && (await reaches(github.client, github.repository, tip, head)))
			return tip;
	}
	const beyond = local.find(({ head }) => succeeds(root, ["merge-base", "--is-ancestor", head, tip]));
	if (beyond) {
		throw new Refusal(
			`local branch ${branch} has commits after ${beyond.url} merged, which no merged PR covers; ` +
				`push or save them elsewhere, then delete the branch and run quest start again`,
		);
	}
	return null;
}

/** An initialized submodule of `worktree` whose pin differs between `from` and `to`, which a restart would not move, or `null`. */
function movedSubmodule(worktree: string, from: string, to: string): string | null {
	const fields = git(worktree, ["diff", "--raw", "--no-renames", "--ignore-submodules=none", "-z", from, to]).split(
		"\0",
	);
	// Each change is a header of modes and hashes, then its path.
	for (let i = 0; i + 1 < fields.length; i += 2) {
		const [before, after] = fields[i].slice(1).split(" ");
		if ((before === "160000" || after === "160000") && existsSync(join(worktree, fields[i + 1], ".git")))
			return fields[i + 1];
	}
	return null;
}

/** Move the stale local `branch`, at `tip`, onto the claim `sha`, in the worktree that has it checked out or else in place. */
function restart(root: string, branch: string, tip: string, sha: string): void {
	const ref = `refs/heads/${branch}`;
	const holder = checkedOut(root).get(ref);
	// First, so a session that moved the branch since the lookup, which verified only this tip, fails before any file changes.
	git(root, ["update-ref", ref, sha, tip]);
	if (holder === undefined) return;
	try {
		// A two-way merge keeps staged and unstaged changes, and fails rather than lose a conflicting one.
		git(holder, ["read-tree", "-m", "-u", tip, sha]);
	} catch (error) {
		git(root, ["update-ref", ref, tip, sha]);
		throw error;
	}
}

/**
 * Why `remote` refused `branch`, when a branch there is in its way: git cannot hold a branch whose
 * name is another's directory, as `quest/m1/epic` is for `quest/m1/epic/one`. Each such branch is
 * named, with whether it is a merged PR's head, and left alone. `null` when nothing is in the way.
 */
async function obstructed(
	root: string,
	up: Upstream,
	remote: string,
	path: string,
	branch: string,
): Promise<string | null> {
	const parts = branch.split("/");
	const patterns = parts.slice(1).map((_, i) => `refs/heads/${parts.slice(0, i + 1).join("/")}`);
	let listing: string;
	try {
		listing = git(root, ["ls-remote", up.push, ...patterns, `refs/heads/${branch}/*`]);
	} catch {
		return null;
	}
	const found = listing
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => {
			const [tip, ref] = line.split("\t");
			return { tip, name: ref.replace(/^refs\/heads\//, "") };
		})
		// ls-remote matches patterns against the end of a ref, so keep only the exact ancestors and descendants.
		.filter(({ name }) => conflicts(branch, name));
	if (found.length === 0) return null;
	const github = up.github;
	const states = await Promise.all(
		found.map(async ({ tip, name }) => {
			if (github === null) return `- ${name}: whether it is a merged PR's head is unknown off GitHub`;
			const url = await mergedPull(
				github.client,
				github.repository,
				github.head,
				name,
				tip,
				github.defaultBranch,
			);
			return `- ${name}: ${url === null ? "not a merged PR's head" : `the head of ${url}, which merged`}`;
		}),
	);
	return [
		`${path} cannot be claimed: git cannot hold ${branch} on ${remote} beside a branch named after its directory or inside it:`,
		...states,
		"Stop and report this; do not delete or rename a branch in the way.",
	].join("\n");
}

/**
 * Put work on the claim's branch without moving a checkout off the default branch: a checkout on it,
 * such as the main clone, is left alone, and the branch's worktree is returned, the one that already
 * has it checked out or else one `quest worktree` owns under `.worktrees/`. Any other checkout is put
 * on the claim, and `null` is returned.
 */
async function place(
	root: string,
	trunk: string,
	branch: string,
	sha: string,
	deps: ClaimDependencies,
): Promise<string | null> {
	const warn = deps.warn;
	if (head(root) !== `refs/heads/${trunk}`) {
		return checkout(root, branch, sha, warn);
	}
	const worktrees = new Worktrees(undefined, undefined, {
		merged: forgeMerged(deps),
		inUse: (path) => agentHeld(path),
	});
	const held = checkedOut(root).get(`refs/heads/${branch}`);
	if (held !== undefined) {
		// A quest worktree an earlier release left is marked active again.
		const owned = await waiting(() => worktrees.registered(canonical(held)));
		if (owned) await waiting(() => worktrees.restore(owned.id));
		checkout(held, branch, sha, warn);
		return held;
	}
	const main = mainCheckout(root);
	const name = branchCheckout(branch);
	const earlier = await waiting(() => worktrees.registered(join(main, ".worktrees", name)));
	let path: string;
	if (earlier) {
		path = (await waiting(() => worktrees.restore(earlier.id))).path;
	} else {
		const { reserve, scratch } = derivedDefaults(main);
		path = (await worktrees.create(main, name, reserve, sha, scratch)).path;
	}
	const ref = `refs/heads/${branch}`;
	if (succeeds(path, ["rev-parse", "--verify", "--quiet", ref])) {
		// The branch is checked out nowhere, so this worktree can take it; its tip is not moved.
		const switched = succeeds(path, ["switch", "--quiet", branch]);
		const restarted = git(path, ["rev-parse", ref]) === sha;
		// A worktree left off the claim's branch is no place to work.
		if (!switched && restarted) throw new Error(`could not switch ${path} to ${branch}`);
		// A stale branch the claim already restarted holds nothing to resume.
		if (!restarted)
			warn(
				`claimed, but local branch ${branch} already exists from an earlier attempt; ` +
					`${switched ? `it is checked out in ${path}; ` : `switch ${path} to it, `}` +
					`merge the claim commit ${sha} into it, and resume that work before pushing`,
			);
	} else if (!succeeds(path, ["switch", "--quiet", "-c", branch, sha])) {
		throw new Error(`could not switch ${path} to a new ${branch}`);
	}
	return path;
}

/** The ref `root`'s HEAD names, or `null` when detached. */
function head(root: string): string | null {
	try {
		return git(root, ["symbolic-ref", "-q", "HEAD"]);
	} catch {
		return null;
	}
}

/** Each branch ref checked out in one of the repository's worktrees, with that worktree's path. */
function checkedOut(root: string): Map<string, string> {
	const found = new Map<string, string>();
	for (const entry of git(root, ["worktree", "list", "--porcelain", "-z"]).split("\0\0")) {
		const lines = entry.split("\0");
		const path = lines.find((line) => line.startsWith("worktree "))?.slice(9);
		const ref = lines.find((line) => line.startsWith("branch "))?.slice(7);
		if (path !== undefined && ref !== undefined) found.set(ref, path);
	}
	return found;
}

/**
 * Put the checkout on the claim, so work lands on the quest's branch. The claim
 * changes no files, so this carries uncommitted changes along. Whatever cannot
 * be done safely is left as a warning saying what to run. Returns the other worktree
 * that has the branch checked out, where the work goes instead, or `null`.
 */
function checkout(root: string, branch: string, sha: string, warn: (message: string) => void): string | null {
	const ref = `refs/heads/${branch}`;
	const other = head(root) === ref ? undefined : checkedOut(root).get(ref);
	if (other !== undefined) {
		if (git(other, ["rev-parse", "HEAD"]) !== sha) {
			warn(
				`claimed, but local branch ${branch} already exists from an earlier attempt; ` +
					`it is checked out in ${other}; merge the claim commit ${sha} into it, and resume that work before pushing`,
			);
		}
		return other;
	}
	if (head(root) === ref) {
		// Already on the quest's branch, as after `git worktree add -b`: catch it up to the claim.
		if (!succeeds(root, ["merge", "--ff-only", "--quiet", sha])) {
			warn(`${branch} has diverged from the claim commit; merge ${sha} into it before pushing`);
		}
	} else {
		const exists = succeeds(root, ["rev-parse", "--verify", "--quiet", ref]);
		// A stale branch the claim already restarted is at the claim, holding nothing to resume.
		if (exists && git(root, ["rev-parse", ref]) !== sha) {
			warn(
				`claimed, but local branch ${branch} already exists from an earlier attempt; ` +
					`switch to it, merge the claim commit ${sha} into it, and resume that work before pushing`,
			);
		} else if (!succeeds(root, ["switch", "--quiet", ...(exists ? [branch] : ["-c", branch, sha])])) {
			if (!exists) git(root, ["update-ref", ref, sha, ""]);
			warn(`created ${branch} but could not switch to it; run git switch ${branch}`);
		}
	}
	return null;
}

/** Open the draft PR, then keep it only if it is the earliest open PR on the branch. */
async function openDraft(
	root: string,
	hosting: Hosting,
	remote: string,
	path: string,
	title: string,
	branch: string,
	sha: string,
	into: string | null,
): Promise<string> {
	const { repository, head, defaultBranch } = hosting;
	const body = `Claims [${path}](${hosting.link(path)}).`;
	const writes = hosting.writes();
	let created: OpenPull;
	let forge: Awaited<ReturnType<Hosting["forge"]>>;
	try {
		// Before the PR exists, so a forge that cannot be chosen takes the branch back rather than leaving a PR behind.
		forge = await hosting.forge();
		created = await writes.open({
			repository,
			head,
			branch,
			base: into ?? defaultBranch,
			title: title.replace(/^\[(XS|S|M|L|XL)\] /, ""),
			body,
			draft: true,
		});
	} catch (error) {
		// Without its PR the claim is invisible on the forge, so take the branch back.
		deleteBranch(root, remote, branch, sha);
		throw error;
	}

	// Two claimers on different repositories, such as forks, both push; the earliest PR wins. The list may predate
	// this PR's webhook, so the created PR joins it here rather than being looked for.
	let listed: OpenPull[];
	try {
		listed = (await forge.pulls(repository)).value;
	} catch (error) {
		// Unchecked, the claim may be a later one's, so take it back whole, as a refused open does.
		try {
			deleteBranch(root, remote, branch, sha);
			await writes.close({ ...repository, number: created.number });
		} catch (cleanup) {
			// Both matter: why the check failed, such as when to retry, and what was left behind.
			throw new Error(
				`${(error as Error).message}; taking back the claim on ${created.url} then failed: ${(cleanup as Error).message}`,
				{ cause: error },
			);
		}
		throw error;
	}
	const open = pullsFrom(listed, branch);
	const first = pullsFrom([...open.filter((pull) => pull.number !== created.number), created], branch)[0];
	if (first.number !== created.number) {
		deleteBranch(root, remote, branch, sha);
		await writes.close({ ...repository, number: created.number });
		throw new Refusal(`${first.url} claimed ${path} first; closed ${created.url}`);
	}
	return created.url;
}

export interface Released {
	branch: string;
	/** The PRs closed with it. */
	closed: string[];
}

/**
 * Release the claim on `path`: delete its branch on `remote` with a lease on
 * the claim commit, then close its open PR. Refuses once the branch has work on it.
 */
export async function releaseQuest(
	root: string,
	path: string,
	remote: string,
	deps: ClaimDependencies,
	onto: string | null = null,
): Promise<Released> {
	const branch = questBranch(path);
	const up = await upstream(root, requireRemote(root, remote), deps);
	const tip = remoteBranches(root, up.push).get(branch);
	if (!tip) throw new Error(`${remote} has no branch ${branch} to release`);
	ensure(root, up.push, tip);
	const pulls: OpenPull[] = [];
	const hosting = up.github;
	if (hosting) {
		const head = `${hosting.head.owner}/${hosting.head.repo}`.toLowerCase();
		const open = (await (await hosting.forge()).pulls(hosting.repository)).value;
		pulls.push(...pullsFrom(open, branch).filter((pull) => pull.head?.toLowerCase() === head));
	}
	// Without --base, the claim's open PR names the branch it builds on.
	const into = onto ?? pulls[0]?.base ?? null;
	const base = into === null ? upstreamRefs(root, up.git).base : upstreamTip(root, up.git, into);
	const parents = git(root, ["rev-list", "--parents", "-n", "1", tip]).split(" ").slice(1);
	// Only the claim itself: one empty commit straight on the branch it builds on, not one following pushed work.
	const claim =
		parents.length === 1 &&
		git(root, ["rev-parse", `${tip}^{tree}`]) === git(root, ["rev-parse", `${parents[0]}^{tree}`]) &&
		succeeds(root, ["merge-base", "--is-ancestor", parents[0], base]);
	if (!claim) {
		throw new Refusal(
			`${branch} on ${remote} has work beyond its empty claim commit; close its PR yourself to abandon that work`,
		);
	}
	// Deleting first means the lease decides: a push since the check keeps both the branch and its PR.
	deleteBranch(root, remote, branch, tip);
	if (hosting) for (const pull of pulls) await hosting.writes().close({ ...hosting.repository, number: pull.number });
	return { branch, closed: pulls.map((pull) => pull.url) };
}

/** A claim for a person deciding whether to wait, take it over, or pick other work. */
export function describe(branch: string, pull: OpenPull | null, now: number): string {
	if (pull === null) return `branch ${branch}, with no open PR`;
	// A draft without the hand-back heading is still its starter's; the others wait on the maintainer.
	const state = !pull.draft ? "ready for review" : pull.handedBack ? "draft, waiting" : "draft";
	return `${pull.url} (${state}, last active ${ago(now, pull.updated)})`;
}

/**
 * What `quest unblocked --unclaimed` says of the quests at `paths` that `claims` hold, one line each: writers'
 * claims first, then each contributor's together under a line naming them and their newest activity, so whoever
 * reads it can decide once per author whether to take their quests over.
 */
export function skipped(paths: string[], claims: Claim[], now: number): string[] {
	const byBranch = new Map(claims.map((claim) => [claim.branch, claim]));
	const lines: string[] = [];
	const contributors = new Map<string, { path: string; claim: Claim; pull: OpenPull }[]>();
	for (const path of paths) {
		const claim = byBranch.get(questBranch(path));
		if (claim === undefined) continue;
		if (claim.contributor === null || claim.pull === null) {
			lines.push(`skipped ${path}: held by ${describe(claim.branch, claim.pull, now)}`);
			continue;
		}
		const held = contributors.get(claim.contributor) ?? [];
		held.push({ path, claim, pull: claim.pull });
		contributors.set(claim.contributor, held);
	}
	for (const [author, held] of [...contributors].sort(([a], [b]) => a.localeCompare(b))) {
		const newest = Math.max(...held.map(({ pull }) => pull.updated));
		const count = held.length === 1 ? "1 quest" : `${held.length} quests`;
		lines.push(
			`skipped ${count} held by contributor ${author}, who cannot push to the upstream (last active ${ago(now, newest)}):`,
		);
		for (const { path, claim } of held) lines.push(`  ${path}: ${describe(claim.branch, claim.pull, now)}`);
	}
	return lines;
}

/** Delete `branch` on `remote` only while its tip is still `sha`. */
function deleteBranch(root: string, remote: string, branch: string, sha: string): void {
	push(
		root,
		remote,
		[`--force-with-lease=refs/heads/${branch}:${sha}`, `:refs/heads/${branch}`],
		`${branch} moved on ${remote}, so it was kept`,
	);
}

/**
 * Push, forcing only where a lease in `args` allows. A rejection, which means the remote ref is not what
 * this push expects, is a `Refusal` with `rejected`; anything else fails.
 */
function push(root: string, remote: string, args: string[], rejected: string): void {
	try {
		git(root, ["push", "--porcelain", remote, ...args]);
	} catch (error) {
		if (!(error instanceof GitError)) throw error;
		const { stdout, stderr } = error;
		// --porcelain reports each ref on stdout: `!` and `[rejected]` for a ref that is not as expected.
		if (/^!\t.*\t\[rejected\]/m.test(stdout)) throw new Refusal(rejected);
		// stderr may hold only the remote's chatter, so add each refused ref's reason from stdout.
		const refused = stdout.split("\n").filter((line) => line.startsWith("!"));
		const detail = [stderr.trim(), ...refused].filter((line) => line !== "").join("\n");
		throw new Error(`git push to ${remote} failed: ${detail}`);
	}
}

/** Whether a git command exits zero. */
function succeeds(root: string, args: string[]): boolean {
	try {
		git(root, args);
		return true;
	} catch {
		return false;
	}
}
