// Whether `quest-land --dependabot` may request a bot PR's landing, judged from GitHub alone and never from the PR's
// code. Anything unexpected throws, so a caller lands only what this names.
import { posix } from "node:path";
import type { PullRequest } from "@kixel-ai/quest-core/forge";
import { instructionReason, matches, protectedHits } from "@kixel-ai/quest-core/paths";
import {
	type GitHubReader,
	type ObjectValue,
	object,
	repositoryPath,
	requirements,
	string,
} from "@kixel-ai/quest-github/client";
import { headFiles } from "@kixel-ai/quest-github/files";

/** The one bot whose PRs may land unattended. */
export const DEPENDABOT = "dependabot[bot]";

/** What to do with a bot's PR: request its landing on the base it was judged for, or leave it to a maintainer and why. */
export type BotAction = { action: "request_landing"; base: string } | { action: "writer_handoff"; reason: string };

/** What a classification rests on, which must not change while the files are read. */
interface Metadata {
	author: string;
	base: string;
	files: number;
	commits: number;
}

/** The PR's metadata, or a thrown error unless it is open, from its own repository, and at `head`. */
async function metadata(github: GitHubReader, pr: PullRequest, head: string): Promise<Metadata> {
	const pull = object(await (await github.request(`${repositoryPath(pr)}/pulls/${pr.number}`)).json());
	if (pull.state !== "open") throw new Error(`PR #${pr.number} is not open`);
	const from = object(pull.head);
	const name = `${pr.owner}/${pr.repo}`;
	// A deleted fork has no repository.
	const source = from.repo === null ? "a deleted fork" : string(object(from.repo).full_name);
	if (source.toLowerCase() !== name.toLowerCase())
		throw new Error(`PR #${pr.number} comes from ${source}, not ${name} itself`);
	if (from.sha !== head) throw new Error(`PR #${pr.number} head moved from ${head} to ${string(from.sha)}`);
	const files = pull.changed_files;
	if (typeof files !== "number" || !Number.isInteger(files) || files < 1)
		throw new Error(`PR #${pr.number} reports no changed files`);
	return {
		author: string(object(pull.user).login),
		base: string(object(pull.base).ref),
		files,
		commits: Number(pull.commits),
	};
}

/** Every path the PR changes, both sides of a rename included, or a thrown error if the listing is incomplete. */
async function changedPaths(
	github: GitHubReader,
	pr: PullRequest,
	base: string,
	head: string,
	expected: number,
): Promise<string[]> {
	const files = await headFiles(github, pr, base, head);
	if (files === null) throw new Error(`PR #${pr.number} changes too many files for GitHub to compare at ${head}`);
	if (files.length !== expected)
		throw new Error(`PR #${pr.number} changes ${expected} files, but GitHub listed ${files.length}`);
	return files.flatMap((file) => [
		string(file.filename),
		...(file.previous_filename === undefined ? [] : [string(file.previous_filename)]),
	]);
}

/** Whether Dependabot itself made `commit`, which GitHub commits and signs: a person's push, even an amend, is theirs. */
function botCommit(commit: ObjectValue): boolean {
	const login = (value: unknown) => (value === null ? null : object(value).login);
	return (
		login(commit.author) === DEPENDABOT &&
		login(commit.committer) === "web-flow" &&
		object(object(commit.commit).verification).verified === true
	);
}

/** Why the PR holds a commit its bot did not make, or null; a listing GitHub cut short throws. */
async function foreignCommit(
	github: GitHubReader,
	pr: PullRequest,
	expected: number,
	head: string,
): Promise<string | null> {
	const commits = await github.all(`${repositoryPath(pr)}/pulls/${pr.number}/commits?per_page=100`);
	if (commits.length !== expected)
		throw new Error(`PR #${pr.number} has ${expected} commits, but GitHub listed ${commits.length}`);
	if (string(commits.at(-1)?.sha) !== head) throw new Error(`PR #${pr.number} commit listing does not end at ${head}`);
	const foreign = commits.find((commit) => !botCommit(commit));
	return foreign === undefined ? null : `${DEPENDABOT} did not make its commit ${string(foreign.sha)}`;
}

/** The first of `paths` that is protected or matches a `deny` pattern, as a handoff reason, or null. */
function guarded(paths: string[], deny: readonly string[]): string | null {
	for (const path of paths) {
		// Judge the raw path too, since normalizing one that holds a backslash could move it out of a guarded directory.
		const spellings = [path, posix.normalize(path.replaceAll("\\", "/"))];
		const hit = protectedHits(spellings.map((each) => each.toLowerCase()))[0];
		if (hit !== undefined) return `it changes ${path}, which is protected: ${hit.rule.reason}`;
		if (instructionReason(spellings) !== null) return `it changes ${path}, which steers agents`;
		const pattern = deny.find((each) => spellings.some((spelling) => matches(each, spelling)));
		if (pattern !== undefined) return `it changes ${path}, which --deny ${pattern} holds for a maintainer`;
	}
	return null;
}

/**
 * Whether the bot PR `pr` at `head` may request its own landing. It throws on anything it cannot vouch for: another
 * author, a fork, a closed PR, a moved head, or a file listing GitHub cut short or that changed while it was read.
 */
export async function classifyBot(
	github: GitHubReader,
	pr: PullRequest,
	{ head, deny }: { head: string; deny: readonly string[] },
): Promise<BotAction> {
	const before = await metadata(github, pr, head);
	if (before.author !== DEPENDABOT) throw new Error(`PR #${pr.number} is by ${before.author}, not ${DEPENDABOT}`);
	const paths = await changedPaths(github, pr, before.base, head, before.files);
	const foreign = await foreignCommit(github, pr, before.commits, head);
	const needs = await requirements(github, pr, before.base);
	const after = await metadata(github, pr, head);
	for (const key of Object.keys(before) as (keyof Metadata)[])
		if (after[key] !== before[key])
			throw new Error(`PR #${pr.number} ${key} changed from ${before[key]} to ${after[key]} while it was read`);

	const reason =
		// Without either, a landing request would merge at once, whatever CI is still running.
		(needs.checks.length === 0 && !needs.rules.some((rule) => rule.type === "merge_queue")
			? `${before.base} has no merge queue and requires no check, so it would merge at once`
			: null) ??
		foreign ??
		guarded(paths, deny);
	return reason === null ? { action: "request_landing", base: before.base } : { action: "writer_handoff", reason };
}
