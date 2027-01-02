// Shared types for `quest test` modules, kept in a leaf module so `test-*.ts` forms an acyclic DAG.
import type { Host } from "@kixel-ai/quest-core/doc";
import type { ManifestTask, Platform, TaskArch, TaskTier } from "@kixel-ai/quest-core/manifest-types";
import type { gate } from "./gate";
import type { JsWorkspace } from "./js-workspace";
import type { CargoWorkspace, LockReach, WorkspaceMember, WorkspaceUnit } from "./task-cache";

/** A root file's text, symlink marker, or absence. */
export type RootFile = { kind: "file"; text: string } | { kind: "link" } | null;

/** What `quest test` was asked for. */
export interface TestOptions {
	/** A directory in the repository. */
	root: string;
	tier: TaskTier;
	/** Pick every task of the tier, with no base. */
	all: boolean;
	/** Exact workspace members, even an empty set, in place of diff selection. */
	units?: ReadonlySet<string>;
	/** Exact members of these workspace tasks alone, by task, leaving every other task's selection as it is. */
	taskUnits?: ReadonlyMap<string, ReadonlySet<string>>;
	/** Variables set over these tasks' `environment`, by task and name, reaching no other task's process or digest. */
	environment?: ReadonlyMap<string, ReadonlyMap<string, string>>;
	/** Run these tasks whatever their tier or the change, or null to pick by tier. */
	only: string[] | null;
	/** Leave these tasks out, failing when another selected task runs after one. */
	skip?: string[];
	/** Keep only the picked tests carrying any of these tags, or null for all. */
	tags: string[] | null;
	/** The ref to diff against, or undefined for the one `resolveBase` finds offline. */
	base: string | undefined;
	/** Keep the platforms of these operating systems, or of every one when unset. */
	os?: Host[];
	/** Keep the platforms of these architectures, or of every one when unset. */
	arch?: TaskArch[];
	/** Exactly these platforms, in place of `os` and `arch`. */
	platforms?: Platform[];
	/** Stop every task at the first failure. */
	failFast: boolean;
	/** How many milliseconds a task fail-fast stopped has before it is killed, `CANCEL_GRACE` by default. */
	grace?: number;
	/**
	 * On a `pr` or `gate` run, finish the `fast` phase's tests before starting any `main` task, and skip those after a
	 * `fast` failure; false runs both phases at once, as other tiers always do.
	 */
	phases: boolean;
	/** Print the picked tasks as JSON instead of running them. */
	json: boolean;
	/** Print the hash of each part of this task's cache key instead of running anything; stands in for `only`. */
	explainKey?: string;
	/** The directory to copy each task's JUnit XML and metrics into, or undefined. */
	report: string | undefined;
	/** Take and record cached passes; false bypasses both local and remote caches. */
	cache: boolean;
	/** Take and record passes on disk unless false. */
	localCache?: boolean;
	/** Look up and, on protected CI, upload passes unless false. */
	remoteCache?: boolean;
}

/** Where `quest test` writes, what it runs with, and its clock. */
export interface TestIO {
	stdout(text: string): void;
	stderr(text: string): void;
	env: NodeJS.ProcessEnv;
	now(): number;
	/** How each task is gated, defaulting to the host's gate. */
	gate?: typeof gate;
	/** CPUs visible to this caller, which may be lower than the host-wide lease budget. */
	cpus?: number;
	/** Fetch implementation for remote task cache requests, defaulting to global `fetch`. */
	fetch?: typeof globalThis.fetch;
	/** This host's CPU instruction-set features, defaulting to what the host reports. */
	cpuFeatures?: () => string[];
}

/** What a task is cached and reported by: the task itself, or one crate or package of a workspace task. */
export interface Unit {
	task: ManifestTask;
	member: WorkspaceMember | null;
	/** The task's name, then `:` and the member's for one member. */
	name: string;
	/** The digest of the inputs, shared by all the selected crates of a Cargo task. */
	digest: string | null;
}

/** Caching mode and the tasks whose shells must be fingerprinted for this run. */
export interface CachePolicy {
	local: boolean;
	shares(task: ManifestTask): boolean;
	caching: boolean;
	fingerprint: Set<string>;
}

/** Discovered Cargo and JavaScript workspace graphs for a `quest test` run. */
export interface Workspaces {
	listed: string[] | null;
	js: JsWorkspace | null;
	workspaceUnit(task: ManifestTask, member: WorkspaceMember): WorkspaceUnit;
	lockFor(task: ManifestTask): LockReach;
	cargoWorkspaceFor(task: ManifestTask): CargoWorkspace;
	cargoWorkspaceKey(task: ManifestTask): string;
}
