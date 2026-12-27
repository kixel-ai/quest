// Which checks block a PR, and where a required one runs.

import type { Status } from "@kixel-ai/quest-core/forge";
import { QUEUE_CHECK, REVIEW_CONTEXT } from "@kixel-ai/quest-core/pr-policy";
import { ACTIONS_APP, isWorkflowKey, parseCheckSpec } from "@kixel-ai/quest-github/checks";
import { object } from "@kixel-ai/quest-github/client";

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
	if (branches !== undefined && !branches.some((glob) => new Bun.Glob(glob).match(branch))) return "never";
	// A push limited to tags runs on no branch.
	if ("tags" in filters && branches === undefined && !("branches-ignore" in filters)) return "never";
	const types = filters.types === undefined ? undefined : [filters.types].flat();
	const conditional = ["paths", "paths-ignore", "branches-ignore"].some((name) => name in filters);
	return conditional || (types !== undefined && !types.includes("synchronize")) ? "maybe" : "always";
}

/**
 * Where a required check no head has reported yet runs, by the base's workflow triggers: on a `pull` request's head, only
 * on a `queue` candidate, or `unknown` when they do not say.
 */
export function reporter(
	check: string,
	workflows: readonly string[],
	{ base, branch }: { base: string; branch: string },
): "pull" | "queue" | "unknown" {
	// A required workflow, named by its repository and path, runs on the PR itself.
	if (isWorkflowKey(check)) return "pull";
	const spec = parseCheckSpec(check);
	if (spec.source === "pinned" && spec.app !== null && spec.app !== ACTIONS_APP) return "unknown";
	const name = spec.name;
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
			event.startsWith("pull_request")
				? triggers(filter, base)
				: event === "push"
					? triggers(filter, branch)
					: ("never" as const),
		);
		const onPull = runs.find((each) => each === "always") ?? runs.find((each) => each === "maybe");
		const onQueue =
			"merge_group" in on ||
			("push" in on && filtered(on.push).branches?.every((glob) => glob.startsWith("quest-queue/")) === true);
		if (!onPull && !onQueue) continue;
		for (const [id, job] of jobs) {
			const called = typeof job.name === "string" ? job.name : id;
			// A matrix job reports as `name (values)`, and one calling a workflow as `name / inner job`.
			const reports = [name, name.split(" / ")[0]!].some((each) => each === called || each.startsWith(`${called} (`));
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
