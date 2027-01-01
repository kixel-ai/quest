// A repository's CI lifecycle, declared in its root `quest.toml`: the tests `quest test` picks for a tier and a
// change, the setup steps they pull in, the order they run in, and where. Pure like the rest of the core, so a caller can
// validate a manifest straight from a git tree.

import { type Host, type Platform, TASK_TIERS, type TaskArch, type TaskTier } from "@kixel-ai/quest-protocol/constants";
import type { TaskVisibility } from "@kixel-ai/quest-protocol/task-cache";
import type { DECISION_OWNERS, REVIEW_POLICIES } from "./manifest-decisions";
/** The manifest's path from the repository root. */
export const MANIFEST_FILE = "quest.toml";

export { type Platform, TASK_ARCHES, TASK_PLATFORMS, type TaskArch } from "@kixel-ai/quest-protocol/constants";

/** The operating system and architecture `platform` names. */
export const platformParts = (platform: Platform): [Host, TaskArch] => platform.split("/") as [Host, TaskArch];
/** The kinds of workspace a task's units can come from. */
export const WORKSPACES = ["cargo", "js"] as const;
export type WorkspaceKind = (typeof WORKSPACES)[number];

/**
 * The tiers a test runs in: each PR push, the merge gate, nightly, the gate before a release, and weekly. A run of a
 * tier also runs every tier before it, except that weekly stands alone: a weekly run runs only weekly tests, and no
 * other tier's run includes them.
 */
export { TASK_TIERS, type TaskTier } from "@kixel-ai/quest-protocol/constants";

/**
 * When a test starts within a `pr` or `gate` run: every selected `fast` test, such as a format, lint, or type check,
 * and the setup steps it runs after, finish before any `main` task starts, and a failing `fast` test skips them all.
 */
export const TASK_PHASES = ["fast", "main"] as const;
export type TaskPhase = (typeof TASK_PHASES)[number];

/** Whether a run of tier `run` includes a test of tier `task`. */
export function includes(run: TaskTier, task: TaskTier): boolean {
	if (run === "weekly" || task === "weekly") return run === task;
	return TASK_TIERS.indexOf(task) <= TASK_TIERS.indexOf(run);
}

/** A parsed `quest.toml`. */
export interface Manifest {
	repo: ManifestRepo;
	/** The `[tests.*]` then the `[setup.*]` entries, each in the order the manifest declares them. */
	tasks: ManifestTask[];
	/** The `[fmt]` table that replaces treefmt for `quest fmt`, or null. */
	fmt: ManifestFmt | null;
	/** The `[land]` table: how `quest-land` treats the base's PRs. */
	land: ManifestLand;
	/** The `[gate]` table: what `quest gate` asks of the tests. */
	gate: ManifestGate;
}

/** What pins a task's tools: the repository's Nix shell, mise's lockfiles, or the host's own tools. */
export const TOOLCHAINS = ["nix", "mise", "host"] as const;
export type Toolchain = (typeof TOOLCHAINS)[number];

/** Where passes are reused: on the host that recorded them, or also through `[repo] task_cache`'s remote cache. */
export const CACHE_SCOPES = ["local", "remote"] as const;
export type CacheScope = (typeof CACHE_SCOPES)[number];

/** Root files that pin mise tasks. */
export const MISE_FILES = ["mise.toml", "mise.lock"] as const;
/** Optional root files that affect a mise task when present. */
export const MISE_OPTIONAL_FILES = ["rust-toolchain.toml"] as const;

/** The manifest's `[gate]` table. */
export interface ManifestGate {
	/** `require_memory`: whether each test of the `main` phase must declare its `memory`; false unless set. */
	requireMemory: boolean;
}

/** The manifest's `[land]` table. */
export interface ManifestLand {
	/** The `[land.generated]` table, or null. */
	generated: LandGenerated | null;
	/**
	 * `prune_empty_epics`: whether `quest-land` deletes an unsized grouping epic README that merging a PR leaves with
	 * no child, as it does by default. Only the base's copy counts, never a PR's.
	 */
	pruneEmptyEpics: boolean;
	/** The `[land.landing_checks.<name>]` tables, in the order the manifest declares them. */
	landingChecks: LandingCheck[];
}

/**
 * `[land.landing_checks.<name>]`: a workflow that runs on each push to the merge branch and uploads a JSON artifact
 * judging that landing, which `quest-land` files a quest for when it failed. Only the base's copy counts, never a PR's.
 */
export interface LandingCheck {
	/** The table's name, lowercase kebab-case, which names its quests and branches. */
	name: string;
	/** The workflow's file name under `.github/workflows/`. */
	workflow: string;
	/** The name of the artifact each run uploads. */
	artifact: string;
	/** The JSON file's path inside the artifact. */
	file: string;
}

/**
 * `[land.generated]`: files a command regenerates from the rest of the tree, such as Nix hashes from lockfiles, which
 * `quest-land` regenerates when a merge conflicts only in them or the declared checks report stale output.
 * Only the base's copy counts, never a PR's.
 */
export interface LandGenerated {
	/** The generated files and directories, each a path from the repository root that also covers what it holds. */
	paths: string[];
	/** The command, as argv, run from the repository root of the merged tree. */
	command: string[];
	/** Exact unit names eligible for regeneration after failed checks. Empty means conflicts only. */
	onFailureUnits: string[];
}

/** Whether `path` is one of `generated`'s paths or lies under one. */
export const isGenerated = (generated: Pick<LandGenerated, "paths">, path: string): boolean =>
	generated.paths.some((item) => path === item || path.startsWith(`${item}/`));

/** The `[fmt]` table: the formatter `quest fmt` runs instead of treefmt. */
export interface ManifestFmt {
	/** The Bash script it runs from the repository root, with `quest fmt`'s arguments as `$1` onward. */
	run: string;
	/** What pins its tools. */
	toolchain: Toolchain;
	/** The operating systems it runs on. */
	os: Host[];
	/** Variables set for it. */
	environment: Record<string, string>;
}

export type DecisionOwner = (typeof DECISION_OWNERS)[number];
export type ReviewPolicy = (typeof REVIEW_POLICIES)[number];

/** The manifest's `[repo]` table. */
export interface ManifestRepo {
	/** The branch PRs merge into, whose `origin` tip a run diffs against by default; `main` unless set. */
	merge: string;
	/** The branch `main` promotes into and releases publish from; `stable` unless set. */
	stable: string;
	/** The flake outputs `quest cache push` publishes. */
	cache: string[];
	/**
	 * Whether this repository opts into Kixel Quest's remote task cache, and which bucket (`public` or `private`)
	 * holds its passes, or null to keep `quest test` on disk only.
	 */
	taskCache: TaskVisibility | null;
	/**
	 * Path patterns whose change selects every task and whose files every task's digest reads; a change to the
	 * manifest's own `[repo]` table also selects every task.
	 */
	invalidateAll: string[];
	/**
	 * Path patterns the dev shell evaluates beyond `flake.nix` and `flake.lock`, such as Nix files it imports: a change to
	 * one, as to those two, selects every Nix task, while its digest names the shell by its derivation, not their bytes.
	 */
	shell: string[];
	/**
	 * Whether `quest test` caches the sanitized non-secret dev-shell environment delta on disk keyed by its derivation.
	 * Set false when a custom `shellHook` reads mutable untracked files outside the derivation.
	 */
	shellEnvCache: boolean;
	/** Whether a task gets `CI` unless its own `ci` says otherwise; true unless set. */
	ci: boolean;
	/** Whether a PR may land without a maintainer's pick; true unless set. The base's own manifest decides. */
	autoMerge: boolean;
	/** Who decides open quest and PR choices (`maintainer` by default, or `orchestrator`). The base's own manifest decides. */
	decisions: DecisionOwner;
	/** Whether every PR gets the guarded two-family review, whatever its size (`sized` by default). The base's own manifest decides. */
	review: ReviewPolicy;
	/**
	 * Whether PR titles must be Conventional Commits, or null to follow whether the root holds a release-plz config. The
	 * base's own manifest decides, as {@link conventionalTitles} reads it.
	 */
	conventionalTitles: boolean | null;
	/** What a task that names no platform targets, less Windows for one that runs in Nix. */
	platforms: Platform[];
	/** The platform the portable gate runs on. */
	primary: Platform;
	/** Other manifests whose tests and setup steps join these, by path from the repository root. */
	include: string[];
	/** What pins tasks that do not override their toolchain. */
	toolchain: Toolchain;
}

/**
 * One `[tests.<name>]` table, a verification picked by tier and change, or `[setup.<name>]` table, an uncached
 * prerequisite that runs only when a selected test needs to execute after it, or `--only` names it.
 */
export type ManifestTask = {
	name: string;
	kind: "test" | "setup";
	/** A test's tier; null for a setup step, which runs in whatever tier pulls it in. */
	tier: TaskTier | null;
	/** A test's phase, `main` unless set; null for a setup step, which runs in the phase of the tests after it. */
	phase: TaskPhase | null;
	/** The labels `quest test --tag` selects a test by, such as `check`; none for a setup step. */
	tags: string[];
	/** The Bash script the task runs from the repository root. */
	run: string;
	/** The tasks that must pass first, which a run of this one also runs. */
	after: string[];
	/** Path patterns a change must touch to select the test, or null for any change; none for a setup step. */
	paths: string[] | null;
	/** Path patterns whose change never selects the task. */
	exclude: string[];
	/** Path patterns the task also reads outside `paths`, which select it too, or a setup step's consumers. */
	inputs: string[];
	/** The shared build caches the task uses, such as `mbx`, for a runner to provision. */
	caches: string[];
	/** The CPUs the task reserves on its host, and the most workers it gets, or null for the default. */
	cpus: number | null;
	/** The most memory it will use, in bytes, which it reserves on its host, or null for the default. */
	memory: number | null;
	/** The operating systems the task runs on. */
	os: Host[];
	/** Every platform the task runs on, in `TASK_PLATFORMS` order. */
	platforms: Platform[];
	/** Whether its own table names its platforms, rather than taking the default a portable task does. */
	scoped: boolean;
	/** The path patterns of the files it leaves for tasks after it, which may run on another platform. */
	outputs: string[];
	/** The manifest that declares it. */
	sourceFile: string;
	/** What a runner's host needs beyond the OS, such as `kvm`, for a dispatcher to route on. */
	capabilities: string[];
	/**
	 * The workspace whose units the task runs, `cargo` for the crates of the root Cargo workspace or `js` for the
	 * packages of the root `package.json` workspaces, each selected by the diff and cached under its own digest, with
	 * Cargo's misses run at once through `QUEST_UNITS` and `QUEST_CARGO_PACKAGES`, and each JS miss in a run of its own
	 * through `QUEST_UNITS` and `QUEST_BUN_FILTERS` (all at once when it declares a report); or null for a task that runs
	 * as one unit.
	 */
	workspace: WorkspaceKind | null;
	/** Patterns of unit names, such as `*-fuzz`, a workspace task never runs. */
	excludeUnits: string[];
	/** Extra input patterns by workspace member, also read by its dependents. */
	unitInputs: Record<string, string[]>;
	/** The JavaScript workspace cache scope, with coarse hashing as the safe default. */
	unitScope: "coarse" | "package";
	/** Tasks that must pass before the units of a workspace member or its dependents, on top of `after`, by member. */
	unitAfter: Record<string, string[]>;
	/**
	 * Where a passing result may be reused for the same inputs, or false for nowhere: by default a Nix or mise test's
	 * that no task runs after, since a reused result restores no files another task could read, that declares no metrics
	 * and is outside the nightly and weekly tiers, and never a weekly test's, a setup step's, or a host task, whose tools
	 * nothing pins. Unless the table names a scope, a Nix task's is `remote` and one that uses mise, or runs after a task
	 * that does, is `local`, since mise leaves the host's other tools on `PATH`.
	 */
	cache: CacheScope | false;
	/**
	 * Whether the task's digest also names this host's CPU instruction-set features, so a pass replays only on hosts
	 * taking the same runtime-dispatched code paths, not on every host of the same architecture and OS; never set on a
	 * host task, which has no digest.
	 */
	cpuFeatures: boolean;
	/**
	 * Whether a release-gate run includes the test, so its failure holds a release: every test before the weekly tier
	 * unless a nightly test sets `release_gate = false` to give signal only; never a weekly test or a setup step.
	 */
	releaseGate: boolean;
	/** Variables set for the task. */
	environment: Record<string, string>;
	/**
	 * The caller's variables a task the cache keys also gets, unrecorded, such as `GITHUB_STEP_SUMMARY` or a proxy, which
	 * locate or authorize rather than change a result; every other task gets the caller's whole environment.
	 */
	pass: string[];
	/**
	 * Whether the task gets the caller's or dev shell's `CI`, which its digest then records: true unless it or
	 * `[repo] ci` sets false, which lets hosts and CI runners share its passes.
	 */
	ci: boolean;
	/** The JUnit XML report the task writes, from the repository root, or null. */
	junit: string | null;
	/** The `metrics.json` the task writes, from the repository root, or null. */
	metrics: string | null;
} & ({ toolchain: "nix"; devShell: string } | { toolchain: "mise" | "host"; devShell: null });

/** A manifest, or every reason it cannot be read. */
export type ParsedManifest = { ok: true; manifest: Manifest } | { ok: false; problems: string[] };

/** Each kind's table in quest.toml. */
export const TABLE = { test: "tests", setup: "setup" } as const;

/**
 * Every task `task` may run after, for all its units or, through `unit_after`, for some of them. Which of a workspace's
 * units a run takes is known only once Cargo or the root package.json is read, so planning from the manifest alone
 * assumes each.
 */
export function possibleAfter(task: ManifestTask): string[] {
	return [...new Set([...task.after, ...Object.values(task.unitAfter).flat()])];
}

/** Where a task's problems are noted: its table's header. */
export const header = (task: { kind: ManifestTask["kind"]; name: string }) => `[${TABLE[task.kind]}.${task.name}]`;

/** A manifest as its tree holds it: its text, a symlink or anything else that is no regular file, or null for none. */
export type ManifestSource = { kind: "file"; text: string } | { kind: "link" } | null;

/** Reads a path from the repository root out of a working tree or a commit. */
export type ReadFile = (path: string) => ManifestSource;

export type Table = Record<string, unknown>;

/** A TOML table, which `parseToml` gives as a plain object, unlike a date. */
export const isTable = (value: unknown): value is Table =>
	typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype;
