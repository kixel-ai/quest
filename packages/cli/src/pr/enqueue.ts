// `cli_auto_enqueue`: whether `quest pr ready` may land the PR it just readied with nobody picking it. It is stricter than
// a coordinator's auto-merge pick, which settles by judgment what this refuses. Each gate fails closed.

import { branchQuest } from "@kixel-ai/quest-core/doc";
import { type LandingReceipt, type PullRequest, Refusal } from "@kixel-ai/quest-core/forge";
import {
	autoMergeOptOut,
	conventionalTitles,
	MANIFEST_FILE,
	manifestIncludes,
	orchestratorDecisions,
	TITLE_POLICY_FILES,
} from "@kixel-ai/quest-core/manifest";
import { destructiveMigrationReason, type EnqueueFacts, evaluatePr, titlePolicy } from "@kixel-ai/quest-core/pr-policy";
import {
	ALLOWS,
	GitHub,
	type GitHubDependencies,
	GitHubReader,
	type ObjectValue,
	object,
	reading,
	repositoryPath,
	requirements,
	string,
} from "@kixel-ai/quest-github/client";
import { changedFile, fileTexts, headFiles, repoDecisionChange } from "@kixel-ai/quest-github/files";
import { pullRequestStatus } from "@kixel-ai/quest-github/status";
import { OWN_MERGE } from "../ci/own-build";
import type { RepositoryReader } from "./hold";
import { type LandRequest, land } from "./hold";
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
		return await land(pr, { sha: head, auto: true, prefix, check, picked }, deps, async () => read, reader);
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
	const [status, needs, rows] = await Promise.all([
		pullRequestStatus(pr, reader.deps),
		requirements(reader, pr, target),
		headFiles(reader, pr, target, sha),
	]);
	if (status.head !== sha)
		throw new Error(`the head of ${status.url} moved while it was read; run quest pr ready again`);
	const files = rows?.map(changedFile) ?? null;
	const destructiveMigration = files === null ? null : destructiveMigrationReason(files);
	const inBase = head.repo != null && object(head.repo).id === object(base.repo).id;
	const body = typeof pull.body === "string" ? pull.body : "";
	const quest = `${prefix}${branchQuest(branch)}`;
	const queue = needs.mergeQueue;
	const landed = needs.landApps.length > 0;
	const methods = Object.values(ALLOWS);
	const read = await fileTexts(reader, pr, target, [...TITLE_POLICY_FILES, quest]);
	const root = read.get(MANIFEST_FILE) ?? null;
	const manifests = new Map([
		[MANIFEST_FILE, root],
		...(await fileTexts(reader, pr, target, root === null ? [] : manifestIncludes(root))),
	]);
	const readManifest = (path: string) => {
		const text = manifests.get(path) ?? read.get(path) ?? null;
		return text === null ? null : { kind: "file" as const, text };
	};
	const orchestrator = orchestratorDecisions(readManifest);
	const repoDecisions = files?.some(({ path, previous }) => path === MANIFEST_FILE || previous === MANIFEST_FILE)
		? await repoDecisionChange(reader, pr, target, sha)
		: null;
	return {
		...status,
		title: string(pull.title),
		titlePolicy: titlePolicy(conventionalTitles(readManifest), { branch, inBase, bot: status.securityPassExempt }),
		body,
		branch,
		inBase,
		optOut: autoMergeOptOut(readManifest),
		orchestratorDecisions: orchestrator,
		tracked: branch.startsWith("quest/") && read.get(quest) != null,
		routine: files === null ? null : await readRoutine(reader, pr, pull, files, prefix, orchestrator),
		files,
		destructiveMigration,
		repoDecisions,
		resolvesThreads: needs.resolvesThreads,
		gated: queue || needs.checks.length > 0 || needs.workflows.length > 0,
		queued: queue || landed,
		ambiguousMethod: !queue && !landed && methods.filter((name) => repository[name] === true).length > 1,
	};
}
