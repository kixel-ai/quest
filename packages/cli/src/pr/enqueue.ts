// `cli_auto_enqueue`: whether `quest pr ready` may land the PR it just readied with nobody picking it. It is stricter than
// a coordinator's auto-merge pick, which settles by judgment what this refuses. Each gate fails closed.

import { branchQuest } from "@kixel-ai/quest-core/doc";
import { type LandingReceipt, type PullRequest, Refusal } from "@kixel-ai/quest-core/forge";
import { autoMergeOptOut, conventionalTitles, TITLE_POLICY_FILES } from "@kixel-ai/quest-core/manifest-parse";
import { type EnqueueFacts, evaluatePr, titlePolicy } from "@kixel-ai/quest-core/pr-policy";
import {
	ALLOWS,
	GitHub,
	type GitHubDependencies,
	GitHubReader,
	type ObjectValue,
	object,
	type RepositoryReader,
	reading,
	repositoryPath,
	requirements,
	string,
} from "@kixel-ai/quest-github/client";
import {
	baseWorkflows,
	changedFile,
	disabledWorkflowPaths,
	headFiles,
	workflowPathsAt,
} from "@kixel-ai/quest-github/files";
import { pullRequestStatus } from "@kixel-ai/quest-github/status";
import { OWN_MERGE } from "../ci/own-build";

import { type LandRequest, land } from "./land-flow";
import { baseDecisions, readLandingFacts } from "./landing-gates";
import { expectedPrWorkflows, unreportedPrWorkflows } from "./next/checks";
import { readRoutine } from "./routine";

/** Why `quest pr ready` leaves the PR for a pick, or null when it lands it. */
export const enqueueRefusal = (facts: EnqueueFacts): string | null =>
	evaluatePr(facts, "cli_auto_enqueue").blockers[0]?.detail ?? null;

export interface EnqueueOptions extends Pick<LandRequest, "check" | "picked"> {
	/** The folder the quest tree sits in, such as `app/`, or `""` at the top level. */
	prefix: string;
	/** Whether the running quest is built from `head`, so it is not one to land it. */
	own(head: string): boolean;
}

/** Land the ready, unheld `pr` when {@link enqueueRefusal} allows it, else say why it waits for a pick. */
export async function enqueue(
	pr: PullRequest,
	{ prefix, own, check, picked }: EnqueueOptions,
	deps: GitHubDependencies,
	reader?: RepositoryReader,
): Promise<LandingReceipt | { skipped: string }> {
	const github = new GitHub(deps);
	const repository = object(await (await github.request(repositoryPath(pr))).json());
	// Asked first, since GitHub hides what the rest reads from anyone else.
	if (repository.permissions == null || object(repository.permissions).push !== true)
		return { skipped: "you cannot push to the base repository" };
	const read = reader === undefined ? new GitHubReader(reading(deps)) : await reader(pr);
	const facts = await enqueueFacts(github, read, pr, repository, prefix);
	const { head } = facts;
	if (own(head)) return { skipped: OWN_MERGE };
	const refusal = enqueueRefusal(facts);
	if (refusal !== null) return { skipped: refusal };
	try {
		return await land(pr, { sha: head, auto: true, prefix, check, picked }, deps, {
			reader: read,
			repositoryReader: reader,
		});
	} catch (error) {
		if (error instanceof Refusal) return { skipped: error.message };
		throw error;
	}
}

/** Read `pr` as {@link enqueueRefusal} judges it, live from GitHub. */
async function enqueueFacts(
	github: GitHub,
	reader: GitHubReader,
	pr: PullRequest,
	repository: ObjectValue,
	prefix: string,
): Promise<EnqueueFacts> {
	const json = async (path: string) => object(await (await github.request(path)).json());
	const pull = await json(`${repositoryPath(pr)}/pulls/${pr.number}`);
	const [base, head] = [object(pull.base), object(pull.head)];
	const [target, branch, sha] = [string(base.ref), string(head.ref), string(head.sha)];
	const reportedWorkflows = new Map<number, string[]>();
	const [status, needs, rows] = await Promise.all([
		pullRequestStatus(pr, reader.deps, { reportedWorkflows }),
		requirements(reader, pr, target),
		headFiles(reader, pr, target, sha),
	]);
	if (status.head !== sha)
		throw new Error(`the head of ${status.url} moved while it was read; run quest pr ready again`);
	const files = rows?.map(changedFile) ?? null;
	const inBase = head.repo != null && object(head.repo).id === object(base.repo).id;
	const body = typeof pull.body === "string" ? pull.body : "";
	const quest = branch.startsWith("quest/") ? `${prefix}${branchQuest(branch)}` : undefined;
	const queue = needs.mergeQueue;
	const landed = needs.landApps.length > 0;
	const methods = Object.values(ALLOWS);
	const { orchestrator, readManifest } = await baseDecisions(
		reader,
		pr,
		target,
		quest ? [...TITLE_POLICY_FILES, quest] : TITLE_POLICY_FILES,
	);
	// A capped listing already blocks auto-enqueue, so no tree walk can clear it.
	const policy =
		rows === null
			? null
			: await readLandingFacts(reader, pr, { base: target, baseSha: string(base.sha), sha, branch }, { files: rows });
	const routine = files === null ? null : await readRoutine(reader, pr, pull, files, prefix, orchestrator);
	const queued = queue || landed;
	const gated = queued || needs.checks.length > 0 || needs.workflows.length > 0;
	let unreportedWorkflows: string[] | undefined;
	if (
		routine !== "park" &&
		!gated &&
		!queued &&
		status.checks.failing.length === 0 &&
		status.checks.pending.length === 0 &&
		status.checks.passed > (status.reviewRecord?.state === "current" ? 1 : 0)
	) {
		const workflows = await baseWorkflows(reader, pr, target);
		const changedPaths =
			files === null ? null : files.flatMap(({ path, previous }) => (previous === null ? [path] : [path, previous]));
		const filter = { base: target, branch, fork: !inBase, files: changedPaths };
		const reportedPaths = new Set(reportedWorkflows.get(pr.number) ?? []);
		const missing = expectedPrWorkflows(workflows, filter).filter((path) => !reportedPaths.has(path));
		if (missing.length > 0) {
			const [headPaths, disabledPaths] = await Promise.all([
				workflowPathsAt(reader, pr, sha),
				disabledWorkflowPaths(reader, pr),
			]);
			unreportedWorkflows = unreportedPrWorkflows(workflows, filter, { reportedPaths, headPaths, disabledPaths });
		}
	}
	return {
		...status,
		title: string(pull.title),
		titlePolicy: titlePolicy(conventionalTitles(readManifest), { branch, inBase, bot: status.securityPassExempt }),
		body,
		branch,
		inBase,
		optOut: autoMergeOptOut(readManifest),
		orchestratorDecisions: orchestrator,
		tracked: quest !== undefined && readManifest(quest) !== null,
		routine,
		files,
		protectedPath: policy?.protectedPath,
		destructiveMigration: policy?.destructiveMigration,
		repoDecisions: policy?.repoDecisions,
		resolvesThreads: needs.resolvesThreads,
		gated,
		queued,
		...(unreportedWorkflows !== undefined && { unreportedWorkflows }),
		ambiguousMethod: !queue && !landed && methods.filter((name) => repository[name] === true).length > 1,
	};
}
