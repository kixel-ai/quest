import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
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
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { matches } from "@kixel-ai/quest-core/paths";
import { sqliteCache } from "../sys/disk-cache";
import { GitError, git } from "../sys/git";
import { nativeRealpath } from "../sys/path";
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

export type ShellTarget = { nix: string; top: string; name: string };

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
export interface ShellPatience {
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
export async function shellTurn<T>(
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
export function spawnAsync(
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
