// `quest waiting --check`: the waits `quest waiting` lists, each with the evidence its references give, read from the
// remote's upstream on GitHub: the PRs and issues they name, and the quest paths on the upstream default branch.
import { basename } from "node:path";
import type { Doc } from "@kixel-ai/quest-core/doc";
import type { Repository } from "@kixel-ai/quest-core/forge";
import { issueReferences } from "@kixel-ai/quest-core/issues";
import { type Evidence, evidence, type GitHubFact, type GitHubRef, type Ref } from "@kixel-ai/quest-core/liveness";
import { type Draft, type WaitingQuest, waiting } from "@kixel-ai/quest-core/unblocked";
import { openPullRequests } from "@kixel-ai/quest-github/claims";
import { type GitHub, type GitHubReader, METADATA_TTL } from "@kixel-ai/quest-github/client";
import { type QuestIssue, questIssues } from "@kixel-ai/quest-github/quest-issues";
import { lookupReferences } from "@kixel-ai/quest-github/references";
import { git } from "../sys/git";
import { type ClaimDependencies, upstream, upstreamRefs } from "./claims";
import { requireRemote } from "./github";

/** What `checkedWaiting` lists, as `waiting` takes it beyond the tree and drafts. */
interface CheckOptions {
	maintainer?: boolean;
	pc?: boolean;
	limit?: number;
}

/**
 * The waits `waiting` lists from `docs` and the upstream's open drafts, each with its evidence. Unlike plain
 * `quest waiting`, it fails rather than skipping drafts when the remote is missing, off GitHub, or unreadable. A PR
 * or issue GitHub cannot show is left unverified with a warning.
 */
export async function checkedWaiting(
	root: string,
	remote: string,
	docs: Doc[],
	today: string,
	now: number,
	options: CheckOptions,
	deps: ClaimDependencies,
): Promise<WaitingQuest[]> {
	const up = await upstream(root, requireRemote(root, remote), deps, METADATA_TTL);
	if (up.github === null) throw new Error(`--check reads GitHub, and ${remote} is not on GitHub`);
	const { repository } = up.github;
	const drafts = (await openPullRequests(await deps.reader(repository), repository))
		.filter((pull) => pull.draft)
		.sort((a, b) => a.number - b.number);
	return checkWaits(root, up.github, docs, drafts, {
		...options,
		today,
		now,
		base: () => upstreamRefs(root, up.git).base,
		reader: deps.reader,
		warn: deps.warn,
	});
}

/** The waits `waiting` lists from `docs` and `drafts`, each with its evidence as `client` reads it from GitHub. */
export async function checkWaits(
	root: string,
	{ client, repository }: { client: GitHub; repository: Repository },
	docs: Doc[],
	drafts: Draft[],
	options: CheckOptions & {
		today: string;
		now: number;
		/** The upstream default branch's fetched tip, read only when a draft names a quest path. */
		base(): string;
		reader?: (repository: Repository) => Promise<GitHubReader>;
		warn(message: string): void;
	},
): Promise<WaitingQuest[]> {
	const { today, now, base, reader, warn, ...kept } = options;
	const listed = (check: (refs: Ref[]) => Evidence[]) =>
		waiting(docs, today, { ...kept, drafts, check: { repository, evidence: check } });

	// The first pass only gathers what the kept waits reference, so nothing past the limit is looked up.
	const wanted: Ref[] = [];
	listed((refs) => {
		wanted.push(...refs);
		return [];
	});
	const github = wanted.filter((ref): ref is GitHubRef => ref.kind === "github");
	const facts = new Map<string, GitHubFact>();
	if (github.length > 0) {
		if (!reader) {
			for (const [label, fact] of await lookupReferences(client, github)) facts.set(label, fact);
		} else {
			const byRepo = new Map<string, { repo: Repository; refs: GitHubRef[] }>();
			for (const ref of github) {
				const key = `${ref.repository.owner}/${ref.repository.repo}`.toLowerCase();
				const group = byRepo.get(key) ?? { repo: ref.repository, refs: [] };
				group.refs.push(ref);
				byRepo.set(key, group);
			}
			for (const { repo, refs } of byRepo.values()) {
				const repoReader = await reader(repo);
				for (const [label, fact] of await lookupReferences(repoReader, refs)) facts.set(label, fact);
			}
		}
	}
	for (const [label, fact] of facts)
		if (fact.type === "unreadable") warn(`cannot read ${label} (${fact.reason}), so waits naming it are unverified`);
	const paths = [...new Set(wanted.flatMap((ref) => (ref.kind === "quest" ? [ref.path] : [])))];
	const finished = paths.length === 0 ? new Set<string>() : deleted(root, base(), paths);
	return listed((refs) => evidence(refs, { today, now, github: facts, finished }));
}

/** The upstream's open issues labeled `quest` that none of `quests`, each quest's text, mentions, whether to own it or only to cite it. */
export async function orphanIssues(
	root: string,
	remote: string,
	quests: readonly string[],
	deps: ClaimDependencies,
): Promise<QuestIssue[]> {
	const up = await upstream(root, requireRemote(root, remote), deps, METADATA_TTL);
	if (up.github === null) throw new Error(`--issues reads GitHub, and ${remote} is not on GitHub`);
	const { repository } = up.github;
	const name = `${repository.owner}/${repository.repo}`;
	const tracked = new Set(quests.flatMap((text) => [...issueReferences(text, name)]));
	const labeled = await questIssues(await deps.reader(repository), repository);
	return labeled.filter(({ number }) => !tracked.has(`${name.toLowerCase()}#${number}`));
}

/**
 * Which of `paths`, relative to `root`, `base` deleted and holds no longer: finished quests, unlike a path a draft or
 * a sibling PR has yet to add, or one `quest mv` moved (even when the same commit rewrote it). Only the last commit to touch each path counts, so a path
 * deleted long ago and now reused is judged by its latest change. A shallow history that misses it, or a merge that
 * made it, leaves the path unfinished.
 */
function deleted(root: string, base: string, paths: string[]): Set<string> {
	const held = new Set(git(root, ["ls-tree", "-r", "-z", "--name-only", base, "--", ...paths]).split("\0"));
	const finished = new Set<string>();
	for (const path of paths.filter((path) => !held.has(path))) {
		const commit = git(root, ["log", "-1", "--format=%H", base, "--", path]);
		if (commit === "") continue;
		// The commit's whole diff, unlike one limited to `path`, shows a move as a rename rather than a deletion.
		const fields = git(root, [
			"diff-tree",
			"-r",
			"-M",
			"-z",
			"--name-status",
			"--relative",
			"--root",
			"--no-commit-id",
			commit,
		]).split("\0");
		const removed: string[] = [];
		const added = new Set<string>();
		for (let i = 0; i + 1 < fields.length; i += /^[RC]/.test(fields[i]) ? 3 : 2) {
			if (fields[i] === "D") removed.push(fields[i + 1]);
			else if (fields[i] === "A" && fields[i + 1].startsWith("quest/")) added.add(basename(fields[i + 1]));
		}
		// `quest mv` keeps file names, so a move that rewrote the quest past rename detection still adds its name.
		if (removed.includes(path) && !added.has(basename(path))) finished.add(path);
	}
	return finished;
}

/** `quest waiting`'s plain-output marker for a checked wait: each piece of evidence, or `-` for none. */
export function evidenceColumn(found: Evidence[] | undefined): string {
	return found === undefined || found.length === 0 ? "-" : found.map((each) => `${each.kind} ${each.ref}`).join(", ");
}
