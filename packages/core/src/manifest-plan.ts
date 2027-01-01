import type { Platform, TaskTier } from "@kixel-ai/quest-protocol/constants";
import { InputError } from "./forge";
import {
	includes,
	isTable,
	MANIFEST_FILE,
	type Manifest,
	type ManifestRepo,
	type ManifestTask,
	MISE_FILES,
	MISE_OPTIONAL_FILES,
	possibleAfter,
	type WorkspaceKind,
} from "./manifest-types";
import { matches } from "./paths";

/** Files at a Cargo workspace's root that every crate builds or tests with, besides its manifest and lockfile. */
const CARGO_SHARED = [
	".cargo/config.toml",
	".cargo/config",
	"rust-toolchain.toml",
	"rust-toolchain",
	".config/nextest.toml",
];

/** Files at a JS workspace's root that every package installs or tests with, besides its lockfile. */
const JS_SHARED = ["package.json", "bunfig.toml", ".npmrc", "tsconfig.json"];

/** Each workspace kind's root manifests or lockfiles that can affect dependency resolution. */
export const WORKSPACE_LOCKS = { cargo: ["Cargo.toml", "Cargo.lock"], js: ["bun.lock"] } as const;

/** Each workspace kind's root files that every unit reads whole. */
export const WORKSPACE_SHARED = { cargo: CARGO_SHARED, js: JS_SHARED } as const;

/** Whether `path` is one of a `kind` workspace's root files, which every unit reads in part or whole. */
export const workspaceRoot = (kind: WorkspaceKind, path: string, cargoRoots: readonly string[] = []): boolean =>
	(WORKSPACE_LOCKS[kind] as readonly string[]).includes(path) ||
	WORKSPACE_SHARED[kind].includes(path) ||
	// Git reports a changed submodule or retargeted directory link by its path alone.
	(kind === "cargo" && cargoRoots.some((file) => file === path || file.startsWith(`${path}/`)));

/** The files every flake's dev shell reads, which select every Nix task as `[repo] shell` paths do. */
const FLAKE_FILES = ["flake.nix", "flake.lock"];

/** Whether `name`, a unit's name, matches `pattern`, where `*` matches any run of characters and `?` any one. */
export function unitMatches(pattern: string, name: string): boolean {
	const source = pattern
		.replace(/[.+^${}()|[\]\\]/g, "\\$&")
		.replace(/\*/g, ".*")
		.replace(/\?/g, ".");
	return new RegExp(`^${source}$`).test(name);
}

/** What a run picks from a manifest. */
export interface TaskSelection {
	tier: TaskTier;
	/** The tests and setup steps to run whatever their tier or the change, or null to pick tests by tier. */
	only: readonly string[] | null;
	/** The tests and setup steps to leave out, which no picked task may run after. */
	skip?: readonly string[];
	/** Keep only the picked tasks carrying any of these tags, before adding what they run after, or null for all. */
	tags: readonly string[] | null;
	/** The paths the change touched, both sides of a rename included, or null to pick every task of the tier. */
	changed: readonly string[] | null;
	/** The manifest at the change's base, or null when the base has no valid one, as for `redeclaredTasks`. */
	base: Manifest | null;
	/** Additional repository-local workspace files discovered through Cargo config includes. */
	cargoRoots?: readonly string[];
}

/** What one host runs from a manifest, on the platform it runs as. */
export interface TaskPick extends TaskSelection {
	platform: Platform;
}

/** `value` as JSON that ignores the order of its tables' keys, which TOML gives no meaning. */
const canonical = (value: unknown): string =>
	JSON.stringify(value, (_, each: unknown) =>
		isTable(each) ? Object.fromEntries(Object.entries(each).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : each,
	);

/** The tasks a manifest's own change reaches, by name. */
export interface RedeclaredTasks {
	/** Every task reached, if only through what some of its units run after. */
	all: ReadonlySet<string>;
	/** Those reached for every unit: redeclared themselves, or always after a task in `all`. */
	whole: ReadonlySet<string>;
}

/**
 * The tasks a change to `changed` reaches through the manifest itself: each whose declaration differs from the one in
 * `base`, the manifest at the change's base, and each that may run after one, directly or not, whatever its exclusions.
 * An edit to an included manifest reaches every task it declares. Null when the change reaches every task: it touches an
 * `invalidate_all` path, or changes `[repo]` other than its `include`, or a root manifest with no valid base.
 */
export function redeclaredTasks(
	manifest: Manifest,
	changed: readonly string[],
	base: Manifest | null,
): RedeclaredTasks | null {
	if (changed.some((path) => manifest.repo.invalidateAll.some((pattern) => matches(pattern, path)))) return null;
	const whole = new Set<string>();
	for (const task of manifest.tasks)
		if (task.sourceFile !== MANIFEST_FILE && changed.includes(task.sourceFile)) whole.add(task.name);
	if (changed.includes(MANIFEST_FILE)) {
		// What `include` adds or moves shows in the tasks themselves.
		const policy = (repo: ManifestRepo) => canonical({ ...repo, include: [] });
		if (base === null || policy(base.repo) !== policy(manifest.repo)) return null;
		const before = new Map(base.tasks.map((task) => [task.name, canonical(task)]));
		for (const task of manifest.tasks) if (before.get(task.name) !== canonical(task)) whole.add(task.name);
	}
	// A set visits the names added to it as it goes, so this walks on to indirect consumers.
	const all = new Set(whole);
	for (const name of all)
		for (const task of manifest.tasks) {
			if (task.after.includes(name)) whole.add(task.name);
			if (possibleAfter(task).includes(name)) all.add(task.name);
		}
	return { all, whole };
}

/**
 * Whether a change to `path` reaches `task` through its own paths and inputs, before its producers'. A workspace task
 * also reads the workspace's root files, whose effect on each unit its digest tells.
 */
function touches(task: ManifestTask, path: string, cargoRoots: readonly string[] = []): boolean {
	const hit = (patterns: string[]) => patterns.some((pattern) => matches(pattern, path));
	return (
		(task.paths === null ||
			hit(task.paths) ||
			hit(task.inputs) ||
			Object.values(task.unitInputs).some(hit) ||
			(task.workspace !== null && workspaceRoot(task.workspace, path, cargoRoots))) &&
		!hit(task.exclude)
	);
}

/**
 * The paths of `changed` that reach tasks through their patterns: all but the included manifests, which reach only the
 * tasks they declare, through `redeclaredTasks`.
 */
export function patternPaths(manifest: Manifest, changed: readonly string[]): string[] {
	return changed.filter((path) => !manifest.repo.include.includes(path));
}

/** The path patterns whose change alters the dev shell: the flake's own files and the `[repo] shell` paths. */
export function shellPatterns(repo: ManifestRepo): string[] {
	return [...FLAKE_FILES, ...repo.shell];
}

/**
 * The changed paths that reach each of `tasks`: through its own paths and inputs, through the dev shell's files `shell`
 * when it runs in it, and through the tasks it runs after, past its own exclusions. `viaProducers` takes the producers of
 * some units, and by default only those every unit runs after, while `all` counts each producer any unit may run after.
 */
export function reachedPaths(
	tasks: readonly ManifestTask[],
	changed: readonly string[],
	shell: readonly string[],
	cargoRoots: readonly string[] = [],
): {
	all(task: ManifestTask): Set<string>;
	viaShell(task: ManifestTask): Set<string>;
	viaProducers(task: ManifestTask, names?: Iterable<string>): Set<string>;
} {
	const byName = new Map(tasks.map((task) => [task.name, task]));
	const known = new Map<string, Set<string>>();
	// Toolchain files reach the tasks that use them whatever their exclusions, since their tools change with them.
	const shellChanged = changed.filter((path) => shell.some((pattern) => matches(pattern, path)));
	const miseChanged = changed.filter((path) =>
		[...MISE_FILES, ...MISE_OPTIONAL_FILES].includes(
			path as (typeof MISE_FILES)[number] | (typeof MISE_OPTIONAL_FILES)[number],
		),
	);
	const viaShell = (task: ManifestTask): Set<string> =>
		new Set(task.toolchain === "mise" ? miseChanged : task.toolchain === "nix" ? shellChanged : []);
	const viaProducers = (task: ManifestTask, names: Iterable<string> = task.after): Set<string> => {
		const files = new Set<string>();
		for (const name of names) {
			const producer = byName.get(name);
			if (producer === undefined) continue;
			for (const path of all(producer)) if (!task.exclude.some((pattern) => matches(pattern, path))) files.add(path);
		}
		return files;
	};
	const all = (task: ManifestTask): Set<string> => {
		let files = known.get(task.name);
		if (files === undefined) {
			files = new Set([
				...changed.filter((path) => touches(task, path, cargoRoots)),
				...viaShell(task),
				...viaProducers(task, possibleAfter(task)),
			]);
			known.set(task.name, files);
		}
		return files;
	};
	return { all, viaShell, viaProducers };
}

/**
 * The tests affected by a change and their consumers, before what they run after. A setup step is never picked on its
 * own: its inputs reach only the tests that run after it. A change to the manifest's `[repo]` table or an
 * `invalidate_all` path picks every test of the tier, one to a task's declaration picks that task and its consumers, and
 * one to `flake.nix`, `flake.lock`, or a `[repo] shell` path picks every Nix task, and one to `mise.toml` or `mise.lock`
 * every mise task. Throws when `only` or `skip` names a
 * missing task, `only` an unsupported or skipped one, or a requested tag matches no test in the manifest.
 */
function selectTasks(manifest: Manifest, pick: TaskSelection, platforms: readonly Platform[]) {
	const byName = new Map(manifest.tasks.map((task) => [task.name, task]));
	const runsHere = (task: ManifestTask) => task.platforms.some((platform) => platforms.includes(platform));
	const declared = (name: string): ManifestTask => {
		const task = byName.get(name);
		if (task === undefined) throw new InputError(`${MANIFEST_FILE} declares no test or setup step named ${name}`);
		return task;
	};
	const skipped = new Set((pick.skip ?? []).map((name) => declared(name).name));
	let chosen: ManifestTask[];
	if (pick.only !== null) {
		chosen = pick.only.map((name) => {
			const task = declared(name);
			if (skipped.has(name)) throw new InputError(`cannot both request and skip ${name}`);
			if (!runsHere(task)) throw new InputError(`task ${name} runs only on ${task.platforms.join(", ")}`);
			return task;
		});
	} else {
		const changed = pick.changed;
		const redeclared = changed === null ? null : redeclaredTasks(manifest, changed, pick.base);
		// Setup steps stay in for `reachedPaths` to carry their inputs to their consumers, then drop out.
		const tested = (task: ManifestTask) =>
			task.tier !== null && includes(pick.tier, task.tier) && (pick.tier !== "release-gate" || task.releaseGate);
		const eligible = manifest.tasks.filter((task) => (task.tier === null || tested(task)) && runsHere(task));
		if (changed === null || redeclared === null) chosen = eligible.filter(tested);
		else {
			const reached = reachedPaths(
				manifest.tasks,
				patternPaths(manifest, changed),
				shellPatterns(manifest.repo),
				pick.cargoRoots,
			);
			chosen = eligible.filter((task) => tested(task) && (redeclared.all.has(task.name) || reached.all(task).size > 0));
		}
	}
	const tags = pick.tags;
	if (tags !== null) {
		// A misspelt tag would otherwise read as no affected test.
		const unknown = tags.filter((tag) => !manifest.tasks.some((task) => task.tags.includes(tag)));
		if (unknown.length > 0) throw new InputError(`${MANIFEST_FILE}: no test is tagged ${unknown.join(", ")}`);
		chosen = chosen.filter((task) => task.tags.some((tag) => tags.includes(tag)));
	}
	chosen = chosen.filter((task) => !skipped.has(task.name));
	/** The tasks `task` may run after, failing on a skipped one. */
	const before = (task: ManifestTask): ManifestTask[] =>
		possibleAfter(task).map((name) => {
			if (skipped.has(name)) throw new InputError(`cannot skip ${name}: ${task.name} runs after it`);
			return byName.get(name)!;
		});
	return { chosen, before };
}

/** A task on one of its platforms. */
export interface PlannedTask {
	task: ManifestTask;
	platform: Platform;
}

/**
 * The tasks `pick` selects on each of `platforms`, each after what it runs after, which `supplier` places: on a platform,
 * or null to leave it and all it runs after out. Throws as the selection does, or when a task runs after a skipped one.
 */
function expand(
	manifest: Manifest,
	pick: TaskSelection,
	platforms: readonly Platform[],
	supplier: (first: ManifestTask, platform: Platform) => Platform | null,
): PlannedTask[] {
	// Prerequisites join only after selection, so one consumer's cannot select its siblings.
	const { chosen, before } = selectTasks(manifest, pick, platforms);
	const plan: PlannedTask[] = [];
	const seen = new Set<string>();
	const add = (task: ManifestTask, platform: Platform) => {
		const key = `${task.name}@${platform}`;
		if (seen.has(key)) return;
		seen.add(key);
		for (const first of before(task)) {
			const from = supplier(first, platform);
			if (from !== null) add(first, from);
		}
		plan.push({ task, platform });
	};
	for (const platform of platforms)
		for (const task of manifest.tasks)
			if (chosen.includes(task) && task.platforms.includes(platform)) add(task, platform);
	return plan;
}

/**
 * Plan the tasks `pick` selects across `platforms`. A prerequisite comes from the same platform when it runs there, and
 * otherwise hands its `outputs` over from the primary platform, or from its first when it does not run on that either,
 * whether or not `platforms` names it.
 */
export function planTasks(manifest: Manifest, pick: TaskSelection, platforms: readonly Platform[]): PlannedTask[] {
	return expand(
		manifest,
		pick,
		platforms,
		(first, platform) =>
			[platform, manifest.repo.primary].find((each) => first.platforms.includes(each)) ?? first.platforms[0]!,
	);
}

/**
 * What one host may run of the tasks `pick` selects, prerequisites first. A prerequisite that runs only on other platforms
 * is left out with all it runs after, so its consumer needs the {@link handedOver} outputs already in place. One only
 * `unit_after` names is here whichever units the run takes, for the caller to drop once it knows them.
 */
export function pickTasks(manifest: Manifest, pick: TaskPick): ManifestTask[] {
	return expand(manifest, pick, [pick.platform], (first, platform) =>
		first.platforms.includes(platform) ? platform : null,
	).map(({ task }) => task);
}

/** The names of the tasks `pick` selects in their own right, without what they run after. */
export function chosenTasks(manifest: Manifest, pick: TaskPick): Set<string> {
	return new Set(selectTasks(manifest, pick, [pick.platform]).chosen.map(({ name }) => name));
}

/** The tasks of `after`, what a task runs after, that do not run on `platform`, whose host another hands their outputs. */
export function handedOver(manifest: Manifest, after: ReadonlySet<string>, platform: Platform): ManifestTask[] {
	return manifest.tasks.filter((each) => after.has(each.name) && !each.platforms.includes(platform));
}
