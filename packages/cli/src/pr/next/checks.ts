// Which checks block a PR, and where a required one runs.

import type { Status } from "@kixel-ai/quest-core/forge";
import { QUEUE_CHECK, REVIEW_CONTEXT } from "@kixel-ai/quest-core/pr-policy";
import { ACTIONS_APP, isWorkflowKey, parseCheckSpec } from "@kixel-ai/quest-github/checks";
import { object } from "@kixel-ai/quest-github/client";
import { LAND_CHECK } from "@kixel-ai/quest-github/land";

/** The parts of the `Bun` global used here; Bun's own types clash with Node's. */
declare const Bun: {
	YAML: { parse(text: string): unknown };
	Glob: new (pattern: string) => { match(path: string): boolean };
};

/**
 * Convert a GitHub Actions filter pattern (`*`, `**`, and literals) to a RegExp, or null for exotic operators
 * (`?`, `+`, `[...]`, `{...}`, `\`) whose semantics differ across engines and should stay undecidable (`maybe`).
 */
function filterRegex(pattern: string): RegExp | null {
	if (/[?+[\]{}\\]/.test(pattern)) return null;
	let regex = "^";
	for (let i = 0; i < pattern.length; ) {
		if (pattern.startsWith("/**/", i)) {
			regex += "(?:/|/.*/)";
			i += 4;
		} else if (i === 0 && pattern.startsWith("**/")) {
			regex += "(?:.*/)?";
			i += 3;
		} else if (pattern.startsWith("**", i)) {
			regex += ".*";
			i += 2;
		} else if (pattern[i] === "*") {
			regex += "[^/]*";
			i += 1;
		} else {
			regex += pattern[i]!.replace(/[.$^()|]/g, "\\$&");
			i += 1;
		}
	}
	return new RegExp(`${regex}$`);
}

/**
 * Evaluate an ordered GitHub Actions include/exclude/re-include pattern list against `value`.
 * Returns `null` when any pattern uses syntax this matcher leaves undecidable.
 */
function matchesFilter(value: string, patterns: readonly string[]): boolean | null {
	let matched = false;
	for (const pattern of patterns) {
		const exclude = pattern.startsWith("!");
		const regex = filterRegex(exclude ? pattern.slice(1) : pattern);
		if (regex === null) return null;
		if (regex.test(value)) matched = !exclude;
	}
	return matched;
}

/** Match a branch against an ordered include/exclude list, falling back to `Bun.Glob` when needed. */
function matchesBranches(branch: string, patterns: readonly string[]): boolean {
	const exact = matchesFilter(branch, patterns);
	if (exact !== null) return exact;
	let included = false;
	for (const pattern of patterns) {
		const exclude = pattern.startsWith("!");
		if (new Bun.Glob(exclude ? pattern.slice(1) : pattern).match(branch)) included = !exclude;
	}
	return included;
}

/** Match PR changed `files` against `paths` or `paths-ignore`, returning `maybe` when undecidable. */
function matchesPaths(
	filters: Record<string, unknown>,
	files: readonly string[] | null | undefined,
): "always" | "maybe" | "never" {
	const hasPaths = "paths" in filters && filters.paths !== undefined;
	const hasIgnore = "paths-ignore" in filters && filters["paths-ignore"] !== undefined;
	if (!hasPaths && !hasIgnore) return "always";
	// GitHub rejects workflows specifying both, and without a complete file list we cannot decide.
	if ((hasPaths && hasIgnore) || files == null) return "maybe";
	const patterns = [hasPaths ? filters.paths : filters["paths-ignore"]].flat().map(String);
	if (hasPaths) {
		for (const file of files) {
			const hit = matchesFilter(file, patterns);
			if (hit === null) return "maybe";
			if (hit) return "always";
		}
		return "never";
	}
	// `paths-ignore`: runs iff at least one changed file is NOT ignored.
	for (const file of files) {
		const ignored = matchesFilter(file, patterns);
		if (ignored === null) return "maybe";
		if (!ignored) return "always";
	}
	return "never";
}

/** An event's filters, and the branches it names, if any. */
function filtered(filter: unknown): { filters: Record<string, unknown>; branches: string[] | undefined } {
	const filters = object(filter ?? {});
	return { filters, branches: filters.branches === undefined ? undefined : [filters.branches].flat().map(String) };
}

/** Whether an event with `filter` runs for `branch` (and `files`, when known); `maybe` when undecidable. */
function triggers(filter: unknown, branch: string, files?: readonly string[] | null): "always" | "maybe" | "never" {
	const { filters, branches } = filtered(filter);
	if (branches !== undefined && !matchesBranches(branch, branches)) return "never";
	const ignore = filters["branches-ignore"];
	if (ignore !== undefined && matchesBranches(branch, [ignore].flat().map(String))) return "never";
	// A push limited to tags runs on no branch.
	if (("tags" in filters || "tags-ignore" in filters) && branches === undefined && !("branches-ignore" in filters))
		return "never";
	const types = filters.types === undefined ? undefined : [filters.types].flat().map(String);
	// Without knowing whether the current head arrived via `opened`, `synchronize`, or `ready_for_review`, only a
	// `types` filter covering both `opened` and `synchronize` (GitHub's default) is guaranteed to fire on every PR head.
	if (types !== undefined && (!types.includes("opened") || !types.includes("synchronize"))) return "maybe";
	return matchesPaths(filters, files);
}

/** Parse one workflow YAML into its trigger map and jobs, or null when unreadable. */
function parseWorkflow(
	text: string,
): { on: Record<string, unknown>; jobs: [string, Record<string, unknown>][] } | null {
	try {
		const parsed = object(Bun.YAML.parse(text));
		const on =
			typeof parsed.on === "string"
				? { [parsed.on]: null }
				: Array.isArray(parsed.on)
					? Object.fromEntries(parsed.on.map((event) => [String(event), null]))
					: object(parsed.on);
		const jobs = Object.entries(object(parsed.jobs)).map(
			([id, job]) => [id, object(job)] as [string, Record<string, unknown>],
		);
		return { on, jobs };
	} catch {
		return null;
	}
}

/** Whether a parsed workflow triggers on this PR's events (`pull_request`, `pull_request_target`, or in-base `push`). */
function pullTrigger(
	on: Record<string, unknown>,
	{
		base,
		branch,
		fork = false,
		files,
	}: { base: string; branch: string; fork?: boolean; files?: readonly string[] | null },
): "always" | "maybe" | "never" {
	const runs = Object.entries(on).map(([event, filter]) =>
		event === "pull_request" || event === "pull_request_target"
			? triggers(filter, base, files)
			: event === "push" && !fork
				? // GitHub evaluates `push` path filters against only the latest push's commit range, not the whole PR diff,
					// so path-filtered `push` workflows stay `maybe` (non-blocking) when only the PR diff is known.
					triggers(filter, branch)
				: ("never" as const),
	);
	return runs.find((each) => each === "always") ?? runs.find((each) => each === "maybe") ?? "never";
}

/**
 * The repository-relative paths of base workflows definitely expected to trigger and report checks for this PR's head
 * and changed files. Undecidable (`maybe`) and skipped (`never`) workflows are omitted so docs-only PRs and no-CI
 * repositories never wait forever.
 */
export function expectedPrWorkflows(
	workflows: readonly { path: string; text: string }[],
	pr: { base: string; branch: string; fork?: boolean; files: readonly string[] | null },
): string[] {
	const expected: string[] = [];
	for (const { path, text } of workflows) {
		const workflow = parseWorkflow(text);
		if (workflow === null || workflow.jobs.length === 0) continue;
		if (pullTrigger(workflow.on, pr) === "always") expected.push(path);
	}
	return expected;
}

/**
 * Expected base PR workflow paths that have not reported on this head yet, excluding workflows absent from the PR
 * head's own tree (e.g. added or renamed on base after the PR's last push) and workflows disabled in GitHub Actions.
 */
export function unreportedPrWorkflows(
	workflows: readonly { path: string; text: string }[],
	pr: { base: string; branch: string; fork?: boolean; files: readonly string[] | null },
	seen: {
		reportedPaths?: ReadonlySet<string>;
		headPaths?: ReadonlySet<string>;
		activePaths?: ReadonlySet<string> | null;
	} = {},
): string[] {
	return expectedPrWorkflows(workflows, pr).filter(
		(path) =>
			!seen.reportedPaths?.has(path) &&
			(seen.headPaths === undefined || seen.headPaths.has(path)) &&
			(seen.activePaths == null || seen.activePaths.has(path)),
	);
}

/** Skip one balanced matrix suffix. A reusable workflow's inner job can have its own matrix. */
function reportsCheck(name: string, called: string, reusable: boolean): boolean {
	if (!name.startsWith(called)) return false;
	let suffix = name.slice(called.length);
	if (suffix.startsWith(" (")) {
		let depth = 1;
		let end = 2;
		for (; end < suffix.length && depth > 0; end++) {
			if (suffix[end] === "(") depth++;
			else if (suffix[end] === ")") depth--;
		}
		if (depth > 0 || suffix.startsWith(" ()")) return false;
		suffix = suffix.slice(end);
	}
	// A caller's name can itself contain " / ". Only a reusable call prefixes the inner job.
	return reusable ? /^ \/ .+/.test(suffix) : suffix === "";
}

/**
 * Where a required check no head has reported yet runs, by the base's workflow triggers: on a `pull` request's head, only
 * on a `queue` candidate, or `unknown` when they do not say.
 */
export function reporter(
	check: string,
	workflows: readonly string[],
	{
		base,
		branch,
		fork = false,
		files,
	}: { base: string; branch: string; fork?: boolean; files?: readonly string[] | null },
): "pull" | "queue" | "unknown" {
	// A required workflow, named by its repository and path, runs on the PR itself.
	if (isWorkflowKey(check)) return "pull";
	const spec = parseCheckSpec(check);
	const name = spec.name;
	if (spec.source === "pinned" && spec.app !== null && spec.app !== ACTIONS_APP) return "unknown";
	// quest-land owns these contexts, including when the base pins them to Actions.
	if (name === LAND_CHECK || name === QUEUE_CHECK) return "queue";
	let queue = false;
	let unknown = false;
	for (const text of workflows) {
		const workflow = parseWorkflow(text);
		if (workflow === null) {
			unknown = true;
			continue;
		}
		const { on, jobs } = workflow;
		const pull = pullTrigger(on, { base, branch, fork, files });
		const onPull = pull === "never" ? undefined : pull;
		// A workflow_call alone says nothing about the caller's triggers.
		const { branches } = filtered(on.push);
		const onQueue =
			("merge_group" in on && on.merge_group !== false) ||
			(branches?.some((glob) => glob.startsWith("quest-queue/")) &&
				["candidate", "candidate-b"].some((slot) => triggers(on.push, `quest-queue/${base}/${slot}`) === "always"));
		if (!onPull && !onQueue) continue;
		for (const [id, job] of jobs) {
			const called = typeof job.name === "string" ? job.name : id;
			const reports = reportsCheck(name, called, typeof job.uses === "string");
			if (onPull && (called.includes("${{") || (reports && onPull === "maybe"))) unknown = true;
			else if (reports && onPull) return "pull";
			else if (reports) queue = true;
		}
	}
	return queue && !unknown ? "queue" : "unknown";
}

/** The failed checks an iterate fixes: neither the review's own nor the queue's report. */
export const brokenChecks = (status: Status) =>
	status.checks.failing.filter(({ name }) => name !== REVIEW_CONTEXT && name !== QUEUE_CHECK);
