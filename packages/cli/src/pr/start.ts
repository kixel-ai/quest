// `quest start`: claim a ready quest by pushing an empty claim commit to its
// branch and opening a draft PR from it right away, and release that claim
// while nothing but the claim commit is on the branch.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { promisify } from "node:util";
import { questBranch, type Size, size as sizeOf } from "@kixel-ai/quest-core/doc";
import { type Claim, type OpenPull, Refusal } from "@kixel-ai/quest-core/forge";
import { commitReader, conventionalTitles } from "@kixel-ai/quest-core/manifest-parse";
import { type Parked, parkedAt } from "@kixel-ai/quest-core/parked";
import { titleRefused } from "@kixel-ai/quest-core/pr-policy";
import { mergedPull, mergedPulls, openPullRequests, pullsFrom, reaches } from "@kixel-ai/quest-github/claims";
import type { GitHubReader } from "@kixel-ai/quest-github/client";
import { ago } from "@kixel-ai/quest-github/hold";
import { discoveryEnv, GitError, git } from "../sys/git";
import { nativeRealpath } from "../sys/path";
import {
	type ClaimDependencies,
	defaultBranch,
	ensure,
	type Hosting,
	held,
	remoteBranches,
	remoteTip,
	same,
	type Target,
	type Upstream,
	upstream,
	upstreamRefs,
	upstreamTip,
} from "./claims";
import { requireRemote } from "./github";
import { landingCheck } from "./landed";
import { worktreeLocation } from "./worktree-root";
import { GitHubWrites } from "./writes";

/** A claim as it stands on the remote, before any checkout is on it. */
export interface Claimed {
	branch: string;
	/** The claim commit, also the local branch's tip when that branch was free. */
	sha: string;
	/** The PR's first commit, which names its starter's hold: `sha`, unless the claim resumes parked work. */
	first: string;
	/** The draft PR; `null` off GitHub, as is `repositoryId`, the GitHub ID of the repository it is in. */
	url: string | null;
	repositoryId: number | null;
}

export interface Started extends Claimed {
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
 * `claimed` runs once the claim stands, before a checkout that may fail, so its owner is on record either way.
 */
export async function startQuest(
	root: string,
	target: Target,
	path: string,
	title: string,
	deps: ClaimDependencies,
	claimed: (claim: Claimed) => Promise<void> = async () => undefined,
): Promise<Started> {
	const { remote, up, base, branches, tree, onto } = target;
	const branch = questBranch(path);
	const doc = tree.docs.find((each) => each.path === path);
	if (doc === undefined) throw notUpstream(path);
	const { claims, landed } = await held(root, up, [branch], deps, branches);
	const [claim] = claims;
	if (claim) throw new Refusal(`${path} is held by ${describe(claim.branch, claim.pull, Date.now())}`);
	const parked = resumable(root, target, path, parkedAt(doc), deps);
	// The claim builds on the chosen branch, such as a release, while readiness and the claim ref stay the default branch's.
	const parent = parked?.sha ?? onto?.tip ?? base;
	const into = onto?.branch ?? null;
	// Decided before the push, so a refusal leaves no claim behind.
	const conflict = git(root, ["for-each-ref", "--format=%(refname:strip=2)", "refs/heads/quest"])
		.split("\n")
		.find((name) => conflicts(branch, name));
	if (conflict)
		throw new Refusal(
			`local branch ${conflict} conflicts with ${branch}; stop and report this without deleting or renaming it`,
		);
	const stale = await staleLocal(root, target, branch, parked, deps);
	const holder = checkedOut(root).get(`refs/heads/${branch}`);
	if (holder !== undefined && !existsSync(holder))
		throw new Refusal(
			`local branch ${branch} is checked out in ${holder}, which no longer exists; run git worktree prune, or move it back, then start again`,
		);
	// Validate a new linked worktree before publishing the claim. Keep the later resolution in `place` too, since a
	// configured mount may disappear between this check and `git worktree add`.
	if (holder === undefined && head(root) === `refs/heads/${defaultBranch(root, up.push)}`)
		worktreeLocation(mainCheckout(root), branch);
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
		`Quest-Claim: ${nonce}${parked === null ? "" : `\n${PARKED}: ${parked.branch} @ ${parked.sha}`}`,
	]);
	const first =
		parked === null ? sha : git(root, ["rev-list", "--reverse", "--topo-order", `${base}..${sha}`]).split("\n")[0]!;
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
		const message = await obstructed(root, up, remote, path, branch, deps);
		throw message === null ? error : new Refusal(message);
	}

	// A quest's heading is plain English, so it may not be a title the base takes.
	const name = title.replace(/^\[(XS|S|M|L|XL)\] /, "");
	let url: string | null = null;
	if (up.github === null) {
		deps.warn(`${remote} is not on GitHub, so the claim branch was pushed without a PR`);
	} else {
		url = await openDraft(root, up.github, remote, path, name, sizeOf(doc), branch, sha, into, parked, deps);
	}
	const standing = { branch, sha, first, url, repositoryId: up.github?.repositoryId ?? null };
	await claimed(standing);
	if (up.github !== null) {
		// Only says early what `quest pr ready` will ask for, so a base that cannot be read never fails the claim.
		try {
			const policy = conventionalTitles(commitReader((args) => git(root, args), onto?.tip ?? base));
			const problem = titleRefused({ title: name, titlePolicy: policy });
			if (problem !== null) deps.warn(`${url}: ${problem.replace("<pr>", () => url!)}, before quest pr ready`);
		} catch (error) {
			deps.warn(
				`claimed, but whether the base takes the title of ${url} is unknown: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		// The claim now keeps the work. A fork leaves the upstream's branch, which a release then finds in place.
		if (parked !== null && same(up.github.head, up.github.repository)) {
			try {
				deleteBranch(root, remote, parked.branch, parked.sha);
			} catch (error) {
				deps.warn(
					`claimed, but ${parked.branch} was not deleted: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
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
			`claimed ${path}${url === null ? "" : ` at ${url}`}, but no checkout is on ${branch}: ${message}\n` +
				`The claim is this session's. Fix that, then continue with git fetch ${remote} ${branch} and git worktree add <directory> ${branch}, ` +
				`or give it up with ${releasing(path, remote, into)}${url === null ? "" : `. Once this session ends, another takes it with quest pr hold ${url} --takeover=ended`}`,
		);
	}
	return { ...standing, worktree };
}

/** The trailer of a claim commit that resumes parked work, naming the branch and commit to restore on release. */
const PARKED = "Quest-Parked";

/** The parked work a claim on `path` starts from, fetched, or null when its quest names none that is still there. */
function resumable(
	root: string,
	{ up, onto }: Target,
	path: string,
	parked: Parked | null,
	deps: ClaimDependencies,
): Parked | null {
	if (parked === null) return null;
	const tip = remoteTip(root, up.git, parked.branch);
	if (tip === null) {
		// As after a claim that resumed it landed part of the quest.
		deps.warn(`${path} names ${parked.branch}, which is gone, so the claim starts without that work`);
		return null;
	}
	if (tip !== parked.sha)
		throw new Refusal(
			`${path} was parked at ${parked.sha}, but ${parked.branch} is at ${tip}; make its Parked: line and that branch agree, then start again`,
		);
	if (onto !== null)
		throw new Refusal(
			`${path} resumes ${parked.branch}, built on the default branch, so it cannot start on ${onto.branch}`,
		);
	ensure(root, up.git, tip);
	deps.warn(
		`resuming ${parked.branch} at ${tip}${parked.pull === null ? "" : ` from ${parked.pull}`}; merge the base before continuing`,
	);
	return parked;
}

/** A tip landed on either the default or selected branch can restart. Squash merges need forge evidence. */
async function staleLocal(
	root: string,
	{ up, base, onto }: Target,
	branch: string,
	parked: Parked | null,
	deps: ClaimDependencies,
): Promise<string | null> {
	const ref = `refs/heads/${branch}`;
	if (!succeeds(root, ["rev-parse", "--verify", "--quiet", ref])) return null;
	const tip = git(root, ["rev-parse", ref]);
	if (succeeds(root, ["merge-base", "--is-ancestor", tip, base])) return tip;
	if (onto && succeeds(root, ["merge-base", "--is-ancestor", tip, onto.tip])) return tip;
	// The claim carries all of it, as in the clone that parked it.
	if (parked && succeeds(root, ["merge-base", "--is-ancestor", tip, parked.sha])) return tip;
	// An untouched empty claim commit (same-base or cross-base) holds no work beyond its base.
	// A claim that resumed parked work restarts only while the base or resumed parked tip still carries its parent.
	const parents = git(root, ["rev-list", "--parents", "-n", "1", tip]).split(" ").slice(1);
	if (
		parents.length === 1 &&
		git(root, ["rev-parse", `${tip}^{tree}`]) === git(root, ["rev-parse", `${parents[0]}^{tree}`])
	) {
		const message = git(root, ["log", "-1", "--format=%B", tip]);
		if (/^Quest-Claim: /m.test(message)) {
			const hasParked = new RegExp(`^${PARKED}: `, "m").test(message);
			if (
				!hasParked ||
				succeeds(root, ["merge-base", "--is-ancestor", parents[0], base]) ||
				(onto !== null && succeeds(root, ["merge-base", "--is-ancestor", parents[0], onto.tip])) ||
				(parked !== null && succeeds(root, ["merge-base", "--is-ancestor", parents[0], parked.sha]))
			)
				return tip;
		}
	}
	const github = up.github;
	if (github === null) return null;
	const reader = await deps.reader(github.repository);
	const merged = (await mergedPulls(reader, github.repository, github.head, branch)).filter(
		({ base: landed }) => landed === github.defaultBranch || landed === onto?.branch,
	);
	const local = merged.filter(({ head }) => succeeds(root, ["cat-file", "-e", `${head}^{commit}`]));
	if (local.some(({ head }) => succeeds(root, ["merge-base", "--is-ancestor", tip, head]))) return tip;
	// A head this clone never fetched, as when the queue pushed a fix before merging, is compared on the forge.
	for (const { head } of merged) {
		if (!local.some((each) => each.head === head) && (await reaches(reader, github.repository, tip, head))) return tip;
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
	deps: ClaimDependencies,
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
				await deps.reader(github.repository),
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

function resume(sha: string): string {
	return `do not merge divergent histories; replay only the intended work onto the claim commit ${sha} before pushing`;
}

/**
 * Put work on the claim's branch without moving a checkout off the default branch: a checkout on it,
 * such as the main clone, is left alone, and the branch's worktree is returned, the one that already
 * has it checked out or else one under `.worktrees/`. Any other checkout is put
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
	const held = checkedOut(root).get(`refs/heads/${branch}`);
	if (held !== undefined) {
		checkout(held, branch, sha, warn);
		return held;
	}
	const main = mainCheckout(root);
	const location = worktreeLocation(main, branch);
	const path = location.path;
	const ref = `refs/heads/${branch}`;
	const resumable = succeeds(main, ["rev-parse", "--verify", "--quiet", ref]);
	const target = resumable ? ref : sha;
	const existing = lstatSync(path, { throwIfNoEntry: false });
	if (existing) {
		// A released claim may have been detached. Never switch an unrelated checkout or adopt a stale directory.
		if (
			!existing.isDirectory() ||
			!existsSync(join(path, ".git")) ||
			head(path) !== null ||
			canonical(git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"])) !==
				canonical(git(main, ["rev-parse", "--path-format=absolute", "--git-common-dir"])) ||
			canonical(git(path, ["rev-parse", "--show-toplevel"])) !== canonical(path) ||
			(!succeeds(path, ["merge-base", "--is-ancestor", "HEAD", target]) && !emptyClaim(path, "HEAD", sha))
		)
			throw new Error(`refusing to adopt an existing checkout: ${path}`);
		git(path, ["switch", "--detach", "--quiet", "--no-overwrite-ignore", target]);
	} else {
		if (location.insideMain) exclude(main, dirname(path));
		git(main, ["worktree", "add", "--detach", path, target]);
	}
	// Attach the branch only after every clone succeeds. A retry must not mistake a partial checkout for a ready one.
	if (
		git(path, ["ls-files", "--stage", "-z"])
			.split("\0")
			.some((record) => record.startsWith("160000 "))
	) {
		const [args, env] = SUBMODULE_UPDATE;
		await promisify(execFile)("git", ["-C", path, ...args], {
			env: { ...discoveryEnv(), GIT_TERMINAL_PROMPT: "0", ...env },
			maxBuffer: 64 * 1024 * 1024,
		});
	}
	git(path, ["switch", "--quiet", "--no-overwrite-ignore", ...(resumable ? [branch] : ["-c", branch, sha])]);
	if (resumable && git(path, ["rev-parse", ref]) !== sha)
		warn(
			`claimed, but local branch ${branch} already exists from an earlier attempt; ` +
				`it is checked out in ${path}; ${resume(sha)}`,
		);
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
					`it is checked out in ${other}; ${resume(sha)}`,
			);
		}
		return other;
	}
	if (head(root) === ref) {
		// Already on the quest's branch, as after `git worktree add -b`: catch it up to the claim.
		if (!succeeds(root, ["merge", "--ff-only", "--quiet", sha])) {
			warn(`${branch} has diverged from the claim commit; ${resume(sha)}`);
		}
	} else {
		const exists = succeeds(root, ["rev-parse", "--verify", "--quiet", ref]);
		// A stale branch the claim already restarted is at the claim, holding nothing to resume.
		if (exists && git(root, ["rev-parse", ref]) !== sha) {
			warn(
				`claimed, but local branch ${branch} already exists from an earlier attempt; ` + `switch to it; ${resume(sha)}`,
			);
		} else if (!succeeds(root, ["switch", "--quiet", ...(exists ? [branch] : ["-c", branch, sha])])) {
			if (!exists) git(root, ["update-ref", ref, sha, ""]);
			warn(`created ${branch} but could not switch to it; run git switch ${branch}`);
		}
	}
	return null;
}

/** The command that releases the claim on `path` from where it was made. */
function releasing(path: string, remote: string, into: string | null): string {
	return `quest start --abort ${path}${remote === "origin" ? "" : ` --remote ${remote}`}${into === null ? "" : ` --base ${into}`}`;
}

/** Open the draft PR, then keep it only if it is the earliest open PR on the branch. */
async function openDraft(
	root: string,
	hosting: Hosting,
	remote: string,
	path: string,
	title: string,
	size: Size | null,
	branch: string,
	sha: string,
	into: string | null,
	parked: Parked | null,
	deps: ClaimDependencies,
): Promise<string> {
	const { repository, head, defaultBranch } = hosting;
	const resumes =
		parked === null ? "" : `\n\nResumes ${parked.pull ?? `\`${parked.branch}\``}, parked at ${parked.sha}.`;
	const models = size === null ? "" : `\n\n## Models\n\n- Size: ${size}`;
	const body = `Claims [${path}](${hosting.link(path)}).${resumes}${models}`;
	const writes = new GitHubWrites(deps.github(), landingCheck(root), deps.reader);
	/** Take the claim back, each step whatever became of the other, and say what is left of it for the user to undo. */
	const takeBack = async (created: OpenPull | null): Promise<string> => {
		const failed: string[] = [];
		const step = async (what: string, work: () => unknown) => {
			try {
				await work();
			} catch (error) {
				failed.push(`${what}: ${error instanceof Error ? error.message : String(error)}`);
			}
		};
		await step(`${branch} was not deleted from ${remote}`, () => deleteBranch(root, remote, branch, sha));
		if (created !== null)
			await step(`${created.url} was not closed`, () => writes.close({ ...repository, number: created.number }));
		return failed.length === 0
			? ""
			: `; taking back the claim then failed: ${failed.join("; ")}. Run ${releasing(path, remote, into)} to finish`;
	};
	/** `error`, with what taking the claim back left behind. */
	const undone = async (error: unknown, created: OpenPull | null): Promise<unknown> => {
		const left = await takeBack(created);
		if (left === "") return error;
		const message = `${error instanceof Error ? error.message : String(error)}${left}`;
		return error instanceof Refusal ? new Refusal(message) : new Error(message, { cause: error });
	};
	let created: OpenPull;
	let reader: GitHubReader;
	try {
		// Before the PR exists, so a reader that cannot be made takes the branch back rather than leaving a PR behind.
		reader = await deps.reader(repository);
		created = await writes.open({
			repository,
			head,
			branch,
			base: into ?? defaultBranch,
			title,
			body,
			draft: true,
		});
	} catch (error) {
		// Without its PR the claim is invisible on the forge, so take the branch back.
		throw await undone(error, null);
	}

	// Two claimers on different repositories, such as forks, both push; the earliest PR wins. The list may predate
	// this PR's webhook, so the created PR joins it here rather than being looked for.
	let listed: OpenPull[];
	try {
		listed = await openPullRequests(reader, repository);
	} catch (error) {
		// Unchecked, the claim may be a later one's, so take it back whole, as a refused open does.
		throw await undone(error, created);
	}
	const open = pullsFrom(listed, branch);
	const first = pullsFrom([...open.filter((pull) => pull.number !== created.number), created], branch)[0];
	if (first.number !== created.number) {
		const left = await takeBack(created);
		throw new Refusal(
			`${first.url} claimed ${path} first; ${left === "" ? "closed" : "gave up"} ${created.url}${left}`,
		);
	}
	return created.url;
}

/** An empty claim directly on the base holds no work to resume. */
function emptyClaim(root: string, tip: string, base: string): boolean {
	const parents = git(root, ["rev-list", "--parents", "-n", "1", tip]).split(" ").slice(1);
	return (
		parents.length === 1 &&
		git(root, ["rev-parse", `${tip}^{tree}`]) === git(root, ["rev-parse", `${parents[0]}^{tree}`]) &&
		succeeds(root, ["merge-base", "--is-ancestor", parents[0], base])
	);
}

/** The parked work a claim at `tip` resumed, when nothing was added to it since. */
function untouchedResume(root: string, tip: string): { branch: string; sha: string } | null {
	const match = new RegExp(`^${PARKED}: (parked/\\S+) @ ([0-9a-f]{40})$`, "m").exec(
		git(root, ["log", "-1", "--format=%B", tip]),
	);
	return match !== null && emptyClaim(root, tip, match[2]!) && git(root, ["rev-parse", `${tip}^`]) === match[2]
		? { branch: match[1]!, sha: match[2]! }
		: null;
}

export interface Released {
	branch: string;
	remote: string;
	/** Whether `branch` was deleted on `remote`; `false` when it was already gone and only its draft PR closed. */
	deleted: boolean;
	/** The PRs closed with it. */
	closed: string[];
	/** Whether `refs/heads/<branch>` remains locally. */
	localBranch: boolean;
	/** The local worktree checked out on `branch`, if any, kept for reuse or manual cleanup. */
	worktree: string | null;
}

/**
 * Release the claim on `path`: delete its branch on `remote` with a lease on
 * the claim commit, then close its open PR. Refuses once the branch has work on it. A claim that resumed parked work
 * first puts that work back on its `parked/*` branch. A branch already gone, as when an earlier release stopped
 * halfway, leaves only the PR to close. Local branches and worktrees are never deleted.
 */
export async function abortQuest(
	root: string,
	path: string,
	remote: string,
	deps: ClaimDependencies,
	onto: string | null = null,
): Promise<Released> {
	const branch = questBranch(path);
	const up = await upstream(root, requireRemote(root, remote), deps);
	const pushed = remoteBranches(root, up.push).get(branch);
	const pulls: OpenPull[] = [];
	const hosting = up.github;
	if (hosting) {
		const head = `${hosting.head.owner}/${hosting.head.repo}`.toLowerCase();
		const open = await openPullRequests(await deps.reader(hosting.repository), hosting.repository);
		pulls.push(...pullsFrom(open, branch).filter((pull) => pull.head?.toLowerCase() === head));
	}
	const tip = pushed ?? pulls.find((pull) => pull.draft)?.sha;
	if (tip === undefined) throw new Error(`${remote} has no branch ${branch} to release`);
	const closing = pushed === undefined ? pulls.filter((pull) => pull.draft && pull.sha === tip) : pulls;
	// GitHub keeps a PR's head after its branch is gone.
	ensure(root, pushed === undefined ? up.git : up.push, tip);
	// Without --base, the claim's open PR names the branch it builds on.
	const into = onto ?? pulls[0]?.base ?? null;
	const base = into === null ? upstreamRefs(root, up.git).base : upstreamTip(root, up.git, into);
	// Only the claim itself: one empty commit straight on the branch it builds on, not one following pushed work.
	const resumed = untouchedResume(root, tip);
	if (resumed === null && !emptyClaim(root, tip, base)) {
		throw new Refusal(
			`${branch} on ${remote} has work beyond its empty claim commit; close its PR yourself to abandon that work`,
		);
	}
	// Before the claim goes, so the work is never without a branch. A fork's claim never took the upstream's.
	if (resumed !== null && (hosting === null || same(hosting.head, hosting.repository)))
		keepParked(root, remote, resumed.branch, resumed.sha);
	// Deleting first means the lease decides: a push since the check keeps both the branch and its PR.
	if (pushed !== undefined) deleteBranch(root, remote, branch, tip);
	if (hosting) {
		const writes = new GitHubWrites(deps.github(), landingCheck(root), deps.reader);
		for (const pull of closing) await writes.close({ ...hosting.repository, number: pull.number });
	}
	const ref = `refs/heads/${branch}`;
	const localBranch = succeeds(root, ["rev-parse", "--verify", "--quiet", ref]);
	const holder = checkedOut(root).get(ref);
	return {
		branch,
		remote,
		deleted: pushed !== undefined,
		closed: closing.map((pull) => pull.url),
		localBranch,
		worktree: holder !== undefined && existsSync(holder) ? nativeRealpath(holder) : null,
	};
}

/** A claim for a person deciding whether to wait, take it over, or pick other work. */
function describe(branch: string, pull: OpenPull | null, now: number): string {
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

/**
 * Keep commit `sha`, which `remote` has, on its branch `branch`. Refuses to replace a tip that `sha` does not contain,
 * whose work would be lost.
 */
export function keepParked(root: string, remote: string, branch: string, sha: string): void {
	const tip = remoteTip(root, remote, branch);
	if (tip === sha) return;
	if (tip !== null) {
		ensure(root, remote, tip);
		if (!succeeds(root, ["merge-base", "--is-ancestor", tip, sha]))
			throw new Refusal(`${branch} on ${remote} already keeps other work at ${tip}; move it elsewhere, then try again`);
	}
	push(
		root,
		remote,
		[`--force-with-lease=refs/heads/${branch}:${tip ?? ""}`, `${sha}:refs/heads/${branch}`],
		`${branch} moved on ${remote}, so it was kept`,
	);
}

/** Delete `branch` on `remote` only while its tip is still `sha`. */
export function deleteBranch(root: string, remote: string, branch: string, sha: string): void {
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
export function push(root: string, remote: string, args: string[], rejected: string): void {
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

/**
 * Arguments that initialize every submodule recursively. On Git for Windows `git submodule` is a shell script
 * whose MSYS forks each cost as much as a whole Git command, so a nested update took over 30 s; there it runs the
 * builtin the script ends in (Git 2.38 and later), marking .gitmodules URLs as not from the user as the script
 * does, so `protocol.<name>.allow=user` still refuses them. Elsewhere the public command is fast and works on
 * older Git.
 */
const SUBMODULE_UPDATE: [string[], NodeJS.ProcessEnv] =
	process.platform === "win32"
		? [["submodule--helper", "update", "--init", "--recursive", "--"], { GIT_PROTOCOL_FROM_USER: "0" }]
		: [["submodule", "update", "--init", "--recursive"], {}];

/** One spelling per path: Git prints `C:/...`, Node `C:\...`, and Windows may use 8.3 names. */
const canonical = realpathSync.native;

/** Keep the linked worktree directory out of the main checkout's status via the clone-local exclude. */
export function exclude(repository: string, directory?: string): void {
	const ignored = `/${(directory === undefined ? ".worktrees" : relative(canonical(repository), directory)).replaceAll("\\", "/")}/`;
	if (ignored === "//" || ignored.startsWith("/../") || ignored.includes("/../"))
		throw new Error(`cannot exclude a path outside the repository: ${directory ?? ".worktrees"}`);
	try {
		git(repository, ["check-ignore", "-q", ignored.slice(1)]);
		return;
	} catch (error) {
		if (!(error instanceof GitError && error.status === 1)) throw error;
	}
	const file = `${canonical(git(repository, ["rev-parse", "--path-format=absolute", "--git-common-dir"]))}/info/exclude`;
	mkdirSync(dirname(file), { recursive: true });
	const old = existsSync(file) ? readFileSync(file, "utf8") : "";
	appendFileSync(file, `${old && !old.endsWith("\n") ? "\n" : ""}${ignored}\n`);
}

/** The repository's main checkout, which every linked worktree of it shares, from any path inside one. */
export function mainCheckout(path: string): string {
	const [main] = git(path, ["worktree", "list", "--porcelain", "-z"]).split("\0\0");
	const lines = main?.split("\0") ?? [];
	const found = lines.find((line) => line.startsWith("worktree "))?.slice(9);
	if (!found || lines.includes("bare")) throw new Error(`repository has no main checkout: ${path}`);
	// Git lists an absorbed submodule's store as its main worktree; core.worktree
	// still names the actual checkout relative to that store.
	if (canonical(found) === canonical(git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"])))
		return canonical(git(path, ["--git-dir", found, "rev-parse", "--show-toplevel"]));
	return canonical(found);
}
