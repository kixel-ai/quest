// Git checkouts under a shared disk budget. Release prunes declared scratch in place, by hand or
// once the last supervised run in the checkout stops. Remove deletes a checkout that holds no unpreserved work,
// counting every ignored path as scratch.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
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
	statSync,
	statfsSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { GitError, discoveryEnv, git } from "./git";
import { type Owner, Retained, type RunOptions, type Scopes, alive, currentOwner, systemdScopes } from "./supervise";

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
	/** The last disk walk of the checkout, in bytes and when it ran (epoch milliseconds), reused until it ages out. */
	footprint?: { bytes: number; at: number };
}
interface Registry {
	version: 1;
	capacity: number;
	records: WorktreeRecord[];
}

/** Another live process holds the registry lock. */
export class Busy extends Error {}

/** Runs a registry operation, waiting out the short critical sections of concurrent hooks and commands. */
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
function gitAsync(root: string, args: string[]): Promise<unknown> {
	return promisify(execFile)("git", ["-C", root, ...args], { env: discoveryEnv(), maxBuffer: 64 * 1024 * 1024 });
}
/** Write `value` as JSON, user-only, replacing `path` atomically. */
export function save(path: string, value: unknown): void {
	const temporary = `${path}.${randomUUID()}.tmp`;
	writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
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
/** The filesystem holding a path, or its nearest existing ancestor. */
function device(path: string): number {
	try {
		return statSync(path).dev;
	} catch (error) {
		if (code(error) !== "ENOENT" || dirname(path) === path) throw error;
		return device(dirname(path));
	}
}
/** One spelling per path: Git prints `C:/...`, Node `C:\...`, and Windows may use 8.3 names. */
export function canonical(path: string): string {
	return existsSync(path) ? realpathSync.native(path) : resolve(path);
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
function childPath(path: string): string {
	const parts = path.split(/[\\/]/);
	if (
		isAbsolute(path) ||
		parts.some((part) => part === ".." || part.toLowerCase() === ".git") ||
		parts.every((part) => part === "" || part === ".") // Names the checkout itself.
	) {
		throw new Error(`expected a relative path without .. or .git: ${path}`);
	}
	return path.replaceAll("\\", "/").replace(/\/$/, "");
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
/**
 * How long admission trusts a recorded footprint. An active checkout charges the larger of its footprint and its
 * reserve, so a stale value matters only once a checkout outgrows its reserve; the free-space check reads the disk
 * live. Ten minutes covers a burst of agent launches, such as a run starting a round of workers, in one walk. Writes
 * into a released checkout, such as a manual build, likewise go uncharged until the walk ages out.
 */
export const FOOTPRINT_TTL_MS = 10 * 60_000;

/** A checkout's disk usage, including the module stores its submodules cloned into its own Git directory. */
function footprint(path: string): number {
	const admin = adminDir(path);
	const seen = new Set<string>();
	return diskUsage(path, seen) + (admin ? diskUsage(join(admin, "modules"), seen) : 0);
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

/** Whether the forge merged a change, such as a squash-merged PR, whose head is or descends from `commit`. */
export type Merged = (repository: string, commit: string) => Promise<boolean>;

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
 * The registry lock is a directory holding one file named for its owner. It is created whole by a
 * rename, which fails while a non-empty lock exists. A dead owner's lock is reclaimed by unlinking
 * that exact owner file, so a reclaimer can never remove a lock some later owner took.
 */
function acquire(lock: string): string {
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
				if (alive(owner))
					throw new Busy(
						`worktree registry is locked by process ${owner.pid} on ${owner.host ?? "an unknown host"}: ${lock}`,
					);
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
function unlock(lock: string, token: string): void {
	unlinkSync(join(lock, `${token}.json`));
	try {
		rmdirSync(lock);
	} catch (error) {
		if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(code(error) ?? "")) throw error;
	}
}

/** All allocations share one registry across repositories for this user/host. */
export class Worktrees {
	readonly home: string;
	constructor(
		home = process.env.QUEST_WORKTREE_HOME ??
			join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "quest", "worktrees"),
		private readonly scopes: Scopes = systemdScopes,
		private readonly now: () => number = Date.now,
	) {
		mkdirSync(home, { recursive: true, mode: 0o700 });
		this.home = realpathSync(home);
	}
	/** Every operation first reconciles runs whose supervisor and processes are gone. */
	private locked<T>(action: (registry: Registry) => T): T {
		const lock = join(this.home, "lock");
		const token = acquire(lock);
		try {
			const file = join(this.home, "registry.json");
			const registry: Registry = existsSync(file)
				? JSON.parse(readFileSync(file, "utf8"))
				: { version: 1, capacity: 0, records: [] };
			if (registry.version !== 1) throw new Error("unsupported worktree registry version");
			for (const record of registry.records) {
				record.scratch ??= [];
				record.runs ??= [];
			}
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
	/** Names are unique per repository, so a name that several repositories use needs the ID. */
	private find(registry: Registry, id: string): WorktreeRecord {
		const byId = registry.records.find((item) => item.id === id);
		if (byId) return byId;
		const named = registry.records.filter((item) => item.name === id);
		if (named.length > 1)
			throw new Error(
				`worktree name is used in several repositories; give the ID instead: ${named.map((item) => `${item.id} (${item.repository})`).join(", ")}`,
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
	/** Releases a checkout whose last run or session stopped, keeping it charged and noting why on failure. */
	private settle(registry: Registry, record: WorktreeRecord, keep: readonly string[] = []): void {
		try {
			this.prune(registry, record, keep);
			delete record.failure;
		} catch (error) {
			record.failure = `release failed; the checkout stays reserved: ${message(error)}`;
		}
	}
	/** Walks the checkout's disk usage now and records it. */
	private measure(record: WorktreeRecord): number {
		const bytes = footprint(record.path);
		// A checkout still cloning its submodules is far from its size, so only a finished one is remembered.
		if (record.phase === "creating") delete record.footprint;
		else record.footprint = { bytes, at: this.now() };
		return bytes;
	}
	/**
	 * Bytes on disk, plus the growth active reservations still expect. Released checkouts keep only
	 * what remains. `local` is the expected growth on the filesystem holding `parent`. A footprint
	 * walked within `FOOTPRINT_TTL_MS` is reused unless `fresh`; a checkout that shrank since then
	 * is over-charged as used and under-charged as growth for at most that long.
	 */
	private usage(registry: Registry, parent?: string, fresh = false): { used: number; growth: number; local: number } {
		const now = this.now();
		const target = parent === undefined ? undefined : device(parent);
		let used = 0;
		let growth = 0;
		let local = 0;
		for (const record of registry.records) {
			const known = record.footprint;
			const bytes =
				!fresh && known && known.at <= now && now - known.at < FOOTPRINT_TTL_MS
					? known.bytes
					: this.measure(record);
			used += bytes;
			if (record.phase === "released") continue;
			const expected = Math.max(0, record.reserve - bytes);
			growth += expected;
			if (target !== undefined && device(record.path) === target) local += expected;
		}
		return { used, growth, local };
	}
	/** An unset capacity leaves admission to the free-space check alone. */
	private admit(registry: Registry, reserve: number, parent: string): void {
		const { used, growth, local } = this.usage(registry, parent);
		if (registry.capacity && used + growth + reserve > registry.capacity)
			throw new Error(
				`disk capacity exceeded: ${used + growth} allocated + ${reserve} requested > ${registry.capacity}`,
			);
		const fs = statfsSync(parent);
		if (Number(fs.bavail) * Number(fs.bsize) < local + reserve)
			throw new Error("insufficient free space after accounting for concurrent build reservations");
	}
	/** Capacity persists; reducing it below existing allocations is rejected. */
	configure(capacity: number): void {
		this.locked((registry) => {
			if (!Number.isSafeInteger(capacity) || capacity <= 0)
				throw new Error("capacity must be a positive safe integer in bytes");
			const { used, growth } = this.usage(registry, undefined, true);
			if (used + growth > capacity) throw new Error("capacity is below existing allocations");
			registry.capacity = capacity;
		});
	}
	status(): { capacity: number; allocated: number; records: WorktreeRecord[] } {
		return this.locked((registry) => {
			const { used, growth } = this.usage(registry, undefined, true);
			return { capacity: registry.capacity, allocated: used + growth, records: registry.records };
		});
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
			this.admit(registry, reserve, dirname(path));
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
			// Cloning can need the network; the reservation stays charged without holding the shared lock.
			// A checkout without submodules skips their list, which would read the index again.
			if (gitlinks(record.path).length) {
				await gitAsync(record.path, ["submodule", "update", "--init", "--recursive"]);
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
	private prune(registry: Registry, record: WorktreeRecord, keep: readonly string[] = []): void {
		if (!this.owned(record)) {
			registry.records.splice(registry.records.indexOf(record), 1);
			return;
		}
		interrupted(record);
		const root = canonical(record.path);
		// Reruns skip pruned paths.
		const paths = record.scratch.filter((path) => !keep.includes(path) && present(root, path));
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
		// The next admission walks what the release left; a walk here could fail the release after it deleted the scratch.
		delete record.footprint;
	}
	/**
	 * Prunes the scratch declared at creation, except the paths in `keep`, which removal still deletes;
	 * refuses while a supervised run may still use it.
	 */
	release(id: string, keep: readonly string[] = []): WorktreeRecord {
		return this.locked((registry) => {
			const record = this.find(registry, id);
			this.idle(record);
			this.prune(registry, record, keep);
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
	async remove(id: string, merged: Merged = async () => false): Promise<WorktreeRecord> {
		// The forge is asked outside the lock; the locked pass below inspects the checkout again.
		const pending = this.locked((registry) => {
			const record = this.find(registry, id);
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
			// Ignored paths are build output, except a nested repository or worktree, whose commits and files are work.
			for (const repository of [root, ...modules])
				for (const change of changes(repository, true)) {
					const nested = repositoryWithin(join(repository, change.slice(3)));
					if (nested) throw new Error(`ignored path holds a Git repository or worktree: ${nested}`);
				}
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
	/** Reserves the released checkout's disk again; the caller then reinstalls or rebuilds its scratch. */
	restore(id: string): WorktreeRecord {
		return this.locked((registry) => {
			const record = this.find(registry, id);
			if (!this.owned(record)) throw new Error(`checkout is missing; release drops its record: ${record.path}`);
			this.activate(registry, record);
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
	 * Marks a Claude Code session running in the checkout, which makes it a session's checkout, and reserves
	 * it again. Returns the record as it was, whose phase and failure tell whether a release deleted scratch.
	 */
	attach(id: string, session: string): WorktreeRecord {
		return this.locked((registry) => {
			const record = this.find(registry, id);
			if (!this.owned(record)) throw new Error(`checkout is missing; release drops its record: ${record.path}`);
			const before = structuredClone(record);
			this.activate(registry, record);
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
	private activate(registry: Registry, record: WorktreeRecord): void {
		if (record.phase === "active") return;
		if (record.phase !== "released") throw new Error(`cannot use a ${record.phase} checkout`);
		this.admit(registry, Math.max(0, record.reserve - this.measure(record)), dirname(record.path));
		record.phase = "active";
	}
	/**
	 * Runs a command in the checkout, restoring it first when released. Once the command and every
	 * descendant have stopped, and no other run remains, its declared scratch is pruned. Resolves
	 * with the command's status; a failed release is recorded and leaves the checkout reserved.
	 */
	async run(id: string, command: string[], options?: RunOptions): Promise<{ code: number; failure?: string }> {
		this.scopes.check();
		const run: Run = { unit: `quest-worktree-${randomUUID()}.scope`, owner: currentOwner() };
		const record = this.locked((registry) => {
			const record = this.find(registry, id);
			if (!this.owned(record)) throw new Error(`checkout is missing; release drops its record: ${record.path}`);
			this.activate(registry, record);
			record.runs.push(run); // Recorded before the scope exists, so a crash is reconciled.
			return { id: record.id, path: record.path };
		});
		// The command runs in this checkout, where a location inherited from a Git hook names the wrong repository.
		const env = discoveryEnv(options?.env);
		const result = await this.scopes.run(run.unit, record.path, command, { ...options, env }).then(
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
			if (!current.runs.length && !inSession(current) && "code" in result) this.settle(registry, current);
			return current.failure;
		});
		if ("error" in result) throw result.error;
		return { code: result.code, failure };
	}
}
