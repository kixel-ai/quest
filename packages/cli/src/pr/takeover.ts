// `quest takeover`: continue a contributor's PR on a branch of the writer's own, from the exact head that was cleared.
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { type PullRequest, Refusal } from "@kixel-ai/quest-core/forge";
import type { HeldPull } from "@kixel-ai/quest-core/hold";
import { patchPrBody } from "@kixel-ai/quest-core/pr-body";
import { supersededPulls } from "@kixel-ai/quest-core/supersedes";
import {
	GitHub,
	type GitHubDependencies,
	GitHubReader,
	object,
	reading,
	repositoryPath,
	string,
} from "@kixel-ai/quest-github/client";
import { readSnapshot } from "@kixel-ai/quest-github/hold";
import { contributorClearance } from "@kixel-ai/quest-github/review-trust";
import { tookOver } from "@kixel-ai/quest-github/signals";
import { git } from "../sys/git";
import { pushDraft } from "./checkpoint";
import { parsePull, remoteRepository, requireRemote } from "./github";
import { disarm, keep, release, unheld, untested } from "./hold-lock";
import { exclude, mainCheckout } from "./start";
import { worktreeLocation } from "./worktree-root";
import type { GitHubWrites } from "./writes";

/**
 * The replacement's body: who wrote it and at which commit, a `Supersedes:` line so landing it closes the original, and
 * the original's body. It drops what the contributor may not say as a writer: `## Waiting`, `## Decisions`, `## Review`, the size
 * in `## Models` that picks the review level, and any `Supersedes:` line of theirs.
 */
export function takeoverBody(pr: PullRequest, author: string, sha: string, original: string): string {
	const url = `https://github.com/${pr.owner}/${pr.repo}/pull/${pr.number}`;
	const rest = patchPrBody(original, [
		{ op: "drop", section: "Waiting" },
		{ op: "drop", section: "Decisions" },
		{ op: "drop", section: "Review" },
		{ op: "drop", section: "Models" },
	])
		.replace(/^.*\bSupersedes:.*$/gim, "")
		.trim();
	const body = `Takes over ${url} by @${author} at \`${sha}\`, keeping its commits.\n\nSupersedes: #${pr.number} (head ${sha})\n\n${rest}\n`;
	const named = supersededPulls(body, `${pr.owner}/${pr.repo}`, 0).map(({ number }) => number);
	if (named.length !== 1 || named[0] !== pr.number)
		throw new Refusal(`${url}'s body hides a Supersedes: line; open the replacement by hand`);
	return body;
}

/**
 * Open a draft PR of the writer's own from contributor PR `pr`'s head, in a worktree of its own, link it on the
 * original, turn the original's auto-merge off, and release its hold `token` names. `taken` gets the replacement's starter
 * hold. Refuses unless a writer commented `Maintainer decision: takeover`, no other session holds the original and no
 * queue is testing it, and the security pass on that exact head and body is clear, so no uncleared code is
 * checked out. A failure before the replacement opens removes what it made.
 */
export async function takeover(
	root: string,
	pr: PullRequest,
	token: string | null,
	deps: GitHubDependencies,
	writes: GitHubWrites,
	{
		remote,
		branch,
		taken,
		released,
	}: { remote: string; branch: string; taken?: (held: HeldPull) => Promise<void>; released?: () => void },
	reader?: GitHubReader,
): Promise<{ url: string; path: string }> {
	const github = new GitHub(deps);
	const read = reader ?? new GitHubReader(reading(deps));
	const snapshot = await readSnapshot(read, pr);
	const { url, head, base } = snapshot;
	if (snapshot.state !== "OPEN") throw new Refusal(`${url} is ${snapshot.state.toLowerCase()}`);
	const checkHold = async (current: typeof snapshot) => {
		if (token !== null) keep(current, token, deps.now());
		else {
			// The maintainer picked takeover, so only another session's label refuses it.
			unheld(current, undefined, deps.now(), true);
			await untested(read, pr, current);
		}
	};
	await checkHold(snapshot);
	if (!(await tookOver(read, pr, pr.number)))
		throw new Refusal(`${url} has no writer's \`Maintainer decision: takeover\` comment, so ask the maintainer first`);
	const clearance = await contributorClearance(read, { ...pr, base }, head);
	const uncleared = clearance.trusted ? null : clearance.uncleared;
	if (uncleared !== null)
		throw new Refusal(`${url} head ${uncleared}; run quest --root <clean-base> review ${url} first`);

	const row = object(await (await read.request(`${repositoryPath(pr)}/pulls/${pr.number}`)).json());
	const author = row.user === null ? "ghost" : string(object(row.user).login);
	const original = clearance.trusted ? snapshot.body : clearance.body;
	const body = takeoverBody(pr, author, head, original);

	const push = remoteRepository(requireRemote(root, remote), true).repository;
	const main = mainCheckout(root);
	const location = worktreeLocation(main, branch);
	const path = location.path;
	if (existsSync(path)) throw new Refusal(`${path} already exists`);
	const ref = `refs/heads/${branch}`;
	if (git(main, ["ls-remote", remote, ref]) !== "")
		throw new Refusal(`${branch} is already on ${remote}; name another with --branch, or continue its PR`);
	git(main, ["fetch", "--quiet", remote, `refs/pull/${pr.number}/head`]);
	if (git(main, ["rev-parse", "FETCH_HEAD"]) !== head)
		throw new Refusal(`${url} moved past ${head}, the head its security pass read; review it again`);

	// Otherwise GitHub could land the original while its replacement is in progress.
	await disarm(github, snapshot, deps.warn);
	// It could still have landed, moved, or started testing before that.
	const now = await readSnapshot(read, pr);
	if (now.state !== "OPEN" || now.head !== head)
		throw new Refusal(
			`${url} ${now.state === "OPEN" ? `moved to ${now.head}` : `became ${now.state.toLowerCase()}`} while this checked it`,
		);
	await checkHold(now);
	if (location.insideMain) exclude(main, dirname(path));
	git(main, ["worktree", "add", "--quiet", "-b", branch, path, head]);
	let pushed = false;
	let opened: string;
	try {
		// A contributor's failing checks are often why a writer takes the PR over.
		const { push: result, output } = pushDraft(path, remote, `${ref}:${ref}`);
		if (result === "blocked") throw new Error(`cannot push ${branch}: ${output}`);
		pushed = true;
		const replacement = await writes.open({
			repository: pr,
			head: push ?? pr,
			branch,
			base,
			title: string(row.title),
			body,
			draft: true,
		});
		opened = replacement.url;
	} catch (error) {
		if (pushed)
			git(main, ["push", "--quiet", `--force-with-lease=${ref}:${head}`, remote, `:${ref}`], {
				env: { QUEST_DRAFT_CHECKPOINT: "1" },
				allowFailure: true,
			});
		git(main, ["worktree", "remove", "--force", path], { allowFailure: true });
		git(main, ["branch", "-D", branch], { allowFailure: true });
		throw error;
	}
	// The replacement is open, so a failure here must not hide it.
	const after = async (step: string, work: () => Promise<unknown>) => {
		try {
			await work();
		} catch (error) {
			deps.warn(`opened ${opened}, but could not ${step}: ${error instanceof Error ? error.message : String(error)}`);
		}
	};
	if (taken)
		await after("record who holds it", async () => {
			const { held } = await readSnapshot(read, parsePull(opened)!);
			if (held === null) throw new Error("GitHub shows no hold on it");
			await taken(held);
		});
	const link = `Continued in ${opened} from \`${head}\`.`;
	await after(`link it on ${url}`, () => writes.comment(pr, { body: link, thread: null }));
	if (token !== null)
		await after(`release the hold on ${url}`, async () => {
			await release(pr, token, deps, async () => read);
			released?.();
		});
	return { url: opened, path };
}
