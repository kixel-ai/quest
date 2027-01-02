// Evaluate branch protection and active rulesets together.
import type { Method, Repository } from "@kixel-ai/quest-core/forge";
import { type GitHubReader, responseRefusal } from "./http";
import { LAND_CHECK } from "./land-markers";
import { API, array, explanation, link, type ObjectValue, object, repositoryPath, string } from "./response";

/** A check a base branch requires. */
export interface RequiredCheck {
	name: string;
	/** The GitHub App whose check run alone satisfies it, or null for any source. */
	app: number | null;
}

/** GitHub repository settings and display names for the supported merge methods. */
export const ALLOWS: Record<Method, string> = {
	merge: "allow_merge_commit",
	squash: "allow_squash_merge",
	rebase: "allow_rebase_merge",
};

export const METHOD_NAMES: Record<Method, string> = {
	merge: "merge commits",
	squash: "squash merges",
	rebase: "rebase merges",
};

/** What a base branch requires, read from branch protection and rulesets. */
export interface Requirements {
	checks: RequiredCheck[];
	/** Workflow files that must pass as a whole, so each of their jobs is required, from {@link workflowKey}. */
	workflows: string[];
	/** Every rule the branch's active rulesets apply: `type`, `parameters`, and the ruleset's source. */
	rules: ObjectValue[];
	/** Whether classic branch protection may be on; its settings beyond required checks need admin rights to read. */
	classic: boolean;
	resolvesThreads: boolean;
	mergeQueue: boolean;
	/** Apps authorized to post the gate's check. Null means any app. */
	landApps: (number | null)[];
	/** Methods permitted by every pull request rule, before repository settings. */
	allowedMergeMethods: Method[];
	/** Highest approval count among the applicable rulesets. */
	requiredApprovals: number;
}

/**
 * Every rule a branch's active rulesets apply. GitHub Free offers no rulesets on a private repository and
 * answers 403 with an upgrade notice, so none apply there; any other refusal fails.
 */
async function branchRules(github: GitHubReader, path: string): Promise<ObjectValue[]> {
	const first = await github.request(path, { allow: [403] });
	if (first.status !== 403) {
		const next = link(first, "next");
		return [...array(await first.json(), new URL(path, API).pathname), ...(next ? await github.all(next) : [])];
	}
	const reason = explanation(await first.text());
	if (reason?.startsWith("Upgrade to GitHub Pro")) return [];
	throw responseRefusal(first, path, reason);
}

/**
 * A workflow file as requirements name it: its repository's `owner/name` and its path, since a ruleset may
 * require a workflow from another repository at the same path as a local one.
 */
export function workflowKey(repository: string, path: string): string {
	return `${repository.toLowerCase()}:${path}`;
}

/** The workflow files `rules` require, each keyed by {@link workflowKey} from its rule's `repository_id`. */
async function requiredWorkflows(github: GitHubReader, rules: ObjectValue[]): Promise<string[]> {
	const names = new Map<number, string>();
	const keys: string[] = [];
	for (const row of rules
		.filter((rule) => rule.type === "workflows")
		.flatMap((rule) =>
			array(object(rule.parameters, "workflows rule parameters").workflows, "workflows rule parameters.workflows"),
		)) {
		const id = Number(row.repository_id);
		if (!names.has(id)) {
			// A repository no token can see is still required; nothing on the head can match its name.
			names.set(id, (await github.repositoryName(id)) ?? `repository ${id}`);
		}
		keys.push(workflowKey(names.get(id)!, string(row.path, "workflows rule path")));
	}
	return [...new Set(keys)];
}

/** What `branch` of `repository` requires, read with read access from branch protection and rulesets. */
export async function requirements(
	github: GitHubReader,
	repository: Repository,
	branch: string,
): Promise<Requirements> {
	const base = repositoryPath(repository);
	const ref = encodeURIComponent(branch);
	const found = object(await (await github.request(`${base}/branches/${ref}`)).json(), `${base}/branches/${ref}`);
	const protection = object(found.protection ?? {}, "branch protection");
	const legacy = object(protection.required_status_checks ?? {}, "protection.required_status_checks");
	const source = (app: unknown) => (typeof app === "number" && app > 0 ? app : null);
	// Classic protection may list only `contexts`, without the newer `checks`.
	const classic: RequiredCheck[] =
		legacy.enforcement_level === "off"
			? []
			: legacy.checks === undefined
				? (Array.isArray(legacy.contexts) ? legacy.contexts : []).map((name) => ({
						name: string(name, "required_status_checks.contexts"),
						app: null,
					}))
				: array(legacy.checks, "required_status_checks.checks").map((row) => ({
						name: string(row.context, "required check context"),
						app: source(row.app_id),
					}));
	const rules = await branchRules(github, `${base}/rules/branches/${ref}?per_page=100`);
	const checks = [
		...classic,
		...rules
			.filter((rule) => rule.type === "required_status_checks")
			.flatMap((rule) =>
				array(
					object(rule.parameters, "required_status_checks rule parameters").required_status_checks,
					"required_status_checks rule checks",
				),
			)
			.map((row) => ({ name: string(row.context, "required check context"), app: source(row.integration_id) })),
	];
	const uniqueChecks = checks.filter(
		(check, index) => checks.findIndex((other) => other.name === check.name && other.app === check.app) === index,
	);
	let allowedMergeMethods = Object.keys(ALLOWS) as Method[];
	let requiredApprovals = 0;
	let resolvesThreads = false;
	for (const rule of rules) {
		if (rule.type !== "pull_request") continue;
		const parameters = object(rule.parameters ?? {});
		resolvesThreads ||= parameters.required_review_thread_resolution === true;
		const count = parameters.required_approving_review_count ?? 0;
		if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0)
			throw new Error("invalid required_approving_review_count");
		requiredApprovals = Math.max(requiredApprovals, count);
		const methods = parameters.allowed_merge_methods;
		if (methods != null) {
			if (!Array.isArray(methods)) throw new Error("invalid allowed_merge_methods");
			allowedMergeMethods = allowedMergeMethods.filter((method) => methods.includes(method));
		}
	}
	return {
		checks: uniqueChecks,
		resolvesThreads,
		mergeQueue: rules.some((rule) => rule.type === "merge_queue"),
		landApps: uniqueChecks.filter(({ name }) => name === LAND_CHECK).map(({ app }) => app),
		allowedMergeMethods,
		requiredApprovals,
		workflows: await requiredWorkflows(github, rules),
		rules,
		// Unknown counts as on, so a reader that needs the settings reads them rather than assume none, unless GitHub
		// says the branch is unprotected.
		classic: typeof protection.enabled === "boolean" ? protection.enabled : found.protected !== false,
	};
}
