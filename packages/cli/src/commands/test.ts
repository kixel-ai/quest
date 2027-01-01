// `quest test`: the CI tests quest.toml declares that a change affects.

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
import { InvalidArgumentError, Option } from "commander";
import { type Cli, DOCS, JsonOption, UsageError } from "./cli";

/** Add `--unit`'s `<name>` or `<task>:<name>` to `previous`, by task, a bare name under null. */
function unitOption(value: string, previous: Map<string | null, Set<string>> = new Map()) {
	const colon = value.indexOf(":");
	const [task, unit] = colon < 0 ? [null, value] : [value.slice(0, colon), value.slice(colon + 1)];
	if (task === "" || unit === "") throw new InvalidArgumentError("expected <name> or <task>:<name>");
	return previous.set(task, (previous.get(task) ?? new Set()).add(unit));
}

/** Add `--env`'s `<task>:<NAME>=<VALUE>` to `previous`, by task and name. Its errors never print the value. */
function envOption(value: string, previous: Map<string, Map<string, string>> = new Map()) {
	const [, task, name, text] = /^([A-Za-z0-9][\w-]*):([A-Za-z_]\w*)=(.*)$/s.exec(value) ?? [];
	if (task === undefined) throw new UsageError("--env expects <task>:<NAME>=<VALUE>");
	const scoped = previous.get(task) ?? new Map<string, string>();
	if (scoped.has(name!)) throw new UsageError(`--env sets ${task}:${name} twice`);
	return previous.set(task, scoped.set(name!, text!));
}

/** Register `quest test`. */
export function registerTest(cli: Cli): void {
	const { out, program, root, settle } = cli;
	program
		.command("test")
		.summary("Run the CI tests quest.toml declares that a change affects")
		.description(
			"Run the tests quest.toml declares for a tier, and the setup steps they run after, each through " +
				"quest gate. By default it picks the tests affected by the working tree's diff, untracked files " +
				"included, from the merge base of HEAD and --base, else the base quest changed --offline picks. A tier includes those before it, except that weekly runs alone.\n\n" +
				"A cached test takes the pass recorded for the same inputs instead of running. Each task gets " +
				"QUEST_TIER, QUEST_PLATFORM, QUEST_BASE (only with a diff), QUEST_WORKERS, and, for a workspace task, QUEST_UNITS with " +
				"QUEST_CARGO_PACKAGES or QUEST_BUN_FILTERS, which its command must honor.\n\n" +
				"--json prints {include: [{task, os, arch, platform, primary, scoped, tier, tags, after, toolchain, capabilities, caches, outputs}]} for a CI " +
				"runner's matrix, whose fields `quest schema test` prints. --explain-key prints <unit> <part> <hash> lines to diff between hosts, and " +
				"<unit> uncached <reason> for each reason a task is not cached. Exits 1 when a task fails or writes " +
				"a malformed report, and 2 for invalid arguments.\n\n" +
				`${DOCS}/ci.md\n` +
				`${DOCS}/caching.md`,
		)
		.addOption(new Option("--tier <tier>", "The tier to run").choices(TASK_TIERS).default("pr"))
		.addOption(new Option("--all", "Run every test of the tier, whatever changed").conflicts("base"))
		.addOption(
			new Option(
				"--unit <name>",
				"Run exactly this crate or package instead of diffing; <task>:<name> narrows that task alone (repeatable)",
			)
				.argParser(unitOption)
				.conflicts(["json", "unitsEmpty"]),
		)
		.addOption(
			new Option("--units-empty", "Select no workspace units and run nothing").conflicts(["all", "base", "json"]),
		)
		.option(
			"--only <task>",
			"Run this test or setup step whatever its tier or the change, which still picks a workspace task's units (repeatable)",
			(value: string, previous: string[]) => [...previous, value],
			[],
		)
		.option(
			"--skip <task>",
			"Leave out this test or setup step, which no other picked task may run after (repeatable)",
			(value: string, previous: string[]) => [...previous, value],
			[],
		)
		.addOption(
			new Option("--env <task:NAME=VALUE>", "Set this variable in one task's process and cache key alone (repeatable)")
				.argParser(envOption)
				.conflicts("json"),
		)
		.option(
			"--tag <tag>",
			"Keep only the picked tests carrying this tag, or any other --tag given (repeatable)",
			(value: string, previous: string[]) => [...previous, value],
			[],
		)
		.option("--base <ref>", "Diff against the merge base of HEAD and this ref")
		.option(
			"--os <os>",
			`Pick tasks for ${HOST.join(", ")} on any --arch (repeatable; default: this host's). Only --json accepts other hosts' platforms`,
			(value: string, previous: Host[]) => {
				if (!HOST.includes(value as Host)) throw new InvalidArgumentError(`expected one of ${HOST.join(", ")}`);
				return [...previous, value as Host];
			},
			[],
		)
		.option(
			"--arch <arch>",
			`Pick tasks for ${TASK_ARCHES.join(", ")} on any --os (repeatable)`,
			(value: string, previous: TaskArch[]) => {
				if (!TASK_ARCHES.includes(value as TaskArch))
					throw new InvalidArgumentError(`expected one of ${TASK_ARCHES.join(", ")}`);
				return [...previous, value as TaskArch];
			},
			[],
		)
		.addOption(
			new Option(
				"--platform <os/arch>",
				`Pick tasks for ${TASK_PLATFORMS.join(", ")} (repeatable). A run accepts this host's, or linux/armv7 on arm64 Linux that executes it`,
			)
				.argParser((value: string, previous: Platform[] | undefined) => {
					if (!TASK_PLATFORMS.includes(value as Platform))
						throw new InvalidArgumentError(`expected one of ${TASK_PLATFORMS.join(", ")}`);
					return [...(previous ?? []), value as Platform];
				})
				.conflicts(["os", "arch"]),
		)
		.option("--fail-fast", "Stop every running task once one fails")
		.option("--no-phases", "On a pr or gate run, start main-phase tasks without waiting for the fast phase")
		.addOption(
			new JsonOption(
				async () => (await import("../ci/test-exec")).testOutput,
				"Print the picked tasks as one JSON object instead of running them",
			),
		)
		.addOption(
			new Option(
				"--explain-key <task>",
				"Print a hash of each part of this task's cache key instead of running it",
			).conflicts(["json", "only", "skip", "tag", "unitsEmpty", "report", "cache"]),
		)
		.option("--report <dir>", "Copy each task's JUnit XML and metrics into <dir>/<task>/")
		.option("--no-cache", "Run every task, taking and recording no cached pass")
		.option("--no-remote-cache", "Use only this user's disk cache")
		.option("--no-local-cache", "Use only remote cache reads")
		.action(
			async (options: {
				tier: TaskTier;
				all?: boolean;
				unit?: Map<string | null, Set<string>>;
				unitsEmpty?: boolean;
				only: string[];
				skip: string[];
				env?: Map<string, Map<string, string>>;
				tag: string[];
				base?: string;
				os: Host[];
				arch: TaskArch[];
				platform?: Platform[];
				failFast?: boolean;
				phases: boolean;
				json?: boolean;
				explainKey?: string;
				report?: string;
				cache: boolean;
				localCache: boolean;
				remoteCache: boolean;
			}) => {
				const { test: runTests } = await import("../ci/test-exec");

				const { unit, unitsEmpty } = options;
				const units = unitsEmpty ? new Set<string>() : unit?.get(null);
				const taskUnits = new Map([...(unit ?? [])].flatMap(([task, names]) => (task === null ? [] : [[task, names]])));
				if (unit?.has(null)) {
					// Only a bare name replaces the whole run's selection.
					if (taskUnits.size > 0)
						throw new UsageError("--unit <name> cannot be used with --unit <task>:<name>; give each its task");
					for (const flag of ["all", "base"] as const)
						if (options[flag] !== undefined)
							throw new UsageError(`--unit <name> cannot be used with --${flag}; --unit <task>:<name> can`);
				}
				settle(
					runTests(
						{
							root: root(),
							tier: options.tier,
							all: options.all ?? false,
							units,
							taskUnits,
							environment: options.env,
							only: options.only.length === 0 ? null : options.only,
							skip: options.skip,
							tags: options.tag.length === 0 ? null : [...new Set(options.tag)],
							base: options.base,
							os: options.os.length === 0 ? undefined : options.os,
							arch: options.arch.length === 0 ? undefined : options.arch,
							platforms: options.platform,
							failFast: options.failFast ?? false,
							phases: options.phases,
							json: options.json ?? false,
							explainKey: options.explainKey,
							report: options.report,
							cache: options.cache,
							localCache: options.localCache,
							remoteCache: options.remoteCache,
						},
						{ stdout: out.stdout, stderr: out.stderr, env: process.env, now: Date.now },
					),
					(code) => code,
				);
			},
		);
}
