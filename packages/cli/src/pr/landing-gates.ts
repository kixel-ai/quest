// What a landing asks of a head beyond its reviews' coverage: what the review that counts attested, who the base lets
// settle it, and whether any review judges a PR of its kind. `quest pr land` and `quest-land` both read it here.

import type { PullFiles, PullRequest, Repository } from "@kixel-ai/quest-core/forge";
import { orchestratorDecisions, repoDecisionsUnavailable } from "@kixel-ai/quest-core/manifest-decisions";
import {
	autoMergeOptOut,
	BACK_SYNC,
	conventionalTitles,
	manifestIncludes,
	PROMOTION,
	repoBranches,
	TITLE_POLICY_FILES,
} from "@kixel-ai/quest-core/manifest-parse";
import { MANIFEST_FILE } from "@kixel-ai/quest-core/manifest-types";
import { instructionReason, protectedPathReason } from "@kixel-ai/quest-core/paths";
import { destructiveMigrationReason, type LandFacts, MIGRATION, questDropReason } from "@kixel-ai/quest-core/pr-policy";
import { pushedOnlyBy } from "@kixel-ai/quest-github/activity";
import { type GitHubReader, type ObjectValue, object, repositoryPath, string } from "@kixel-ai/quest-github/client";
import {
	changedFile,
	fileChange,
	fileTexts,
	headChanges,
	headFiles,
	headTreePaths,
	repoDecisionChange,
} from "@kixel-ai/quest-github/files";
import {
	passExempt,
	type Regeneration,
	reviewAttestation,
	UnreadableReview,
} from "@kixel-ai/quest-github/review-trust";
import { retiring } from "./retire";
import { PARKING, readRoutine } from "./routine";

/** File policy for the exact head. Sweeps already list new paths, but omit the sources of renames. */
export async function readLandingFacts(
	github: GitHubReader,
	repository: Repository,
	{ base, baseSha, sha, branch }: { base: string; baseSha: string; sha: string; branch: string },
	source: { files: readonly ObjectValue[] | null } | { sweep: Pick<PullFiles, "changes" | "files"> },
) {
	const sweep = "sweep" in source ? source.sweep : undefined;
	const changed =
		sweep && !Object.values(sweep.changes).includes("renamed")
			? {
					paths: sweep.files,
					changes: Object.entries(sweep.changes).map(([path, change]) => ({ path, change, previous: null })),
				}
			: await headChanges(github, repository, base, baseSha, sha, "files" in source ? source.files : undefined);
	if (changed === null)
		return {
			changed,
			agentRules: "it changes more files than GitHub lists",
			protectedPath: "it changes more files than GitHub lists",
			questDrop: null,
			repoDecisions: repoDecisionsUnavailable,
			destructiveMigration: destructiveMigrationReason(null),
		};
	const { paths, changes } = changed;
	const repoDecisions = paths.includes(MANIFEST_FILE) ? await repoDecisionChange(github, repository, base, sha) : null;
	let destructiveMigration = null;
	if (paths.some((path) => MIGRATION.test(path))) {
		const rows = "files" in source ? source.files : await headFiles(github, repository, base, sha);
		destructiveMigration = destructiveMigrationReason(rows?.map(changedFile) ?? null);
	}
	return {
		changed,
		agentRules: instructionReason(paths),
		protectedPath: protectedPathReason(paths),
		questDrop: questDropReason(changes, branch),
		repoDecisions,
		destructiveMigration,
	};
}

/** Whether a native queue needs a person to authorize the file changes at enqueue time. */
export function needsFilePick(
	facts: Pick<
		Awaited<ReturnType<typeof readLandingFacts>>,
		"agentRules" | "protectedPath" | "repoDecisions" | "questDrop" | "destructiveMigration"
	>,
	exempt: boolean,
): boolean {
	return (
		facts.agentRules !== null ||
		facts.protectedPath !== null ||
		facts.repoDecisions !== null ||
		facts.destructiveMigration !== null ||
		(!exempt && facts.questDrop !== null)
	);
}

/** What {@link readGates} reads of a head. */
export type Exemption = "exempt" | "unlisted" | "not_exempt";
export type Gates = Required<
	Pick<LandFacts, "decisions" | "askFirst" | "orchestratorDecisions" | "exempt" | "destructiveMigration">
> &
	Pick<LandFacts, "optOut"> & {
		/** Activity evidence for a bot exemption, when the head is an in-base bot PR. */
		exemption: Exemption;
	};

/** A head as {@link readGates} judges it. */
export interface GatedHead {
	sha: string;
	/** The base commit or branch whose `quest.toml` decides. */
	at: string;
	/** The resolved base commit, when `at` is a branch or ref used for file reads. */
	baseSha?: string;
	/** The files it changes, as `headFiles` lists them, or null past GitHub's limit. */
	files: readonly ObjectValue[] | null;
	/** The folder the quest tree sits in, such as `app/`; a parked quest's own when absent. */
	prefix?: string;
	/** The regeneration the caller proved the head is, if any. */
	regenerated?: Regeneration;
	/** The head the caller's own regenerations of it began from, which its author pushed; the head itself by default. */
	origin?: string;
	/** Why its migration changes may destroy stored data, or null when they are safe. */
	destructiveMigration?: string | null;
	/** The caller wrote it itself. */
	own?: boolean;
	/** Report the precise retirement refusal during CLI preflight for a quest deletion. */
	strictRetirement?: boolean;
	/** Read a review nobody can tell counts as one that flagged everything, instead of throwing. */
	closed?: boolean;
	/** Local ancestry check for rolling bot branches, when the caller has the judged base fetched. */
	isAncestor?: (commit: string, base: string) => boolean | Promise<boolean>;
}

/** The text of `quest.toml` at `ref`, null without one, and whether it sets `[repo] decisions = "orchestrator"`. */
export async function baseDecisions(
	github: GitHubReader,
	repository: Repository,
	ref: string,
	extra: readonly string[] = [],
) {
	const read = await fileTexts(github, repository, ref, [...new Set([MANIFEST_FILE, ...extra])]);
	const root = read.get(MANIFEST_FILE) ?? null;
	const manifests = new Map([
		...read,
		...(await fileTexts(github, repository, ref, root === null ? [] : manifestIncludes(root))),
	]);
	const readManifest = (path: string) => {
		const text = manifests.get(path) ?? null;
		return text === null ? null : { kind: "file" as const, text };
	};
	return {
		root,
		orchestrator: orchestratorDecisions(readManifest),
		optOut: autoMergeOptOut(readManifest),
		readManifest,
	};
}

/** What makes the base at `ref` require Conventional Commits PR titles, as {@link conventionalTitles} decides, or null. */
export async function baseTitles(github: GitHubReader, repository: Repository, ref: string): Promise<string | null> {
	const files = await fileTexts(github, repository, ref, TITLE_POLICY_FILES);
	return conventionalTitles((path) => {
		const text = files.get(path) ?? null;
		return text === null ? null : { kind: "file", text };
	});
}

/** Read what decides whether landing `head` of `pr` takes a person's pick, but for whether it has one. */
export async function readGates(
	github: GitHubReader,
	pr: PullRequest & { base: string },
	head: GatedHead,
): Promise<Gates> {
	const { root, orchestrator, optOut } = await baseDecisions(github, pr, head.at);
	let destructiveMigration =
		head.destructiveMigration ?? (head.files === null ? null : destructiveMigrationReason(head.files.map(changedFile)));
	if (head.destructiveMigration === undefined && head.files === null) {
		const paths = await headTreePaths(github, pr, head.baseSha ?? head.at, head.sha);
		destructiveMigration =
			paths === null || paths.some((path) => MIGRATION.test(path)) ? destructiveMigrationReason(null) : null;
	}
	const none = { decisions: null, askFirst: null, orchestratorDecisions: orchestrator, destructiveMigration, optOut };
	const activity = await exempt(github, pr, head, root, orchestrator);
	if (activity === "exempt") return { ...none, exempt: true, exemption: activity };
	try {
		const attested = await reviewAttestation(github, pr, head.sha, head.regenerated);
		return { ...none, ...attested, exempt: false, exemption: activity };
	} catch (error) {
		if (!(head.closed && error instanceof UnreadableReview)) throw error;
		return { ...none, decisions: "pending", exempt: false, exemption: activity };
	}
}

/**
 * Whether no review judges `head`: the caller's own filing, a branch sync, a parked or retired quest, or a bot's PR that
 * nobody else pushed to, from this repository itself and touching no path {@link protectedPathReason} names.
 */
export async function exempt(
	github: GitHubReader,
	pr: PullRequest & { base: string },
	{ sha, at, baseSha, files, prefix, origin = sha, own = false, strictRetirement, isAncestor }: GatedHead,
	manifest: string | null,
	orchestrator: boolean,
): Promise<Exemption> {
	if (files === null) return "not_exempt";
	const paths = files.flatMap((file) => [
		string(file.filename),
		...(typeof file.previous_filename === "string" ? [file.previous_filename] : []),
	]);
	if (protectedPathReason(paths) !== null) return "not_exempt";
	if (own) return "exempt";
	const pull = object(await (await github.request(`${repositoryPath(pr)}/pulls/${pr.number}`)).json());
	const [base, head] = [object(pull.base), object(pull.head)];
	// A head that moved while it was read is another one to judge.
	if (head.repo == null || object(head.repo).id !== object(base.repo).id || head.sha !== sha) return "not_exempt";
	const branch = string(head.ref);
	const branches = repoBranches(manifest);
	if (branches !== null && branch === PROMOTION && pr.base === branches.stable) return "exempt";
	if (branches !== null && branch === BACK_SYNC && pr.base === branches.merge) return "exempt";
	if (PARKING.test(branch)) {
		const changes = files.map((file) => ({ path: string(file.filename), change: fileChange(file.status) }));
		const folder = prefix ?? /^(?:.*?\/)??(?=quest\/)/.exec(paths[0] ?? "")?.[0] ?? "";
		return (await readRoutine(github, pr, pull, changes, folder, orchestrator)) === "park" ? "exempt" : "not_exempt";
	}
	const body = typeof pull.body === "string" ? pull.body : "";
	const url = `https://github.com/${pr.owner}/${pr.repo}/pull/${pr.number}`;
	const trunk = object(base.repo).default_branch;
	if (branch.startsWith("retire/quest/"))
		return typeof trunk === "string" &&
			(await retiring(github, pr, { url, branch, base: pr.base, body }, sha, trunk, strictRetirement))
			? "exempt"
			: "not_exempt";
	const author = pull.user == null ? {} : object(pull.user);
	if (!passExempt({ bot: author.type === "Bot", inBase: true })) return "not_exempt";
	const activity = await pushedOnlyBy(github, pr, branch, origin, string(author.login), baseSha ?? at, isAncestor);
	return activity === "bot" ? "exempt" : activity === "unlisted" ? "unlisted" : "not_exempt";
}
