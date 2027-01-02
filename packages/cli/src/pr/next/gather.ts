// The facts `plan` decides from, and the reads that collect them.

import { branchQuest, type Doc, type HostFacts, parse, questBranch, type Size, size } from "@kixel-ai/quest-core/doc";
import {
	InputError,
	type OpenPull,
	type PullFiles,
	type PullRequest,
	type Repository,
	type Status,
} from "@kixel-ai/quest-core/forge";
import { issueReferences } from "@kixel-ai/quest-core/issues";
import { orchestratorDecisions, reviewGuard } from "@kixel-ai/quest-core/manifest-decisions";
import {
	autoMergeOptOut,
	BACK_SYNC,
	commitReader,
	conventionalTitles,
	PROMOTION,
} from "@kixel-ai/quest-core/manifest-parse";
import { MANIFEST_FILE } from "@kixel-ai/quest-core/manifest-types";
import { handedBack } from "@kixel-ai/quest-core/pr-body";
import { PICK_CLEARS } from "@kixel-ai/quest-core/pr-policy";
import { ready } from "@kixel-ai/quest-core/ready";
import type { CheckedWait, WaitingQuest } from "@kixel-ai/quest-core/unblocked";
import { namedPullRequests, pullsBetween } from "@kixel-ai/quest-github/claims";
import { GitHubGraphQLError, type GitHubReader, repositoryPath, requirements } from "@kixel-ai/quest-github/client";
import {
	disabledWorkflowPaths,
	fileTexts,
	type headChanges,
	headFiles,
	namedPullFiles,
	openPullFilesAndPulls,
	workflowPathsAt,
} from "@kixel-ai/quest-github/files";
import { REVIEW_CONTEXT, reviewStatuses, writerComments } from "@kixel-ai/quest-github/review-trust";
import { landPicked } from "@kixel-ai/quest-github/signals";
import { pullRequestStatuses } from "@kixel-ai/quest-github/status";
import type { ReviewAttempt } from "@kixel-ai/quest-protocol/pr-state";
import { recordedStall } from "../../review/stall";
import { git } from "../../sys/git";
import { type PrStateDependencies, pullStates, type PullState as RecordedPull } from "../../telemetry/pr-state";
import { type ClaimDependencies, held, same, type Upstream, upstreamTip } from "../claims";
import { gitHubWriteToken } from "../github";
import { landingCheck } from "../landed";
import { exempt, readLandingFacts } from "../landing-gates";
import { checkWaits } from "../liveness";
import { PARKING, parkedLanding, type Routine, routine, supersededDraft } from "../routine";
import { expectedPrWorkflows } from "./checks";
import { classify } from "./classify";

/** One open PR as `plan` reads it. */
export interface PullState {
	/** Its triage from the sweep over every open PR. */
	sweep: PullFiles;
	/** Paths it changes that the sweep lacks, as the old side of a rename; null when they could not all be listed. */
	unswept?: readonly string[] | null;
	/** What it does to each file, with where each rename came from; replaces the sweep's when read. */
	changes?: NonNullable<Awaited<ReturnType<typeof headChanges>>>["changes"];
	pull: Pick<OpenPull, "branch" | "head" | "sha" | "body" | "title">;
	/** Verified only when a recorded pick would clear a blocker on this head. */
	landPick?: boolean;
	/** Non-park review exemption, checked only when the review would otherwise be required. */
	exempt?: boolean;
	/** GitHub has not listed the bot push in branch activity yet, so the next action should explain the transient gate. */
	activityUnlisted?: boolean;
	/** Null when the sweep already settles it: held, or in the merge queue. */
	status: Status | null;
	/** Its `## Waiting` items. */
	waits: CheckedWait[];
	/** Whether its base refuses a head with unresolved review threads. */
	resolvesThreads: boolean;
	/** Whether its base has a merge queue or `quest land`, which tests the head again before landing. */
	queued?: boolean;
	/** Whether its base has a merge queue, `quest land`, required check, or required workflow. */
	gated?: boolean;
	/** The workflow files on its base, which say where a required check runs. */
	workflows: readonly string[];
	/** Base workflow files with their repository-relative paths, used to match reported Actions workflow runs. */
	workflowFiles: readonly { path: string; text: string }[];
	/** Workflow file paths (e.g. `.github/workflows/ci.yml`) that have reported a check run on this PR's head. */
	reportedWorkflows: readonly string[];
	/** Workflow file paths present in this PR head's own tree, when read to avoid waiting on newly added base workflows. */
	headWorkflowPaths?: readonly string[];
	/** Workflow paths explicitly reported as disabled by GitHub Actions. */
	disabledWorkflows?: readonly string[];
	/** Why its base lands nothing without a maintainer's pick, or null when it does. */
	optOut: string | null;
	/** What makes its base require Conventional Commits PR titles, or null. */
	conventionalTitles?: string | null;
	/** Whether its base's `quest.toml` sets `[repo] decisions = "orchestrator"`. */
	orchestratorDecisions?: boolean;
	/** Why its base's `quest.toml` guards every PR's review, or null when size decides. */
	reviewGuard?: string | null;
	/** Whether it is a planning PR that needs no pick of its own. */
	routine: Routine | null;
	/** Whether `quest pr park` can retire a draft into its base. */
	parkable: boolean;
	/** Its writers and review findings as Kixel Quest records them, or null when unknown. */
	recorded: RecordedPull | null;
	/** Its status for its action to carry, read even when the sweep settles it; only for a PR asked for by name. */
	shown?: Status;
	/** Why its failing review stopped converging since a writer last commented, or null while it has not. */
	stall: string | null;
	/** Why its migration changes may destroy stored data, or null when they are safe. */
	destructiveMigration?: string | null;
	/** Why its change to a workflow, an action, or the code owners needs a person's pick, or null. */
	protectedPath?: string | null;
	/** Why the root manifest's decision owner or review policy changed, or null. */
	repoDecisions?: string | null;
	/**
	 * The PR's claimed quest size on its actual target base when that base differs from the default branch (`null` when
	 * absent or unsized there). Omitted for default-branch PRs, whose quests live in {@link NextFacts.docs}.
	 */
	baseQuestSize?: Size | null;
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
	/** Whether the upstream default branch's `quest.toml` sets `[repo] decisions = "orchestrator"`. */
	orchestratorDecisions?: boolean;
	/** Why the upstream default branch's `quest.toml` guards every PR's review, or null when size decides. */
	reviewGuard?: string | null;
	/**
	 * The PRs asked for by number, the only ones to get an action, or null for every PR, quest, and wait. `pulls` may
	 * hold others that decide theirs.
	 */
	only: readonly number[] | null;
}

/** `only`'s open PRs, with the ones that decide their actions: the draft one parks, and the PR parking one. */
async function readNamed(reader: GitHubReader, repository: Repository, only: readonly number[]) {
	const read = (numbers: readonly number[]) =>
		Promise.all([namedPullFiles(reader, repository, numbers), namedPullRequests(reader, repository, numbers)]);
	const [sweeps, open] = await read(only);
	const name = `${repository.owner}/${repository.repo}`.toLowerCase();
	const linked = await Promise.all(
		open.map(async ({ branch, body, draft, head, number }) => {
			if (head?.toLowerCase() !== name) return [];
			if (PARKING.test(branch)) return [supersededDraft(body)?.number ?? []].flat();
			// `quest pr park` ends its branch with the draft's number.
			return draft && branch.startsWith("quest/") && handedBack(body)
				? pullsBetween(reader, repository, "quest-park/", `-${number}`)
				: [];
		}),
	);
	const others = [...new Set(linked.flat())].filter((number) => !only.includes(number));
	const context = await Promise.all(
		others.map((number) =>
			read([number]).catch((error: unknown) => {
				// A body may name a PR that is not there, which a sweep would not list either.
				if (error instanceof GitHubGraphQLError && error.types.every((type) => type === "NOT_FOUND")) return [[], []];
				throw error;
			}),
		),
	);
	return {
		sweeps: [...sweeps, ...context.flatMap(([files]) => files)],
		open: [...open, ...context.flatMap(([, pulls]) => pulls)],
		authored: undefined,
	};
}

/**
 * Read what `plan` decides from: `docs` at the upstream default branch's tip `base`, and everything else live. With
 * `only`, it reads just those PRs, never the others, the claims, or the quests' waits.
 */
export async function gather(
	root: string,
	up: Upstream,
	tree: { base: string; branches: Map<string, string>; docs: Doc[] },
	options: Pick<NextFacts, "afk" | "today" | "now" | "host"> & { only: readonly PullRequest[] | null },
	deps: ClaimDependencies & PrStateDependencies,
): Promise<NextFacts> {
	if (up.github === null) throw new Error("quest next reads GitHub, and the remote is not on GitHub");
	const { repository, repositoryId, defaultBranch, push, prefix } = up.github;
	const { docs, base } = tree;
	const reader = await deps.reader(repository);
	for (const pull of options.only ?? [])
		if (!same(pull, repository))
			throw new InputError(
				`${pull.owner}/${pull.repo}#${pull.number} is not in ${repository.owner}/${repository.repo}, whose PRs this checkout's quest next sorts`,
			);
	const only = options.only && [...new Set(options.only.map(({ number }) => number))];
	const [{ sweeps, open, authored }, viewer] = await Promise.all([
		only
			? readNamed(reader, repository, only)
			: openPullFilesAndPulls(reader, repository).then(({ files: sweeps, pulls: authored }) => ({
					sweeps,
					open: authored.map(({ pull }) => pull),
					authored,
				})),
		reader.viewer(),
	]);
	const claims = only
		? []
		: (await held(root, up, ready(docs, options.today).map(questBranch), deps, tree.branches, authored)).claims;
	const byNumber = new Map(open.map((pull) => [pull.number, pull]));
	// A PR opened or closed between the two reads is left to the next run.
	const pulls = sweeps.filter(({ number }) => byNumber.has(number));
	for (const number of only ?? [])
		if (!pulls.some((each) => each.number === number))
			deps.warn(`https://github.com/${repository.owner}/${repository.repo}/pull/${number} is not open`);
	const settled = (sweep: PullFiles) => sweep.inMergeQueue === true || sweep.idleReason === "held";
	const unsettled = pulls.filter((sweep) => !settled(sweep));
	// A PR asked for by name shows its status even where the sweep decides its action.
	const shown = only ? pulls : unsettled;
	const bases = [...new Set(unsettled.map((sweep) => sweep.base!))];
	const reportedWorkflows = new Map<number, string[]>();
	const [statuses, recorded, waiting, needs] = await Promise.all([
		pullRequestStatuses(
			shown.map(({ number }) => ({ ...repository, number })),
			reader.deps,
			"pr",
			reportedWorkflows,
		),
		pullStates(
			unsettled.map(({ number }) => ({ repositoryId, number })),
			deps,
		),
		checkWaits(
			root,
			up.github,
			// Only the PRs' own waits count toward their actions.
			only ? [] : docs,
			pulls.map(({ number }) => byNumber.get(number)!).filter((pull) => handedBack(pull.body)),
			{ today: options.today, now: options.now, base: () => base, reader: deps.reader, warn: deps.warn },
		),
		Promise.all(
			bases.map(async (branch) => {
				const needs = await requirements(reader, repository, branch);
				const parkable = branch === defaultBranch && parkedLanding(needs) !== null;
				const resolvesThreads = needs.resolvesThreads;
				const queued = needs.mergeQueue || needs.landApps.length > 0;
				const gated = queued || needs.checks.length > 0 || needs.workflows.length > 0;
				const tip = branch === defaultBranch ? base : upstreamTip(root, up.git, branch);
				const read = commitReader((args) => git(root, args), tip);
				const optOut = autoMergeOptOut(read);
				const orchestrator = orchestratorDecisions(read);
				const workflowFiles = workflowsAt(root, tip);
				return [
					branch,
					{
						resolvesThreads,
						queued,
						gated,
						workflows: workflowFiles.map(({ text }) => text),
						workflowFiles,
						optOut,
						guard: reviewGuard(read),
						titles: conventionalTitles(read),
						orchestrator,
						parkable,
						tip,
						read,
					},
				] as const;
			}),
		),
	]);
	const status = new Map(shown.map(({ number }, index) => [number, statuses[index]!]));
	const records = new Map(unsettled.map(({ number }, index) => [number, recorded[index]!]));
	const required = new Map(needs);
	const handed = new Map(waiting.map((each) => [each.pr, each]));
	const checkLanding = landingCheck(root);
	const name = `${repository.owner}/${repository.repo}`;
	const inBase = (pull: OpenPull) => pull.head?.toLowerCase() === name.toLowerCase();
	const routines = new Map(
		// Reuse the landing checker and its parsed base tree across all park candidates.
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
					required.get(target)?.orchestrator ?? false,
				);
				if (kind !== "park") return [sweep.number, kind] as const;
				// Nothing reviewed it, so the head's own files must be the one quest, and the check it would land by stands in.
				if ((await headFiles(reader, repository, target, head))?.length !== 1) return [sweep.number, null] as const;
				const findings = await checkLanding({
					remote: `https://github.com/${name}.git`,
					base: target,
					branch: pull.branch,
					sha: head,
					token: await gitHubWriteToken(deps.github()),
					repository: name,
					closing: issueReferences(pull.body, name, true),
				});
				return [sweep.number, findings.length === 0 ? kind : null] as const;
			}),
		),
	);
	const stalls = new Map(
		await Promise.all(
			unsettled.map(async ({ number }, index) => {
				const attempts = recorded[index]?.progress.attempts ?? [];
				const failing = status.get(number)!.checks.failing.some((check) => check.name === REVIEW_CONTEXT);
				if (!failing || recordedStall(attempts) === null) return [number, null] as const;
				return [number, await stallSince(reader, { ...repository, number }, attempts)] as const;
			}),
		),
	);
	const fileFacts = (sweep: PullFiles, source: Parameters<typeof readLandingFacts>[3]) =>
		readLandingFacts(
			reader,
			repository,
			{
				base: sweep.base!,
				baseSha: required.get(sweep.base!)!.tip,
				sha: sweep.headSha!,
				branch: byNumber.get(sweep.number)!.branch,
			},
			source,
		);
	const landing = new Map(
		await Promise.all(unsettled.map(async (sweep) => [sweep.number, await fileFacts(sweep, { sweep })] as const)),
	);

	const readDefault = commitReader((args) => git(root, args), base);
	const defaultOrchestrator = required.get(defaultBranch)?.orchestrator ?? orchestratorDecisions(readDefault);
	const facts: NextFacts = {
		repository: name,
		viewer,
		push: push === true,
		docs,
		prefix,
		pulls: pulls.map((sweep) => {
			const pull = byNumber.get(sweep.number)!;
			const at = required.get(sweep.base!);
			const baseQuestSize =
				at !== undefined && sweep.base !== defaultBranch && pull.branch.startsWith("quest/")
					? questSizeAt(at.read, prefix, branchQuest(pull.branch))
					: undefined;
			return {
				sweep,
				...fileState(sweep, landing.get(sweep.number)),
				pull,
				...(baseQuestSize !== undefined && { baseQuestSize }),
				status: settled(sweep) ? null : (status.get(sweep.number) ?? null),
				...(only && { shown: status.get(sweep.number)! }),
				waits: handed.get(sweep.url)?.waits ?? [],
				resolvesThreads: at?.resolvesThreads ?? false,
				queued: at?.queued ?? false,
				gated: at?.gated ?? false,
				workflows: at?.workflows ?? [],
				workflowFiles: at?.workflowFiles ?? [],
				reportedWorkflows: reportedWorkflows.get(sweep.number) ?? [],
				optOut: at?.optOut ?? null,
				conventionalTitles: at?.titles ?? null,
				orchestratorDecisions: at?.orchestrator ?? false,
				reviewGuard: at?.guard ?? null,
				parkable: at?.parkable ?? false,
				routine: routines.get(sweep.number) ?? null,
				recorded: records.get(sweep.number) ?? null,
				stall: stalls.get(sweep.number) ?? null,
			};
		}),
		waiting: waiting.filter(({ pr }) => pr === null),
		claims,
		orchestratorDecisions: defaultOrchestrator,
		reviewGuard: reviewGuard(readDefault),
		...options,
		only,
	};
	let disabled: Promise<Set<string>> | undefined;
	const disabledWorkflows = () => (disabled ??= disabledWorkflowPaths(reader, repository));
	// Ask the policy first. Tracking changes only the judge questions, never which gate needs a read.
	await Promise.all(
		facts.pulls.map(async (state) => {
			const { sweep, pull, status } = state;
			if (!status || !facts.push || (only && !only.includes(sweep.number))) return;
			// On ungated, unqueued PRs with unreported expected workflows, exclude workflows absent from the head tree
			// (added/renamed on base since the last push) and workflows explicitly disabled in GitHub Actions settings.
			if (!state.gated && !state.queued && state.workflowFiles.length > 0 && state.routine !== "park") {
				const reported = new Set(state.reportedWorkflows);
				const files = state.unswept?.length ? [...sweep.files, ...state.unswept] : sweep.files;
				const missing = expectedPrWorkflows(state.workflowFiles, {
					base: sweep.base!,
					branch: pull.branch,
					fork: pull.head?.toLowerCase() !== name.toLowerCase(),
					files: state.unswept === null ? null : files,
				}).filter((path) => !reported.has(path));
				if (missing.length > 0) {
					const [headPaths, disabledPaths] = await Promise.all([
						workflowPathsAt(reader, repository, status.head),
						disabledWorkflows(),
					]);
					state.headWorkflowPaths = [...headPaths];
					state.disabledWorkflows = [...disabledPaths];
				}
			}
			const probe = () => classify(state, facts, true);
			let verdict = probe();
			const { branch } = pull;
			const needsReview =
				verdict?.action === "dispatch_review" &&
				verdict.reasons.some(
					({ code }) => code === "missing_review" || code === "stale_review" || code === "ask_first",
				);
			// A writer can get an attestation with a new round. An in-base bot can only get a pick or an exemption.
			const needsBotPick =
				status.securityPassExempt &&
				status.reviewRecord?.askFirst == null &&
				verdict?.reasons.some(({ code }) => code === "ask_first" || code === "decisions_pending");
			if (
				(needsReview || needsBotPick || verdict?.reasons.some(({ code }) => code === "quest_drop")) &&
				pull.head?.toLowerCase() === name.toLowerCase() &&
				(branch === PROMOTION ||
					branch === BACK_SYNC ||
					branch.startsWith("retire/") ||
					(status.securityPassExempt && !PARKING.test(branch)))
			) {
				const base = sweep.base!;
				const { tip, orchestrator } = required.get(base)!;
				const manifest = commitReader((args) => git(root, args), tip)(MANIFEST_FILE);
				const activity = await exempt(
					reader,
					{ ...repository, number: sweep.number, base },
					{ sha: status.head, at: tip, files: await headFiles(reader, repository, base, status.head), prefix },
					manifest?.kind === "file" ? manifest.text : null,
					orchestrator,
				);
				state.exempt = activity === "exempt";
				state.activityUnlisted = activity === "unlisted";
				if (activity === "unlisted") {
					state.exempt = false;
					verdict = {
						...verdict!,
						reasons: [
							...verdict!.reasons,
							{ code: "ask_first", detail: "GitHub has not listed this bot push in branch activity yet" },
						],
					};
				} else if (state.exempt) verdict = probe();
			}
			if (verdict?.reasons.some(({ code }) => PICK_CLEARS.some((gate) => code === gate)))
				state.landPick = await landPicked(reader, repository, sweep.number, [status.head]);
			// GitHub refreshes a PR's own file list, which the sweep read, only some time after a push. So list a would-be
			// candidate's files at its exact head, as landing does, before naming it one.
			if (probe()?.action === "merge_candidate")
				Object.assign(
					state,
					fileState(
						sweep,
						await fileFacts(sweep, { files: await headFiles(reader, repository, sweep.base!, sweep.headSha!) }),
					),
				);
		}),
	);
	return facts;
}

/** What the files `policy` read need, and those `sweep` lacks, or nothing for a PR whose files were not read. */
function fileState(
	sweep: PullFiles,
	policy: Awaited<ReturnType<typeof readLandingFacts>> | undefined,
): Pick<PullState, "unswept" | "changes" | "destructiveMigration" | "protectedPath" | "repoDecisions"> {
	if (policy === undefined) return {};
	const { changed, destructiveMigration, protectedPath, repoDecisions } = policy;
	return {
		unswept: changed === null ? null : changed.paths.filter((path) => !sweep.files.includes(path)),
		...(changed && { changes: changed.changes }),
		destructiveMigration,
		protectedPath,
		repoDecisions,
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
	if (answered === -Infinity) return recordedStall(attempts);
	return recordedStall(attempts, set.filter(({ state, at }) => state === "failure" && at > answered).length);
}

/** The size of `path` under `prefix` on a non-default base, or null when absent or unsized. */
function questSizeAt(read: ReturnType<typeof commitReader>, prefix: string, path: string): Size | null {
	const file = read(prefix + path);
	return file?.kind === "file" ? size(parse(path, file.text)) : null;
}

/** Each workflow file's path and text at `commit`. */
function workflowsAt(root: string, commit: string): { path: string; text: string }[] {
	return git(root, ["ls-tree", "--full-tree", "-z", "--name-only", commit, ".github/workflows/"])
		.split("\0")
		.filter((path) => /\.ya?ml$/.test(path))
		.map((path) => ({ path, text: git(root, ["show", `${commit}:${path}`]) }));
}
