import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { treeCheck } from "@kixel-ai/quest-cli/pr/landed";
import { type Exemption, readLandingFacts } from "@kixel-ai/quest-cli/pr/landing-gates";
import { isolated } from "@kixel-ai/quest-cli/quest/driver";
import { fixEdits } from "@kixel-ai/quest-cli/quest/move";
import { mergeChanges, pruneQuests, prunesEmptyEpics } from "@kixel-ai/quest-cli/quest/prune";
import { committedSources } from "@kixel-ai/quest-cli/quest/tree";
import { isQuest } from "@kixel-ai/quest-core/doc";
import type { Repository } from "@kixel-ai/quest-core/forge";
import { isHoldLabel } from "@kixel-ai/quest-core/hold";
import { isLinkOnlyQuestEdit } from "@kixel-ai/quest-core/merge";
import { afkUnsure, handedBack, unreadable } from "@kixel-ai/quest-core/pr-body";
import { admissionBlockers, liveBlockers, type PrBlocker, type QueueFacts } from "@kixel-ai/quest-core/pr-policy";
import {
	type CheckSpec,
	commitCheckContexts,
	currentChecks,
	formatCheckSpec,
	matchesRequirement,
	type Needs,
	parseCheckSpec,
	ROLLUP_CONTEXT_FIELDS,
	reported,
	requiredContext,
	type WorkflowRun,
} from "@kixel-ai/quest-github/checks";
import {
	ALLOWS,
	array,
	GitHub,
	type GitHubDependencies,
	METHOD_NAMES,
	type ObjectValue,
	object,
	type RequiredCheck,
	type Requirements,
	repositoryPath,
	requirements,
	string,
	unanswered,
} from "@kixel-ai/quest-github/client";
import { headFiles } from "@kixel-ai/quest-github/files";
import { LAND_CHECK, manualPicked, pinned, type Reason } from "@kixel-ai/quest-github/land";
import { contributorClearance, passExempt, REVIEW_CONTEXT } from "@kixel-ai/quest-github/review-trust";
import { type Carried, describe, manualPicker, pullAuthor, readSignals } from "@kixel-ai/quest-github/signals";
import { classifyCheck } from "@kixel-ai/quest-github/status";
import { git, mergeConflicts, tryGit, unmerged } from "./land-git";

const PULL = `query($id: ID!) { node(id: $id) { ... on PullRequest {
	number title body isDraft repository { nameWithOwner } state baseRefName headRefOid mergeStateStatus reviewDecision mergeQueueEntry { enqueuedAt } autoMergeRequest { enabledAt commitBody enabledBy { __typename login } }
	labels(first: 100) { nodes { name } }
	headRefName headRepository { nameWithOwner }
	commits(last: 1) { nodes { commit { oid status { context(name: "${REVIEW_CONTEXT}") { state description } } } } }
} } }`;

/** Read the live pull request fields used by the landing watcher. */
export async function readPull(github: GitHub, id: string): Promise<ObjectValue> {
	const pull = object((await github.graphql(PULL, { id })).node);
	const [owner, repo] = typeof pull.body === "string" ? string(object(pull.repository).nameWithOwner).split("/") : [];
	if (owner && repo) await judgeSettlements(github, { owner, repo }, pull);
	return pull;
}

/** What {@link judgeSettlements} found of a pull's author, which only a body holding a settlement needs. */
const TRUSTED = "questTrusted";
/** Whether settling entries change how many `AFK (unsure):` decisions hold `body`'s PR. Parses only a body that may. */
const settlesUnsure = (body: string) =>
	/settles/i.test(body) && afkUnsure(body) !== afkUnsure(body, { trusted: false });

/**
 * Record on a `pull` whose body settles an `AFK (unsure):` decision whether its author may push, as `quest pr land`
 * judges it, before {@link liveFacts} reads it. Few bodies hold one, so the rest cost no request. Call it only on a
 * PR whose pick is being judged, since parsing a hostile body is slow.
 */
export async function judgeSettlements(github: GitHub, repository: Repository, pull: ObjectValue): Promise<void> {
	if (typeof pull.body !== "string" || !settlesUnsure(pull.body)) return;
	const author = await pullAuthor(github, repository, Number(pull.number));
	pull[TRUSTED] = author.writer || passExempt(author);
}

/** GitHub's review decision on `pull`, as `quest pr status` reports it. */
const decisionOf = ({ reviewDecision }: ObjectValue): string | null =>
	typeof reviewDecision === "string" ? reviewDecision.toLowerCase() : null;

/** The title and body of a live `pull`, which every gate that judges them reads; the body may be empty. */
export function described({ title, body }: ObjectValue): { title: string; body: string } {
	if (typeof title !== "string" || typeof body !== "string")
		throw new Error("invalid GitHub response: expected a pull request title and body");
	return { title, body };
}

/** The same live vetoes apply on a queue pass and when recovering a dropped PR. */
export function liveFacts(pull: ObjectValue) {
	const { title, body } = described(pull);
	if (settlesUnsure(body) && pull[TRUSTED] === undefined)
		throw new Error("a pull request that settles an AFK (unsure) decision was read without judging its author");
	return {
		holds: array(object(pull.labels).nodes)
			.map(({ name }) => ({ label: string(name) }))
			.filter(({ label }) => isHoldLabel(label)),
		starterHold: pull.isDraft === true && !handedBack(body) ? {} : null,
		title,
		body,
		afkUnsure: afkUnsure(body, { trusted: pull[TRUSTED] === true }),
		reviewDecision: decisionOf(pull),
	};
}

export function pickBlockers(
	pull: ObjectValue,
	read: Partial<Pick<QueueFacts, "signals" | "unreviewed" | "uncleared">> = {},
): PrBlocker[] {
	return liveBlockers({ ...liveFacts(pull), signals: [], unreviewed: null, uncleared: null, ...read });
}

/**
 * Whether another session holds the PR with a hold label, such as `/quest-iterate`'s `quest:active`, or its description
 * holds an unsettled `AFK (unsure)` decision for `/quest-back`. A description too complex to read is no hold that ends, so
 * its pick is refused as `maintainer_wait` instead.
 */
export const isHeld = (pull: ObjectValue): boolean =>
	pickBlockers(pull).some(
		({ code }) => code === "held" || (code === "afk_unsure" && unreadable(described(pull).body) === null),
	);

/** Why the live PR description's `## Caused by` blocks landing, or null if it passes. */
export const causedByRefusal = (pull: ObjectValue): string | null =>
	pickBlockers(pull).find(({ code }) => code === "caused_by")?.detail ?? null;

/** Why the newest `quest review` status on `head`, as the live `pull` shows it, failed; null when it did not, or the PR shows another head. */
export function failedReview(pull: ObjectValue, head: string): string | null {
	const commit = object(object(array(object(pull.commits).nodes)[0]).commit);
	const status = commit.oid !== head || commit.status == null ? null : object(commit.status).context;
	if (status == null) return null;
	const { state, description } = object(status);
	return state === "FAILURE" || state === "ERROR"
		? `the ${REVIEW_CONTEXT} status on ${head} is ${state.toLowerCase()}: ${String(description)}`
		: null;
}

/**
 * Why `entry`'s pinned head may not build on the runner or land through the watcher's own queue, or null when it may,
 * as {@link contributorClearance} decides.
 */
export async function unclearedPick(
	github: GitHub,
	repository: Repository,
	base: string,
	entry: Pick<Entry, "number" | "approved">,
): Promise<string | null> {
	const clearance = await contributorClearance(github, { ...repository, number: entry.number, base }, entry.approved);
	return clearance.trusted ? null : clearance.uncleared;
}

/** How the watcher's own queue lands each PR: as a squash commit, or as a merge commit keeping its ancestry. */
export type LandMethod = "squash" | "merge";

/**
 * How many times the gate retries while GitHub catches up on a push, 15.5 s of backoff in all. A
 * merge still unsettled after them throws, and the next round rebuilds the queue as GitHub then shows it.
 */
export const SETTLE_RETRIES = 5;
/** Which base a queue is read for, and how its PRs land. */
export interface Target {
	/** The base branch; the repository's default when absent. */
	base?: string;
	method: LandMethod;
}

/** A queued PR, as the queue resolved it. */
export interface Entry {
	/** GraphQL node ID. */
	id: string;
	number: number;
	url: string;
	title: string;
	/** When auto-merge was enabled: the queue order, and how a later ejection tells a re-queued PR apart. */
	enabledAt: string;
	/** The pinned head, which the chain builds and the merge API must match. */
	head: string;
	approved: string;
	/** The verified writer who armed the manual pick, including on watcher repairs. */
	manualPicker?: string;
	/** The repository holding its head branch, or null once a fork was deleted. */
	repository: string | null;
	branch: string;
	maintainerCanModify: boolean;
}

export interface Ejection {
	id: string;
	number: number;
	url: string;
	head: string;
	enabledAt: string;
	reason: Reason;
	/** Why, for the PR's comment. */
	detail: string;
}

/** A snapshot of the base, approved queue, and pending ejections. */
export interface Plan {
	/** `owner/name`. */
	repository: string;
	/** How the gate lands each PR. */
	method: LandMethod;
	/** Why the repository's settings or the base's rules refuse a merge commit, or null when they allow one. */
	mergeRefusal: string | null;
	base: { ref: string; sha: string };
	/** Whether the base's rules refuse a head with unresolved review threads. */
	resolvesThreads: boolean;
	/** All checks required on the base besides `quest land`, from the same ruleset snapshot that judged admission. */
	required: RequiredCheck[];
	/** Queued PRs in enqueue order. */
	queue: Entry[];
	eject: Ejection[];
	/**
	 * Queued PRs whose required checks have not finished or that still need a required approval: they stay
	 * queued, unbuilt, until both are in.
	 */
	waiting?: Waiting[];
}

/** A queued PR waiting on required checks that have not reported, or on an approving review. */
export interface Waiting {
	/** The pick as resolved, so the queue can still check it against the base and drop it. */
	entry: Entry;
	/** The required checks, and required workflows as `owner/name:path`, still pending on its head. */
	pending: string[];
	/** It still needs an approving review its base requires, which an automated reviewer may give. */
	approval: boolean;
	/** GitHub has not listed an otherwise bot-only push yet, so this pick is held outside candidate assembly. */
	activityUnlisted?: boolean;
	/** The gate that would eject this pick once activity indexing has had its grace period. */
	activityReason?: "quest_drop" | "unreviewed";
	/** The original quest-drop detail, when activity lag deferred that gate. */
	activityDetail?: string;
}

/** Grace period for GitHub's delayed branch activity indexing, anchored to auto-merge's server timestamp. */
export const ACTIVITY_GRACE_MS = 8 * 60_000;

/** A page of a commit's check runs and commit statuses, with the app behind each run. */
const QUEUE = `query($owner: String!, $name: String!, $base: String!, $qualified: String!, $after: String) {
	repository(owner: $owner, name: $name) {
		ref(qualifiedName: $qualified) { target { oid } }
		queue:pullRequests(states: OPEN, baseRefName: $base, first: 100, after: $after) {
			pageInfo { hasNextPage endCursor }
			nodes {
				id number url title isDraft headRefOid headRefName reviewDecision
				headRepository { nameWithOwner }
				maintainerCanModify
				autoMergeRequest { enabledAt commitBody enabledBy { __typename login } }
				commits(last: 1) { nodes { commit { oid statusCheckRollup { contexts(first: 100) { ${ROLLUP_CONTEXT_FIELDS()} } } } } }
			}
		}
	}
}`;

/**
 * The ruleset rule types the gate upholds although its merge bypasses them, and how: each PR's
 * review decision, review threads, and required checks are its own to enforce, and the rest its
 * merge satisfies.
 */
export const UPHELD: Record<string, string> = {
	creation: "the gate never creates the base",
	deletion: "the gate never deletes the base",
	non_fast_forward: "GitHub merges each PR onto the current base",
	required_linear_history: "the gate lands squash commits in a line, and refuses merge-commit landing on such a base",
	pull_request:
		"each PR's review decision must not block it, and its review threads must be resolved if the rule says so",
	required_status_checks:
		"each required check must pass on each PR's head (or on the candidate tip when explicitly classified as candidate-only), from the app the rule names",
	workflows: "each job of each required workflow must pass on each PR's head, which waits until the workflow reports",
	copilot_code_review: "it requests a review and blocks nothing",
};

/** What `rule` sets that the gate, landing with `method`, does not uphold, or null when it upholds all of it. */
function unheld(rule: ObjectValue, method: LandMethod): string | null {
	const type = string(rule.type);
	if (!(type in UPHELD)) return type;
	if (type === "required_linear_history") return method === "merge" ? `${type} (with merge commits)` : null;
	if (type !== "pull_request") return null;
	// The review decision covers approvals, code owners, and stale reviews, but not these.
	const parameters = rule.parameters == null ? {} : object(rule.parameters);
	const methods = parameters.allowed_merge_methods;
	const reviewers = parameters.required_reviewers;
	const settings = [
		parameters.require_last_push_approval === true && "require_last_push_approval",
		Array.isArray(methods) && !methods.includes(method) && `allowed_merge_methods without ${method}`,
		Array.isArray(reviewers) && reviewers.length > 0 && "required_reviewers",
	].filter((setting) => setting !== false);
	return settings.length > 0 ? `${type} (${settings.join(", ")})` : null;
}

/** What each of `rules` sets that the gate, landing with `method`, does not uphold, by its ruleset. */
const unheldRules = (rules: ObjectValue[], method: LandMethod): string[] =>
	rules.flatMap((rule) => {
		const what = unheld(rule, method);
		return what === null ? [] : [`${what} from ruleset ${String(rule.ruleset_id)}`];
	});

/** Whether the repository's `settings` allow `method`. One hidden from the token counts as allowed, leaving GitHub to refuse. */
const allows = (settings: ObjectValue, method: LandMethod): boolean => settings[ALLOWS[method]] !== false;

/** The ruleset rule types that refuse a direct push, which the queue's fast-forward of the base must bypass. */
const BLOCKS_PUSH = ["pull_request", "required_status_checks", "workflows"];

/**
 * Refuse a base the queue's fast-forward cannot land on: classic protection, which no App bypasses, and a ruleset
 * refusing a direct push that the App cannot bypass. `exempt` skips the rules altogether, which fast-forwards as well.
 */
async function fastForwards(github: GitHub, repository: Repository, ref: string, needs: Requirements): Promise<void> {
	const name = `${repository.owner}/${repository.repo}`;
	if (needs.classic)
		throw new Error(
			`${name}'s ${ref} has classic branch protection, which the queue's fast-forward of ${ref} cannot bypass; move it to a ruleset the App can bypass`,
		);
	const rulesets = new Set(
		needs.rules.filter((rule) => BLOCKS_PUSH.includes(string(rule.type))).map((rule) => Number(rule.ruleset_id)),
	);
	for (const id of rulesets) {
		const ruleset = object(await (await github.request(`${repositoryPath(repository)}/rulesets/${id}`)).json());
		const bypass = ruleset.current_user_can_bypass;
		if (bypass !== "always" && bypass !== "exempt")
			throw new Error(
				`${name}'s ${ref} has ruleset ${String(ruleset.name)}, which the App cannot bypass (current_user_can_bypass ${String(bypass)}), so the queue cannot fast-forward ${ref}`,
			);
	}
}

/** A page of a PR's review threads, by its node ID. */
const THREADS = `query($id: ID!, $after: String) {
	node(id: $id) { ... on PullRequest { reviewThreads(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { isResolved } } } }
}`;

/** How many of a PR's review threads are unresolved. */
export async function unresolved(github: GitHub, id: string): Promise<number> {
	let count = 0;
	for (let after: string | null = null; ; ) {
		const threads = object(object(object((await github.graphql(THREADS, { id, after })).node).reviewThreads));
		count += array(threads.nodes).filter((thread) => thread.isResolved !== true).length;
		const info = object(threads.pageInfo);
		if (info.hasNextPage !== true) return count;
		after = string(info.endCursor);
	}
}

/**
 * What a landing PR's `head` carries unread: one the gate wrote after its pin `approved` carries the pin's signals
 * since the pick, and whatever `fixed`, the retry history, carries for the pin or the head.
 */
export function carriedFrom(
	head: string,
	approved: string,
	enabledAt: string,
	fixed: Carried | undefined,
): Carried | undefined {
	if (approved === head) return fixed;
	return { heads: [approved, ...(fixed?.heads ?? [])], picked: fixed?.picked ?? enabledAt };
}

/**
 * An explicit candidate-only classification of one required check context on the watched base:
 * - `source: "unique"` matches only when the watched base requires a single check with exact `name`.
 * - `source: "pinned"` matches only the required check with exact `name` and `app` (`null` for any source).
 */
export type CandidateCheck = CheckSpec;

export function parseCandidateCheck(value: string): CandidateCheck {
	const check = parseCheckSpec(value, "candidate-check");
	if (check.name === LAND_CHECK) throw new Error(`candidate-check cannot name ${LAND_CHECK}`);
	return check;
}

/**
 * Filter `baseChecks` (the watched base's required checks excluding `quest land`) for own-queue PR-head admission
 * using explicit candidate-only declarations. Only unambiguous matches are omitted from `admission`; unknown,
 * app-mismatched, or ambiguous declarations waive nothing and return distinct operator warnings so affected picks
 * keep waiting.
 */
export function admissionChecks(
	baseChecks: readonly RequiredCheck[],
	declared: readonly CandidateCheck[],
	target: string,
): { admission: RequiredCheck[]; warnings: string[] } {
	const matched = new Set<RequiredCheck>();
	const ambiguousNames = new Set<string>();
	const warnings = new Set<string>();
	for (const item of declared) {
		const label = formatCheckSpec(item);
		const byName = baseChecks.filter((check) => check.name === item.name);
		if (item.source === "unique") {
			if (byName.length === 1) matched.add(byName[0]!);
			else if (byName.length > 1) {
				ambiguousNames.add(item.name);
				warnings.add(
					`quest land: candidate-only check ${label} is ambiguous on ${target}; pin it with "(from app <id|any>)"`,
				);
			} else warnings.add(`quest land: candidate-only check ${label} is not required on ${target}`);
		} else {
			const exact = byName.find((check) => check.app === item.app);
			if (exact) matched.add(exact);
			else if (byName.length > 0) {
				const sources = byName.map((check) => (check.app === null ? "any" : String(check.app))).join(", ");
				warnings.add(
					`quest land: candidate-only check ${label} does not match ${target}, which requires ${item.name} from app ${sources}`,
				);
			} else warnings.add(`quest land: candidate-only check ${label} is not required on ${target}`);
		}
	}
	const admission = baseChecks.filter((check) => !matched.has(check) || ambiguousNames.has(check.name));
	return { admission, warnings: [...warnings] };
}

/** How `resolveQueue` reads its picks beyond what GitHub says. */
interface QueueOptions {
	/** Original writer for this exact request re-armed by the watcher, from its own recovery record. */
	rearmed?(number: number, head: string, enabledAt: string, bot: string): string | undefined;
	/** What PR `number`'s `head` carries from a pick the watcher replaced. */
	carried?: (number: number, head: string) => Carried | undefined;
	/**
	 * Required check contexts on the watched base explicitly classified as candidate-only for own-queue pick
	 * admission: omitted from PR-head checks while staying strictly required on the candidate tip.
	 */
	candidateChecks?: readonly CandidateCheck[];
	/** Cached file-gate checks, keyed by PR number and the exact head/base pair. */
	agentRules?: Record<
		string,
		{
			key: string;
			reason: string | null;
			protectedPath?: string | null;
			questDrop: string | null;
			repoDecisions?: string | null;
			destructiveMigration?: string | null;
		}
	>;
	/** Whether no review judges `entry` on commit `base`, as `quest pr land` exempts it, asked only of one that drops quests. */
	exempt?(entry: Entry, base: string): Promise<Exemption>;
}

/**
 * Read the queue: open PRs to `base` with auto-merge enabled, in the order it
 * was enabled. A PR is queued while its auto-merge commit body pins its current
 * head; one whose required checks are still running, or that still needs a
 * required approval, waits, and the rest of the auto-merging PRs are ejected
 * with a reason. A base the own queue's fast-forward cannot land on, or whose
 * rules it does not uphold, is refused.
 */
export async function resolveQueue(
	repository: Repository,
	target: Target,
	deps: GitHubDependencies,
	options: QueueOptions = {},
): Promise<Plan> {
	const { carried, candidateChecks, agentRules, exempt } = options;
	const github = new GitHub(deps);
	const name = `${repository.owner}/${repository.repo}`;
	const settings = object(await (await github.request(repositoryPath(repository))).json());
	const ref = target.base ?? string(settings.default_branch);
	if (!allows(settings, target.method)) {
		throw new Error(
			`${name} does not allow ${METHOD_NAMES[target.method]}, so GitHub would refuse every merge the gate checks`,
		);
	}
	const needs = await requirements(github, repository, ref);
	if (needs.landApps.length === 0) {
		throw new Error(
			`${name}'s ${ref} does not require the ${LAND_CHECK} check, so GitHub could merge a queued PR around the gate`,
		);
	}
	const refused = unheldRules(needs.rules, target.method);
	if (refused.length > 0) {
		throw new Error(
			`${name}'s ${ref} has ruleset rules the gate does not uphold, and its merge bypasses them: ${refused.join("; ")}. It upholds only ${Object.keys(UPHELD).join(", ")}`,
		);
	}
	// A workflow from a repository the token cannot read is named by id, which no job can match.
	const unreadable = needs.workflows.filter((key) => key.startsWith("repository "));
	if (unreadable.length > 0) {
		throw new Error(
			`${name}'s ${ref} requires workflows from repositories the gate cannot read, so no job can satisfy them: ${unreadable.join(", ")}`,
		);
	}
	await fastForwards(github, repository, ref, needs);
	const resolution = needs.resolvesThreads;
	const baseChecks = needs.checks.filter((check) => check.name !== LAND_CHECK);
	const { admission, warnings } = admissionChecks(baseChecks, candidateChecks ?? [], `${name}'s ${ref}`);
	for (const warning of warnings) deps.warn(warning);
	const required: Needs = { checks: admission, workflows: needs.workflows };

	let sha: string | undefined;
	const nodes: ObjectValue[] = [];
	let after: string | null = null;
	do {
		const data = await github.graphql(QUEUE, {
			owner: repository.owner,
			name: repository.repo,
			base: ref,
			qualified: `refs/heads/${ref}`,
			after,
		});
		if (data.repository === null) throw new Error(`cannot read ${name}; check the repository and token`);
		const repo = object(data.repository);
		if (repo.ref === null) throw new Error(`${name} has no branch ${ref}`);
		sha ??= string(object(object(repo.ref).target).oid);
		const page = object(repo.queue);
		nodes.push(...array(page.nodes));
		const info = object(page.pageInfo);
		after = info.hasNextPage === true ? string(info.endCursor) : null;
	} while (after !== null);

	const unmergeable = unheldRules(needs.rules, "merge");
	const plan: Plan = {
		repository: name,
		method: target.method,
		mergeRefusal: !allows(settings, "merge")
			? `${name} does not allow ${METHOD_NAMES.merge}`
			: unmergeable.length > 0
				? `${ref} refuses ${METHOD_NAMES.merge}: ${unmergeable.join("; ")}`
				: null,
		base: { ref, sha: sha! },
		resolvesThreads: resolution,
		required: baseChecks,
		queue: [],
		eject: [],
		waiting: [],
	};
	const landing = nodes.filter((node) => node.autoMergeRequest !== null && node.isDraft !== true);
	const order = (node: ObjectValue) => string(object(node.autoMergeRequest).enabledAt);
	landing.sort((a, b) => order(a).localeCompare(order(b)) || Number(a.number) - Number(b.number));
	const held = await readSignals(
		github,
		repository,
		landing.map((node) => Number(node.number)),
		new Map(
			landing.flatMap((node) => {
				const number = Number(node.number);
				const request = object(node.autoMergeRequest);
				const head = string(node.headRefOid);
				const approved = pinned(typeof request.commitBody === "string" ? request.commitBody : "") ?? head;
				const carry = carriedFrom(head, approved, string(request.enabledAt), carried?.(number, approved));
				return carry ? [[number, carry] as const] : [];
			}),
		),
	);
	for (const node of landing) {
		const request = object(node.autoMergeRequest);
		const head = string(node.headRefOid);
		const approved = pinned(typeof request.commitBody === "string" ? request.commitBody : "");
		const body = typeof request.commitBody === "string" ? request.commitBody : "";
		let picker: string | undefined;
		if (approved === head && manualPicked(body)) {
			const actor = request.enabledBy == null ? null : object(request.enabledBy);
			picker =
				actor?.__typename === "Bot"
					? options.rearmed?.(Number(node.number), head, string(request.enabledAt), string(actor.login))
					: await manualPicker(github, repository, actor);
		}
		const manualPick = picker !== undefined;
		const entry: Entry = {
			id: string(node.id),
			number: Number(node.number),
			url: string(node.url),
			title: string(node.title),
			enabledAt: string(request.enabledAt),
			head,
			approved: approved ?? head,
			manualPicker: picker,
			maintainerCanModify: node.maintainerCanModify === true,
			repository: node.headRepository === null ? null : string(object(node.headRepository).nameWithOwner),
			branch: string(node.headRefName),
		};
		const signals = held.get(entry.number)?.head === head ? held.get(entry.number)!.signals : [];
		const ruleKey = `${entry.branch} ${head} ${sha} ${approved ?? ""} ${manualPick}`;
		const cached = agentRules?.[String(entry.number)];
		const cachedForHead =
			cached?.key === ruleKey &&
			cached.protectedPath !== undefined &&
			cached.repoDecisions !== undefined &&
			cached.destructiveMigration !== undefined;
		let rules = cachedForHead ? cached.reason : null;
		let protectedPath = cachedForHead ? (cached.protectedPath ?? null) : null;
		let drop = cachedForHead ? cached.questDrop : null;
		let repoDecisions = cachedForHead ? (cached.repoDecisions ?? null) : null;
		let destructiveMigration = cachedForHead ? (cached.destructiveMigration ?? null) : null;
		let activity: Exemption | undefined;
		if (!cachedForHead && approved === head && !manualPick) {
			const files = await headFiles(github, repository, ref, approved);
			const reasons = await readLandingFacts(
				github,
				repository,
				{ base: ref, baseSha: sha!, sha: approved, branch: entry.branch },
				{ files },
			);
			rules = reasons.agentRules;
			protectedPath = reasons.protectedPath;
			drop = reasons.questDrop;
			repoDecisions = reasons.repoDecisions;
			destructiveMigration = reasons.destructiveMigration;
		}
		if (agentRules && !cachedForHead)
			agentRules[String(entry.number)] = {
				key: ruleKey,
				reason: rules,
				protectedPath,
				questDrop: drop,
				repoDecisions,
				destructiveMigration,
			};
		if (approved !== null && approved === head && !manualPick && drop !== null && exempt !== undefined) {
			activity = await exempt(entry, sha!);
		}
		const blockers = admissionBlockers({
			exempt: activity === "exempt",
			reviewDecision: decisionOf(node),
			signals,
			agentRules: rules,
			protectedPath,
			questDrop: drop,
			repoDecisions,
			destructiveMigration,
			manualPick,
			head,
			picked: approved ?? head,
		});
		const blocked = (code: PrBlocker["code"]) => blockers.some((blocker) => blocker.code === code);
		const eject = (reason: Reason, detail: string) => plan.eject.push(ejection(entry, reason, detail));
		if (approved === null) {
			eject("not_pinned", "auto-merge was enabled without `quest pr land`, which pins the head to land");
		} else if (approved !== head) {
			eject("head_moved", `its head moved from ${approved} to ${head} after it was queued`);
		} else if (blocked("changes_requested")) {
			eject("changes_requested", "a reviewer requested changes");
		} else if (resolution && (await unresolved(github, entry.id)) > 0) {
			eject("unresolved_conversations", "it has unresolved review threads; resolve them and land it again");
		} else if (blocked("signal")) {
			eject(
				"unanswered_signal",
				`its head is held by ${describe(signals)}; push a fix, or answer each by a thread reply or a comment linking its review or decision, then land it again`,
			);
		} else if (blocked("agent_rules")) {
			eject(
				"agent_rules",
				`${rules}; this head was not picked with the manual marker; a maintainer must pick it with quest pr land --pick`,
			);
		} else if (blocked("protected_path")) {
			eject(
				"protected_path",
				`${protectedPath}; this head was not picked with the manual marker; a maintainer must pick it with quest pr land --pick`,
			);
		} else if (blocked("quest_drop")) {
			if (activity === "unlisted")
				plan.waiting!.push({
					entry,
					pending: [],
					approval: false,
					activityUnlisted: true,
					activityReason: "quest_drop",
					activityDetail: drop!,
				});
			else
				eject(
					"quest_drop",
					`${drop}; this head was not picked with the manual marker; a maintainer must pick it with quest pr land --pick`,
				);
		} else if (blocked("destructive_migration")) {
			eject(
				"destructive_migration",
				`${destructiveMigration}; this head was not picked with the manual marker; a maintainer must pick it with quest pr land --pick`,
			);
		} else if (blocked("repo_decisions")) {
			eject(
				"repo_decisions",
				`${repoDecisions}; this head was not picked with the manual marker; a maintainer must pick it with quest pr land --pick`,
			);
		} else {
			let unmet: { failing: string[]; pending: string[] } = { failing: [], pending: [] };
			if (required.checks.length > 0 || required.workflows.length > 0) {
				// The queue's first page holds the head's checks, unless the head moved from the pin since.
				const commit = object(object(array(object(node.commits).nodes)[0]).commit);
				const rollup = commit.oid === approved ? commit.statusCheckRollup : undefined;
				const found = await commitCheckContexts(github, repository, approved, rollup);
				const current = await currentChecks(github, repository, approved, found);
				unmet = checks(current.checks, required, current.runs, found);
			}
			// An approval can still arrive on the pinned head, such as an automated reviewer's, so it waits like a check.
			const approval = node.reviewDecision === "REVIEW_REQUIRED";
			if (unmet.failing.length > 0) {
				eject("failed_checks", `required checks or workflows failed on its head: ${unmet.failing.join(", ")}`);
			} else if (unmet.pending.length > 0 || approval) {
				// It keeps its auto-merge and its place, and is built once its checks pass and it is approved.
				plan.waiting!.push({ entry, pending: unmet.pending, approval });
			} else {
				plan.queue.push(entry);
			}
		}
	}
	return plan;
}

/**
 * The checks of `required` that commit `sha` failed, and those still pending or not yet reported, and whether
 * any of them reported on it, so an unrelated app's check never hides a push nothing built. A queue build's
 * commit is no PR head, so the workflows a ruleset runs only on PRs are not asked of it, and only a successful
 * check run passes there: a pick that edits a candidate workflow's `if:` to skip a required check must not land.
 */
export async function requiredChecks(
	github: GitHub,
	repository: Repository,
	sha: string,
	required: RequiredCheck[],
): Promise<{ failing: string[]; pending: string[]; reported: boolean; current: ObjectValue[] }> {
	const { checks: current } = await currentChecks(
		github,
		repository,
		sha,
		await commitCheckContexts(github, repository, sha),
	);
	const needs = { checks: required, workflows: [] };
	return {
		...checks(current, needs, [], current, true),
		current,
		reported: current.some((context) => requiredContext(reported(context), needs)),
	};
}

/**
 * The required checks a head failed, and those pending or not yet reported, each from its app, and the
 * required workflows any job of which failed, or that nothing reports, or whose run, or a run of the same
 * workflow replacing a cancelled one, is still going, since it may still create a failing job; `quest pr status`
 * reads only the jobs. Only the head's current checks count, from {@link currentChecks}: each check's latest run, as
 * for GitHub's mergeability, so a rerun supersedes a cancelled or failed run, without a cancelled run a newer
 * one replaced. With `strict`, as on a queue build's commit, a required check run that concluded neutral or skipped
 * fails rather than passes.
 */
function checks(
	latest: ObjectValue[],
	required: Needs,
	runs: WorkflowRun[] = [],
	all: ObjectValue[] = latest,
	strict = false,
): { failing: string[]; pending: string[] } {
	const failing: string[] = [];
	const pending: string[] = [];
	for (const key of required.workflows) {
		const inWorkflow = (context: ObjectValue) => matchesRequirement(reported(context), key);
		const jobs = latest.filter(inWorkflow);
		const suites = new Set(
			all
				.filter((context) => inWorkflow(context) && context.checkSuite != null)
				.map((context) => Number(object(context.checkSuite).databaseId)),
		);
		const replaced = new Set(runs.filter((run) => suites.has(run.check_suite_id)).map((run) => run.workflow_id));
		const failed = jobs.filter((context) => classifyCheck(context).outcome === "failing");
		// A finished job does not finish its run, which may still create jobs, and a run replacing a cancelled one may have none yet.
		const going =
			jobs.length === 0 ||
			jobs.some(
				(context) =>
					classifyCheck(context).outcome === "pending" ||
					(context.checkSuite != null && object(context.checkSuite).status !== "COMPLETED"),
			) ||
			// A run's REST repository and path name where it runs, not its workflow file, so a replacement is
			// matched by workflow id to a run whose check suite reported one of this workflow's jobs.
			runs.some((run) => run.status !== "completed" && replaced.has(run.workflow_id));
		if (failed.length > 0)
			failing.push(`${key} (${failed.map((context) => classifyCheck(context).check.name).join(", ")})`);
		else if (going) pending.push(key);
	}
	for (const need of required.checks) {
		let result: "passed" | "failing" | "pending" = "pending";
		let seen = false;
		// The conclusion that alone failed a check passing everywhere else, to name it in the reason.
		let unsuccessful: string | undefined;
		let failed = false;
		for (const context of latest) {
			if (!matchesRequirement(reported(context), need)) continue;
			const { outcome: classified } = classifyCheck(context);
			let outcome = classified;
			if (classified === "failing") failed = true;
			if (strict && outcome === "passed" && context.__typename === "CheckRun") {
				const conclusion = String(context.conclusion).toUpperCase();
				if (conclusion !== "SUCCESS") {
					outcome = "failing";
					unsuccessful = conclusion.toLowerCase();
				}
			}
			// A name reported by more than one app, or as both a run and a status, counts only once every report passes.
			if (!seen || result === "passed") result = outcome;
			seen = true;
		}
		const name = formatCheckSpec(need);
		if (result === "failing") failing.push(unsuccessful && !failed ? `${name} (${unsuccessful}, not success)` : name);
		else if (result === "pending") pending.push(name);
	}
	return { failing: failing.sort(), pending: pending.sort() };
}

/** Apply the same quest edits that review can replay, writing only staged blobs. Recovery also runs check --fix. */
function prune(dir: string, head: string, base: string, settled: string[], epics: boolean, recovery: boolean): Pruned {
	const changes = mergeChanges((args) => git(dir, args), head, base);
	if (!changes && !recovery && !settled.length) return { pruned: [], emptied: [] };
	let tree: ReturnType<typeof committedSources>;
	try {
		tree = committedSources(dir, git(dir, ["write-tree"]), null, "paths");
	} catch (error) {
		if (unanswered(error)) throw error;
		// A tree `quest check` cannot read is its finding to report, not this edit's.
		return { pruned: [], emptied: [] };
	}
	const { texts, emptied } = pruneQuests(
		tree,
		changes,
		new Set(settled),
		epics,
		recovery ? (sources) => fixEdits(dir, sources, tree.exists) : undefined,
	);
	const modes = new Map(tree.sources.map((source) => [source.path, source.mode]));
	const removed = new Set(emptied);
	for (const path of emptied) git(dir, ["update-index", "--force-remove", "--", path]);
	for (const [path, text] of texts) {
		if (removed.has(path) || !modes.has(path)) continue;
		const oid = git(dir, ["hash-object", "-w", "--no-filters", "--stdin"], { input: text });
		git(dir, ["update-index", "--cacheinfo", `${modes.get(path)},${oid},${path}`]);
	}
	return { pruned: [...texts.keys()], emptied };
}

/** What {@link prune} changed: the documents it edited, then the emptied epic READMEs it deleted. */
interface Pruned {
	pruned: string[];
	emptied: string[];
}

/**
 * Settle a conflicted merge of `head` into `onto`, left in `dir`, by keeping each deletion, when every conflict is a
 * quest one side deleted while the other only edited its links. Returns the quests deleted, or none, with the merge
 * untouched, when any conflict is anything else.
 */
function settleDeleted(dir: string, onto: string, head: string): string[] {
	const stages = unmerged(dir);
	const paths = [...new Set(stages.map((entry) => entry.path))];
	for (const path of paths) {
		const entries = stages.filter((entry) => entry.path === path);
		const [base, side] = entries;
		// Stages come in order, so a base and one side is a deletion. A mode change is no link edit.
		if (!path.startsWith("quest/") || !isQuest(path) || entries.length !== 2 || base!.stage !== "1") return [];
		if (!base!.mode.startsWith("100") || side!.mode !== base!.mode) return [];
		const [before, after] = [base!, side!].map(({ oid }) => git(dir, ["cat-file", "blob", oid]));
		if (!isLinkOnlyQuestEdit(path, before!, after!)) return [];
	}
	// The index shows a deletion against a move the same way, and a directory rename split not at all. The merge driver
	// may have settled a content conflict; one it left is in the index.
	const kinds = ["CONFLICT (contents)", "CONFLICT (modify/delete)"];
	if (paths.length === 0 || !mergeConflicts(dir, onto, head).every(({ type }) => kinds.includes(type))) return [];
	git(dir, ["update-index", "--force-remove", "--", ...paths]);
	return paths;
}

/** Whether `tree` has no quest or manifest finding that `base` lacks; one that cannot be read does not. */
function keepsTree(root: string, base: string, tree: string): boolean {
	try {
		const known = new Set(treeCheck(root, base, undefined, "follow").map(({ key }) => key));
		return treeCheck(root, tree, undefined, "follow").every(({ key }) => known.has(key));
	} catch (error) {
		if (unanswered(error)) throw error;
		return false;
	}
}

/**
 * A scratch worktree of `root` with the trusted quest merge driver, where PR heads are merged one after another, so a
 * candidate of many picks probes `quest` and sets up the worktree once. Close it when done.
 */
export class MergeWorktree {
	readonly dir: string;
	private readonly root: string;
	private readonly driver: string;
	/** Whether the base the worktree starts at has emptied grouping epics deleted, read from it alone. */
	private readonly epics: boolean;
	/** The commit the worktree is clean at, or null after a merge left it mid-merge. */
	private at: string | null;
	/** Whether the last merge conflicted, which may leave untracked files behind. */
	private dirty = false;
	private closed = false;

	/** `start` is the base: its `quest.toml` alone, never a pick's, decides what merges prune. */
	constructor(root: string, start: string) {
		const probe = spawnSync("quest", ["help", "resolve"], { stdio: "ignore" });
		if (probe.status !== 0) {
			throw new Error("quest land merges quest files with `quest resolve`, so `quest` must be on PATH");
		}
		this.root = root;
		this.dir = resolve(root, git(root, ["rev-parse", "--git-path", "quest-land"]));
		// The driver runs from the git directory, not the chain's worktree, where a
		// queued PR's `bunfig.toml` or `.env` would configure the trusted `quest`.
		const trusted = git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
		this.driver =
			`d=$PWD && cd '${trusted.replaceAll("'", "'\\''")}' || exit 2; ` +
			`${isolated('quest resolve "$d"/%A "$d"/%O "$d"/%B')}exit "$quest_merge_status"`;
		// A crashed run can leave its worktree registered.
		tryGit(root, ["worktree", "remove", "--force", this.dir]);
		git(root, ["worktree", "prune"]);
		git(root, ["worktree", "add", "--quiet", "--detach", this.dir, start]);
		this.at = start;
		this.epics = prunesEmptyEpics((args) => git(root, args), start);
	}

	/**
	 * Merge `head` into `onto`, staged in the worktree, and finish it as `prune` does; no PR hooks or config run.
	 * `mode` also settles conflicts between a quest's deletion and link edits as `settleDeleted` does. A `batch`, which
	 * nothing checks before its push, keeps such a merge only when it adds no quest-tree finding to `onto`'s. Recovery
	 * leaves that check of a merge whose `settledDeleted` names any to its caller. Its `settle`, given a merge still conflicted, may resolve every conflict in the
	 * worktree and return true to keep it.
	 */
	merge(
		head: string,
		onto: string,
		mode?: "batch" | { settle?: (dir: string) => boolean },
	): ({ tree: string; settledDeleted: string[] } & Pruned) | { reason: "merge_conflict"; detail: string } {
		const recovery = mode === "batch" ? undefined : mode;
		if (this.at !== onto) git(this.dir, ["reset", "--quiet", "--hard", onto]);
		if (this.dirty) git(this.dir, ["clean", "--quiet", "-ffdx"]);
		this.at = null;
		// The driver orders the base's inserts before the PR's.
		const result = tryGit(this.dir, [
			"-c",
			`merge.quest.driver=${this.driver}`,
			"merge",
			"--no-ff",
			"--no-commit",
			head,
		]);
		this.dirty = result.status !== 0;
		// `git merge` exits 1 for a conflict; anything else is git or the environment failing, never the PR's fault.
		if (result.status !== 0 && result.status !== 1)
			throw new Error(`git merge ${head} onto ${onto} failed: ${`${result.stdout}\n${result.stderr}`.trim()}`);
		const settledDeleted = result.status !== 0 && mode ? settleDeleted(this.dir, onto, head) : [];
		if (result.status !== 0 && !settledDeleted.length && !recovery?.settle?.(this.dir))
			return { reason: "merge_conflict", detail: `${result.stdout}\n${result.stderr}`.trim() };
		const pruned = prune(this.dir, head, onto, settledDeleted, this.epics, recovery !== undefined);
		const tree = git(this.dir, ["write-tree"]);
		if (mode === "batch" && settledDeleted.length && !keepsTree(this.root, onto, tree))
			return {
				reason: "merge_conflict",
				detail: `keeping the deletion of ${settledDeleted.join(", ")} breaks the quest tree`,
			};
		return { tree, settledDeleted, ...pruned };
	}

	/**
	 * Remove the worktree; later calls do nothing. A failure is left for the next setup's cleanup rather than thrown
	 * over the error that may be unwinding.
	 */
	close(): void {
		if (this.closed) return;
		this.closed = true;
		tryGit(this.root, ["worktree", "remove", "--force", this.dir]);
	}
}

/**
 * A merge whose first parent remains the approved PR head; no PR hooks or config run. `settle`, given the worktree a
 * conflicted merge left, may resolve every conflict there and return true to commit it anyway. The caller checks a merge
 * whose `settledDeleted` names any quest, as {@link MergeWorktree.merge} says.
 */
export function mergeBase(
	root: string,
	head: string,
	base: string,
	settle?: (dir: string) => boolean,
): ({ head: string; tree: string; settledDeleted: string[] } & Pruned) | { reason: "merge_conflict"; detail: string } {
	const worktree = new MergeWorktree(root, base);
	try {
		const merged = worktree.merge(head, base, { settle });
		if ("reason" in merged) return merged;
		const notes = [
			...(merged.settledDeleted.length
				? [`Keep the deletion of ${merged.settledDeleted.join(", ")} over edits to its links alone.`]
				: []),
			...(merged.pruned.length ? [`Repair quest links and headings in ${merged.pruned.join(", ")}.`] : []),
			...(merged.emptied.length ? [`Remove the emptied epics ${merged.emptied.join(", ")}.`] : []),
		];
		const message = `quest land: merge tested base\n${notes.map((note) => `\n${note}\n`).join("")}`;
		const commit = git(root, ["commit-tree", merged.tree, "-p", head, "-p", base], { input: message, env: BOT });
		return { head: commit, ...merged };
	} finally {
		worktree.close();
	}
}

/** The identity the land daemons author and commit as. */
export const BOT = {
	GIT_AUTHOR_NAME: "moq-bot",
	GIT_AUTHOR_EMAIL: "moq-bot@users.noreply.github.com",
	GIT_COMMITTER_NAME: "moq-bot",
	GIT_COMMITTER_EMAIL: "moq-bot@users.noreply.github.com",
};

/** Remove `entry` from the queue for `reason`. */
export function ejection(entry: Entry, reason: Reason, detail: string): Ejection {
	const { id, number, url, head, enabledAt } = entry;
	return { id, number, url, head, enabledAt, reason, detail };
}

/** The repository from which approved heads and the base are fetched. */
export function baseRemote(plan: Pick<Plan, "repository">): string {
	return `https://github.com/${plan.repository}.git`;
}
