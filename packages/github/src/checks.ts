// How a head's `statusCheckRollup` contexts are judged.
// GitHub lists every check run on a head, including those a newer run of the same check replaced,
// and its rollup `state` counts them all; mergeability counts only each check's latest run.

import type { Check, Repository } from "@kixel-ai/quest-core/forge";
import {
	array,
	ChangedWhileReading,
	type GitHubReader,
	link,
	type ObjectValue,
	object,
	type RequiredCheck,
	type Requirements,
	string,
	workflowKey,
} from "./client";

export type RollupContext = ObjectValue;

/** GitHub Actions posts every workflow check under this app. */
export const ACTIONS_APP = 15368;

/** Shared rollup fields. Pass a pull-request number when GitHub should annotate each context as required. */
export function ROLLUP_CONTEXT_FIELDS(number?: string | number): string {
	const required = number === undefined ? "" : `isRequired(pullRequestNumber: ${number})`;
	return `pageInfo { hasNextPage endCursor }
		nodes {
			__typename
			... on CheckRun {
				databaseId name status conclusion completedAt detailsUrl ${required}
				checkSuite { databaseId status app { databaseId } workflowRun { file { path repositoryName } } }
			}
			... on StatusContext { context state description createdAt targetUrl ${required} }
		}`;
}

/** Other connections can travel alongside the rollup on each page. Never return a partial list. */
export async function readCheckContexts(read: (after: string | null) => Promise<unknown>): Promise<RollupContext[]> {
	const found: RollupContext[] = [];
	const cursors = new Set<string>();
	let after: string | null = null;
	for (;;) {
		const rollup = await read(after);
		if (rollup === null) {
			if (after !== null) throw new ChangedWhileReading("the check rollup disappeared while reading its pages");
			return found;
		}
		const page = object(object(rollup).contexts);
		found.push(...array(page.nodes));
		const info = object(page.pageInfo);
		if (info.hasNextPage === false) return found;
		after = string(info.endCursor);
		if (cursors.has(after)) throw new Error("repeated check rollup cursor");
		cursors.add(after);
	}
}

const COMMIT_CONTEXTS = `query($owner: String!, $name: String!, $oid: GitObjectID!, $after: String) {
	repository(owner: $owner, name: $name) {
		object(oid: $oid) { ... on Commit { statusCheckRollup { contexts(first: 100, after: $after) { ${ROLLUP_CONTEXT_FIELDS()} } } } }
	}
}`;

/** Read by immutable SHA, reusing the first rollup when a batch already fetched it. */
export function commitCheckContexts(
	github: Pick<GitHubReader, "graphql">,
	repository: Repository,
	head: string,
	first?: unknown,
): Promise<RollupContext[]> {
	return readCheckContexts(async (after) => {
		if (after === null && first !== undefined) return first;
		const data = await github.graphql(COMMIT_CONTEXTS, {
			owner: repository.owner,
			name: repository.repo,
			oid: head,
			after,
		});
		const target = object(data.repository).object;
		if (target === null) throw new Error(`commit ${head} is missing`);
		return object(target).statusCheckRollup;
	});
}

/** An unqualified name, an explicit any-source requirement, or a specific app. */
export type CheckSpec = { name: string; source: "unique" } | ({ source: "pinned" } & RequiredCheck);

/** Status leaves any-source names bare. A pinned candidate must keep the explicit "any". */
export function formatCheckSpec(check: CheckSpec | RequiredCheck): string {
	if (!("app" in check) || (check.app === null && !("source" in check))) return check.name;
	return `${check.name} (from app ${check.app ?? "any"})`;
}

/** Candidate declarations have strict syntax, while GitHub names may contain arbitrary parenthesized text. */
export function parseCheckSpec(value: string, mode: "status" | "candidate-check" = "status"): CheckSpec {
	const match = /^(.*) \(from app ([^)]*)\)$/.exec(value);
	const name = match?.[1] ?? value;
	if (mode === "candidate-check" && !name.trim()) throw new Error("candidate-check must name a check context");
	if (match) {
		const text = match[2]!;
		if (text === "any" && mode === "candidate-check") return { name, source: "pinned", app: null };
		const app = Number(text);
		if (/^[1-9]\d*$/.test(text) && Number.isSafeInteger(app)) return { name, source: "pinned", app };
		if (mode === "candidate-check")
			throw new Error(`candidate-check app must be a positive safe integer or "any", got "${text}"`);
	}
	return { name: value, source: "unique" };
}

export function isWorkflowKey(value: string): boolean {
	return /^[^\s:]+\/[^\s:]+:.+\.ya?ml$/.test(value);
}

export type Needs = Pick<Requirements, "checks" | "workflows">;

/** A reported check and the workflow whose jobs must all pass. */
export interface Reported extends RequiredCheck {
	workflow?: string;
}

export function reported(context: RollupContext): Reported {
	const file = workflowOf(context);
	return {
		name: string(context.__typename === "CheckRun" ? context.name : context.context),
		app: appOf(context),
		...(file ? { workflow: workflowKey(string(file[0]), string(file[1])) } : {}),
	};
}

/** A workflow matches by repository and path. A named check may require a particular app. */
export function matchesRequirement(entry: Reported, need: RequiredCheck | string): boolean {
	return typeof need === "string"
		? entry.workflow === need
		: entry.name === need.name && (need.app === null || entry.app === need.app);
}

/** When available, GitHub judges named checks. Required workflows also count every job in the file. */
export function requiredContext(entry: Reported, needs: Needs, isRequired?: boolean): boolean {
	return (
		isRequired === true ||
		needs.checks.some((need) => matchesRequirement(entry, need)) ||
		needs.workflows.some((key) => matchesRequirement(entry, key))
	);
}

/** Requirements with no report on this head, in the order shown by PR status. */
export function unreported(found: Reported[], needs: Needs): string[] {
	const missing = (need: RequiredCheck | string) => !found.some((entry) => matchesRequirement(entry, need));
	return [...needs.checks.filter(missing).map(formatCheckSpec), ...needs.workflows.filter(missing)];
}

/** Every GitHub Actions workflow run on `head`. Reading them needs Actions read access. */
async function workflowRuns(github: GitHubReader, repository: Repository, head: string): Promise<WorkflowRun[]> {
	const runs: WorkflowRun[] = [];
	let path: string | undefined =
		`/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.repo)}/actions/runs?head_sha=${head}&per_page=100`;
	while (path) {
		const response: Response = await github.request(path);
		for (const row of array(object(await response.json(), "actions/runs").workflow_runs, "actions/runs workflow_runs"))
			runs.push({
				...row,
				id: Number(row.id),
				workflow_id: Number(row.workflow_id),
				check_suite_id: Number(row.check_suite_id),
				// A run not yet started, such as one awaiting approval, has no start time, so its creation stands in.
				run_started_at: string(row.run_started_at ?? row.created_at, "workflow run start time"),
			});
		path = link(response, "next");
	}
	return runs;
}

/**
 * Each check's latest report on `head` that still counts, as {@link currentContexts} judges it, and the
 * head's workflow runs when they were read: only when a latest report is a cancelled check run, the only
 * report they can drop.
 */
export async function currentChecks<T extends RollupContext>(
	github: GitHubReader,
	repository: Repository,
	head: string,
	contexts: T[],
): Promise<{ checks: T[]; runs?: WorkflowRun[] }> {
	const latest = latestContexts(contexts);
	if (!latest.some(cancelled)) return { checks: latest };
	const runs = await workflowRuns(github, repository, head);
	return { checks: currentContexts(contexts, runs), runs };
}

/** Completed check-run conclusions that do not fail; anything else completed fails. */
const PASSING = ["SUCCESS", "NEUTRAL", "SKIPPED"];

/** The GitHub App behind a check run; a commit status has none. */
export function appOf(context: RollupContext): number | null {
	if (context.__typename !== "CheckRun") return null;
	const app = (context.checkSuite as { app?: { databaseId?: unknown } | null } | null | undefined)?.app;
	return app?.databaseId == null ? null : Number(app.databaseId);
}

/** The repository and path of the workflow file a check run's job runs in, when the query asked for them. */
function workflowOf(context: RollupContext): [unknown, unknown] | null {
	const suite = context.checkSuite as
		| { workflowRun?: { file?: { repositoryName?: unknown; path?: unknown } | null } | null }
		| null
		| undefined;
	const file = suite?.workflowRun?.file;
	return file ? [file.repositoryName ?? null, file.path ?? null] : null;
}

/**
 * Each check's latest report on the head, in rollup order. A check run is keyed by its app and name,
 * as a required check is, and by the workflow file a GitHub Actions job runs in, so a required workflow's
 * job never loses to another workflow's same-named job; and the latest is the one created last: the highest `databaseId`. A commit
 * status is keyed by its context, and the latest is the newest `createdAt`, or on a tie the one listed
 * later. A check run and a status with the same name stay apart, since GitHub requires both.
 * Queries must ask for a check run's `databaseId name checkSuite { app { databaseId } workflowRun { file { path repositoryName } } }` and a
 * status's `context createdAt`.
 */
export function latestContexts<T extends RollupContext>(contexts: T[]): T[] {
	const key = (context: T) =>
		context.__typename === "CheckRun"
			? JSON.stringify(["run", appOf(context), context.name, workflowOf(context)])
			: JSON.stringify(["status", context.context]);
	const newer = (context: T, seen: T) =>
		context.__typename === "CheckRun"
			? Number(context.databaseId) > Number(seen.databaseId)
			: String(context.createdAt ?? "") >= String(seen.createdAt ?? "");
	const latest = new Map<string, T>();
	for (const context of contexts) {
		const seen = latest.get(key(context));
		if (seen === undefined || newer(context, seen)) latest.set(key(context), context);
	}
	return contexts.filter((context) => latest.get(key(context)) === context);
}

/** A GitHub Actions workflow run on a head, as `GET /actions/runs` lists it. */
export interface WorkflowRun {
	id: number;
	workflow_id: number;
	check_suite_id: number;
	/** When its latest attempt started, so a rerun is newer than runs that started before it. */
	run_started_at: string;
	[field: string]: unknown;
}

/** Whether `run` started after `other`: by its latest attempt's start, then by ID on a tie. */
function newerRun(run: WorkflowRun, other: WorkflowRun): boolean {
	const started = Date.parse(run.run_started_at) - Date.parse(other.run_started_at);
	if (Number.isNaN(started)) throw new Error(`workflow run ${run.id} or ${other.id} has no valid start time`);
	return started === 0 ? run.id > other.id : started > 0;
}

/** Whether a newer run of `run`'s workflow exists among `runs`, from any event. */
function replacedRun(run: WorkflowRun, runs: WorkflowRun[]): boolean {
	return runs.some((other) => other.workflow_id === run.workflow_id && newerRun(other, run));
}

/** Whether a context is a check run that reported cancelled, the only result a replaced run's check drops. */
export function cancelled(context: RollupContext): boolean {
	return context.__typename === "CheckRun" && String(context.conclusion).toUpperCase() === "CANCELLED";
}

/**
 * Each check's latest report that still counts: a check that reported cancelled drops once a newer run of
 * its workflow exists on the head, leaving the check unreported rather than reviving an older report, as when `cancel-in-progress` cancels a run for a newer one, which may
 * never report the cancelled run's names, such as a matrix job's unexpanded name. Any other result keeps
 * counting, as does a cancelled run nothing replaced. A rerun reports anew in its run's check suite, so
 * the rollup holds only its latest attempt. Queries must also ask for a check run's `conclusion` and
 * `checkSuite { databaseId }`; `runs` are the head's workflow runs, needed only when a latest context is
 * {@link cancelled}.
 */
export function currentContexts<T extends RollupContext>(contexts: T[], runs: WorkflowRun[]): T[] {
	const replaced = new Set(runs.filter((run) => replacedRun(run, runs)).map((run) => run.check_suite_id));
	const suite = (context: T) => Number((context.checkSuite as { databaseId?: unknown } | null | undefined)?.databaseId);
	return latestContexts(contexts).filter((context) => !(cancelled(context) && replaced.has(suite(context))));
}

/** Whether GitHub has supplied enough terminal signals to treat a check run as completed. */
function completedCheckRun(context: RollupContext): boolean {
	if (context.__typename !== "CheckRun") return false;
	if (context.status === "COMPLETED") return true;
	const suite = context.checkSuite as { status?: unknown } | null | undefined;
	return (
		typeof context.conclusion === "string" &&
		context.conclusion !== "" &&
		typeof context.completedAt === "string" &&
		context.completedAt !== "" &&
		suite?.status === "COMPLETED"
	);
}

/**
 * Workflow file paths (e.g. `.github/workflows/ci.yml`) that have reported at least one check run on this head
 * from `repository` (or any repository when omitted).
 */
export function reportedWorkflowPaths(contexts: readonly RollupContext[], repository?: Repository): Set<string> {
	const paths = new Set<string>();
	const expectedRepo = repository ? `${repository.owner}/${repository.repo}`.toLowerCase() : null;
	for (const context of contexts) {
		if (context.__typename !== "CheckRun") continue;
		const file = workflowOf(context);
		if (!file || typeof file[1] !== "string" || file[1] === "") continue;
		if (
			expectedRepo !== null &&
			typeof file[0] === "string" &&
			file[0] !== "" &&
			file[0].toLowerCase() !== expectedRepo
		)
			continue;
		paths.add(file[1]);
	}
	return paths;
}

/**
 * Synthetic pending checks for GitHub Actions workflow runs that are still in progress even when no individual
 * CheckRun is currently pending (for example, between dependent jobs of a workflow or during a replacement run
 * after a cancellation).
 */
export function unfinishedWorkflowChecks(
	current: readonly RollupContext[],
	runs: readonly WorkflowRun[] | undefined,
	needs: Needs,
	repository?: Repository,
): Check[] {
	const pendingSuites = new Set<number>();
	const pendingNames = new Set<string>();
	for (const context of current) {
		if (context.__typename !== "CheckRun") continue;
		if (contextOutcome(context) !== "pending") continue;
		const suiteId = (context.checkSuite as { databaseId?: unknown } | null | undefined)?.databaseId;
		if (typeof suiteId === "number") pendingSuites.add(suiteId);
		if (typeof context.name === "string") pendingNames.add(context.name);
	}
	const extra: Check[] = [];
	const seenSuites = new Set<number>();
	for (const context of current) {
		if (context.__typename !== "CheckRun") continue;
		const suite = context.checkSuite as
			| {
					databaseId?: unknown;
					status?: unknown;
					workflowRun?: { file?: { path?: unknown; repositoryName?: unknown } | null } | null;
			  }
			| null
			| undefined;
		if (!suite?.workflowRun || typeof suite.status !== "string" || suite.status === "COMPLETED") continue;
		const suiteId = typeof suite.databaseId === "number" ? suite.databaseId : undefined;
		if (suiteId !== undefined && (pendingSuites.has(suiteId) || seenSuites.has(suiteId))) continue;
		if (suiteId !== undefined) seenSuites.add(suiteId);
		const path = typeof suite.workflowRun.file?.path === "string" ? suite.workflowRun.file.path : null;
		const name = path ?? String(context.name ?? "workflow");
		const entry = reported(context);
		// Only mark an unfinished workflow required when the workflow file itself is required, never by inheriting a
		// completed required job's flag (otherwise a mixed workflow with a downstream optional job could merge early).
		const required = entry.workflow !== undefined && needs.workflows.includes(entry.workflow);
		extra.push({
			name,
			required,
			result: suite.status.toLowerCase(),
			url: typeof context.detailsUrl === "string" ? context.detailsUrl : null,
		});
	}
	const repoName = repository ? `${repository.owner}/${repository.repo}` : null;
	for (const run of runs ?? []) {
		if (typeof run.status !== "string" || run.status === "" || run.status.toLowerCase() === "completed") continue;
		if (pendingSuites.has(run.check_suite_id) || seenSuites.has(run.check_suite_id)) continue;
		seenSuites.add(run.check_suite_id);
		const name = typeof run.name === "string" && run.name !== "" ? run.name : `workflow #${run.workflow_id}`;
		if (pendingNames.has(name)) continue;
		const required =
			typeof run.path === "string" && repoName !== null && needs.workflows.includes(workflowKey(repoName, run.path));
		extra.push({
			name,
			required,
			result: String(run.status).toLowerCase(),
			url: typeof run.html_url === "string" ? run.html_url : null,
		});
	}
	return extra;
}

/** Whether a context passed, failed, or is still pending. Neutral and skipped check runs pass. */
export function contextOutcome(context: RollupContext): "passed" | "failing" | "pending" {
	if (context.__typename === "CheckRun") {
		if (!completedCheckRun(context)) return "pending";
		return PASSING.includes(String(context.conclusion).toUpperCase()) ? "passed" : "failing";
	}
	const state = String(context.state).toUpperCase();
	if (state === "PENDING" || state === "EXPECTED") return "pending";
	return state === "SUCCESS" ? "passed" : "failing";
}

/** The state of a head's current contexts, from {@link currentContexts}: any failing fails, else any pending is pending. */
export function checksState(current: RollupContext[]): "SUCCESS" | "FAILURE" | "PENDING" {
	const outcomes = current.map(contextOutcome);
	if (outcomes.includes("failing")) return "FAILURE";
	return outcomes.includes("pending") ? "PENDING" : "SUCCESS";
}
