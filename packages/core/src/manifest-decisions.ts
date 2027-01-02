// Repository autonomy and exemption policy keys, kept in a small protected module because they control landing autonomy.

import { parseToml, TomlError } from "./toml";

const MANIFEST_FILE = "quest.toml";
export type DecisionSource = { kind: "file"; text: string } | { kind: "link" } | null;
export type DecisionReader = (path: string) => DecisionSource;

/** The `[repo]` keys in `quest.toml` whose changes always require a maintainer pick. */
export const PROTECTED_REPO_KEYS = [
	"decisions",
	"review",
	"auto_merge",
	"merge",
	"stable",
	"conventional_titles",
] as const;

export type ProtectedRepoKey = (typeof PROTECTED_REPO_KEYS)[number];

/** Why a manifest policy comparison must fail closed when GitHub cannot provide the complete file. */
export const repoDecisionsUnavailable =
	"it may change protected [repo] policy keys (decisions, review, auto_merge, merge, stable, conventional_titles) in quest.toml, but GitHub could not provide its complete text, so a maintainer pick is required";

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

type RepoTable = { ok: true; table: Record<string, unknown> } | { ok: false };
type SettingResult<T> = { ok: true; value: T } | { ok: false };
type SettingValue = string | boolean | null;

/** Parse `[repo]` from `source`, failing closed on symlinks, malformed TOML, or a non-table `repo` (including dates). */
function repoTable(source: DecisionSource): RepoTable {
	if (source === null) return { ok: true, table: {} };
	if (source.kind !== "file") return { ok: false };
	try {
		const { repo = {} } = parseToml(source.text);
		if (typeof repo !== "object" || repo === null || Object.getPrototypeOf(repo) !== Object.prototype)
			return { ok: false };
		return { ok: true, table: repo as Record<string, unknown> };
	} catch (error) {
		if (error instanceof TomlError) return { ok: false };
		throw error;
	}
}

const enumSetting = <T extends string>(
	repo: RepoTable,
	key: string,
	values: readonly [T, ...T[]],
): SettingResult<T> => {
	if (!repo.ok) return { ok: false };
	const { [key]: given = values[0] } = repo.table;
	const value = values.find((each) => each === given);
	return value === undefined ? { ok: false } : { ok: true, value };
};

const booleanSetting = (repo: RepoTable, key: string, fallback: boolean): SettingResult<boolean> => {
	if (!repo.ok) return { ok: false };
	const { [key]: given = fallback } = repo.table;
	return typeof given === "boolean" ? { ok: true, value: given } : { ok: false };
};

const optionalBooleanSetting = (repo: RepoTable, key: string): SettingResult<boolean | null> => {
	if (!repo.ok) return { ok: false };
	const { [key]: given } = repo.table;
	if (given === undefined) return { ok: true, value: null };
	return typeof given === "boolean" ? { ok: true, value: given } : { ok: false };
};

const branchSetting = (repo: RepoTable, key: string, fallback: string): SettingResult<string> => {
	if (!repo.ok) return { ok: false };
	const { [key]: given = fallback } = repo.table;
	return typeof given === "string" && given.trim() !== "" ? { ok: true, value: given } : { ok: false };
};

const READERS: Record<ProtectedRepoKey, (repo: RepoTable) => SettingResult<SettingValue>> = {
	decisions: (repo) => enumSetting(repo, "decisions", DECISION_OWNERS),
	review: (repo) => enumSetting(repo, "review", REVIEW_POLICIES),
	auto_merge: (repo) => booleanSetting(repo, "auto_merge", true),
	merge: (repo) => branchSetting(repo, "merge", "main"),
	stable: (repo) => branchSetting(repo, "stable", "stable"),
	conventional_titles: (repo) => optionalBooleanSetting(repo, "conventional_titles"),
};

const formatValue = (value: SettingValue): string => (value === null ? "unset" : JSON.stringify(value));

const decision = (source: DecisionSource) => enumSetting(repoTable(source), "decisions", DECISION_OWNERS);

const review = (source: DecisionSource) => enumSetting(repoTable(source), "review", REVIEW_POLICIES);

/**
 * Why `head`'s manifest needs a maintainer pick over `base`'s, naming each protected `[repo]` key it changes, or null
 * when every protected key stays unchanged. A value neither side can read may hide a change, so it counts as one.
 */
export function repoDecisionsChanged(base: DecisionSource, head: DecisionSource): string | null {
	const [beforeRepo, afterRepo] = [repoTable(base), repoTable(head)];
	const changes = PROTECTED_REPO_KEYS.flatMap((key) => {
		const read = READERS[key];
		const [before, after] = [read(beforeRepo), read(afterRepo)];
		if (!before.ok || !after.ok) return [`[repo] ${key} (unreadable before or after)`];
		return before.value === after.value
			? []
			: [`[repo] ${key} from ${formatValue(before.value)} to ${formatValue(after.value)}`];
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
