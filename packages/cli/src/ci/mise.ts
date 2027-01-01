// The tools mise pins for `quest test` and `quest fmt`: a task with `toolchain = "mise"` runs with exactly the versions
// the repository's root mise.toml names and its mise.lock locks, ahead of the host's own on PATH.
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { InputError } from "@kixel-ai/quest-core/forge";
import { git } from "../sys/git";
import { lockFile } from "../sys/lock";
import { nativeRealpath } from "../sys/path";
import { requireProgram } from "../sys/program";
import { diffShellEnvironment, foldPath, sanitizeShellBase, unshimmed } from "./shell-delta-cache";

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
	const root = nativeRealpath(top);
	// Under the real Git directory, since a linked worktree's or submodule's `.git` is a file, which mise fails to look in.
	const none = join(
		nativeRealpath(git(top, ["rev-parse", "--path-format=absolute", "--git-dir"])),
		"quest-no-mise-config",
	);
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
		// Nor a version from another tool's own file, such as .node-version. No tool has this name.
		MISE_IDIOMATIC_VERSION_FILE_ENABLE_TOOLS: "none",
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

/** Where mise, run in `top`, keeps the tools it installs under `env`, as its own documentation lists its defaults. */
function dataDirectory(top: string, env: Record<string, string>): string {
	if (env.MISE_DATA_DIR) return resolve(top, env.MISE_DATA_DIR);
	if (env.XDG_DATA_HOME) return resolve(top, env.XDG_DATA_HOME, "mise");
	if (process.platform === "win32" && env.LOCALAPPDATA) return join(env.LOCALAPPDATA, "mise");
	return join(env.HOME || homedir(), ".local", "share", "mise");
}

/** Run `work` while no other Quest process on this host installs tools into `directory`, waiting for one that does. */
async function installing(directory: string, work: () => void): Promise<void> {
	mkdirSync(directory, { recursive: true });
	const lock = join(directory, "quest-install.lock");
	const signal = AbortSignal.timeout(5 * 60 * 1000);
	let release = await lockFile(lock, { signal });
	for (let delay = 50; release === null; delay = Math.min(delay * 2, 1000)) {
		await sleep(delay, undefined, { signal });
		release = await lockFile(lock, { signal });
	}
	try {
		work();
	} finally {
		await release();
	}
}

/**
 * Install what the mise.lock at `top` locks and this host lacks, and return what those tools add to `env`, less any
 * secret, and the mise that resolved them. Throws when a tool is not locked, has no entry for this platform, or does
 * not match its checksum, since `mise env` alone would only warn and leave the host's own tool in its place. With
 * `install` false it writes nothing, so it throws when a tool is not installed here yet.
 *
 * Resolved afresh each run rather than cached on disk: mise answers in about 15 ms once its tools are installed, and a
 * stored answer could outlive them.
 */
export async function miseEnvironment(
	top: string,
	env: NodeJS.ProcessEnv,
	{ install = true }: { install?: boolean } = {},
): Promise<{ version: string; delta: ReturnType<typeof diffShellEnvironment> }> {
	const mise = requireProgram("mise", env);
	const base = unshimmed(env);
	const childEnv = isolated(top, base);
	const attempt = (args: string[]) => {
		const result = spawnSync(mise, args, {
			cwd: top,
			env: childEnv,
			encoding: "utf8",
			maxBuffer: 1 << 24,
			stdio: ["ignore", "pipe", "pipe"],
		});
		if (result.error) throw result.error;
		return result;
	};
	const run = (args: string[]): string => {
		const result = attempt(args);
		if (result.status !== 0) throw new Error(`mise ${args.join(" ")} failed:\n${result.stderr.trim()}`);
		return result.stdout;
	};
	const version = /^\d\S*/.exec(run(["--version"]))?.[0];
	if (version === undefined) throw new Error(`${mise} --version printed no version`);
	// Writes nothing, and fails when a tool is missing here or from the lock, unlike `mise ls --missing`, which leaves
	// out one the lock lacks.
	const ready = attempt(["install", "--locked", "--dry-run-code"]);
	if (ready.status !== 0) {
		if (!install)
			throw new InputError(
				`mise's locked tools are not all installed here, and explaining a key installs nothing; run a task that uses mise first:\n${`${ready.stdout}${ready.stderr}`.trim()}`,
			);
		await installing(dataDirectory(top, childEnv), () => run(["install", "--locked"]));
	}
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
