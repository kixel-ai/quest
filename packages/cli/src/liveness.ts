// `quest waiting --check`: the waits `quest waiting` lists, each with the evidence its references give, read from the
// remote's upstream on GitHub: the PRs and issues they name, and the quest paths on the upstream default branch.
import {
	type Doc,
	type Evidence,
	type GitHubFact,
	type GitHubRef,
	type Ref,
	type WaitingQuest,
	evidence,
	waiting,
} from "@kixel-ai/quest-core/core";
import { lookupReferences } from "@kixel-ai/quest-core/github/references";
import { type ClaimDependencies, upstream, upstreamRefs } from "./claims";
import { requireRemote } from "./github";
import { snapshot } from "./tree";

/** What `checkedWaiting` lists, as `waiting` takes it beyond the tree and drafts. */
export interface CheckOptions {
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
	const up = await upstream(root, requireRemote(root, remote), deps);
	if (up.github === null) throw new Error(`--check reads GitHub, and ${remote} is not on GitHub`);
	const { client, repository } = up.github;
	const drafts = (await (await up.github.forge()).pulls(repository)).value
		.filter((pull) => pull.draft)
		.sort((a, b) => a.number - b.number);
	const listed = (check: (refs: Ref[]) => Evidence[]) =>
		waiting(docs, today, { ...options, drafts, check: { repository, evidence: check } });

	// The first pass only gathers what the kept waits reference, so nothing past the limit is looked up.
	const wanted: Ref[] = [];
	listed((refs) => {
		wanted.push(...refs);
		return [];
	});
	const github = wanted.filter((ref): ref is GitHubRef => ref.kind === "github");
	const facts = github.length === 0 ? new Map<string, GitHubFact>() : await lookupReferences(client, github);
	for (const [label, fact] of facts)
		if (fact.type === "unreadable")
			deps.warn(`cannot read ${label} (${fact.reason}), so waits naming it are unverified`);
	const quests = wanted.some((ref) => ref.kind === "quest")
		? new Set(snapshot(root, upstreamRefs(root, up.git).base, deps.warn).docs.map((doc) => doc.path))
		: new Set<string>();
	return listed((refs) => evidence(refs, { today, now, github: facts, quests }));
}

/** `quest waiting`'s plain-output marker for a checked wait: each piece of evidence, or `-` for none. */
export function evidenceColumn(found: Evidence[] | undefined): string {
	return found === undefined || found.length === 0 ? "-" : found.map((each) => `${each.kind} ${each.ref}`).join(", ");
}
