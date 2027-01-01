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

/** An event's filters, and the branches it names, if any. */
function filtered(filter: unknown): { filters: Record<string, unknown>; branches: string[] | undefined } {
	const filters = object(filter ?? {});
	return { filters, branches: filters.branches === undefined ? undefined : [filters.branches].flat().map(String) };
}

/** Whether an event with `filter` runs for `branch`; `maybe` when that turns on the paths changed or on what was done. */
function triggers(filter: unknown, branch: string): "always" | "maybe" | "never" {
	const { filters, branches } = filtered(filter);
	if (branches !== undefined) {
		// GitHub evaluates include, exclude and re-include patterns in order.
		let included = false;
		for (const pattern of branches) {
			const exclude = pattern.startsWith("!");
			if (new Bun.Glob(exclude ? pattern.slice(1) : pattern).match(branch)) included = !exclude;
		}
		if (!included) return "never";
	}
	const ignore = filters["branches-ignore"];
	if (ignore !== undefined && [ignore].flat().some((glob) => new Bun.Glob(String(glob)).match(branch))) return "never";
	// A push limited to tags runs on no branch.
	if ("tags" in filters && branches === undefined && !("branches-ignore" in filters)) return "never";
	const types = filters.types === undefined ? undefined : [filters.types].flat();
	const conditional = ["paths", "paths-ignore"].some((name) => name in filters);
	return conditional || (types !== undefined && !types.includes("synchronize")) ? "maybe" : "always";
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
	{ base, branch, fork = false }: { base: string; branch: string; fork?: boolean },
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
		let on: Record<string, unknown>;
		let jobs: [string, Record<string, unknown>][];
		try {
			const parsed = object(Bun.YAML.parse(text));
			on =
				typeof parsed.on === "string"
					? { [parsed.on]: null }
					: Array.isArray(parsed.on)
						? Object.fromEntries(parsed.on.map((event) => [String(event), null]))
						: object(parsed.on);
			jobs = Object.entries(object(parsed.jobs)).map(([id, job]) => [id, object(job)]);
		} catch {
			unknown = true;
			continue;
		}
		// A PR event's branches name its base, and a push's the branch pushed.
		const runs = Object.entries(on).map(([event, filter]) =>
			event === "pull_request" || event === "pull_request_target"
				? triggers(filter, base)
				: event === "push" && !fork
					? triggers(filter, branch)
					: ("never" as const),
		);
		const onPull = runs.find((each) => each === "always") ?? runs.find((each) => each === "maybe");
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
