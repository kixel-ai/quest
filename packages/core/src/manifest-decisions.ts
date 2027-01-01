// The repository decision owner and review policy, kept in a small protected module because they control landing autonomy.

import { parseToml, TomlError } from "./toml";

const MANIFEST_FILE = "quest.toml";
export type DecisionSource = { kind: "file"; text: string } | { kind: "link" } | null;
export type DecisionReader = (path: string) => DecisionSource;

/** Why a manifest decision comparison must fail closed when GitHub cannot provide the complete file. */
export const repoDecisionsUnavailable =
	"it may change [repo] decisions or [repo] review in quest.toml, but GitHub could not provide its complete text, so a maintainer pick is required";

/** Whether an error means GitHub returned an incomplete or binary quest.toml that cannot be parsed safely. */
export function unreadableManifest(error: unknown): boolean {
	return (
		error instanceof Error &&
		error.message.startsWith("GitHub does not send quest.toml at ") &&
		error.message.endsWith(" as whole text")
	);
}

/** Who decides open quest and PR choices: the maintainer (default), or the orchestrator on low-blast-radius repos. */
export const DECISION_OWNERS = ["maintainer", "orchestrator"] as const;

/** How `quest review` seats a PR: by its size (default), or guarded, with two reviewer families at every size. */
export const REVIEW_POLICIES = ["sized", "guarded"] as const;

/**
 * `source`'s `[repo] <key>`, or the first of `values` when it sets none. Only this key is read, so a manifest written
 * for another quest release still answers.
 */
const setting = <T extends string>(
	source: DecisionSource,
	key: string,
	values: readonly [T, ...T[]],
): { ok: true; value: T } | { ok: false } => {
	if (source === null) return { ok: true, value: values[0] };
	if (source.kind !== "file") return { ok: false };
	try {
		const { repo = {} } = parseToml(source.text);
		if (typeof repo !== "object" || repo === null || Array.isArray(repo)) return { ok: false };
		const { [key]: given = values[0] } = repo as Record<string, unknown>;
		const value = values.find((each) => each === given);
		return value === undefined ? { ok: false } : { ok: true, value };
	} catch (error) {
		if (error instanceof TomlError) return { ok: false };
		throw error;
	}
};

const decision = (source: DecisionSource) => setting(source, "decisions", DECISION_OWNERS);

const review = (source: DecisionSource) => setting(source, "review", REVIEW_POLICIES);

/**
 * Why `head`'s manifest needs a maintainer pick over `base`'s, naming each `[repo]` key it changes, or null when who
 * decides and how reviews are seated both stay. A value neither side can read may hide a change, so it counts as one.
 */
export function repoDecisionsChanged(base: DecisionSource, head: DecisionSource): string | null {
	const changes = (
		[
			["decisions", decision],
			["review", review],
		] as const
	).flatMap(([key, read]) => {
		const [before, after] = [read(base), read(head)];
		if (!before.ok || !after.ok) return [`[repo] ${key} (unreadable before or after)`];
		return before.value === after.value ? [] : [`[repo] ${key} from "${before.value}" to "${after.value}"`];
	});
	return changes.length === 0
		? null
		: `it changes ${changes.join(" and ")} in quest.toml, which requires a maintainer pick`;
}

/** Whether the base delegates decisions. Missing, malformed, or unsupported manifests fail closed to false. */
export function orchestratorDecisions(readFile: DecisionReader): boolean {
	const source = readFile(MANIFEST_FILE);
	const parsed = decision(source);
	return parsed.ok && parsed.value === "orchestrator";
}

/**
 * Why the base whose tree `readFile` reads guards every PR, or null when size decides. A manifest that cannot be read,
 * or names an unknown policy, may hide the setting, so it guards too.
 */
export function reviewGuard(readFile: DecisionReader): string | null {
	const parsed = review(readFile(MANIFEST_FILE));
	if (!parsed.ok) return `the base's ${MANIFEST_FILE} is malformed or sets an unknown [repo] review`;
	return parsed.value === "guarded" ? `the base's ${MANIFEST_FILE} sets [repo] review = "guarded"` : null;
}
