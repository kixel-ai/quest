// What an open PR's facts allow, decided in one place: `quest next`'s triage, `quest pr status` and `quest pr list`'s idle
// reason, `quest pr land`'s preflight, `quest pr ready`'s unpicked landing, and `quest-land`'s queue all read the same gates
// here, each in its own mode. Everything is a pure function of facts its caller read.

import type { AskFirst } from "@kixel-ai/quest-protocol/constants";
import { refused as causedByRefused } from "./caused";
import { branchQuest, isQuest } from "./doc";
import type { FileChange, SecurityPass, Status } from "./forge";
import { AWAITING_PICK_LABEL } from "./hold";
import { IDLE_REASONS, type IdleReason, reviewerOutage } from "./idle";
import { BACK_SYNC, PROMOTION } from "./manifest-parse";
import { instructionHits, instructionReason, protectedPathReason } from "./paths";
import {
	decisionCitations,
	handedBack,
	listsReview,
	reviewPlaces,
	reviewRefused,
	sectionText,
	unreadable,
} from "./pr-body";
import { settlesReview } from "./pr-body-policy";
import type { CheckedWait } from "./unblocked";
import { isPhysicalWait, onMaintainer, type Wait } from "./waiting";

/** The commit status `quest review` sets on a PR's head. */
export const REVIEW_CONTEXT = "quest review";
/** The check `quest-land` reports a pick's progress through its queue with, which says nothing about the head. */
export const QUEUE_CHECK = "quest queue";

/** Which question {@link evaluatePr} answers. */
export type PrMode =
	/** What a coordinator does next with it. */
	| "triage"
	/** Whether a person's pick may land it. */
	| "manual_land"
	/** Whether the default automatic `quest pr land` pick may. */
	| "auto_land"
	/** Whether `quest pr ready` may land it with nobody picking it. */
	| "cli_auto_enqueue"
	/** Whether a pick `quest-land` or GitHub's queue already took still stands. */
	| "queue_tick";

/** Every reason a triage gives for a PR's next action. */
export const TRIAGE_BLOCKERS = [
	"abandoned_hold",
	"afk_unsure",
	"agent_rules",
	"ask_first",
	"auto_merge_off",
	"auto_merge_unverified",
	"awaiting_pick",
	"breaking",
	"caused_by",
	"changes_requested",
	"checks_pending",
	"checks_unreported",
	"cleared_wait",
	"conflict",
	"contributor_pick",
	"conventional_title",
	"decisions_pending",
	"destructive_migration",
	"failed_checks",
	"head_moved",
	"held",
	"landing_stopped",
	"maintainer_wait",
	"manual_dequeue",
	"mergeability_unknown",
	"missing_review",
	"no_write_access",
	"open_findings",
	"outside_wait",
	"parking",
	"protected_path",
	"quest_drop",
	"repo_decisions",
	"queued",
	"release",
	"review_lock",
	"review_stall",
	"review_unverified",
	"reviewer_outage",
	"security_pass",
	"security_pass_failed",
	"signal",
	"stale_blocked_draft",
	"stale_review",
	"unresolved_threads",
	"unsettled_choices",
	"writer_steps",
] as const;
type TriageCode = (typeof TRIAGE_BLOCKERS)[number];
/** A triage's reasons, and those only a landing refuses for. */
type PrBlockerCode =
	| TriageCode
	| "ambiguous_method"
	| "armed"
	| "destructive_migration"
	| "not_open"
	| "unlisted_files"
	| "unreviewed"
	| "untracked";

/** One reason a PR is not simply landable, and what was seen, such as the failed checks' names. */
export interface PrBlocker<Code extends PrBlockerCode = PrBlockerCode> {
	code: Code;
	detail: string | null;
}

/** A gate no program can decide, which the coordinator settles before acting. */
export type PrJudgeGate = "untracked_feature" | "plan_choices" | "queue_only_checks" | "wait_cleared";

/** One file of a PR's diff. */
export interface ChangedFile {
	path: string;
	/** Where a rename moved it from. */
	previous: string | null;
	change: FileChange;
	/** The lines it adds; null when GitHub sends no patch for a file it says gains some. */
	added: string | null;
}

type Check = Status["checks"]["failing"][number];

/** What decides an open PR's {@link IdleReason}. */
export interface IdleFacts {
	/** The hold labels on it, which other sessions hold it by. */
	holds: readonly { label: string; age?: string | null }[];
	/** Its starter still holds this draft, not handed back; null otherwise. */
	starterHold: { age?: string } | null;
	/** The session behind that hold is proven ended. */
	abandoned: boolean;
	/** Its merge queue entry, or null outside one. */
	mergeQueue: object | null;
	/** Auto-merge is on, and the head it was enabled on, or null when that cannot be told. */
	autoMerge: { head: string | null } | null;
	/** `mergeable`, `conflicting`, or `unknown`. */
	mergeable: string;
	head: string;
	/** Its checks still counting, failed and running. */
	checks: {
		failing: readonly Pick<Check, "name" | "required">[];
		pending: readonly Pick<Check, "name" | "required">[];
	};
	/** What its body hands back. */
	waits: readonly Wait[];
	/** A review checkpoint locks it until the user picks. */
	locked?: boolean;
}

/** What landing a pick turns on, from `quest pr land`'s preflight to the queue. */
export interface LandFacts extends IdleFacts {
	state: Status["state"];
	/** The head its caller decided on, which must still be its head. */
	picked: string;
	/** Why its base lands nothing without a pick, or null when it does. */
	optOut?: string | null;
	/** It carries the label that leaves its landing to a person's pick. */
	awaitingPick?: boolean;
	body: string;
	/** The unsettled `AFK (unsure)` items in its body. */
	afkUnsure?: number;
	reviewDecision: string | null;
	checks: Pick<Status["checks"], "failing" | "pending"> & { passed?: number };
	/** The base has a merge queue or `quest land`, which tests the head again before it lands. */
	queued?: boolean;
	/** The base has a required check, required workflow, or merge queue, so landing waits for what still runs. */
	gated?: boolean;
	/** The base's workflows are expected to run checks on this PR's head and changed files. */
	expectsPrChecks?: boolean;
	/**
	 * Expected base PR workflow paths (e.g. `.github/workflows/ci.yml`) that have not reported any check run on this head
	 * yet. When present, takes precedence over `checks.passed` count so unrelated passing contexts (e.g. CLA) cannot
	 * satisfy an expected workflow.
	 */
	unreportedWorkflows?: readonly string[];
	/** Whether this PR is a `quest-park/*` routine PR, which skips unreported-check waiting. */
	parks?: boolean;
	/** Whether the head's own passing `quest review` status is counted in `checks.passed`. */
	reviewOnHead?: boolean;
	signals: Status["signals"];
	/** Why its head needs a review of its own diff before it lands, or null. */
	unreviewed: string | null;
	/** Why a contributor's head lacks a security pass, or null. */
	uncleared: string | null;
	/** Whether the review that counts flagged decisions; null or absent when none counts. */
	decisions?: Status["decisions"] | null;
	/** The `Ask first` gates the review that counts attested; null or absent when unattested. */
	askFirst?: readonly AskFirst[] | null;
	/** Whoever wrote its body can push, or is an installed App, so its `## Decisions` are to be believed. */
	trusted: boolean;
	/** No review judges a PR of its kind, such as one that only parks a quest, so the gates a review decides pass. */
	exempt?: boolean;
	title?: string;
	/** What makes its base require a Conventional Commits title of it, as {@link titlePolicy} decides, or null. */
	titlePolicy?: string | null;
	/** A writer's `Maintainer decision: land <sha>` comment picks this head, which clears {@link PICK_CLEARS}. */
	landPick?: boolean;
	/** Why changing agent instructions, skills, or context needs a person's pick, or null. */
	agentRules?: string | null;
	/** Why changing a workflow, an action, or the code owners needs a person's pick, or null. */
	protectedPath?: string | null;
	/** Why dropping a quest without implementing it needs a person's pick, or null. */
	questDrop?: string | null;
	/** Why changing a migration may destroy stored data, or null. */
	destructiveMigration?: string | null;
	/** Whether the active queue request pins this exact head with a manual `quest pr land` marker. */
	manualPick?: boolean;
	/** Why changing `[repo] decisions` or `[repo] review` in quest.toml needs a person's pick, or null. */
	repoDecisions?: string | null;
	/** Whether the base's `quest.toml` sets `[repo] decisions = "orchestrator"`. */
	orchestratorDecisions?: boolean;
}

/** A queue decision needs every gate, including explicit negative findings. */
export type QueueFacts = Required<
	Pick<
		LandFacts,
		| "head"
		| "picked"
		| "holds"
		| "starterHold"
		| "body"
		| "title"
		| "afkUnsure"
		| "reviewDecision"
		| "signals"
		| "unreviewed"
		| "uncleared"
		| "decisions"
		| "askFirst"
		| "trusted"
		| "exempt"
		| "landPick"
		| "orchestratorDecisions"
		| "agentRules"
		| "protectedPath"
		| "questDrop"
		| "destructiveMigration"
		| "manualPick"
		| "repoDecisions"
	>
>;

/** Everything any mode decides from. */
export interface PrFacts
	extends Omit<
		LandFacts,
		| "unreviewed"
		| "uncleared"
		| "trusted"
		| "waits"
		| "exempt"
		| "title"
		| "landPick"
		| "optOut"
		| "parks"
		| "reviewOnHead"
	> {
	draft: boolean;
	branch: string;
	author: Status["author"];
	waits: readonly CheckedWait[];
	checks: Omit<Status["checks"], "expected"> & {
		/** The checks nothing reports yet, and where the base's workflows run each. */
		expected: (Check & { runs: "pull" | "queue" | "unknown" })[];
	};
	threads: Status["threads"];
	/** Its base refuses a head with unresolved review threads. */
	resolvesThreads: boolean;
	reviewRecord: Status["reviewRecord"];
	reviewUnread?: string;
	securityPass: SecurityPass | null;
	securityPassExempt: boolean;
	landingStopped: Status["landingStopped"];
	/** Why its base lands nothing without a pick, or null when it does. */
	optOut: string | null;
	/** What kind of planning PR it is, when it is one that needs no pick of its own. */
	routine: "plan" | "park" | null;
	/** A base quest, or a skill of the base's own, covers it. */
	tracked: boolean;
}

/** What `triage` needs of an open PR beyond {@link PrFacts}. */
export interface TriageFacts extends Omit<PrFacts, "state">, Pick<LandFacts, "landPick" | "exempt"> {
	title: string;
	/** Auto-merge as {@link IdleFacts} has it, with when it was enabled. */
	autoMerge: Pick<NonNullable<Status["autoMerge"]>, "enabledAt" | "head"> | null;
	/** The paths it changes. */
	files: readonly string[];
	/** Who is asking, and whether they can push. */
	viewer: { login: string; push: boolean };
	/** Why its failing review stopped converging since a writer last commented, or null while it has not. */
	stall: string | null;
	/** What parking a draft its waits have long blocked comes to: running it, or waiting for the PR already doing so. */
	parking: { code: "stale_blocked_draft" | "parking"; detail: string } | null;
}

/** What `cli_auto_enqueue` needs beyond {@link PrFacts}. */
export interface EnqueueFacts extends Omit<PrFacts, "checks" | "waits" | "picked" | "abandoned"> {
	checks: Status["checks"];
	title: string;
	/** Its head is in the base repository itself. */
	inBase: boolean;
	/** Null when GitHub cannot list them all. */
	files: ChangedFile[] | null;
	/** Why an unlisted migration may destroy stored data, or null when it is safe. */
	destructiveMigration?: string | null;
	/** Why the root manifest's decision owner or review policy changed, or null. */
	repoDecisions?: string | null;
	/** The base has a required check or a merge queue, so landing waits for what still runs. */
	gated: boolean;
	/** The base has a merge queue or `quest land`, which tests the head again before it lands. */
	queued: boolean;
	/** Landing needs a method only the repository's own instructions name. */
	ambiguousMethod: boolean;
}

/** What a coordinator does with a PR. */
type TriageAction = "merge_candidate" | "dispatch_iterate" | "dispatch_review" | "decide" | "ask_human" | "wait";

/** What {@link evaluatePr} decides. */
interface PrVerdict<Action, Code extends PrBlockerCode = PrBlockerCode> {
	action: Action;
	/** What it waits on, from the same facts. */
	idleReason: IdleReason;
	/** Why, most pressing first; a landing or a `merge_candidate` has none. */
	blockers: PrBlocker<Code>[];
	/** The gates left to the coordinator, only in `triage`. */
	judge: PrJudgeGate[];
}

/** What a `triage` decides. */
export interface TriageVerdict extends PrVerdict<TriageAction, TriageCode> {
	/** Whether `/quest-afk` may decide an `ask_human` itself. */
	decidable: boolean;
	/** The waits it turned on, none when it stopped before believing the body. */
	waits: readonly CheckedWait[];
}

/** Branches that plan quests rather than implement one. */
export const PLANNING = /^quest-(?:plan|import)\//;
/** Documentation no quest needs to plan, unlike instructions agents load. */
const DOCUMENT = /^(?:docs\/.+|README)\.md$/;
const RELEASE_BRANCH = /^release-plz[-/]/;
/** Landing stops a person made, which end the merge pick. */
const MANUAL = ["manual", "manually_disabled"];
/** The gates a recorded `Maintainer decision: land <sha>` clears: what a person decides by picking the head. */
export const PICK_CLEARS = ["decisions_pending", "ask_first", "breaking"] as const;
/** Live gates in triage verify these repairs directly, even without a push or check run. */
const LIVE_STOPS = [
	"afk_unsure",
	"caused_by",
	"changes_requested",
	...PICK_CLEARS,
	"head_moved",
	"maintainer_wait",
	"merge_conflict",
	"protected_path",
	"unanswered_signal",
	"unresolved_conversations",
];
/** A title that marks a breaking change, as `feat!:` or `feat(api)!:` does. */
const BREAKING = /^[^:]*!(?:\([^)]*\))?:/;
/** A Conventional Commits 1.0.0 title, whose types and scope characters are the ones release-plz repositories use. */
const CONVENTIONAL = /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(?:\([a-z0-9._/@-]+\))?!?: \S.*$/;

/**
 * `source`, what makes a base require conventional titles, unless the PR is exempt: a sync, a release-plz release, or a
 * bot's, each from the base repository itself, since anyone can name a fork's branch.
 */
export const titlePolicy = (
	source: string | null,
	{ branch, inBase, bot }: { branch: string; inBase: boolean; bot: boolean },
): string | null =>
	inBase && (bot || branch === PROMOTION || branch === BACK_SYNC || RELEASE_BRANCH.test(branch)) ? null : source;

export const MIGRATION = /\.sql$|(?:^|\/)migrations?\//i;
const GAP = String.raw`(?:\s|/\*[\s\S]*?\*/|--[^\n]*\n)+`;
const DESTRUCTIVE = new RegExp(String.raw`\bDROP${GAP}(?:TABLE|COLUMN)\b|\bTRUNCATE\b`, "i");

/** Why a migration may destroy stored data, or null when its added lines are safe. */
export function destructiveMigrationReason(files: readonly ChangedFile[] | null): string | null {
	if (files === null) return "GitHub sends no diff for a migration, so its destructive changes cannot be verified";
	for (const file of files) {
		const path = [file.path, file.previous].find((each): each is string => each !== null && MIGRATION.test(each));
		if (path === undefined) continue;
		if (file.added === null) return `GitHub sends no diff of the migration ${path}`;
		if (DESTRUCTIVE.test(file.added)) return `${path} drops or truncates stored data`;
	}
	return null;
}

/**
 * Whether `Orchestrator:` entries in `## Decisions` may settle flagged `## Review` items: always under
 * `[repo] decisions = "orchestrator"`, and on maintainer-decides repos when the passing review attests that no
 * `Ask first` gate tripped (`askFirst: []`).
 */
export const orchestratorSettlesReview = (
	orchestratorDecisions: boolean | undefined,
	askFirst: readonly AskFirst[] | null | undefined,
): boolean => orchestratorDecisions === true || (Array.isArray(askFirst) && askFirst.length === 0);

/**
 * Whether `body`'s `## Decisions` holds an entry that leaves a `quest-plan/*` or `quest-import/*` choice unpicked:
 * always `agent`, `afk`, or `afk-unsure`; on a maintainer-decides repo, also any `orchestrator` entry that does not
 * name a location cited in `## Review` under {@link orchestratorSettlesReview}.
 */
function hasUnpickedDecision(
	body: string,
	{ orchestrator, reviewOrch }: { orchestrator: boolean; reviewOrch: boolean },
): boolean {
	const flagged = !orchestrator && reviewOrch ? reviewPlaces(body) : [];
	return decisionCitations(body).some(({ by, places }) => {
		if (by === "agent" || by === "afk" || by === "afk-unsure") return true;
		return by === "orchestrator" && !orchestrator && !flagged.some((place) => places.has(place));
	});
}

const blocker = <Code extends PrBlockerCode>(code: Code, detail: string | null = null): PrBlocker<Code> => ({
	code,
	detail,
});
const named = (checks: readonly { name: string }[]): string => checks.map(({ name }) => name).join(", ");
/** What `ask_first` says of a head whose tripped gates nobody attested, which fails closed. */
export const UNATTESTED = "its review attests nothing about the Ask first gates";
/** On an orchestrator-decides base, trust boundaries and irreversible operations still require a human pick. */
const humanGates = (gates: readonly AskFirst[], orchestrator: boolean) =>
	orchestrator ? gates.filter((gate) => gate === "trust_boundary" || gate === "irreversible") : gates;
const askFirst = (gates: readonly AskFirst[]) =>
	blocker("ask_first", `its review tripped Ask first gates: ${gates.join(", ")}`);
const held = ({ holds, starterHold }: Pick<IdleFacts, "holds" | "starterHold">) =>
	holds.length > 0 || starterHold !== null;
/** The failed checks that say something about the head, unlike the queue's report. */
const failing = <T extends { name: string }>(checks: { failing: readonly T[] }): T[] =>
	checks.failing.filter(({ name }) => name !== QUEUE_CHECK);

/** Whether auto-merge is on an older head than the PR's, which lands only once enabled again. */
export const armedElsewhere = ({ autoMerge, head }: Pick<IdleFacts, "autoMerge" | "head">): boolean =>
	autoMerge !== null && autoMerge.head !== null && autoMerge.head !== head;

/** Whether it is queued, or auto-merge will queue it: that stays on through a conflict, a failed required check, and a push. */
const queued = (facts: Pick<IdleFacts, "mergeQueue" | "autoMerge" | "head" | "mergeable" | "checks">): boolean =>
	facts.mergeQueue !== null ||
	(facts.autoMerge !== null &&
		!armedElsewhere(facts) &&
		facts.mergeable !== "conflicting" &&
		!failing(facts.checks).some(({ required }) => required));

/** The folder a quest file's tree sits in, such as `app/`, or `""` at the top level; null when `path` is no quest. */
const questFolder = (path: string): string | null =>
	isQuest(path) ? (/^((?:.*?\/)??)quest\/.+$/.exec(path)?.[1] ?? null) : null;
/** What a quest is called wherever it sits: its file name, or an epic README's directory. */
const questName = (path: string): string => path.replace(/(?:\/README)?\.md$/, "").replace(/^.*\//, "");
/** Whether the quest `added` stands in for the dropped `removed`: a move keeps its name, and a split nests or extends it. */
const replacesQuest = (added: string, removed: string): boolean => {
	const stem = removed.replace(/(?:\/README)?\.md$/, "");
	return questName(added) === questName(removed) || added.startsWith(`${stem}/`) || added.startsWith(`${stem}-`);
};

/**
 * Why a PR drops quests without finishing or replacing them, or null. Only a PR confined to quest trees and
 * documentation (`docs/`, root `*.md`) can. Each quest it removes needs its own account: an added quest that moves or
 * splits it, each standing in for one removal, or, for the quest its `quest/*` branch claims and that quest's epic
 * READMEs, something the claim delivered. Edits to surviving quests deliver nothing, since `quest rm` makes them as it
 * drops links. Only a separately verified exemption can clear a retirement.
 */
export function questDropReason(
	changes: readonly { path: string; previous?: string | null; change: FileChange }[],
	branch?: string,
): string | null {
	const removed = changes.flatMap(({ path, previous, change }) => {
		if (change === "removed") return questFolder(path) === null ? [] : [path];
		// A rename out of the tree drops the quest it took.
		return change === "renamed" && previous && questFolder(previous) !== null && questFolder(path) === null
			? [previous]
			: [];
	});
	if (removed.length === 0) return null;
	const trees = [...new Set(removed.map((path) => `${questFolder(path)}quest/`))];
	const planned = (path: string) => trees.some((tree) => path.startsWith(tree)) || questFolder(path) !== null;
	if (!changes.every(({ path }) => planned(path) || /(?:^|\/)docs\/.+|^[^/]+\.md$/.test(path))) return null;

	const spare = changes
		.filter(({ path, change }) => change === "added" && questFolder(path) !== null)
		.map(({ path }) => path);
	let dropped = removed.filter((path) => {
		const at = spare.findIndex((each) => replacesQuest(each, path));
		if (at !== -1) spare.splice(at, 1);
		return at === -1;
	});
	// A claim delivers documentation or the quests it planned. One that only deletes abandons its quest.
	const delivered = spare.length > 0 || changes.some(({ path, change }) => change !== "removed" && !planned(path));
	if (delivered && branch?.startsWith("quest/")) {
		const own = dropped.find((path) =>
			[branchQuest(branch), `${branch}/README.md`].includes(path.slice(questFolder(path)!.length)),
		);
		if (own !== undefined)
			dropped = dropped.filter(
				(path) => path !== own && !(path.endsWith("/README.md") && own.startsWith(path.slice(0, -"README.md".length))),
			);
	}
	if (dropped.length === 0) return null;
	const sample = dropped.slice(0, 3).join(", ");
	return `it drops ${dropped.length === 1 ? sample : `${dropped.length} quests (${sample}${dropped.length > 3 ? ", ..." : ""})`}`;
}

/** Whether a local review counts for the head. */
export const reviewCounts = ({ reviewRecord }: Pick<Status, "reviewRecord">): boolean =>
	reviewRecord?.state === "current" || reviewRecord?.state === "diff-identical";

/** A review stop needs a new pass unless GitHub proves the head changed. */
export function needsFreshReview({ head, landingStopped: stop }: Pick<Status, "head" | "landingStopped">): boolean {
	return (
		stop !== null &&
		(stop.reason === "unreviewed" || stop.reason === "security_pass") &&
		(stop.head === null || sameHead(stop.head, head)) &&
		!stop.rerun
	);
}

/**
 * Whether the branch may still be on the queue's unlanded commit, which can hold other PRs' changes. Neither a review
 * nor a check of that commit repairs it, so `rerun` is ignored; only a push off it does.
 */
function needsRestore({ head, landingStopped: stop }: Pick<Status, "head" | "landingStopped">): boolean {
	return stop !== null && stop.reason === "restore_refused" && (stop.head === null || sameHead(stop.head, head));
}

/** A live gate verifies some repairs directly. Other stops need a push or rerun. */
function activeStop({ head, landingStopped: stop }: Pick<Status, "head" | "landingStopped">): boolean {
	return (
		stop !== null &&
		!LIVE_STOPS.includes(stop.reason) &&
		!MANUAL.includes(stop.reason) &&
		(stop.head === null || sameHead(stop.head, head)) &&
		!stop.rerun
	);
}

/** The first of {@link IDLE_REASONS} that applies. A wait recording a reviewer outage counts only as `outage`. */
export function idleReason(facts: IdleFacts): IdleReason {
	const others = facts.waits.filter((wait) => !reviewerOutage(wait));
	const applies: Record<IdleReason, boolean> = {
		abandoned: held(facts) && facts.abandoned,
		held: held(facts),
		queued: queued(facts),
		maintainer: others.some(onMaintainer),
		outside: others.length > 0,
		locked: facts.locked === true,
		outage: facts.waits.length > 0,
		checks: facts.checks.pending.some(({ required }) => required),
		actionable: true,
	};
	return IDLE_REASONS.find((reason) => applies[reason])!;
}

const sameHead = (head?: string, picked?: string) =>
	head !== undefined && picked !== undefined && head.toLowerCase() === picked.toLowerCase();

/**
 * Whether an unpicked landing must hold back because the base requires no check and no check beyond the head's own
 * review status has reported yet. `strict` (`cli_auto_enqueue` / `quest pr ready`) refuses whenever the base is
 * ungated, protecting repositories with external CI apps that have no GitHub workflow files; workflow-aware modes
 * (`triage` and `auto_land`) refuse only when the base's workflows are expected to run on this PR (`expectsPrChecks`).
 */
function unreportedChecks(
	facts: Partial<
		Pick<
			LandFacts,
			"checks" | "gated" | "queued" | "expectsPrChecks" | "unreportedWorkflows" | "parks" | "reviewOnHead"
		>
	>,
	strict: boolean,
): PrBlocker<"checks_unreported"> | null {
	if (facts.parks === true || facts.gated === true || facts.queued === true) return null;
	if (!strict) {
		if (facts.unreportedWorkflows !== undefined) {
			if (facts.unreportedWorkflows.length === 0) return null;
			return blocker(
				"checks_unreported",
				`its base has PR workflows whose checks have not reported yet (${facts.unreportedWorkflows.join(", ")}), so landing would not wait for them to start`,
			);
		}
		if (facts.expectsPrChecks !== true) return null;
	}
	if (facts.checks === undefined || facts.checks.passed === undefined) return null;
	if (failing(facts.checks).length > 0 || facts.checks.pending.length > 0) return null;
	// Its own review status is a check too, and CI that has not started yet lists none.
	if (facts.checks.passed > (facts.reviewOnHead ? 1 : 0)) return null;
	return blocker(
		"checks_unreported",
		strict
			? "its base requires no check and none has reported, so landing would not wait for one still to start"
			: "its base has a PR workflow whose checks have not reported yet, so landing would not wait for them to start",
	);
}

/** The gates landing a pick shares, whoever picked it. Each reads only its own facts, and passes one its caller has not read yet. */
const LAND_GATES = {
	not_open: ({ state }) => (state !== undefined && state !== "open" ? blocker("not_open", state) : null),
	head_moved: ({ head, picked }) =>
		head !== undefined && picked !== undefined && !sameHead(head, picked) ? blocker("head_moved", head) : null,
	auto_merge_off: ({ optOut = null }) => (optOut === null ? null : blocker("auto_merge_off", optOut)),
	awaiting_pick: ({ awaitingPick }) => (awaitingPick ? blocker("awaiting_pick", AWAITING_PICK_LABEL) : null),
	maintainer_wait: ({ body = "" }) =>
		handedBack(body) ? blocker("maintainer_wait", unreadable(body) ?? "its body still has a ## Waiting section") : null,
	held: ({ holds = [], starterHold = null }) =>
		held({ holds, starterHold }) ? blocker("held", holds[0]?.label ?? null) : null,
	caused_by: ({ body }) => {
		const why = body === undefined ? null : causedByRefused(body);
		return why === null ? null : blocker("caused_by", why);
	},
	conventional_title: ({ title, titlePolicy: source = null }) =>
		source === null || title === undefined || CONVENTIONAL.test(title)
			? null
			: blocker(
					"conventional_title",
					`its title is no Conventional Commit, which its base requires by ${source}; run quest pr edit <pr> --title "<type>(<scope>): <summary>"`,
				),
	afk_unsure: ({ afkUnsure = 0 }) => (afkUnsure > 0 ? blocker("afk_unsure", String(afkUnsure)) : null),
	failed_checks: ({ checks }) => {
		const failed = checks === undefined ? [] : failing(checks);
		return failed.length > 0 ? blocker("failed_checks", named(failed)) : null;
	},
	// Without a queue, GitHub merges once the required checks pass, whatever optional checks still run.
	checks_pending: ({ checks, queued = false }) => {
		if (queued || checks === undefined) return null;
		const optional = checks.pending.filter(({ required }) => !required);
		return optional.length > 0
			? blocker(
					"checks_pending",
					`checks its base does not require are still running, and landing would not wait for them: ${named(optional)}`,
				)
			: null;
	},
	checks_unreported: (facts) => unreportedChecks(facts, false),
	changes_requested: ({ reviewDecision }) =>
		reviewDecision === "changes_requested" ? blocker("changes_requested") : null,
	signal: ({ signals = [] }) =>
		signals.length > 0 ? blocker("signal", signals.map(({ url }) => url).join(", ")) : null,
	unreviewed: ({ unreviewed = null }) => (unreviewed !== null ? blocker("unreviewed", unreviewed) : null),
	security_pass: ({ uncleared = null }) => (uncleared !== null ? blocker("security_pass", uncleared) : null),
	decisions_pending: ({ decisions, body = "", trusted = false, exempt, landPick, ...facts }) => {
		if (decisions === undefined || exempt || landPick) return null;
		if (decisions !== "pending" && !listsReview(body)) return null;
		const orchestrator = orchestratorSettlesReview(facts.orchestratorDecisions, facts.askFirst);
		// A contributor could write the entry that settles it themselves.
		return trusted && settlesReview(body, { orchestrator }) ? null : blocker("decisions_pending", reviewRefused(body));
	},
	ask_first: ({ askFirst: gates, orchestratorDecisions = false, exempt, landPick }) => {
		if (gates === undefined || exempt || landPick) return null;
		if (gates === null) return blocker("ask_first", UNATTESTED);
		const tripped = humanGates(gates, orchestratorDecisions);
		return tripped.length > 0 ? askFirst(tripped) : null;
	},
	// Who decides a breaking change is the base's to say, so a title alone tells nothing yet.
	breaking: ({ title = "", orchestratorDecisions, landPick }) =>
		orchestratorDecisions === false && !landPick && BREAKING.test(title)
			? blocker("breaking", "its title marks a breaking change")
			: null,
	repo_decisions: ({ repoDecisions = null, manualPick = false, head, picked }) =>
		repoDecisions === null || (manualPick && sameHead(head, picked)) ? null : blocker("repo_decisions", repoDecisions),
	agent_rules: ({ agentRules = null, manualPick = false, head, picked }) =>
		agentRules === null || (manualPick && sameHead(head, picked)) ? null : blocker("agent_rules", agentRules),
	// No exemption waives it: what runs with the repository's secrets, or who owns its code, is a person's to change.
	protected_path: ({ protectedPath = null, manualPick = false, head, picked }) =>
		protectedPath === null || (manualPick && sameHead(head, picked)) ? null : blocker("protected_path", protectedPath),
	quest_drop: ({ questDrop = null, exempt, manualPick = false, head, picked }) =>
		questDrop === null || exempt || (manualPick && sameHead(head, picked)) ? null : blocker("quest_drop", questDrop),
	destructive_migration: ({ destructiveMigration = null, manualPick = false, head, picked }) =>
		destructiveMigration === null || (manualPick && sameHead(head, picked))
			? null
			: blocker("destructive_migration", destructiveMigration),
} satisfies Record<string, (facts: Partial<LandFacts>) => PrBlocker | null>;

/** What of `facts` only a person's recorded pick of the head may land. */
export const pickNeeded = (facts: Partial<LandFacts>): PrBlocker[] =>
	PICK_CLEARS.flatMap((gate) => LAND_GATES[gate](facts) ?? []);

const FILE_GATES = ["repo_decisions", "agent_rules", "protected_path", "quest_drop", "destructive_migration"] as const;
const LIVE_QUEUE_GATES = [
	"held",
	"maintainer_wait",
	"afk_unsure",
	"changes_requested",
	"caused_by",
	"signal",
	"unreviewed",
	"security_pass",
] as const;

const UNPICKED_PRE_REVIEW_GATES = [
	"auto_merge_off",
	"awaiting_pick",
	"maintainer_wait",
	"held",
	"caused_by",
	"conventional_title",
	"afk_unsure",
	"failed_checks",
	"checks_pending",
	"checks_unreported",
	"changes_requested",
	"signal",
] as const;

/**
 * Gates shared by every unpicked landing path (`auto_land`, `cli_auto_enqueue`, and `triage`'s `merge_candidate`
 * readiness). Each mode evaluates this exact table directly and layers only explicit, documented per-mode deltas.
 */
export const UNPICKED_SHARED_GATES = [...UNPICKED_PRE_REVIEW_GATES, ...PICK_CLEARS, ...FILE_GATES] as const;
type SharedUnpickedGate = (typeof UNPICKED_SHARED_GATES)[number];

/** Evaluate every gate in {@link UNPICKED_SHARED_GATES} against `facts`, preserving table order. */
function evaluateSharedUnpicked(
	facts: Partial<LandFacts>,
	options: { strictUnreported?: boolean } = {},
): Map<SharedUnpickedGate, PrBlocker> {
	const found = new Map<SharedUnpickedGate, PrBlocker>();
	for (const gate of UNPICKED_SHARED_GATES) {
		const hit =
			gate === "checks_unreported"
				? unreportedChecks(facts, options.strictUnreported === true)
				: LAND_GATES[gate](facts);
		if (hit !== null) found.set(gate, hit);
	}
	return found;
}

type FileFacts = Pick<
	QueueFacts,
	| "agentRules"
	| "protectedPath"
	| "questDrop"
	| "repoDecisions"
	| "destructiveMigration"
	| "manualPick"
	| "head"
	| "picked"
	| "exempt"
>;

/** File policy applies both at admission and after a candidate's build, when an exemption can have changed. */
export function fileBlockers(facts: FileFacts): PrBlocker[] {
	return FILE_GATES.flatMap((gate) => LAND_GATES[gate](facts) ?? []);
}

/** Queue admission checks the pin and changed files before the watcher reads the live PR and review. */
export function admissionBlockers(facts: FileFacts & Pick<QueueFacts, "reviewDecision" | "signals">): PrBlocker[] {
	return [
		...(["changes_requested", "signal"] as const).flatMap((gate) => LAND_GATES[gate](facts) ?? []),
		...fileBlockers(facts),
	];
}

/** Live vetoes between queue stages. This subset alone never authorizes a requeue. */
export function liveBlockers(
	facts: Pick<
		QueueFacts,
		"holds" | "starterHold" | "body" | "afkUnsure" | "reviewDecision" | "signals" | "unreviewed" | "uncleared"
	>,
): PrBlocker[] {
	return LIVE_QUEUE_GATES.flatMap((gate) => LAND_GATES[gate](facts) ?? []);
}

/** Why the title of a PR its base requires a conventional one of blocks it, and how to fix it, or null. */
export const titleRefused = (facts: Pick<LandFacts, "title" | "titlePolicy">): string | null =>
	LAND_GATES.conventional_title(facts)?.detail ?? null;

const PICK_GATES = [
	"not_open",
	"head_moved",
	"maintainer_wait",
	"held",
	"caused_by",
	"conventional_title",
	"afk_unsure",
	"failed_checks",
	"signal",
	"unreviewed",
	"security_pass",
] as const;

/** The gates each landing mode applies, in the order its caller reports them. */
const LAND_ORDER: Record<"manual_land" | "auto_land" | "queue_tick", readonly (keyof typeof LAND_GATES)[]> = {
	manual_land: PICK_GATES,
	auto_land: [
		"not_open",
		"head_moved",
		...UNPICKED_PRE_REVIEW_GATES,
		"unreviewed",
		"security_pass",
		...PICK_CLEARS,
		...FILE_GATES,
	],
	// The pick already passed the rest, or the queue's own required checks decide them.
	queue_tick: [...LIVE_QUEUE_GATES, ...PICK_CLEARS, ...FILE_GATES],
};

/**
 * What `facts` allow in `mode`. The landing modes take the facts read so far, so a caller stops at the first refusal
 * before it pays for the next read; it lands only once it evaluated them all.
 */
export function evaluatePr(facts: TriageFacts, mode: "triage"): TriageVerdict;
export function evaluatePr(facts: EnqueueFacts, mode: "cli_auto_enqueue"): PrVerdict<"land" | "refuse">;
export function evaluatePr(facts: QueueFacts, mode: "queue_tick"): PrVerdict<"land" | "refuse">;
export function evaluatePr(facts: Partial<LandFacts>, mode: "manual_land" | "auto_land"): PrVerdict<"land" | "refuse">;
export function evaluatePr(
	facts: TriageFacts | EnqueueFacts | Partial<LandFacts>,
	mode: PrMode,
): PrVerdict<TriageAction | "land" | "refuse"> {
	const idle = idleReason({
		holds: [],
		starterHold: null,
		abandoned: false,
		mergeQueue: null,
		autoMerge: null,
		mergeable: "unknown",
		head: "",
		checks: { failing: [], pending: [] },
		waits: [],
		...facts,
	});
	if (mode === "triage") {
		const verdict = triage(facts as TriageFacts);
		const { autoMerge } = facts as TriageFacts;
		// GitHub keeps auto-merge through a push, so the fix could land on a pick made for an older head.
		if (
			autoMerge?.head === null &&
			(verdict.action === "dispatch_iterate" || verdict.action === "decide" || verdict.action === "ask_human")
		) {
			const detail = `on since ${autoMerge.enabledAt} for a head GitHub has not named; disable it before pushing`;
			verdict.blockers = [...verdict.blockers, blocker("auto_merge_unverified", detail)];
		}
		return { idleReason: idle, judge: [], decidable: false, waits: [], ...verdict };
	}
	const blockers =
		mode === "cli_auto_enqueue"
			? enqueueBlockers(facts as EnqueueFacts)
			: LAND_ORDER[mode].flatMap((gate) => LAND_GATES[gate](facts as Partial<LandFacts>) ?? []);
	return { action: blockers.length > 0 ? "refuse" : "land", idleReason: idle, blockers, judge: [] };
}

/** Human-readable clauses for `quest pr ready`'s `not landed:` output on shared gates. */
const ENQUEUE_DETAIL: Partial<Record<(typeof UNPICKED_SHARED_GATES)[number], (found: PrBlocker) => string>> = {
	held: () => "a session holds it",
	failed_checks: ({ detail }) => `checks failed: ${detail}`,
	afk_unsure: () => "it has unsettled AFK (unsure) decisions",
	signal: ({ detail }) => `it is held by ${detail}`,
	changes_requested: () => "a reviewer requested changes",
	decisions_pending: ({ detail }) => detail ?? "its reviews flagged decisions",
};

/**
 * Why `quest pr ready` leaves a PR for a pick, each detail a clause that says so. It evaluates every gate in
 * {@link UNPICKED_SHARED_GATES} (with stricter unconditional `checks_unreported` on ungated bases so external CI apps
 * without workflow files are never bypassed) plus its own zero-judgment deltas (`current` review, write access,
 * tracking, mergeability, unresolved threads, merge method, and queue stops).
 */
function enqueueBlockers(facts: EnqueueFacts): PrBlocker[] {
	const { files, body, routine, reviewRecord: record, landingStopped } = facts;
	const parks = routine === "park";
	const paths = (files ?? []).flatMap(({ path, previous }) => (previous === null ? [path] : [path, previous]));
	const orchestrator = facts.orchestratorDecisions === true;
	const currentReview = record?.state === "current";
	const reviewOrch = orchestratorSettlesReview(orchestrator, record?.askFirst);
	const flagged = !parks && (facts.decisions !== "clear" || listsReview(body));
	const sharedFacts: Partial<LandFacts> = {
		...facts,
		parks,
		reviewOnHead: currentReview,
		trusted: facts.author?.access === "write",
		exempt: parks,
		landPick: false,
		manualPick: false,
		orchestratorDecisions: orchestrator,
		decisions: facts.decisions ?? "pending",
		askFirst: !parks && currentReview ? record.askFirst : undefined,
		agentRules: instructionReason(paths),
		questDrop: files === null ? null : questDropReason(files, facts.branch),
		protectedPath: facts.protectedPath ?? protectedPathReason(paths),
		destructiveMigration: facts.destructiveMigration ?? (files === null ? null : destructiveMigrationReason(files)),
		repoDecisions: facts.repoDecisions ?? null,
	};
	const sharedMap = evaluateSharedUnpicked(sharedFacts, { strictUnreported: true });
	const take = (gate: SharedUnpickedGate): PrBlocker | false => {
		const found = sharedMap.get(gate);
		if (found === undefined) return false;
		sharedMap.delete(gate);
		const detail = ENQUEUE_DETAIL[gate];
		return detail === undefined ? found : blocker(found.code, detail(found));
	};
	const gates: (PrBlocker | false)[] = [
		take("auto_merge_off"),
		take("awaiting_pick"),
		(facts.state !== "open" || facts.draft) &&
			blocker("not_open", `the PR is ${facts.draft ? "a draft" : facts.state}`),
		facts.mergeQueue !== null && blocker("queued", "it is already queued"),
		facts.autoMerge !== null && blocker("armed", "auto-merge is already on"),
		take("held"),
		facts.author?.access !== "write" && blocker("no_write_access", "its author cannot push to the base repository"),
		routine === null &&
			!(facts.tracked && facts.inBase) &&
			blocker("untracked", "no base quest covers it, and it is no settled add-only plan or parked quest"),
		facts.mergeable !== "mergeable" && blocker("mergeability_unknown", `its mergeability is ${facts.mergeable}`),
		take("failed_checks"),
		take("checks_pending"),
		take("checks_unreported"),
		facts.ambiguousMethod &&
			blocker("ambiguous_method", "its repository allows several merge methods, so quest pr land must name one"),
		landingStopped !== null &&
			MANUAL.includes(landingStopped.reason) &&
			blocker("manual_dequeue", `${landingStopped.actor} took it out of the queue`),
		needsFreshReview(facts) && blocker("landing_stopped", "a fresh review is required after landing stopped"),
		needsRestore(facts) &&
			blocker("landing_stopped", "its branch must be restored from the queue's unlanded commit first"),
		landingStopped !== null &&
			!needsRestore(facts) &&
			!needsFreshReview(facts) &&
			activeStop(facts) &&
			blocker("landing_stopped", `landing stopped for ${landingStopped.reason} on this head`),
		!parks && !currentReview && blocker("missing_review", "no passing quest review is on its exact head"),
		take("ask_first"),
		take("decisions_pending"),
		facts.locked === true && blocker("review_lock", "an online reviewer's checkpoint locks it"),
		take("maintainer_wait"),
		routine === "plan" &&
			hasUnpickedDecision(body, { orchestrator, reviewOrch: flagged && reviewOrch }) &&
			blocker(
				"unsettled_choices",
				`its ## Decisions records choices the ${orchestrator ? "maintainer or orchestrator" : "maintainer"} did not pick`,
			),
		take("afk_unsure"),
		take("signal"),
		take("changes_requested"),
		facts.resolvesThreads &&
			facts.threads.length > 0 &&
			blocker("unresolved_threads", "it has unresolved review threads"),
		take("caused_by"),
		take("conventional_title"),
		take("breaking"),
		files === null && blocker("unlisted_files", "it changes more files than GitHub lists"),
		take("agent_rules"),
		take("quest_drop"),
		take("protected_path"),
		take("destructive_migration"),
		take("repo_decisions"),
		// Any newly added gate in UNPICKED_SHARED_GATES automatically blocks here without extra plumbing.
		...[...sharedMap.entries()].map(([gate, found]) => {
			const detail = ENQUEUE_DETAIL[gate];
			return detail === undefined ? found : blocker(found.code, detail(found));
		}),
	];
	return gates.filter((gate) => gate !== false);
}

type Triage = Pick<TriageVerdict, "action" | "blockers"> & Partial<TriageVerdict>;

/** The one next action for an open PR, by the first of its gates that applies. */
function triage(facts: TriageFacts): Triage {
	const { body, author, waits, viewer, reviewRecord: record, landingStopped: stopped, afkUnsure = 0 } = facts;
	if (LAND_GATES.head_moved(facts))
		return { action: "wait", blockers: [blocker("head_moved", `now ${facts.head}; run quest next again`)] };
	const findings = facts.checks.failing.some(({ name }) => name === REVIEW_CONTEXT);
	const threads = facts.resolvesThreads ? facts.threads : [];
	const requested = LAND_GATES.changes_requested(facts);
	const unsure = LAND_GATES.afk_unsure(facts);
	const blocked = findings || requested !== null || facts.signals.length > 0 || threads.length > 0 || unsure !== null;
	// Auto-merge on a head GitHub has not named may be on an older one, so its pick hides nothing that blocks this one.
	const unverified = facts.autoMerge?.head === null;
	if (queued(facts) && !(facts.mergeQueue === null && unverified && blocked))
		return { action: "wait", blockers: [blocker("queued")] };
	if (held(facts) && !facts.abandoned) {
		const [hold] = facts.holds;
		const since = hold
			? `${hold.label}, ${hold.age ?? "unknown age"}`
			: `draft, last active ${facts.starterHold!.age ?? "unknown age"}`;
		return { action: "wait", blockers: [blocker("held", since)] };
	}

	const broken = failing(facts.checks).filter(({ name }) => name !== REVIEW_CONTEXT);
	const faults = [
		...(facts.mergeable === "conflicting" ? [blocker("conflict")] : []),
		...(broken.length ? [blocker("failed_checks", named(broken))] : []),
		...(findings ? [blocker("open_findings")] : []),
		...facts.signals.map((signal) => blocker("signal", `${signal.kind} ${signal.url}`)),
		...(threads.length ? [blocker("unresolved_threads", threads.map((thread) => thread.url).join(" "))] : []),
	];
	const counted = reviewCounts(facts);
	// A review may count that this read could not check, so a new one could be a needless round.
	const unread = counted ? null : (facts.reviewUnread ?? null);
	const documents =
		facts.files.length > 0 && facts.files.every((path) => DOCUMENT.test(path) && instructionHits([path]).length === 0);
	const writer = author?.access === "write";
	const own = !viewer.push && author?.login.toLowerCase() === viewer.login.toLowerCase();
	// Only writers (and security-pass-exempt bots) can act on orchestrator decisions; a fork author without push access cannot.
	const orchestrator = facts.orchestratorDecisions === true && (writer || facts.securityPassExempt);
	const untracked: PrJudgeGate[] =
		facts.tracked || documents || facts.securityPassExempt || (writer && orchestrator) ? [] : ["untracked_feature"];
	const review = (found: PrBlocker<TriageCode>): Triage => ({
		action: "dispatch_review",
		blockers: [found],
		judge: untracked,
	});
	const iterate = (...blockers: PrBlocker<TriageCode>[]): Triage => ({
		action: "dispatch_iterate",
		blockers,
		judge: untracked,
	});
	const decide = (...blockers: PrBlocker<TriageCode>[]): Triage => ({ action: "decide", blockers });
	const ask = (...blockers: PrBlocker<TriageCode>[]): Triage => ({ action: "ask_human", blockers });
	const detail = stopped === null ? null : `${stopped.reason} by ${stopped.actor} at ${stopped.at}`;
	const freshReview = needsFreshReview(facts) ? review(blocker("landing_stopped", detail)) : null;

	if (!viewer.push && !own) return { action: "wait", blockers: [blocker("no_write_access")] };
	// Ahead of every repair and review, which would work on the queue's commit rather than the PR's own.
	if (needsRestore(facts)) return ask(blocker("landing_stopped", detail));
	if (!writer && !own && !facts.securityPassExempt) {
		// Nothing in an untrusted body counts, and only a read-only review may touch the head until a writer takes it over.
		if (facts.locked) return ask(blocker("review_lock"), ...faults);
		if (facts.securityPass === "failed") return ask(blocker("security_pass_failed"), ...faults);
		if (facts.securityPass !== "clear") return review(blocker("security_pass", facts.securityPass ?? "missing"));
		if (unread !== null && !findings) return { action: "wait", blockers: [blocker("review_unverified", unread)] };
		if (freshReview && !findings) return freshReview;
		if (!counted && !findings) return review(blocker("missing_review"));
		return { ...ask(blocker("contributor_pick"), ...faults), judge: untracked };
	}

	const planning = PLANNING.test(facts.branch);
	// Neither kind is routine from an author who cannot push.
	const routine = writer ? facts.routine : null;
	const exempt = routine === "park" || facts.exempt === true;
	// `/quest-afk` settles an online reviewer's lock once, recorded as `AFK (unsure)`; a second is the user's.
	// On an orchestrator-decides repo, the orchestrator settles locks directly.
	if (facts.locked)
		return orchestrator
			? { ...decide(blocker("review_lock"), ...faults), waits }
			: { ...ask(blocker("review_lock"), ...faults), decidable: afkUnsure === 0, waits };
	// Ahead of its waits, since `/quest-afk` or an orchestrator may decide those.
	if (findings && facts.stall !== null)
		return orchestrator
			? { ...decide(blocker("review_stall", facts.stall), ...faults), waits }
			: { ...ask(blocker("review_stall", facts.stall), ...faults), waits };
	if (held(facts)) return { ...iterate(blocker("abandoned_hold"), ...faults), waits };

	if (waits.length > 0) {
		const others = waits.filter((wait) => !reviewerOutage(wait));
		if (writer && others.length > 0 && facts.parking !== null) {
			const { code, detail } = facts.parking;
			const action = code === "parking" ? "wait" : "dispatch_iterate";
			return { action, blockers: [blocker(code, detail), ...faults], waits };
		}
		const maintainer = others.filter(onMaintainer);
		if (maintainer.length > 0) {
			if (orchestrator && !maintainer.some(isPhysicalWait))
				return { ...decide(blocker("maintainer_wait"), ...faults), waits };
			return {
				...ask(blocker("maintainer_wait"), ...faults),
				decidable: maintainer.every((wait) => wait.kind === "decision"),
				waits,
			};
		}
		if (others.length === 0)
			return { action: "wait", blockers: [blocker("reviewer_outage"), ...faults], judge: ["wait_cleared"], waits };
		return staleWaits(others)
			? { ...iterate(blocker("cleared_wait"), ...faults), judge: ["wait_cleared", ...untracked], waits }
			: { action: "wait", blockers: [blocker("outside_wait"), ...faults], judge: ["wait_cleared"], waits };
	}

	if (faults.length > 0 || (requested !== null && facts.threads.length > 0))
		return iterate(
			...faults,
			...(requested === null ? [] : [requested]),
			...(counted ? [] : [unread === null ? blocker("missing_review") : blocker("review_unverified", unread)]),
		);
	if (requested !== null) return ask({ ...requested, detail: "every finding is settled" });

	// That auto-merge could land it once its checks pass, so this cannot wait for them.
	if (unsure !== null && unverified) return ask(unsure);

	const pending = facts.checks.pending.filter(({ required }) => required);
	if (pending.length) return { action: "wait", blockers: [blocker("checks_pending", named(pending))] };
	const expected = facts.checks.expected.filter(({ required }) => required);
	const unreported = expected.filter(({ runs }) => runs === "pull");
	if (unreported.length) return { action: "wait", blockers: [blocker("checks_unreported", named(unreported))] };

	if (own) {
		// The author records the head a local review passed, since they cannot attest it upstream.
		return sectionText(body, "Validation")?.includes(facts.head)
			? { action: "wait", blockers: [blocker("writer_steps")] }
			: { ...review(blocker("missing_review")), judge: [] };
	}
	if (unread !== null && !exempt) return { action: "wait", blockers: [blocker("review_unverified", unread)] };
	const edits = record?.state === "stale" && !exempt;
	if (!counted && facts.draft && LAND_GATES.maintainer_wait(facts))
		return iterate(blocker("cleared_wait", "quest pr ready drops the settled ## Waiting"));
	if (!counted && !edits && !exempt) return review(blocker("missing_review"));
	if (edits) return review(blocker("stale_review", record.head));

	if (unsure !== null) return ask(unsure);
	// Only a pass covering this diff can answer Ask first. Older reviews attest nothing.
	const attested = counted ? (record?.askFirst ?? null) : null;
	const gates = {
		title: facts.title,
		landPick: facts.landPick,
		orchestratorDecisions: orchestrator,
		exempt,
		askFirst: attested,
		trusted: writer,
		body: writer ? body : "",
		decisions: facts.decisions ?? "pending",
	} as const;
	const askGate = LAND_GATES.ask_first(gates);
	// Only a writer's review can attest these gates. A bot's body-bound status always omits them.
	if (writer && askGate && attested === null) return review(askGate);
	const listed = writer && listsReview(body);
	const reviewOrch = orchestratorSettlesReview(orchestrator, attested);
	const pendingDecision = LAND_GATES.decisions_pending(gates);
	if (pendingDecision) {
		if (!writer) return ask(pendingDecision);
		if (!listed) return review(blocker("decisions_pending", "## Review names none"));
		return orchestrator ? decide(pendingDecision) : ask(pendingDecision);
	}
	if (planning && hasUnpickedDecision(body, { orchestrator, reviewOrch: listed && reviewOrch }))
		return orchestrator ? decide(blocker("unsettled_choices")) : ask(blocker("unsettled_choices"));
	const miswritten = [LAND_GATES.caused_by(facts), LAND_GATES.conventional_title(facts)].filter(
		(gate) => gate !== null,
	);
	if (miswritten.length > 0) return iterate(...miswritten);
	if (RELEASE_BRANCH.test(facts.branch)) return ask(blocker("release"));

	// A manual exit ends the pick. Resolve independent waits, repairs and reviews before asking for a new one.
	const manual = stopped !== null && MANUAL.includes(stopped.reason);
	if (freshReview) return freshReview;
	if (stopped && activeStop(facts)) {
		const stop = blocker("landing_stopped", detail);
		if (stopped.reason === "failed_checks" || stopped.reason === "checks_timed_out") return iterate(stop);
		return ask(stop);
	}
	if (facts.mergeable !== "mergeable")
		return { action: "wait", blockers: [blocker("mergeability_unknown", "run quest next again")] };
	// Every item is checked off, but only `quest pr ready` drops the section and leaves the PR for a pick.
	if (LAND_GATES.maintainer_wait(facts))
		return review(blocker("cleared_wait", "quest pr ready drops the settled ## Waiting"));
	// Evaluate the full shared unpicked-landing table before returning `merge_candidate`, so adding a gate to
	// UNPICKED_SHARED_GATES automatically blocks here too. Optional/workflow check waits apply only once no review,
	// release, or human pick blocks the PR, so an unreviewed or release PR is never hidden behind a wait.
	const sharedMap = evaluateSharedUnpicked({
		...facts,
		...gates,
		gated: facts.gated === true || expected.length > 0 || pending.length > 0,
		parks: routine === "park",
		reviewOnHead: record?.state === "current",
		agentRules: facts.agentRules ?? instructionReason(facts.files),
		protectedPath: facts.protectedPath ?? protectedPathReason(facts.files),
		questDrop: facts.questDrop ?? null,
		destructiveMigration: facts.destructiveMigration ?? null,
		repoDecisions: facts.repoDecisions ?? null,
		manualPick: false,
	});
	const checkWaits = (["checks_pending", "checks_unreported"] as const).flatMap((gate) => {
		const hit = sharedMap.get(gate);
		sharedMap.delete(gate);
		return hit === undefined ? [] : [hit as PrBlocker<TriageCode>];
	});
	const pickOrder: readonly SharedUnpickedGate[] = [
		"ask_first",
		"breaking",
		"auto_merge_off",
		"awaiting_pick",
		"agent_rules",
		"protected_path",
		"quest_drop",
		"destructive_migration",
		"repo_decisions",
	];
	const picks: PrBlocker<TriageCode>[] = [
		...(manual ? [blocker("manual_dequeue", detail)] : []),
		...pickOrder.flatMap((gate) => {
			const hit = sharedMap.get(gate);
			sharedMap.delete(gate);
			return hit === undefined ? [] : [hit as PrBlocker<TriageCode>];
		}),
		// Any remaining gate in UNPICKED_SHARED_GATES still prevents `merge_candidate`.
		...([...sharedMap.values()] as PrBlocker<TriageCode>[]),
	];
	const judge: PrJudgeGate[] = [
		...untracked,
		...(planning && routine !== "plan" && !orchestrator ? (["plan_choices"] as const) : []),
		...(expected.some(({ runs }) => runs === "unknown") ? (["queue_only_checks"] as const) : []),
	];
	if (picks.length > 0) return { action: "ask_human", blockers: picks, judge };
	if (checkWaits.length > 0) return { action: "wait", blockers: [checkWaits[0]!] };
	return { action: "merge_candidate", blockers: [], judge };
}

/** Whether every one of `waits` names a reference that went stale: a sign to verify it, never proof that it cleared. */
export const staleWaits = (waits: readonly CheckedWait[]): boolean =>
	waits.every((wait) => (wait.evidence ?? []).length > 0);
