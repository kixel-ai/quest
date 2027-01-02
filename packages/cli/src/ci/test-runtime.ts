// Discover tools and workspace metadata before launching any command.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { delimiter, join } from "node:path";
import { shellPatterns } from "@kixel-ai/quest-core/manifest-plan";
import type { Manifest, ManifestTask } from "@kixel-ai/quest-core/manifest-types";
import { SHIM_FIRST } from "@kixel-ai/quest-core/wrappers";
import { GitError, git } from "../sys/git";
import { requireProgram, resolveBash, which } from "../sys/program";
import { type JsWorkspace, jsWorkspace } from "./js-workspace";
import { miseEnvironment } from "./mise";
import { cachedDevShell, devShell, shellInstallable, shellVariables } from "./nix-drv-cache";
import {
	applyShellEnvironmentDelta,
	cachedShellDelta,
	cachedShellEnvironment,
	DEV_SHELL,
	SHELL_LIVE_PREFIXES,
	SHELL_LIVE_VARIABLES,
	SHELL_STABLE_VARIABLES,
	unshimmed,
} from "./shell-delta-cache";
import {
	type CargoCrate,
	type CargoWorkspace,
	cargoLockReach,
	cargoWorkspace,
	EVERY_UNIT,
	type LockReach,
	type WorkspaceMember,
	type WorkspaceUnit,
} from "./task-cache";
import { taskCacheEnvironment } from "./task-cache-remote";
import type { CachePolicy, TestIO, TestOptions, Unit, Workspaces } from "./test-types";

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

/** The name mise's tools go by among the dev shells, which no flake attribute can take. */
const MISE_SHELL = "mise.toml";

/** What names the tools `task` runs with. */
export const shellOf = (task: ManifestTask) => (task.toolchain === "mise" ? MISE_SHELL : task.devShell);

/** Whether `name` is `CI`, which a task with `ci = false` never gets; Windows ignores case. */
export const isCi = (name: string) => (process.platform === "win32" ? name.toUpperCase() : name) === "CI";

/**
 * The variables of `env` named in `names`, or carrying a prefix in `prefixes` and not named in `except`, sorted by
 * name; Windows ignores case.
 */
export function variables(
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

export async function discoverTools(
	top: string,
	manifest: Manifest,
	tasks: ManifestTask[],
	policy: CachePolicy,
	options: TestOptions,
	io: TestIO,
) {
	const { fingerprint, local } = policy;
	const explained = options.explainKey;
	// No child process, cached or not, can read the cache token or mint an Actions OIDC token.
	const taskEnv = taskCacheEnvironment(io.env);
	delete taskEnv.QUEST_NIGHTLY_CHECKPOINT;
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

	return { shells, taskEnv, overrides, miseCallers, direct, inShell, deltas, callers, bash, nixProgram, shimFirst };
}
export type Tools = Awaited<ReturnType<typeof discoverTools>>;
export function discoverWorkspaces(
	top: string,
	tasks: ManifestTask[],
	tools: Tools,
	policy: CachePolicy,
	base: string | null,
	changed: string[] | null,
) {
	const { shells, taskEnv, miseCallers, direct, inShell } = tools;
	const { fingerprint } = policy;
	// Cargo's crate graph belongs to the toolchain that reported it. The host has its own graph too.
	const workspaces = new Map<string | null, CargoWorkspace>();
	const cargoWorkspaceKey = (task: ManifestTask): string =>
		`${shellOf(task)}\0${JSON.stringify({
			environment: Object.entries(task.environment).sort(),
			pass: [
				...new Set(
					tasks
						.filter((each) => each.workspace === "cargo" && shellOf(each) === shellOf(task))
						.flatMap((each) => each.pass),
				),
			].sort(),
			cargo: Object.entries(taskEnv)
				.filter(([name]) => /^CARGO_/i.test(name))
				.sort(),
		})}`;
	const cargoWorkspaceFor = (task: ManifestTask): CargoWorkspace => {
		const exact = workspaces.get(cargoWorkspaceKey(task));
		if (exact !== undefined) return exact;
		throw new Error(`Cargo metadata was not discovered for ${task.name}`);
	};
	// Read as declared, without this run's --env, since every Cargo task in the shell shares it.
	for (const cargo of tasks) {
		if (cargo.workspace !== "cargo" || workspaces.has(cargoWorkspaceKey(cargo))) continue;
		const metadata = ["cargo", "metadata", "--locked", "--all-features", "--format-version", "1"];
		// The cache's digests read it, so it comes from the shell they name, in the environment a Cargo task gets: its
		// `environment`, and the registry credentials Cargo tasks in this shell pass. Inside `nix develop`, the task's
		// settings apply once the shell is entered, as a task's do.
		const passed = Object.fromEntries(
			variables(taskEnv, [
				...new Set(
					tasks
						.filter((each) => each.workspace === "cargo" && shellOf(each) === shellOf(cargo))
						.flatMap((each) => each.pass),
				),
			]),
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
		workspaces.set(cargoWorkspaceKey(cargo), cargoWorkspace(result.stdout.trim().split("\n").pop()!, top));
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
		dirs: task.workspace === "js" ? js!.dirs : cargoWorkspaceFor(task).dirs,
	});
	/** A root file's text at the base, or null where it has none. */
	const atBase = (path: string): string | null => {
		try {
			return git(top, ["show", `${base!}:${path}`]);
		} catch (error) {
			if (error instanceof GitError) return null;
			throw error;
		}
	};
	const atHead = (path: string): string | null =>
		existsSync(join(top, path)) ? readFileSync(join(top, path), "utf8") : null;
	// A changed lockfile selects only the units whose locked packages it changes, read once for each workspace.
	const cargoReach = new Map<string, LockReach>();
	const lockFor = (task: ManifestTask): LockReach => {
		if (task.workspace === "cargo") {
			if (!changed!.includes("Cargo.lock")) return EVERY_UNIT;
			const key = cargoWorkspaceKey(task);
			let reach = cargoReach.get(key);
			if (reach === undefined) {
				reach = cargoLockReach(atBase("Cargo.lock"), atHead("Cargo.lock"), cargoWorkspaceFor(task));
				cargoReach.set(key, reach);
			}
			return reach;
		}
		return EVERY_UNIT;
	};

	return { listed, js, workspaceUnit, lockFor, cargoWorkspaceFor, cargoWorkspaceKey } satisfies Workspaces;
}

export function commands(
	top: string,
	tools: Tools,
	units: Unit[],
	keyed: Set<Unit>,
	omitSetup: (unit: Unit) => boolean,
	quest: NodeJS.ProcessEnv,
	attributed: boolean,
	preserveOverrides: ReadonlySet<Unit> = new Set(),
) {
	const { shells, taskEnv, overrides, miseCallers, direct, inShell, deltas, callers, bash, nixProgram, shimFirst } =
		tools;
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
	// A batch runs keyed when any of its units is, so every pass it records ran in the environment its digest names.
	// When caching was bypassed for Cargo config/env reasons, stay unkeyed (preserving the caller's environment) while
	// keeping the caller's keyed overrides (such as RUSTFLAGS) on top of the dev shell delta.
	const needsOverrides = (batch: Unit[]) => batch.some((unit) => preserveOverrides.has(unit));
	const runtimeOf = (batch: Unit[]): Runtime => {
		const { task } = batch[0]!;
		if (!batch.some((unit) => keyed.has(unit))) {
			const runtime = unkeyed.get(shellOf(task))!;
			if ("develop" in runtime || !needsOverrides(batch)) return runtime;
			return { ...runtime, env: { ...runtime.env, ...overrides } };
		}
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
		const callerOverrides = Object.entries(overrides).filter(([name]) => task.ci || !isCi(name));
		const overridden =
			needsOverrides(batch) && callerOverrides.length > 0
				? ["env", ...callerOverrides.map(([name, value]) => `${name}=${value}`)]
				: [];
		return inShell(runtime.develop, [...unset, ...overridden, ...launch, "bash", ...script]);
	};

	return { runtimeOf, envOf, width, command };
}
