// `cli_auto_enqueue`: whether `quest ready` may land the PR it just readied with nobody picking it. It is stricter than
// a coordinator's auto-merge pick, which settles by judgment what this refuses. Each gate fails closed.

import { refused as causedByRefused } from "@kixel-ai/quest-core/caused";
import { branchQuest } from "@kixel-ai/quest-core/doc";
import {
	type FileChange,
	type LandingReceipt,
	type PullRequest,
	Refusal,
	type Status,
} from "@kixel-ai/quest-core/forge";
import { protectedReason } from "@kixel-ai/quest-core/paths";
import { handedBack } from "@kixel-ai/quest-core/pr-body";
import {
	GitHub,
	type GitHubDependencies,
	type ObjectValue,
	object,
	reading,
	repositoryPath,
	requirements,
	string,
} from "@kixel-ai/quest-github/client";
import { fileChange, fileTexts, headFiles } from "@kixel-ai/quest-github/files";
import { LAND_CHECK, QUEUE_CHECK } from "@kixel-ai/quest-github/land";
import { pullRequestStatus } from "@kixel-ai/quest-github/status";
import { autoMergeOptOut } from "@kixel-ai/quest-manifest/manifest";
import { OWN_MERGE } from "../ci/own-build";
import { type LandRequest, land } from "./hold";
import { flagsReview, MANUAL, unpicked } from "./next/classify";
import { type Routine, routine } from "./routine";

/** One file of a PR's diff. */
export interface ChangedFile {
	path: string;
	/** Where a rename moved it from. */
	previous: string | null;
	change: FileChange;
	/** The lines it adds; null when GitHub sends no patch for a file it says gains some. */
	added: string | null;
}

/** Everything {@link enqueueRefusal} decides from, read live once the PR is ready and its hold released. */
export interface EnqueueFacts {
	status: Status;
	title: string;
	body: string;
	branch: string;
	/** Its head is in the base repository itself. */
	inBase: boolean;
	/** Why the base lands nothing without a pick, or null. */
	optOut: string | null;
	/** The base has the quest its `quest/*` branch names. */
	tracked: boolean;
	routine: Routine | null;
	/** Null when GitHub cannot list them all. */
	files: ChangedFile[] | null;
	/** The base refuses a head with unresolved review threads. */
	resolvesThreads: boolean;
	/** The base has a required check or a merge queue, so landing waits for what still runs. */
	gated: boolean;
	/** The base has a merge queue or `quest land`, which tests the head again before it lands. */
	queued: boolean;
	/** Landing needs a method only the repository's own instructions name. */
	ambiguousMethod: boolean;
}

const OWNERS = ["CODEOWNERS", "docs/CODEOWNERS", ".github/CODEOWNERS"];
/** A title that marks a breaking change, as `feat!:` or `feat(api)!:` does. */
const BREAKING = /^[^:]*!(?:\([^)]*\))?:/;
const MIGRATION = /\.sql$|(?:^|\/)migrations?\//i;
const GAP = String.raw`(?:\s|/\*[\s\S]*?\*/|--[^\n]*\n)+`;
const DESTRUCTIVE = new RegExp(String.raw`\bDROP${GAP}(?:TABLE|COLUMN)\b|\bTRUNCATE\b`, "i");

/** Why `quest ready` leaves the PR for a pick, or null when it lands it. */
export function enqueueRefusal(facts: EnqueueFacts): string | null {
	const { status, files } = facts;
	const record = status.reviewRecord;
	if (facts.optOut !== null) return facts.optOut;
	if (status.state !== "open" || status.draft) return `the PR is ${status.draft ? "a draft" : status.state}`;
	if (status.mergeQueue !== null) return "it is already queued";
	if (status.autoMerge !== null) return "auto-merge is already on";
	if (status.holds.length > 0 || status.starterHold !== null) return "a session holds it";
	if (status.author?.access !== "write") return "its author cannot push to the base repository";
	if (facts.routine === null && !(facts.tracked && facts.inBase))
		return "no base quest covers it, and it is no settled add-only plan or parked quest";
	if (status.mergeable !== "mergeable") return `its mergeability is ${status.mergeable}`;
	const failing = status.checks.failing.filter(({ name }) => name !== QUEUE_CHECK);
	if (failing.length > 0) return `checks failed: ${failing.map(({ name }) => name).join(", ")}`;
	// Without a queue, GitHub merges once the required checks pass, whatever else still runs.
	const optional = facts.queued ? [] : status.checks.pending.filter(({ required }) => !required);
	if (optional.length > 0)
		return `checks its base does not require are still running, and landing would not wait for them: ${optional.map(({ name }) => name).join(", ")}`;
	// Its own review status is a check too, and CI that has not started yet lists none.
	// A parked quest changes no code, and quest check alone judges it.
	if (facts.routine !== "park" && !facts.gated && status.checks.passed <= (record === null ? 0 : 1))
		return "its base requires no check and none has reported, so landing would not wait for one still to start";
	if (facts.ambiguousMethod) return "its repository allows several merge methods, so quest merge must name one";
	if (status.landingStopped !== null && MANUAL.includes(status.landingStopped.reason))
		return `${status.landingStopped.actor} took it out of the queue`;

	if (facts.routine !== "park") {
		if (record === null || record.state !== "current" || !record.localReview)
			return "no passing quest review is on its exact head";
		if (record.askFirst === null) return "its review attests nothing about the Ask first gates";
		if (record.askFirst.length > 0) return `its review tripped Ask first gates: ${record.askFirst.join(", ")}`;
		if (status.decisions !== "clear" || flagsReview(facts.body)) return "its reviews flagged decisions";
	}
	if (status.locked) return "an online reviewer's checkpoint locks it";
	if (handedBack(facts.body)) return "its body still has a ## Waiting section";
	if (facts.routine === "plan" && unpicked(facts.body))
		return "its ## Decisions records choices the maintainer did not pick";
	if (status.afkUnsure !== 0) return "it has unsettled AFK (unsure) decisions";
	if (status.signals.length > 0) return `it is held by ${status.signals.map(({ url }) => url).join(", ")}`;
	if (status.reviewDecision === "changes_requested") return "a reviewer requested changes";
	if (facts.resolvesThreads && status.threads.length > 0) return "it has unresolved review threads";
	const culprit = causedByRefused(facts.body);
	if (culprit !== null) return culprit;

	if (BREAKING.test(facts.title)) return "its title marks a breaking change";
	if (files === null) return "it changes more files than GitHub lists";
	const paths = files.flatMap(({ path, previous }) => (previous === null ? [path] : [path, previous]));
	const guarded = protectedReason(paths);
	if (guarded !== null) return guarded;
	const owned = paths.find((path) => OWNERS.includes(path) || /(?:^|\/)quest\.toml$/.test(path));
	if (owned !== undefined) return `it changes ${owned}`;
	for (const { path, added } of files) {
		if (!MIGRATION.test(path)) continue;
		if (added === null) return `GitHub sends no diff of the migration ${path}`;
		if (DESTRUCTIVE.test(added)) return `${path} drops or truncates stored data`;
	}
	return null;
}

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
): Promise<LandingReceipt | { skipped: string }> {
	const github = new GitHub(deps);
	const repository = object(await (await github.request(repositoryPath(pr))).json());
	// Asked first, since GitHub hides what the rest reads from anyone else.
	if (repository.permissions == null || object(repository.permissions).push !== true)
		return { skipped: "you cannot push to the base repository" };
	const facts = await enqueueFacts(github, pr, repository, prefix, deps);
	const { head } = facts.status;
	if (own(head)) return { skipped: OWN_MERGE };
	const refusal = enqueueRefusal(facts);
	if (refusal !== null) return { skipped: refusal };
	try {
		return await land(pr, { sha: head, unpicked: true, check, picked }, deps);
	} catch (error) {
		if (error instanceof Refusal) return { skipped: error.message };
		throw error;
	}
}

/** Read `pr` as {@link enqueueRefusal} judges it, live from GitHub. */
async function enqueueFacts(
	github: GitHub,
	pr: PullRequest,
	repository: ObjectValue,
	prefix: string,
	deps: GitHubDependencies,
): Promise<EnqueueFacts> {
	const json = async (path: string) => object(await (await github.request(path)).json());
	const pull = await json(`${repositoryPath(pr)}/pulls/${pr.number}`);
	const [base, head] = [object(pull.base), object(pull.head)];
	const [target, branch, sha] = [string(base.ref), string(head.ref), string(head.sha)];
	const [status, needs, rows] = await Promise.all([
		pullRequestStatus(pr, reading(deps)),
		requirements(github, pr, target),
		headFiles(github, pr, target, sha),
	]);
	if (status.head !== sha) throw new Error(`the head of ${status.url} moved while it was read; run quest ready again`);
	const files = rows?.map(changedFile) ?? null;
	const inBase = head.repo != null && object(head.repo).id === object(base.repo).id;
	const body = typeof pull.body === "string" ? pull.body : "";
	const quest = `${prefix}${branchQuest(branch)}`;
	const queue = needs.rules.some((rule) => rule.type === "merge_queue");
	const landed = needs.checks.some(({ name }) => name === LAND_CHECK);
	const methods = ["allow_merge_commit", "allow_squash_merge", "allow_rebase_merge"];
	const read = await fileTexts(github, pr, target, ["quest.toml", quest]);
	return {
		status,
		title: string(pull.title),
		body,
		branch,
		inBase,
		optOut: autoMergeOptOut(read.get("quest.toml") ?? null),
		tracked: branch.startsWith("quest/") && read.get(quest) != null,
		routine:
			!inBase || files === null
				? null
				: await routine(
						{ branch, body, prefix, changes: Object.fromEntries(files.map(({ path, change }) => [path, change])) },
						{
							texts: (at, paths) => fileTexts(github, pr, at === "head" ? sha : target, paths),
							draft: async (number) => {
								const response = await github.request(`${repositoryPath(pr)}/pulls/${number}`, { allow: [404] });
								if (!response.ok) return null;
								const other = object(await response.json());
								const from = object(other.head);
								const same = from.repo != null && object(from.repo).id === object(base.repo).id;
								return same && other.state === "open" && other.draft === true
									? { branch: string(from.ref), sha: string(from.sha) }
									: null;
							},
						},
					),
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
