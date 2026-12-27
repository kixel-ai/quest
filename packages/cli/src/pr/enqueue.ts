// `cli_auto_enqueue`: whether `quest pr ready` may land the PR it just readied with nobody picking it. It is stricter than
// a coordinator's auto-merge pick, which settles by judgment what this refuses. Each gate fails closed.

import { branchQuest } from "@kixel-ai/quest-core/doc";
import { type LandingReceipt, type PullRequest, Refusal } from "@kixel-ai/quest-core/forge";
import { autoMergeOptOut, MANIFEST_FILE, manifestIncludes, orchestratorDecisions } from "@kixel-ai/quest-core/manifest";
import { type ChangedFile, type EnqueueFacts, evaluatePr } from "@kixel-ai/quest-core/pr-policy";
import {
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
import { fileChange, fileTexts, headFiles } from "@kixel-ai/quest-github/files";
import { LAND_CHECK } from "@kixel-ai/quest-github/land";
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
	const inBase = head.repo != null && object(head.repo).id === object(base.repo).id;
	const body = typeof pull.body === "string" ? pull.body : "";
	const quest = `${prefix}${branchQuest(branch)}`;
	const queue = needs.rules.some((rule) => rule.type === "merge_queue");
	const landed = needs.checks.some(({ name }) => name === LAND_CHECK);
	const methods = ["allow_merge_commit", "allow_squash_merge", "allow_rebase_merge"];
	const read = await fileTexts(reader, pr, target, [MANIFEST_FILE, quest]);
	const root = read.get(MANIFEST_FILE) ?? null;
	const manifests = new Map([
		[MANIFEST_FILE, root],
		...(await fileTexts(reader, pr, target, root === null ? [] : manifestIncludes(root))),
	]);
	const readManifest = (path: string) => {
		const text = manifests.get(path) ?? null;
		return text === null ? null : { kind: "file" as const, text };
	};
	const orchestrator = orchestratorDecisions(readManifest);
	return {
		...status,
		title: string(pull.title),
		body,
		branch,
		inBase,
		optOut: autoMergeOptOut(readManifest),
		orchestratorDecisions: orchestrator,
		tracked: branch.startsWith("quest/") && read.get(quest) != null,
		routine: files === null ? null : await readRoutine(reader, pr, pull, files, prefix, orchestrator),
		files,
		resolvesThreads: needs.rules.some(
			(rule) => rule.type === "pull_request" && object(rule.parameters).required_review_thread_resolution === true,
		),
		gated: queue || needs.checks.length > 0 || needs.workflows.length > 0,
		queued: queue || landed,
		ambiguousMethod: !queue && !landed && methods.filter((name) => repository[name] === true).length > 1,
	};
}

function changedFile(row: ObjectValue): ChangedFile {
	const patch = typeof row.patch === "string" ? row.patch : null;
	const lines = patch?.split("\n").filter((line) => line.startsWith("+"));
	return {
		path: string(row.filename),
		previous: typeof row.previous_filename === "string" ? row.previous_filename : null,
		change: fileChange(row.status),
		added: lines?.map((line) => line.slice(1)).join("\n") ?? (Number(row.additions) === 0 ? "" : null),
	};
}
