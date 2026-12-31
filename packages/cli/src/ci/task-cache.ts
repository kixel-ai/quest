// `quest test`'s task result cache: a digest of everything a task reads, and the passes recorded under it on this host,
// so a task whose inputs a pass already covered is not run again.
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import {
	type ManifestTask,
	WORKSPACE_LOCKS,
	WORKSPACE_SHARED,
	type WorkspaceKind,
	workspaceRoot,
} from "@kixel-ai/quest-core/manifest";
import { matches } from "@kixel-ai/quest-core/paths";
import { parseToml } from "@kixel-ai/quest-core/toml";
import { parseTaskResult, type TaskResult } from "@kixel-ai/quest-protocol/task-cache";
import { type DiskCache, sqliteCache } from "../sys/disk-cache";
import { privateCacheRoot } from "./shell-cache";
import type { TreeFile } from "./task-tree";

export * from "./cargo-cache";
export * from "./shell-cache";
export * from "./task-tree";

export interface WorkspaceMember {
	name: string;
	/** Workspace members in its dependency closure, including itself, whose unit_inputs and unit_after it inherits. */
	units: string[];
	/** The directories, from the workspace root, whose files it reads, its own and those it depends on. */
	dirs: string[];
	/** The directories only its own tests read, such as its benchmarks. A change there selects no dependent. */
	local: string[];
	/**
	 * Its directory, where each member's own `isTestEntry` files reach no dependent, so that it reads none of another
	 * member's but those the task's inputs or unit_inputs name; null where a member's tests are its dependents' too.
	 */
	testsIn: string | null;
	/** Paths outside its directories it reads: files, directories, or an import's path without its extension. */
	reads: string[];
	/** Each registry, git, or lock package it depends on, as its digest names it. */
	packages: string[];
	/** Directories of path dependencies its workspace's listing leaves out, which no digest can name. */
	unlisted: string[];
}

/** A workspace task's unit and every directory a file belongs to its member. */
export type WorkspaceUnit = { kind: WorkspaceKind; member: WorkspaceMember; dirs: readonly string[] };

/** One crate of a Cargo workspace and its package ID for `cargo -p`. */
export type CargoCrate = WorkspaceMember & { id: string };

/** A workspace's crates, file directories, locked packages, and manifests. */
export type CargoWorkspace = {
	crates: CargoCrate[];
	dirs: string[];
	locked: ReadonlySet<string>;
	manifests: string[];
};

type Metadata = {
	workspace_root: string;
	workspace_members: string[];
	packages: {
		id: string;
		name: string;
		version: string;
		source: string | null;
		manifest_path: string;
		dependencies?: { kind: string | null; path?: string }[];
		targets?: { kind: string[]; src_path: string; name: string }[];
	}[];
	resolve: {
		nodes: { id: string; features: string[]; deps: { pkg: string; dep_kinds: { kind: string | null }[] }[] }[];
	};
};

/** Target kinds no dependent builds, whose sources a change can reach only their own crate's tests through. */
const LOCAL_KINDS = new Set(["example", "bench", "test", "bin"]);

/** Build the Cargo workspace graph, with every path crate and target source that can affect a member's tests. */
export function cargoWorkspace(output: string, top: string): CargoWorkspace {
	const metadata = JSON.parse(output) as Metadata;
	if (!Array.isArray(metadata.packages) || !Array.isArray(metadata.resolve?.nodes))
		throw new Error("cargo metadata printed no packages and resolve graph");
	if (relative(top, metadata.workspace_root) !== "")
		throw new Error(
			`workspace = "cargo" needs the Cargo workspace at the repository root, not ${metadata.workspace_root}`,
		);
	const packages = new Map(metadata.packages.map((each) => [each.id, each]));
	const nodes = new Map(metadata.resolve.nodes.map((node) => [node.id, node]));
	const inside = (path: string, what: string): string => {
		const found = relative(metadata.workspace_root, path);
		if (found.startsWith("..") || isAbsolute(found)) throw new Error(`${what} outside the repository, at ${path}`);
		return found.split(sep).join("/");
	};
	/** A path crate's directory, the target directories its dependents read, and those only its own tests read. */
	const layout = new Map<string, { dir: string; shared: string[]; local: string[] }>();
	const manifests = new Set(["Cargo.toml"]);
	for (const each of metadata.packages) {
		if (each.source !== null) continue;
		const manifest = inside(each.manifest_path, `crate ${each.name} is a path dependency`);
		manifests.add(manifest);
		const dir = manifest.slice(0, Math.max(0, manifest.lastIndexOf("/")));
		const shared = new Set<string>();
		const local = new Set<string>([dir === "" ? "benches" : `${dir}/benches`]);
		for (const target of each.targets ?? []) {
			const at = inside(dirname(target.src_path), `crate ${each.name} has the source of its target ${target.name}`);
			if (dir === "" || at === dir || at.startsWith(`${dir}/`)) continue;
			(target.kind.every((kind) => LOCAL_KINDS.has(kind)) ? local : shared).add(at);
		}
		layout.set(each.id, { dir, shared: [...shared], local: [...local] });
	}
	// A target directory inside another path crate's directory stays that crate's too, since a file belongs to the
	// longest directory holding it.
	const paths = [...layout.values()];
	for (const at of paths.flatMap(({ shared, local }) => [...shared, ...local])) {
		const under = (dir: string) => dir === "" || at === dir || at.startsWith(`${dir}/`);
		let container: (typeof paths)[number] | undefined;
		for (const each of paths)
			if (under(each.dir) && (container === undefined || each.dir.length > container.dir.length)) container = each;
		if (container === undefined) continue;
		const list = container.local.some(under) ? container.local : container.shared;
		if (!list.includes(at)) list.push(at);
	}
	// A path crate by its directory, so a declared path dependency the resolve graph has no edge to, such as an
	// optional one a task's feature flags enable on a crate outside the workspace while another crate needs it anyway,
	// still joins the closure.
	const byDir = new Map(
		metadata.packages.flatMap((each) => (each.source === null ? [[dirname(each.manifest_path), each.id]] : [])),
	);
	const members = new Set(metadata.workspace_members);
	const crates = metadata.workspace_members.map((member): CargoCrate => {
		const seen = new Set<string>();
		const unlisted = new Set<string>();
		const visit = (id: string, root: boolean) => {
			if (seen.has(id)) return;
			seen.add(id);
			for (const dep of nodes.get(id)?.deps ?? [])
				if (root || dep.dep_kinds.some((kind) => kind.kind !== "dev")) visit(dep.pkg, false);
			for (const dep of packages.get(id)!.dependencies ?? []) {
				// A crate outside the workspace builds without its dev-dependencies, which Cargo then leaves out.
				if (dep.path === undefined || (!root && dep.kind === "dev")) continue;
				const path = byDir.get(dep.path);
				if (path !== undefined) visit(path, false);
				else unlisted.add(relative(metadata.workspace_root, dep.path).split(sep).join("/"));
			}
		};
		visit(member, true);
		const dirs = new Set<string>();
		const external: string[] = [];
		for (const id of seen) {
			const path = layout.get(id);
			if (path !== undefined) {
				dirs.add(path.dir);
				for (const each of path.shared) dirs.add(each);
			} else {
				const { name, version, source } = packages.get(id)!;
				const features = [...(nodes.get(id)?.features ?? [])].sort().join(",");
				external.push(`${name} ${version} ${source} [${features}]`);
			}
		}
		const own = packages.get(member)!;
		return {
			name: own.name,
			id: own.id,
			units: [...seen].filter((id) => members.has(id)).map((id) => packages.get(id)!.name),
			dirs: [...dirs].sort(),
			local: [...layout.get(member)!.local].sort(),
			testsIn: null,
			reads: [],
			packages: external.sort(),
			unlisted: [...unlisted].sort(),
		};
	});
	const dirs = new Set<string>();
	for (const { dir, shared, local } of layout.values()) for (const each of [dir, ...shared, ...local]) dirs.add(each);
	return {
		crates: crates.sort((a, b) => (a.name < b.name ? -1 : 1)),
		dirs: [...dirs].sort(),
		locked: new Set(
			metadata.packages.flatMap(({ name, version, source }) =>
				source === null ? [] : [`${name} ${version} ${source}`],
			),
		),
		manifests: [...manifests].sort(),
	};
}

/** Bits of what a task's own patterns say of a path, the same for each of its units. */
const INVALIDATES = 1,
	INPUT = 2,
	EXCLUDED = 4,
	SELECTED = 8;

/**
 * Each task's patterns evaluated once per path, which every unit of a workspace task asks of every file: keyed by the
 * task and the `invalidate_all` list it was evaluated with. Both are keyed by identity, as a parsed manifest is never
 * mutated; a caller passing a fresh copy of `invalidate_all` for each unit stays correct but loses the reuse.
 */
const taskMatches = new WeakMap<ManifestTask, { invalidateAll: string[]; paths: Map<string, number> }>();

function taskFlags(task: ManifestTask, invalidateAll: string[]): (path: string) => number {
	let memo = taskMatches.get(task);
	if (memo?.invalidateAll !== invalidateAll) {
		memo = { invalidateAll, paths: new Map() };
		taskMatches.set(task, memo);
	}
	const { paths } = memo;
	return (path) => {
		let flags = paths.get(path);
		if (flags === undefined) {
			flags =
				(invalidateAll.some((pattern) => matches(pattern, path)) ? INVALIDATES : 0) |
				(task.inputs.some((pattern) => matches(pattern, path)) ? INPUT : 0) |
				(task.exclude.some((pattern) => matches(pattern, path)) ? EXCLUDED : 0) |
				(task.paths?.some((pattern) => matches(pattern, path)) ? SELECTED : 0);
			paths.set(path, flags);
		}
		return flags;
	};
}

/** Whether `path` is a `*.test.*` file, a test runner's entry file rather than a helper another package may import. */
export function isTestEntry(path: string): boolean {
	return /[^/]\.test\.[^/]+$/.test(path);
}

/** The longest of `path`'s proper ancestor directories in `dirs`, or undefined. */
function longestAncestor(dirs: ReadonlySet<string>, path: string): string | undefined {
	for (let at = path.lastIndexOf("/"); at > 0; at = path.lastIndexOf("/", at - 1)) {
		const dir = path.slice(0, at);
		if (dirs.has(dir)) return dir;
	}
	return undefined;
}

/**
 * Whether `task` reads the file at `path`, of Git mode `mode`, where `unit` names the crate or package of a workspace
 * task's unit: what its digest hashes, and, for a changed path, what selects the unit.
 */
export function reads(
	task: ManifestTask,
	invalidateAll: string[],
	unit: WorkspaceUnit | null,
): (path: string, mode: string) => boolean {
	const flagsOf = taskFlags(task, invalidateAll);
	if (unit === null)
		return (path) => {
			const flags = flagsOf(path);
			return (
				(flags & INVALIDATES) !== 0 ||
				((flags & EXCLUDED) === 0 && ((flags & (INPUT | SELECTED)) !== 0 || task.paths === null))
			);
		};
	const unitInputs = unit.member.units.flatMap((name) => task.unitInputs[name] ?? []);
	const all = new Set(unit.dirs);
	const { dirs, local, testsIn, reads } = unit.member;
	const owned = new Set([...dirs, ...local]);
	const named = new Set(reads);
	const shared = WORKSPACE_SHARED[unit.kind] as readonly string[];
	const locks = WORKSPACE_LOCKS[unit.kind] as readonly string[];
	const own = (path: string, mode: string, flags: number): boolean => {
		if ((flags & INPUT) !== 0 || unitInputs.some((pattern) => matches(pattern, path))) return true;
		if (shared.includes(path)) return true;
		// The member owning it, with `""` for a root package.
		const dir = longestAncestor(all, path) ?? (all.has("") ? "" : undefined);
		// Another member's test entry file, even one its sources name.
		if (testsIn !== null && dir !== undefined && dir !== testsIn && !local.includes(dir) && isTestEntry(path))
			return false;
		// A submodule holding one of the unit's directories or files, whose files Git lists only as its commit.
		if (mode === "160000" && [...dirs, ...local, ...reads].some((dir) => dir === path || dir.startsWith(`${path}/`)))
			return true;
		if (dir !== undefined && owned.has(dir)) return true;
		// A file its sources name outside its tree, such as another package's source or a fixture, or one under a
		// directory they name, or an import's file, which the source names without its extension.
		if (named.has(path) || named.has(path.replace(/\.[^./]*$/, "")) || longestAncestor(named, path) !== undefined)
			return true;
		// Outside the members, even where a root package owns it: a file the task's paths select, such as test
		// configuration. Workspace manifests and lockfiles have their own place in the cache key.
		return (dir === undefined || dir === "") && !locks.includes(path) && (flags & SELECTED) !== 0;
	};
	return (path, mode) => {
		const flags = flagsOf(path);
		return (flags & INVALIDATES) !== 0 || ((flags & EXCLUDED) === 0 && own(path, mode, flags));
	};
}

/**
 * The tasks that must pass before `task` runs `members`, its selected units, or a task without units: those it always
 * runs after, then those `unit_after` names for a member or a workspace dependency of one.
 */
export function producersOf(task: ManifestTask, members: readonly (WorkspaceMember | null)[]): Set<string> {
	const units = new Set(members.flatMap((member) => member?.units ?? []));
	return new Set([...task.after, ...[...units].flatMap((name) => task.unitAfter[name] ?? [])]);
}

/** The files `task` reads, where `unit` names the crate or package of a workspace task's unit, from `files`. */
export function inputFiles(
	task: ManifestTask,
	files: TreeFile[],
	invalidateAll: string[],
	unit: WorkspaceUnit | null,
): TreeFile[] {
	const read = reads(task, invalidateAll, unit);
	return files.filter((file) => read(file.path, file.mode));
}

/** Which of a workspace task's units a change to its lockfile reaches: every one, or those named. */
export type LockReach = { kind: "all" } | { kind: "units"; names: ReadonlySet<string> };

/** A lockfile change reaching every unit, as when the lockfile's base or format is unknown. */
export const EVERY_UNIT: LockReach = { kind: "all" };

/** Each workspace kind's lockfile, which selects only the units a `LockReach` names. */
const LOCKFILE = { cargo: "Cargo.lock", js: "bun.lock" } as const satisfies Record<WorkspaceKind, string>;

/**
 * Whether a change to `changed` can reach `unit`'s tests, through its files, an unlisted path dependency,
 * a shared workspace input, or its lockfile, which reaches the units `lock` names.
 */
export function unitSelected(
	task: ManifestTask,
	invalidateAll: string[],
	unit: WorkspaceUnit,
	changed: readonly string[],
	lock: LockReach = EVERY_UNIT,
	cargoRoots: readonly string[] = [],
): boolean {
	const read = reads(task, invalidateAll, unit);
	// A path dependency Cargo's metadata leaves out, such as one a feature flag enables, still reaches the crate.
	const unlisted = (path: string) =>
		unit.member.unlisted.some((dir) => path.startsWith(`${dir}/`)) &&
		!task.exclude.some((pattern) => matches(pattern, path));
	const locked = lock.kind === "all" || lock.names.has(unit.member.name);
	// A diff names a bumped submodule by its path alone, so each path is read as one might be.
	return changed.some(
		(path) =>
			(path === LOCKFILE[unit.kind] ? locked : workspaceRoot(unit.kind, path, cargoRoots)) ||
			read(path, "160000") ||
			unlisted(path),
	);
}

/** The units of `head` whose locked packages differ from the same unit's in `base`, or every one without a base. */
export function lockReach(head: readonly WorkspaceMember[], base: readonly WorkspaceMember[] | null): LockReach {
	if (base === null) return EVERY_UNIT;
	const before = new Map(base.map((member) => [member.name, JSON.stringify(member.packages)]));
	return {
		kind: "units",
		names: new Set(
			head.filter((member) => before.get(member.name) !== JSON.stringify(member.packages)).map(({ name }) => name),
		),
	};
}

/** The `Cargo.lock` formats read structurally, whose `[[package]]` entries are unique by name, version, and source. */
const CARGO_LOCK_VERSIONS: readonly unknown[] = [3, 4];

/**
 * Each `[[package]]` entry of a `Cargo.lock`'s text, serialized whole, by name, version, and source, or by name alone
 * for a path crate, and the rest, its format version included, serialized; null where it is missing, unparsed, or of
 * an unknown format.
 */
function cargoLockEntries(text: string | null): { entries: Map<string, string>; rest: string } | null {
	if (text === null) return null;
	let lock: Record<string, unknown>;
	try {
		lock = parseToml(text);
	} catch {
		return null;
	}
	const { package: packages = [], ...rest } = lock;
	if (!CARGO_LOCK_VERSIONS.includes(rest.version) || !Array.isArray(packages)) return null;
	const entries = new Map<string, string>();
	for (const entry of packages) {
		const { name, version, source } = entry as Record<string, unknown>;
		if (typeof name !== "string" || typeof version !== "string") return null;
		if (source !== undefined && typeof source !== "string") return null;
		const key = source === undefined ? name : `${name} ${version} ${source}`;
		if (entries.has(key)) return null;
		entries.set(key, JSON.stringify(entry));
	}
	return { entries, rest: JSON.stringify(rest) };
}

/**
 * The crates of `workspace` a change of `Cargo.lock` from `base` to `head`, its text at each (null where missing),
 * reaches: each whose closure holds a package entry added, removed, or changed, or a member whose own entry changed, or
 * that may build a path crate the metadata leaves out. A removed package reaches its former dependents through the
 * entry that depended on it, which changes too. Every crate where either side is unknown, other tables differ, or a
 * changed entry is a path crate outside the members or a package the resolve graph lacks, since the lockfile and the
 * metadata then disagree.
 */
export function cargoLockReach(base: string | null, head: string | null, workspace: CargoWorkspace): LockReach {
	const before = cargoLockEntries(base);
	const after = cargoLockEntries(head);
	if (before === null || after === null || before.rest !== after.rest) return EVERY_UNIT;
	const members = new Set(workspace.crates.map(({ name }) => name));
	const packages = new Set<string>();
	const units = new Set<string>();
	for (const key of new Set([...before.entries.keys(), ...after.entries.keys()])) {
		if (before.entries.get(key) === after.entries.get(key)) continue;
		if (!key.includes(" ")) {
			if (!members.has(key)) return EVERY_UNIT;
			units.add(key);
		} else if (after.entries.has(key) && !workspace.locked.has(key)) return EVERY_UNIT;
		else packages.add(key);
	}
	return {
		kind: "units",
		names: new Set(
			workspace.crates
				.filter(
					(crate) =>
						// A path dependency the metadata leaves out may use any package, which no closure here names.
						crate.unlisted.length > 0 ||
						crate.units.some((name) => units.has(name)) ||
						// Each names a package as `name version source [features]`.
						crate.packages.some((each) => packages.has(each.slice(0, each.lastIndexOf(" [")))),
				)
				.map(({ name }) => name),
		),
	};
}

/** The cache's size bound; past it, the least recently used passes go first. */
const LIMIT = 256 * 1024 * 1024;

/**
 * This user's task cache, at `$XDG_CACHE_HOME/quest/tasks.sqlite`, else `~/.cache/quest/tasks.sqlite`. A pass it holds is
 * trusted as if the task ran, so it refuses a directory another user owns or can write.
 */
export function taskCache(env: NodeJS.ProcessEnv): DiskCache<TaskResult> {
	const root = privateCacheRoot(env, "quest test trusts every pass it holds");
	// An entry no current `quest` wrote fails to parse, which reads as a miss.
	return sqliteCache(join(root, "tasks.sqlite"), parseTaskResult, LIMIT, join(root, "tasks"));
}
