// `quest run`: execute one manifest task, or list the tasks and built-in shorthands.
import { spawnSync } from "node:child_process";
import { constants } from "node:os";
import { InputError } from "@kixel-ai/quest-core/forge";
import { type Manifest, type ManifestTask, type Platform, shellPatterns } from "@kixel-ai/quest-core/manifest";
import { SHIM_FIRST } from "@kixel-ai/quest-core/wrappers";
import { type Infer, s } from "@kixel-ai/quest-protocol/schema";
import { git } from "../sys/git";
import { requireProgram, resolveBash } from "../sys/program";
import { fmt } from "./fmt";
import { nativeOs, rootManifest, workingTree } from "./manifest";
import { miseEnvironment } from "./mise";
import { miseProblem } from "./mise-problem";
import {
	applyShellEnvironmentDelta,
	cachedDevShell,
	cachedShellDelta,
	shellInstallable,
	shimFirst,
	unshimmed,
} from "./task-cache";
import { inDevShell } from "./test";

const BUILTINS = [
	["check", "Run affected gate checks"],
	["test", "Run affected gate tests"],
	["gate", "Run the complete gate tier"],
	["ci", "Alias for gate"],
	["fix", "Format the repository"],
	["fmt", "Format the repository"],
] as const;

export const runOutput = s.object({
	tasks: s.array(
		s.object({
			name: s.string(),
			kind: s.enum(["builtin", "task", "test", "setup"] as const),
			description: s.nullable(s.string()),
			interactive: s.boolean,
		}),
	),
});

export interface RunIO {
	stdout(text: string): void;
	stderr(text: string): void;
	env: NodeJS.ProcessEnv;
}

/**
 * `env` inside the dev shell `name` of the checkout at `top`, from the capture `quest test` shares, or null when only
 * `nix develop` can enter it: `repo` or the caller opts out of captures, or the shell cannot be captured.
 */
async function capturedShell(
	top: string,
	repo: Manifest["repo"],
	name: string,
	env: NodeJS.ProcessEnv,
	io: RunIO,
): Promise<Record<string, string> | null> {
	if (!repo.shellEnvCache || env.QUEST_NO_SHELL_ENV_CACHE === "1") return null;
	const shell = { nix: requireProgram("nix", env), top, name, env };
	try {
		const drvPath = await cachedDevShell({ ...shell, patterns: shellPatterns(repo), useCache: true });
		const delta = await cachedShellDelta({ ...shell, drvPath });
		return delta && shimFirst(applyShellEnvironmentDelta(unshimmed(env), delta, top), env);
	} catch (error) {
		io.stderr(
			`quest: could not cache ${name}'s shell environment, using nix develop: ${error instanceof Error ? error.message : String(error)}\n`,
		);
		return null;
	}
}

async function shellTask(top: string, manifest: Manifest, task: ManifestTask, args: string[], io: RunIO) {
	/** What the task's Bash gets over `env`: its own variables, and no `CI` under `ci = false`, even a dev shell's. */
	const own = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
		...(task.ci ? env : Object.fromEntries(Object.entries(env).filter(([name]) => name.toUpperCase() !== "CI"))),
		...task.environment,
	});
	const script = ["-eo", "pipefail", "-c", `${task.run}\n`, "quest-run", ...args];
	let env = own(io.env);
	let command: string[];
	if (task.toolchain === "nix" && !inDevShell(io.env, top, { name: task.devShell })) {
		const captured = await capturedShell(top, manifest.repo, task.devShell, io.env, io);
		if (captured !== null) {
			env = own(captured);
			command = [requireProgram("bash", env), ...script];
		} else {
			const assigned = Object.entries(task.environment).map(([name, value]) => `${name}=${value}`);
			const launch = [...(task.ci ? [] : ["-u", "CI"]), ...assigned];
			command = [
				requireProgram("nix", io.env),
				"develop",
				shellInstallable(top, task.devShell),
				"--command",
				...(io.env.MBX_CARGO_SHIM_DIR ? ["sh", "-c", SHIM_FIRST, "sh"] : []),
				...(launch.length === 0 ? [] : ["env", ...launch]),
				"bash",
				...script,
			];
		}
	} else {
		if (task.toolchain === "mise") {
			const problem = miseProblem(workingTree(top), [task.name]);
			if (problem !== null) throw new InputError(problem);
			const { delta } = await miseEnvironment(top, io.env);
			env = own(shimFirst(applyShellEnvironmentDelta(unshimmed(io.env), delta, top), io.env));
		}
		command = [resolveBash(env), ...script];
	}
	const result = spawnSync(command[0]!, command.slice(1), { cwd: top, env, stdio: "inherit" });
	if (result.error) throw result.error;
	if (result.signal !== null) return 128 + (constants.signals[result.signal] ?? 1);
	return result.status ?? 1;
}

function assertSupported(task: ManifestTask): void {
	const platform = nativePlatform();
	if (!task.platforms.includes(platform as (typeof task.platforms)[number]))
		throw new InputError(`${task.name} runs only on ${task.platforms.join(", ")}, not ${platform}`);
}

function nativePlatform(): Platform {
	return `${nativeOs()}/${process.arch === "arm64" ? "aarch64" : "x86_64"}` as Platform;
}

async function runNonInteractive(
	top: string,
	tasks: ManifestTask[],
	args: string[],
	io: RunIO,
	completed: ReadonlySet<string> = new Set(),
): Promise<number> {
	const { test } = await import("./test");
	return test(
		{
			root: top,
			tier: "gate",
			all: true,
			units: undefined,
			taskUnits: new Map(),
			environment: undefined,
			only: tasks.map((task) => task.name),
			allowTasks: tasks.some((task) => task.kind === "task"),
			completed: [...completed],
			runArgs: args,
			skip: [],
			tags: null,
			base: undefined,
			os: undefined,
			arch: undefined,
			platforms: undefined,
			failFast: false,
			phases: true,
			json: false,
			report: undefined,
			cache: args.length === 0,
			localCache: true,
			remoteCache: true,
		},
		{ stdout: io.stdout, stderr: io.stderr, env: io.env, now: Date.now },
	);
}

/** Run a task and its `after` prerequisites in declaration order. */
export async function runTask(top: string, name: string, args: string[], io: RunIO): Promise<number> {
	const manifest = rootManifest(top);
	if (manifest === null) throw new InputError(`no quest.toml at ${top}`);
	const byName = new Map(manifest.tasks.map((task) => [task.name, task]));
	const task = byName.get(name);
	if (task === undefined) throw new InputError(`quest.toml declares no task, test, or setup step named ${name}`);
	const seen = new Set<string>();
	const mark = (current: ManifestTask) => {
		if (seen.has(current.name)) return;
		seen.add(current.name);
		for (const name of current.after) {
			const before = byName.get(name);
			if (before !== undefined) mark(before);
		}
	};
	const visit = async (current: ManifestTask, currentArgs: string[]): Promise<number> => {
		if (seen.has(current.name)) return 0;
		const interactive = current.kind === "task" && current.interactive !== false;
		if (interactive) assertSupported(current);
		const scheduled: ManifestTask[] = [];
		const prepare = async (before: ManifestTask): Promise<number> => {
			if (seen.has(before.name)) return 0;
			if (before.kind === "task" && before.interactive !== false) return visit(before, []);
			for (const prerequisite of before.after) {
				const nested = byName.get(prerequisite);
				if (nested === undefined) throw new InputError(`quest.toml declares no task named ${prerequisite}`);
				const code = await prepare(nested);
				if (code !== 0) return code;
			}
			return 0;
		};
		for (const prerequisite of current.after) {
			const before = byName.get(prerequisite);
			if (before === undefined) throw new InputError(`quest.toml declares no task named ${prerequisite}`);
			const code = await prepare(before);
			if (code !== 0) return code;
		}
		if (!interactive) {
			const code = await runNonInteractive(top, [current], currentArgs, io, seen);
			if (code === 0) mark(current);
			return code;
		}
		const collect = async (before: ManifestTask): Promise<void> => {
			if (seen.has(before.name) || scheduled.some((task) => task.name === before.name)) return;
			if (before.kind === "task" && before.interactive !== false) return;
			for (const prerequisite of before.after) {
				const nested = byName.get(prerequisite);
				if (nested !== undefined) await collect(nested);
			}
			scheduled.push(before);
		};
		for (const prerequisite of current.after) {
			const before = byName.get(prerequisite);
			if (before !== undefined) await collect(before);
		}
		if (scheduled.length > 0) {
			const code = await runNonInteractive(top, scheduled, [], io, seen);
			if (code !== 0) return code;
			for (const before of scheduled) mark(before);
		}
		mark(current);
		return shellTask(top, manifest, current, currentArgs, io);
	};
	return visit(task, args);
}

function listTasks(top: string): Infer<typeof runOutput> {
	const manifest = rootManifest(top);
	const declared = manifest?.tasks ?? [];
	const tasks = [
		...BUILTINS.filter(([name]) => !declared.some((task) => task.kind === "task" && task.name === name)).map(
			([name, description]) => ({
				name,
				kind: "builtin" as const,
				description,
				interactive: false,
			}),
		),
		...declared.map((task) => ({
			name: task.name,
			kind: task.kind,
			description: task.description ?? null,
			interactive: task.interactive ?? false,
		})),
	];
	return { tasks };
}

/** List or execute a named task. */
export async function run(
	top: string,
	name: string | undefined,
	args: string[],
	io: RunIO,
): Promise<Infer<typeof runOutput> | number> {
	try {
		top = git(top, ["rev-parse", "--show-toplevel"]);
	} catch {
		// Tests and ad-hoc task roots need not be Git checkouts.
	}
	if (name === undefined) return listTasks(top);
	const declared = rootManifest(top)?.tasks.find((task) => task.name === name);
	if (declared?.kind === "task") return runTask(top, name, args, io);
	if (name === "fix" || name === "fmt") return fmt(top, args, io.env);
	if (["check", "test", "gate", "ci"].includes(name)) {
		const { test } = await import("./test");
		const tags = name === "check" ? ["check"] : name === "test" ? ["test"] : null;
		const manifest = rootManifest(top);
		const hasNativeCi = manifest?.tasks.some(
			(task) =>
				task.kind === "test" &&
				(task.tier === "pr" || task.tier === "gate") &&
				task.platforms.includes(nativePlatform()) &&
				(tags === null || tags.some((tag) => task.tags.includes(tag))),
		);
		// Native Windows tasks stand in for the Nix gate, whose tests cannot run there.
		const windowsNightly = process.platform === "win32" && !hasNativeCi;
		let all = false;
		let base: string | undefined;
		let failFast = false;
		let phases = true;
		let cache = true;
		let localCache = true;
		let remoteCache = true;
		for (let index = 0; index < args.length; index++) {
			const arg = args[index]!;
			if (arg === "--all") all = true;
			else if (arg === "--fail-fast") failFast = true;
			else if (arg === "--no-phases") phases = false;
			else if (arg === "--no-cache") cache = false;
			else if (arg === "--no-local-cache") localCache = false;
			else if (arg === "--no-remote-cache") remoteCache = false;
			else if (arg === "--base" && args[index + 1] !== undefined) base = args[++index];
			else if (arg.startsWith("--base=")) base = arg.slice("--base=".length);
			else if (arg !== "--") throw new InputError(`unknown quest run gate option ${arg}`);
		}
		return test(
			{
				root: top,
				tier: windowsNightly ? "nightly" : "gate",
				all,
				units: undefined,
				taskUnits: new Map(),
				environment: undefined,
				only: null,
				skip: [],
				tags,
				base,
				os: undefined,
				arch: undefined,
				platforms: undefined,
				failFast,
				phases,
				json: false,
				report: undefined,
				cache,
				localCache,
				remoteCache,
			},
			{ stdout: io.stdout, stderr: io.stderr, env: io.env, now: Date.now },
		);
	}
	if (declared !== undefined) return runTask(top, name, args, io);
	throw new InputError(`unknown task ${name}; run quest run to list available tasks`);
}
