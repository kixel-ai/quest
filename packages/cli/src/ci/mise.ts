// The tools mise pins for `quest test` and `quest fmt`: a task with `toolchain = "mise"` runs with exactly the versions
// the repository's root mise.toml names and its mise.lock locks, ahead of the host's own on PATH.
import { spawnSync } from "node:child_process";
import { delimiter, dirname, join, resolve } from "node:path";
import { git } from "../sys/git";
import { requireProgram } from "../sys/program";
import { diffShellEnvironment, foldPath, sanitizeShellBase, unshimmed } from "./task-cache";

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
	// Under the real Git directory, since a linked worktree's or submodule's `.git` is a file, which mise fails to look in.
	const none = join(git(top, ["rev-parse", "--path-format=absolute", "--git-dir"]), "quest-no-mise-config");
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
 * What `path`, mise's PATH, puts ahead of the entries it ends with in common with `base`, the one it was given. mise
 * moves a tool directory `base` already holds to the front, and drops repeated entries, so `path` need not end with all
 * of `base`. Null when they share no ending, or when prepending would search other directories than `path` does, or in
 * another order, as when `path` lacks an entry of `base`.
 */
function pathPrefix(base: string, path: string): string | null {
	const entries = (list: string) =>
		list.split(delimiter).map((entry) => {
			if (process.platform !== "win32") return entry.replace(/\/+$/, "") || entry;
			return entry.replace(/[\\/]+$/, "").toLowerCase();
		});
	const searched = (list: string[]) => [...new Set(list)].join(delimiter);
	const before = entries(base);
	const after = entries(path);
	let shared = 0;
	while (shared < Math.min(before.length, after.length) && before.at(-1 - shared) === after.at(-1 - shared)) shared++;
	const ahead = after.length - shared;
	if (shared === 0 || searched([...after.slice(0, ahead), ...before]) !== searched(after)) return null;
	return path.split(delimiter).slice(0, ahead).join(delimiter);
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
	const childEnv = isolated(top, base);
	const run = (args: string[]): string => {
		const result = spawnSync(mise, args, {
			cwd: top,
			env: childEnv,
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
	const set = foldPath(JSON.parse(run(["env", "--json"])) as Record<string, string>);
	const stable = sanitizeShellBase(base);
	const delta = diffShellEnvironment(stable, { ...stable, ...set }, top);
	if (delta.set.PATH !== undefined && stable.PATH !== undefined) {
		const prefix = pathPrefix(stable.PATH, delta.set.PATH);
		if (prefix !== null) {
			delete delta.set.PATH;
			if (prefix !== "") delta.prepend.PATH = prefix;
		}
	}
	return { version, delta };
}
