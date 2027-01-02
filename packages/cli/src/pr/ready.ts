// Ready a draft only after the pushed head passes the checks shared with landing.
import { refused as causedByRefused } from "@kixel-ai/quest-core/caused";
import { type Hold, type PullRequest, Refusal } from "@kixel-ai/quest-core/forge";
import { AWAITING_PICK_LABEL } from "@kixel-ai/quest-core/hold";
import { issueReferences } from "@kixel-ai/quest-core/issues";
import {
	handedBack,
	hasActionWait,
	openMaintainerWaits,
	reviewRefused,
	unreadable,
	withoutHandBack,
} from "@kixel-ai/quest-core/pr-body";
import { titlePolicy, titleRefused } from "@kixel-ai/quest-core/pr-policy";
import { formatFinding } from "@kixel-ai/quest-core/rules";
import type { GitHubDependencies, GitHubReader, RepositoryReader } from "@kixel-ai/quest-github/client";
import type { Snapshot } from "@kixel-ai/quest-github/hold";
import { patchBody } from "./body";
import { gitHubWriteToken } from "./github";
import { holder, keep, Labels, open } from "./hold-lock";
import type { LandingCheck, LandingHead } from "./landed";
import { baseDecisions, baseTitles } from "./landing-gates";

/**
 * Check the pushed head before marking a draft ready and dropping a settled Waiting section; `cleared` is whether
 * there was one to drop.
 */
export async function finish(
	pr: PullRequest,
	token: string | null,
	deps: GitHubDependencies,
	check: LandingCheck,
	reader?: RepositoryReader,
): Promise<{ hold: Hold | null; cleared: boolean }> {
	const labels = await Labels.forPull(pr, deps, reader);
	const ownership = (pull: Snapshot) => {
		open(pull);
		if (token !== null) return keep(pull, token, deps.now());
		// The starter can ready its own draft without taking a label.
		const label = pull.labels[0];
		if (label !== undefined) throw new Refusal(holder(pull, label, deps.now()));
		return null;
	};
	const settled = (body: string) => {
		const complex = unreadable(body);
		if (complex !== null) throw new Refusal(`${snapshot.url}: ${complex}, then run quest pr ready again`);
		const review = reviewRefused(body);
		if (review) throw new Refusal(`${snapshot.url}: ${review}`);
		const waits = openMaintainerWaits(body);
		if (waits.length > 0)
			throw new Refusal(
				`${snapshot.url} still waits on the maintainer in ## Waiting:\n${waits.map((wait) => `- ${wait}`).join("\n")}\ncheck off each one that is settled as "- [x]", keeping the section, then run quest pr ready again`,
			);
	};
	const snapshot = await labels.read();
	const hold = ownership(snapshot);
	let cleared = false;
	const ready = async () => {
		validCausedBy(snapshot);
		await validTitle(labels.reader, pr, snapshot);
		settled(snapshot.body);
		const head = landingHead(pr, snapshot, await gitHubWriteToken(deps));
		const findings = await check(head);
		if (findings.length)
			throw new Refusal(
				`${snapshot.url} head ${head.sha} fails quest check against ${head.base}:\n${findings.map(formatFinding).join("\n")}\nfix the PR, then run quest pr ready again`,
			);
		const fresh = await labels.read();
		ownership(fresh);
		validCausedBy(fresh);
		await validTitle(labels.reader, pr, fresh);
		settled(fresh.body);
		if (
			fresh.head !== head.sha ||
			fresh.branch !== head.branch ||
			fresh.base !== head.base ||
			fresh.baseSha !== snapshot.baseSha ||
			changedClosures(head, fresh)
		)
			throw new Refusal(
				`${snapshot.url} head, base, or issue closing keywords changed during quest check. Refresh the PR and run quest pr ready again`,
			);
		// Each step leaves ## Waiting or the label on a ready PR, so a retry after a failure never lands it unpicked.
		if (fresh.draft)
			await labels.github.graphql(
				`mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { clientMutationId } }`,
				{ id: fresh.id },
			);
		if (!handedBack(fresh.body)) return;
		const delegate = !hasActionWait(fresh.body) && (await baseDecisions(labels.reader, pr, fresh.base)).orchestrator;
		// A triage-only fork author can still leave the pick label before clearing Waiting.
		if (!delegate && !fresh.awaitingPick && fresh.forkAuthorAccess !== "read")
			await labels.add(fresh, AWAITING_PICK_LABEL);
		await patchBody(
			labels.github,
			pr,
			(body) => {
				settled(body);
				return withoutHandBack(body);
			},
			labels.reader,
		);
		cleared = !delegate;
	};
	if (hold) await holding(hold, ready);
	else await ready();
	return { hold, cleared };
}

/**
 * Finish `work` under `hold`, which may be a label just swapped in for the caller's.
 * A failure names the hold, so the caller keeps the token it needs to release or retry.
 */
async function holding(hold: Hold, work: () => Promise<void>): Promise<Hold> {
	try {
		await work();
	} catch (error) {
		const message = `${error instanceof Error ? error.message : String(error)}; this session holds ${hold.label} as token ${hold.token}`;
		throw error instanceof Refusal ? new Refusal(message) : new Error(message, { cause: error });
	}
	return hold;
}

/** Refuse a PR whose `## Caused by` names a culprit in a form the records cannot read, giving the form to write. */
function validCausedBy(snapshot: Snapshot): void {
	const problem = causedByRefused(snapshot.body);
	if (problem !== null) throw miscaused(snapshot, problem);
}

/** Refuse a PR whose title its base's policy does not take, as landing would. */
async function validTitle(github: GitHubReader, pr: PullRequest, snapshot: Snapshot): Promise<void> {
	const problem = titleRefused({ title: snapshot.title, titlePolicy: await titlesOf(github, pr, snapshot) });
	if (problem !== null) throw untitled(snapshot, problem);
}

export function landingHead(pr: PullRequest, snapshot: Snapshot, token: string): LandingHead {
	const repository = `${pr.owner}/${pr.repo}`;
	return {
		remote: `https://github.com/${repository}.git`,
		base: snapshot.base,
		branch: snapshot.branch,
		sha: snapshot.head,
		token,
		repository,
		closing: issueReferences(snapshot.body, repository, true),
	};
}

export function changedClosures(head: LandingHead, fresh: Snapshot): boolean {
	const closing = issueReferences(fresh.body, head.repository, true);
	return closing.size !== head.closing.size || [...closing].some((issue) => !head.closing.has(issue));
}

export const miscaused = ({ url }: Snapshot, problem: string) =>
	new Refusal(
		`${url}: ${problem}. Write each culprit as "- [owner/repo#N](https://github.com/owner/repo/pull/N) - what it got wrong (found by check; severity medium)" with quest pr edit, then rerun this command`,
	);

/** What makes the live base of `snapshot` require a Conventional Commits title of it, or null. */
export const titlesOf = async (github: GitHubReader, pr: PullRequest, snapshot: Snapshot) =>
	titlePolicy(await baseTitles(github, pr, snapshot.base), {
		branch: snapshot.branch,
		inBase: !snapshot.crossRepository,
		bot: snapshot.bot,
	});

export const untitled = ({ url }: Snapshot, problem: string) =>
	new Refusal(`${url}: ${problem.replace("<pr>", () => url)}, then rerun this command`);
