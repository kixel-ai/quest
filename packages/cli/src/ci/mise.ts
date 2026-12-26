// The tools mise pins for `quest test` and `quest fmt`: a task with `toolchain = "mise"` runs with exactly the versions
// the repository's root mise.toml names and its mise.lock locks, ahead of the host's own on PATH.
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";

import { MANIFEST_FILE, MISE_FILES } from "@kixel-ai/quest-core/manifest";
import { parseToml, TomlError } from "@kixel-ai/quest-core/toml";
import { requireProgram } from "../sys/program";
import { diffShellEnvironment, sanitizeShellBase, unshimmed } from "./task-cache";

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

/** The caller's `MISE_*` variables Quest keeps: where mise stores its tools, and how it downloads them. */
const KEPT = ["MISE_DATA_DIR", "MISE_CACHE_DIR", "MISE_STATE_DIR", "MISE_GITHUB_TOKEN"];

/** Why `users`, the tasks that use mise, cannot run with the root files `read` finds, or null when they can. */
export function miseProblem(
	read: (path: string) => { kind: "file"; text: string } | { kind: "link" } | null,
	users: string[],
): string | null {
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

/**
 * `env` with mise reading only the mise.toml and mise.lock at `top`: no user, system, parent, or local configuration,
 * and no `MISE_*` setting or tool version of the caller's.
 */
function isolated(top: string, env: Record<string, string>): Record<string, string> {
	const kept = Object.entries(env).filter(([name]) => {
		const upper = name.toUpperCase();
		return KEPT.includes(upper) || !/^(?:__)?MISE_/.test(upper);
	});
	const root = resolve(top);
	const none = join(root, ".git", "quest-no-mise-config");
	return {
		...Object.fromEntries(kept),
		MISE_LOCKED: "1",
		MISE_YES: "1",
		// Make mise place locked tools before every pre-existing PATH entry, including its own shims directory.
		MISE_ACTIVATE_AGGRESSIVE: "1",
		// The run executes this checkout's tasks anyway, so its mise.toml needs no trust of its own.
		MISE_TRUSTED_CONFIG_PATHS: root,
		MISE_OVERRIDE_CONFIG_FILENAMES: "mise.toml",
		MISE_OVERRIDE_TOOL_VERSIONS_FILENAMES: "none",
		MISE_CEILING_PATHS: dirname(root),
		MISE_CONFIG_DIR: none,
		MISE_GLOBAL_CONFIG_FILE: join(none, "config.toml"),
		MISE_SYSTEM_CONFIG_DIR: none,
	};
}

/**
 * Install what the mise.lock at `top` locks and this host lacks, and return what those tools add to `env`, less any
 * secret, and the mise that resolved them. Throws when a tool is not locked, has no entry for this platform, or does
 * not match its checksum, since `mise env` alone would only warn and leave the host's own tool in its place.
 *
 * Resolved afresh each run rather than cached on disk: mise answers in about 15 ms once its tools are installed, and a
 * stored answer could outlive them.
 */
export function miseEnvironment(
	top: string,
	env: NodeJS.ProcessEnv,
): { version: string; delta: ReturnType<typeof diffShellEnvironment> } {
	const mise = requireProgram("mise", env);
	const base = unshimmed(env);
	const run = (args: string[]): string => {
		const result = spawnSync(mise, args, {
			cwd: top,
			env: isolated(top, base),
			encoding: "utf8",
			maxBuffer: 1 << 24,
			stdio: ["ignore", "pipe", "pipe"],
		});
		if (result.error) throw result.error;
		if (result.status !== 0) throw new Error(`mise ${args.join(" ")} failed:\n${result.stderr.trim()}`);
		return result.stdout;
	};
	const version = /^\d\S*/.exec(run(["--version"]))?.[0];
	if (version === undefined) throw new Error(`${mise} --version printed no version`);
	run(["install", "--locked"]);
	const set = JSON.parse(run(["env", "--json"])) as Record<string, string>;
	const stable = sanitizeShellBase(base);
	return { version, delta: diffShellEnvironment(stable, { ...stable, ...set }, top) };
}
