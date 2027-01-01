import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	accessSync,
	constants,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { matches } from "@kixel-ai/quest-core/paths";
import { type DiskCache, sqliteCache } from "../sys/disk-cache";
import { GitError, git } from "../sys/git";
import { nativeRealpath } from "../sys/path";
import { pathExecutable } from "../sys/program";
import { acquire, Busy, privateDirectory, unlock, waiting } from "../sys/state-io";
import { alive, type Owner } from "../sys/supervise";
import { fileKey, type TreeFile, treeFiles } from "./task-tree";

export const DEV_SHELL_ENV_LIMIT = 16 * 1024 * 1024;

/** The hex SHA-256 of `material`, which must serialize the same way for the same inputs. */
export function digest(material: unknown): string {
	return createHash("sha256").update(JSON.stringify(material)).digest("hex");
}

export function privateCacheRoot(env: NodeJS.ProcessEnv, reason: string): string {
	const directory = join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "quest");
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const info = statSync(directory);
	if (process.getuid !== undefined && (info.uid !== process.getuid() || (info.mode & 0o022) !== 0))
		throw new Error(`${directory} must belong to this user and be writable by no one else, since ${reason}`);
	return directory;
}

export function nixSystem(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
	const cpu = arch === "x64" ? "x86_64" : arch === "arm64" ? "aarch64" : null;
	const os = platform === "linux" ? "linux" : platform === "darwin" ? "darwin" : null;
	if (cpu === null || os === null)
		throw new Error(`quest supports Nix on x64 and arm64 Linux and macOS, not ${arch} ${platform}`);
	return `${cpu}-${os}`;
}

type ShellTarget = { nix: string; top: string; name: string };

const shellAttribute = (name: string) => `devShells.${nixSystem()}.${name}`;

const shellOutputs = (name: string): string[] => {
	const outputs = [shellAttribute(name)];
	if (name === "default") {
		const system = nixSystem();
		outputs.push(`devShell.${system}`, `packages.${system}.default`, `defaultPackage.${system}`);
	}
	return outputs;
};

function shellResult(output: string, status: number | null, stdout: string, stderr: string): string | null {
	if (status === 0) {
		const drv = stdout.trim();
		if (/^\/\S+\.drv$/.test(drv)) return drv;
	}
	if (status !== 0 && /does not provide attribute/.test(stderr)) return null;
	throw new Error(`cannot evaluate ${output} to identify the dev shell:\n${stderr.trim()}`);
}

function noShell(name: string): never {
	throw new Error(`the flake provides none of ${shellOutputs(name).join(", ")} for nix develop to enter`);
}

/** Only the default shell may use `nix develop`'s fallback to a package of the same name. */
export function shellInstallable(top: string, name: string): string {
	return name === "default" ? top : `${top}#${shellAttribute(name)}`;
}

type ShellLookup = ShellTarget & { env: NodeJS.ProcessEnv };

/**
 * How long to wait for another process to evaluate or capture the same shell, which can download its whole closure,
 * before doing it here too; 0 to never take turns.
 */
interface ShellPatience {
	lockTimeoutMs?: number;
}

const SHELL_LOCK_TIMEOUT_MS = 5 * 60_000;

/**
 * Run `lookup`, which checks the cache before filling it, while no other process fills `key`, so agents missing at once
 * share one evaluation. The lock only saves work: should a live holder have finished and left nothing in the cache, as
 * for a shell no cache can keep, the waiters run `after` beside each other rather than in a queue. A holder that
 * died left its work undone, so the waiter that follows it keeps the lock and fills the cache for the rest. One that
 * cannot take the lock does its own work.
 */
async function shellTurn<T>(
	{ name, env, lockTimeoutMs = SHELL_LOCK_TIMEOUT_MS }: ShellLookup & ShellPatience,
	key: string,
	lookup: () => Promise<T>,
	after = lookup,
): Promise<T> {
	const root = privateCacheRoot(env, "quest test waits on the locks it holds");
	const lock = join(privateDirectory(join(root, "dev-shell-lock")), key);
	// The last holder seen. Any waiter may reclaim a dead one's lock, so each judges for itself whether it died.
	let holder: Owner | undefined;
	let token: string;
	try {
		token = await waiting(
			() => {
				try {
					return acquire(lock, `the ${name} dev shell`);
				} catch (error) {
					holder = error instanceof Busy ? error.owner : undefined;
					throw error;
				}
			},
			{ timeoutMs: lockTimeoutMs },
		);
	} catch (error) {
		process.stderr.write(`quest: loading the ${name} dev shell without its lock: ${(error as Error).message}\n`);
		return lookup();
	}
	const release = () => {
		try {
			unlock(lock, token);
		} catch (error) {
			// Someone cleared the cache directory meanwhile, and the lookup stands without the lock.
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	};
	if (holder !== undefined && alive(holder)) {
		release();
		return after();
	}
	try {
		return await lookup();
	} finally {
		release();
	}
}

/**
 * The store path of the derivation of the flake's shell `name`, which pins every tool a Nix task in it runs with and
 * tells whether an entered shell is that one; for `default`, trying the outputs `nix develop` tries in its order. `path-info
 * --derivation` answers from Nix's evaluation cache like `nix develop` does, about 60 ms warm, where `nix eval
 * ...drvPath` re-evaluates the flake for 2 to 3 s on every run.
 */
export function devShell({ nix, top, name, env, flake = top }: ShellLookup & { flake?: string }): string {
	for (const output of shellOutputs(name)) {
		const result = spawnSync(nix, ["path-info", "--derivation", `${flake}#${output}`], {
			cwd: top,
			env,
			encoding: "utf8",
			maxBuffer: 1 << 24,
		});
		if (result.error) throw result.error;
		const drv = shellResult(output, result.status, result.stdout, result.stderr);
		if (drv !== null) return drv;
	}
	return noShell(name);
}

// mkFlake only checks whether these exist. A manifest edit must neither select every Nix task nor
// evict its shell. rust-toolchain.toml is different: mkFlake reads the selected toolchain from it.
const SHELL_PROBES = new Set([
	"Cargo.toml",
	"package.json",
	"tsconfig.json",
	"pyproject.toml",
	"biome.jsonc",
	"biome.json",
	".github",
	".taplo.toml",
	"taplo.toml",
]);

/** What an existence check sees of a tracked path whose bytes no key covers. */
type Presence = { kind: "file" | "directory" } | { kind: "link"; target: string };

/** A tracked file of the directory `input` a relative path input names, keyed by the id Git gives its working bytes. */
type PathFile = TreeFile & { input: string };

/**
 * Every tracked file of the directories relative path inputs in `lock` name, or null when no copy of the checkout
 * reproduces one: absolute, outside the checkout, chained from another input, an uninitialized or nested submodule, a
 * link out of its input, or an empty directory. Also null while the checkout's own tracked files match its commit.
 * A relative input inherits the parent flake's Git filtering, so untracked files are left out.
 */
function shellPaths(top: string, lock: string, gitlinks: Map<string, boolean>) {
	const paths = new Map<string, PathFile>();
	if (!lock.includes('"path"') && !lock.includes("\\u")) return paths;
	let nodes: Record<string, { locked?: { type?: string; path?: string }; parent?: string[] }> | undefined;
	try {
		({ nodes } = JSON.parse(lock));
	} catch {
		// Leave a broken lock for the live evaluation to report.
		return null;
	}
	if (!nodes) return null;
	const inputs = new Set<string>();
	for (const node of Object.values(nodes)) {
		if (node.locked?.type !== "path") continue;
		const path = node.locked.path;
		if (typeof path !== "string" || !path || isAbsolute(path) || node.parent?.length) return null;
		const full = resolve(top, path);
		const dir = relative(top, full);
		if (!dir || dir === ".." || dir.startsWith(`..${sep}`) || !existsSync(full) || realpathSync(full) !== full)
			return null;
		// Git would list the parent's files from an uninitialized submodule's empty directory.
		if (gitlinks.has(dir) && !existsSync(join(full, ".git"))) return null;
		inputs.add(dir.split(sep).join("/"));
	}
	if (!inputs.size) return paths;
	// While the checkout's own tracked files match its commit, Nix fetches that commit's submodules rather than their
	// working trees, and its evaluation cache already serves a repeated lookup. An unborn HEAD has no commit to match.
	try {
		git(top, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
	} catch (error) {
		if (error instanceof GitError && error.status === 1) return null;
		throw error;
	}
	if (!git(top, ["diff", "--name-only", "HEAD", "--ignore-submodules=all"])) return null;
	let format: string | undefined;
	for (const input of inputs) {
		const full = join(top, input);
		let entries: TreeFile[];
		if (gitlinks.has(input)) {
			gitlinks.set(input, false);
			// Clean files keep the index's ids, so a hit reads none of the submodule's files.
			entries = treeFiles(full, { tracked: true }).files;
		} else {
			format ??= git(top, ["rev-parse", "--show-object-format"]);
			entries = [];
			for (const path of git(full, ["ls-files", "-z"]).split("\0")) {
				if (!path) continue;
				const info = lstatSync(join(full, path), { throwIfNoEntry: false });
				if (!info) continue;
				// A nested gitlink checks out as a directory.
				if (!info.isFile() && !info.isSymbolicLink()) return null;
				const bytes = info.isSymbolicLink()
					? Buffer.from(readlinkSync(join(full, path)))
					: readFileSync(join(full, path));
				const mode = info.isSymbolicLink() ? "120000" : info.mode & 0o100 ? "100755" : "100644";
				entries.push({ path, mode, oid: blobId(bytes, format) });
			}
		}
		if (!entries.length) return null;
		for (const entry of entries) {
			if (entry.mode === "160000") return null;
			if (entry.mode === "120000") {
				// A link out of the input reads bytes no key covers.
				const target = readlinkSync(join(full, entry.path), "utf8");
				if (posix.isAbsolute(target) || !inside(posix.join(posix.dirname(entry.path), target))) return null;
			}
			const path = `${input}/${entry.path}`;
			paths.set(path, { ...entry, path, input });
		}
	}
	return paths;
}

/** Whether `path`, relative to a directory, stays inside it. */
function inside(path: string): boolean {
	return !posix.isAbsolute(path) && path !== ".." && !path.startsWith("../");
}

/** The id Git gives a blob of `bytes` under the object `format`. */
function blobId(bytes: Buffer, format: string): string {
	return createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

/** The working bytes (or link target) of `file` under `top` if they still have the id its key recorded. */
function readPathFile(top: string, { path, mode, oid }: PathFile): Buffer | undefined {
	const full = join(top, path);
	let bytes: Buffer;
	try {
		bytes = mode === "120000" ? Buffer.from(readlinkSync(full)) : readFileSync(full);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== undefined) return undefined;
		throw error;
	}
	return blobId(bytes, oid.length === 64 ? "sha256" : "sha1") === oid ? bytes : undefined;
}

/**
 * Whether the flake locks an input from outside the checkout, whose code can probe any file the flake passes it. A lock
 * nobody can parse counts as one.
 */
function locksExternal(lock: string): boolean {
	try {
		const { nodes } = JSON.parse(lock) as { nodes?: Record<string, { locked?: { type?: string } }> };
		return Object.values(nodes ?? {}).some(({ locked }) => locked !== undefined && locked.type !== "path");
	} catch {
		return true;
	}
}

/**
 * Snapshot exactly the working bytes the filtered flake will see, with Git deciding membership. `present` holds what
 * an existence check may see beyond those bytes: the roots `mkFlake` probes, or, since nothing tells what the code of an
 * external input probes, every tracked path once the flake locks one.
 */
function shellInputs(top: string, patterns: string[]) {
	const files = new Map<string, { bytes: Buffer; executable: boolean }>();
	const present = new Map<string, Presence>();
	const lockFile = join(top, "flake.lock");
	const external = existsSync(lockFile) && locksExternal(readFileSync(lockFile, "utf8"));
	// A declared gitlink must be covered by a relative input before we can reproduce it.
	const gitlinks = new Map<string, boolean>();
	for (const entry of git(top, ["ls-files", "--stage", "-z"]).split("\0")) {
		if (!entry) continue;
		const path = entry.slice(entry.indexOf("\t") + 1);
		const root = path.split("/", 1)[0]!;
		const include = path === "rust-toolchain.toml" || patterns.some((pattern) => matches(pattern, path));
		if (entry.startsWith("160000 ")) {
			gitlinks.set(path, include || SHELL_PROBES.has(root));
			if (external) present.set(path, { kind: "directory" });
			continue;
		}
		const probed = SHELL_PROBES.has(root);
		if (!include && !external && (!probed || present.has(root))) continue;
		const full = join(top, path);
		const info = lstatSync(full, { throwIfNoEntry: false });
		if (!info) continue;
		// Don't follow links in the filtered tree, which copies one that only an external input could see as a link.
		const link = info.isSymbolicLink() && !include && (external || !probed);
		if (!(info.isFile() || link) || join(realpathSync(dirname(full)), basename(full)) !== full) return null;
		if (external) present.set(path, link ? { kind: "link", target: readlinkSync(full) } : { kind: "file" });
		else if (probed) present.set(root, { kind: root === path ? "file" : "directory" });
		if (include) files.set(path, { bytes: readFileSync(full), executable: !!(info.mode & 0o100) });
	}
	// Without a tracked lock Nix can resolve new versions without a working-tree edit.
	if (!files.has("flake.nix") || !files.has("flake.lock")) return null;
	// An edit since may have added the first external input.
	if (locksExternal(files.get("flake.lock")!.bytes.toString()) !== external) return null;
	// `self.submodules` shows an external input the submodules' files, which only a path input's key covers.
	if (external && /\bsubmodules\b/.test(files.get("flake.nix")!.bytes.toString()))
		for (const path of gitlinks.keys()) gitlinks.set(path, true);
	const paths = shellPaths(top, files.get("flake.lock")!.bytes.toString(), gitlinks);
	if ([...gitlinks.values()].includes(true)) return null;
	return paths && { files, present, paths };
}

const PROBE =
	/\b(?:pathExists|readDir|readFileType|tryEval|pathIsDirectory|pathIsRegularFile|pathType|maybeMissing)\b/g;

/**
 * A successful comparison cannot distinguish a negative existence check from no check at all.
 * Keep custom probes live, including those in imported expressions. Quest itself imports mkFlake
 * locally, whose sole probe helper reads the root names above. An external input's probes need no such search: the
 * names of every tracked file key them. In a file of the path input `input`, whose
 * whole tracked tree is keyed, a probe of a literal relative path that stays inside the input is covered.
 */
function customProbe(path: string, bytes: Buffer, input?: string): boolean {
	let source = bytes.toString();
	if (path === "nix/mk-flake.nix") {
		// biome-ignore lint/suspicious/noTemplateCurlyInString: Nix interpolation
		source = source.replace('has = path: builtins.pathExists (self + "/${path}");', "");
		// An added or computed probe in the helper also needs a key before it can be reused.
		for (const name of [...SHELL_PROBES, "rust-toolchain.toml"]) source = source.replaceAll(`has "${name}"`, "");
		if (/\bhas\b/.test(source)) return true;
	}
	for (const match of source.matchAll(PROBE)) {
		if (input === undefined || match[0] === "tryEval" || match[0] === "maybeMissing") return true;
		const literal = /^\s+(\.\.?\/[\w.+\-/]*)(?=[\s;)\]}]|$)/.exec(source.slice(match.index + match[0].length));
		if (!literal || !inside(posix.relative(input, posix.join(posix.dirname(path), literal[1]!)))) return true;
	}
	return false;
}

interface SpawnOutput {
	status: number | null;
	stdout: string;
	stderr: string;
}

/** Run a subprocess asynchronously so independent Nix shell lookups and captures run concurrently. */
function spawnAsync(
	command: string,
	args: string[],
	options: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<SpawnOutput> {
	const child = Bun.spawn([command, ...args], { cwd: options.cwd, env: options.env, stdout: "pipe", stderr: "pipe" });
	return Promise.all([child.exited, child.stdout.text(), child.stderr.text()]).then(([status, stdout, stderr]) => ({
		status,
		stdout,
		stderr,
	}));
}

async function devShellAsync({ nix, top, name, env, flake = top }: ShellLookup & { flake?: string }): Promise<string> {
	for (const output of shellOutputs(name)) {
		const result = await spawnAsync(nix, ["path-info", "--derivation", `${flake}#${output}`], {
			cwd: top,
			env,
		});
		const drv = shellResult(output, result.status, result.stdout, result.stderr);
		if (drv !== null) return drv;
	}
	return noShell(name);
}

/** Variables telling Nix where its configuration and store are. Dev shells set some themselves, so they key entries. */
const NIX_LOCATIONS = ["HOME", "XDG_CONFIG_HOME", "XDG_CONFIG_DIRS", "NIX_CONF_DIR", "NIX_STORE", "NIX_STORE_DIR"];

/** Reuse a checkout's shell derivation only after its declared sources alone reproduced it. */
export async function cachedDevShell(
	options: ShellLookup &
		ShellPatience & {
			patterns: string[];
			useCache: boolean;
		},
): Promise<string> {
	const { nix, env, patterns } = options;
	if (!options.useCache || ["NIX_CONFIG", "NIX_USER_CONF_FILES", "NIX_REMOTE"].some((name) => env[name] !== undefined))
		return devShellAsync(options);
	const top = nativeRealpath(options.top);
	const inputs = shellInputs(top, patterns);
	if (!inputs) return devShellAsync(options);
	const { files, present, paths } = inputs;
	// Every worktree of a clone shares entries: the filtered evaluation below proved the declared files alone
	// give the derivation. Distinct clones still keep their own.
	const repository = git(top, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
	const key = digest({
		version: 4,
		repository: nativeRealpath(repository),
		nix: nativeRealpath(nix),
		// NixOS sets it on every host. Pure flake evaluation ignores it, but keying on it costs nothing.
		nixPath: env.NIX_PATH ?? null,
		// Each names a place Nix reads its configuration from, or the store it answers for.
		config: NIX_LOCATIONS.map((name) => env[name] ?? null),
		system: nixSystem(),
		output: options.name,
		patterns,
		present: [...present],
		// Each path input's whole tracked tree, so membership keys any existence check inside it.
		paths: paths.size ? [...paths.values()].map(fileKey) : undefined,
		files: [...files].map(([path, { bytes, executable }]) => [
			path,
			executable,
			createHash("sha256").update(bytes).digest("hex"),
		]),
	});
	const root = privateCacheRoot(env, "quest test trusts the dev shell it identifies");
	const cache = sqliteCache(
		join(root, "dev-shell-drv.sqlite"),
		(value) => (typeof value === "string" && /^\/\S+\.drv$/.test(value) ? value : undefined),
		DEV_SHELL_ENV_LIMIT,
		join(root, "dev-shell-drv"),
	);
	try {
		const hit = await cache.get(key);
		if (hit && existsSync(hit)) return hit;
		const reusable = ![...files].some(([path, { bytes }]) => customProbe(path, bytes));
		// Its turn reads the files again, since the checkout can change during the wait.
		if (reusable && options.lockTimeoutMs !== 0) {
			cache.close?.();
			return shellTurn(options, key, () => cachedDevShell({ ...options, lockTimeoutMs: 0 }));
		}

		// Do not hold the SQLite handle while Nix evaluates and builds the shell.
		cache.close?.();
		const drv = await devShellAsync(options);
		// Nix can reject a path: flake with a symlinked ancestor, such as /tmp on macOS.
		const dir = nativeRealpath(mkdtempSync(join(tmpdir(), "quest-flake-")));
		try {
			for (const [path, entry] of present) {
				if (files.has(path) || paths.has(path)) continue;
				const dest = join(dir, path);
				mkdirSync(entry.kind === "directory" ? dest : dirname(dest), { recursive: true });
				if (entry.kind === "link") symlinkSync(entry.target, dest);
				// pathExists sees the placeholder, but readFile rejects NUL. An empty file can parse as
				// valid TOML and mask a content dependency until a later edit changes a default.
				else if (entry.kind === "file") writeFileSync(dest, "\0");
			}
			for (const [path, { bytes, executable }] of files) {
				const dest = join(dir, path);
				mkdirSync(dirname(dest), { recursive: true });
				writeFileSync(dest, bytes, { mode: executable ? 0o755 : 0o644 });
			}
			for (const file of paths.values()) {
				const { path, mode, input } = file;
				if (files.has(path)) continue;
				const bytes = readPathFile(top, file);
				// An edit since the key was read leaves no snapshot to check or cache, so this lookup stays live.
				if (!bytes) return drv;
				// A probe the key doesn't cover can never be reused, so skip the filtered evaluation.
				if (mode !== "120000" && customProbe(path, bytes, input)) return drv;
				const dest = join(dir, path);
				mkdirSync(dirname(dest), { recursive: true });
				if (mode === "120000") symlinkSync(bytes.toString(), dest);
				else writeFileSync(dest, bytes, { mode: mode === "100755" ? 0o755 : 0o644 });
			}
			let filtered: string;
			try {
				// TMPDIR may itself be inside a Git checkout. Read the snapshot as a plain tree.
				filtered = await devShellAsync({ ...options, top: dir, flake: `path:${dir}` });
			} catch (error) {
				if (paths.size) return drv;
				throw new Error(
					`cannot reproduce the dev shell with [repo] shell inputs alone. Add missing files to [repo] shell in quest.toml.\n${error}`,
				);
			}
			// A relative input can embed its parent store path, which changes when the snapshot omits files.
			if (filtered !== drv && paths.size) return drv;
			if (filtered !== drv)
				throw new Error(
					`the dev shell depends on files outside [repo] shell or captures self directly (${drv} vs ${filtered}). Declare its inputs in quest.toml or avoid embedding self.`,
				);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
		if (reusable) await cache.set(key, drv);
		return drv;
	} finally {
		cache.close?.();
	}
}

/**
 * The variables of the derivation `drv`, read from the store with no evaluation, that `nix develop` exports as they
 * are: all but its name and output paths, which it rewrites, and the list of those outputs.
 */
export function shellVariables(nix: string, drv: string, env: NodeJS.ProcessEnv): Record<string, string> {
	const result = spawnSync(nix, ["derivation", "show", drv], { env, encoding: "utf8", maxBuffer: 1 << 24 });
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(`cannot read the dev shell's derivation ${drv}:\n${result.stderr.trim()}`);
	// Newer Nix nests the derivations under `derivations`; older Nix keys them at the top.
	const shown = JSON.parse(result.stdout) as Record<string, unknown>;
	const derivations = (shown.derivations ?? shown) as Record<string, { env?: Record<string, string> }>;
	const [only] = Object.values(derivations);
	if (only?.env === undefined) throw new Error(`nix derivation show ${drv} printed no derivation`);
	const rewritten = new Set(["name", "outputs", ...(only.env.outputs ?? "out").split(" ")]);
	return Object.fromEntries(Object.entries(only.env).filter(([name]) => !rewritten.has(name)));
}

/** Variables `nix develop` points at a directory of its session's, which it removes as the session ends. */
const SESSION = ["TMPDIR", "TEMP", "TEMPDIR", "TMP"];

/** Variables Bash or `nix develop` set for the session alone, which describe no shell a task runs in. */
const TRANSIENT = ["NIX_BUILD_TOP", "PWD", "OLDPWD", "SHLVL", "_"];

/** What separates a dev shell's hook output from the environment `env -0` prints after it. */
const MARK = "\0quest-env\0";

/** Schema version of cached dev-shell environment deltas; raise whenever the delta shape or semantics change. */
export const DEV_SHELL_ENV_SCHEMA_VERSION = 4;

/**
 * The variable a repository's dev shell sets to its root. `IN_NIX_SHELL` alone cannot tell this repository's dev
 * shell from another's, whose toolchain would then run the task.
 */
export const DEV_SHELL = "QUEST_DEV_SHELL";

/**
 * Stable non-secret caller variables passed to `nix develop` when capturing a dev shell's environment delta and
 * hashed into its cache key. Everything secret or session-ephemeral stays out of the capture subprocess and is
 * merged live from the caller's environment at runtime.
 */
export const SHELL_STABLE_VARIABLES = [
	"PATH",
	"HOME",
	"USER",
	"LOGNAME",
	"CARGO_HOME",
	"CARGO_TARGET_DIR",
	"CARGO_BUILD_TARGET_DIR",
	"CARGO_BUILD_JOBS",
	"NIX_USER_CONF_FILES",
	"NIX_REMOTE",
	"NIX_CONF_DIR",
	"NIX_STORE",
	"NIX_STORE_DIR",
	"NIX_SSL_CERT_FILE",
	"SSL_CERT_FILE",
	"XDG_CACHE_HOME",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"XDG_CONFIG_DIRS",
	"XDG_DATA_DIRS",
	"SYSTEMROOT",
	"WINDIR",
	"COMSPEC",
	"PATHEXT",
	"USERPROFILE",
	"APPDATA",
	"LOCALAPPDATA",
];

/** Path-list variables whose dev-shell additions prepend to the caller's live value rather than replacing it. */
const PREPEND_VARIABLES = new Set(["PATH", "XDG_DATA_DIRS", "XDG_CONFIG_DIRS"]);

/** Live task variables excluded from disk-backed shell capture. */
export const SHELL_LIVE_VARIABLES = [
	"SSH_AUTH_SOCK",
	"GH_TOKEN",
	"GITHUB_TOKEN",
	"CLAUDE_CODE_SESSION_ID",
	"CODEX_THREAD_ID",
	"ANTIGRAVITY_CONVERSATION_ID",
	"NIX_CONFIG",
	"XDG_RUNTIME_DIR",
	"DBUS_SESSION_BUS_ADDRESS",
	"TERM",
	"TMPDIR",
	"TEMP",
	"TMP",
];

const SENSITIVE_OR_EPHEMERAL_NAMES = new Set([...SHELL_LIVE_VARIABLES, ...SESSION, ...TRANSIENT]);

/** Prefixes of secret or session-ephemeral variables never persisted in a dev-shell env delta. */
export const SHELL_LIVE_PREFIXES = ["AWS_", "QUEST_GATE_", "MBX_"];

/** Suffixes identifying credential or session variables never persisted to disk, even if a hook exports them. */
const SENSITIVE_NAME_PATTERN =
	/(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|AUTH_SOCK|SESSION_ID|THREAD_ID)$/;

/** Whether `name` is a secret, session-ephemeral, or transient variable that must never be cached on disk. */
export function isSensitiveOrEphemeralEnv(name: string): boolean {
	const upper = name.toUpperCase();
	if (SENSITIVE_OR_EPHEMERAL_NAMES.has(upper) || SENSITIVE_OR_EPHEMERAL_NAMES.has(name)) return true;
	if (SHELL_LIVE_PREFIXES.some((prefix) => upper.startsWith(prefix))) return true;
	return SENSITIVE_NAME_PATTERN.test(upper);
}

/** Non-secret environment delta produced by a repository's dev shell relative to its sanitized base environment. */
interface DevShellEnvDelta {
	version: number;
	kind: "delta";
	/** Variables added or replaced by the dev shell. */
	set: Record<string, string>;
	/** Path-list prefixes prepended by the dev shell (joined with `delimiter` ahead of the caller's live value). */
	prepend: Record<string, string>;
	/** Non-secret base variables explicitly unset by the dev shell. */
	unset: string[];
	/** The shim selected by Quest's stock hook, if it ran and found one. */
	mbxShim: string | null;
	/**
	 * Variables the shell points at the checkout it was entered in, each set again for the checkout a delta applies
	 * to: {@link DEV_SHELL} to its root, as Quest's stock hook sets it, and each output, such as `out`, to
	 * `outputs/<name>` under it, as `nix develop` does.
	 */
	rooted: string[];
}

/** A shell whose hook exports a secret or session variable, which only a live `nix develop` reproduces. */
interface DevShellEnvLive {
	version: number;
	kind: "live";
}

/** What the dev-shell environment cache holds for a shell. */
type DevShellEnvEntry = DevShellEnvDelta | DevShellEnvLive;

/** Where the shell entered in the checkout at `top` points the {@link DevShellEnvDelta.rooted} variable `name`. */
function rootedValue(top: string, name: string): string {
	return name === DEV_SHELL ? top : join(top, "outputs", name);
}

/**
 * Minimal non-secret base environment passed to `nix develop` for shell capture: only {@link SHELL_STABLE_VARIABLES},
 * with any ephemeral `MBX_CARGO_SHIM_DIR` entry stripped from `PATH`.
 */
export function sanitizeShellBase(env: NodeJS.ProcessEnv): Record<string, string> {
	const fold = (name: string) => (process.platform === "win32" ? name.toUpperCase() : name);
	const allowed = new Set(SHELL_STABLE_VARIABLES.map(fold));
	return unshimmed(env, (name) => allowed.has(fold(name)));
}

/**
 * `env` with `PATH` under that one name. PowerShell and cmd name it `Path`, beside which a `PATH` set later would be a
 * second variable.
 */
export function foldPath(env: Record<string, string>): Record<string, string> {
	if (process.platform !== "win32") return env;
	return Object.fromEntries(
		Object.entries(env).map(([name, value]) => [name.toUpperCase() === "PATH" ? "PATH" : name, value]),
	);
}

/**
 * The variables of `env` that `keep` keeps, with the `MBX_CARGO_SHIM_DIR` entry `env` names stripped from `PATH`,
 * since Quest puts mbx's Cargo shim back in front of the dev shell's tools itself.
 */
export function unshimmed(
	env: NodeJS.ProcessEnv,
	keep: (name: string) => boolean = () => true,
): Record<string, string> {
	const kept: Record<string, string> = {};
	for (const [name, value] of Object.entries(env)) {
		if (value !== undefined && keep(name)) kept[name] = value;
	}
	const base = foldPath(kept);
	return env.MBX_CARGO_SHIM_DIR ? withoutPathEntry(base, env.MBX_CARGO_SHIM_DIR) : base;
}

/** `env`, whose `PATH` has that name, with every `PATH` entry naming `dir` dropped, past the first with `keepFirst`. */
function withoutPathEntry(env: Record<string, string>, dir: string, keepFirst = false): Record<string, string> {
	const { PATH, ...rest } = env;
	if (PATH === undefined) return env;
	const trim = (path: string) => path.replace(/[\\/]+$/, "");
	let keep = keepFirst;
	const cleaned = PATH.split(delimiter)
		.filter((segment) => {
			if (trim(segment) !== trim(dir)) return true;
			const kept = keep;
			keep = false;
			return kept;
		})
		.join(delimiter);
	return cleaned === "" ? rest : { ...rest, PATH: cleaned };
}

/**
 * Extract only the non-secret environment delta `captured`, a shell entered in the checkout at `top`, introduces over
 * `base`, stripping any secret, session, or transient variable names so nothing sensitive is ever written to disk.
 */
export function diffShellEnvironment(
	base: Record<string, string>,
	captured: Record<string, string>,
	top: string,
): DevShellEnvDelta {
	const set: Record<string, string> = {};
	const prepend: Record<string, string> = {};
	const unset: string[] = [];
	for (const name of Object.keys(captured).sort()) {
		if (isSensitiveOrEphemeralEnv(name)) continue;
		const value = captured[name]!;
		const previous = base[name];
		if (previous === value) continue;
		if (PREPEND_VARIABLES.has(name)) {
			if (previous !== undefined && previous !== "" && value.endsWith(`${delimiter}${previous}`)) {
				prepend[name] = value.slice(0, value.length - previous.length - delimiter.length);
				continue;
			}
			if ((previous === undefined || previous === "") && value !== "") {
				prepend[name] = value;
				continue;
			}
		}
		set[name] = value;
	}
	for (const name of Object.keys(base).sort()) {
		if (isSensitiveOrEphemeralEnv(name)) continue;
		if (!(name in captured)) unset.push(name);
	}
	const tops = new Set([top, nativeRealpath(top)]);
	const rooted = [DEV_SHELL, ...(set.outputs ?? "out").split(" ")].filter(
		(name) => set[name] !== undefined && [...tops].some((each) => set[name] === rootedValue(each, name)),
	);
	for (const name of rooted) delete set[name];
	return { version: DEV_SHELL_ENV_SCHEMA_VERSION, kind: "delta", set, prepend, unset, mbxShim: null, rooted };
}

/**
 * {@link diffShellEnvironment} for a shell whose stock hook put the shim in `dir` in front of `PATH`. The hook takes it
 * out of the caller's part, which would read as rewriting a `PATH` that holds it, so both sides are compared without
 * the repeats no lookup reaches. A hook that later dropped the shim did change which Cargo runs, and compares as is.
 */
function diffShimmedEnvironment(
	base: Record<string, string>,
	captured: Record<string, string>,
	top: string,
	dir: string,
): DevShellEnvDelta {
	const once = withoutPathEntry(captured, dir, true);
	const shimmed = once.PATH !== withoutPathEntry(captured, dir).PATH;
	return shimmed
		? diffShellEnvironment(withoutPathEntry(base, dir), once, top)
		: diffShellEnvironment(base, captured, top);
}

/**
 * Whether `delta`, captured in the checkout at `top`, holds for every checkout of the same shell: it names the
 * checkout nowhere outside its rooted variables, and only prepends to the caller's `PATH`.
 */
function sharedShellEnvironment(delta: DevShellEnvDelta, top: string): boolean {
	if ("PATH" in delta.set || delta.unset.includes("PATH")) return false;
	const tops = [top, nativeRealpath(top)];
	return [...Object.values(delta.set), ...Object.values(delta.prepend)].every(
		(value) => !tops.some((each) => value.includes(each)),
	);
}

/**
 * Construct the runtime task environment of the checkout at `top` by merging `liveCarried` (supplying live
 * credentials, session IDs, and caller paths) with the cached non-secret `delta`.
 */
export function applyShellEnvironmentDelta(
	liveCarried: Record<string, string>,
	delta: DevShellEnvDelta,
	top: string,
): Record<string, string> {
	const merged: Record<string, string> = { ...foldPath(liveCarried) };
	for (const name of delta.unset) delete merged[name];
	Object.assign(merged, foldPath(delta.set));
	for (const name of delta.rooted) merged[name] = rootedValue(top, name);
	for (const [name, prefix] of Object.entries(delta.prepend)) {
		const current = merged[name];
		merged[name] = current ? `${prefix}${delimiter}${current}` : prefix;
	}
	return merged;
}

/**
 * Cache key for a dev-shell environment delta: `(schemaVersion, drvPath, canonicalTop, stableNonSecretHash)`, with no
 * checkout for one every checkout shares.
 */
export function devShellEnvKey(drvPath: string, top: string | null, sanitizedBase: Record<string, string>): string {
	const canonicalTop = top === null ? null : nativeRealpath(top);
	const stableEntries = Object.keys(sanitizedBase)
		.sort()
		.map((name) => {
			const value = sanitizedBase[name]!;
			return name === "HOME" ? [name, value, nativeRealpath(value)] : [name, value];
		});
	const stableNonSecretHash = digest({
		platform: process.platform,
		arch: process.arch,
		env: stableEntries,
	});
	return digest({
		schemaVersion: DEV_SHELL_ENV_SCHEMA_VERSION,
		drvPath,
		canonicalTop,
		stableNonSecretHash,
	});
}

/** Validate a persisted {@link DevShellEnvEntry}, returning `undefined` on any schema mismatch, corruption, or forbidden key. */
export function parseDevShellEnvEntry(value: unknown): DevShellEnvEntry | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const raw = value as Record<string, unknown>;
	if (raw.version !== DEV_SHELL_ENV_SCHEMA_VERSION) return undefined;
	const keys = Object.keys(raw).sort().join(" ");
	if (raw.kind === "live")
		return keys === "kind version" ? { version: DEV_SHELL_ENV_SCHEMA_VERSION, kind: "live" } : undefined;
	if (raw.kind !== "delta" || keys !== "kind mbxShim prepend rooted set unset version") return undefined;
	if (raw.mbxShim !== null && (typeof raw.mbxShim !== "string" || !isAbsolute(raw.mbxShim))) return undefined;
	const readMap = (entry: unknown): Record<string, string> | undefined => {
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return undefined;
		const out: Record<string, string> = {};
		for (const [name, item] of Object.entries(entry as Record<string, unknown>)) {
			if (name === "" || typeof item !== "string" || isSensitiveOrEphemeralEnv(name)) return undefined;
			out[name] = item;
		}
		return out;
	};
	const readNames = (entry: unknown): string[] | undefined => {
		if (!Array.isArray(entry)) return undefined;
		const names: string[] = [];
		for (const item of entry) {
			if (typeof item !== "string" || item === "" || isSensitiveOrEphemeralEnv(item)) return undefined;
			names.push(item);
		}
		return names;
	};
	const set = readMap(raw.set);
	const prepend = readMap(raw.prepend);
	const unset = readNames(raw.unset);
	const rooted = readNames(raw.rooted);
	if (set === undefined || prepend === undefined || unset === undefined || rooted === undefined) return undefined;
	return { version: DEV_SHELL_ENV_SCHEMA_VERSION, kind: "delta", set, prepend, unset, mbxShim: raw.mbxShim, rooted };
}

/**
 * The environment a command `nix develop` runs in the flake at `top` gets, starting from `base`, once the shell's
 * hook has run: what a keyed unit runs in directly, without entering the shell again. Its session's temporary
 * directories go back to `base`'s, since `nix develop` removes its own when the capture ends.
 */
async function shellEnvironment(
	{ nix, top, name }: ShellTarget,
	base: NodeJS.ProcessEnv,
): Promise<Record<string, string>> {
	const result = await spawnAsync(
		nix,
		["develop", shellInstallable(top, name), "--command", "sh", "-c", `printf '\\0quest-env\\0' && exec env -0`],
		{
			cwd: top,
			env: base,
		},
	);
	const mark = result.stdout.lastIndexOf(MARK);
	if (result.status !== 0 || mark < 0)
		throw new Error(
			`cannot capture the dev shell's environment for the task cache; pass --no-cache to run without it:\n${result.stderr.trim()}`,
		);
	const environment: Record<string, string> = {};
	for (const entry of result.stdout.slice(mark + MARK.length).split("\0")) {
		const at = entry.indexOf("=");
		if (at > 0) environment[entry.slice(0, at)] = entry.slice(at + 1);
	}
	for (const name of TRANSIENT) delete environment[name];
	for (const name of SESSION) {
		const value = base[name];
		if (value === undefined) delete environment[name];
		else environment[name] = value;
	}
	return environment;
}

// The stock hook is exported by nix develop as part of shellHook, including in flakes pinned to earlier Quest.
function usesMbxHook(env: Record<string, string>): boolean {
	return env.shellHook?.includes("quest_mbx_shim=$(mbx setup --status ") ?? false;
}

// Match nix/mbx-shell-hook.sh: the first line names the shim, and the exit code can report unrelated setup problems.
function installedMbxShim(top: string, env: Record<string, string>): string | null {
	const mbx = pathExecutable("mbx", env, process.platform);
	if (mbx === undefined) return null;
	const status = spawnSync(mbx, ["setup", "--status"], { cwd: top, env, encoding: "utf8" });
	if (status.error) throw status.error;
	const line = status.stdout.split("\n", 1)[0]!;
	const pathAt = line.indexOf(": /");
	if (pathAt < 0) return null;
	const shim = line.slice(pathAt + 2);
	try {
		accessSync(shim, constants.X_OK);
		return shim;
	} catch {
		return null;
	}
}

// The blocks Quest's own hooks add: `mkFlake`'s, which finds the checkout's root, and nix/mbx-shell-hook.sh.
const STOCK_HOOKS = [
	/^QUEST_DEV_SHELL=\$PWD\n[\s\S]*?^ +unset QUEST_DEV_SHELL\nfi$/m,
	/^if command -v mbx >\/dev\/null; then\n(?: +#.*\n)* +quest_mbx_shim=[\s\S]*?^ +unset quest_mbx_shim\nfi$/m,
];

/**
 * Whether the hook of the shell `env` may act on the caller's `PATH`, which it still has behind the shell's tools. Any
 * command can, so only Quest's stock hooks are known not to, past the `mbx` one of them looks up.
 */
export function hookReadsPath(env: Record<string, string>): boolean {
	const own = STOCK_HOOKS.reduce((hook, stock) => hook.replace(stock, ""), env.shellHook ?? "");
	return own.split("\n").some((line) => !/^\s*(#.*)?$/.test(line));
}

/** The shell to capture, as {@link cachedShellDelta} finds it. */
type ShellCapture = ShellTarget & { drvPath: string; env: NodeJS.ProcessEnv };

/** A dev shell's environment as {@link cachedShellEnvironment} reproduces it. */
interface ShellEnvironment {
	/** The live carried variables with the shell's over them, as a keyed unit runs in. */
	keyed: Record<string, string>;
	/** What the shell sets over any caller's environment, or null when only a live `nix develop` reproduces it. */
	delta: DevShellEnvDelta | null;
}

/** Reuse a sanitized shell delta when valid, or capture the shell in memory with the live carried inputs. */
export async function cachedShellEnvironment(
	options: ShellCapture & { liveCarried: Record<string, string>; useCache: boolean },
): Promise<ShellEnvironment> {
	const delta = options.useCache ? await cachedShellDelta(options) : null;
	const keyed =
		delta === null
			? await shellEnvironment(options, options.liveCarried)
			: applyShellEnvironmentDelta(unshimmed(options.liveCarried), delta, options.top);
	return { keyed, delta };
}

/**
 * What the shell sets over any caller's environment, from disk when valid, or null when only a live `nix develop`
 * reproduces it. A delta that names no checkout is kept for every checkout of the shell, such as each agent's worktree;
 * one that does is kept for its checkout alone, as is the verdict that a shell is live, which can come from a file only
 * that checkout holds. The caller's whole `PATH` is in the key unless no hook can act on more of it than its `mbx`.
 * `ownPath` takes turns only with callers of the same `PATH`.
 */
export async function cachedShellDelta(
	options: ShellCapture & ShellPatience & { ownPath?: boolean },
): Promise<DevShellEnvDelta | null> {
	// Inline Nix config can contain credentials.
	if (options.env.NIX_CONFIG !== undefined) return null;
	const sanitizedBase = sanitizeShellBase(options.env);
	const mbx = pathExecutable("mbx", sanitizedBase, process.platform) ?? "";
	// The stock hook depends on `PATH` through the mbx it finds there alone.
	const mbxBase = { ...sanitizedBase, PATH: mbx };
	const keys = {
		// A wrong verdict only costs speed, so each session's own `PATH` needs no new one.
		live: devShellEnvKey(options.drvPath, options.top, mbxBase),
		shared: devShellEnvKey(options.drvPath, null, mbxBase),
		path: devShellEnvKey(options.drvPath, null, sanitizedBase),
		checkout: devShellEnvKey(options.drvPath, options.top, sanitizedBase),
	};
	const cache = devShellEnvCache(options.env);
	try {
		if ((await cache.get(keys.live)) !== undefined) return null;
		const hit = (await cache.get(keys.checkout)) ?? (await cache.get(keys.path)) ?? (await cache.get(keys.shared));
		// No other key holds a live verdict.
		if (hit?.kind === "live") return null;
		// Nix keeps the shell closure reachable from this store path. Capture again if GC removed it.
		if (hit?.set.NIX_GCROOT && existsSync(hit.set.NIX_GCROOT)) {
			const shell = applyShellEnvironmentDelta(sanitizedBase, hit, options.top);
			if (!usesMbxHook(shell) || installedMbxShim(options.top, shell) === hit.mbxShim) return hit;
		}
		if (options.lockTimeoutMs !== 0) {
			cache.close?.();
			const capture = () => cachedShellDelta({ ...options, lockTimeoutMs: 0 });
			// Only a capture tells whether the hook keys its caller's `PATH`. Should another caller's leave nothing for this
			// one, those with the same `PATH` take a turn of their own.
			return options.ownPath
				? shellTurn(options, keys.path, capture)
				: shellTurn(options, keys.shared, capture, () => cachedShellDelta({ ...options, ownPath: true }));
		}

		// Capturing a shell can run for minutes. Reopen only when the resulting delta is ready to store.
		cache.close?.();
		const before = installedMbxShim(options.top, sanitizedBase);
		const captured = await shellEnvironment(options, sanitizedBase);
		// A hook exporting live-only values needs the original inputs and cannot share a disk entry. Marking the shell so
		// spares this checkout's later runs the capture. Others may lack what it exported, such as an untracked `.env`.
		if (Object.keys(captured).some(isSensitiveOrEphemeralEnv)) {
			await cache.set(keys.live, { version: DEV_SHELL_ENV_SCHEMA_VERSION, kind: "live" });
			return null;
		}

		const hasMbxHook = usesMbxHook(captured);
		const mbxShim = hasMbxHook ? installedMbxShim(options.top, captured) : null;
		const delta =
			mbxShim === null
				? diffShellEnvironment(sanitizedBase, captured, options.top)
				: { ...diffShimmedEnvironment(sanitizedBase, captured, options.top, dirname(mbxShim)), mbxShim };
		// Setup may have changed during capture. Only record a stable answer from the stock hook.
		if (delta.set.NIX_GCROOT && (!hasMbxHook || before === delta.mbxShim))
			await cache.set(
				!sharedShellEnvironment(delta, options.top) ? keys.checkout : hookReadsPath(captured) ? keys.path : keys.shared,
				delta,
			);
		return delta;
	} finally {
		cache.close?.();
	}
}

/** This user's dev-shell environment delta cache, holding only non-secret deltas trusted for keyed execution. */
export function devShellEnvCache(env: NodeJS.ProcessEnv): DiskCache<DevShellEnvEntry> {
	const root = privateCacheRoot(env, "quest test executes keyed tasks with the dev-shell environment it holds");
	return sqliteCache(
		join(root, "dev-shell-env.sqlite"),
		parseDevShellEnvEntry,
		DEV_SHELL_ENV_LIMIT,
		join(root, "dev-shell-env"),
	);
}
