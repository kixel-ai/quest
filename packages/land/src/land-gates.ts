// Which picks only a person's may land, as `quest pr land` judges them, on the heads the watcher itself regenerates.

import { contains } from "@kixel-ai/quest-cli/pr/land";
import { type Gates, readGates } from "@kixel-ai/quest-cli/pr/landing-gates";
import type { PullRequest } from "@kixel-ai/quest-core/forge";
import { instructionReason } from "@kixel-ai/quest-core/paths";
import {
	destructiveMigrationReason,
	MIGRATION,
	type PrBlocker,
	pickNeeded,
	questDropReason,
	UNATTESTED,
} from "@kixel-ai/quest-core/pr-policy";
import type { GitHub, ObjectValue } from "@kixel-ai/quest-github/client";
import { changedFile, headFiles, headTreePaths } from "@kixel-ai/quest-github/files";
import type { Reason } from "@kixel-ai/quest-github/land";
import { contributorClearance } from "@kixel-ai/quest-github/review-trust";
import { landPicked } from "@kixel-ai/quest-github/signals";
import { described } from "./land";
import { generatedBy } from "./land-generated";
import { tryGit } from "./land-git";
import { carriedBy, quoted } from "./land-publish";
import { regeneratedFrom } from "./land-regenerate";
import { readLanding } from "./land-watch-landing";
import { readRed } from "./land-watch-red";

/** Policy findings derived from a PR's listed files. The watcher and CLI use this single protected policy surface. */
export function policyReasons(
	files: readonly ObjectValue[] | null,
	branch: string,
	changes?: readonly { path: string; previous: string | null; change: "added" | "modified" | "removed" | "renamed" }[],
): {
	agentRules: string | null;
	questDrop: string | null;
	repoDecisions: string | null;
	destructiveMigration: string | null;
} {
	if (files === null && changes === undefined)
		return {
			agentRules: "it changes more files than GitHub lists",
			questDrop: null,
			repoDecisions: null,
			destructiveMigration: destructiveMigrationReason(null),
		};
	const rows = files?.map(changedFile) ?? [];
	return {
		agentRules: instructionReason(
			(changes ?? rows).flatMap(({ path, previous }) => (previous === null ? [path] : [path, previous])),
		),
		questDrop: questDropReason(changes ?? rows, branch),
		repoDecisions: null,
		destructiveMigration: destructiveMigrationReason(files === null ? null : rows),
	};
}

/** What {@link headGates} reads of a head, which only its base and its reviews change. */
export interface HeadGates extends Gates {
	/** Whether its author's `## Decisions` are to be believed. */
	trusted: boolean;
	/** Why a contributor's security pass does not clear this head, or null when it does. */
	uncleared: string | null;
	/** The head, then each one the watcher proved it only regenerates, newest first: a pick of any picks it. */
	heads: string[];
	/** Whether a person picked one of `heads`, once something needed it. */
	landPick?: boolean;
}

/**
 * Read the gates of `head` of `pr` against its base at `at`, a commit or branch: its own review's, or that of the head
 * it regenerates, by the watcher's records in `state` or a replay in `root`, which holds it.
 */
export async function headGates(
	github: GitHub,
	pr: PullRequest & { base: string },
	head: string,
	at: string,
	state: string,
	root: string,
): Promise<HeadGates> {
	const heads = [head];
	const carry = (from: string) => heads.push(...[...(carriedBy(state, pr.number, from)?.heads ?? [])].reverse());
	carry(head);
	const [files, clearance] = await Promise.all([
		headFiles(github, pr, at, head),
		contributorClearance(github, pr, head),
	]);
	let destructiveMigration = files === null ? null : destructiveMigrationReason(files.map(changedFile));
	if (files === null) {
		const paths = await headTreePaths(github, pr, at, head);
		destructiveMigration =
			paths === null || paths.some((path) => MIGRATION.test(path)) ? destructiveMigrationReason(null) : null;
	}
	const own = [...readRed(state).filings, ...readLanding(state).filings].some((filing) => filing.head === head);
	const localBase = tryGit(root, ["cat-file", "-e", `${at}^{commit}`]).status === 0;
	const read = (regenerated = generatedBy(state, pr.number, head)) =>
		readGates(github, pr, {
			sha: head,
			at,
			files,
			destructiveMigration,
			regenerated,
			origin: heads.at(-1),
			own,
			closed: true,
			...(localBase && { isAncestor: (commit: string, judgedBase: string) => contains(root, commit, judgedBase) }),
		});
	let gates = await read();
	if (!gates.exempt && gates.askFirst === null) {
		const replayed = regeneratedFrom(root, state, head);
		if (!("not" in replayed) && replayed.kind === "check-fix") {
			if (!heads.includes(replayed.parent)) {
				heads.push(replayed.parent);
				carry(replayed.parent);
			}
			gates = await read(replayed);
		}
	}
	return {
		...gates,
		trusted: clearance.trusted,
		uncleared: clearance.trusted ? null : clearance.uncleared,
		heads,
	};
}

/** Why landing the live `pull` still takes a person's pick, given its head's `gates`, or null when it does not. */
export async function unpicked(
	github: GitHub,
	pr: PullRequest,
	pull: ObjectValue,
	gates: HeadGates,
): Promise<{ reason: Reason; detail: string; unattested?: boolean } | null> {
	const facts = { ...gates, ...described(pull) };
	const [first] = pickNeeded(facts);
	if (first === undefined) return null;
	gates.landPick ??= await landPicked(github, pr, pr.number, gates.heads);
	return gates.landPick ? null : asked(first, gates.trusted);
}

/** `blocker` as the watcher hands it back. A writer's head no review attests gets one; anything else takes a person. */
function asked(
	{ code, detail }: PrBlocker,
	trusted: boolean,
): { reason: Reason; detail: string; unattested?: boolean } {
	const pick = "a person picks it with quest pr land --pick";
	if (code === "decisions_pending" && detail !== null)
		return {
			reason: code,
			detail: `move summaries from ## Review to ## Validation and cite each decision's path:line (${quoted(detail)}), or ${pick}`,
		};
	if (code === "decisions_pending")
		return {
			reason: code,
			// Nothing in the body of an author who cannot push settles one.
			detail: `its review flagged decisions nobody settled; ${trusted ? "settle each in ## Decisions, or " : ""}${pick}`,
		};
	if (code === "breaking") return { reason: code, detail: `${detail}; ${pick}` };
	if (detail === UNATTESTED && trusted)
		return { reason: "unreviewed", detail: `${detail}; run quest review on it, or ${pick}`, unattested: true };
	return { reason: "ask_first", detail: `${detail}; ${pick}` };
}
