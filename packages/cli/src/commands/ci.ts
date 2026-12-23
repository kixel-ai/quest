// `quest gate`, `quest test`, and the other commands CI and local checks run.

import { setTimeout as sleep } from "node:timers/promises";
import {
	CI_STATUSES,
	type CiStatus,
	gateBoundary,
	HOST,
	type Host,
	questCommand,
	TASK_TIERS,
	type TaskTier,
} from "@kixel-ai/quest-core";
import { InvalidArgumentError, Option } from "commander";
import { admission, probe as probeAdmission, processAdmission } from "../ci/admission";
import { push as cachePush, realNix } from "../ci/cache-push";
import { type CacheOptions, serveCache } from "../ci/cache-serve";
import { ciPost } from "../ci/ci-post";
import { ciRun } from "../ci/ci-run";
import { fmt } from "../ci/fmt";
import { gate } from "../ci/gate";
import { nativeOs, test as runTests } from "../ci/test";
import { cancelled, interrupts } from "../sys/interrupt";
import { which } from "../sys/program";
import { SERVER_URL } from "../telemetry/query";
import { INGEST_TOKEN } from "../telemetry/tokens";
import { gateTimeout, gateTmpfs, nonEmpty, positiveInteger } from "./arguments";
import { type Cli, DOCS, UsageError } from "./cli";

/** Register `quest gate`. */
export function registerGate(cli: Cli): void {
	const { argv, outcome, print, program, warn } = cli;
	program
		.command("gate")
		.summary("Run a CPU-heavy command or admit an agent")
		.description(
			"Run a CPU-heavy command once this host has CPU and memory room beside every other gated command, " +
				"passing through its streams and exit status. Room is sized from the host and the command's recent " +
				"runs, with nothing to configure. Gate by CPU, not run time: leave model calls such as quest review, " +
				"servers, and formatters out. A nested gate runs at once.\n\n" +
				"`quest gate admit` waits for room to dispatch one subagent; --try exits 3 when busy instead, and " +
				"--probe prints host capacity as JSON without reserving. `quest gate -- admit` runs an executable " +
				"named admit.\n\n" +
				"Over SSH, gate the remote command last on its own non-pty connection: `ssh -S none host 'cd <dir> " +
				"&& exec quest gate <command>'`, without exec in cmd.exe or PowerShell.\n\n" +
				"QUEST_GATE_STAGE=finish starts work on an open PR ahead of new work, and QUEST_GATE_PRIORITY=1 puts " +
				"a check that lands PRs past the queue. QUEST_GATE_TMPFS holds the --tmpfs directory.\n\n" +
				"Exits with the command's status, 124 at the deadline, or 128 plus the signal's number once " +
				"cancelled.\n\n" +
				`${DOCS}/gate.md`,
		)
		.addOption(new Option("--metrics-out <path>").hideHelp())
		.option(
			"--timeout <duration>",
			"Time from admission, such as 90m, 2h, or 250ms (default: 55m, or longer as learned from recent successes up to 4h; none for a nested gate)",
			gateTimeout,
		)
		.option("--tmpfs <size>", "Linux only: run on a private tmpfs of this cap, such as 512M or 8G", gateTmpfs)
		.option("--try", "With admit, exit 3 when busy instead of waiting")
		.addOption(new Option("--probe", "With admit, print capacity JSON without reserving").conflicts("try"))
		.argument("<command>", "Executable to run, or admit to wait for room for a subagent")
		.argument("[args...]", "Arguments forwarded verbatim")
		.action(
			(
				command: string,
				args: string[],
				options: { metricsOut?: string; timeout?: number; tmpfs?: number; try?: boolean; probe?: boolean },
			) => {
				if (gateBoundary(questCommand(argv), 1) === null) {
					if (
						args.length ||
						options.tmpfs !== undefined ||
						options.metricsOut !== undefined ||
						options.timeout !== undefined
					)
						throw new UsageError("gate admit accepts only --try or --probe");
					const deps = processAdmission(process.env, warn);
					if (options.probe) {
						const arch = process.arch === "x64" ? "x86_64" : process.arch === "arm64" ? "aarch64" : process.arch;
						print(
							JSON.stringify({
								os: nativeOs(),
								arch,
								nix: process.platform !== "win32" && which("nix", process.env) !== undefined,
								...probeAdmission(deps),
							}),
						);
						return;
					}
					const cancel = interrupts();
					outcome.pending = admission
						.admit(deps, cancel.signal, { tryOnly: options.try })
						.then(
							(admitted) => (admitted ? 0 : 3),
							(error: unknown) => {
								if (cancel.signal.aborted) return cancelled(cancel.signal);
								warn(error instanceof Error ? error.message : String(error));
								return 1;
							},
						)
						.finally(cancel.close);
					return;
				}
				if (options.probe) throw new UsageError("--probe requires gate admit");
				if (options.try) throw new UsageError("--try requires gate admit");
				outcome.pending = gate([command, ...args], options).catch((error: unknown) => {
					warn(error instanceof Error ? error.message : String(error));
					return 1;
				});
			},
		);
}

/** Register `quest test`. */
export function registerTest(cli: Cli): void {
	const { out, outcome, program, root, warn } = cli;
	program
		.command("test")
		.summary("Run the CI tests quest.toml declares that a change affects")
		.description(
			"Run the tests quest.toml declares for a tier, and the setup steps they run after, each through " +
				"quest gate. By default it picks the tests affected by the working tree's diff, untracked files " +
				"included, from the merge base of HEAD and --base, else $QUEST_LAND_BASE, else origin's [repo] merge " +
				"branch. A tier includes those before it, except that weekly runs alone.\n\n" +
				"A cached test takes the pass recorded for the same inputs instead of running. Each task gets " +
				"QUEST_TIER, QUEST_BASE (only with a diff), and, for a workspace task, QUEST_UNITS with " +
				"QUEST_CARGO_PACKAGES or QUEST_BUN_FILTERS, which its command must honor.\n\n" +
				"--query prints {include: [{task, os, tier, tags, after, nix, capabilities, caches}]} for a CI " +
				"runner's matrix. --explain-key prints <unit> <part> <hash> lines to diff between hosts, and " +
				"<unit> uncached <reason> for each reason a task is not cached. Exits 1 when a task fails or writes " +
				"a malformed report.\n\n" +
				`${DOCS}/ci.md\n` +
				`${DOCS}/caching.md`,
		)
		.addOption(new Option("--tier <tier>", "The tier to run").choices(TASK_TIERS).default("pr"))
		.addOption(new Option("--all", "Run every test of the tier, whatever changed").conflicts("base"))
		.addOption(
			new Option("--unit <name>", "Run exactly this crate or package instead of diffing (repeatable)")
				.argParser((value: string, previous: string[] = []) => [...previous, nonEmpty(value)])
				.conflicts(["all", "base", "query", "unitsEmpty"]),
		)
		.addOption(
			new Option("--units-empty", "Select no workspace units and run nothing").conflicts(["all", "base", "query"]),
		)
		.option(
			"--only <task>",
			"Run this test or setup step whatever its tier or the change, which still picks a workspace task's units (repeatable)",
			(value: string, previous: string[]) => [...previous, value],
			[],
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
			`Pick tasks for ${HOST.join(", ")} (repeatable; default: this host's). Only --query accepts other operating systems`,
			(value: string, previous: Host[]) => {
				if (!HOST.includes(value as Host)) throw new InvalidArgumentError(`expected one of ${HOST.join(", ")}`);
				return [...previous, value as Host];
			},
			[],
		)
		.option("--fail-fast", "Stop every running task once one fails")
		.option("--no-phases", "On a pr or gate run, start main-phase tasks without waiting for the fast phase")
		.option("--query", "Print the picked tasks as JSON instead of running them")
		.addOption(
			new Option(
				"--explain-key <task>",
				"Print a hash of each part of this task's cache key instead of running it",
			).conflicts(["query", "only", "tag", "unitsEmpty", "report", "cache"]),
		)
		.option("--report <dir>", "Copy each task's JUnit XML and metrics into <dir>/<task>/")
		.option("--no-cache", "Run every task, taking and recording no cached pass")
		.option("--no-remote-cache", "Use only this user's disk cache")
		.option("--no-local-cache", "Use only remote cache reads")
		.action(
			(options: {
				tier: TaskTier;
				all?: boolean;
				unit?: string[];
				unitsEmpty?: boolean;
				only: string[];
				tag: string[];
				base?: string;
				os: Host[];
				failFast?: boolean;
				phases: boolean;
				query?: boolean;
				explainKey?: string;
				report?: string;
				cache: boolean;
				localCache: boolean;
				remoteCache: boolean;
			}) => {
				outcome.pending = runTests(
					{
						root: root(),
						tier: options.tier,
						all: options.all ?? false,
						units: options.unitsEmpty || options.unit ? new Set(options.unit) : undefined,
						only: options.only.length === 0 ? null : options.only,
						tags: options.tag.length === 0 ? null : [...new Set(options.tag)],
						base: options.base,
						os: options.os.length === 0 ? [nativeOs()] : [...new Set(options.os)],
						failFast: options.failFast ?? false,
						phases: options.phases,
						query: options.query ?? false,
						explainKey: options.explainKey,
						report: options.report,
						cache: options.cache,
						localCache: options.localCache,
						remoteCache: options.remoteCache,
					},
					{ stdout: out.stdout, stderr: out.stderr, env: process.env, now: Date.now, entry: out.entry },
				).catch((error: unknown) => {
					warn(error instanceof Error ? error.message : String(error));
					return 1;
				});
			},
		);
}

/** Register `quest fmt`. */
export function registerFmt(cli: Cli): void {
	const { outcome, program, root, warn } = cli;
	program
		.command("fmt")
		.summary("Format the repository in its dev shell")
		.description(
			"Format the repository with its dev shell's treefmt, or the run script of quest.toml's [fmt] table. " +
				"Every argument after fmt goes to the formatter, --help and --root included, so Quest's own --root " +
				"goes before fmt. Exits with the formatter's status.\n\n" +
				`${DOCS}/nix.md`,
		)
		.argument("[args...]", "Arguments for treefmt, or the [fmt] script")
		.action((args: string[]) => {
			try {
				outcome.code = fmt(root(), args, process.env);
			} catch (error) {
				warn(error instanceof Error ? error.message : String(error));
				outcome.code = 1;
			}
		});
}

/** Register `quest cache`. */
export function registerCache(cli: Cli): void {
	const { out, outcome, print, program, root, settle, warn } = cli;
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
			outcome.pending = cachePush(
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
			).then(
				(roots) => {
					for (const path of roots) print(path);
					return 0;
				},
				(error: unknown) => {
					warn(error instanceof Error ? error.message : String(error));
					return 1;
				},
			);
		});
}

/** Register `quest ci`. */
export function registerCi(cli: Cli): void {
	const { out, program, settle } = cli;
	const ci = program.command("ci").summary("Measure and report CI runs to the visibility server");
	ci.command("run")
		.summary("Measure a job stage and return its command's exit status")
		.description(
			"Run a command and append its wall time, CPU, memory, and Nix builds to " +
				"$QUEST_CI_METRICS_DIR/stages.jsonl, even when it fails. Use -- before the command.\n\n" +
				`${DOCS}/github-actions.md#measure-ci-stages`,
		)
		.requiredOption("--stage <name>", "Stage name, unique within the job")
		.argument("<command...>", "Command and arguments to run")
		.action((command: string[], options: { stage: string }) => {
			settle(ciRun(options.stage, command, process.env), (status) => status);
		});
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
