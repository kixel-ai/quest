// `quest test`: the tasks a repository's quest.toml declares, picked for a tier and a change, each through
// `quest gate` and, for a Nix task, in the repository's dev shell, with every task whose `after` tasks passed
// running at once, and a task whose inputs this host already saw pass taking that pass instead of running.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { HOST, type Host } from "@kixel-ai/quest-core/doc";
import { InputError } from "@kixel-ai/quest-core/forge";
import { commitReader } from "@kixel-ai/quest-core/manifest-parse";
import { handedOver, planTasks } from "@kixel-ai/quest-core/manifest-plan";
import {
	MANIFEST_FILE,
	type ManifestTask,
	type Platform,
	platformParts,
	possibleAfter,
	TASK_ARCHES,
	TASK_PLATFORMS,
	TASK_TIERS,
	type TaskArch,
	type TaskTier,
	TOOLCHAINS,
} from "@kixel-ai/quest-core/manifest-types";
import { variableProblem } from "@kixel-ai/quest-core/manifest-validate";
import { type Infer, s } from "@kixel-ai/quest-protocol/schema";
import type { TaskResult } from "@kixel-ai/quest-protocol/task-cache";
import { git } from "../sys/git";
import { type Canceller, canceller, follow, interrupts, requested } from "../sys/interrupt";
import { requireProgram } from "../sys/program";
import { CANCEL_GRACE } from "../sys/supervise";
import { gateContext } from "../telemetry/host-runs";
import { hostMetricsConsent } from "../telemetry/telemetry-config";
import { changes, resolveBase } from "./changed";
import type { gate } from "./gate";
import { nativeOs, parseRoot, readManifest, toolchainProblem, workingTree } from "./manifest";
import { type CargoCrate, cargoIncludePaths, type TreeFile, taskCache } from "./task-cache";
import { planBatch, runBatch } from "./test-batch";
import { lookupPasses } from "./test-hits";
import { cacheKey, taskKey, testKeys } from "./test-keys";
import { cachePolicy, schedulePlan, taskPlan, type Unit, unitPlan } from "./test-plan";
import { declared, reportDir, writeReports } from "./test-reports";
import { commands, discoverTools, discoverWorkspaces } from "./test-runtime";
import {
	abort,
	admit,
	ask,
	type Batch,
	canBackfill,
	demote,
	enqueue,
	nextJob,
	type Outcome,
	finish as recordOutcome,
	release,
	scheduler,
} from "./test-scheduler";
import { batchReports, summarize } from "./test-summary";
import { explicitWorkers } from "./workers";

/** Whether anything under `top` matches `output`, a path pattern. */
const present = (top: string, output: string) =>
	!/[*?]/.test(output)
		? existsSync(join(top, output))
		: new Bun.Glob(output.replace(/\/$/, "")).scanSync({ cwd: top, dot: true, onlyFiles: false }).next().done !== true;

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

/** Read the base and the working tree once. Matrix requests stop before shell or workspace discovery. */
function selectionFor(options: TestOptions, io: TestIO) {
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
		return null;
	}

	return { targets, top, manifest, selection, base, changed };
}
/** Run, or with `json` or `explainKey` print about, the tasks `options` picks, returning the exit status. */
export async function test(options: TestOptions, io: TestIO): Promise<number> {
	const explained = options.explainKey;
	if (!options.json && explained === undefined && io.env.QUEST_GATE_LEASE && io.env.QUEST_GATE_COMMAND === "just")
		io.stderr(
			"quest test: `quest gate just` queues before cache lookups. If this recipe only runs `quest test`, run it directly because Quest already gates each task.\n",
		);
	if (explained !== undefined) options = { ...options, only: [explained] };

	const selected = selectionFor(options, io);
	if (selected === null) return 0;
	const { targets, top, manifest, selection, base, changed } = selected;
	const target = targets[0]!;
	const pick = { ...selection, platform: target };

	const picked = taskPlan(manifest, pick, options);
	if (picked === null) {
		io.stderr("quest: no unit to run\n");
		return 0;
	}
	const { tasks } = picked;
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
	const requireOutputs = (kept: ReadonlySet<string>, producers: (task: ManifestTask) => ReadonlySet<string>) => {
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
	// Fail before dev-shell capture or Cargo metadata when a producer on another platform must hand over an output.
	requireOutputs(picked.kept, (task) => new Set(task.after));

	const policy = cachePolicy(options, manifest, target, tasks);
	const { caching, local, shares, fingerprint } = policy;
	const tools = await discoverTools(top, manifest, tasks, policy, options, io);
	const workspaces = discoverWorkspaces(top, tasks, tools, policy, base, changed);
	const { listed, js } = workspaces;
	const plan = unitPlan(manifest, pick, options, picked, workspaces);
	const { units, taskProducers } = plan;
	for (const message of plan.messages) io.stderr(message);
	requireOutputs(plan.kept, (task) => taskProducers.get(task.name)!);
	if (units.length === 0) {
		if (nightly) throw new Error("Empty nightly suite");
		io.stderr("quest: no unit to run\n");
		return 0;
	}
	// Each package ID goes to Cargo as one word of QUEST_CARGO_PACKAGES.
	for (const unit of units)
		if (unit.task.workspace === "cargo" && /\s/.test((unit.member as CargoCrate).id))
			throw new Error(
				`crate ${unit.member!.name}'s package ID holds whitespace, which QUEST_CARGO_PACKAGES cannot pass: ${(unit.member as CargoCrate).id}`,
			);

	const cache = caching && local && explained === undefined ? taskCache(io.env) : null;
	using _cacheLifetime = cache === null ? null : { [Symbol.dispose]: () => cache.close?.() };

	const keys = caching ? testKeys(top, manifest, target, plan, fingerprint, tools, workspaces, io, explained) : null;
	if (explained !== undefined) return 0;
	const { hits, remoteCache } = await lookupPasses(top, manifest, policy, cache, keys?.cached ?? [], io);

	const graph = schedulePlan(options, plan, hits);
	const { keyed, omitSetup, scheduled } = graph;
	// Each unit's environment: the caller's, or for a keyed unit only the variables its digest names or that carry
	// no result, so a flag such as RUSTFLAGS never reaches a task whose pass is replayed without it.
	const quest: NodeJS.ProcessEnv = { QUEST_TIER: options.tier, QUEST_PLATFORM: target };
	// The gate reads only a task's own environment, where `ci = false` or a key may leave out what names the context.
	quest.QUEST_GATE_CONTEXT = gateContext(io.env);
	if (base !== null) quest.QUEST_BASE = base;

	const launch = commands(top, tools, units, keyed, omitSetup, quest, attributed);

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

	let state = scheduler(options.failFast);
	const signals = new Map<Batch, Canceller>();
	/** Settles once a batch that asked for room has it or gives up, when the next heavy one may ask. */
	const turns = new Map<Batch, ReturnType<typeof Promise.withResolvers<void>>>();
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
	const cancel = interrupts();
	let failFastKill: ReturnType<typeof setTimeout> | undefined;
	/** Pass a first signal on to each task's command, and stop everything it started on a second. */
	const signalAll = (signal: NodeJS.Signals | symbol) => {
		for (const each of signals.values()) {
			if (each.signal.aborted) each.force();
			else each.stop(signal);
		}
	};
	const unfollow = follow(
		cancel,
		() => {
			state = abort(state);
			signalAll(requested(cancel.signal));
		},
		() => signalAll(requested(cancel.signal)),
	);
	try {
		await new Promise<void>((done, fail) => {
			const schedule = () => {
				for (const unit of scheduled) {
					const job = nextJob(state, graph, unit);
					if (!job) continue;
					if (job.kind === "skip") {
						state = recordOutcome(state, unit, "skipped");
						io.stderr(`quest: ${unit.name} skipped, since ${job.blocker.task.name} did not pass\n`);
					} else if (job.kind === "omit") {
						state = recordOutcome(state, unit, "passed");
					} else {
						if (unit.task.workspace !== null && !clearReports(unit)) continue;
						const misses: Unit[] = [];
						for (const each of job.units) {
							const hit = hits.get(each);
							if (hit === undefined) misses.push(each);
							else replay(each, hit);
						}
						if (misses.length > 0) start(misses);
					}
				}
				request();
				if (state.active.size === 0) done();
			};
			const finish = (unit: Unit, outcome: Outcome, line: string) => {
				const previous = state;
				state = recordOutcome(state, unit, outcome);
				io.stderr(`quest: ${unit.name} ${outcome}${line}\n`);
				if (!previous.stopping && state.stopping) {
					for (const queued of previous.ready) {
						signals.delete(queued);
						for (const each of queued.units) results.set(each, "0.0s");
					}
					signalAll(Symbol("fail-fast"));
					failFastKill = setTimeout(() => signalAll("SIGTERM"), options.grace ?? CANCEL_GRACE);
				}
			};
			const removeReports = (task: ManifestTask) => {
				for (const { path } of declared(task)) rmSync(join(top, path), { force: true });
			};
			/**
			 * Remove a workspace task's declared reports before any of its units replays or runs, so they hold only
			 * the batch that runs, never an earlier run's, failing its units when it cannot.
			 */
			const clearReports = (unit: Unit): boolean => {
				try {
					removeReports(unit.task);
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
					writeReports(destination, hit.result.reports);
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
				state = recordOutcome(state, unit, "passed");
				results.set(unit, "hit");
				io.stderr(`quest: ${unit.name} passed, cached (hit)\n`);
			};
			/** Queue `units`, one task's, to run as one process: a whole task, or a workspace task's misses. */
			const start = (units: Unit[]) => {
				const first = units[0]!;
				const { task } = first;
				if (task.workspace === null)
					try {
						removeReports(task);
					} catch (error) {
						finish(first, "failed", `: cannot remove an earlier report: ${(error as Error).message}`);
						return;
					}

				const batch = planBatch(units, listed);
				signals.set(batch, canceller());
				state = enqueue(state, batch);
			};
			let requesting = false;
			const request = () => {
				if (requesting) return;
				requesting = true;
				try {
					for (let next = ask(state); next !== state; next = ask(state)) {
						const queued = next.waiting.find((batch) => !state.waiting.includes(batch))!;
						state = next;
						turns.set(queued, Promise.withResolvers());
						run(queued).catch(fail);
					}
				} finally {
					requesting = false;
				}
			};
			const onHeavy = (queued: Batch): Promise<void> | undefined => {
				const index = state.waiting.indexOf(queued);
				const ahead =
					index >= 0
						? state.waiting
								.slice(0, index)
								.filter((batch) => !canBackfill(state, batch))
								.at(-1)
						: undefined;
				const next = demote(state, queued);
				if (next !== state) {
					state = next;
					// When demoted asynchronously after request() has returned, schedule request() on a microtask
					// so an unblocked heavy batch finishes its synchronous ledger enqueue before the next light batch asks.
					if (!requesting) queueMicrotask(request);
				}
				return ahead && turns.get(ahead)?.promise;
			};
			const asked = (queued: Batch) => {
				turns.get(queued)?.resolve();
				turns.delete(queued);
			};
			/** Gate `queued` in this process, then record how it ended. */
			const run = async (queued: Batch): Promise<void> => {
				const { units: batch, task } = queued;

				const first = batch[0]!;
				const { code, started, label, prefix, tail } = await runBatch(
					top,
					io,
					launch,
					queued,
					signals.get(queued)!,
					workers,
					() => onHeavy(queued),
					() => {
						asked(queued);
						state = admit(state, queued);
						return state;
					},
					request,
				);
				signals.delete(queued);
				state = release(state, queued);
				asked(queued);
				if (started === undefined) request();
				const seconds = started === undefined ? 0 : (io.now() - started) / 1000;
				for (const unit of batch) results.set(unit, `${seconds.toFixed(1)}s`);
				const status = code === 0 ? null : `exit ${code}`;

				const { problems, malformed, reports } = batchReports(top, report, batch, js, status);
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
							files = keys!.current();
						} catch (error) {
							files = `its inputs could not be read again: ${(error as Error).message}`;
						}
					const recheck = (unit: Unit, files: TreeFile[]): string | null => {
						try {
							return keys!.changedSince(unit, files);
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
					const outcome = state.stopping && status !== null ? "cancelled" : "failed";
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

	return summarize(io, target, nightly, cancel.signal, tasks, graph, {
		results,
		refused,
		gateFailed,
		failureTails,
		outcomes: state.outcomes,
	});
}
