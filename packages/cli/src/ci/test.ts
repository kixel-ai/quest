// `quest test`: the tasks a repository's quest.toml declares, picked for a tier and a change, each through
// `quest gate` and, for a Nix task, in the repository's dev shell, with every task whose `after` tasks passed
// running at once, and a task whose inputs this host already saw pass taking that pass instead of running.
import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { availableParallelism } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { splitJunit } from "@kixel-ai/quest-core/ci-reports";
import { HOST, type Host } from "@kixel-ai/quest-core/doc";
import { InputError } from "@kixel-ai/quest-core/forge";
import {
	chosenTasks,
	commitReader,
	handedOver,
	MANIFEST_FILE,
	type ManifestTask,
	MISE_FILES,
	type Platform,
	patternPaths,
	pickTasks,
	planTasks,
	platformParts,
	possibleAfter,
	reachedPaths,
	redeclaredTasks,
	shellPatterns,
	TASK_ARCHES,
	TASK_PLATFORMS,
	TASK_TIERS,
	type TaskArch,
	type TaskTier,
	TOOLCHAINS,
	unitMatches,
	variableProblem,
} from "@kixel-ai/quest-core/manifest";
import { SHIM_FIRST } from "@kixel-ai/quest-core/wrappers";
import { type Infer, s } from "@kixel-ai/quest-protocol/schema";
import { type TaskResult, type TaskUnit, taskNamesFit } from "@kixel-ai/quest-protocol/task-cache";
import { unitNameSegment } from "@kixel-ai/quest-protocol/unit-name";
import { GitError, git } from "../sys/git";
import { type Canceller, cancelled, canceller, follow, interrupts, requested } from "../sys/interrupt";
import { requireProgram, resolveBash, which } from "../sys/program";
import { CANCEL_GRACE } from "../sys/supervise";
import { gateContext } from "../telemetry/host-runs";
import { decode, junitReport, reportProblem } from "../telemetry/reports";
import { hostMetricsConsent } from "../telemetry/telemetry-config";
import { changes, resolveBase } from "./changed";
import { hostCpuFeatures } from "./cpu-features";
import { worktree } from "./failures";
import { COMMAND_CPUS, type GateGrant, gate, LIGHT_CPUS, LIGHT_MEMORY } from "./gate";
import { bunLockBase, type JsPackage, type JsWorkspace, jsWorkspace } from "./js-workspace";
import { commands, occupies, reservations } from "./lease-ledger";
import { nativeOs, parseRoot, readManifest, toolchainProblem, workingTree } from "./manifest";
import { miseEnvironment } from "./mise";
import {
	applyShellEnvironmentDelta,
	CARGO_REPO_PATTERN,
	type CargoConfigs,
	type CargoCrate,
	type CargoWorkspace,
	cachedDevShell,
	cachedShellDelta,
	cachedShellEnvironment,
	cargoConfigs,
	cargoIncludePaths,
	cargoLockReach,
	cargoWorkspace,
	DEV_SHELL,
	DIRTY,
	devShell,
	digest,
	EVERY_UNIT,
	fileKey,
	inputFiles,
	isTestEntry,
	type LockReach,
	lockReach,
	producersOf,
	regularMode,
	SHELL_LIVE_PREFIXES,
	SHELL_LIVE_VARIABLES,
	SHELL_STABLE_VARIABLES,
	shellInstallable,
	shellVariables,
	stamp,
	type Tree,
	type TreeFile,
	taskCache,
	treeFiles,
	unitSelected,
	unshimmed,
	usesCargo,
	type WorkspaceMember,
	type WorkspaceUnit,
} from "./task-cache";
import { remoteTaskCache, taskCacheEnvironment } from "./task-cache-remote";
import { explicitWorkers, JS_WORKER_CAP } from "./workers";

export { manifestProblems, nativeOs } from "./manifest";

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
interface TestIO {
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

/** The architecture `arch` names, as a manifest's `arch` writes it. */
export function nativeArch(arch: string = process.arch): "aarch64" | "x86_64" {
	if (arch === "arm64") return "aarch64";
	if (arch === "x64") return "x86_64";
	throw new Error(`quest test supports x86_64 and aarch64, not ${arch}`);
}

/** A host as {@link targetPlatforms} reads it. */
interface TargetHost {
	platform: NodeJS.Platform;
	arch: string;
	env: NodeJS.ProcessEnv;
}

/**
 * The platforms `options` names, or this host's when it names none. A run gets exactly one, which this host must
 * execute: its own, or `linux/armv7` on 64-bit Arm Linux whose CPU and kernel run AArch32 programs. A query gets any.
 */
export function targetPlatforms(
	{ os, arch, platforms, json }: Pick<TestOptions, "os" | "arch" | "platforms" | "json">,
	host: TargetHost,
): Platform[] {
	const native = () => {
		const name = `${nativeOs(host.platform)}/${nativeArch(host.arch)}`;
		const found = TASK_PLATFORMS.find((each) => each === name);
		if (found === undefined) throw new Error(`quest test does not support ${name}`);
		return found;
	};
	if (platforms === undefined && os === undefined && arch === undefined) return [native()];
	const named =
		platforms ??
		TASK_PLATFORMS.filter((each) => {
			const [system, cpu] = platformParts(each);
			return (os?.includes(system) ?? true) && (arch?.includes(cpu) ?? true);
		});
	if (named.length === 0) throw new InputError(`no supported platform is ${os!.join(" or ")} on ${arch!.join(" or ")}`);
	if (json) return [...new Set(named)];
	const here = native();
	// An operating system or architecture alone names this host when it is this host's.
	const [system, cpu] = platformParts(here);
	const foreign = platforms?.filter((each) => each !== here) ?? [
		...(os ?? []).filter((each) => each !== system),
		...(arch ?? []).filter((each) => each !== cpu),
	];
	if (foreign.length === 0) return [here];
	if (here === "linux/aarch64" && named.every((each) => each === "linux/armv7")) {
		const setarch = requireProgram("setarch", host.env);
		const probe = spawnSync(setarch, ["linux32", "true"], { env: host.env, encoding: "utf8" });
		if (probe.error) throw probe.error;
		if (probe.status !== 0)
			throw new Error(`this host cannot execute linux/armv7: \`setarch linux32 true\` failed: ${probe.stderr.trim()}`);
		return ["linux/armv7"];
	}
	throw new InputError(
		`quest test executes only this host's (${here}) tasks, not ${foreign.map((each) => `${each}'s`).join(" or ")}; --json lists any platform's`,
	);
}

/**
 * The caller's variables a keyed unit gets over the dev shell's, each recorded in its digest by value, as is the
 * shell's own where the caller sets none: the locale and time zone, `CI`, which test frameworks such as insta read,
 * and the flags Cargo, rustc, and nextest build and test with. Every variable neither these, the carried ones, nor the
 * shell names is cleared, so nothing outside the digest reaches it.
 */
const KEYED_VARIABLES = [
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"TZ",
	"CI",
	"RUSTFLAGS",
	"RUSTDOCFLAGS",
	"CARGO_ENCODED_RUSTFLAGS",
	"CARGO_ENCODED_RUSTDOCFLAGS",
	"CARGO_INCREMENTAL",
	"CARGO_NET_OFFLINE",
];

/**
 * Prefixes of keyed variables, such as `CARGO_PROFILE_DEV_DEBUG`, `CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER`, and
 * `NEXTEST_PROFILE`, less the carried ones that only place or size a build, such as `CARGO_TARGET_DIR`.
 */
const KEYED_PREFIXES = ["CARGO_PROFILE_", "CARGO_BUILD_", "CARGO_TARGET_", "CARGO_RESOLVER_", "NEXTEST_"];

/**
 * The caller's variables carried into keyed tasks unrecorded: where it runs, as whom, and how Nix, Quest's gate,
 * and mbx reach their state and credentials. Disk-backed capture receives only the stable non-secret subset.
 */
const CARRIED_VARIABLES = [...SHELL_STABLE_VARIABLES, ...SHELL_LIVE_VARIABLES];

/** Why a host task is uncached. */
const UNPINNED = "it runs on the host's own tools, which nothing pins";

/** The name mise's tools go by among the dev shells, which no flake attribute can take. */
const MISE_SHELL = "mise.toml";

/** What names the tools `task` runs with. */
const shellOf = (task: ManifestTask) => (task.toolchain === "mise" ? MISE_SHELL : task.devShell);

/** Whether `name` is `CI`, which a task with `ci = false` never gets; Windows ignores case. */
const isCi = (name: string) => (process.platform === "win32" ? name.toUpperCase() : name) === "CI";

/**
 * The variables of `env` named in `names`, or carrying a prefix in `prefixes` and not named in `except`, sorted by
 * name; Windows ignores case.
 */
function variables(
	env: NodeJS.ProcessEnv,
	names: string[],
	prefixes: string[] = [],
	except: string[] = [],
): [string, string][] {
	const fold = (name: string) => (process.platform === "win32" ? name.toUpperCase() : name);
	const wanted = new Set(names.map(fold));
	const unwanted = new Set(except.map(fold));
	return Object.entries(env)
		.filter((entry): entry is [string, string] => {
			const [name, value] = entry;
			const folded = fold(name);
			if (value === undefined || unwanted.has(folded)) return false;
			return wanted.has(folded) || prefixes.some((prefix) => folded.startsWith(prefix));
		})
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** The variables of a shell's derivation that list the packages it holds, whose setup hooks and tools it loads. */
const SHELL_PACKAGES = new Set(
	["buildInputs", "nativeBuildInputs"]
		.flatMap((name) => [name, `propagated${name[0]!.toUpperCase()}${name.slice(1)}`])
		.concat(
			["BuildBuild", "BuildTarget", "HostHost", "TargetTarget"].flatMap((pair) => [
				`deps${pair}`,
				`deps${pair}Propagated`,
			]),
		),
);

const words = (text = "") => text.split(/\s+/).filter(Boolean);

/**
 * Whether `env` holds the shell whose derivation exports `exported`: each variable as it is, except that it may list
 * further packages, and run further commands in its hook, as a default shell does that gathers each task's. Then every
 * tool of the shell's own packages must still be the one the entered shell's packages put first on `PATH`.
 */
function holdsShell(env: NodeJS.ProcessEnv, exported: Record<string, string>): boolean {
	const names = Object.keys(exported);
	if (names.every((name) => env[name] === exported[name])) return true;
	const held = names.every((name) => {
		const [has, wants] = [env[name], exported[name]!];
		if (has === wants) return true;
		if (has === undefined) return false;
		if (SHELL_PACKAGES.has(name)) return words(wants).every((path) => words(has).includes(path));
		return name === "shellHook" && has.includes(wants);
	});
	if (!held) return false;
	const packages = (from: NodeJS.ProcessEnv) => [...SHELL_PACKAGES].flatMap((name) => words(from[name]));
	const bins = new Set(packages(env).map((path) => join(path, "bin")));
	const searched = (env.PATH ?? "").split(delimiter).filter((dir) => bins.has(dir));
	return packages(exported).every((path) => {
		const bin = join(path, "bin");
		return (
			!existsSync(bin) ||
			readdirSync(bin).every((tool) => {
				const first = searched.find((dir) => existsSync(join(dir, tool)));
				return first !== undefined && realpathSync(join(first, tool)) === realpathSync(join(bin, tool));
			})
		);
	});
}

/**
 * Whether `env` is a dev shell entered for the repository at `top` with its toolchain: one holding every variable and
 * package of that shell's derivation, `drv` if already evaluated, so `nix develop ../other` run here claims no checkout.
 * Without Nix, no other flake's shell can have been entered, and the marker alone names host tools, as the `justfile`
 * sets it.
 */
export function inDevShell(
	env: NodeJS.ProcessEnv,
	top: string,
	{ name, drv }: { name: string; drv?: string } = { name: "default" },
): boolean {
	const shell = env[DEV_SHELL];
	if (!shell) return false;
	try {
		if (realpathSync(shell) !== realpathSync(top)) return false;
	} catch {
		return false;
	}
	const nix = which("nix", env);
	if (nix === undefined) return true;
	return holdsShell(env, shellVariables(nix, drv ?? devShell({ nix, top, name, env }), env));
}

/** Everything a cache group's digest names, in the order it is hashed; a part left undefined stays out of the digest. */
interface KeyMaterial {
	version: number;
	system: string;
	cpu: string[] | undefined;
	shell: string;
	run: string;
	environment: [string, string][];
	variables: [string, string][];
	cargoConfig: Exclude<CargoConfigs, { uncached: string }>;
	junit: string | null;
	metrics: string | null;
	unit: unknown;
	files: string[][];
	after: (string | null)[];
}

/** Why quest.toml leaves `task` out of the cache, given the manifest's other `tasks`. */
function uncachedTask(task: ManifestTask, tasks: ManifestTask[]): string {
	if (task.kind === "setup") return "it is a setup step, which is never cached";
	if (task.toolchain === "host") return UNPINNED;
	if (task.tier === "weekly") return "it is a weekly test, which is never cached";
	if (task.tier === "nightly") return "it is a nightly test that does not set cache = true";
	if (task.metrics !== null) return "it declares metrics and does not set cache = true";
	if (task.outputs.length > 0) return "it declares outputs, which a reused pass would not write";
	const later = tasks.find((each) => possibleAfter(each).includes(task.name));
	if (later !== undefined) return `${later.name} runs after it and it does not set cache = true`;
	return "it sets cache = false";
}

/** One line per part of a cache key, `<name> <part> <hash>`, naming variables and Cargo configs but no value. */
function explainKey(name: string, key: { digest: string; material: KeyMaterial }): string {
	const lines = [["digest", key.digest]];
	for (const [part, value] of Object.entries(key.material)) {
		if (part === "cargoConfig" && key.material.cargoConfig.length === 0) continue;
		lines.push([part, value === undefined ? "unset" : digest(value)]);
		if (part === "variables")
			for (const [variable, text] of key.material.variables) lines.push([`${part}:${variable}`, digest(text)]);
		if (part === "environment")
			for (const [variable, text] of key.material.environment) lines.push([`${part}:${variable}`, digest(text)]);
		if (part === "cargoConfig")
			for (const [origin, ...config] of key.material.cargoConfig) lines.push([`${part}:${origin}`, digest(config)]);
	}
	return lines.map((line) => `${name} ${line.join(" ")}\n`).join("");
}

/** What `quest test --json` prints: a GitHub Actions matrix with an entry per picked task and platform. */
export const testOutput = s.object({
	include: s.array(
		s.object({
			task: s.string(),
			os: s.enum(HOST),
			arch: s.enum(TASK_ARCHES),
			/** `<os>/<arch>`. */
			platform: s.enum(TASK_PLATFORMS),
			/** Whether that is `[repo] primary`. */
			primary: s.boolean,
			/** Whether the task names its platforms itself, rather than taking the default a portable one does. */
			scoped: s.boolean,
			/** Null for a setup step. */
			tier: s.nullable(s.enum(TASK_TIERS)),
			tags: s.array(s.string()),
			/** Every task it may run after, whichever units it takes. */
			after: s.array(s.string()),
			toolchain: s.enum(TOOLCHAINS),
			capabilities: s.array(s.string()),
			caches: s.array(s.string()),
			/** What it hands to the tasks after it, which may run on another platform. */
			outputs: s.array(s.string()),
		}),
	),
});

/** Whether anything under `top` matches `output`, a path pattern. */
function present(top: string, output: string): boolean {
	if (!/[*?]/.test(output)) return existsSync(join(top, output));
	const found = new Bun.Glob(output.replace(/\/$/, "")).scanSync({ cwd: top, dot: true, onlyFiles: false });
	return found.next().done !== true;
}

/** Run, or with `json` or `explainKey` print about, the tasks `options` picks, returning the exit status. */
export async function test(options: TestOptions, io: TestIO): Promise<number> {
	const explained = options.explainKey;
	if (explained !== undefined) options = { ...options, only: [explained] };
	const targets = targetPlatforms(options, { platform: process.platform, arch: process.arch, env: io.env });
	const top = git(options.root, ["rev-parse", "--show-toplevel"]);
	const manifest = readManifest(top);
	for (const [name, scoped] of options.environment ?? []) {
		const task = manifest.tasks.find((each) => each.name === name);
		if (task === undefined) throw new InputError(`--env ${name}: ${MANIFEST_FILE} declares no such test or setup step`);
		for (const variable of scoped.keys()) {
			const problem = variableProblem(task, variable);
			if (problem !== null) throw new InputError(`--env ${name}:${variable}: ${problem}`);
		}
	}
	let base: string | null = null;
	let changed: string[] | null = null;
	if (!options.all && options.units === undefined) {
		const ref = resolveBase(top, options.base, io.env, { merge: () => manifest.repo.merge, lookupPr: false });
		({ base, changed } = changes(top, ref));
		io.stderr(`quest: base ${ref} (${base.slice(0, 12)}), ${changed.length} changed paths\n`);
	}
	/** A root file's text at the base, or null where it has none. */
	const atBase = (path: string): string | null => {
		try {
			return git(top, ["show", `${base!}:${path}`]);
		} catch (error) {
			if (error instanceof GitError) return null;
			throw error;
		}
	};
	// An invalid base manifest, like a missing one, leaves nothing to compare declarations with.
	const baseManifest = changed?.includes(MANIFEST_FILE)
		? (parseRoot(commitReader((args) => git(top, args), base!))?.manifest ?? null)
		: null;
	const cargoRoots =
		changed?.length && manifest.tasks.some((task) => task.workspace === "cargo")
			? (cargoIncludePaths(top) ?? changed)
			: [];
	const selection = {
		tier: options.tier,
		only: options.only,
		skip: options.skip,
		tags: options.tags,
		changed,
		base: baseManifest,
		cargoRoots,
	};
	if (options.json) {
		const include = planTasks(manifest, selection, targets).map(({ task, platform }) => {
			const [os, arch] = platformParts(platform);
			return {
				task: task.name,
				os,
				arch,
				platform,
				primary: manifest.repo.primary === platform,
				scoped: task.scoped,
				tier: task.tier,
				tags: task.tags,
				after: possibleAfter(task),
				toolchain: task.toolchain,
				capabilities: task.capabilities,
				caches: task.caches,
				outputs: task.outputs,
			};
		});
		io.stdout(`${JSON.stringify({ include } satisfies Infer<typeof testOutput>)}\n`);
		return 0;
	}
	const target = targets[0]!;
	const pick = { ...selection, platform: target };
	const picked = pickTasks(manifest, pick);
	// Set only now, since a variable given for this run is no change to the task's declaration.
	const tasks = picked.map((task): ManifestTask => {
		const scoped = options.environment?.get(task.name);
		return scoped === undefined
			? task
			: { ...task, environment: { ...task.environment, ...Object.fromEntries(scoped) } };
	});
	// The tasks to run: at first the chosen ones and all they run after whatever their units. Choosing units, below, adds
	// what those run after too, and any other pick only `unit_after` names stays out.
	const kept = chosenTasks(manifest, pick);
	/** The kept tasks another runs after, which needs all their work. */
	const prerequisites = new Set<string>();
	const require = (names: Iterable<string>) => {
		for (const name of names) {
			kept.add(name);
			prerequisites.add(name);
		}
	};
	const inFull = (name: string) =>
		new InputError(`cannot select units of ${name}: another requested task needs it in full`);
	if (options.units !== undefined) {
		if (tasks.length === 0) throw new InputError("explicit units need a workspace task");
		// Exact units take of the tier's tests without units only what they run after.
		const producers = new Set(tasks.flatMap(possibleAfter));
		for (const { name, workspace } of tasks)
			if (workspace === null && producers.has(name) && !options.only?.includes(name)) kept.delete(name);
	}
	for (const task of [...tasks].reverse()) if (kept.has(task.name)) require(task.after);
	if (options.units !== undefined) {
		for (const task of tasks) {
			if (!kept.has(task.name)) continue;
			if (prerequisites.has(task.name)) {
				if (options.only?.includes(task.name)) throw inFull(task.name);
			} else if (task.workspace === null)
				throw new InputError(`cannot select units of ${task.name}: it has no workspace`);
		}
		if (options.units.size === 0) {
			io.stderr("quest: no unit to run\n");
			return 0;
		}
	}
	const refuseUnits = (name: string, why: string) => new InputError(`cannot select units of ${name}: ${why}`);
	const unselected = "this run does not select it; name it with --only";
	for (const name of options.taskUnits?.keys() ?? []) {
		const refuse = (why: string) => refuseUnits(name, why);
		if (!manifest.tasks.some((task) => task.name === name))
			throw refuse(`${MANIFEST_FILE} declares no test or setup step of that name`);
		const task = tasks.find((each) => each.name === name);
		if (task === undefined) throw refuse(unselected);
		if (task.workspace === null) throw refuse("it has no workspace");
		if (prerequisites.has(name)) throw refuse("another selected task needs it in full");
	}
	// An opted-in host's gate log names each run's task and context.
	const attributed = hostMetricsConsent(io.env) !== undefined;
	const nightly = io.env.QUEST_NIGHTLY_CHECKPOINT;
	if (tasks.length === 0) {
		if (nightly) throw new Error("Empty nightly suite");
		io.stderr("quest: no task to run\n");
		return 0;
	}

	// Every program is found before any task starts, so a missing one fails the run rather than one task.
	const problem = toolchainProblem(workingTree(top), tasks);
	if (problem !== null) throw new Error(problem);
	// What another platform's host hands over must already be here, except to explain a key, which runs nothing.
	const requireOutputs = (producers: (task: ManifestTask) => ReadonlySet<string>) => {
		if (explained !== undefined) return;
		const missing = tasks
			.filter((task) => kept.has(task.name))
			.flatMap((task) =>
				handedOver(manifest, producers(task), target).flatMap((producer) =>
					producer.outputs
						.filter((output) => !present(top, output))
						.map(
							(output) =>
								`${task.name} runs after ${producer.name}, which runs only on ${producer.platforms.join(", ")}: copy its output ${output} here from there first`,
						),
				),
			);
		if (missing.length > 0) throw new Error([...new Set(missing)].join("\n"));
	};
	requireOutputs((task) => new Set(task.after));
	const local = options.cache && options.localCache !== false;
	const remote = options.cache && options.remoteCache !== false && manifest.repo.taskCache !== null;
	// The remote cache's wire format has no 32-bit Arm, so an armv7 pass stays on the 64-bit host that ran it.
	const shares = (task: ManifestTask) => remote && task.cache === "remote" && target !== "linux/armv7";
	const caching = explained !== undefined || tasks.some((task) => task.cache !== false && (local || shares(task)));
	// No child process, cached or not, can read the cache token or mint an Actions OIDC token.
	const taskEnv = taskCacheEnvironment(io.env);
	delete taskEnv.QUEST_NIGHTLY_CHECKPOINT;
	// Walk back through prerequisites. Only shells that can contribute to a pass need a fingerprint. Reading a Cargo
	// workspace takes one of them, so this counts what any unit may run after.
	const fingerprint = new Set<string>();
	if (caching)
		for (const task of [...tasks].reverse())
			if (task.cache || task.name === explained || fingerprint.has(task.name)) {
				fingerprint.add(task.name);
				for (const before of possibleAfter(task)) fingerprint.add(before);
			}
	const callers: NodeJS.ProcessEnv = { ...taskEnv };
	delete callers.QUEST_BASE;
	// mbx's Cargo shim, which Quest's setup-mbx action names, goes back in front of the shell's Cargo.
	const shimFirst = (env: Record<string, string>): Record<string, string> =>
		io.env.MBX_CARGO_SHIM_DIR ? { ...env, PATH: `${io.env.MBX_CARGO_SHIM_DIR}${delimiter}${env.PATH ?? ""}` } : env;
	let nixExe: string | undefined;
	const nixProgram = () => (nixExe ??= requireProgram("nix", io.env));
	// A remote-only run neither trusts nor leaves a local shell delta. Credentials and session variables
	// always come from this run. Each digest names the keyed variables after applying caller overrides.
	const carried = Object.fromEntries(variables(taskEnv, CARRIED_VARIABLES, SHELL_LIVE_PREFIXES));
	const useCache = local && manifest.repo.shellEnvCache && io.env.QUEST_NO_SHELL_ENV_CACHE !== "1";
	const keyedVariables = (env: NodeJS.ProcessEnv) => variables(env, KEYED_VARIABLES, KEYED_PREFIXES, CARRIED_VARIABLES);
	const overrides = Object.fromEntries(keyedVariables(taskEnv));
	const shellDrv = (name: string) =>
		cachedDevShell({ nix: nixProgram(), top, name, env: taskEnv, patterns: shellPatterns(manifest.repo), useCache });
	const captureShell = async (name: string) => {
		const target = { nix: nixProgram(), top, name };
		const drv = await shellDrv(name);
		const { keyed, delta } = await cachedShellEnvironment({
			...target,
			drvPath: drv,
			env: io.env,
			liveCarried: carried,
			useCache,
		});
		const env = { ...shimFirst(keyed), ...overrides };
		return { drv, env, variables: keyedVariables(env), delta, bash: requireProgram("bash", env) };
	};
	const shellNames = (wanted: (task: ManifestTask) => boolean) => [
		...new Set(
			tasks.flatMap((task) =>
				task.toolchain === "nix" && task.devShell !== null && wanted(task) ? [task.devShell] : [],
			),
		),
	];
	const capturedShells = await Promise.all(
		shellNames((task) => fingerprint.has(task.name)).map(async (name) => [name, await captureShell(name)] as const),
	);
	const shells = new Map<string, Awaited<ReturnType<typeof captureShell>>>(capturedShells);
	let miseCallers: NodeJS.ProcessEnv | null = null;
	if (tasks.some((task) => task.toolchain === "mise")) {
		const { version, delta } = await miseEnvironment(top, taskEnv, { install: explained === undefined });
		const over = (env: NodeJS.ProcessEnv) => shimFirst(applyShellEnvironmentDelta(unshimmed(env), delta, top));
		miseCallers = over(callers);
		const env = { ...over(carried), ...overrides };
		shells.set(MISE_SHELL, {
			drv: `mise ${version}`,
			env,
			variables: keyedVariables(env),
			delta,
			bash: resolveBash(env),
		});
	}
	// An entered shell may hold only some of the selected toolchains.
	const entered = new Map<string, boolean>();
	const direct = (name: string, drv = shells.get(name)?.drv) => {
		if (!entered.has(name)) entered.set(name, inDevShell(taskEnv, top, { name, drv }));
		return entered.get(name)!;
	};
	// A shell no digest names has only uncached tasks, which still enter it from the disk's capture.
	const deltas = new Map([...shells].map(([name, { delta }]) => [name, delta]));
	if (useCache && explained === undefined && which("nix", taskEnv) !== undefined)
		await Promise.all(
			shellNames((task) => !shells.has(shellOf(task)!)).map(async (name) => {
				try {
					const drvPath = await shellDrv(name);
					if (direct(name, drvPath)) return;
					deltas.set(name, await cachedShellDelta({ nix: nixProgram(), top, name, drvPath, env: io.env }));
				} catch (error) {
					io.stderr(
						`quest: could not cache ${name}'s shell environment, using nix develop: ${error instanceof Error ? error.message : String(error)}\n`,
					);
				}
			}),
		);
	const bash = resolveBash(io.env);
	// `nix develop` puts the dev shell's tools first on PATH, so mbx's Cargo shim goes back in front there too.
	const inShell = (name: string, argv: string[]): string[] => [
		nixProgram(),
		"develop",
		shellInstallable(top, name),
		"--command",
		...(io.env.MBX_CARGO_SHIM_DIR ? ["sh", "-c", SHIM_FIRST, "sh"] : []),
		...argv,
	];

	// Cargo's crate graph belongs to the toolchain that reported it. The host has its own graph too.
	const workspaces = new Map<string | null, CargoWorkspace>();
	// Read as declared, without this run's --env, since every Cargo task in the shell shares it.
	for (const cargo of picked) {
		if (cargo.workspace !== "cargo" || workspaces.has(shellOf(cargo))) continue;
		const metadata = ["cargo", "metadata", "--locked", "--all-features", "--format-version", "1"];
		// The cache's digests read it, so it comes from the shell they name, in the environment a Cargo task gets: its
		// `environment`, and the registry credentials Cargo tasks in this shell pass. Inside `nix develop`, the task's
		// settings apply once the shell is entered, as a task's do.
		const passed = Object.fromEntries(
			variables(
				taskEnv,
				tasks.flatMap((task) => (task.workspace === "cargo" && shellOf(task) === shellOf(cargo) ? task.pass : [])),
			),
		);
		const unkeyedEnv = cargo.toolchain === "mise" ? miseCallers! : taskEnv;
		const keyedEnv =
			cargo.toolchain === "nix" || (cargo.toolchain === "mise" && fingerprint.has(cargo.name))
				? shells.get(shellOf(cargo)!)?.env
				: undefined;
		const shelled = cargo.toolchain === "nix" && !keyedEnv && !direct(cargo.devShell);
		const env = shelled ? taskEnv : { ...(keyedEnv ? { ...keyedEnv, ...passed } : unkeyedEnv), ...cargo.environment };
		const assigned = Object.entries(cargo.environment).map(([name, value]) => `${name}=${value}`);
		const argv = shelled
			? inShell(cargo.devShell!, [...(assigned.length === 0 ? [] : ["env", ...assigned]), ...metadata])
			: [requireProgram("cargo", env), ...metadata.slice(1)];
		const result = spawnSync(argv[0]!, argv.slice(1), {
			cwd: top,
			env,
			encoding: "utf8",
			maxBuffer: 1 << 30,
			stdio: ["ignore", "pipe", "pipe"],
		});
		if (result.error) throw result.error;
		if (result.status !== 0) throw new Error(`cargo metadata --locked failed:\n${result.stderr.trim()}`);
		// A dev shell's hook may print before Cargo's one line of JSON.
		workspaces.set(shellOf(cargo), cargoWorkspace(result.stdout.trim().split("\n").pop()!, top));
	}
	// A JS workspace task's units are the packages the root package.json's workspaces list, read from the files Git
	// lists, as the cache's digests are.
	const listed = tasks.some((task) => task.workspace === "js")
		? git(top, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).split("\0").filter(Boolean)
		: null;
	const js: JsWorkspace | null = listed === null ? null : jsWorkspace(top, listed);
	const workspaceUnit = (task: ManifestTask, member: WorkspaceMember): WorkspaceUnit => ({
		kind: task.workspace!,
		member,
		dirs: task.workspace === "js" ? js!.dirs : workspaces.get(shellOf(task))!.dirs,
	});
	// A change selects the crates it reaches, --only included, unless the run takes every unit: with --all, or after a
	// change to the manifest's [repo] table or an invalidate_all path, which reaches every task.
	const redeclared = changed === null ? null : redeclaredTasks(manifest, changed, baseManifest);
	// A task also takes every crate when another task runs after it, which needs all its work, or when a change reached
	// it through its declaration, through the dev shell, whose tools build every crate, or through a task it runs after,
	// such as generated code no crate's files hold.
	const paths = changed === null ? null : patternPaths(manifest, changed);
	const reached = paths === null ? null : reachedPaths(manifest.tasks, paths, shellPatterns(manifest.repo), cargoRoots);
	const reachedWhole = (task: ManifestTask) =>
		redeclared === null ||
		redeclared.whole.has(task.name) ||
		reached!.viaShell(task).size > 0 ||
		reached!.viaProducers(task).size > 0;
	// One that reached it through what only some units run after selects those.
	const reachedAfter = (task: ManifestTask, member: WorkspaceMember) => {
		const producers = producersOf(task, [member]);
		return [...producers].some((name) => redeclared!.all.has(name)) || reached!.viaProducers(task, producers).size > 0;
	};
	const atHead = (path: string): string | null =>
		existsSync(join(top, path)) ? readFileSync(join(top, path), "utf8") : null;
	// A changed lockfile selects only the units whose locked packages it changes, read once for each workspace.
	const cargoReach = new Map<string | null, LockReach>();
	let jsBase: JsWorkspace | null | undefined;
	const lockFor = (task: ManifestTask, members: readonly WorkspaceMember[]): LockReach => {
		if (task.workspace === "cargo") {
			if (!changed!.includes("Cargo.lock")) return EVERY_UNIT;
			let reach = cargoReach.get(shellOf(task));
			if (reach === undefined) {
				reach = cargoLockReach(atBase("Cargo.lock"), atHead("Cargo.lock"), workspaces.get(shellOf(task))!);
				cargoReach.set(shellOf(task), reach);
			}
			return reach;
		}
		if (!changed!.includes("bun.lock")) return EVERY_UNIT;
		if (jsBase === undefined) jsBase = bunLockBase(top, listed!, atBase("bun.lock"));
		return lockReach(members, jsBase?.forTask(task) ?? null);
	};
	/** The units each kept task runs, one batch for a workspace task, which may have none. */
	const chosenUnits = new Map<string, Unit[]>();
	/** What each kept task's units run after. */
	const taskProducers = new Map<string, ReadonlySet<string>>();
	const selectUnits = (task: ManifestTask): Unit[] => {
		if (task.workspace === null) return [{ task, member: null, name: task.name, digest: null }];
		const all = task.workspace === "js" ? js!.forTask(task) : workspaces.get(shellOf(task))!.crates;
		for (const key of ["unitInputs", "unitAfter"] as const)
			for (const name of Object.keys(task[key]))
				if (!all.some((member) => member.name === name))
					throw new Error(
						`${MANIFEST_FILE}: ${task.name} ${key === "unitInputs" ? "unit_inputs" : "unit_after"} names unknown unit ${name}`,
					);
		for (const pattern of task.excludeUnits)
			if (!all.some((member) => unitMatches(pattern, member.name)))
				throw new Error(
					`${MANIFEST_FILE}: ${task.name} exclude_units pattern \`${pattern}\` matches no workspace member`,
				);
		const members = all.filter((member) => !task.excludeUnits.some((pattern) => unitMatches(pattern, member.name)));
		const explicit = prerequisites.has(task.name) ? undefined : (options.units ?? options.taskUnits?.get(task.name));
		let selected: WorkspaceMember[] = members;
		if (explicit !== undefined) {
			for (const name of explicit)
				if (!members.some((member) => member.name === name))
					throw new InputError(`--unit ${name}: unknown or excluded unit of ${task.name}`);
			// Keep workspace order, since a Cargo selection has one batch key whatever order the caller used.
			selected = members.filter((member) => explicit.has(member.name));
		} else if (!prerequisites.has(task.name) && task.outputs.length === 0 && !reachedWhole(task)) {
			// A task with outputs may supply another host's run, which needs all its work.
			const lock = lockFor(task, members);
			selected = members.filter(
				(member) =>
					unitSelected(task, manifest.repo.invalidateAll, workspaceUnit(task, member), paths!, lock, cargoRoots) ||
					reachedAfter(task, member),
			);
		}
		if (selected.length < members.length) {
			const kind = task.workspace === "cargo" ? "crates" : "packages";
			io.stderr(`quest: ${task.name} selects ${selected.length} of ${members.length} ${kind}\n`);
		}
		return selected.map((member) => ({ task, member, name: `${task.name}:${member.name}`, digest: null }));
	};
	// Tasks come after those they run after, so going back, each is reached once every unit that may need it is chosen.
	for (const task of [...tasks].reverse()) {
		const { name } = task;
		if (!kept.has(name)) {
			if (options.taskUnits?.has(name)) throw refuseUnits(name, unselected);
			continue;
		}
		if (prerequisites.has(name)) {
			if (options.units !== undefined && options.only?.includes(name)) throw inFull(name);
			if (options.taskUnits?.has(name)) throw refuseUnits(name, "another selected task needs it in full");
		}
		const chosen = selectUnits(task);
		const producers = producersOf(
			task,
			chosen.map(({ member }) => member),
		);
		require(producers);
		chosenUnits.set(name, chosen);
		taskProducers.set(name, producers);
	}
	requireOutputs((task) => taskProducers.get(task.name)!);
	const selections = tasks.map((task) => chosenUnits.get(task.name) ?? []).filter((batch) => batch.length > 0);
	const units = selections.flat();
	if (units.length === 0) {
		if (nightly) throw new Error("Empty nightly suite");
		io.stderr("quest: no unit to run\n");
		return 0;
	}
	/** What each unit runs after. */
	const unitProducers = new Map(units.map((unit) => [unit, producersOf(unit.task, [unit.member])]));
	// Each package ID goes to Cargo as one word of QUEST_CARGO_PACKAGES.
	for (const unit of units)
		if (unit.task.workspace === "cargo" && /\s/.test((unit.member as CargoCrate).id))
			throw new Error(
				`crate ${unit.member!.name}'s package ID holds whitespace, which QUEST_CARGO_PACKAGES cannot pass: ${(unit.member as CargoCrate).id}`,
			);

	const cache = caching && local && explained === undefined ? taskCache(io.env) : null;
	using _cacheLifetime = cache === null ? null : { [Symbol.dispose]: () => cache.close?.() };
	const hits = new Map<Unit, { result: TaskResult; remote: boolean }>();
	// Cache groups the disk cache missed, with each unit's remote key.
	const remoteMisses: { group: Unit[]; keys: TaskUnit[] }[] = [];
	// Cargo unifies features across the selected crates. Its task must replay or execute that exact selection.
	const cacheGroups = selections
		.filter(([unit]) => fingerprint.has(unit!.task.name))
		.flatMap((batch) => (batch[0]!.task.workspace === "cargo" ? [batch] : batch.map((unit) => [unit])));
	// The build key is shared, while the cache still stores each crate's report and metrics individually.
	const cacheKey = (unit: Unit) =>
		unit.task.workspace === "cargo" ? digest([unit.digest, unit.member!.name]) : unit.digest!;
	/** What a cache group's units run after: a Cargo task's whole selection, or a unit of its own. */
	const groupProducers = ([unit]: Unit[]) =>
		unit!.task.workspace === "cargo" ? taskProducers.get(unit!.task.name)! : unitProducers.get(unit!)!;
	/**
	 * The digest of everything a cache group reads in `files`, including the digests of the groups it runs after. For
	 * any listing but the run's start, as when checking a pass against what changed since, the Cargo configuration is
	 * read again rather than taken from the start.
	 */
	let digestOf:
		| ((
				group: Unit[],
				files: TreeFile[],
				prior: Map<Unit, string | null>,
		  ) => { digest: string; material: KeyMaterial } | { uncached: string })
		| null = null;
	/** The working tree as the run read it at its start, which every digest names. */
	let tree: Tree | null = null;
	if (caching) {
		const cargoInputs = new WeakMap<TreeFile[], Map<string, string>>();
		const cargoHomes = new Map<string, CargoConfigs>();
		const cargoRepos = new WeakMap<TreeFile[], boolean>();
		// Read once, and only when a task keys on them, since a host may have no way to.
		let cpuFeatures: string[] | undefined;
		digestOf = (group, files, prior) => {
			const { task, member } = group[0]!;
			const isCargo = task.workspace === "cargo";
			const read = new Set<TreeFile>();
			for (const { member } of group)
				for (const file of inputFiles(
					task,
					files,
					manifest.repo.invalidateAll,
					member === null ? null : workspaceUnit(task, member),
				))
					read.add(file);
			// Tasks come after those they run after, whose digests each covers, since it may read what they wrote.
			const producers = groupProducers(group);
			const before = units.filter((each) => producers.has(each.task.name));
			const after = before.map((each) => prior.get(each) ?? null);
			if ([...read].some((file) => file.oid === DIRTY))
				return { uncached: "it reads a submodule with uncommitted changes" };
			const unlisted = group.flatMap(({ member }) => member?.unlisted ?? []);
			if (unlisted.length > 0)
				return {
					uncached: `cargo metadata lists no crate at ${[...new Set(unlisted)].join(", ")}, a path dependency it may build`,
				};
			// Nothing pins the host's tools, which is also why the manifest refuses `cache` on such a task.
			if (task.toolchain === "host") return { uncached: UNPINNED };
			if (task.toolchain === "mise")
				for (const path of MISE_FILES) {
					const file = files.find((each) => each.path === path);
					if (file === undefined || file.untracked) return { uncached: `Git does not track ${path}` };
					read.add(file);
				}
			const [foreign] = handedOver(manifest, producers, target);
			if (foreign !== undefined)
				return { uncached: `it reads what ${foreign.name} wrote on another platform, which no digest names` };
			const shell = shells.get(shellOf(task)!)!;
			// Inspect the full listing once, even when the task's paths exclude the manifest.
			let hasCargoRepo = cargoRepos.get(files);
			if (hasCargoRepo === undefined) {
				hasCargoRepo = files.some(({ path }) => CARGO_REPO_PATTERN.test(path));
				cargoRepos.set(files, hasCargoRepo);
			}
			// Cargo reads its configuration from the Cargo home the task runs with: the keyed environment's, then its
			// pass list's, then its environment table's.
			const cargoConfig = usesCargo(task, read, hasCargoRepo)
				? cargoConfigs(
						top,
						{ ...shell.env, ...Object.fromEntries(variables(taskEnv, task.pass)), ...task.environment },
						files === tree!.files ? cargoHomes : undefined,
					)
				: [];
			if ("uncached" in cargoConfig) return cargoConfig;
			const uncachedBefore = before.find((each) => (prior.get(each) ?? null) === null);
			if (uncachedBefore !== undefined)
				return { uncached: `it runs after ${uncachedBefore.name}, whose inputs no digest names` };
			// Manifests outside the selection can still contribute features (e.g. workspace-wide unification).
			// Read them and the lockfile even if Git ignores them or the task's paths exclude them.
			let cargoGraph = isCargo ? cargoInputs.get(files)?.get(shellOf(task)!) : undefined;
			if (isCargo && cargoGraph === undefined) {
				const cargoFiles = ["Cargo.lock", ...workspaces.get(shellOf(task)!)!.manifests];
				cargoGraph = digest(cargoFiles.map((path) => [path, readFileSync(join(top, path), "utf8")]));
				if (!cargoInputs.has(files)) cargoInputs.set(files, new Map());
				cargoInputs.get(files)!.set(shellOf(task)!, cargoGraph);
			}
			if (task.cpuFeatures) cpuFeatures ??= (io.cpuFeatures ?? hostCpuFeatures)();
			const material: KeyMaterial = {
				// The Cargo batch key supersedes the per-crate key without invalidating other task caches.
				version: isCargo ? 8 : 7,
				// A pass of the 64-bit host's own never stands in for one of the 32-bit platform it also runs.
				system: target === "linux/armv7" ? "armv7-linux" : `${process.arch}-${process.platform}`,
				// Undefined, which JSON leaves out, keeps the keys of tasks that do not opt in.
				cpu: task.cpuFeatures ? cpuFeatures : undefined,
				shell: shell.drv,
				run: task.run,
				environment: Object.entries(task.environment).sort(),
				variables: task.ci ? shell.variables : shell.variables.filter(([name]) => !isCi(name)),
				// Read for each digest, so a pass is recorded only while the configuration it ran with still holds.
				cargoConfig,
				junit: task.junit,
				metrics: task.metrics,
				unit: isCargo
					? { kind: "cargo", crates: group.map(({ member }) => [member!.name, member!.packages]), cargoGraph }
					: member === null
						? null
						: { kind: task.workspace, name: member.name, packages: member.packages, manifest: null },
				files: files.filter((file) => read.has(file)).map(fileKey),
				after,
			};
			return { digest: digest(material), material };
		};
		tree = treeFiles(top);
		const digests = new Map<Unit, string | null>();
		const cached: Unit[][] = [];
		for (const group of cacheGroups) {
			const key = digestOf(group, tree.files, digests);
			for (const unit of group) {
				unit.digest = "digest" in key ? key.digest : null;
				digests.set(unit, unit.digest);
			}
			const { task } = group[0]!;
			if (task.name === explained) {
				const name = task.workspace === "cargo" ? task.name : group[0]!.name;
				// An uncached task's digest still enters those of the tasks after it, so its parts print too, or why it has none.
				const reasons = new Set<string>();
				if (!task.cache) reasons.add(uncachedTask(task, manifest.tasks));
				if ("uncached" in key) reasons.add(key.uncached);
				for (const reason of reasons) io.stdout(`${name} uncached ${reason}\n`);
				if ("digest" in key) {
					io.stdout(explainKey(name, key));
					if (task.workspace === "cargo")
						for (const unit of group) io.stdout(`${unit.name} digest ${cacheKey(unit)}\n`);
				}
				continue;
			}
			if (!task.cache) continue;
			if ("uncached" in key) {
				for (const unit of group) io.stderr(`quest: ${unit.name} is not cached, since ${key.uncached}\n`);
				continue;
			}
			cached.push(group);
		}
		if (explained !== undefined) return 0;
		// Every disk lookup at once, each group's units included.
		const found =
			cache === null
				? null
				: await Promise.all(cached.map((group) => Promise.all(group.map((unit) => cache.get(cacheKey(unit))))));
		for (const [index, group] of cached.entries()) {
			const results = found?.[index];
			if (results?.every((hit) => hit !== undefined && validLocalJunit(hit))) {
				for (const [at, unit] of group.entries()) hits.set(unit, { result: results[at]!, remote: false });
				continue;
			}
			if (!shares(group[0]!.task)) continue;
			const keys = group.map((unit) => taskKey(unit, cacheKey(unit)));
			const unfit = group.find((_, index) => !taskNamesFit(keys[index]!));
			if (unfit === undefined) remoteMisses.push({ group, keys });
			else
				io.stderr(
					`quest: ${unfit.name} is not cached remotely, since its task or crate name does not fit the remote key\n`,
				);
		}
	}
	const remoteCache =
		remoteMisses.length === 0 ? null : await remoteTaskCache(top, manifest.repo.taskCache!, io, !local);
	if (remoteCache !== null) {
		const found = await remoteCache.lookup(remoteMisses.flatMap(({ keys }) => keys));
		let next = 0;
		// Like the disk cache, a group replays only when every unit in it hits.
		for (const { group } of remoteMisses) {
			const results = group.map(() => found[next++] ?? null);
			if (group.every((unit, index) => results[index] && validRemoteHit(unit.task, results[index])))
				for (const [index, unit] of group.entries()) hits.set(unit, { result: results[index]!, remote: true });
		}
	}
	// Walk back from misses and explicit setup requests. A miss may read what an indirect prerequisite
	// writes, even when the test in between replays a cached pass.
	const needed = new Set<string>();
	for (const unit of units)
		if (unit.task.kind === "test" && !hits.has(unit)) for (const name of unitProducers.get(unit)!) needed.add(name);
	for (const task of [...tasks].reverse()) {
		if (task.kind === "setup" && options.only?.includes(task.name)) needed.add(task.name);
		if (needed.has(task.name)) for (const name of taskProducers.get(task.name) ?? []) needed.add(name);
	}
	const omitSetup = (unit: Unit) => unit.task.kind === "setup" && !needed.has(unit.task.name);
	// The fast phase: the fast tests and the setup steps they run after, which a pr or gate run finishes first, each main
	// unit waiting on them as on its `after` tasks. Only for scheduling: digests read `after` alone, so a fast hit lets
	// main start at once. Cumulative tiers run everything, so a format failure never costs a nightly or release its
	// other signal.
	const fast = new Set<string>();
	if (options.phases && (options.tier === "pr" || options.tier === "gate"))
		for (const task of [...tasks].reverse())
			if (task.phase === "fast" || fast.has(task.name)) {
				fast.add(task.name);
				for (const name of taskProducers.get(task.name) ?? []) fast.add(name);
			}
	// Fast units first, which keeps `after`'s order, since a fast test runs after no main one: a fast hit replays before
	// the scan reaches the main units it releases.
	const fastUnits = units.filter((unit) => fast.has(unit.task.name));
	const scheduled = [...fastUnits, ...units.filter((unit) => !fast.has(unit.task.name))];
	// A unit is keyed when its digest names a pass: a cached one's, or one a keyed unit's digest covers through
	// `after`, since what it writes under that digest must not vary either. Units come after those they run after.
	const keyed = new Set<Unit>();
	for (const unit of [...units].reverse())
		if (
			unit.digest !== null &&
			(unit.task.cache || [...keyed].some((each) => unitProducers.get(each)!.has(unit.task.name)))
		)
			keyed.add(unit);
	// Unkeyed units keep the caller's environment. Reuse a matching entered shell or captured delta
	// when available, otherwise let Nix enter this particular shell. Resolve programs before starting tasks.
	type Runtime = { env: NodeJS.ProcessEnv } & ({ bash: string } | { develop: string });
	const unkeyed = new Map<string | null, Runtime>([[null, { env: callers, bash }]]);
	if (miseCallers !== null) unkeyed.set(MISE_SHELL, { env: miseCallers, bash: resolveBash(miseCallers) });
	for (const unit of units) {
		if (omitSetup(unit)) continue;
		const { environment } = unit.task;
		const shell = shellOf(unit.task);
		if (!keyed.has(unit) && shell !== null && !unkeyed.has(shell)) {
			const delta = deltas.get(shell);
			if (direct(shell)) unkeyed.set(shell, { env: callers, bash });
			else if (delta) {
				const env = shimFirst(applyShellEnvironmentDelta(unshimmed(callers), delta, top));
				unkeyed.set(shell, { env, bash: requireProgram("bash", env) });
			} else {
				nixProgram();
				unkeyed.set(shell, { env: callers, develop: shell });
			}
		}
		if (Object.keys(environment).length > 0) {
			const runtime = keyed.has(unit) ? shells.get(shell!)! : unkeyed.get(shell)!;
			if ("bash" in runtime && process.platform !== "win32") requireProgram("env", runtime.env);
		}
	}
	// A directory this run creates, so no other run's or earlier run's report passes for this one's, and nothing
	// else is touched; creating it is atomic, so two runs cannot share it.
	const report = options.report === undefined ? null : resolve(options.report);
	if (report !== null) {
		mkdirSync(dirname(report), { recursive: true });
		try {
			mkdirSync(report);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			throw new InputError(`--report ${options.report} already exists; name a new directory`);
		}
	}
	// Each unit's environment: the caller's, or for a keyed unit only the variables its digest names or that carry
	// no result, so a flag such as RUSTFLAGS never reaches a task whose pass is replayed without it.
	const quest: NodeJS.ProcessEnv = { QUEST_TIER: options.tier, QUEST_PLATFORM: target };
	if (attributed) quest.QUEST_GATE_CONTEXT = gateContext(io.env);
	if (base !== null) quest.QUEST_BASE = base;
	// A batch runs keyed when any of its units is, so every pass it records ran in the environment its digest names.
	const runtimeOf = (batch: Unit[]): Runtime => {
		const { task } = batch[0]!;
		if (!batch.some((unit) => keyed.has(unit))) return unkeyed.get(shellOf(task))!;
		const { env, bash } = shells.get(shellOf(task)!)!;
		return { env: { ...env, ...Object.fromEntries(variables(taskEnv, task.pass)) }, bash };
	};
	const envOf = (batch: Unit[], runtime: Runtime): NodeJS.ProcessEnv => {
		const { task } = batch[0]!;
		const members = batch.flatMap((unit) => (unit.member === null ? [] : [unit.member]));
		return {
			...(task.ci ? runtime.env : Object.fromEntries(Object.entries(runtime.env).filter(([name]) => !isCi(name)))),
			...quest,
			...(attributed ? { QUEST_RUN_TASK: task.name } : {}),
			...(task.workspace === null ? {} : { QUEST_UNITS: members.map((member) => member.name).join(" ") }),
			...(task.workspace === "cargo"
				? { QUEST_CARGO_PACKAGES: members.map((member) => `-p ${(member as CargoCrate).id}`).join(" ") }
				: {}),
			...(task.workspace === "js"
				? { QUEST_BUN_FILTERS: members.map((member) => `--filter=${member.name}`).join(" ") }
				: {}),
		};
	};

	// A workspace task's batch prints under the task's name, a unit of its own under its own.
	const width = Math.max(...units.map((unit) => (unit.task.workspace === null ? unit.name : unit.task.name).length));
	const command = (batch: Unit[], runtime: Runtime): string[] => {
		const { task } = batch[0]!;
		// The environment applies inside the dev shell, so the gate and Nix keep the caller's PATH, and before the
		// task's Bash starts, so it reads a BASH_ENV the task sets. `env` sets it, since a launcher Bash would run an
		// inherited BASH_ENV a second time.
		const script = ["-eo", "pipefail", "-c", task.run];
		const assigned = Object.entries(task.environment).map(([name, value]) => `${name}=${value}`);
		const launch = assigned.length === 0 ? [] : ["env", ...assigned];
		// Git for Windows leaves env.exe off PATH, so there the gate's stub sets the environment, from `childEnv`.
		if (!("develop" in runtime)) return [...(process.platform === "win32" ? [] : launch), runtime.bash, ...script];
		// `envOf` stripped the caller's CI, but the dev shell may set it again.
		const unset = task.ci ? [] : ["env", "-u", "CI"];
		return inShell(runtime.develop, [...unset, ...launch, "bash", ...script]);
	};

	const outcomes = new Map<Unit, Outcome>();
	const running = new Map<Unit, Canceller>();
	/** Batches ready to run. One at a time asks the host for room, so none reserves memory for those behind it. */
	const ready: Batch[] = [];
	let asking = false;
	/** Batches whose command runs now. */
	const admitted = new Set<Batch>();
	// A run inside another's task, or under a caller's own limit, divides what it was given.
	const workers = explicitWorkers(io.env.QUEST_WORKERS);
	/** How each unit that passed or ran got its outcome, for the summary: a cached pass, or its run's seconds. */
	const results = new Map<Unit, "hit" | string>();
	/** The bounded output tail of each failed process, repeated once after all parallel output. */
	const failureTails = new Map<string, string>();
	/** Each malformed report, by unit, which fails the run once its tasks finish. */
	const refused: string[] = [];
	let gateFailed = false;
	const writes: Promise<void>[] = [];
	let writeFailure: unknown;
	const publishPass = async (unit: Unit, key: string, pass: TaskResult) => {
		// Upload before writing locally so a refused publication leaves the pass uncached on disk for a retry (an
		// unavailable server only warns, so the pass still lands on disk).
		if (shares(unit.task)) await remoteCache?.upload?.(taskKey(unit, key), pass);
		await cache?.set(key, pass);
	};
	let stopping = false;
	const cancel = interrupts();
	let failFastKill: ReturnType<typeof setTimeout> | undefined;
	/** Pass a first signal on to each task's command, and stop everything it started on a second. */
	const signalAll = (signal: NodeJS.Signals | symbol) => {
		for (const each of new Set(running.values())) {
			if (each.signal.aborted) each.force();
			else each.stop(signal);
		}
	};
	const unfollow = follow(
		cancel,
		() => {
			stopping = true;
			signalAll(requested(cancel.signal));
		},
		() => signalAll(requested(cancel.signal)),
	);
	try {
		await new Promise<void>((done, fail) => {
			const schedule = () => {
				for (const unit of scheduled) {
					if (outcomes.has(unit) || running.has(unit)) continue;
					const { task } = unit;
					// A JS package's pass is its own run's exit, so it waits on its own producers and a failing sibling costs
					// it nothing. A task that declares a report runs one batch, since concurrent runs would write over its one file.
					const alone = task.workspace === "js" && declared(task).length === 0;
					const producers = (alone ? unitProducers.get(unit) : taskProducers.get(task.name))!;
					const before = units.filter(
						(each) => producers.has(each.task.name) || (!fast.has(task.name) && fastUnits.includes(each)),
					);
					const blocker = before.find((each) => {
						const outcome = outcomes.get(each);
						return outcome !== undefined && outcome !== "passed";
					});
					if (blocker !== undefined) {
						outcomes.set(unit, "skipped");
						io.stderr(`quest: ${unit.name} skipped, since ${blocker.task.name} did not pass\n`);
					} else if (!stopping && before.every((each) => outcomes.get(each) === "passed")) {
						// Preserve ordering through omitted steps when an earlier setup is still needed elsewhere.
						if (omitSetup(unit)) {
							outcomes.set(unit, "passed");
							continue;
						}
						// A workspace task's hits replay and its misses run together, sharing its reports.
						// A Cargo task has either all hits or all misses, preserving its package selection.
						if (task.workspace !== null && !clearReports(unit)) continue;
						const misses: Unit[] = [];
						for (const each of alone ? [unit] : chosenUnits.get(task.name)!) {
							if (outcomes.has(each)) continue;
							const hit = hits.get(each);
							if (hit === undefined) misses.push(each);
							else replay(each, hit);
						}
						if (misses.length > 0) start(misses);
					}
				}
				ask();
				if (running.size === 0) done();
			};
			/** Record how `unit` ended, which `schedule` then acts on. */
			const finish = (unit: Unit, outcome: Outcome, line: string) => {
				outcomes.set(unit, outcome);
				io.stderr(`quest: ${unit.name} ${outcome}${line}\n`);
				if (outcome === "failed" && options.failFast && !stopping) {
					stopping = true;
					for (const queued of ready.splice(0)) {
						for (const each of queued.units) {
							running.delete(each);
							if (!outcomes.has(each)) outcomes.set(each, "cancelled");
							results.set(each, "0.0s");
						}
					}
					signalAll(Symbol("fail-fast"));
					failFastKill = setTimeout(() => signalAll("SIGTERM"), options.grace ?? CANCEL_GRACE);
				}
			};
			/**
			 * Remove a workspace task's declared reports before any of its units replays or runs, so they hold only
			 * the batch that runs, never an earlier run's, failing its units when it cannot.
			 */
			const clearReports = (unit: Unit): boolean => {
				try {
					for (const { path } of declared(unit.task)) rmSync(join(top, path), { force: true });
					return true;
				} catch (error) {
					for (const each of units)
						if (each.task === unit.task)
							finish(each, "failed", `: cannot remove an earlier report: ${(error as Error).message}`);
					return false;
				}
			};
			/**
			 * Pass `unit` on a recorded pass of the same inputs, writing the reports it recorded under --report and,
			 * for a task of one unit, where the task declares them, so no earlier run's report stands in for them.
			 */
			const replay = (unit: Unit, hit: { result: TaskResult; remote: boolean }) => {
				const destination = reportDir(report, unit);
				try {
					if (unit.task.workspace === null)
						for (const { path, name } of declared(unit.task)) {
							const file = join(top, path);
							rmSync(file, { force: true });
							const recorded = hit.result.reports.find((each) => each.name === name);
							if (recorded === undefined) continue;
							mkdirSync(dirname(file), { recursive: true });
							writeFileSync(file, Buffer.from(recorded.base64, "base64"));
						}
					if (destination !== null) {
						mkdirSync(destination, { recursive: true });
						for (const { name, base64 } of hit.result.reports)
							writeFileSync(join(destination, name), Buffer.from(base64, "base64"));
					}
				} catch (error) {
					finish(unit, "failed", `: cannot copy its cached reports: ${(error as Error).message}`);
					return;
				}
				if (hit.remote && cache !== null)
					writes.push(
						cache.set(cacheKey(unit), hit.result).catch((error: unknown) => {
							writeFailure ??= error;
						}),
					);
				outcomes.set(unit, "passed");
				results.set(unit, "hit");
				io.stderr(`quest: ${unit.name} passed, cached (hit)\n`);
			};
			/**
			 * The working tree as it stands, for checking a batch's passes against the digests the run's start read: each
			 * file then listed, hashed again only once its stamp moved, and each one since added, which may be read.
			 */
			const current = (): TreeFile[] => {
				const start = tree!;
				// A submodule's commit can move with no stamp changing, so a tree holding one is read again whole.
				if (start.files.some((file) => file.mode === "160000")) return treeFiles(top).files;
				// Staging or untracking a file leaves its stamp alone. Git's -t marks untracked paths with "? ".
				const listed = new Map<string, boolean>();
				const paths = git(top, ["ls-files", "-t", "-z", "--cached", "--others", "--exclude-standard"]);
				for (const line of paths.split("\0")) if (line !== "") listed.set(line.slice(2), line.startsWith("? "));
				const moved: { file: TreeFile; was: string }[] = [];
				const files = start.files.map((file) => {
					if (listed.get(file.path) !== !!file.untracked) return { ...file, oid: CHANGED };
					if (stamp(top, file.path) === start.stamps.get(file.path)) return file;
					const again = { ...file, oid: CHANGED };
					moved.push({ file: again, was: file.oid });
					return again;
				});
				// A file rewritten with the same bytes and mode, such as by a generator, keeps its id.
				const rehash = moved.filter(({ file }) => {
					if (!file.mode.startsWith("100") || file.path.includes("\n")) return false;
					const info = lstatSync(join(top, file.path), { throwIfNoEntry: false });
					return info?.isFile() === true && regularMode(info.mode, file.mode) === file.mode;
				});
				if (rehash.length > 0) {
					const paths = rehash.map(({ file }) => file.path).join("\n");
					const oids = git(top, ["hash-object", "--no-filters", "--stdin-paths"], { input: paths }).split("\n");
					rehash.forEach(({ file, was }, index) => {
						if (oids[index] === was) file.oid = was;
					});
				}
				// Each file added since, staged or not, and each tracked one deleted when the run started, then restored.
				for (const path of listed.keys())
					if (!path.endsWith("/") && !start.stamps.has(path)) files.push({ path, mode: "100644", oid: CHANGED });
				for (const [path, was] of start.stamps)
					if (was === null && stamp(top, path) !== null) files.push({ path, mode: "100644", oid: CHANGED });
				return files;
			};
			/** The JS workspace read again from each listing a batch's passes are checked against, once per batch. */
			const rediscovered = new WeakMap<TreeFile[], JsWorkspace>();
			/** Why a unit's inputs no longer match its digest, including its prerequisites' inputs. */
			const changedSince = (unit: Unit, files: TreeFile[]): string | null => {
				const fresh = new Map<Unit, string | null>();
				const own = cacheGroups.find((group) => group.includes(unit))!;
				const prerequisites = new Set(groupProducers(own));
				for (const each of [...tasks].reverse())
					if (prerequisites.has(each.name))
						for (const before of taskProducers.get(each.name)!) prerequisites.add(before);
				for (const group of cacheGroups) {
					if (group !== own && !prerequisites.has(group[0]!.task.name)) continue;
					const again = digestOf!(group, files, fresh);
					for (const each of group) fresh.set(each, "digest" in again ? again.digest : null);
				}
				if (fresh.get(unit) !== unit.digest) return "its inputs changed while it ran";
				// A JS package's digest names the lock packages discovery resolved, which an install meanwhile may
				// have changed under its tests.
				if (unit.task.workspace === "js" && stamp(top, "bun.lock") !== tree!.stamps.get("bun.lock")) {
					let workspace = rediscovered.get(files);
					if (workspace === undefined) {
						workspace = jsWorkspace(
							top,
							files.map(({ path }) => path),
						);
						rediscovered.set(files, workspace);
					}
					const again = workspace.forTask(unit.task).find(({ name }) => name === unit.member!.name);
					if (JSON.stringify(again?.packages) !== JSON.stringify(unit.member!.packages))
						return "its locked packages changed while it ran";
				}
				return null;
			};
			/** Queue `units`, one task's, to run as one process: a whole task, or a workspace task's misses. */
			const start = (units: Unit[]) => {
				const first = units[0]!;
				const { task } = first;
				if (task.workspace === null)
					try {
						for (const { path } of declared(task)) rmSync(join(top, path), { force: true });
					} catch (error) {
						finish(first, "failed", `: cannot remove an earlier report: ${(error as Error).message}`);
						return;
					}
				const cancel = canceller();
				for (const unit of units) running.set(unit, cancel);
				const files = task.workspace === "js" ? testFiles(units, listed!) : null;
				const quick = isLight(task) || (files !== null && files <= SMALL_SUITE && !task.caches.includes("mbx"));
				const base = quick ? LIGHT_CPUS : COMMAND_CPUS;
				ready.push({
					units,
					task,
					cancel,
					weight: task.cpus ?? files ?? base,
					order: files ?? task.cpus ?? base,
					// A small memory declaration also defaults to one CPU in sized().
					cpus: task.cpus ?? (task.memory !== null && task.memory <= LIGHT_MEMORY ? LIGHT_CPUS : base),
					quick,
				});
				// Then the largest suites, which the run ends up waiting for.
				ready.sort((a, b) => Number(b.quick) - Number(a.quick) || (a.quick ? 0 : b.order - a.order));
			};
			/** Have the next ready batch ask the host for room, unless one still does. */
			const ask = () => {
				if (asking) return;
				const next = ready.shift();
				if (next === undefined) return;
				asking = true;
				run(next).catch(fail);
			};
			/** The next batch's turn, once this one was admitted or gave up. */
			const asked = () => {
				asking = false;
				ask();
			};
			/** Gate `queued` in this process, then record how it ended. */
			const run = async (queued: Batch): Promise<void> => {
				const { units: batch, cancel, task } = queued;
				const first = batch[0]!;
				const outputs = declared(task);
				const workspaceTask = task.workspace !== null;
				const runtime = runtimeOf(batch);
				const label = workspaceTask
					? `${task.name} (${batch.map((unit) => unit.member!.name).join(", ")})`
					: first.name;
				const prefix = `${(workspaceTask ? task.name : first.name).padEnd(width)} | `;
				const tail = boundedTail();
				const env = envOf(batch, runtime);
				const flushes: (() => void)[] = [];
				let started: number | undefined;
				const code = await (io.gate ?? gate)(command(batch, runtime), {
					cpus: task.cpus ?? undefined,
					memory: task.memory ?? undefined,
					quick: queued.quick,
					profileKey:
						workspaceTask && batch.length === 1 ? `task:${task.name}:${first.member!.name}` : `task:${task.name}`,
					run: {
						cwd: top,
						env,
						...(process.platform === "win32" && !("develop" in runtime) ? { childEnv: task.environment } : {}),
						cancel,
						tree: () => worktree(top),
						say: (text) => {
							tail.push(`${prefix}${text}`);
							io.stderr(`${prefix}${text}\n`);
						},
						output: (stdout, stderr) =>
							flushes.push(
								prefixed(prefix, stdout, io.stdout, (line) => tail.push(line)),
								prefixed(prefix, stderr, io.stderr, (line) => tail.push(line)),
							),
						admitted: (grant) => {
							if (grant) queued.cpus = grant.grantedCpus;
							admitted.add(queued);
							const share =
								workers === undefined
									? leasedWorkers(
											queued,
											admitted,
											ready,
											io.cpus ?? availableParallelism(),
											grant,
											io.env.QUEST_GATE_LEASE,
										)
									: workerShare(workers, queued, [...admitted, ...ready]);
							started = io.now();
							io.stderr(`quest: ${label} started\n`);
							asked();
							return { QUEST_WORKERS: String(share) };
						},
					},
				}).catch((error: unknown) => {
					const message = `${prefix}quest: ${error instanceof Error ? error.message : String(error)}`;
					tail.push(message);
					io.stderr(`${message}\n`);
					return 1;
				});
				for (const flush of flushes) flush();
				for (const unit of batch) running.delete(unit);
				admitted.delete(queued);
				if (started === undefined) asked();
				const seconds = started === undefined ? 0 : (io.now() - started) / 1000;
				for (const unit of batch) results.set(unit, `${seconds.toFixed(1)}s`);
				const status = code === 0 ? null : `exit ${code}`;
				let problems: string[];
				let malformed: string[] = [];
				/** Each unit's reports: the task's own, or for a workspace task, the share of the batch's that names it. */
				let reports = new Map<Unit, TaskResult["reports"]>();
				try {
					const collected = collect(top, outputs, status === null, workspaceTask ? null : reportDir(report, first));
					({ problems, refused: malformed } = collected);
					if (!workspaceTask)
						reports.set(
							first,
							collected.valid.map(({ name, bytes }) => ({ name, base64: bytes.toString("base64") })),
						);
					// A failed run's report goes to --report too, so its failed tests reach Kixel Quest.
					else if (
						malformed.length === 0 &&
						((status === null && problems.length === 0) || collected.valid.some((each) => each.name === "junit.xml"))
					) {
						const attributed = attribute(batch, collected.valid, js?.packages ?? []);
						if ("problem" in attributed) problems.push(attributed.problem);
						else {
							reports = attributed.units;
							for (const [unit, each] of reports) {
								const destination = reportDir(report, unit);
								if (destination === null) continue;
								mkdirSync(destination, { recursive: true });
								for (const { name, base64 } of each)
									writeFileSync(join(destination, name), Buffer.from(base64, "base64"));
							}
							if (report !== null && attributed.batch !== null) {
								const destination = join(report, task.name);
								mkdirSync(destination, { recursive: true });
								writeFileSync(join(destination, "junit.xml"), attributed.batch);
							}
						}
					}
				} catch (error) {
					problems = [`cannot collect its reports: ${(error as Error).message}`];
				}
				const passed = status === null && problems.length === 0;
				// A malformed report fails the run, not the task, so the tasks after it still run.
				for (const each of malformed) {
					if (task.releaseGate) gateFailed = true;
					refused.push(`${label}: ${each}`);
					io.stderr(`quest: ${label} left out ${each}\n`);
				}
				if (passed) {
					const writable = cache !== null || (shares(task) && remoteCache?.upload !== undefined);
					const record = (unit: Unit) => writable && task.cache && unit.digest !== null && malformed.length === 0;
					// Read once for the whole batch: a pass counts for the inputs the digest named only while nothing
					// changed them as the task ran, such as an edit saved meanwhile. Caught here, since a throw from
					// this handler would end the run while other tasks still run.
					let files: TreeFile[] | string | null = null;
					if (batch.some(record))
						try {
							files = current();
						} catch (error) {
							files = `its inputs could not be read again: ${(error as Error).message}`;
						}
					const recheck = (unit: Unit, files: TreeFile[]): string | null => {
						try {
							return changedSince(unit, files);
						} catch (error) {
							return `its inputs could not be read again: ${(error as Error).message}`;
						}
					};
					if (task.workspace === "cargo" && Array.isArray(files)) files = recheck(first, files);
					for (const unit of batch) {
						finish(unit, "passed", ` in ${seconds.toFixed(1)}s`);
						if (!record(unit)) continue;
						const changed = Array.isArray(files) ? recheck(unit, files) : files;
						if (changed !== null) {
							io.stderr(`quest: ${unit.name} is not cached, since ${changed}\n`);
							continue;
						}
						// Caught at once, so a failed write fails the run once its tasks finish, not the process.
						writes.push(
							publishPass(unit, cacheKey(unit), {
								task: task.name,
								crate: unit.member?.name ?? null,
								// A batch's run is split evenly among its units, so a task's units add up to its time.
								seconds: seconds / batch.length,
								reports: reports.get(unit) ?? [],
							}).catch((error: unknown) => {
								writeFailure ??= error;
							}),
						);
					}
				} else {
					const why = [...(status === null ? [] : [status]), ...problems].join("; ");
					// Decided once, since the batch's own first failure starts --fail-fast's stop.
					const outcome = stopping && status !== null ? "cancelled" : "failed";
					for (const unit of batch) finish(unit, outcome, ` in ${seconds.toFixed(1)}s: ${why}`);
					if (outcome === "failed") {
						tail.push(`${prefix}quest: ${why}`);
						failureTails.set(label, tail.text());
					}
				}
				schedule();
			};
			schedule();
		});
	} finally {
		clearTimeout(failFastKill);
		unfollow();
		cancel.close();
		await Promise.all(writes);
	}

	if (writeFailure !== undefined)
		throw new Error(
			`cannot record a pass in the task cache: ${writeFailure instanceof Error ? writeFailure.message : String(writeFailure)}`,
		);

	const counts = new Map<Outcome, number>();
	const nightlySummary: string[] = [];
	let incomplete = false;
	const [resultOs, resultArch] = platformParts(target);
	for (const unit of units) {
		if (omitSetup(unit)) continue;
		const outcome = outcomes.get(unit) ?? "skipped";
		counts.set(outcome, (counts.get(outcome) ?? 0) + 1);
		const result = results.get(unit);
		if (nightly) {
			if (unit.task.releaseGate) {
				if (outcome === "failed") gateFailed = true;
				else if (outcome !== "passed") incomplete = true;
			}
			nightlySummary.push(
				`- ${result === "hit" ? "cached" : result === undefined ? "skipped" : "ran"} \`${unit.name}\` · ${outcome}`,
			);
		}
		if (result === "hit") io.stderr(`quest: cached (hit) ${unit.name}\n`);
		else if (result !== undefined)
			io.stderr(`quest: ran ${unit.name} (${result}${outcome === "passed" ? "" : `, ${outcome}`})\n`);
	}
	for (const task of tasks) {
		const taskOutcomes = units
			.filter((unit) => unit.task === task && !omitSetup(unit))
			.map((unit) => outcomes.get(unit) ?? "skipped");
		if (taskOutcomes.length === 0) continue;
		const status: Outcome = taskOutcomes.includes("failed")
			? "failed"
			: taskOutcomes.includes("cancelled")
				? "cancelled"
				: taskOutcomes.includes("skipped")
					? "skipped"
					: "passed";
		io.stderr(
			`quest: suite-result v1 ${JSON.stringify({ suite: task.name, status, os: resultOs, arch: resultArch })}\n`,
		);
	}
	const cached = [...results.values()].filter((result) => result === "hit").length;
	if (failureTails.size > 0) {
		io.stderr("quest: failure digest\n");
		for (const [label, digest] of failureTails) io.stderr(`== ${label} ==\n${digest}\n`);
		io.stderr("quest: end failure digest\n");
	}
	io.stderr(
		`quest: ${OUTCOMES.flatMap((each) =>
			counts.has(each)
				? [`${counts.get(each)} ${each}${each === "passed" && cached > 0 ? ` (${cached} cached)` : ""}`]
				: [],
		).join(", ")}\n`,
	);
	if (refused.length > 0)
		io.stderr(
			`quest: ${refused.length} malformed ${refused.length === 1 ? "report" : "reports"} left out:\n${refused.map((each) => `  ${each}\n`).join("")}`,
		);
	if (cancel.signal.aborted) return cancelled(cancel.signal);
	if (nightly) {
		appendFileSync(io.env.GITHUB_STEP_SUMMARY!, `${nightlySummary.join("\n")}\n`);
		if (gateFailed || !incomplete)
			appendFileSync(io.env.GITHUB_OUTPUT!, `checkpoint=${nightly} ${gateFailed ? "red" : "green"} ${io.now()}\n`);
	}
	return counts.has("failed") || counts.has("cancelled") || refused.length > 0 ? 1 : 0;
}

/** The id of a file changed or added since the run read the tree, which no digest names. */
const CHANGED = "changed";

const OUTCOMES = ["passed", "failed", "cancelled", "skipped"] as const;
type Outcome = (typeof OUTCOMES)[number];

interface WorkerBatch {
	task: Pick<ManifestTask, "cpus" | "run" | "workspace">;
	/** Requested while waiting, then the actual grant. */
	cpus: number;
	/** Declared CPUs, else test files or the default for this kind of command. */
	weight: number;
}

/** One task's units, run as one process. */
interface Batch extends WorkerBatch {
	task: ManifestTask;
	units: Unit[];
	cancel: Canceller;
	/** Sort order, independent of worker weight for JS suites with explicit CPU reservations. */
	order: number;
	/** Whether it goes ahead, since it ends in seconds, while a longer one may hold the room others need. */
	quick: boolean;
}

/** The most test files of a suite that goes first: this repository's of 15 takes under a second. */
const SMALL_SUITE = 16;

/** Whether `task` declares itself a quick check, less a compile, which grows into a build's memory. */
const isLight = (task: ManifestTask) =>
	task.phase === "fast" && task.workspace !== "cargo" && !task.caches.includes("mbx");

/** How many of the `listed` files are tests of the JS packages `units` name. */
function testFiles(units: Unit[], listed: string[]): number | null {
	const dirs = units.map((unit) => `${(unit.member as JsPackage).dir}/`);
	const count = listed.filter((path) => isTestEntry(path) && dirs.some((dir) => path.startsWith(dir))).length;
	return count === 0 ? null : count;
}

/** Workers at launch. Only a priority or inherited lease can push the host past its CPU budget. */
export function leasedWorkers(
	own: WorkerBatch,
	admitted: Iterable<WorkerBatch>,
	ready: WorkerBatch[],
	callerCpus: number,
	grant?: GateGrant,
	parent?: string,
): number {
	const cpuBudget = grant?.cpuBudget ?? Math.max(COMMAND_CPUS, callerCpus);
	const leases = grant?.leases ?? [];
	const running = commands(leases).filter(occupies);
	const reserved = ({ cpus }: { cpus: number }) => Math.min(cpus, cpuBudget);
	const total = running.reduce((sum, lease) => sum + reserved(lease), 0);
	if (total > cpuBudget) return Math.min(callerCpus, Math.max(1, Math.floor((own.cpus * cpuBudget) / total)));
	if (own.task.cpus !== null) return Math.min(own.cpus, callerCpus);

	// Our own commands share the allocation below, including the enclosing reservation they run on.
	const enclosing = parent && reservations(leases)(parent)?.id;
	const owners = new Set<string>();
	let available = cpuBudget;
	for (const lease of running) {
		if (lease.pid === process.pid || lease.id === enclosing) continue;
		available -= reserved(lease);
		if (!lease.light) owners.add(`${lease.host}:${lease.pid}`);
	}
	let surplus = Math.min(available, Math.floor(cpuBudget / (owners.size + 1)));
	let weight = 0;
	const include = (batch: WorkerBatch) => {
		surplus -= reserved(batch);
		if (batch.task.cpus === null) weight += batch.weight;
	};
	for (const batch of admitted) include(batch);
	// ask() queues one at a time. Nobody behind the first batch that cannot fit starts in this wave.
	let free = cpuBudget - total;
	for (const batch of ready) {
		free -= reserved(batch);
		if (free < 0) break;
		include(batch);
	}
	// The just-admitted batch contributes its weight, even when it gets only its reservation.
	const extra = Math.floor((Math.max(0, surplus) * own.weight) / weight);
	const bun = /\bbun(?:\s|$)/.test(own.task.run);
	return Math.min(
		own.cpus + extra,
		callerCpus,
		process.platform === "linux" && (own.task.workspace === "js" || bun) ? JS_WORKER_CAP : Infinity,
	);
}

/** The workers `own` starts with, from one to `limit`: its weighted share beside every batch in `active`. */
export function workerShare(limit: number, own: { weight: number }, active: { weight: number }[]): number {
	const total = active.reduce((sum, { weight }) => sum + weight, 0);
	return Math.min(limit, Math.max(1, Math.floor((limit * own.weight) / total)));
}

/** What a task is cached and reported by: the task itself, or one crate or package of a workspace task. */
interface Unit {
	task: ManifestTask;
	member: WorkspaceMember | null;
	/** The task's name, then `:` and the member's for one member. */
	name: string;
	/** The digest of the inputs, shared by all the selected crates of a Cargo task. */
	digest: string | null;
}

const taskKey = (unit: Unit, digest: string): TaskUnit => ({
	task: unit.task.name,
	crate: unit.member?.name ?? null,
	digest,
});

function validLocalJunit(hit: TaskResult): boolean {
	const junit = hit.reports.find((each) => each.name === "junit.xml");
	if (junit === undefined) return true;
	const checked = junitReport(Buffer.from(junit.base64, "base64"));
	return checked.problem === null && checked.failedTests.length === 0;
}

/** A remote pass must carry every valid report the task declares, with no failed testcases. */
function validRemoteHit(task: ManifestTask, hit: TaskResult): boolean {
	const outputs = declared(task);
	return (
		hit.reports.length === outputs.length &&
		outputs.every(({ name }) => {
			const report = hit.reports.find((each) => each.name === name);
			if (report === undefined) return false;
			const bytes = Buffer.from(report.base64, "base64");
			if (name === "junit.xml") {
				const checked = junitReport(bytes);
				return checked.problem === null && checked.failedTests.length === 0;
			}
			return reportProblem(name, bytes) === null;
		})
	);
}

/** Where `--report` copies reports: `<dir>/<task>` with one more segment for a package unit. */
function reportDir(report: string | null, unit: Unit): string | null {
	if (report === null) return null;
	return unit.member === null
		? join(report, unit.task.name)
		: join(report, unit.task.name, unitNameSegment(unit.member.name));
}

/** The reports `task` declares, each with the name `--report` gives its copy. */
function declared(task: ManifestTask): { path: string; name: "junit.xml" | "metrics.json" }[] {
	return [
		...(task.junit === null ? [] : [{ path: task.junit, name: "junit.xml" as const }]),
		...(task.metrics === null ? [] : [{ path: task.metrics, name: "metrics.json" as const }]),
	];
}

/** Nextest's JUnit suite prefix for workspace setup scripts, which belong to the Cargo batch rather than a crate. */
const CARGO_SETUP_SCRIPT_PREFIX = "@setup-script:";
/** Collision-free splitJunit key for Cargo nextest setup-script suites. */
const CARGO_SETUP_SCRIPT = Symbol("cargo-setup-script");

const isCargoSetupScript = (suite: string) =>
	suite.startsWith(CARGO_SETUP_SCRIPT_PREFIX) && suite.length > CARGO_SETUP_SCRIPT_PREFIX.length;

/**
 * Each unit's share of a workspace batch's reports, as a report of its own, empty where it has none: the testsuites of
 * its JUnit report whose test binary, as nextest names it (`crate` or `crate::target`), is the unit's crate, or, for a
 * JS package, whose test file, by its path from the repository root as Bun and Vitest run there name it, lies in the
 * package's directory; plus any Cargo nextest `@setup-script:<id>` suites as a batch-level report excluded from
 * per-crate caches; or why the report names a unit the batch did not run, such as a command that ignored the
 * selection.
 */
function attribute(
	batch: Unit[],
	valid: Collected["valid"],
	packages: readonly JsPackage[],
): { units: Map<Unit, TaskResult["reports"]>; batch: string | null } | { problem: string } {
	const junit = valid.find((each) => each.name === "junit.xml");
	if (junit === undefined) return { units: new Map(batch.map((unit) => [unit, []])), batch: null };
	const js = batch[0]!.task.workspace === "js";
	// Every package of the workspace, so a nested package's suites never pass for the package holding it.
	const dirs = packages.map(({ dir, name }) => [dir, name] as const);
	const owner = (suite: string): string | typeof CARGO_SETUP_SCRIPT => {
		if (!js) return isCargoSetupScript(suite) ? CARGO_SETUP_SCRIPT : suite.split("::")[0]!;
		// Windows runners name test files with backslashes, which elsewhere may be part of a name.
		const path = (process.platform === "win32" ? suite.replaceAll("\\", "/") : suite).replace(/^\.\//, "");
		let found: (typeof dirs)[number] | undefined;
		for (const each of dirs)
			if (path.startsWith(`${each[0]}/`) && (found === undefined || each[0].length > found[0].length)) found = each;
		return found?.[1] ?? suite;
	};
	const groups = splitJunit(decode(junit.bytes)!, owner);
	const names = new Set(batch.map((unit) => unit.member!.name));
	const strangers = [...groups.keys()].filter((name): name is string => typeof name === "string" && !names.has(name));
	if (strangers.length > 0)
		return {
			problem: js
				? `its JUnit report has tests of ${strangers.map((name) => JSON.stringify(name)).join(", ")}, outside the packages it was asked to run; a workspace command runs only the packages QUEST_BUN_FILTERS names, from the repository root`
				: `its JUnit report has tests of ${strangers.map((name) => JSON.stringify(name)).join(", ")}, which it was not asked to run; a workspace command runs only the crates QUEST_CARGO_PACKAGES names`,
		};
	return {
		units: new Map(
			batch.map((unit) => {
				const xml =
					groups.get(unit.member!.name) ?? '<?xml version="1.0" encoding="UTF-8"?>\n<testsuites></testsuites>\n';
				return [unit, [{ name: "junit.xml", base64: Buffer.from(xml).toString("base64") }]];
			}),
		),
		batch: groups.get(CARGO_SETUP_SCRIPT) ?? null,
	};
}

/** What `collect` found wrong with a task's reports. */
interface Collected {
	/** What fails an exit-zero task: missing reports or failed testcases in its JUnit report. */
	problems: string[];
	/** Each report Kixel Quest would refuse, and why, which is left out of `--report`'s directory and fails the run. */
	refused: string[];
	/** The bytes of each valid report as checked, which `--report` and the cache both take, so neither gets others. */
	valid: { name: "junit.xml" | "metrics.json"; bytes: Buffer }[];
}

/** Check the reports a task wrote and copy the valid ones under `destination`. */
function collect(
	top: string,
	outputs: { path: string; name: "junit.xml" | "metrics.json" }[],
	exitZero: boolean,
	destination: string | null,
): Collected {
	const collected: Collected = { problems: [], refused: [], valid: [] };
	for (const { path, name } of outputs) {
		const file = join(top, path);
		if (!existsSync(file)) {
			if (exitZero) collected.problems.push(`it did not write ${path}`);
			continue;
		}
		const bytes = readFileSync(file);
		const junit = exitZero && name === "junit.xml" ? junitReport(bytes) : null;
		const problem = junit === null ? reportProblem(name, bytes) : junit.problem;
		if (problem !== null) {
			collected.refused.push(`${path} is malformed: ${problem}`);
			continue;
		}
		if (junit?.problem === null && junit.failedTests.length > 0) {
			const names = junit.failedTests.map((test) => JSON.stringify(test)).join(", ");
			collected.problems.push(`${path} records failed testcases: ${names}`);
		}
		collected.valid.push({ name, bytes });
		if (destination !== null) {
			mkdirSync(destination, { recursive: true });
			writeFileSync(join(destination, name), bytes);
		}
	}
	return collected;
}

/** Keep the last part of a task's output for the failure digest without retaining an entire CI log. */
function boundedTail(maxLines = 40, maxBytes = 8 * 1024): { push(line: string): void; text(): string } {
	const lines: string[] = [];
	let bytes = 0;
	const ending = (value: string, limit: number): string => {
		const encoded = Buffer.from(value);
		if (encoded.length <= limit) return value;
		let start = encoded.length - limit;
		while (start < encoded.length && (encoded[start]! & 0xc0) === 0x80) start++;
		return encoded.subarray(start).toString("utf8");
	};
	return {
		push(line) {
			const value = ending(line.replace(/\r$/, ""), maxBytes - 1);
			lines.push(value);
			bytes += Buffer.byteLength(value) + 1;
			while (lines.length > maxLines || bytes > maxBytes) {
				const first = lines[0]!;
				const firstBytes = Buffer.byteLength(first) + 1;
				const excess = bytes - maxBytes;
				if (lines.length > maxLines || excess >= firstBytes) {
					lines.shift();
					bytes -= firstBytes;
					continue;
				}
				const shortened = ending(first, firstBytes - excess - 1);
				lines[0] = shortened;
				bytes += Buffer.byteLength(shortened) - Buffer.byteLength(first);
			}
		},
		text: () => lines.join("\n"),
	};
}

/** Write each line `stream` carries with `prefix`, returning the function that writes a last unterminated line. */
function prefixed(
	prefix: string,
	stream: NodeJS.ReadableStream,
	write: (text: string) => void,
	observe?: (line: string) => void,
): () => void {
	let rest = "";
	const emit = (line: string) => {
		const prefixedLine = `${prefix}${line}`;
		observe?.(prefixedLine);
		write(`${prefixedLine}\n`);
	};
	stream.setEncoding("utf8");
	stream.on("data", (chunk: string) => {
		const lines = (rest + chunk).split("\n");
		rest = lines.pop()!;
		for (const line of lines) emit(line);
	});
	return () => {
		if (rest !== "") emit(rest);
		rest = "";
	};
}
