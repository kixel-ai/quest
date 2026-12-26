import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { ALLOWS, CONTEXTS, contexts, METHOD_NAMES } from "@kixel-ai/quest-cli/pr/land";
import { treeCheck } from "@kixel-ai/quest-cli/pr/landed";
import { fixEdits } from "@kixel-ai/quest-cli/quest/move";
import { isolated } from "@kixel-ai/quest-cli/quest/resolve";
import { committedSources } from "@kixel-ai/quest-cli/quest/tree";
import { isQuest, permanent } from "@kixel-ai/quest-core/doc";
import { emptiedEpics, remove } from "@kixel-ai/quest-core/edit";
import type { Repository } from "@kixel-ai/quest-core/forge";
import { isHoldLabel } from "@kixel-ai/quest-core/hold";
import { commitReader, loadQuestManifest, MANIFEST_FILE } from "@kixel-ai/quest-core/manifest";
import { isLinkOnlyQuestEdit } from "@kixel-ai/quest-core/merge";
import { afkUnsure } from "@kixel-ai/quest-core/pr-body";
import { evaluatePr, type LandFacts, type PrBlocker } from "@kixel-ai/quest-core/pr-policy";
import type { WorkflowRun } from "@kixel-ai/quest-github/checks";
import { appOf } from "@kixel-ai/quest-github/checks";
import {
	array,
	currentChecks,
	GitHub,
	type GitHubDependencies,
	type ObjectValue,
	object,
	type RequiredCheck,
	type Requirements,
	repositoryPath,
	requirements,
	string,
	unanswered,
} from "@kixel-ai/quest-github/client";
import { LAND_CHECK, pinned, type Reason } from "@kixel-ai/quest-github/land";
import { contributorClearance, REVIEW_CONTEXT } from "@kixel-ai/quest-github/review-trust";
import { type Carried, describe, readSignals } from "@kixel-ai/quest-github/signals";
import { classifyCheck, type Needs, reported } from "@kixel-ai/quest-github/status";
import { git, mergeConflicts, tryGit, unmerged } from "./land-git";

const PULL = `query($id: ID!) { node(id: $id) { ... on PullRequest {
	number body repository { nameWithOwner } state baseRefName headRefOid mergeStateStatus reviewDecision mergeQueueEntry { enqueuedAt } autoMergeRequest { enabledAt }
	labels(first: 100) { nodes { name } }
	headRefName headRepository { nameWithOwner }
	commits(last: 1) { nodes { commit { oid status { context(name: "${REVIEW_CONTEXT}") { state description } } } } }
} } }`;

/** Read the live pull request fields used by the landing watcher. */
export async function readPull(github: GitHub, id: string): Promise<ObjectValue> {
	return object((await github.graphql(PULL, { id })).node);
}

/** GitHub's review decision on `pull`, as `quest pr status` reports it. */
const decisionOf = ({ reviewDecision }: ObjectValue): string | null =>
	typeof reviewDecision === "string" ? reviewDecision.toLowerCase() : null;

/** Why the pick of a live `pull` no longer stands, most pressing first, by what it says and what `read` adds. */
export function pickBlockers(pull: ObjectValue, read: Partial<LandFacts> = {}): PrBlocker[] {
	const { body } = pull;
	if (typeof body !== "string") throw new Error("invalid GitHub response: expected a pull request body");
	return evaluatePr(
		{
			holds: array(object(pull.labels).nodes)
				.map(({ name }) => ({ label: string(name) }))
				.filter(({ label }) => isHoldLabel(label)),
			body,
			afkUnsure: afkUnsure(body),
			reviewDecision: decisionOf(pull),
			...read,
		},
		"queue_tick",
	).blockers;
}

/**
 * Whether another session holds the PR with a hold label, such as `/quest-iterate`'s `quest:active`, or its description
 * holds an unsettled `AFK (unsure)` decision for `/quest-back`.
 */
export const isHeld = (pull: ObjectValue): boolean =>
	pickBlockers(pull).some(({ code }) => code === "held" || code === "afk_unsure");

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

/** The branch promoting `[repo] merge` into `[repo] stable`, which only its refresh job writes. */
export const PROMOTION = "quest-sync/main-to-stable";
/** The branch syncing `[repo] stable` back into `[repo] merge`. */
export const BACK_SYNC = "quest-sync/stable-to-main";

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
}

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
				autoMergeRequest { enabledAt commitBody }
				commits(last: 1) { nodes { commit { oid statusCheckRollup { contexts(first: 100) { ${CONTEXTS} } } } } }
			}
		}
	}
}`;

/** The pages of a commit's checks after the first. */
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

/** Whether a base with `rules` requires a PR's review threads resolved. */
export const resolvesThreads = (rules: ObjectValue[]): boolean =>
	rules.some(
		(rule) =>
			rule.type === "pull_request" &&
			rule.parameters != null &&
			object(rule.parameters).required_review_thread_resolution === true,
	);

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
export type CandidateCheck =
	| { name: string; source: "unique" }
	| { name: string; source: "pinned"; app: number | null };

/** Format a candidate-only declaration as `name` or `name (from app <id|any>)`. */
function formatCandidateCheck(check: CandidateCheck): string {
	if (check.source === "unique") return check.name;
	return `${check.name} (from app ${check.app === null ? "any" : check.app})`;
}

/**
 * Parse a `--candidate-check` value: `<context>`, `<context> (from app <id>)`, or `<context> (from app any)`.
 * Rejects empty names, `quest land`, and invalid app specifiers.
 */
export function parseCandidateCheck(value: string): CandidateCheck {
	const match = /^(.*) \(from app ([^)]*)\)$/.exec(value);
	if (match) {
		const name = match[1]!;
		const appText = match[2]!;
		if (name.trim() === "") throw new Error("candidate-check must name a check context");
		if (name === LAND_CHECK) throw new Error(`candidate-check cannot name ${LAND_CHECK}`);
		if (appText === "any") return { name, source: "pinned", app: null };
		const id = Number(appText);
		if (!/^[1-9]\d*$/.test(appText) || !Number.isSafeInteger(id))
			throw new Error(`candidate-check app must be a positive safe integer or "any", got "${appText}"`);
		return { name, source: "pinned", app: id };
	}
	if (value.trim() === "") throw new Error("candidate-check must name a check context");
	if (value === LAND_CHECK) throw new Error(`candidate-check cannot name ${LAND_CHECK}`);
	return { name: value, source: "unique" };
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
		const label = formatCandidateCheck(item);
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
	/** What PR `number`'s `head` carries from a pick the watcher replaced. */
	carried?: (number: number, head: string) => Carried | undefined;
	/**
	 * Required check contexts on the watched base explicitly classified as candidate-only for own-queue pick
	 * admission: omitted from PR-head checks while staying strictly required on the candidate tip.
	 */
	candidateChecks?: readonly CandidateCheck[];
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
	const { carried, candidateChecks } = options;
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
	if (!needs.checks.some((check) => check.name === LAND_CHECK)) {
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
	const resolution = resolvesThreads(needs.rules);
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
		const entry: Entry = {
			id: string(node.id),
			number: Number(node.number),
			url: string(node.url),
			title: string(node.title),
			enabledAt: string(request.enabledAt),
			head,
			approved: approved ?? head,
			maintainerCanModify: node.maintainerCanModify === true,
			repository: node.headRepository === null ? null : string(object(node.headRepository).nameWithOwner),
			branch: string(node.headRefName),
		};
		const signals = held.get(entry.number)?.head === head ? held.get(entry.number)!.signals : [];
		const { blockers } = evaluatePr({ reviewDecision: decisionOf(node), signals }, "queue_tick");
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
		} else {
			let unmet: { failing: string[]; pending: string[] } = { failing: [], pending: [] };
			if (required.checks.length > 0 || required.workflows.length > 0) {
				// The queue's first page holds the head's checks, unless the head moved from the pin since.
				const commit = object(object(array(object(node.commits).nodes)[0]).commit);
				const rollup = commit.oid === approved ? commit.statusCheckRollup : undefined;
				const found = await contexts(github, repository, approved, rollup);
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
): Promise<{ failing: string[]; pending: string[]; reported: boolean }> {
	const current = (await currentChecks(github, repository, sha, await contexts(github, repository, sha))).checks;
	const reported = current.some((context) => {
		const name = classifyCheck(context).check.name;
		return required.some((need) => need.name === name && (need.app === null || appOf(context) === need.app));
	});
	return { ...checks(current, { checks: required, workflows: [] }, [], current, true), reported };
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
		const jobs = latest.filter((context) => reported(context).workflow === key);
		const suites = new Set(
			all
				.filter((context) => reported(context).workflow === key && context.checkSuite != null)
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
		let reported = false;
		// The conclusion that alone failed a check passing everywhere else, to name it in the reason.
		let unsuccessful: string | undefined;
		let failed = false;
		for (const context of latest) {
			const { check, outcome: classified } = classifyCheck(context);
			let outcome = classified;
			if (check.name !== need.name || (need.app !== null && appOf(context) !== need.app)) continue;
			if (classified === "failing") failed = true;
			if (strict && outcome === "passed" && context.__typename === "CheckRun") {
				const conclusion = String(context.conclusion).toUpperCase();
				if (conclusion !== "SUCCESS") {
					outcome = "failing";
					unsuccessful = conclusion.toLowerCase();
				}
			}
			// A name reported by more than one app, or as both a run and a status, counts only once every report passes.
			if (!reported || result === "passed") result = outcome;
			reported = true;
		}
		const name = need.app === null ? need.name : `${need.name} (from app ${need.app})`;
		if (result === "failing") failing.push(unsuccessful && !failed ? `${name} (${unsuccessful}, not success)` : name);
		else if (result === "pending") pending.push(name);
	}
	return { failing: failing.sort(), pending: pending.sort() };
}

/**
 * Finish a clean merge of `head` into `HEAD`, staged in the index, by dropping each list entry
 * that links to a quest `HEAD` finished since `head` branched, as `quest rm` drops links to a
 * quest it deletes. The PR wrote that link while the quest was open, so the base finishing it
 * leaves the link dangling through no fault of the PR, and `quest check` would reject it.
 * Deletion since the merge base tells a finished quest from a mistyped link, and a quest the base
 * moved is a rename, not a deletion. Any other link to a finished quest becomes its plain text. Given `removed`, it then
 * deletes each grouping epic README the merge left with no child, as {@link emptiedEpics} picks them, and the links
 * to them likewise. Returns the documents it edited and the READMEs it deleted.
 */
function prune(dir: string, finished: Set<string> | null, removed: readonly string[]): Pruned {
	// Batches need only the base's deletions. For a dropped pick, apply the complete
	// check --fix to the staged blobs, never following a link in the PR checkout.
	if (finished?.size === 0 && !removed.length) return { pruned: [], emptied: [] };
	let tree: ReturnType<typeof committedSources>;
	try {
		tree = committedSources(dir, git(dir, ["write-tree"]), null, "paths");
	} catch (error) {
		if (unanswered(error)) throw error;
		// A tree `quest check` cannot read is its finding to report, not this edit's.
		return { pruned: [], emptied: [] };
	}
	// Membership needs every README. Link cleanup must never infer a linked milestone
	// is finished from its empty placeholder, but linked children still count as work.
	const sources = tree.sources.filter(({ mode, path }) => mode !== "120000" || !permanent(path));
	const modes = new Map(sources.map((source) => [source.path, source.mode]));
	const texts = finished
		? remove(sources, (path) => finished.has(path) && !tree.exists(path))
		: fixEdits(dir, sources, tree.exists);
	// Dropping finished links may have dropped an epic's last `Required` entry, so the edited texts are judged, but a
	// heading `--fix` promoted was malformed as staged, which keeps its README for `quest check` as the batch path does.
	const emptied = new Set<string>();
	const parseCache = new Map<string, { text: string; doc: import("@kixel-ai/quest-core/doc").Doc }>();
	if (removed.length) {
		// Dropping the links to a removed epic may drop another emptied epic's last `Required` entry, so each round
		// judges what the last left until none empties; every round removes a README, so it ends.
		for (;;) {
			const staged = tree.sources.filter((source) => !emptied.has(source.path));
			const next = emptiedEpics(staged, texts, [...removed, ...emptied], tree.exists, parseCache);
			if (next.size === 0) break;
			const current = sources
				.filter((source) => !emptied.has(source.path))
				.map(({ path, text }) => ({ path, text: texts.get(path) ?? text }));
			for (const path of next) {
				emptied.add(path);
				texts.delete(path);
			}
			for (const [path, text] of remove(current, (path) => next.has(path))) texts.set(path, text);
		}
	}
	for (const path of emptied) git(dir, ["update-index", "--force-remove", "--", path]);
	for (const [path, text] of texts) {
		const oid = git(dir, ["hash-object", "-w", "--no-filters", "--stdin"], { input: text });
		git(dir, ["update-index", "--cacheinfo", `${modes.get(path)},${oid},${path}`]);
	}
	return { pruned: [...texts.keys()], emptied: [...emptied].sort() };
}

/** What {@link prune} changed: the documents it edited, then the emptied epic READMEs it deleted. */
interface Pruned {
	pruned: string[];
	emptied: string[];
}

/** The quests the staged merge removes from `HEAD`, a quest moved elsewhere included, since it leaves its epic too. */
function removedQuests(dir: string): string[] {
	return git(dir, ["diff", "--cached", "--no-renames", "--diff-filter=D", "--name-only", "-z", "HEAD", "--", "quest"])
		.split("\0")
		.filter(isQuest);
}

/** Whether merges onto the base commit `commit` prune emptied epics: unless its `[land] prune_empty_epics` is false. */
function prunesEmptyEpics(root: string, commit: string): boolean {
	const shown = tryGit(root, ["show", `${commit}:${MANIFEST_FILE}`]);
	if (shown.status !== 0) return true;
	// The queue build's own `quest check` reports an invalid manifest; failing here would stall every pick on it. It
	// may hold an opt-out that cannot be read, so it prunes nothing.
	const parsed = loadQuestManifest(commitReader((args) => git(root, args), commit));
	return parsed.ok && parsed.manifest.land.pruneEmptyEpics;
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

function finishedQuests(dir: string, head: string): Set<string> {
	// `head...HEAD` diffs from their merge base.
	return new Set(
		git(dir, [
			"diff",
			"--no-ext-diff",
			"--find-renames",
			"--diff-filter=D",
			"--name-only",
			"-z",
			`${head}...HEAD`,
			"--",
			"quest",
		])
			.split("\0")
			.filter(isQuest),
	);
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
		this.epics = prunesEmptyEpics(root, start);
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
		const pruned = prune(
			this.dir,
			recovery ? null : new Set([...finishedQuests(this.dir, head), ...settledDeleted]),
			this.epics ? removedQuests(this.dir) : [],
		);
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
			...(merged.pruned.length ? [`Apply quest check --fix to ${merged.pruned.join(", ")}.`] : []),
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

/**
 * Remove `ejection` from the queue: disable its auto-merge and comment with the
 * reason. A PR whose auto-merge was enabled again since the queue was read is a
 * new entry and is left alone. Returns whether it ejected.
 */
export async function eject(github: GitHub, plan: Plan, ejection: Ejection): Promise<boolean> {
	const data = await github.graphql(
		"query($id: ID!) { node(id: $id) { ... on PullRequest { state autoMergeRequest { enabledAt } } } }",
		{ id: ejection.id },
	);
	const pull = object(data.node);
	if (pull.state !== "OPEN") return false;
	const request = pull.autoMergeRequest === null ? null : object(pull.autoMergeRequest);
	if (request !== null && string(request.enabledAt) !== ejection.enabledAt) return false;
	if (request !== null) {
		await github.graphql(
			"mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }",
			{ id: ejection.id },
		);
	}
	const [owner, repo] = plan.repository.split("/");
	const issue = `${repositoryPath({ owner, repo })}/issues/${ejection.number}`;
	await github.request(`${issue}/comments`, {
		body: {
			body: `quest land removed this pull request from the queue: ${ejection.detail}.\n\n<!-- quest land: ${ejection.reason} -->`,
		},
	});
	return true;
}

/** The repository from which approved heads and the base are fetched. */
export function baseRemote(plan: Pick<Plan, "repository">): string {
	return `https://github.com/${plan.repository}.git`;
}
