// The facts `plan` decides from, and the reads that collect them.

import { type Doc, type HostFacts, questBranch } from "@kixel-ai/quest-core/doc";
import type { OpenPull, PullFiles, PullRequest, Status } from "@kixel-ai/quest-core/forge";
import { issueReferences } from "@kixel-ai/quest-core/issues";
import { autoMergeOptOut, MANIFEST_FILE } from "@kixel-ai/quest-core/manifest";
import { handedBack } from "@kixel-ai/quest-core/pr-body";
import { ready } from "@kixel-ai/quest-core/ready";
import type { CheckedWait, WaitingQuest } from "@kixel-ai/quest-core/unblocked";
import { openPullRequests } from "@kixel-ai/quest-github/claims";
import { type GitHubReader, object, repositoryPath, requirements } from "@kixel-ai/quest-github/client";
import { fileTexts, headFiles, openPullFiles } from "@kixel-ai/quest-github/files";
import { failedSince, REVIEW_CONTEXT, reviewStatuses, writerComments } from "@kixel-ai/quest-github/review-trust";
import { pullRequestStatuses } from "@kixel-ai/quest-github/status";
import type { ReviewAttempt } from "@kixel-ai/quest-protocol/pr-state";
import { attemptStall } from "../../review/stall";
import { trivialEdits } from "../../review/trivial";
import { GitError, git } from "../../sys/git";
import { isCachedRunawaySession } from "../../telemetry/health";
import { type PrStateDependencies, pullStates, type PullState as RecordedPull } from "../../telemetry/pr-state";
import { type ClaimDependencies, ensure, held, type Upstream, upstreamTip } from "../claims";
import { landingCheck } from "../landed";
import { checkWaits } from "../liveness";
import { compactions, currentSession, spentLoop } from "../loop";
import { parkedLanding, type Routine, routine } from "../routine";
import { type Reason, reason } from "./action";

/** One open PR as `plan` reads it. */
export interface PullState {
	/** Its triage from the sweep over every open PR. */
	sweep: PullFiles;
	pull: Pick<OpenPull, "branch" | "head" | "sha" | "body">;
	/** Null when the sweep already settles it: held, or in the merge queue. */
	status: Status | null;
	/** Its `## Waiting` items. */
	waits: CheckedWait[];
	/** Whether its base refuses a head with unresolved review threads. */
	resolvesThreads: boolean;
	/** The workflow files on its base, which say where a required check runs. */
	workflows: readonly string[];
	/** Why its base lands nothing without a maintainer's pick, or null when it does. */
	optOut: string | null;
	/** Whether it is a planning PR that needs no pick of its own. */
	routine: Routine | null;
	/** Whether `quest pr park` can retire a draft into its base. */
	parkable: boolean;
	/** Its writers and review findings as Kixel Quest records them, or null when unknown. */
	recorded: RecordedPull | null;
	/** Whether every edit since a stale review is proven trivial, so the review still covers the head. */
	trivial: boolean;
	/** Why its failing review stopped converging since a writer last commented, or null while it has not. */
	stall: string | null;
}

/** Everything `plan` decides from. */
export interface NextFacts {
	/** The upstream, as `owner/repo`. */
	repository: string;
	/** Who is asking, and whether they can push to the upstream. */
	viewer: string;
	push: boolean;
	/** The upstream default branch's quests, and the folder its tree sits in, such as `app/`, or `""` at the top level. */
	docs: Doc[];
	prefix: string;
	pulls: PullState[];
	/** The base quests with `## Waiting` items, in `quest waiting`'s order. */
	waiting: WaitingQuest[];
	/** The quest branches someone holds, and the PR on each. */
	claims: { branch: string; url: string | null }[];
	/** The local date, `YYYY-MM-DD`. */
	today: string;
	/** Epoch milliseconds. */
	now: number;
	/** The host asking. */
	host: HostFacts;
	afk: boolean;
	/** Why the session asking should hand its loop to a fresh one, if it should. */
	rotation: Reason[];
}

/** Why the session `env` names should hand the loop at `root` to a fresh one: it compacted, its spend is flagged as runaway, or it ran the loop past its budget. */
export function rotation(env: NodeJS.ProcessEnv, root: string, now = Date.now()): Reason[] {
	const session = currentSession(env);
	if (session === null) return [];
	const count = compactions(env, session);
	const spent = spentLoop(root, session, now);
	return [
		...(count > 0 ? [reason("compacted", String(count))] : []),
		...(isCachedRunawaySession(env, session.harness, session.session) ? [reason("runaway")] : []),
		...(spent !== null ? [reason("loop_budget", spent.spent)] : []),
	];
}

/** Read what `plan` decides from: `docs` at the upstream default branch's tip `base`, and everything else live. */
export async function gather(
	root: string,
	up: Upstream,
	tree: { base: string; branches: Map<string, string>; docs: Doc[] },
	options: Pick<NextFacts, "afk" | "today" | "now" | "rotation" | "host">,
	deps: ClaimDependencies & PrStateDependencies,
): Promise<NextFacts> {
	if (up.github === null) throw new Error("quest next reads GitHub, and the remote is not on GitHub");
	const { repository, repositoryId, defaultBranch, push, prefix } = up.github;
	const { docs, base } = tree;
	const reader = await deps.reader(repository);
	const paths = ready(docs, options.today);
	const [sweeps, open, viewer, { claims }] = await Promise.all([
		openPullFiles(reader, repository),
		openPullRequests(reader, repository),
		reader.viewer(),
		held(root, up, paths.map(questBranch), deps, tree.branches),
	]);
	const byNumber = new Map(open.map((pull) => [pull.number, pull]));
	// A PR opened or closed between the two reads is left to the next run.
	const pulls = sweeps.filter(({ number }) => byNumber.has(number));
	const settled = (sweep: PullFiles) => sweep.inMergeQueue === true || sweep.idleReason === "held";
	const unsettled = pulls.filter((sweep) => !settled(sweep));
	const bases = [...new Set(unsettled.map((sweep) => sweep.base!))];
	const [statuses, recorded, waiting, needs] = await Promise.all([
		pullRequestStatuses(
			unsettled.map(({ number }) => ({ ...repository, number })),
			reader.deps,
		),
		pullStates(
			unsettled.map(({ number }) => ({ repositoryId, number })),
			deps,
		),
		checkWaits(
			root,
			up.github,
			docs,
			pulls.map(({ number }) => byNumber.get(number)!).filter((pull) => handedBack(pull.body)),
			{ today: options.today, now: options.now, base: () => base, reader: deps.reader, warn: deps.warn },
		),
		Promise.all(
			bases.map(async (branch) => {
				const needs = await requirements(reader, repository, branch);
				const { rules } = needs;
				const parkable = branch === defaultBranch && parkedLanding(needs) !== null;
				const resolvesThreads = rules.some(
					(rule) => rule.type === "pull_request" && object(rule.parameters).required_review_thread_resolution === true,
				);
				const tip = branch === defaultBranch ? base : upstreamTip(root, up.git, branch);
				const manifest = git(root, ["ls-tree", "--full-tree", "--name-only", tip, MANIFEST_FILE]);
				const optOut = autoMergeOptOut(manifest === "" ? null : git(root, ["show", `${tip}:${MANIFEST_FILE}`]));
				return [branch, { resolvesThreads, workflows: workflowsAt(root, tip), optOut, parkable, tip }] as const;
			}),
		),
	]);
	const status = new Map(unsettled.map(({ number }, index) => [number, statuses[index]!]));
	const records = new Map(unsettled.map(({ number }, index) => [number, recorded[index]!]));
	const required = new Map(needs);
	const handed = new Map(waiting.map((each) => [each.pr, each]));
	const name = `${repository.owner}/${repository.repo}`;
	const inBase = (pull: OpenPull) => pull.head?.toLowerCase() === name.toLowerCase();
	const routines = new Map(
		await Promise.all(
			unsettled.map(async (sweep) => {
				const pull = byNumber.get(sweep.number)!;
				if (!inBase(pull)) return [sweep.number, null] as const;
				const [head, target] = [sweep.headSha!, sweep.base!];
				const kind = await routine(
					{ branch: pull.branch, body: pull.body, changes: sweep.changes, prefix },
					{
						texts: (at, paths) => fileTexts(reader, repository, at === "head" ? head : target, paths),
						draft: async (number) => {
							const draft = byNumber.get(number);
							const sha = pulls.find((each) => each.number === number)?.headSha;
							return draft?.draft && inBase(draft) && sha !== undefined ? { branch: draft.branch, sha } : null;
						},
					},
				);
				if (kind !== "park") return [sweep.number, kind] as const;
				// Nothing reviewed it, so the head's own files must be the one quest, and the check it would land by stands in.
				if ((await headFiles(reader, repository, target, head))?.length !== 1) return [sweep.number, null] as const;
				const findings = await landingCheck(root)({
					remote: `https://github.com/${name}.git`,
					base: target,
					branch: pull.branch,
					sha: head,
					token: deps.github().token,
					repository: name,
					closing: issueReferences(pull.body, name, true),
				});
				return [sweep.number, findings.length === 0 ? kind : null] as const;
			}),
		),
	);
	/** Proven on the commits themselves, fetched when missing; one GitHub no longer serves proves nothing, nor does a review a later round failed. */
	const trivial = async (sweep: PullFiles) => {
		const { head, author, reviewRecord: record } = status.get(sweep.number) ?? {};
		const tip = required.get(sweep.base!)?.tip;
		if (!head || !tip || author?.access !== "write" || !record?.localReview || record.state !== "stale") return false;
		try {
			for (const sha of [record.head, head]) ensure(root, up.git, sha);
		} catch (error) {
			if (error instanceof GitError) return false;
			throw error;
		}
		return (
			trivialEdits(root, record.head, head, tip) &&
			!(await failedSince(reader, { ...repository, number: sweep.number }, record.head))
		);
	};
	const trivials = new Map(
		await Promise.all(unsettled.map(async (each) => [each.number, await trivial(each)] as const)),
	);
	const stalls = new Map(
		await Promise.all(
			unsettled.map(async ({ number }, index) => {
				const attempts = recorded[index]?.progress.attempts ?? [];
				const failing = statuses[index]!.checks.failing.some((check) => check.name === REVIEW_CONTEXT);
				if (!failing || attemptStall(attempts) === null) return [number, null] as const;
				return [number, await stallSince(reader, { ...repository, number }, attempts)] as const;
			}),
		),
	);
	return {
		repository: name,
		viewer,
		push: push === true,
		docs,
		prefix,
		pulls: pulls.map((sweep) => {
			const at = required.get(sweep.base!);
			return {
				sweep,
				pull: byNumber.get(sweep.number)!,
				status: status.get(sweep.number) ?? null,
				waits: handed.get(sweep.url)?.waits ?? [],
				resolvesThreads: at?.resolvesThreads ?? false,
				workflows: at?.workflows ?? [],
				optOut: at?.optOut ?? null,
				parkable: at?.parkable ?? false,
				routine: routines.get(sweep.number) ?? null,
				recorded: records.get(sweep.number) ?? null,
				trivial: trivials.get(sweep.number) ?? false,
				stall: stalls.get(sweep.number) ?? null,
			};
		}),
		waiting: waiting.filter(({ pr }) => pr === null),
		claims,
		...options,
	};
}

/**
 * Why `attempts` on `pr` stalled since a writer last commented or a review last passed or was accepted, as `quest review`
 * counts it, or null. Attempts carry no time, so the failed review statuses set since say how many came after.
 */
async function stallSince(
	reader: GitHubReader,
	pr: PullRequest,
	attempts: readonly ReviewAttempt[],
): Promise<string | null> {
	const [comments, reviews] = await Promise.all([writerComments(reader, pr), reviewStatuses(reader, pr)]);
	const last = comments.at(-1);
	const told = last === undefined ? -Infinity : Date.parse(last.at);
	// GraphQL names only each commit's newest status, so a commit reviewed since then lists every one it was given.
	const lists = await Promise.all(
		reviews
			.filter(({ status }) => Date.parse(String(status.createdAt)) > told)
			.map(({ oid }) => reader.all(`${repositoryPath(pr)}/commits/${oid}/statuses?per_page=100`)),
	);
	const set = lists
		.flat()
		.filter(({ context }) => context === REVIEW_CONTEXT)
		.map(({ state, created_at }) => ({ state, at: Date.parse(String(created_at)) }));
	const answered = Math.max(told, ...set.filter(({ state }) => state === "success").map(({ at }) => at));
	if (answered === -Infinity) return attemptStall(attempts);
	return attemptStall(attempts, set.filter(({ state, at }) => state === "failure" && at > answered).length);
}

/** The text of each workflow file at `commit`. */
function workflowsAt(root: string, commit: string): string[] {
	return git(root, ["ls-tree", "--full-tree", "-z", "--name-only", commit, ".github/workflows/"])
		.split("\0")
		.filter((path) => /\.ya?ml$/.test(path))
		.map((path) => git(root, ["show", `${commit}:${path}`]));
}
