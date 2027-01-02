// `quest pr hold --checkpoint`: save unfinished work on a PR, say what blocks it, and give up the hold.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { InputError, type PullRequest, Refusal } from "@kixel-ai/quest-core/forge";
import { handBackWaits, type PrBodyOp, patchPrBody } from "@kixel-ai/quest-core/pr-body";
import { GitHub, type GitHubDependencies, GitHubReader, reading } from "@kixel-ai/quest-github/client";
import { readSnapshot } from "@kixel-ai/quest-github/hold";
import { git } from "../sys/git";
import { patchBody } from "./body";
import { remoteRepository, requireRemote } from "./github";
import { disarm, keep, release, unheld, untested } from "./hold-lock";

/**
 * Push refusals that never retry with `QUEST_DRAFT_CHECKPOINT=1`: a secret, a credential, or a policy. A word for a
 * secret counts alone, since pushing one cannot be undone. The rest need the refusal's phrase, since a failing test's
 * name may say `token` or `policy`.
 */
const POLICY_OR_AUTH = [
	/\b(?:secrets?|credentials?|passwords?|passwd|passphrases?|(?:private|api|access)[_ -]?keys?|gitleaks|trufflehog)\b/i,
	/\b(?:tokens?|leaks?)\b.*\b(?:found|detected|exposed|leaked)\b|\b(?:found|detected|exposed|leaked)\b.*\b(?:tokens?|leaks?)\b/i,
	/\bpermission denied\b|\bpermission to \S+ denied\b|\bauthentication failed\b|\bcould not read (?:username|password)\b|\breturned error: 40[13]\b/i,
	/\bprotected branch\b|\bGH0\d\d\b|\brepository rule violations\b|\bpolicy rejected|(?<!\bpermissions )\bpolicy violation|\b(?:rejected|blocked|refused) by \S*\s?policy\b/i,
	/\bnon-fast-forward\b|\bfetch first\b|\bgit[ -]lfs\b|\bgpg failed\b|\bfailed to sign\b/i,
];

/** Whether a refused push's output reads as a local check, test, or lint failure, which a draft may push past once. */
export const eligibleForDraftCheckpoint = (output: string): boolean =>
	!POLICY_OR_AUTH.some((refusal) => refusal.test(output)) &&
	/\b(?:pre-push|check|test|lint|clippy|biome|tsc|typecheck|fmt|format|hook declined)\b/i.test(output);

/**
 * Push `refspec` to `remote` for a draft from `root`, retrying once with `QUEST_DRAFT_CHECKPOINT=1` when only its checks
 * refused it. `output` is what the last push printed.
 */
export function pushDraft(
	root: string,
	remote: string,
	refspec: string,
): { push: "pushed" | "skipped" | "blocked"; output: string } {
	const push = (env: NodeJS.ProcessEnv = {}) => {
		const run = git(root, ["push", remote, refspec], { env, allowFailure: true });
		return { ok: run.status === 0, output: `${run.stderr}\n${run.stdout}`.trim() };
	};
	const first = push();
	if (first.ok) return { push: "pushed", output: first.output };
	if (!eligibleForDraftCheckpoint(first.output)) return { push: "blocked", output: first.output };
	const last = push({ QUEST_DRAFT_CHECKPOINT: "1" });
	return { push: last.ok ? "skipped" : "blocked", output: last.output };
}

/** Parties a `## Waiting` item may open with; any other opening is prose about something the maintainer decides. */
const PARTY = /^(?:Maintainer(?:\s*\((?:action|PC)\))?|Upstream|([\w.-]+)\/[\w.-]+):\s/i;

/**
 * The edit that adds `waiting`, then `note`, to a PR body's `## Waiting`, as the maintainer's unless it opens with a
 * party. Bullets on the lines below the item are a decision's choices, one of them `(Recommended)`. An `owner/repo` whose
 * owner is a name at the top of the checkout `top` is a file's path, so a question about the file.
 */
export function waitingOp(waiting: string, top: string, note = ""): PrBodyOp {
	const [first, ...rest] = waiting.trim().split(/\s*\n/);
	const choices = rest.map((line) => {
		const choice = /^\s*[-*+]\s+(.+)$/.exec(line)?.[1];
		if (choice === undefined)
			throw new InputError("only choices, each a `- ` bullet, may follow a ## Waiting item's first line");
		return choice;
	});
	const text = `${first!.replace(/^-\s+/, "")}${note}`;
	const party = PARTY.exec(text);
	const named = party !== null && (party[1] === undefined || !existsSync(join(top, party[1])));
	const op: PrBodyOp = { op: "append", section: "Waiting", item: named ? text : `Maintainer: ${text}`, choices };
	if (choices.length > 0 && handBackWaits(patchPrBody("", [op]))[0]?.kind !== "decision")
		throw new InputError(
			"choices need a question for the maintainer above them, and exactly one label ending `(Recommended)`",
		);
	return op;
}

export interface Checkpoint {
	/** Whether it committed changes; `refused` left them uncommitted. */
	commit: "none" | "created" | "refused";
	/** How the push went: `skipped` passed the checks over, and `blocked` left the commits local. */
	push: "none" | "pushed" | "skipped" | "blocked";
	/** What a refused commit or blocked push printed. */
	output: string;
}

/**
 * Commit the tracked and staged changes outside `.tmp/` in `root`, make `pr` a draft, push to its head branch, record `waiting` in its body,
 * and release the hold `token` names. A push only its checks refused is retried once with `QUEST_DRAFT_CHECKPOINT=1`;
 * a blocked one, or a refused commit, is recorded in `## Waiting` too. Refuses a PR another session holds or, without a hold, its queue
 * is testing, a checkout not on its branch, an unresolved merge, and untracked files, which may be a secret or another's work.
 */
export async function checkpoint(
	root: string,
	pr: PullRequest,
	token: string | null,
	waiting: string,
	deps: GitHubDependencies,
	{ remote, takeover }: { remote: string; takeover: boolean },
	reader?: GitHubReader,
): Promise<Checkpoint> {
	const top = git(root, ["rev-parse", "--show-toplevel"]);
	// A malformed item fails here, before anything is written.
	patchPrBody("", [waitingOp(waiting, top)]);
	const github = new GitHub(deps);
	const read = reader ?? new GitHubReader(reading(deps));
	const snapshot = await readSnapshot(read, pr);
	const { url, state, branch, head } = snapshot;
	if (state !== "OPEN") throw new Refusal(`${url} is ${state.toLowerCase()}`);
	if (token !== null) keep(snapshot, token, deps.now());
	else {
		unheld(snapshot, undefined, deps.now(), takeover);
		// Taking a hold already asked this.
		await untested(read, pr, snapshot);
	}

	// Only a push to the head's own repository updates the PR; one anywhere else would create a stray branch there.
	const to = remoteRepository(requireRemote(root, remote), true).repository;
	if (to !== null && `${to.owner}/${to.repo}`.toLowerCase() !== snapshot.headRepository?.toLowerCase())
		throw new Refusal(`${remote} does not push to ${url}'s head repository; name the remote that does with --remote`);
	const checkedOut = git(root, ["branch", "--show-current"]);
	if (
		checkedOut !== branch &&
		git(root, ["merge-base", "--is-ancestor", head, "HEAD"], { allowFailure: true }).status !== 0
	)
		throw new Refusal(
			`${checkedOut === "" ? "this detached checkout" : checkedOut} is not ${branch} and does not contain its head ${head}`,
		);
	// `git add` would mark a conflicted file resolved, and the commit record its base as merged.
	const unmerged = git(top, ["diff", "--name-only", "--diff-filter=U"]);
	if (unmerged !== "")
		throw new Refusal(
			`resolve the merge conflicts in ${unmerged.split("\n").join(", ")}, or abort the merge, before a checkpoint`,
		);
	const files = ["--", ".", ":(exclude).tmp"];
	const untracked = git(top, [
		"ls-files",
		"-z",
		"--others",
		"--exclude-standard",
		"--directory",
		"--no-empty-directory",
		...files,
	]);
	if (untracked !== "")
		throw new Refusal(
			`git add the untracked files the PR needs, and move or ignore the rest, before a checkpoint: ${untracked.split("\0").filter(Boolean).join(", ")}`,
		);

	await disarm(github, snapshot, deps.warn);
	const result: Checkpoint = { commit: "none", push: "none", output: "" };
	if (git(top, ["status", "--porcelain", "--untracked-files=no", ...files]) !== "") {
		git(top, ["add", "--update", ...files]);
		// A hook that refuses the commit must not keep the PR held with nothing saying why.
		const run = git(top, ["commit", "-m", "wip: checkpoint"], { allowFailure: true });
		result.commit = run.status === 0 ? "created" : "refused";
		if (run.status !== 0) result.output = `${run.stderr}\n${run.stdout}`.trim();
	}
	if (!snapshot.draft)
		await github.graphql(
			"mutation($id: ID!) { convertPullRequestToDraft(input: { pullRequestId: $id }) { clientMutationId } }",
			{ id: snapshot.id },
		);

	const commit = git(root, ["rev-parse", "HEAD"]);
	if (commit !== head) {
		const pushed = pushDraft(root, remote, `HEAD:refs/heads/${branch}`);
		result.push = pushed.push;
		if (pushed.push === "blocked") result.output = `${result.output}\n${pushed.output}`.trim();
	}

	const refused = result.commit === "refused" ? " (commit refused, so its changes are only in the worktree)" : "";
	const note = {
		none: "",
		pushed: "",
		skipped: " (pushed with QUEST_DRAFT_CHECKPOINT=1, so its checks fail)",
		blocked: ` (push blocked, so commit ${commit.slice(0, 12)} is only local)`,
	}[result.push];
	await patchBody(github, pr, (body) => patchPrBody(body, [waitingOp(waiting, top, `${refused}${note}`)]), read);
	if (token !== null) await release(pr, token, deps, async () => read);
	return result;
}
