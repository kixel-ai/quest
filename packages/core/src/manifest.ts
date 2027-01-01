// A repository's CI lifecycle, declared in its root `quest.toml`: the tests `quest test` picks for a tier and a
// change, the setup steps they pull in, the order they run in, and where. Pure like the rest of the core, so a caller can
// validate a manifest straight from a git tree.

import {
	HOST,
	type Host,
	type Platform,
	TASK_ARCHES,
	TASK_PLATFORMS,
	TASK_TIERS,
	type TaskArch,
	type TaskTier,
} from "@kixel-ai/quest-protocol/constants";
import { TASK_VISIBILITIES, type TaskVisibility } from "@kixel-ai/quest-protocol/task-cache";
import { BYTES_EXPECTED, parseBytes } from "./bytes";
import { InputError } from "./forge";
import { DECISION_OWNERS, REVIEW_POLICIES } from "./manifest-decisions";
import { matches, patternError } from "./paths";
import { parseToml, TomlError } from "./toml";

/** The manifest's path from the repository root. */
export const MANIFEST_FILE = "quest.toml";

export { type Platform, TASK_ARCHES, TASK_PLATFORMS, type TaskArch } from "@kixel-ai/quest-protocol/constants";

/** The operating system and architecture `platform` names. */
export const platformParts = (platform: Platform): [Host, TaskArch] => platform.split("/") as [Host, TaskArch];
const validPlatform = (value: string): value is Platform => TASK_PLATFORMS.includes(value as Platform);
/** What a task targets unless told otherwise; `linux/armv7` is opt-in, since few hosts execute it. */
const DEFAULT_PLATFORMS = TASK_PLATFORMS.filter((p) => p !== "linux/armv7");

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

/** Why a task's `run` keeps it from the cache whatever its `cache` says, or null. */
export const unkeyedRun = ({ run }: Pick<ManifestTask, "run">): string | null =>
	// They stay out of the digest so a pass holds across tiers and rebases.
	/\bQUEST_(?:TIER|BASE)\b/.test(run)
		? "its run reads QUEST_TIER or QUEST_BASE, which no digest names; set cache = false on it"
		: null;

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

/** The kinds of workspace a task's units can come from. */
const WORKSPACES = ["cargo", "js"] as const;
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
const TASK_PHASES = ["fast", "main"] as const;
type TaskPhase = (typeof TASK_PHASES)[number];

/** Whether a run of tier `run` includes a test of tier `task`. */
function includes(run: TaskTier, task: TaskTier): boolean {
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
const CACHE_SCOPES = ["local", "remote"] as const;
type CacheScope = (typeof CACHE_SCOPES)[number];

/** Root files that pin mise tasks. */
export const MISE_FILES = ["mise.toml", "mise.lock"] as const;
/** Optional root files that affect a mise task when present. */
export const MISE_OPTIONAL_FILES = ["rust-toolchain.toml"] as const;

/** The manifest's `[gate]` table. */
interface ManifestGate {
	/** `require_memory`: whether each test of the `main` phase must declare its `memory`; false unless set. */
	requireMemory: boolean;
}

/** The manifest's `[land]` table. */
interface ManifestLand {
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
interface ManifestFmt {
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
interface ManifestRepo {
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

/** The files every flake's dev shell reads, which select every Nix task as `[repo] shell` paths do. */
const FLAKE_FILES = ["flake.nix", "flake.lock"];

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
type ParsedManifest = { ok: true; manifest: Manifest } | { ok: false; problems: string[] };

/** The variables `quest test` sets for every task, which a task's `environment` cannot replace. */
const RESERVED = [
	"QUEST_BASE",
	"QUEST_BUN_FILTERS",
	"QUEST_CARGO_PACKAGES",
	"QUEST_TIER",
	"QUEST_PLATFORM",
	"QUEST_UNITS",
];

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** A unit name pattern: a Cargo package or npm package name's characters, and wildcards. */
const UNIT_PATTERN = /^[A-Za-z0-9_@/.*?-]+$/;
const REPO_KEYS = [
	"merge",
	"stable",
	"cache",
	"task_cache",
	"invalidate_all",
	"shell",
	"shell_env_cache",
	"ci",
	"auto_merge",
	"decisions",
	"review",
	"conventional_titles",
	"os",
	"arch",
	"platforms",
	"primary",
	"include",
	"toolchain",
];
const SETUP_KEYS = [
	"run",
	"after",
	"exclude",
	"inputs",
	"caches",
	"cpus",
	"memory",
	"os",
	"arch",
	"platforms",
	"capabilities",
	"nix",
	"toolchain",
	"dev_shell",
	"workspace",
	"exclude_units",
	"unit_inputs",
	"unit_scope",
	"unit_after",
	"environment",
	"pass",
	"ci",
	"junit",
	"metrics",
	"outputs",
	"cpu_features",
];
const TEST_KEYS = [...SETUP_KEYS, "tier", "phase", "tags", "paths", "cache", "release_gate"];
const FMT_KEYS = ["run", "nix", "toolchain", "os", "environment"];
const GENERATED_KEYS = ["paths", "command", "on_failure_units"];
const LANDING_CHECK_KEYS = ["workflow", "artifact", "file"];
/** A landing check's name, which its quests' file names and branches carry. */
const LANDING_CHECK = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** Each kind's table in quest.toml. */
const TABLE = { test: "tests", setup: "setup" } as const;

/**
 * Every task `task` may run after, for all its units or, through `unit_after`, for some of them. Which of a workspace's
 * units a run takes is known only once Cargo or the root package.json is read, so planning from the manifest alone
 * assumes each.
 */
export function possibleAfter(task: ManifestTask): string[] {
	return [...new Set([...task.after, ...Object.values(task.unitAfter).flat()])];
}

/** Where a task's problems are noted: its table's header. */
const header = (task: { kind: ManifestTask["kind"]; name: string }) => `[${TABLE[task.kind]}.${task.name}]`;

type Table = Record<string, unknown>;

/** A TOML table, which `parseToml` gives as a plain object, unlike a date. */
const isTable = (value: unknown): value is Table =>
	typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype;

/** Reads typed values out of the parsed TOML, noting each problem under the table it came from. */
class Reader {
	readonly problems: string[] = [];
	source = MANIFEST_FILE;

	problem(where: string, message: string): void {
		this.problems.push(`${this.source}: ${where}: ${message}`);
	}

	/** Note each key of `table` outside `known`. */
	keys(where: string, table: Table, known: readonly string[]): void {
		for (const key of Object.keys(table)) if (!known.includes(key)) this.problem(where, `unknown key \`${key}\``);
	}

	string(where: string, value: unknown): string | undefined {
		if (typeof value === "string" && value.trim() !== "") return value;
		this.problem(where, "expected a non-empty string");
		return undefined;
	}

	boolean(where: string, value: unknown): boolean | undefined {
		if (typeof value === "boolean") return value;
		this.problem(where, "expected true or false");
		return undefined;
	}

	/** A positive whole number. */
	count(where: string, value: unknown): number | null {
		if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
		this.problem(where, "expected a positive whole number");
		return null;
	}

	/** A size in bytes. */
	bytes(where: string, value: unknown): number | null {
		const bytes = typeof value === "string" ? parseBytes(value) : null;
		if (bytes === null) this.problem(where, BYTES_EXPECTED);
		return bytes;
	}

	/** A list of distinct strings, each of which `check` accepts or explains. */
	list(where: string, value: unknown, check: (item: string) => string | null): string[] {
		if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
			this.problem(where, "expected a list of strings");
			return [];
		}
		const items = value as string[];
		for (const item of items) {
			const error = check(item);
			if (error !== null) this.problem(where, `\`${item}\`: ${error}`);
		}
		const repeated = items.filter((item, index) => items.indexOf(item) !== index);
		for (const item of new Set(repeated)) this.problem(where, `\`${item}\` is listed twice`);
		return items;
	}

	patterns(where: string, value: unknown): string[] {
		return this.list(where, value, patternError);
	}

	labels(where: string, value: unknown): string[] {
		return this.list(where, value, (item) => (LABEL.test(item) ? null : "expected letters, digits, `_`, `.`, or `-`"));
	}

	/** A file path from the repository root. */
	file(where: string, value: unknown): string | null {
		const path = this.string(where, value);
		if (path === undefined) return null;
		const error = /[*?]/.test(path) || path.endsWith("/") ? "expected a file path, not a pattern" : patternError(path);
		if (error !== null) this.problem(where, error);
		return path;
	}
}

/** A manifest as its tree holds it: its text, a symlink or anything else that is no regular file, or null for none. */
export type ManifestSource = { kind: "file"; text: string } | { kind: "link" } | null;

/** Reads a path from the repository root out of a working tree or a commit. */
export type ReadFile = (path: string) => ManifestSource;

/** How to read `commit`, through a `git` that returns a command's output and throws when it fails. */
export function commitReader(git: (args: string[]) => string, commit: string): ReadFile {
	return (path) => {
		const entry = git(["ls-tree", "--full-tree", commit, "--", path]);
		if (entry === "") return null;
		const oid = /^100\d+ blob (\w+)\t/.exec(entry)?.[1];
		return oid === undefined ? { kind: "link" } : { kind: "file", text: git(["cat-file", "blob", oid]) };
	};
}

const textReader =
	(text: string): ReadFile =>
	(path) =>
		path === MANIFEST_FILE ? { kind: "file", text } : null;

/** Parse a self-contained document. Includes require loadQuestManifest. */
export function parseQuestManifest(text: string): ParsedManifest {
	return loadQuestManifest(textReader(text));
}

/** The TOML of `file`, or an empty table once its problem is noted. */
function document(read: Reader, file: ManifestSource): Table {
	if (file === null) read.problems.push(`${read.source}: there is no such file`);
	else if (file.kind === "link") read.problems.push(`${read.source}: must be a regular file, not a symlink`);
	else {
		try {
			return parseToml(file.text);
		} catch (error) {
			if (!(error instanceof TomlError)) throw error;
			read.problems.push(`${read.source}: ${error.message}`);
		}
	}
	return {};
}

/** Paths to prefetch for asynchronous tree readers. The loader reports any errors. */
export function manifestIncludes(text: string): string[] {
	const read = new Reader();
	return readRepo(read, document(read, { kind: "file", text }).repo ?? {}).include;
}

/**
 * Parse and validate a repository's `quest.toml` and the manifests it includes, which hold only tests and setup steps:
 * the TOML, every key and value, and that each `after` and `unit_after` entry names a declared test a run of this one's tier includes, or
 * a setup step (the only kind a setup step may name), that declares `outputs` or runs on every platform this one does,
 * without a cycle, and that no release-gating test runs after a `release_gate = false` one.
 */
export function loadQuestManifest(readFile: ReadFile): ParsedManifest {
	const read = new Reader();
	const root = document(read, readFile(MANIFEST_FILE));
	read.keys("top level", root, ["repo", "tests", "setup", "fmt", "land", "gate"]);
	const repo = readRepo(read, root.repo ?? {});
	const fmt = root.fmt === undefined ? null : readFmt(read, root.fmt, repo.toolchain);
	const land = readLand(read, root.land ?? {});
	const gate = readGate(read, root.gate ?? {});
	const tasks: ManifestTask[] = [];
	/** The tests whose `cache` is the default, which depends on whether another task runs after them. */
	const settle: ManifestTask[] = [];
	/** The tests whose own table sets `cache = "remote"`. */
	const shared = new Set<ManifestTask>();
	const files = new Map([[MANIFEST_FILE, root]]);
	for (const path of repo.include) {
		read.source = path;
		const part = document(read, readFile(path));
		read.keys("top level", part, ["tests", "setup"]);
		files.set(path, part);
	}
	for (const kind of ["test", "setup"] as const)
		for (const [source, file] of files) {
			read.source = source;
			const tables = file[TABLE[kind]] ?? {};
			if (!isTable(tables)) {
				read.problem(TABLE[kind], `expected a table of \`[${TABLE[kind]}.<name>]\` tables`);
				continue;
			}
			for (const [name, table] of Object.entries(tables)) {
				const task = readTask(read, kind, name, table, repo, source);
				if (task === null) continue;
				// One name space, so an `after` entry names one task.
				const previous = tasks.find((other) => other.name === name);
				if (previous) {
					read.problem(
						header(task),
						previous.sourceFile === source
							? `[tests.${name}] has the same name; a setup step needs its own`
							: `duplicate task from ${previous.sourceFile}`,
					);
					continue;
				}
				tasks.push(task);
				if (gate.requireMemory && task.phase === "main" && (table as Table).memory === undefined)
					read.problem(header(task), "missing `memory`, which [gate] require_memory asks of each main-phase test");
				if ((table as Table).cache === "remote") {
					shared.add(task);
					if (repo.taskCache === null)
						read.problem(
							`${header(task)} cache`,
							'cache = "remote" requires [repo] task_cache = "public" or "private"',
						);
				}
				if (task.cpuFeatures && task.toolchain === "host")
					read.problem(`${header(task)} cpu_features`, "a host task has no digest to name the host's CPU features in");
				if (task.cache && task.toolchain === "host")
					read.problem(
						`${header(task)} cache`,
						"nothing pins the host's own tools, so its result cannot be reused; pin them with Nix or mise",
					);
				else if (task.cache && task.tier === "weekly")
					read.problem(
						`${header(task)} cache`,
						"a weekly test must run again on the same code, so its result cannot be reused",
					);
				else if (task.cache && task.outputs.length > 0)
					read.problem(`${header(task)} cache`, "a reused result would leave its `outputs` unwritten");
				// A result reused for a task others run after would leave them without the files it writes.
				else if (kind === "test" && (table as Table).cache === undefined) settle.push(task);
			}
		}
	const producers = new Set(tasks.flatMap(possibleAfter));
	for (const task of settle) if (producers.has(task.name)) task.cache = false;
	// What a mise prerequisite wrote came from a host no digest names in full, so its consumers' passes stay there too
	// unless their own tables share them.
	const byName = new Map(tasks.map((task) => [task.name, task]));
	const usesMise = (task: ManifestTask, seen = new Set<string>()): boolean =>
		task.toolchain === "mise" ||
		possibleAfter(task).some((name) => {
			const before = byName.get(name);
			if (before === undefined || seen.has(name)) return false;
			seen.add(name);
			return usesMise(before, seen);
		});
	for (const task of tasks) if (task.cache === "remote" && !shared.has(task) && usesMise(task)) task.cache = "local";
	if (land.generated !== null) {
		read.source = MANIFEST_FILE;
		const where = "[land.generated] on_failure_units";
		for (const unit of land.generated.onFailureUnits) {
			const [name = "", member, extra] = unit.split(":", 3);
			const task = byName.get(name);
			if (unit.trim() === "") continue; // readGenerated already reported it.
			if (member === "" && extra === undefined) read.problem(where, `\`${unit}\` needs a member name after the colon`);
			// Use the same alphabet as failedUnit in land-watch-red.
			else if (!/^[a-zA-Z0-9._@/-]+(?::[a-zA-Z0-9._@/-]+)?$/.test(unit))
				read.problem(where, `\`${unit}\` must be a unit or unit:member`);
			else if (task === undefined) {
				// The queue may report checks outside quest.toml. Catch likely typos before exact matching drops them.
				const close = tasks.find((t) => t.kind === "test" && oneTypo(name, t.name));
				if (close) read.problem(where, `no test is named \`${name}\`. Did you mean \`${close.name}\`?`);
			} else if (task.kind !== "test") read.problem(where, `no test is named \`${name}\``);
			else if (member !== undefined && task.workspace === null)
				read.problem(where, `\`${unit}\` names a member but \`${name}\` has no workspace`);
		}
	}
	checkAfter(read, tasks);
	checkReleaseGate(read, tasks);
	checkReports(read, tasks);
	return read.problems.length > 0
		? { ok: false, problems: read.problems }
		: { ok: true, manifest: { repo, tasks, fmt, land, gate } };
}

/** Why `path` cannot name an artifact or an included manifest, or null when it can. */
function artifactPath(path: string): string | null {
	return (
		patternError(path) ??
		(path.includes(":") || path.includes("\0") || path.split("/").some((part) => /^\.git[. ]*$/i.test(part))
			? "expected a repository-relative path outside Git metadata"
			: null)
	);
}

/** The platforms `table` targets through `platforms`, or `os` and `arch`, or else `defaults`. */
function readPlatforms(
	read: Reader,
	where: string,
	table: Table,
	nix: boolean,
	defaults: readonly Platform[],
): Platform[] {
	const noted = read.problems.length;
	const list = <T extends string>(key: string, choices: readonly T[]): T[] => {
		const items = read.list(`${where} ${key}`, table[key], (item) =>
			choices.includes(item as T) ? null : `expected one of ${choices.join(", ")}`,
		);
		return items.filter((item): item is T => choices.includes(item as T));
	};
	let targets: Platform[];
	if (table.platforms !== undefined) {
		if (table.os !== undefined || table.arch !== undefined) read.problem(where, "cannot mix platforms with os or arch");
		targets = list("platforms", TASK_PLATFORMS);
	} else if (table.os !== undefined || table.arch !== undefined) {
		const os = table.os === undefined ? HOST.filter((host) => !nix || host !== "windows") : list("os", HOST);
		const arch: TaskArch[] =
			table.arch === undefined ? TASK_ARCHES.filter((a) => a !== "armv7") : list("arch", TASK_ARCHES);
		if (table.os !== undefined && table.arch !== undefined)
			for (const system of os)
				for (const cpu of arch)
					if (!validPlatform(`${system}/${cpu}`)) read.problem(where, `unsupported platform ${system}/${cpu}`);
		targets = TASK_PLATFORMS.filter((p) => {
			const [system, cpu] = platformParts(p);
			return os.includes(system) && arch.includes(cpu);
		});
	} else targets = defaults.filter((p) => !nix || !p.startsWith("windows/"));
	if (targets.length === 0 && read.problems.length === noted) read.problem(where, "names no supported platform");
	if (nix && targets.some((p) => p.startsWith("windows/")))
		read.problem(
			`${where} ${table.os === undefined ? "platforms" : "os"}`,
			"Nix does not run on windows; set `nix = false` for a task that runs there",
		);
	return TASK_PLATFORMS.filter((p) => targets.includes(p));
}

function readRepo(read: Reader, table: unknown): ManifestRepo {
	const repo: ManifestRepo = {
		merge: "main",
		stable: "stable",
		cache: [],
		taskCache: null,
		invalidateAll: [],
		shell: [],
		shellEnvCache: true,
		ci: true,
		autoMerge: true,
		decisions: "maintainer",
		review: "sized",
		conventionalTitles: null,
		platforms: [...DEFAULT_PLATFORMS],
		primary: "linux/aarch64",
		include: [],
		toolchain: "nix",
	};
	if (!isTable(table)) {
		read.problem("repo", "expected a table");
		return repo;
	}
	read.keys("[repo]", table, REPO_KEYS);
	if (table.merge !== undefined) repo.merge = read.string("[repo] merge", table.merge) ?? repo.merge;
	if (table.stable !== undefined) repo.stable = read.string("[repo] stable", table.stable) ?? repo.stable;
	if (table.cache !== undefined) repo.cache = read.labels("[repo] cache", table.cache);
	if (table.task_cache !== undefined) {
		const value = TASK_VISIBILITIES.find((each) => each === table.task_cache);
		if (value !== undefined) repo.taskCache = value;
		else read.problem("[repo] task_cache", 'expected "public" or "private"');
	}
	if (table.invalidate_all !== undefined)
		repo.invalidateAll = read.patterns("[repo] invalidate_all", table.invalidate_all);
	if (table.shell !== undefined) repo.shell = read.patterns("[repo] shell", table.shell);
	if (table.shell_env_cache !== undefined)
		repo.shellEnvCache = read.boolean("[repo] shell_env_cache", table.shell_env_cache) ?? repo.shellEnvCache;
	if (table.ci !== undefined) repo.ci = read.boolean("[repo] ci", table.ci) ?? repo.ci;
	if (table.auto_merge !== undefined)
		repo.autoMerge = read.boolean("[repo] auto_merge", table.auto_merge) ?? repo.autoMerge;
	if (table.decisions !== undefined) {
		const value = DECISION_OWNERS.find((each) => each === table.decisions);
		if (value !== undefined) repo.decisions = value;
		else read.problem("[repo] decisions", 'expected "maintainer" or "orchestrator"');
	}
	if (table.review !== undefined) {
		const value = REVIEW_POLICIES.find((each) => each === table.review);
		if (value !== undefined) repo.review = value;
		else read.problem("[repo] review", 'expected "sized" or "guarded"');
	}
	if (table.conventional_titles !== undefined)
		repo.conventionalTitles = read.boolean("[repo] conventional_titles", table.conventional_titles) ?? null;
	repo.toolchain = readToolchain(read, "[repo]", table, repo.toolchain);
	if (table.include !== undefined) {
		const validate = (path: string) =>
			artifactPath(path) ??
			// Its name marks it to whatever guards or watches manifests by path, as the root's does.
			(!path.endsWith(`/${MANIFEST_FILE}`) || /[*?]/.test(path)
				? `expected the path of a ${MANIFEST_FILE} in a directory below the root`
				: null);
		repo.include = read
			.list("[repo] include", table.include, validate)
			.filter((path, index, all) => validate(path) === null && all.indexOf(path) === index);
	}
	const noted = read.problems.length;
	repo.platforms = readPlatforms(read, "[repo]", table, false, DEFAULT_PLATFORMS);
	if (table.primary !== undefined) {
		const primary = read.string("[repo] primary", table.primary);
		if (primary !== undefined && validPlatform(primary)) repo.primary = primary;
		else if (primary !== undefined) read.problem("[repo] primary", `expected one of ${TASK_PLATFORMS.join(", ")}`);
	}
	if (read.problems.length === noted && !repo.platforms.includes(repo.primary))
		read.problem("[repo] primary", `${repo.primary} is outside the repository's platforms`);
	return repo;
}

/**
 * Why the base whose tree `readFile` reads lands no PR without a maintainer's pick, or null when it does or has no
 * `quest.toml`. An invalid manifest may hide the opt-out, so it counts as one.
 */
export function autoMergeOptOut(readFile: ReadFile): string | null {
	if (readFile(MANIFEST_FILE) === null) return null;
	const parsed = loadQuestManifest(readFile);
	if (!parsed.ok) return `the base's ${MANIFEST_FILE} is invalid: ${parsed.problems.join("; ")}`;
	return parsed.manifest.repo.autoMerge ? null : `the base's ${MANIFEST_FILE} sets [repo] auto_merge = false`;
}

export { DECISION_OWNERS, orchestratorDecisions, REVIEW_POLICIES, reviewGuard } from "./manifest-decisions";

/** The configs release-plz reads at a repository's root, whose changelogs and bumps come from conventional titles. */
const RELEASE_PLZ_FILES = ["release-plz.toml", ".release-plz.toml"];
/** The root files {@link conventionalTitles} reads, for a caller that fetches them first. */
export const TITLE_POLICY_FILES: readonly string[] = [MANIFEST_FILE, ...RELEASE_PLZ_FILES];

/**
 * What makes the base whose tree `readFile` reads require Conventional Commits PR titles, or null when nothing does:
 * `[repo] conventional_titles` when set, else a release-plz config. A setting nothing can read may be an opt-in, so it
 * counts as one. Other mistakes in the manifest decide nothing here.
 */
export function conventionalTitles(readFile: ReadFile): string | null {
	const source = readFile(MANIFEST_FILE);
	if (source !== null) {
		const invalid = `the invalid [repo] conventional_titles in ${MANIFEST_FILE}`;
		if (source.kind === "link") return invalid;
		let repo: unknown;
		try {
			repo = parseToml(source.text).repo;
		} catch (error) {
			if (error instanceof TomlError) return invalid;
			throw error;
		}
		if (repo !== undefined && !isTable(repo)) return invalid;
		const value = repo?.conventional_titles;
		if (value === false) return null;
		if (value === true) return `[repo] conventional_titles in ${MANIFEST_FILE}`;
		if (value !== undefined) return invalid;
	}
	return RELEASE_PLZ_FILES.find((path) => readFile(path) !== null) ?? null;
}

/** The branch PRs merge into, and the one it promotes into. */
export interface RepoBranches {
	merge: string;
	stable: string;
}

/** The branch promoting `[repo] merge` into `[repo] stable`, which only its refresh job writes. */
export const PROMOTION = "quest-sync/main-to-stable";
/** The branch syncing `[repo] stable` back into `[repo] merge`. */
export const BACK_SYNC = "quest-sync/stable-to-main";

/**
 * The branches `[repo] merge` and `[repo] stable` name in the `quest.toml` text `manifest` (`main` and `stable` without
 * them, or without a file), or null when it is not TOML or either is not a branch name. Only these keys are read, so a
 * manifest written for another quest release still names them.
 */
export function repoBranches(manifest: string | null): RepoBranches | null {
	let repo: unknown;
	try {
		repo = manifest === null ? undefined : parseToml(manifest).repo;
	} catch (error) {
		if (error instanceof TomlError) return null;
		throw error;
	}
	const defaults = (parseQuestManifest("") as { ok: true; manifest: { repo: RepoBranches } }).manifest.repo;
	const { merge = defaults.merge, stable = defaults.stable } = (repo ?? {}) as Record<string, unknown>;
	const named = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
	return named(merge) && named(stable) ? { merge, stable } : null;
}

/** Why a command cannot set the variable `name` in its environment, or null when it can. */
const nameProblem = (name: string, reserved: readonly string[]): string | null =>
	!VARIABLE.test(name)
		? `\`${name}\` is not a variable name`
		: reserved.includes(name)
			? `quest test sets \`${name}\` itself`
			: null;

/** Why `task` cannot take the variable `name` over its `environment`, or null when it can. */
export function variableProblem(task: ManifestTask, name: string): string | null {
	return nameProblem(name, RESERVED) ?? (!task.ci && name.toUpperCase() === "CI" ? "`ci = false` strips `CI`" : null);
}

/** A table's `toolchain`, or its `nix` shorthand. */
function readToolchain(read: Reader, where: string, table: Table, otherwise: Toolchain): Toolchain {
	const nix = table.nix === undefined ? undefined : read.boolean(`${where} nix`, table.nix);
	const short = nix === undefined ? undefined : nix ? "nix" : "host";
	if (table.toolchain === undefined) return short ?? otherwise;
	const toolchain = TOOLCHAINS.find((each) => each === table.toolchain);
	if (toolchain === undefined) read.problem(`${where} toolchain`, 'expected "nix", "mise", or "host"');
	else if (nix !== undefined && nix !== (toolchain === "nix"))
		read.problem(`${where} nix`, `\`nix = ${nix}\` conflicts with \`toolchain = "${toolchain}"\``);
	return toolchain ?? short ?? otherwise;
}

/** A test's `cache`: a scope, or true for its toolchain's default one. */
function readCache(read: Reader, where: string, value: unknown, toolchain: Toolchain): CacheScope | false {
	if (typeof value === "boolean") return value && (toolchain === "mise" ? "local" : "remote");
	const scope = CACHE_SCOPES.find((each) => each === value);
	if (scope === undefined) read.problem(where, 'expected true, false, "local", or "remote"');
	return scope ?? false;
}

/** The keys a task and `[fmt]` share: its script, toolchain, where, and variables. */
function readCommand(
	read: Reader,
	where: string,
	table: Table,
	/** The variables the caller sets itself, which `environment` cannot replace. */
	reserved: readonly string[],
	defaults: Platform[] = DEFAULT_PLATFORMS,
	otherwise: Toolchain = "nix",
): { run: string; toolchain: Toolchain; os: Host[]; platforms: Platform[]; environment: Record<string, string> } {
	const field = (key: string) => `${where} ${key}`;
	let run: string | undefined;
	if (table.run === undefined) read.problem(where, "missing `run`");
	else run = read.string(field("run"), table.run);

	const toolchain = readToolchain(read, where, table, otherwise);
	const nix = toolchain === "nix";
	const platforms = readPlatforms(read, where, table, nix, defaults);
	const os = HOST.filter((host) => platforms.some((p) => platformParts(p)[0] === host));
	const environment: Record<string, string> = {};
	if (table.environment !== undefined) {
		if (!isTable(table.environment)) read.problem(field("environment"), "expected a table of strings");
		else
			for (const [key, value] of Object.entries(table.environment)) {
				const problem = nameProblem(key, reserved);
				if (problem !== null) read.problem(field("environment"), problem);
				if (typeof value !== "string") read.problem(field("environment"), `\`${key}\` is not a string`);
				else environment[key] = value;
			}
	}
	return { run: run ?? "", toolchain, os, platforms, environment };
}

function readGate(read: Reader, table: unknown): ManifestGate {
	if (!isTable(table)) {
		read.problem("[gate]", "expected a table");
		return { requireMemory: false };
	}
	read.keys("[gate]", table, ["require_memory"]);
	const { require_memory: value } = table;
	return { requireMemory: value !== undefined && (read.boolean("[gate] require_memory", value) ?? false) };
}

function readLand(read: Reader, table: unknown): ManifestLand {
	if (!isTable(table)) {
		read.problem("[land]", "expected a table");
		return { generated: null, pruneEmptyEpics: true, landingChecks: [] };
	}
	read.keys("[land]", table, ["generated", "prune_empty_epics", "landing_checks"]);
	const pruneEmptyEpics =
		table.prune_empty_epics === undefined
			? true
			: (read.boolean("[land] prune_empty_epics", table.prune_empty_epics) ?? true);
	return {
		generated: readGenerated(read, table.generated),
		pruneEmptyEpics,
		landingChecks: readLandingChecks(read, table.landing_checks),
	};
}

function readLandingChecks(read: Reader, tables: unknown): LandingCheck[] {
	if (tables === undefined) return [];
	if (!isTable(tables)) {
		read.problem("[land.landing_checks]", "expected a table of `[land.landing_checks.<name>]` tables");
		return [];
	}
	const checks: LandingCheck[] = [];
	for (const [name, table] of Object.entries(tables)) {
		const where = `[land.landing_checks.${name}]`;
		if (!LANDING_CHECK.test(name)) read.problem(where, "expected a lowercase kebab-case name");
		if (!isTable(table)) {
			read.problem(where, "expected a table");
			continue;
		}
		read.keys(where, table, LANDING_CHECK_KEYS);
		const field = (key: string) => `${where} ${key}`;
		let workflow = "";
		if (table.workflow === undefined) read.problem(where, "missing `workflow`");
		else {
			workflow = read.string(field("workflow"), table.workflow) ?? "";
			if (workflow && !/^[\w.-]+\.ya?ml$/.test(workflow))
				read.problem(
					field("workflow"),
					"expected a workflow file name under .github/workflows/, such as `landing.yml`",
				);
		}
		let artifact = "";
		if (table.artifact === undefined) read.problem(where, "missing `artifact`");
		else {
			artifact = read.string(field("artifact"), table.artifact) ?? "";
			// The characters `actions/upload-artifact` refuses in a name.
			if (/[":<>|*?\\/\r\n]/.test(artifact)) read.problem(field("artifact"), "is not a name an artifact can take");
		}
		let file = "";
		if (table.file === undefined) read.problem(where, "missing `file`");
		else file = read.file(field("file"), table.file) ?? "";
		checks.push({ name, workflow, artifact, file });
	}
	return checks;
}

/** Short language codes (js vs rs, js-check vs rs-check) and numbered shards can name parallel checks. */
function checkFamily(name: string): string {
	return name.replace(/(^|[-_])[a-z]{1,2}(?=$|[-_])/gi, "$1@").replace(/\d+/g, "#");
}

/** A single insertion, deletion, substitution, or adjacent swap in distinct task names. */
function oneTypo(a: string, b: string): boolean {
	if (Math.abs(a.length - b.length) > 1 || checkFamily(a) === checkFamily(b)) return false;
	let i = 0;
	while (i < a.length && a[i] === b[i]) i++;
	if (a.length > b.length) return a.slice(i + 1) === b.slice(i);
	if (a.length < b.length) return a.slice(i) === b.slice(i + 1);
	return (
		a.slice(i + 1) === b.slice(i + 1) || (a[i] === b[i + 1] && b[i] === a[i + 1] && a.slice(i + 2) === b.slice(i + 2))
	);
}

function readGenerated(read: Reader, generated: unknown): LandGenerated | null {
	if (generated === undefined) return null;
	if (!isTable(generated)) {
		read.problem("[land.generated]", "expected a table");
		return null;
	}
	read.keys("[land.generated]", generated, GENERATED_KEYS);
	const where = (key: string) => `[land.generated] ${key}`;
	let paths: string[] = [];
	if (generated.paths === undefined) read.problem("[land.generated]", "missing `paths`");
	else {
		// Exact paths, since the watcher's validator allows a change to exactly these and nothing a pattern might reach.
		const error = (path: string) =>
			/[*?]/.test(path) || path.endsWith("/")
				? "expected a file or directory path, not a pattern"
				: path.split("/").includes(".git")
					? "names Git's own metadata"
					: patternError(path);
		paths = read.list(where("paths"), generated.paths, error);
		if (Array.isArray(generated.paths) && generated.paths.length === 0) read.problem(where("paths"), "names no path");
		const valid = paths.filter((path) => error(path) === null);
		for (const path of valid)
			if (valid.some((other) => other !== path && path.startsWith(`${other}/`)))
				read.problem(where("paths"), `\`${path}\` lies under another listed path`);
	}
	let command: string[] = [];
	if (generated.command === undefined) read.problem("[land.generated]", "missing `command`");
	else if (
		!Array.isArray(generated.command) ||
		generated.command.length === 0 ||
		generated.command.some((arg) => typeof arg !== "string")
	)
		read.problem(where("command"), "expected a non-empty list of strings, the command's argv");
	else {
		command = generated.command as string[];
		if (command[0]!.trim() === "") read.problem(where("command"), "names no program");
	}
	let onFailureUnits: string[] = [];
	if (generated.on_failure_units !== undefined)
		onFailureUnits = read.list(where("on_failure_units"), generated.on_failure_units, (unit) =>
			unit.trim() === "" ? "expected a non-empty string" : null,
		);
	return { paths, command, onFailureUnits };
}

function readFmt(read: Reader, table: unknown, otherwise: Toolchain): ManifestFmt | null {
	if (!isTable(table)) {
		read.problem("[fmt]", "expected a table");
		return null;
	}
	read.keys("[fmt]", table, FMT_KEYS);
	// A formatter without an explicit target keeps the pre-platform behavior: every native Nix host.
	const { run, toolchain, os, environment } = readCommand(read, "[fmt]", table, [], DEFAULT_PLATFORMS, otherwise);
	return { run, toolchain, os, environment };
}

function readTask(
	read: Reader,
	kind: ManifestTask["kind"],
	name: string,
	table: unknown,
	/** `[repo]`, whose `ci` and toolchain a task's own table overrides. */
	repo: Pick<ManifestRepo, "ci" | "platforms" | "toolchain">,
	sourceFile: string,
): ManifestTask | null {
	const where = header({ kind, name });
	if (!NAME.test(name)) read.problem(where, "a task name holds only letters, digits, `_`, and `-`");
	if (!isTable(table)) {
		read.problem(where, "expected a table");
		return null;
	}
	read.keys(where, table, kind === "test" ? TEST_KEYS : SETUP_KEYS);
	const field = (key: string) => `${where} ${key}`;

	let tier: TaskTier | undefined;
	if (kind === "test") {
		if (table.tier === undefined) read.problem(where, "missing `tier`");
		else if (TASK_TIERS.includes(table.tier as TaskTier)) tier = table.tier as TaskTier;
		else read.problem(field("tier"), `expected one of ${TASK_TIERS.join(", ")}`);
	}
	let phase: TaskPhase = "main";
	if (kind === "test" && table.phase !== undefined) {
		const value = TASK_PHASES.find((each) => each === table.phase);
		if (value !== undefined) phase = value;
		else read.problem(field("phase"), `expected one of ${TASK_PHASES.join(", ")}`);
	}
	const { run, toolchain, os, platforms, environment } = readCommand(
		read,
		where,
		table,
		RESERVED,
		repo.platforms,
		repo.toolchain,
	);
	let devShell = "default";
	if (table.dev_shell !== undefined) {
		if (toolchain !== "nix") read.problem(field("dev_shell"), "applies only to a task that runs in Nix");
		else if (typeof table.dev_shell !== "string" || !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(table.dev_shell))
			read.problem(field("dev_shell"), "expected a single Nix attribute name, such as `rust`");
		else devShell = table.dev_shell;
	}

	const list = (key: string, parse: (where: string, value: unknown) => string[]) =>
		table[key] === undefined ? [] : parse(field(key), table[key]);
	const task: ManifestTask = {
		name,
		kind,
		tier: kind === "setup" ? null : (tier ?? "pr"),
		phase: kind === "setup" ? null : phase,
		tags: list("tags", (where, value) => {
			const tags = read.labels(where, value);
			if (Array.isArray(value) && value.length === 0) read.problem(where, "expected at least one tag");
			return tags;
		}),
		run,
		after: list("after", (where, value) => read.list(where, value, () => null)),
		// A setup step's own inputs select only its consumers, through `after`.
		paths: kind === "setup" ? [] : table.paths === undefined ? null : read.patterns(field("paths"), table.paths),
		exclude: list("exclude", (where, value) => read.patterns(where, value)),
		inputs: list("inputs", (where, value) => read.patterns(where, value)),
		caches: list("caches", (where, value) => read.labels(where, value)),
		cpus: table.cpus === undefined ? null : read.count(field("cpus"), table.cpus),
		memory: table.memory === undefined ? null : read.bytes(field("memory"), table.memory),
		os,
		platforms,
		scoped: table.platforms !== undefined || table.os !== undefined || table.arch !== undefined,
		outputs: list("outputs", (where, value) => read.list(where, value, artifactPath)),
		sourceFile,
		capabilities: list("capabilities", (where, value) => read.labels(where, value)),
		...(toolchain === "nix" ? { toolchain, devShell } : { toolchain, devShell: null }),
		workspace: null,
		excludeUnits: [],
		unitInputs: Object.create(null),
		unitScope: "coarse",
		unitAfter: Object.create(null),
		// A test's default is settled once every task's `after` is known. A nightly or weekly test, such as a benchmark
		// or a live interop suite, must run again on the same code, and metrics describe the run that wrote them: a
		// reused pass would skip each. A deterministic nightly test may still opt in, so a `main` nightly's passes serve
		// the release gate. A setup step writes files its consumers read, which a reused pass would not restore.
		cache:
			kind === "setup"
				? false
				: readCache(
						read,
						field("cache"),
						table.cache ??
							(toolchain !== "host" &&
								tier !== "nightly" &&
								tier !== "weekly" &&
								table.metrics === undefined &&
								(table.outputs === undefined || (Array.isArray(table.outputs) && table.outputs.length === 0))),
						toolchain,
					),
		cpuFeatures:
			table.cpu_features === undefined ? false : (read.boolean(field("cpu_features"), table.cpu_features) ?? false),
		releaseGate: kind === "test" && tier !== "weekly",
		environment,
		pass: list("pass", (where, value) =>
			read.list(where, value, (item) =>
				!VARIABLE.test(item)
					? "is not a variable name"
					: RESERVED.includes(item)
						? `quest test sets \`${item}\` itself`
						: null,
			),
		),
		ci: table.ci === undefined ? repo.ci : (read.boolean(field("ci"), table.ci) ?? repo.ci),
		junit: table.junit === undefined ? null : read.file(field("junit"), table.junit),
		metrics: table.metrics === undefined ? null : read.file(field("metrics"), table.metrics),
	};
	for (const key of ["paths", "inputs"] as const)
		for (const path of task[key] ?? []) {
			if (/[*?]/.test(path)) continue;
			const excluded = task.exclude.find((pattern) => matches(pattern, path));
			if (excluded !== undefined) read.problem(field(key), `\`${path}\` is excluded by \`${excluded}\``);
		}
	// A task that strips `CI` cannot also ask for it.
	if (!task.ci) {
		const from =
			table.ci === undefined ? "`[repo] ci = false` strips; set `ci = true` here to keep it" : "`ci = false` strips";
		if (task.pass.some((name) => name.toUpperCase() === "CI"))
			read.problem(field("pass"), `names \`CI\`, which ${from}`);
		if (Object.keys(task.environment).some((name) => name.toUpperCase() === "CI"))
			read.problem(field("environment"), `sets \`CI\`, which ${from}`);
	}
	if (toolchain === "host" && task.pass.length > 0)
		read.problem(field("pass"), "host tasks already receive the caller's environment");
	const assigned = new Set(Object.keys(environment).map((name) => name.toUpperCase()));
	for (const name of task.pass)
		if (assigned.has(name.toUpperCase())) read.problem(field("pass"), `\`${name}\` is also set by \`environment\``);
	if (kind === "test" && table.release_gate !== undefined) {
		const gate = read.boolean(field("release_gate"), table.release_gate);
		if (tier !== "nightly")
			read.problem(
				field("release_gate"),
				"applies only to a nightly test: pr, gate, and release-gate tests always gate a release, and weekly tests never do",
			);
		else if (gate !== undefined) task.releaseGate = gate;
	}
	if (table.workspace !== undefined) {
		const kind = WORKSPACES.find((each) => each === table.workspace);
		if (kind !== undefined) task.workspace = kind;
		else read.problem(field("workspace"), 'expected "cargo" or "js"');
	}
	if (table.exclude_units !== undefined) {
		task.excludeUnits = read.list(field("exclude_units"), table.exclude_units, (item) =>
			UNIT_PATTERN.test(item) ? null : "expected a unit name, with `*` and `?` wildcards",
		);
		if (task.workspace === null) read.problem(field("exclude_units"), "applies only to a task with `workspace`");
	}
	if (table.unit_inputs !== undefined) {
		const at = field("unit_inputs");
		if (task.workspace === null) read.problem(at, "applies only to a task with `workspace`");
		if (!isTable(table.unit_inputs)) read.problem(at, "expected a table of input patterns by unit name");
		else
			for (const [name, patterns] of Object.entries(table.unit_inputs)) {
				if (read.string(at, name) === undefined) continue;
				task.unitInputs[name] = read.patterns(`${at} ${name}`, patterns);
				if (Array.isArray(patterns) && patterns.length === 0)
					read.problem(`${at} ${name}`, "expected at least one pattern");
			}
	}
	if (table.unit_scope !== undefined) {
		const at = field("unit_scope");
		const scope = read.string(at, table.unit_scope);
		if (scope !== undefined) {
			if (scope !== "package") read.problem(at, 'expected "package"');
			else task.unitScope = scope;
		}
		if (task.workspace !== "js") read.problem(at, 'applies only to a task with workspace = "js"');
	}
	for (const [unit, patterns] of Object.entries(task.unitInputs))
		for (const path of patterns) {
			if (/[*?]/.test(path)) continue;
			const excluded = task.exclude.find((pattern) => matches(pattern, path));
			if (excluded !== undefined)
				read.problem(`${field("unit_inputs")} ${unit}`, `\`${path}\` is excluded by \`${excluded}\``);
		}
	if (table.unit_after !== undefined) {
		const at = field("unit_after");
		if (task.workspace === null) read.problem(at, "applies only to a task with `workspace`");
		if (!isTable(table.unit_after)) read.problem(at, "expected a table of task names by unit name");
		else
			for (const [name, after] of Object.entries(table.unit_after)) {
				if (read.string(at, name) === undefined) continue;
				task.unitAfter[name] = read.list(`${at} ${name}`, after, () => null);
				if (Array.isArray(after) && after.length === 0) read.problem(`${at} ${name}`, "expected at least one task");
			}
	}
	if (
		Array.isArray(table.paths) &&
		table.paths.length === 0 &&
		task.inputs.length === 0 &&
		task.after.length === 0 &&
		Object.keys(task.unitInputs).length === 0 &&
		Object.keys(task.unitAfter).length === 0 &&
		task.workspace === null
	)
		read.problem(
			field("paths"),
			"selects no files on diffs. Omit paths to run on any change, or list at least one pattern",
		);
	if (task.workspace !== null) {
		const cargo = task.workspace === "cargo";
		if (selectsWorkspace(run, task.workspace))
			read.problem(
				field("run"),
				`selects the whole workspace without referencing $${cargo ? "QUEST_CARGO_PACKAGES" : "QUEST_BUN_FILTERS"} or $QUEST_UNITS`,
			);
		// Each unit's pass needs its own metrics, which one run of several units cannot attribute.
		if (task.metrics !== null)
			read.problem(field("metrics"), "a workspace task runs many units at once, so no metrics file can be one unit's");
	}
	return task;
}

/** Skip the options and operands of wrappers that pass the remaining argv to a command. */
function wrappedCommand(words: string[], start: number): number {
	let i = start;
	while (i < words.length) {
		const word = words[i]!;
		if (/^(?:\w+=|(?:exec|command|then|do|if|else|!)$)/.test(word)) {
			i++;
			continue;
		}
		if (!["env", "timeout", "flock", "nice"].includes(word)) break;
		i++;
		while (words[i]?.startsWith("-")) {
			const option = words[i++]!;
			if (option === "--") break;
			if (
				(word === "env" && ["-u", "--unset", "-C", "--chdir"].includes(option)) ||
				(word === "timeout" && ["-k", "--kill-after", "-s", "--signal"].includes(option)) ||
				(word === "flock" && ["-w", "--timeout", "-E", "--conflict-exit-code"].includes(option)) ||
				(word === "nice" && ["-n", "--adjustment"].includes(option))
			)
				i++;
		}
		if (word === "timeout" || word === "flock") i++; // Duration or lock file.
	}
	return i;
}

/** Match a direct invocation or the command after a wrapper's --, stopping at the tool's own --. */
function wholeCommand(words: string[], tool: "cargo" | "bun"): boolean {
	let i = wrappedCommand(words, 0);
	while (words[i] !== tool) {
		const separator = words.indexOf("--", i);
		if (separator < 0) return false;
		i = wrappedCommand(words, separator + 1);
	}
	for (i++; i < words.length && words[i] !== "--"; i++) {
		const flag = words[i]!;
		if (tool === "cargo") {
			if (flag === "--workspace" || flag === "--all") return true;
		} else if (
			flag === "--workspaces" ||
			flag === "--filter=*" ||
			flag === "-F=*" ||
			((flag === "--filter" || flag === "-F") && words[i + 1] === "*")
		)
			return true;
	}
	return false;
}

/** Check direct Cargo and Bun invocations only. Scripts may consume the selection internally. */
function selectsWorkspace(run: string, workspace: WorkspaceKind): boolean {
	const tool = workspace === "cargo" ? "cargo" : "bun";
	const selection =
		tool === "cargo" ? /\$\{?(?:QUEST_CARGO_PACKAGES|QUEST_UNITS)\b/ : /\$\{?(?:QUEST_BUN_FILTERS|QUEST_UNITS)\b/;
	// Keep quoted arguments together. Comments count neither as commands nor as selection references.
	const tokens = /#[^\n]*|[;&|()\n]|(?:[^\s;&|()'"]|'[^']*'|"[^"]*")+/g;
	const words: string[] = [];
	let whole = false;
	for (const [token] of run.replaceAll("\\\n", "").matchAll(tokens)) {
		if (token.startsWith("#")) continue;
		if (selection.test(token)) return false;
		if (/^[;&|()\n]$/.test(token)) {
			whole ||= wholeCommand(words, tool);
			words.length = 0;
		} else words.push(token.replace(/['"]/g, ""));
	}
	return whole || wholeCommand(words, tool);
}

/** Whether `name`, a unit's name, matches `pattern`, where `*` matches any run of characters and `?` any one. */
export function unitMatches(pattern: string, name: string): boolean {
	const source = pattern
		.replace(/[.+^${}()|[\]\\]/g, "\\$&")
		.replace(/\*/g, ".*")
		.replace(/\?/g, ".");
	return new RegExp(`^${source}$`).test(name);
}

/**
 * Note each report path two tasks declare that may run at once, which would collect each other's file: neither runs
 * after the other. Paths compare without case, as macOS and Windows checkouts name files.
 */
function checkReports(read: Reader, tasks: ManifestTask[]): void {
	const byName = new Map(tasks.map((task) => [task.name, task]));
	/** Every task `task` always runs after, directly or not: a run whose units need no `unit_after` task waits on none. */
	const before = (task: ManifestTask, seen = new Set<string>()): Set<string> => {
		for (const name of task.after) {
			const first = byName.get(name);
			if (first === undefined || seen.has(name)) continue;
			seen.add(name);
			before(first, seen);
		}
		return seen;
	};
	const owners = new Map<string, { task: ManifestTask; path: string }[]>();
	for (const task of tasks) {
		read.source = task.sourceFile;
		for (const [key, path] of [
			["junit", task.junit],
			["metrics", task.metrics],
		] as const) {
			if (path === null) continue;
			const others = owners.get(path.toLowerCase()) ?? [];
			const clash = others.find(
				(other) => other.task === task || (!before(task).has(other.task.name) && !before(other.task).has(task.name)),
			);
			if (clash?.task === task) read.problem(`${header(task)} ${key}`, "is also the task's junit report");
			else if (clash !== undefined)
				read.problem(
					`${header(task)} ${key}`,
					`\`${clash.task.name}\` may run at the same time and also writes \`${clash.path}\``,
				);
			owners.set(path.toLowerCase(), [...others, { task, path }]);
		}
	}
}

/** The key of `task` that has it run after `name`, for a problem to name. */
const afterKey = (task: ManifestTask, name: string) => (task.after.includes(name) ? "after" : "unit_after");

/**
 * Note each `after` or `unit_after` entry naming no task, a test a run of the task's tier excludes (a later tier's, or for a weekly
 * test any other tier's), a test from a setup step, or one on fewer platforms that hands over no `outputs`, and each cycle.
 */
function checkAfter(read: Reader, tasks: ManifestTask[]): void {
	const byName = new Map(tasks.map((task) => [task.name, task]));
	for (const task of tasks) {
		read.source = task.sourceFile;
		const entries = [
			...task.after.map((name) => ({ name, where: `${header(task)} after` })),
			...Object.entries(task.unitAfter).flatMap(([unit, after]) =>
				after.map((name) => ({ name, where: `${header(task)} unit_after ${unit}` })),
			),
		];
		for (const { name, where } of entries) {
			const first = byName.get(name);
			if (first === undefined) {
				read.problem(where, `no test or setup step is named \`${name}\``);
				continue;
			}
			// A setup step has no tier, so a test it pulled in could run outside its own.
			if (task.tier === null && first.tier !== null)
				read.problem(where, `\`${name}\` is a test; a setup step runs after only other setup steps`);
			// Otherwise a run of the task's tier would pull in a test that tier leaves out, and a diff could miss the
			// task, since a change reaches it only through producers its tier's run picks from.
			else if (task.tier !== null && first.tier !== null && !includes(task.tier, first.tier))
				read.problem(where, `\`${name}\` is a ${first.tier} test, which a ${task.tier} run must not pull in`);
			// A fast test finishes before any main task starts, so it cannot wait on one; setup steps run in either.
			if (task.phase === "fast" && first.phase === "main")
				read.problem(where, `\`${name}\` is a main-phase test, which a fast-phase test cannot run after`);
			const missing = task.platforms.filter((platform) => !first.platforms.includes(platform));
			if (missing.length > 0 && first.outputs.length === 0)
				read.problem(where, `\`${name}\` does not run on ${missing.join(", ")}`);
		}
	}
	// Depth-first, reporting each cycle once from the first task on it.
	const state = new Map<string, "open" | "done">();
	const visit = (task: ManifestTask, path: string[]) => {
		state.set(task.name, "open");
		for (const name of possibleAfter(task)) {
			const next = byName.get(name);
			if (next === undefined) continue;
			if (state.get(name) === "open") {
				const cycle = [...path.slice(path.indexOf(name)), name];
				read.source = next.sourceFile;
				read.problem(
					`${header(next)} ${afterKey(next, cycle[1]!)}`,
					`cycle ${cycle.map((each) => `\`${each}\``).join(" -> ")}`,
				);
			} else if (!state.has(name)) visit(next, [...path, name]);
		}
		state.set(task.name, "done");
	};
	for (const task of tasks) if (!state.has(task.name)) visit(task, [task.name]);
}

/**
 * Note each release-gating test that runs after, directly or not, a nightly test that sets `release_gate = false`,
 * which a release-gate run would then pull in and let hold a release.
 */
function checkReleaseGate(read: Reader, tasks: ManifestTask[]): void {
	const byName = new Map(tasks.map((task) => [task.name, task]));
	for (const task of tasks) {
		// A pr or gate test runs after no nightly test, which checkAfter notes.
		read.source = task.sourceFile;
		if (!task.releaseGate || (task.tier !== "nightly" && task.tier !== "release-gate")) continue;
		// Breadth-first, so each signal-only test is named by its shortest chain.
		const seen = new Set<string>();
		const queue: string[][] = possibleAfter(task).map((name) => [name]);
		while (queue.length > 0) {
			const chain = queue.shift()!;
			const name = chain[chain.length - 1]!;
			const first = byName.get(name);
			if (first === undefined || seen.has(name)) continue;
			seen.add(name);
			if (first.tier === "nightly" && !first.releaseGate) {
				const via =
					chain.length > 1
						? `, through ${chain
								.slice(0, -1)
								.map((each) => `\`${each}\``)
								.join(" -> ")}`
						: "";
				read.problem(
					`${header(task)} ${afterKey(task, chain[0]!)}`,
					`runs after \`${name}\`, which sets \`release_gate = false\`${via}, so a release-gate run would pull it in`,
				);
				continue;
			}
			for (const next of possibleAfter(first)) queue.push([...chain, next]);
		}
	}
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
