/**
 * Which route a Codex config sends turns through: OpenAI itself, or a gateway or custom provider, such as a
 * CLIProxyAPI pool, whose 429s Codex gives up on mean the pool's usage limit.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { TomlError, parse as parseToml } from "smol-toml";

import { GitError, git } from "./git";

/** A route setting Codex cannot use, named by its key. */
export class CodexConfigError extends Error {}

/** A gateway's base URL, a custom provider's id and table, or undefined for OpenAI itself. */
export type CodexSelection = { gateway: string } | { provider: string; table: unknown } | undefined;

type Table = Record<string, unknown>;

const table = (value: unknown) =>
	typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Table) : undefined;

/** The providers Codex defines itself, which a user's `model_providers` table cannot replace. */
const BUILT_IN = new Set(["openai", "oss", "ollama", "lmstudio"]);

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

/**
 * Whether `codex exec`, run in `worktree` with the user's config and the `-c` overrides in `args`, sends its turns
 * through a gateway or custom provider; undefined when its config cannot tell, as when it does not parse or a
 * project config that changes the route is neither trusted nor untrusted.
 */
export function codexRouted(env: NodeJS.ProcessEnv, worktree: string, args: string[]): boolean | undefined {
	if (env.OPENAI_BASE_URL) return true;
	try {
		const user = readToml(codexConfigFile(env)) ?? {};
		// The agent runs Codex at the checkout's root, so only its own project config applies.
		const project = readToml(join(worktree, ".codex", "config.toml"));
		const overrides = codexOverrides(args);
		const routed = (layers: Table[]) => codexSelection(layers.reduce(merge, {})) !== undefined;
		const without = routed([user, ...overrides]);
		if (project === undefined) return without;
		const within = routed([user, project, ...overrides]);
		if (within === without) return without;
		const trust = projectTrust(user, worktree);
		return trust === "trusted" ? within : trust === "untrusted" ? without : undefined;
	} catch (error) {
		if (error instanceof TomlError || error instanceof CodexConfigError || error instanceof GitError)
			return undefined;
		if (typeof (error as NodeJS.ErrnoException).code === "string") return undefined;
		throw error;
	}
}

function readToml(file: string): Table | undefined {
	let source: string;
	try {
		source = readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	return parseToml(source);
}

/** The `-c key=value` overrides in Codex's arguments, each as a table; a value that is no TOML is a string, as in Codex. */
function codexOverrides(args: string[]): Table[] {
	const overrides: Table[] = [];
	for (let at = 0; at < args.length - 1; at++) {
		if (args[at] !== "-c" && args[at] !== "--config") continue;
		const pair = args[++at];
		const split = pair.indexOf("=");
		if (split === -1) throw new CodexConfigError(`-c ${pair} has no value`);
		const path = pair.slice(0, split).trim().split(".");
		let value: unknown;
		try {
			value = parseToml(`value = ${pair.slice(split + 1)}`).value;
		} catch {
			value = pair.slice(split + 1);
		}
		overrides.push(path.reduceRight<unknown>((inner, key) => ({ [key]: inner }), value) as Table);
	}
	return overrides;
}

/** `over` laid on `base`, merging tables key by key, as Codex layers its configs. */
function merge(base: Table, over: Table): Table {
	const merged: Table = { ...base };
	for (const [key, value] of Object.entries(over)) {
		const below = table(merged[key]);
		const above = table(value);
		merged[key] = below && above ? merge(below, above) : value;
	}
	return merged;
}

/**
 * The trust the user's config gives the project `worktree` belongs to, which decides whether Codex loads its
 * project config. Codex keys a linked worktree's trust by its main checkout.
 */
function projectTrust(user: Table, worktree: string): unknown {
	const projects = table(user.projects) ?? {};
	const common = git(worktree, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim();
	const top = git(worktree, ["rev-parse", "--show-toplevel"]).trim();
	for (const root of [worktree, top, dirname(common)]) {
		const trust = table(projects[root])?.trust_level;
		if (trust !== undefined) return trust;
	}
	return undefined;
}
