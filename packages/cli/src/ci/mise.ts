// The tools mise pins for `quest test` and `quest fmt`: a task with `toolchain = "mise"` runs with exactly the versions
// the repository's root mise.toml names and its mise.lock locks, ahead of the host's own on PATH.
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { requireProgram } from "../sys/program";
import { diffShellEnvironment, sanitizeShellBase, unshimmed } from "./task-cache";

/** The caller's `MISE_*` variables Quest keeps: where mise stores its tools, and how it downloads them. */
const KEPT = ["MISE_DATA_DIR", "MISE_CACHE_DIR", "MISE_STATE_DIR", "MISE_GITHUB_TOKEN"];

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
