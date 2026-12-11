// Git checkouts admitted against the filesystem's free space. Release prunes declared scratch in place, by hand or
// once the last supervised run in the checkout stops. Remove deletes a checkout that holds no unpreserved work,
// counting every ignored path as scratch.
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	type Stats,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmdirSync,
	rmSync,
	statfsSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { GitError, discoveryEnv, git } from "./git";
import { type Owner, Retained, type RunOptions, type Scopes, alive, currentOwner, systemdScopes } from "./supervise";
import { TrackedScopes } from "./tracked";

/** How this host owns a supervised run's processes: a systemd scope on Linux, a process tree saved under `home` on macOS. */
function hostScopes(home: string): Scopes {
	return process.platform === "darwin" ? new TrackedScopes(join(home, "scopes")) : systemdScopes;
}

/** A supervised command, live while its owner runs or its scope holds a process. */
export interface Run {
	unit: string;
	owner: Owner;
	/** Why the run is kept although it may have stopped; cleared once its scope is inspected again. */
	failure?: string;
}
export interface WorktreeRecord {
	id: string;
	name: string;
	repository: string;
	path: string;
	reserve: number;
	/** Ignored paths, declared at creation, that release deletes. */
	scratch: string[];
	runs: Run[];
	phase: "creating" | "active" | "released";
	/** When the checkout was last released, in milliseconds since the epoch. */
	released?: number;
	creator?: Owner;
	failure?: string;
	/** The Claude Code subagent bound to this checkout by `quest worktree hook`, when Claude's name for it carries none. */
	agent?: string;
	/**
	 * The Claude Code sessions that created or started in a checkout `quest worktree hook` made for a session
	 * rather than a subagent, by ID, and whether each still runs; absent on every other checkout. The last
	 * one to end releases it. An ended one stays, since resuming it starts outside the checkout.
	 */
	sessions?: Record<string, boolean>;
}
interface Registry {
	version: 1;
	records: WorktreeRecord[];
}

/** Another live process holds the directory lock. */
export class Busy extends Error {}

/** Run an operation, waiting out the short critical sections of concurrent hooks and commands. */
export async function waiting<T>(action: () => T | Promise<T>): Promise<T> {
	for (;;) {
		try {
			return await action();
		} catch (error) {
			if (!(error instanceof Busy)) throw error;
		}
		await sleep(100);
	}
}

/** Git that may wait on the network, run without blocking concurrent hooks and commands. */
function gitAsync(root: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<unknown> {
	return promisify(execFile)("git", ["-C", root, ...args], {
		env: { ...discoveryEnv(), ...env },
		maxBuffer: 64 * 1024 * 1024,
	});
}
/**
 * Arguments that initialize every submodule recursively. On Git for Windows `git submodule` is a shell script
 * whose MSYS forks each cost as much as a whole Git command, so a nested update took over 30 s; there it runs the
 * builtin the script ends in (Git 2.38 and later), marking .gitmodules URLs as not from the user as the script
 * does, so `protocol.<name>.allow=user` still refuses them. Elsewhere the public command is fast and works on
 * older Git.
 */
const SUBMODULE_UPDATE: [string[], NodeJS.ProcessEnv] =
	process.platform === "win32"
		? [["submodule--helper", "update", "--init", "--recursive", "--"], { GIT_PROTOCOL_FROM_USER: "0" }]
		: [["submodule", "update", "--init", "--recursive"], {}];
/** Write `value` as JSON, user-only, replacing `path` atomically. */
export function save(path: string, value: unknown): void {
	saveText(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** Write text, user-only, replacing `path` atomically. */
export function saveText(path: string, text: string): void {
	const temporary = `${path}.${randomUUID()}.tmp`;
	writeFileSync(temporary, text, { mode: 0o600 });
	renameSync(temporary, path);
}
function code(error: unknown): string | undefined {
	return (error as NodeJS.ErrnoException).code;
}
function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
/** The entry itself, without following a final symlink; undefined when it is missing. */
function entry(path: string): Stats | undefined {
	try {
		return lstatSync(path);
	} catch (error) {
		if (code(error) === "ENOENT") return undefined;
		throw error;
	}
}
/** One spelling per path: Git prints `C:/...`, Node `C:\...`, and Windows may use 8.3 names. */
export function canonical(path: string): string {
	const absolute = resolve(path);
	if (existsSync(absolute)) return realpathSync.native(absolute);
	// Resolve symlinks on the deepest existing ancestor (e.g. macOS /var -> /private/var) for removed paths.
	const tail: string[] = [];
	let current = absolute;
	for (;;) {
		const parent = dirname(current);
		if (parent === current) return absolute;
		tail.unshift(basename(current));
		current = parent;
		if (existsSync(current)) return join(realpathSync.native(current), ...tail);
	}
}
/** Whether a Git command succeeds. */
function succeeds(root: string, args: string[]): boolean {
	try {
		git(root, args);
		return true;
	} catch (error) {
		if (error instanceof GitError) return false;
		throw error;
	}
}
/** Git's registered checkouts, with canonical paths and lock reasons. */
function checkouts(repository: string): { path: string; locked?: string }[] {
	return git(repository, ["worktree", "list", "--porcelain", "-z"])
		.split("\0\0")
		.flatMap((entry) => {
			const lines = entry.split("\0");
			const path = lines.find((line) => line.startsWith("worktree "))?.slice(9);
			const locked = lines.find((line) => line === "locked" || line.startsWith("locked "))?.slice(7);
			return path ? [{ path: canonical(path), locked }] : [];
		});
}
/**
 * The guide's scratch workspace holding agent reports and logs. Automatic release after a subagent or
 * headless agent turn keeps it (and anything beneath it) so the caller can read reports; removal deletes it.
 */
export const WORKSPACE = ".tmp";

function childPath(path: string): string {
	const parts = path.split(/[\\/]/);
	const clean = parts.filter((part) => part !== "" && part !== ".");
	if (
		isAbsolute(path) ||
		parts.some((part) => part === ".." || part.toLowerCase() === ".git") ||
		clean.length === 0 // Names the checkout itself.
	) {
		throw new Error(`expected a relative path without .. or .git: ${path}`);
	}
	return clean.join("/");
}
/** Whether `path` is one of `keep` or nested beneath one of them, after normalizing `./` and duplicate separators. */
export function keptPath(path: string, keep: readonly string[]): boolean {
	const norm = childPath(path);
	return keep.some((entry) => {
		const base = childPath(entry);
		return norm === base || norm.startsWith(`${base}/`);
	});
}
/** Whether a scratch path exists; refuses one reached through a symlink, which could leave the checkout. */
function present(root: string, path: string): boolean {
	const parts = path.split("/");
	for (let i = 1; i <= parts.length; i++) {
		const stat = entry(join(root, ...parts.slice(0, i)));
		if (!stat) return false;
		if (i < parts.length && !stat.isDirectory())
			throw new Error(`scratch path is reached through a symlink or file: ${path}`);
	}
	return true;
}
/** The paths Git ignores; check-ignore exits 1 when it matches none. */
function ignored(root: string, paths: string[]): Set<string> {
	try {
		return new Set(git(root, ["check-ignore", "-z", "--stdin"], `${paths.join("\0")}\0`).split("\0"));
	} catch (error) {
		if (error instanceof GitError && error.status === 1) return new Set();
		throw error;
	}
}

/** Keep `.worktrees/` out of the main checkout's status via the clone-local exclude, unless something already ignores it. */
function exclude(repository: string): void {
	if (ignored(repository, [".worktrees/"]).size) return;
	const file =
		canonical(git(repository, ["rev-parse", "--path-format=absolute", "--git-common-dir"])) + "/info/exclude";
	mkdirSync(dirname(file), { recursive: true });
	const old = existsSync(file) ? readFileSync(file, "utf8") : "";
	writeFileSync(file, `${old}${old && !old.endsWith("\n") ? "\n" : ""}/.worktrees/\n`);
}

/**
 * Git's lock reason for the checkout actually at `path`, read through its own `.git` file and
 * administrative directory, so a root replaced by another checkout reports that checkout's lock.
 */
/** A linked worktree's own Git directory, named by its `.git` file; undefined without one. */
function adminDir(path: string): string | undefined {
	try {
		const admin = /^gitdir: (.+)$/m.exec(readFileSync(join(path, ".git"), "utf8"))?.[1];
		return admin && resolve(path, admin.trim());
	} catch (error) {
		if (["ENOENT", "ENOTDIR", "EISDIR"].includes(code(error) ?? "")) return undefined;
		throw error;
	}
}
function lockReason(path: string): string | undefined {
	const admin = adminDir(path);
	try {
		return admin && readFileSync(join(admin, "locked"), "utf8").replace(/\r?\n$/, "");
	} catch (error) {
		if (["ENOENT", "ENOTDIR", "EISDIR"].includes(code(error) ?? "")) return undefined;
		throw error;
	}
}
/** Whether a Claude Code session still runs in the checkout. */
function inSession(record: WorktreeRecord): boolean {
	return Object.values(record.sessions ?? {}).some(Boolean);
}

function interrupted(record: WorktreeRecord): void {
	if (record.phase === "creating" && record.creator && alive(record.creator))
		throw new Error(
			`creation is still running in process ${record.creator.pid}; wait for it to finish: ${record.path}`,
		);
	if (record.phase === "creating")
		throw new Error(
			`creation was interrupted; confirm its Git processes have stopped, then inspect and preserve the partial checkout, including submodule work; use git worktree unlock then git worktree remove (with --force for submodules), then release again: ${record.path}`,
		);
}

/** Git status entries, plus ignored paths (collapsed to their directories) when `ignored` is set. */
function changes(root: string, ignored: boolean): string[] {
	const args = [
		"status",
		"--porcelain=v1",
		"-z",
		"--untracked-files=normal",
		"--ignore-submodules=none",
		...(ignored ? ["--ignored"] : []),
	];
	return git(root, args).split("\0").filter(Boolean);
}
/** The repository's submodule paths from its index, initialized or not. */
function gitlinks(repository: string): string[] {
	const paths = git(repository, ["ls-files", "--stage", "-z"])
		.split("\0")
		.filter((record) => record.startsWith("160000 "))
		.map((record) => join(repository, record.slice(record.indexOf("\t") + 1)));
	// A conflicted gitlink has an entry per stage.
	return [...new Set(paths)];
}
/**
 * Initialized submodule checkouts, each followed by its own nested ones. Read from the index, since
 * `git submodule` is a shell script that costs seconds on Windows.
 */
function submodules(root: string): string[] {
	return gitlinks(root)
		.filter((path) => existsSync(join(path, ".git")))
		.flatMap((path) => {
			const module = canonical(path);
			return [module, ...submodules(module)];
		});
}

/** Module stores survive deinit; removing this worktree deletes their refs too. */
function moduleStores(path: string): string[] {
	if (!entry(path)?.isDirectory()) return [];
	if (entry(join(path, "HEAD")) && entry(join(path, "config"))) return [path, ...moduleStores(join(path, "modules"))];
	return readdirSync(path).flatMap((name) => moduleStores(join(path, name)));
}

function clean(root: string): { modules: string[]; stores: Set<string> } {
	const modules = submodules(root);
	for (const path of [...modules].reverse()) {
		const changed = changes(path, false);
		if (changed.length)
			throw new Error(
				`checkout has modified or untracked files in submodule ${path}: ${changed.slice(0, 20).join(", ")}`,
			);
	}
	const found = changes(root, false);
	if (found.length) throw new Error(`checkout has modified or untracked files: ${found.slice(0, 20).join(", ")}`);
	for (const repository of [root, ...modules]) {
		for (const path of gitlinks(repository)) {
			if (entry(path)?.isDirectory() && !existsSync(join(path, ".git")) && readdirSync(path).length)
				throw new Error(`uninitialized submodule contains files: ${path}`);
		}
	}
	const stores = new Set([
		...moduleStores(git(root, ["rev-parse", "--path-format=absolute", "--git-path", "modules"])),
		...modules.map((path) => git(path, ["rev-parse", "--absolute-git-dir"])),
	]);
	for (const store of stores) {
		// Removal deletes the store, and with it the Git directories of the store's own linked worktrees.
		const linked = entry(join(store, "worktrees"))?.isDirectory() ? readdirSync(join(store, "worktrees")) : [];
		if (linked.length)
			throw new Error(
				`submodule ${store} has linked worktrees that removal would break; remove or prune them first: ${linked.join(", ")}`,
			);
		// Local branches and tags in a module store disappear with the worktree. Only remote refs preserve them.
		const commit = git(root, [
			"--git-dir",
			store,
			"--work-tree",
			root,
			"rev-list",
			"-n1",
			"HEAD",
			"--all",
			"--not",
			"--remotes",
		]);
		if (commit) throw new Error(`submodule ${store} has commits no remote-tracking ref reaches: ${commit}`);
	}
	return { modules, stores };
}

/**
 * HEAD and the refs removal deletes with the checkout, such as `refs/bisect/*`, that no branch or
 * remote-tracking ref reaches.
 */
function unreached(root: string): string[] {
	const own = git(root, ["for-each-ref", "--format=%(objectname)", "refs/worktree", "refs/bisect", "refs/rewritten"]);
	const tips = new Set([git(root, ["rev-parse", "HEAD"]), ...own.split("\n").filter(Boolean)]);
	return [...tips].filter((tip) => git(root, ["rev-list", "-n1", tip, "--not", "--branches", "--remotes"]));
}

/** Refuses an ignored path holding a nested repository or worktree, whose commits and files are work rather than build output. */
function nestedIgnored(root: string, modules: string[]): void {
	for (const repository of [root, ...modules])
		for (const change of changes(repository, true)) {
			const nested = repositoryWithin(join(repository, change.slice(3)));
			if (nested) throw new Error(`ignored path holds a Git repository or worktree: ${nested}`);
		}
}

/** Whether the forge merged a change, such as a squash-merged PR, whose head is or descends from `commit`. */
export type Merged = (repository: string, commit: string) => Promise<boolean>;

/** Free and total bytes of the filesystem holding a path. */
export type Space = (path: string) => { free: number; total: number };
const statfsSpace: Space = (path) => {
	const fs = statfsSync(path);
	return { free: Number(fs.bavail) * Number(fs.bsize), total: Number(fs.blocks) * Number(fs.bsize) };
};

/** Free space kept beyond a new checkout's reserve, so concurrent builds do not run the host into ENOSPC. */
export function floor(total: number): number {
	return Math.min(Math.floor(total * 0.05), 20 * 2 ** 30);
}

/** A checkout `prune` left in place, and why. */
export interface Kept {
	path: string;
	reason: string;
}
/** What a prune removed and kept. */
export interface Pruned {
	removed: string[];
	kept: Kept[];
}

/** How long a released checkout stays before pruning may remove it, so a subagent's parent can read the workspace it kept. */
export const IDLE_MS = 60 * 60 * 1000;

/** A checkout that stopped being prunable before its removal. */
class Ineligible extends Error {}

/** The canonical working directories of this user's processes, or `undefined` where the host cannot tell. */
export type Processes = () => Set<string> | undefined;
/** Linux reads /proc, macOS asks lsof; other hosts, or a failed lsof, cannot tell. */
export const processDirectories: Processes = () => {
	const found = new Set<string>();
	if (process.platform === "linux") {
		for (const pid of readdirSync("/proc")) {
			if (!/^[0-9]+$/.test(pid)) continue;
			try {
				found.add(realpathSync(`/proc/${pid}/cwd`));
			} catch {
				// Another user's process, or one that exited.
			}
		}
		return found;
	}
	if (process.platform === "darwin") {
		let listing: string;
		try {
			listing = execFileSync("lsof", ["-a", "-d", "cwd", "-Fn", "-u", String(process.getuid?.())], {
				encoding: "utf8",
			});
		} catch {
			// This process always matches, so any failure, exit 1 included, leaves the listing incomplete.
			return undefined;
		}
		// The kernel reports each cwd already resolved. Resolving it again would touch other apps' directories, where
		// macOS privacy protection fails or blocks the call, such as under ~/Library/Containers.
		for (const line of listing.split("\n")) if (line.startsWith("n")) found.add(line.slice(1));
		return found;
	}
	return undefined;
};
/** The first working directory at or under `path`. */
function within(directories: Set<string>, path: string): string | undefined {
	return [...directories].find((cwd) => cwd === path || cwd.startsWith(path + sep));
}
/** Git's in-progress operations a removal would discard, such as a rebase's autostash. */
const OPERATIONS = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "rebase-merge", "rebase-apply"];
/** Throws when the checkout at `path` is mid-operation. */
function notMidOperation(path: string): void {
	const operation = OPERATIONS.find((name) =>
		existsSync(git(path, ["rev-parse", "--path-format=absolute", "--git-path", name])),
	);
	if (operation) throw new Error(`an operation is in progress: ${operation}`);
}

/**
 * Allocated blocks, including ignored build output; symlinks are never traversed and hard links count once.
 * Paths in `skip` are left out with everything under them.
 */
export function diskUsage(path: string, seen = new Set<string>(), skip = new Set<string>()): number {
	if (skip.has(path)) return 0;
	const stat = entry(path);
	if (!stat) return 0;
	if (stat.nlink > 1 && !stat.isDirectory()) {
		const inode = `${stat.dev}:${stat.ino}`;
		if (seen.has(inode)) return 0;
		seen.add(inode);
	}
	// Allocated blocks, not logical length, so sparse files are not overcharged. Windows reports no blocks.
	let bytes = process.platform === "win32" ? stat.size : stat.blocks * 512;
	if (stat.isDirectory()) for (const child of readdirSync(path)) bytes += diskUsage(join(path, child), seen, skip);
	return bytes;
}

/**
 * The first repository or linked worktree, marked by a `.git` entry, or bare repository, holding `HEAD`,
 * `objects/`, and `refs/`, at or under `path`; symlinks are never followed.
 */
function repositoryWithin(path: string): string | undefined {
	if (!entry(path)?.isDirectory()) return undefined;
	const children = readdirSync(path, { withFileTypes: true });
	const has = (name: string, directory: boolean) =>
		children.some((child) => child.name === name && (directory ? child.isDirectory() : child.isFile()));
	if (children.some((child) => child.name === ".git")) return path;
	if (has("HEAD", false) && has("objects", true) && has("refs", true)) return path;
	for (const child of children) {
		const found = child.isDirectory() ? repositoryWithin(join(path, child.name)) : undefined;
		if (found) return found;
	}
	return undefined;
}

/** The repository's main checkout, which every linked worktree of it shares, from any path inside one. */
export function mainCheckout(path: string): string {
	const [main] = git(path, ["worktree", "list", "--porcelain", "-z"]).split("\0\0");
	const lines = main?.split("\0") ?? [];
	const found = lines.find((line) => line.startsWith("worktree "))?.slice(9);
	if (!found || lines.includes("bare")) throw new Error(`repository has no main checkout: ${path}`);
	// Git lists an absorbed submodule's store as its main worktree; core.worktree
	// still names the actual checkout relative to that store.
	if (canonical(found) === canonical(git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"])))
		return canonical(git(path, ["--git-dir", found, "rev-parse", "--show-toplevel"]));
	return canonical(found);
}

/** The `.worktrees/` name of the checkout for a branch, such as a quest's claim. */
export function branchCheckout(branch: string): string {
	// The hash tells apart branches that differ only where the name keeps nothing, such as `a/b-c` and `a-b/c`,
	// or past its cut: a filename holds 255 bytes, which a long branch would overflow.
	const readable = branch.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 100);
	return `${readable}-${createHash("sha256").update(branch).digest("hex").slice(0, 8)}`;
}

/** Directories holding other checkouts, which neither count toward a checkout's size nor become its scratch. */
const CHECKOUTS = [".worktrees", ".claude"];

/**
 * Defaults for a checkout of `main`'s repository when its creator gives only a name. The scratch is
 * `main`'s top-level ignored entries, leaving out the directories that hold checkouts and any entry
 * holding a nested repository, whose commits are work rather than scratch. The reserve is `main`'s
 * disk usage without its Git directory and the checkouts under it.
 */
export function derivedDefaults(main: string): { reserve: number; scratch: string[] } {
	const names = readdirSync(main).filter((name) => name !== ".git" && !CHECKOUTS.includes(name));
	const matched = names.length ? ignored(main, names) : new Set<string>();
	const scratch = names.filter((name) => matched.has(name) && !repositoryWithin(join(main, name))).sort();
	const skip = new Set([join(main, ".git"), join(main, ".worktrees"), join(main, ".claude", "worktrees")]);
	// A new checkout clones its own module stores, about the size of the main checkout's.
	const modules = git(main, ["rev-parse", "--path-format=absolute", "--git-path", "modules"]);
	return { reserve: Math.max(1, diskUsage(main, new Set(), skip) + diskUsage(modules)), scratch };
}

/**
 * This directory lock holds one file named for its owner. It is created whole by a
 * rename, which fails while a non-empty lock exists. A dead owner's lock is reclaimed by unlinking
 * that exact owner file, so a reclaimer can never remove a lock some later owner took. A lock held
 * from another host, such as on a shared config volume, fails at once: this host cannot tell whether
 * that owner is gone, so waiting on it could hang forever.
 */
export function acquire(lock: string, resource = "worktree registry"): string {
	const token = randomUUID();
	const staging = `${lock}.${token}`;
	mkdirSync(staging, { mode: 0o700 });
	try {
		writeFileSync(join(staging, `${token}.json`), JSON.stringify(currentOwner()), { mode: 0o600 });
		let released = 0;
		for (;;) {
			try {
				renameSync(staging, lock);
				return token;
			} catch (error) {
				// A holder may release between the failed rename and this check, so try again; a rename that
				// keeps failing with no lock in the way is a real error.
				if (!existsSync(lock)) {
					if (++released > 5) throw error;
					continue;
				}
			}
			let holders: string[];
			try {
				holders = readdirSync(lock);
			} catch (error) {
				if (code(error) === "ENOENT") continue;
				throw error;
			}
			const holder = holders[0];
			if (holder !== undefined) {
				let owner: Owner;
				try {
					owner = JSON.parse(readFileSync(join(lock, holder), "utf8"));
				} catch (error) {
					if (code(error) === "ENOENT") continue;
					throw error;
				}
				if (owner.host !== hostname())
					throw new Error(
						`${resource} is locked by process ${owner.pid} on another host (${owner.host ?? "unknown"}); remove ${lock} once that process is gone`,
					);
				if (alive(owner)) throw new Busy(`${resource} is locked by process ${owner.pid}: ${lock}`);
				try {
					unlinkSync(join(lock, holder));
				} catch (error) {
					if (code(error) !== "ENOENT") throw error;
				}
			}
			// An empty lock is mid-release or reclaimed; a later owner's file makes this fail instead.
			try {
				rmdirSync(lock);
			} catch (error) {
				if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(code(error) ?? "")) throw error;
			}
		}
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}
export function unlock(lock: string, token: string): void {
	unlinkSync(join(lock, `${token}.json`));
	try {
		rmdirSync(lock);
	} catch (error) {
		if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(code(error) ?? "")) throw error;
	}
}

/** The state directory shared by commands that read or update the worktree registry. */
export const worktreeHome = (env: NodeJS.ProcessEnv) =>
	env.QUEST_WORKTREE_HOME ?? join(env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "quest", "worktrees");

function matchingWorktrees(
	records: WorktreeRecord[],
	id: string,
	cwd: string | null = process.cwd(),
): WorktreeRecord[] {
	if (id === "") return [];
	const exact = records.find((item) => item.id === id);
	if (exact !== undefined) return [exact];
	const named = records.filter((item) => item.name === id);
	if (named.length > 0) return named;
	if (cwd === null && !isAbsolute(id)) return [];
	const target = canonical(cwd === null ? id : resolve(cwd, id));
	const located = records.find((item) => canonical(item.path) === target);
	return located === undefined ? [] : [located];
}

/** Read a uniquely named checkout's path without reconciling or changing the registry. */
export function worktreePath(
	id: string | undefined,
	env = process.env,
	cwd: string | null = process.cwd(),
): string | null {
	if (id === undefined) return null;
	try {
		// Registry writes are atomic, so an observer does not need the writer's lock.
		const registry = JSON.parse(readFileSync(join(worktreeHome(env), "registry.json"), "utf8")) as Registry;
		if (registry.version !== 1) return null;
		const matches = matchingWorktrees(registry.records, id, cwd);
		const record = matches.length === 1 ? matches[0] : undefined;
		return record && record.phase !== "creating" && existsSync(join(record.path, ".git")) ? record.path : null;
	} catch {
		return null;
	}
}

/** Every checkout of this user and host is recorded in one registry across repositories. */
export class Worktrees {
	readonly home: string;
	private readonly merged: Merged;
	private readonly space: Space;
	private readonly inUse: (path: string) => boolean;
	private readonly processes: Processes;
	private readonly now: () => number;
	/**
	 * `merged` lets pruning reclaim squash-merged checkouts, `inUse` names checkouts another tool still uses, such
	 * as one a `quest agent` turn ran in, `processes` lists where this user's processes work, `space` reads free disk
	 * space, and `now` the clock.
	 */
	constructor(
		home = worktreeHome(process.env),
		private readonly scopes: Scopes = hostScopes(home),
		{
			merged = async () => false,
			inUse = () => false,
			processes = processDirectories,
			space = statfsSpace,
			now = Date.now,
		}: {
			merged?: Merged;
			inUse?: (path: string) => boolean;
			processes?: Processes;
			space?: Space;
			now?: () => number;
		} = {},
	) {
		mkdirSync(home, { recursive: true, mode: 0o700 });
		this.home = realpathSync(home);
		this.merged = merged;
		this.inUse = inUse;
		this.processes = processes;
		this.space = space;
		this.now = now;
	}
	/**
	 * A checkout pruning may remove: released at least {@link IDLE_MS} ago, with no supervised run, no live Claude
	 * Code session, no process of this user working in it, and no other tool holding it.
	 */
	private reclaimable(record: WorktreeRecord, busy: Set<string>): boolean {
		return (
			record.phase === "released" &&
			this.now() - (record.released ?? 0) >= IDLE_MS &&
			!record.runs.length &&
			!inSession(record) &&
			within(busy, canonical(record.path)) === undefined &&
			!this.inUse(canonical(record.path))
		);
	}
	/** Throws on a host where this registry cannot supervise a run. */
	check(): void {
		this.scopes.check();
	}
	/** Every operation first reconciles runs whose supervisor and processes are gone. */
	private locked<T>(action: (registry: Registry) => T): T {
		const lock = join(this.home, "lock");
		const token = acquire(lock);
		try {
			const file = join(this.home, "registry.json");
			const registry: Registry = existsSync(file)
				? JSON.parse(readFileSync(file, "utf8"))
				: { version: 1, records: [] };
			if (registry.version !== 1) throw new Error("unsupported worktree registry version");
			try {
				this.reconcile(registry);
				return action(registry);
			} finally {
				save(file, registry);
			}
		} finally {
			unlock(lock, token);
		}
	}
	/** Waits out another live holder, whose critical sections are short; a dead one is reclaimed. */
	private async lockedWait<T>(action: (registry: Registry) => T): Promise<T> {
		for (;;) {
			try {
				return this.locked(action);
			} catch (error) {
				if (!(error instanceof Busy)) throw error;
			}
			await sleep(100);
		}
	}
	/** Names are unique per repository, so a name that several repositories use needs the ID or path. */
	private find(registry: Registry, id: string): WorktreeRecord {
		const named = matchingWorktrees(registry.records, id);
		if (named.length > 1)
			throw new Error(
				`worktree name is used in several repositories; give the ID or path instead: ${named.map((item) => `${item.id} (${item.repository})`).join(", ")}`,
			);
		if (!named[0]) throw new Error(`unknown worktree: ${id}`);
		return named[0];
	}
	/** Unknown counts as running, so scratch is never deleted under a process that may use it. */
	private running(run: Run): boolean {
		if (alive(run.owner)) return true;
		try {
			const live = this.scopes.live(run.unit);
			delete run.failure;
			return live;
		} catch (error) {
			run.failure = `cannot inspect supervised run ${run.unit}: ${message(error)}`;
			return true;
		}
	}
	/** Drops finished runs a crashed supervisor left behind, and releases a checkout no run or session remains in. */
	private reconcile(registry: Registry): void {
		for (const record of [...registry.records]) {
			if (!record.runs.length) continue;
			record.runs = record.runs.filter((run) => this.running(run));
			if (!record.runs.length && !inSession(record)) this.settle(registry, record);
		}
	}
	private idle(record: WorktreeRecord): void {
		if (record.runs.length)
			throw new Error(
				`supervised runs are live in this checkout: ${record.runs.map((run) => run.unit).join(", ")}`,
			);
	}
	/** Releases a checkout whose last run or session stopped, keeping it reserved and noting why on failure. */
	private settle(registry: Registry, record: WorktreeRecord, keep: readonly string[] = []): void {
		try {
			this.scrub(registry, record, keep);
			delete record.failure;
		} catch (error) {
			record.failure = `release failed; the checkout stays reserved: ${message(error)}`;
		}
	}
	/**
	 * Refuses a reserve the filesystem holding `parent` has no free space for beyond the {@link floor}. Concurrent
	 * builds filling the disk between admissions are not accounted for.
	 */
	private admit(reserve: number, parent: string, pruned: Pruned & { reclaimed: number }): void {
		const { free, total } = this.space(parent);
		const kept = floor(total);
		if (free < reserve + kept)
			throw new Error(
				`insufficient free space for the reserve: ${free} bytes free after pruning ${pruned.removed.length} idle checkouts reclaimed ${pruned.reclaimed} bytes, ` +
					`but the reserve of ${reserve} bytes needs ${kept} more kept free; remove finished checkouts with quest worktree prune --all or quest worktree remove`,
			);
	}
	status(): { records: WorktreeRecord[] } {
		return this.locked((registry) => ({ records: registry.records }));
	}
	/** A registered checkout at this exact canonical path, still owned by its recorded Git worktree. */
	registered(path: string): WorktreeRecord | undefined {
		return this.locked((registry) => {
			const record = registry.records.find((record) => record.path === path);
			return record && this.owned(record) ? record : undefined;
		});
	}
	/** `scratch` names the ignored paths release deletes, such as dependencies and build output. */
	async create(
		root: string,
		name: string,
		reserve: number,
		ref = "HEAD",
		scratch: string[] = [],
	): Promise<WorktreeRecord> {
		const space = this.space(root);
		const before = space.free;
		// Routine cleanup is `quest worktree prune`; creation prunes only when it could not admit the reserve otherwise,
		// so a reservation with room to spare is taken before create returns, without inspecting idle checkouts.
		const pruned: Pruned =
			Number.isSafeInteger(reserve) && before < reserve + floor(space.total)
				? await this.prune()
				: { removed: [], kept: [] };
		const reclaimed = Math.max(0, this.space(root).free - before);
		const record = await this.lockedWait((registry) => {
			if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name))
				throw new Error("name must contain only letters, digits, dots, underscores, or hyphens");
			if (!Number.isSafeInteger(reserve) || reserve <= 0)
				throw new Error("reserve must be a positive safe integer in bytes, including expected build growth");
			const declared = scratch.map(childPath);
			const repository = canonical(git(root, ["rev-parse", "--show-toplevel"]));
			if (registry.records.some((item) => item.name === name && item.repository === repository))
				throw new Error(
					`worktree name already exists in this repository; use restore or another name: ${name}`,
				);
			const path = join(repository, ".worktrees", name);
			mkdirSync(dirname(path), { recursive: true });
			exclude(repository);
			if (existsSync(path)) throw new Error(`refusing to adopt an existing checkout: ${path}`);
			this.admit(reserve, dirname(path), { ...pruned, reclaimed });
			const record: WorktreeRecord = {
				id: randomUUID(),
				name,
				repository,
				path,
				reserve,
				scratch: declared,
				runs: [],
				phase: "creating",
				creator: currentOwner(),
			};
			registry.records.push(record);
			save(join(this.home, "registry.json"), registry); // Reservation survives a crash in git.
			try {
				git(repository, [
					"worktree",
					"add",
					"--detach",
					"--lock",
					"--reason",
					`quest worktree ${record.id}`,
					path,
					ref,
				]);
				return record;
			} catch (error) {
				record.failure = String(error);
				delete record.creator;
				throw error;
			}
		});
		try {
			// Cloning can need the network; the record stays reserved without holding the shared lock.
			if (gitlinks(record.path).length) await gitAsync(record.path, ...SUBMODULE_UPDATE);
			for (const module of submodules(record.path)) {
				const untracked = (ref: string) => git(module, ["rev-list", "-n1", ref, "--not", "--remotes"]);
				const fetch = (refs: string[]) =>
					gitAsync(module, ["fetch", "--no-tags", "--no-write-fetch-head", "origin", ...refs]);
				// Named tag refs work even when the server refuses unadvertised SHA wants.
				// Keep preservation refs outside origin's branch-prune namespace.
				const tags = git(module, ["for-each-ref", "--format=%(refname)", "refs/tags"])
					.split("\n")
					.filter(Boolean)
					.filter(untracked);
				if (tags.length)
					await fetch(
						tags.map((tag) => `${tag}:refs/remotes/quest-pins/tags/${tag.slice("refs/tags/".length)}`),
					);
				const tips = [
					...new Set([
						git(module, ["rev-parse", "HEAD"]),
						...git(module, ["for-each-ref", "--format=%(objectname)"]).split("\n").filter(Boolean),
					]),
				].filter(untracked);
				// A pin update may have fetched only a SHA, without an advertised branch or tag.
				if (tips.length) await fetch(tips.map((tip) => `${tip}:refs/remotes/quest-pins/commits/${tip}`));
			}
			return await this.lockedWait((registry) => {
				const current = this.find(registry, record.id);
				if (!this.owned(current)) throw new Error(`checkout disappeared during creation: ${record.path}`);
				current.phase = "active";
				delete current.creator;
				return current;
			});
		} catch (error) {
			await this.lockedWait((registry) => {
				const current = this.find(registry, record.id);
				current.failure = String(error);
				delete current.creator;
			});
			throw error;
		}
	}

	/** Refuses unless this record exclusively owns the checkout; false once Git and the disk both lack it. */
	private owned(record: WorktreeRecord): boolean {
		const path = canonical(record.path);
		const registered = checkouts(record.repository).find((entry) => entry.path === path);
		if (!registered && !existsSync(path)) return false;
		// Canonical paths follow a replaced root to its target, so ask the checkout on disk for its lock.
		const lock = existsSync(path) ? lockReason(record.path) : registered?.locked;
		if (lock !== `quest worktree ${record.id}`)
			throw new Error(
				"checkout ownership/lock changed; use the owning tool, never adopt or remove a shared checkout",
			);
		return true;
	}
	/**
	 * Deletes only the declared scratch, which Git must ignore and which holds no tracked files.
	 * The checkout, its Git state, and untracked source stay in place. A checkout that Git and the
	 * disk both lack, such as one removed with `git worktree remove`, drops its record instead.
	 */
	/** `keep` names declared scratch paths to leave in place this time. */
	private scrub(registry: Registry, record: WorktreeRecord, keep: readonly string[] = []): void {
		if (!this.owned(record)) {
			registry.records.splice(registry.records.indexOf(record), 1);
			return;
		}
		interrupted(record);
		const root = canonical(record.path);
		// Reruns skip pruned paths.
		const paths = record.scratch.filter((path) => !keptPath(path, keep) && present(root, path));
		const admin = entry(join(root, ".git"));
		for (const path of paths) {
			// Case folding and other platform aliases can still name the checkout's .git entry.
			const stat = entry(join(root, path));
			if (admin && stat?.dev === admin.dev && stat.ino === admin.ino)
				throw new Error(`scratch path is the checkout's .git entry: ${path}`);
		}
		if (paths.length) {
			const modules = submodules(root).sort((a, b) => b.length - a.length);
			for (const path of paths) {
				const absolute = join(root, path);
				const owner = modules.find((module) => absolute.startsWith(module + sep)) ?? root;
				const local = relative(owner, absolute).split(sep).join("/");
				// icase covers filesystem aliases of tracked paths on case-insensitive hosts.
				const tracked = git(owner, ["ls-files", "-z", "--", `:(literal,icase)${local}`])
					.split("\0")
					.filter(Boolean);
				if (tracked.length)
					throw new Error(`scratch includes tracked files: ${tracked.slice(0, 20).join(", ")}`);
				if (!ignored(owner, [local]).has(local)) throw new Error(`scratch must be ignored by Git: ${path}`);
			}
			// Another repository or checkout, such as one created inside this one, is work rather than scratch.
			const registered = checkouts(record.repository)
				.map((checkout) => checkout.path)
				.filter((path) => path !== root);
			for (const path of paths) {
				// A symlink is unlinked rather than followed, whatever it points to.
				if (entry(join(root, path))?.isSymbolicLink()) continue;
				const target = canonical(join(root, path));
				const nested =
					registered.find((checkout) => checkout === target || checkout.startsWith(target + sep)) ??
					repositoryWithin(join(root, path));
				if (nested) throw new Error(`scratch contains a Git repository or worktree: ${path} holds ${nested}`);
			}
			// Removal unlinks symlinks rather than following them; force skips paths an overlapping parent removed.
			for (const path of paths) rmSync(join(root, path), { recursive: true, force: true });
		}
		record.phase = "released";
		record.released = this.now();
	}
	/**
	 * Prunes the scratch declared at creation, except the paths in `keep`, which removal still deletes;
	 * refuses while a supervised run may still use it.
	 */
	release(id: string, keep: readonly string[] = []): WorktreeRecord {
		return this.locked((registry) => {
			const record = this.find(registry, id);
			this.idle(record);
			this.scrub(registry, record, keep);
			delete record.failure;
			return record;
		});
	}
	/**
	 * Deletes a finished checkout and drops its record after checking files and commits recursively. Refuses while supervised runs
	 * are live, and refuses a checkout holding modified or untracked files, an ignored path holding a
	 * repository or worktree, or a commit no branch or remote-tracking ref reaches. Such a commit counts as
	 * preserved only when `merged` reports a merged change that holds it. Every other ignored path is scratch.
	 */
	remove(id: string, merged: Merged = this.merged): Promise<WorktreeRecord> {
		return this.removal(id, merged, () => {});
	}
	/** `eligible` throws, under each locked pass, when the record may not be removed. */
	private async removal(
		id: string,
		merged: Merged,
		eligible: (record: WorktreeRecord) => void,
	): Promise<WorktreeRecord> {
		// The forge is asked outside the lock; the locked pass below inspects the checkout again.
		const pending = this.locked((registry) => {
			const record = this.find(registry, id);
			eligible(record);
			this.idle(record);
			if (!this.owned(record)) return [];
			interrupted(record);
			const root = canonical(record.path);
			clean(root);
			return unreached(root).map((commit) => ({ repository: record.repository, commit }));
		});
		const landed = new Set<string>();
		for (const { repository, commit } of pending) if (await merged(repository, commit)) landed.add(commit);
		return this.locked((registry) => {
			const record = this.find(registry, id);
			eligible(record);
			this.idle(record);
			const drop = () => registry.records.splice(registry.records.indexOf(record), 1);
			if (!this.owned(record)) {
				drop();
				return record;
			}
			interrupted(record);
			const root = canonical(record.path);
			const { modules, stores } = clean(root);
			const kept = unreached(root).filter((commit) => !landed.has(commit));
			if (kept.length)
				throw new Error(
					`commits that no branch or remote-tracking ref reaches, and no merged change holds: ${kept.join(", ")}`,
				);
			nestedIgnored(root, modules);
			const reason = `quest worktree ${record.id}`;
			git(record.repository, ["worktree", "unlock", record.path]);
			try {
				// Git requires --force for initialized submodules. The recursive checks above
				// cover their files and every module store, including deinitialized modules.
				git(record.repository, [
					"worktree",
					"remove",
					...(stores.size || modules.length ? ["--force"] : []),
					record.path,
				]);
			} catch (error) {
				try {
					git(record.repository, ["worktree", "lock", "--reason", reason, record.path]);
				} catch (relock) {
					throw new Error(`${message(error)}; locking the checkout again failed: ${message(relock)}`);
				}
				throw error;
			}
			drop();
			return record;
		});
	}
	/**
	 * Removes every idle released checkout, one with no supervised run and no live Claude Code session, as
	 * `remove` does, keeping each that `remove` refuses. With `all`, also removes the other linked Git worktrees
	 * of `repository` that no tool has locked or uses, no process works in, whose files are clean with no initialized
	 * submodules, and whose HEAD the remote's default branch or a merged change holds.
	 */
	async prune(all?: { repository: string }): Promise<Pruned> {
		const removed: string[] = [];
		const kept: Kept[] = [];
		const busy = this.processes();
		// A host that cannot tell which processes use a checkout prunes none automatically.
		const candidates =
			busy === undefined
				? []
				: await this.lockedWait((registry) =>
						registry.records
							.filter((record) => this.reclaimable(record, busy))
							.map(({ id, path }) => ({ id, path })),
					);
		for (const { id, path } of candidates) {
			try {
				await waiting(() =>
					this.removal(id, this.merged, (record) => {
						const busy = this.processes();
						if (busy === undefined || !this.reclaimable(record, busy)) throw new Ineligible();
						// A checkout deleted by hand has no operation left; its record still drops.
						if (existsSync(record.path)) notMidOperation(record.path);
					}),
				);
				removed.push(path);
			} catch (error) {
				if (!(error instanceof Ineligible)) kept.push({ path, reason: message(error) });
			}
		}
		if (all) await this.external(all.repository, removed, kept);
		return { removed, kept };
	}
	private async external(repository: string, removed: string[], kept: Kept[]): Promise<void> {
		const main = mainCheckout(repository);
		if (this.processes() === undefined)
			throw new Error(`cannot tell which processes use a checkout on ${process.platform}`);
		const owned = new Set(
			await this.lockedWait((registry) => registry.records.map((record) => canonical(record.path))),
		);
		let base: string | undefined;
		try {
			base = git(main, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/HEAD^{commit}"]);
		} catch (error) {
			if (!(error instanceof GitError)) throw error;
		}
		/** The checkout's HEAD and private tips, refusing one in use, changed, or mid-operation. */
		const inspect = (path: string, locked: string | undefined): Set<string> => {
			if (locked !== undefined) throw new Error(`locked by its owner: ${locked || "no reason given"}`);
			const busy = this.processes();
			if (busy === undefined) throw new Error("cannot tell which processes use it");
			const user = within(busy, path);
			if (user) throw new Error(`a process works in ${user}`);
			if (this.inUse(path)) throw new Error("another tool still uses it");
			notMidOperation(path);
			const { modules } = clean(path);
			if (modules.length) throw new Error("holds initialized submodules; remove it by hand");
			nestedIgnored(path, modules);
			return new Set([git(path, ["rev-parse", "HEAD"]), ...unreached(path)]);
		};
		for (const { path, locked } of checkouts(main)) {
			if (path === main || owned.has(path) || !existsSync(path)) continue;
			try {
				const tips = inspect(path, locked);
				for (const tip of tips) {
					const landed =
						(base !== undefined && succeeds(path, ["merge-base", "--is-ancestor", tip, base])) ||
						(await this.merged(main, tip));
					if (!landed)
						throw new Error(`${tip} is on neither the remote's default branch nor a merged change`);
				}
				// The forge lookup gave another tool time to resume the checkout.
				const now = inspect(path, checkouts(main).find((entry) => entry.path === path)?.locked);
				if ([...now].some((tip) => !tips.has(tip))) throw new Error("the checkout changed while pruning");
				git(main, ["worktree", "remove", path]);
				removed.push(path);
			} catch (error) {
				kept.push({ path, reason: message(error) });
			}
		}
	}
	/**
	 * Ends the processes a crashed supervisor left in this checkout's scopes; reconciliation then
	 * releases the checkout once no run remains. Runs whose supervisor is alive are left to it, and
	 * reported as a failure once the crashed ones are stopped.
	 */
	async stop(id: string): Promise<WorktreeRecord> {
		const orphans = this.locked((registry) =>
			this.find(registry, id)
				.runs.filter((run) => !alive(run.owner))
				.map((run) => run.unit),
		);
		for (const unit of orphans) await this.scopes.stop(unit);
		return this.lockedWait((registry) => {
			const record = this.find(registry, id);
			const supervised = record.runs.filter((run) => alive(run.owner));
			if (supervised.length)
				throw new Error(
					`runs whose supervisor is alive are left to it; signal it instead: ${supervised.map((run) => `${run.unit} (process ${run.owner.pid} on ${run.owner.host})`).join(", ")}`,
				);
			return record;
		});
	}
	/** Marks the released checkout active; the caller then reinstalls or rebuilds its scratch. */
	restore(id: string): WorktreeRecord {
		return this.locked((registry) => {
			const record = this.find(registry, id);
			if (!this.owned(record)) throw new Error(`checkout is missing; release drops its record: ${record.path}`);
			this.activate(record);
			return record;
		});
	}
	/**
	 * Binds the checkout to `agent` unless another is already bound, or clears the binding without one,
	 * and returns the record with the agent it now holds.
	 */
	bind(id: string, agent?: string): WorktreeRecord {
		return this.locked((registry) => {
			const record = this.find(registry, id);
			if (agent === undefined) delete record.agent;
			else record.agent ??= agent;
			return record;
		});
	}
	/** The checkouts a Claude Code session created or started in. */
	held(session: string): WorktreeRecord[] {
		return this.locked((registry) => registry.records.filter((record) => record.sessions?.[session] !== undefined));
	}
	/**
	 * Marks a Claude Code session running in the checkout, which makes it a session's checkout, and marks
	 * it active again. Returns the record as it was, whose phase and failure tell whether a release deleted scratch.
	 */
	attach(id: string, session: string): WorktreeRecord {
		return this.locked((registry) => {
			const record = this.find(registry, id);
			if (!this.owned(record)) throw new Error(`checkout is missing; release drops its record: ${record.path}`);
			const before = structuredClone(record);
			this.activate(record);
			record.sessions = { ...record.sessions, [session]: true };
			delete record.failure;
			return before;
		});
	}
	/**
	 * Marks a session ended in every checkout it runs in. Unless `release` is false, a checkout no session or
	 * supervised run still uses is then released, keeping `keep`. The release is recorded as a failure
	 * first, so one cut short leaves the checkout reserved and saying so until a release or session finishes it.
	 */
	async detach(session: string, release: boolean, keep: readonly string[] = []): Promise<void> {
		const pending = await this.lockedWait((registry) =>
			registry.records.flatMap((record) => {
				if (!record.sessions?.[session]) return [];
				record.sessions[session] = false;
				if (!release || inSession(record) || record.runs.length || record.phase !== "active") return [];
				record.failure =
					"release was cut short when its last Claude Code session ended; the checkout stays reserved until " +
					"`quest worktree release` or a session starting in it finishes";
				return [record.id];
			}),
		);
		// One lock per checkout, so concurrent hooks wait out a short critical section rather than every release.
		for (const id of pending)
			await this.lockedWait((registry) => {
				const record = registry.records.find((item) => item.id === id);
				// A session or supervised run that started in between keeps the checkout.
				if (!record) return;
				if (!inSession(record) && !record.runs.length) this.settle(registry, record, keep);
				else delete record.failure;
			});
	}
	private activate(record: WorktreeRecord): void {
		if (record.phase === "active") return;
		if (record.phase !== "released") throw new Error(`cannot use a ${record.phase} checkout`);
		record.phase = "active";
	}
	/**
	 * Runs a command in the checkout, restoring it first when released. Once the command and every
	 * descendant have stopped, and no other run remains, its declared scratch is pruned. Resolves
	 * with the command's status; a failed release is recorded and leaves the checkout reserved.
	 */
	/** `directory`, at or below the checkout, is where the command starts; the checkout's root by default. */
	async run(
		id: string,
		command: string[],
		options?: RunOptions & { keep?: readonly string[]; directory?: string },
	): Promise<{ code: number; failure?: string }> {
		this.scopes.check();
		const run: Run = { unit: `quest-worktree-${randomUUID()}.scope`, owner: currentOwner() };
		const register = (registry: Registry) => {
			const record = this.find(registry, id);
			if (!this.owned(record)) throw new Error(`checkout is missing; release drops its record: ${record.path}`);
			const cwd = options?.directory ?? record.path;
			if (cwd !== record.path && !canonical(cwd).startsWith(canonical(record.path) + sep))
				throw new Error(`${cwd} is not inside the checkout ${record.path}`);
			this.activate(record);
			record.runs.push(run); // Recorded before the scope exists, so a crash is reconciled.
			return { id: record.id, cwd };
		};
		let record: { id: string; cwd: string };
		try {
			record = this.locked(register);
		} catch (error) {
			if (!(error instanceof Busy)) throw error;
			await sleep(100);
			record = await this.lockedWait(register);
		}
		// The command runs in this checkout, where a location inherited from a Git hook names the wrong repository.
		const env = discoveryEnv(options?.env);
		const result = await this.scopes.run(run.unit, record.cwd, command, { ...options, env }).then(
			(code) => ({ code }),
			(error: unknown) => ({ error }),
		);
		// Waits out a busy lock rather than failing: the run's record keeps its scratch until this lands.
		const failure = await this.lockedWait((registry) => {
			const current = registry.records.find((item) => item.id === record.id);
			if (!current) return undefined;
			// Reconciliation drops a retained run once this process exits and its scope is empty.
			const retained = current.runs.find((item) => item.unit === run.unit);
			if (retained && "error" in result && result.error instanceof Retained)
				retained.failure = result.error.message;
			else current.runs = current.runs.filter((item) => item.unit !== run.unit);
			// A command that never started, such as on a host without a user manager, keeps its scratch.
			// A Claude Code session still in the checkout keeps its scratch; the session's end releases it.
			if (!current.runs.length && !inSession(current) && "code" in result)
				this.settle(registry, current, options?.keep);
			return current.failure;
		});
		if ("error" in result) throw result.error;
		return { code: result.code, failure };
	}
}
