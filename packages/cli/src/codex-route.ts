/**
 * Which route a Codex config sends turns through: OpenAI itself, or a gateway or custom provider, such as a
 * CLIProxyAPI pool, whose 429s Codex gives up on mean the pool's usage limit or a throttle.
 */

import { homedir } from "node:os";
import { join } from "node:path";

/** A route setting Codex cannot use, named by its key. */
export class CodexConfigError extends Error {}

/** A gateway's base URL, a custom provider's id and table, or undefined for OpenAI itself. */
export type CodexSelection = { gateway: string } | { provider: string; table: unknown } | undefined;

type Table = Record<string, unknown>;

const table = (value: unknown) =>
	typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Table) : undefined;

/** The providers Codex defines itself, which a user's `model_providers` table cannot replace. */
const BUILT_IN = new Set(["openai", "ollama", "lmstudio"]);

/** The route a merged Codex config selects, through its active profile. */
export function codexSelection(config: Table): CodexSelection {
	const profile = config.profile;
	const active = typeof profile === "string" ? table(table(config.profiles)?.[profile]) : undefined;
	const selected = active?.model_provider ?? config.model_provider;
	if (selected !== undefined && typeof selected !== "string")
		throw new CodexConfigError("model_provider is not a string");
	// Codex keeps its built-in providers over a user table of the same id. The entry is returned as it is, for the
	// caller to check it is a table.
	const provider =
		selected === undefined || BUILT_IN.has(selected) ? undefined : table(config.model_providers)?.[selected];
	if (selected !== undefined && provider !== undefined) return { provider: selected, table: provider };
	// openai_base_url configures only the OpenAI provider.
	if (selected !== undefined && selected !== "openai") return undefined;
	const value = active?.openai_base_url ?? config.openai_base_url;
	if (value === undefined) return undefined;
	if (typeof value !== "string") throw new CodexConfigError("openai_base_url is not a string");
	return { gateway: value };
}

/** Codex's user config file. */
export function codexConfigFile(env: NodeJS.ProcessEnv): string {
	return join(env.CODEX_HOME || join(env.HOME || homedir(), ".codex"), "config.toml");
}
