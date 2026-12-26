// `quest gate`, `quest admit`, `quest test`, and the other commands CI and local checks run.

import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { HOST, type Host } from "@kixel-ai/quest-core/doc";
import {
	type Platform,
	TASK_ARCHES,
	TASK_PLATFORMS,
	TASK_TIERS,
	type TaskArch,
	type TaskTier,
} from "@kixel-ai/quest-core/manifest";
import { GATE_OPTIONS, gateBoundary, questCommand } from "@kixel-ai/quest-core/wrappers";
import { CI_STATUSES, type CiStatus } from "@kixel-ai/quest-protocol/ci";
import { InvalidArgumentError, Option } from "commander";
import { admission, processAdmission } from "../ci/admission";
import { push as cachePush, realNix } from "../ci/cache-push";
import { type CacheOptions, serveCache } from "../ci/cache-serve";
import { changes, mergeBase, resolveBase } from "../ci/changed";
import { ciPost } from "../ci/ci-post";
import { fmt } from "../ci/fmt";
import { gate } from "../ci/gate";
import { hostProbe, hostProbeOutput } from "../ci/probe";
import { rootManifest, test as runTests, testOutput } from "../ci/test";
import { fleet, rankWork } from "../pr/fleet";
import { git } from "../sys/git";
import { cancelled, interrupts } from "../sys/interrupt";
import { SERVER_URL } from "../telemetry/query";
import { INGEST_TOKEN } from "../telemetry/tokens";
import { gateTimeout, nonEmpty, positiveInteger } from "./arguments";
import { type Cli, DOCS, JsonOption, UsageError } from "./cli";

/** How each of `quest gate`'s options reads its value. */
const GATE_PARSERS: Record<keyof typeof GATE_OPTIONS, (value: string) => unknown> = {
	timeout: gateTimeout,
	tail: positiveInteger("tail"),
};

/** Register `quest gate`. */
export function registerGate(cli: Cli): void {
	const { argv, outputs, printJson, program, settle } = cli;
	outputs.set("gate status", hostProbeOutput);
	const registered = program
		.command("gate")
		.summary("Run a CPU-heavy command once this host has room")
		.description(
			"Run a CPU-heavy command once this host has a free slot, enough available memory, and no CPU saturation, passing through " +
				"its streams and exit status, then stop everything it left running. The host's CPUs and memory set " +
				"the slots and the memory floor, with nothing to configure. Gate by CPU, not run time: leave model " +
				"calls such as quest review, servers, and formatters out. A nested gate runs at once.\n\n" +
				"`quest gate status` prints what `quest admit --probe` does. `quest gate -- status` runs an " +
				"executable named status.\n\n" +
				"Over SSH, gate the remote command last on its own non-pty connection: `ssh -S none host 'cd <dir> " +
				"&& exec quest gate <command>'`, without exec in cmd.exe or PowerShell.\n\n" +
				"QUEST_GATE_PRIORITY=1 puts a check that lands PRs past the queue, waiting only for memory.\n\n" +
				"Exits with the command's status, 124 at the deadline, or 128 plus the signal's number once " +
				"cancelled.\n\n" +
				`${DOCS}/gate.md`,
		)
		.argument("<command>", "Executable to run, or status")
		.argument("[args...]", "Arguments forwarded verbatim")
		.action((command: string, args: string[], options: { timeout?: number; tail?: number }) => {
			if (gateBoundary(questCommand(argv), 1) === null) {
				if (args.length || Object.keys(options).length)
					throw new UsageError("gate status takes no arguments; it prints what quest admit --probe does");
				settle(hostProbe(process.env), (probe) => printJson(hostProbeOutput, probe));
				return;
			}
			settle(gate([command, ...args], options), (code) => code);
		});
	for (const [name, { value, description }] of Object.entries(GATE_OPTIONS))
		registered.option(`--${name} <${value}>`, description, GATE_PARSERS[name as keyof typeof GATE_OPTIONS]);
}

/** Register `quest admit`. */
export function registerAdmit(cli: Cli): void {
	const { outputs, printJson, program, settle, warn } = cli;
	outputs.set("admit --probe", hostProbeOutput);
	outputs.set("admit --rank", fleet);
	program
		.command("admit")
		.summary("Wait for room on this host to dispatch one subagent")
		.description(
			"Wait for CPU pressure to ease, a free gate slot and memory for one more agent, then claim " +
				"that room for 5 minutes, about as long as an agent takes to start its first build. Each success " +
				"admits one dispatch. Waits without a deadline, naming on stderr what holds it.\n\n" +
				"--probe claims nothing and always exits 0 with a JSON snapshot of the host's platform, capacity, " +
				"provider quota, and reviewer readiness, whose ready and reason say whether an agent fits.\n\n" +
				"--rank reads {hosts, work} as JSON and prints {ranked, excluded} as quest next --hosts does. " +
				"Use --probe for each host and a dispatch from quest next --json for work.\n\n" +
				"Exits 0 once admitted, 3 when --try finds the host busy, 2 for invalid arguments, 128 plus the " +
				"signal's number once cancelled, and 1 for other failures.\n\n" +
				`${DOCS}/gate.md#admit-agents`,
		)
		.option("--try", "Exit 3 when busy instead of waiting")
		.addOption(new Option("--probe", "Print host capacity as JSON without claiming room").conflicts("try"))
		.addOption(
			new Option("--rank <file>", "Rank hosts for one dispatch from this JSON (- for stdin)")
				.argParser(nonEmpty)
				.conflicts(["try", "probe"]),
		)
		.action((options: { try?: boolean; probe?: boolean; rank?: string }) => {
			if (options.rank !== undefined) {
				printJson(fleet, rankWork(readFileSync(options.rank === "-" ? 0 : options.rank, "utf8")));
				return;
			}
			if (options.probe) {
				settle(hostProbe(process.env), (probe) => printJson(hostProbeOutput, probe));
				return;
			}
			const deps = processAdmission(process.env, warn);
			const cancel = interrupts();
			settle(
				admission
					.admit(deps, cancel.signal, { tryOnly: options.try })
					.then(
						(admitted) => (admitted ? 0 : 3),
						(error: unknown) => {
							if (cancel.signal.aborted) return cancelled(cancel.signal);
							throw error;
						},
					)
					.finally(cancel.close),
				(code) => code,
			);
		});
}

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
		.addOption(new JsonOption(testOutput, "Print the picked tasks as one JSON object instead of running them"))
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
			(options: {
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

/** Register `quest changed`. */
export function registerChanged(cli: Cli): void {
	const { out, print, program, root, warn } = cli;
	program
		.command("changed")
		.summary("Print the paths a change touches, or its base")
		.description(
			"Print each path changed since the merge base of HEAD and a base ref, sorted, one per line from the " +
				"repository's root: the working tree's diff, both sides of a rename, and untracked files Git does " +
				"not ignore. The base and count go to stderr.\n\n" +
				"The base is the first of: [base]; $QUEST_LAND_BASE; origin/$GITHUB_BASE_REF; the base of the open " +
				"PR gh finds for this branch, or for the one it tracks; the upstream, when it is a main, stable, or " +
				"release branch; origin's [repo] merge branch in quest.toml, else origin/main. An empty value counts " +
				"as none. quest test uses the same order without the PR.\n\n" +
				"Exits 1 when HEAD and the base share no merge base.\n\n" +
				`${DOCS}/ci.md#changed-paths`,
		)
		.argument("[base]", "The ref to diff against")
		.addOption(new Option("--base", "Print only the base ref, resolved or not").conflicts(["mergeBase", "null"]))
		.addOption(new Option("--merge-base", "Print only the merge base's commit SHA").conflicts(["base", "null"]))
		.option("-z, --null", "End each path with NUL instead of a newline, for paths that hold one")
		.option("--offline", "Skip the open PR lookup")
		.action(
			(
				explicit: string | undefined,
				options: { base?: boolean; mergeBase?: boolean; null?: boolean; offline?: boolean },
			) => {
				const top = git(root(), ["rev-parse", "--show-toplevel"]);
				const ref = resolveBase(top, explicit, process.env, {
					merge: () => rootManifest(top)?.repo.merge ?? "main",
					lookupPr: !options.offline,
					warn,
				});
				if (options.base) return print(ref);
				if (options.mergeBase) return print(mergeBase(top, ref));
				const { base, changed } = changes(top, ref);
				warn(`base ${ref} (${base.slice(0, 12)}), ${changed.length} changed paths`);
				const end = options.null ? "\0" : "\n";
				out.stdout(changed.map((path) => `${path}${end}`).join(""));
			},
		);
}

/** Register `quest fmt`. */
export function registerFmt(cli: Cli): void {
	const { outcome, program, root } = cli;
	program
		.command("fmt")
		.summary("Format the repository in its dev shell (its help: quest help fmt)")
		.description(
			"Format the repository with its dev shell's treefmt, or the run script of quest.toml's [fmt] table. " +
				"Every argument after fmt goes to the formatter, --help and --root included, so Quest's own --root " +
				"goes before fmt. Exits with the formatter's status.\n\n" +
				`${DOCS}/nix.md`,
		)
		.argument("[args...]", "Arguments for treefmt, or the [fmt] script")
		.action((args: string[]) => {
			outcome.code = fmt(root(), args, process.env);
		});
}

/** Register `quest cache`. */
export function registerCache(cli: Cli): void {
	const { out, print, program, root, settle, warn } = cli;
	const cache = program.command("cache").summary("Serve task results or publish to Kixel Quest's Nix binary cache");
	cache
		.command("serve")
		.summary("Serve quest test passes over HTTP on loopback or a tailnet")
		.description(
			"Serve task results on a loopback or Tailscale IP, printing the URL for clients' " +
				"QUEST_TASK_CACHE_URL. Each token file holds one base64url token; uploads need the write token, " +
				"private reads either one, and an address outside loopback both files. SIGINT, SIGTERM, and SIGHUP " +
				"drain uploads before exit.\n\n" +
				`${DOCS}/caching.md`,
		)
		.option("--listen <host:port>", "HTTP address, port 0 picks a free port", "127.0.0.1:0")
		.option("--dir <dir>", "Dedicated pass directory (default: $XDG_CACHE_HOME/quest/served-tasks)", nonEmpty)
		.option(
			"--max-bytes <bytes>",
			"Pass size budget, least recently used evicted first",
			positiveInteger("max-bytes"),
			256 * 1024 * 1024,
		)
		.option("--read-token-file <path>", "Read-only token for QUEST_TASK_CACHE_URL_TOKEN", nonEmpty)
		.option("--write-token-file <path>", "Read-write token for QUEST_TASK_CACHE_URL_WRITE_TOKEN", nonEmpty)
		.action((options: CacheOptions) => {
			settle(serveCache(options, print, warn), () => undefined);
		});
	cache
		.command("push")
		.summary("Publish quest.toml's [repo] cache outputs, or the store paths given, to nix.kixel.quest")
		.argument("[paths...]", "Store paths the job already built and keeps rooted, published instead of [repo] cache")
		.description(
			"Build the flake outputs quest.toml's [repo] cache lists for this system, or take store paths the " +
				"job already built, and publish what nix.kixel.quest lacks of their closures. Run it in the " +
				"repository's .github/workflows/nix-cache.yml with id-token: write; Kixel Quest picks the cache from " +
				"the job's OIDC token.\n\n" +
				"Prints each output store path to stdout, one per line, including those the cache already held; " +
				"progress goes to stderr.\n\n" +
				`${DOCS}/caching.md#publish-to-the-nix-cache`,
		)
		.action((paths: string[]) => {
			settle(
				cachePush(
					root(),
					{
						env: process.env,
						stderr: out.stderr,
						fetch: (url, init) => fetch(url, init),
						sleep: async (ms, signal) => void (await sleep(ms, undefined, { signal })),
						now: Date.now,
						nix: realNix,
					},
					paths,
				),
				(roots) => {
					for (const path of roots) print(path);
				},
			);
		});
}

/** Register `quest ci`. */
export function registerCi(cli: Cli): void {
	const { out, program, settle } = cli;
	const ci = program.command("ci").summary("Report CI runs to the visibility server");
	ci.command("post")
		.summary("Post this GitHub Actions job's status, stages, and benchmark points")
		.description(
			`Post this GitHub Actions job to the server ${SERVER_URL} names, with the benchmark ` +
				"points in --report and the stages in --stages. A post replaces an earlier one of the same --job in " +
				"the run attempt.\n\n" +
				`Authenticates with the host's ingest token in ${INGEST_TOKEN} or ingest.json, else with the job's ` +
				"OIDC token, which needs id-token: write. Exits 1 when a report cannot be read or the server refuses " +
				"a post.\n\n" +
				`${DOCS}/github-actions.md#post-ci-results`,
		)
		.option("--report <dir>", "The directory quest test --report wrote")
		.option("--stages <path>", "Measured stages as JSON, JSON Lines or TSV with a header")
		.addOption(new Option("--status <status>", "How the job ended").choices(CI_STATUSES).makeOptionMandatory())
		.requiredOption("--started-at <time>", "When the job started, as an ISO 8601 time")
		.option("--ended-at <time>", "When the job ended, as an ISO 8601 time, for a later job posting it; default now")
		.requiredOption("--job <name>", "The job's name, unique within its run attempt, such as windows-X64")
		.action(
			(options: {
				report?: string;
				stages?: string;
				status: CiStatus;
				startedAt: string;
				endedAt?: string;
				job: string;
			}) => {
				settle(
					ciPost(
						{
							report: options.report ?? null,
							stages: options.stages,
							status: options.status,
							startedAt: options.startedAt,
							endedAt: options.endedAt ?? null,
							job: options.job,
						},
						{ env: process.env, fetch: (url, init) => fetch(url, init), now: Date.now },
					),
					(line) => out.stdout(`${line}\n`),
				);
			},
		);
}
