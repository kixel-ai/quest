// Validate the small set of root files that mise tasks read. Keep this separate from mise execution so `quest check`
// does not load the task cache.
import { MANIFEST_FILE, MISE_FILES, type ReadFile } from "@kixel-ai/quest-core/manifest";
import { parseToml, TomlError } from "@kixel-ai/quest-core/toml";

/**
 * The mise.toml tables a mise task may rely on. Any other, such as `[env]`, can read files and variables no digest
 * names, and `quest.toml`'s own `environment` sets a task's variables.
 */
const TABLES = ["min_version", "settings", "tasks", "tool_alias", "tools"];

/** The dotted names of the settings in `table`, such as `python.uv_venv_auto`. */
const settingNames = (table: unknown, prefix = ""): string[] =>
	table !== null && typeof table === "object" && !Array.isArray(table)
		? Object.entries(table).flatMap(([key, value]) => settingNames(value, `${prefix}${prefix && "."}${key}`))
		: [prefix];

/** Whether a `[tools]` value takes the host's own copy, which mise accepts even when locked and no lock entry pins. */
function hostTool(value: unknown): boolean {
	if (typeof value === "string") return /^(?:system$|path:)/.test(value);
	if (Array.isArray(value)) return value.some(hostTool);
	if (value === null || typeof value !== "object") return false;
	return "path" in value || hostTool((value as { version?: unknown }).version);
}

/** Why `users`, the tasks that use mise, cannot run with the root files `read` finds, or null when they can. */
export function miseProblem(read: ReadFile, users: string[]): string | null {
	if (users.length === 0) return null;
	const needed = `${MANIFEST_FILE}: mise is needed by ${users.join(", ")}, but`;
	for (const path of MISE_FILES) {
		const file = read(path);
		if (file === null) return `${needed} there is no ${path} at its root; \`mise lock\` writes mise.lock`;
		if (file.kind === "link") return `${needed} ${path} is a symlink, not a regular file at its root`;
		if (path !== "mise.toml") continue;
		let config: Record<string, unknown>;
		try {
			config = parseToml(file.text);
		} catch (error) {
			if (!(error instanceof TomlError)) throw error;
			return `${needed} mise.toml does not parse: ${error.message}`;
		}
		const other = [
			...Object.keys(config).filter((key) => !TABLES.includes(key)),
			// Settings such as `env_file` and `python.uv_venv_auto` load an environment the same way.
			...settingNames(config.settings ?? {}, "settings").filter((name) => /env/i.test(name)),
		];
		if (other.length > 0)
			return `${needed} mise.toml sets ${other.join(", ")}, which no digest names; it may set only ${TABLES.join(", ")}, and a task's variables belong in ${MANIFEST_FILE}'s \`environment\``;
		const host = Object.entries(config.tools ?? {}).filter(([, value]) => hostTool(value));
		if (host.length > 0)
			return `${needed} mise.toml takes ${host.map(([name]) => name).join(", ")} from the host, which mise.lock does not pin`;
	}
	return null;
}
