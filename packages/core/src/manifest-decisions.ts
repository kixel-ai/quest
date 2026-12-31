// The repository decision owner, kept in a small protected module because it controls landing autonomy.

import { parseToml, TomlError } from "./toml";

const MANIFEST_FILE = "quest.toml";
export type DecisionSource = { kind: "file"; text: string } | { kind: "link" } | null;
export type DecisionReader = (path: string) => DecisionSource;

/** Why a manifest decision comparison must fail closed when GitHub cannot provide the complete file. */
export const repoDecisionsUnavailable =
	"it changes [repo] decisions in quest.toml, but GitHub could not provide its complete text, so a maintainer pick is required";

/** Whether an error means GitHub returned an incomplete or binary quest.toml that cannot be parsed safely. */
export function unreadableManifest(error: unknown): boolean {
	return (
		error instanceof Error &&
		error.message.startsWith("GitHub does not send quest.toml at ") &&
		error.message.endsWith(" as whole text")
	);
}

const decision = (source: DecisionSource): { ok: true; value: string } | { ok: false } => {
	if (source === null) return { ok: true, value: "maintainer" };
	if (source.kind !== "file") return { ok: false };
	try {
		const root = parseToml(source.text);
		const repo = root.repo;
		if (repo === undefined) return { ok: true, value: "maintainer" };
		if (typeof repo !== "object" || repo === null || Array.isArray(repo)) return { ok: false };
		const value = (repo as Record<string, unknown>).decisions;
		return value === undefined || value === "maintainer" || value === "orchestrator"
			? { ok: true, value: value ?? "maintainer" }
			: { ok: false };
	} catch (error) {
		if (error instanceof TomlError) return { ok: false };
		throw error;
	}
};

/** Why changing the repository decision owner needs a maintainer pick, or null when it does not. */
export function repoDecisionsChanged(base: DecisionSource, head: DecisionSource): string | null {
	if (base === null && head === null) return null;
	const before = decision(base);
	const after = decision(head);
	if (!before.ok || !after.ok || before.value !== after.value)
		return "it changes [repo] decisions in quest.toml, which requires a maintainer pick";
	return null;
}

/** Whether the base delegates decisions. Missing, malformed, or unsupported manifests fail closed to false. */
export function orchestratorDecisions(readFile: DecisionReader): boolean {
	const source = readFile(MANIFEST_FILE);
	const parsed = decision(source);
	return parsed.ok && parsed.value === "orchestrator";
}
