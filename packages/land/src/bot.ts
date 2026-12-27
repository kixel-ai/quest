// Whether `quest-land --dependabot` may request a bot PR's landing, judged from GitHub alone and never from the PR's
// code. Anything unexpected throws, so a caller lands only what this names.
import { posix } from "node:path";
import type { PullRequest } from "@kixel-ai/quest-core/forge";
import { changesCodeowners, instructionReason, matches, protectedHits } from "@kixel-ai/quest-core/paths";
import {
	array,
	type GitHubReader,
	type ObjectValue,
	object,
	repositoryPath,
	requirements,
	string,
} from "@kixel-ai/quest-github/client";
import { headFiles } from "@kixel-ai/quest-github/files";
import { LAND_CHECK } from "@kixel-ai/quest-github/land";
import { YAML } from "bun";

/** The one bot whose PRs may land unattended. */
export const DEPENDABOT = "dependabot[bot]";

/** What to do with a bot's PR: request its landing on the base it was judged for, or leave it to a maintainer and why. */
export type BotAction = { action: "request_landing"; base: string } | { action: "writer_handoff"; reason: string };

/** What the operator of a `quest-land` lets land unattended, beyond the defaults, and holds back from them. */
export interface BotRules {
	/** Path patterns whose PRs a maintainer lands, which no `allow` pattern overrides. */
	deny: readonly string[];
	/** Path patterns whose lockfiles and Nix files may land, which are held otherwise. */
	allow: readonly string[];
	/** Whether a major bump, or one Dependabot does not size, may land. */
	allowMajor: boolean;
}

/** Why a base on GitHub's own merge queue gets no request: GitHub keeps one armed across a push, unpinned to any head. */
export const NATIVE_QUEUE = "its base lands through GitHub's merge queue, which does not pin a request to its head";

/** Lockfiles, in lower case, of ecosystems whose packages can run code of their own as they install or build. */
const LOCKFILES = new Set([
	"bun.lock",
	"bun.lockb",
	"cargo.lock",
	"gemfile.lock",
	"npm-shrinkwrap.json",
	"package-lock.json",
	"pipfile.lock",
	"pnpm-lock.yaml",
	"poetry.lock",
	"uv.lock",
	"yarn.lock",
]);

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

/** Every commit the PR holds, or a thrown error if the listing is cut short or ends at another head. */
async function allCommits(
	github: GitHubReader,
	pr: PullRequest,
	expected: number,
	head: string,
): Promise<ObjectValue[]> {
	const commits = await github.all(`${repositoryPath(pr)}/pulls/${pr.number}/commits?per_page=100`);
	if (commits.length !== expected)
		throw new Error(`PR #${pr.number} has ${expected} commits, but GitHub listed ${commits.length}`);
	if (string(commits.at(-1)?.sha) !== head) throw new Error(`PR #${pr.number} commit listing does not end at ${head}`);
	return commits;
}

/** The first of `commits` its bot did not make, as a handoff reason, or null. */
function foreignCommit(commits: ObjectValue[]): string | null {
	const foreign = commits.find((commit) => !botCommit(commit));
	return foreign === undefined ? null : `${DEPENDABOT} did not make its commit ${string(foreign.sha)}`;
}

/** The dependencies Dependabot's commit `message` says it updates, or null unless it holds exactly one such list. */
function updatedDependencies(message: string): ObjectValue[] | null {
	const [block, ...rest] = [...message.matchAll(/^---\n(updated-dependencies:\n.*?)^\.\.\.$/gms)];
	if (block === undefined || rest.length > 0) return null;
	try {
		const updated = array(object(YAML.parse(block[1]!))["updated-dependencies"]);
		return updated.length === 0 ? null : updated;
	} catch {
		return null;
	}
}

/**
 * Why `commits` hold a major bump, or one whose size they do not tell, or null. It reads the metadata in the commits
 * Dependabot signs, never the PR's title or body, which any writer can edit. Dependabot omits the size of what has no
 * semantic version, such as a Nix input.
 */
function majorBump(commits: ObjectValue[]): string | null {
	for (const commit of commits) {
		const updated = updatedDependencies(string(object(commit.commit).message));
		if (updated === null) return `its commit ${string(commit.sha)} does not list what it updates`;
		for (const { "dependency-name": name, "update-type": type } of updated) {
			if (type === "version-update:semver-major") return `it bumps ${name} by a major version`;
			if (type !== "version-update:semver-minor" && type !== "version-update:semver-patch")
				return `its commit ${string(commit.sha)} does not say whether its bump of ${name} is major`;
		}
	}
	return null;
}

/** Why `path` is held unless the operator allows it, or null. */
function held(path: string): string | null {
	const name = posix.basename(path).toLowerCase();
	if (name === "flake.lock" || name.endsWith(".nix")) return "which decides what Nix builds and runs";
	return LOCKFILES.has(name) ? "whose packages can run code as they install or build" : null;
}

/** The first of `paths` that is protected, denied, or held and not allowed, as a handoff reason, or null. */
function guarded(paths: string[], { deny, allow }: BotRules): string | null {
	for (const path of paths) {
		// Judge the raw path too, since normalizing one that holds a backslash could move it out of a guarded directory.
		const spellings = [path, posix.normalize(path.replaceAll("\\", "/"))];
		const hit = protectedHits(spellings.map((each) => each.toLowerCase()))[0];
		if (hit !== undefined) return `it changes ${path}, which is protected: ${hit.rule.reason}`;
		if (changesCodeowners(spellings)) return `it changes ${path}, which sets the repository's code owners`;
		if (instructionReason(spellings) !== null) return `it changes ${path}, which steers agents`;
		const pattern = deny.find((each) => spellings.some((spelling) => matches(each, spelling)));
		if (pattern !== undefined) return `it changes ${path}, which --deny ${pattern} holds for a maintainer`;
		if (allow.some((each) => spellings.every((spelling) => matches(each, spelling)))) continue;
		const why = spellings.map(held).find((each) => each !== null);
		if (why !== undefined) return `it changes ${path}, ${why}, and no --allow pattern matches it`;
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
	head: string,
	rules: BotRules,
): Promise<BotAction> {
	const before = await metadata(github, pr, head);
	if (before.author !== DEPENDABOT) throw new Error(`PR #${pr.number} is by ${before.author}, not ${DEPENDABOT}`);
	const paths = await changedPaths(github, pr, before.base, head, before.files);
	const commits = await allCommits(github, pr, before.commits, head);
	const needs = await requirements(github, pr, before.base);
	const after = await metadata(github, pr, head);
	for (const key of Object.keys(before) as (keyof Metadata)[])
		if (after[key] !== before[key])
			throw new Error(`PR #${pr.number} ${key} changed from ${before[key]} to ${after[key]} while it was read`);

	const major = () => {
		const why = rules.allowMajor ? null : majorBump(commits);
		return why && `${why}, and --allow-major is off`;
	};
	const reason =
		(needs.mergeQueue ? NATIVE_QUEUE : null) ??
		// Without the watcher's own check, a landing request would merge around its queue.
		(needs.landApps.length === 0 ? `${before.base} does not require ${LAND_CHECK}` : null) ??
		foreignCommit(commits) ??
		guarded(paths, rules) ??
		major();
	return reason === null ? { action: "request_landing", base: before.base } : { action: "writer_handoff", reason };
}
