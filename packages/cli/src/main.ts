// The `quest` command line: argument parsing and output around the core.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import type {
	ForgeWrites,
	Hold,
	PullRequest,
	Repository,
} from "@kixel-ai/quest-core/core";
import {
	AUDITS,
	ancestors,
	type Blocker,
	blockers,
	CI_STATUSES,
	type CiStatus,
	check,
	type Doc,
	FINDERS,
	type Finder,
	formatFinding,
	gateBoundary,
	gating,
	HOST,
	type Host,
	hosts,
	InputError,
	label,
	lookup,
	onMaintainer,
	parseRiskFile,
	QUERY_FORMATS,
	type QueryFormat,
	questBranch,
	questRole,
	type RankedQuest,
	Refusal,
	RISK_FILE,
	ready,
	renderBlocker,
	SIZES,
	type Size,
	size,
	standingWaits,
	TASK_TIERS,
	type TaskTier,
	TIERS,
	type Tier,
	unblocked,
	waiting,
	waitLine,
	waits,
} from "@kixel-ai/quest-core/core";
import {
	GitHub,
	type GitHubDependencies,
} from "@kixel-ai/quest-core/github/client";
import { LAND_CHECK } from "@kixel-ai/quest-core/github/land";
import {
	Argument,
	Command,
	CommanderError,
	InvalidArgumentError,
	Option,
} from "commander";
import { description } from "../../../package.json";
import { PENDING_MS } from "./admission";
import {
	AdviseBusyError,
	adviceLines,
	advise,
	adviseQuest,
	planAdviceLines,
} from "./advise";
import {
	AgentInputError,
	admitAgent,
	agentHeld,
	HARNESSES,
	type HarnessName,
	type Launch,
	processDependencies,
	REVIEW_HARNESSES,
	type ReviewHarness,
	runTurn,
	startAgent,
	startQuests,
	stopAgent,
	stopAll,
	waitAgent,
} from "./agent";
import { audit } from "./audits";
import { push as cachePush, realNix } from "./cache-push";
import { readCalls } from "./calls";
import { ciPost } from "./ci-post";
import {
	type ClaimDependencies,
	currentRepository,
	forgeMerged,
	held,
	openDrafts,
	reach,
	target,
	upstream,
	upstreamRefs,
} from "./claims";
import {
	CONTEXT_PACKS,
	contextPack,
	contextPacks,
	discoverRules,
	ruleBodies,
} from "./context";
import { fmt } from "./fmt";
import {
	type ForgeDependencies,
	forgeFor,
	KixelQuestForge,
	pullStatuses,
} from "./forge";
import { gate } from "./gate";
import {
	gitHubDependencies,
	pullRequest,
	readRemote,
	remoteRepository,
	requireRemote,
} from "./github";
import { attributeGitHubRequests } from "./github-requests";
import {
	AGY_HOOK_NAME,
	AGY_HOOKS,
	agyHook,
	BASH_MAX_TIMEOUT_MS,
	CLAUDE_HOOKS,
	CODEX_HOOKS,
	type HookEntry,
	runHook,
	setup,
	startContext,
	targets,
	WORKTREE_HOOKS,
} from "./hooks";
import { ledgerSlots, nixStoreBytes, runHostMetrics } from "./host-metrics";
import { implementerLine, invokingSession, sessionWriter } from "./implementer";
import { tryGit } from "./land";
import { requestRegate } from "./land-bump";
import { defaultState } from "./land-daemon";
import { EFFORT_VARIABLE, EFFORTS, FixerAgentError, fix } from "./land-fix";
import { type WatchOptions, watch } from "./land-watch";
import { currentBranch, landed, landingCheck } from "./landed";
import { formatLintFinding, lintRepo } from "./lint";
import { checkedWaiting, evidenceColumn } from "./liveness";
import { login, logout } from "./login";
import { checkoutRepository, messageLines, messages } from "./messages";
import { mise } from "./mise";
import {
	ADVICE,
	ARM_NAMES,
	type Arm,
	armEntry,
	CLASSIFIERS,
	COHORTS,
	DEFAULT_SIZE,
	MODEL_ROLES,
	type Model,
	type ModelRole,
	preStartAdvice,
	questWriters,
	REVIEWS,
	WRITERS,
} from "./models";
import {
	fixHeadings,
	fixLinks,
	moveQuest,
	type Report,
	removeQuest,
} from "./move";
import {
	OWN_MERGE,
	OWN_REVIEW,
	runsFromCheckout,
	runsFromHead,
} from "./own-build";
import { QUERY_TOKEN, query, SCHEMA_SQL, SERVER_URL } from "./query";
import { pinProblems, remoteTag } from "./quest-pins";
import { runQuota } from "./quota";
import { BinaryFile, type ResolveOptions, resolveFile } from "./resolve";
import {
	nextStep,
	ReviewerUnavailableError,
	ReviewInputError,
	ReviewOutageError,
	review,
	roundLines,
	type Started,
	TiebreakOutageError,
	UnansweredError,
} from "./review";
import { carryReview } from "./review-carry";
import {
	pullBody,
	pullContributor,
	pullMerged,
	pullModels,
	pullOn,
	type Recorded,
	recordRounds,
	requirePosting,
} from "./review-record";
import { type RouteOptions, routeCommand, routeOptions } from "./route-command";
import { noteClaim, saveRouting } from "./routing";
import { CHECKED_CONTEXT, checkoutRoot, questRoot, USER_ASKED } from "./rules";
import { scaffoldRepo } from "./scaffold";
import {
	background,
	parseInstant,
	queue,
	RECORDS_INTERVAL,
	reportIncident,
	runSender,
	SEND_INTERVAL,
} from "./send";
import { installSender, recordSender, uninstallSender } from "./service";
import { heal, init, stubFindings, uninstall } from "./setup";
import {
	CONTEXT,
	GUIDE,
	GUIDE_SECTIONS,
	guideSections,
	SKILLS,
	sectionHeading,
	skill,
} from "./skills";
import { notUpstream, releaseQuest, skipped, startQuest } from "./start";
import { pullFileLines, statusLines, viewLines } from "./status";
import { setupTelemetry } from "./telemetry-config";
import {
	manifestProblems,
	nativeOs,
	test as runTests,
	workingTree,
} from "./test";
import { type Terminal, Theme } from "./theme";
import { INGEST_TOKEN, KIXEL_QUEST_URL, tokensPath } from "./tokens";
import {
	checkout,
	collect,
	load,
	type Snapshot,
	snapshot,
	under,
} from "./tree";
import {
	daysBefore,
	type Fork,
	runTokenMax,
	TOKEN_MAX_MISSING,
	usage,
	usageDependencies,
	usageLines,
} from "./usage";
import { version } from "./version";
import { WaitTimeout, waitForActivity } from "./wait";
import { logWait, pullWaitKind, readWaits } from "./waits";
import { Worktrees } from "./worktree";
import { claudeHook, HOOK_EVENTS } from "./worktree-hook";
import { iterateEntry, knownWriters, readPullWriters } from "./writers";
import { GitHubWrites } from "./writes";

/** Where the command writes; the process streams, or a buffer under test. */
export interface Output {
	stdout(text: string): void;
	stderr(text: string): void;
	/** Set when stdout is a terminal, which gets themed output. Piped output is plain. */
	terminal?: Terminal;
	/** The files the running quest executes from, so `review` and `merge` can tell a PR's own build; none under test. */
	entry?: string[];
}

/** A failure the user caused rather than the command, reported as a usage error. */
class UsageError extends Error {}

/** Run the CLI with `argv` (arguments only, no executable). Returns the exit code. */
export function main(argv: string[], out: Output): number | Promise<number> {
	let pending: Promise<number> | undefined;
	let code = 0;
	// Block bodies: process.stdout.write returns a boolean, which settle would take for the exit code.
	const print = (line: string): void => {
		out.stdout(`${line}\n`);
	};
	const warn = (line: string): void => {
		out.stderr(`quest: ${line}\n`);
	};
	const withQuestions = async <T>(
		run: (ask: (question: string) => Promise<string | null>) => Promise<T>,
	): Promise<T> => {
		let lines: ReturnType<typeof createInterface> | undefined;
		let input: AsyncIterator<string> | undefined;
		try {
			return await run(async (question) => {
				out.stdout(question);
				lines ??= createInterface({ input: process.stdin });
				input ??= lines[Symbol.asyncIterator]();
				const answer = await input.next();
				if (!process.stdin.isTTY) out.stdout("\n");
				return answer.done ? null : answer.value;
			});
		} finally {
			lines?.close();
		}
	};
	// A run may choose its forge several times, such as for each claim `quest start` reads.
	const forgeWarned = new Set<string>();
	const forgeDependencies = (
		quota?: GitHubDependencies["quota"],
	): ForgeDependencies => ({
		env: process.env,
		fetch: globalThis.fetch,
		now: Date.now,
		sleep,
		github: () => gitHubDependencies(warn, quota),
		warn: (line) => {
			if (forgeWarned.has(line)) return;
			forgeWarned.add(line);
			warn(line);
		},
	});
	/** `deps` with its waits and requests ended by `signal`, so an interrupt stops a lookup backing off at once. */
	const cancellable = <
		D extends {
			fetch: typeof fetch;
			sleep(milliseconds: number): Promise<unknown>;
		},
	>(
		deps: D,
		signal: AbortSignal | undefined,
	): D =>
		signal === undefined
			? deps
			: {
					...deps,
					fetch: ((
						input: Parameters<typeof fetch>[0],
						init?: Parameters<typeof fetch>[1],
					) =>
						deps.fetch(input, {
							...init,
							signal: init?.signal
								? AbortSignal.any([init.signal, signal])
								: signal,
						})) as typeof fetch,
					sleep: (milliseconds: number) =>
						sleep(milliseconds, undefined, { signal }),
				};
	const claimDependencies = (signal?: AbortSignal): ClaimDependencies => ({
		github: () => cancellable(gitHubDependencies(warn), signal),
		forge: (repository) =>
			forgeFor(repository, cancellable(forgeDependencies(), signal)),
		warn,
	});
	/** The PR `value` names, with the GitHub forge taking its writes. */
	const located = (
		value: string,
	): { pull: PullRequest; writes: ForgeWrites } => ({
		pull: pullRequest(value, root()),
		writes: new GitHubWrites(gitHubDependencies(warn), landingCheck(root())),
	});
	const theme = out.terminal ? new Theme(out.terminal) : null;
	const PR_ARGUMENT = "GitHub PR URL, or a PR number in origin";
	const FORGE_WRITES = "Uses GH_TOKEN, GITHUB_TOKEN, or gh auth token. ";
	const FORGE_READS =
		"Where this host signed in to Kixel Quest with quest login and Kixel Quest serves the repository, " +
		"these reads go to Kixel Quest's index instead, sparing the GitHub quota, and its failure fails the command; " +
		"QUEST_FORGE=github reads GitHub, on your quota, to rerun a command Kixel Quest failed, and QUEST_KIXEL_URL " +
		"names another Kixel Quest. ";

	const program = new Command("quest")
		.description(description)
		.version(`quest ${version}`, "-V, --version", "Print version")
		.helpOption("-h, --help", "Print help")
		.helpCommand(
			"help [command]",
			"Print this message or the help of the given subcommand",
		)
		.addOption(
			new Option(
				"--root <root>",
				"Repository root holding the quest/ directory",
			)
				.default(".")
				.argParser(nonEmpty),
		)
		.configureOutput({ writeOut: out.stdout, writeErr: out.stderr })
		.configureHelp({ showGlobalOptions: true })
		.addHelpText(
			"after",
			"\nOn a terminal, output is themed as a quest log; set NO_COLOR to drop the colours.\n" +
				"Piped output is plain text for scripts and agents.",
		)
		.exitOverride();
	const root = () => program.opts<{ root: string }>().root;

	program
		.command("gate")
		.summary("Run a CPU-heavy command once the host has room for it")
		.description(
			"Wait while the host's CPU load exceeds twice its CPU count or available memory is below the command's " +
				"reservation: min(2 GiB, RAM/4), or on Linux, once the same command's recent runs measured their peak, " +
				"that peak plus a quarter, up to min(4 GiB, RAM/4). " +
				"On Linux the load is the CPUs busy over about the last 5 seconds, from /proc/stat, leaving out I/O " +
				"wait, plus the runnable tasks beyond the CPU count waiting for one (procs_running); elsewhere it is the 1-minute load " +
				"average, which Windows reports as 0. Each admission in the last 15 seconds on Linux, or the last minute elsewhere, " +
				"as the load average lags, counts as one more unit of load and, while it runs, " +
				"for a minute its reservation less memory: commands start at once while those still fit, and 5 seconds apart while " +
				"only the raw measures do. The load limit applies only while a gated command still runs. Where a " +
				"systemd scope owns each running command, the load counts as at least the sum of their peak CPU " +
				"use in the last minute, capped on Linux at the host's own peak then, so a lull between a command's " +
				"phases does not free its CPUs. Gate by CPU, " +
				"not run time: leave model calls, such as " +
				"quest review, long-running servers, and quick tools such as formatters out of the gate. Nested gate " +
				"calls run immediately and only have a deadline if given --timeout. Limits come from the host; there is " +
				"no configuration.\n\n" +
				"With QUEST_GATE_PRIORITY=1 in the environment, as a check " +
				"that lands PRs should set, the command waits for memory but never for load, and gets " +
				"MBX_SCHEDULER_PRIORITY=normal unless it sets its own.\n\n" +
				"A command has 55 minutes from admission by default. At the deadline or when the gate's parent exits, " +
				"the gate cancels the command and forcibly stops anything left after a short grace period. " +
				"Once the command exits, or is cancelled and exits, its remaining descendants are killed; a second " +
				"signal kills them all at once. Linux with a systemd 254+ user manager owns every descendant through " +
				"a systemd user scope, inside a Quest scope one bound to it. macOS, and Linux " +
				"without one, own the command's process group in a new session without a controlling terminal, so a " +
				"descendant that leaves the group or session escapes. Windows owns every descendant through a " +
				"kill-on-close Job Object. Exits with the command's status (including 124 if the command itself exits 124), " +
				"124 when the deadline expires, or 128 plus the signal's number once cancelled.\n\n" +
				"For SSH, gate the remote command on its own connection without a pty. Use " +
				"`ssh -S none host 'cd <dir> && exec quest gate <command>'` in a POSIX shell, " +
				"or run `quest gate <command>` as the last command in cmd.exe or PowerShell.\n\n" +
				"In an agent session, where CLAUDE_CODE_SESSION_ID or CODEX_THREAD_ID is set, an outermost gate logs " +
				"its time queued and running under $XDG_STATE_HOME/quest/waits for the session's record; a log it cannot " +
				"write fails the gate.",
		)
		.addOption(new Option("--metrics-out <path>").hideHelp())
		.option(
			"--timeout <duration>",
			"Time from admission, such as 90m, 2h, or 250ms (default: 55m; none for a nested gate)",
			gateTimeout,
		)
		.argument("<command>", "Executable to run")
		.argument("[args...]", "Arguments forwarded verbatim")
		.action(
			(
				command: string,
				args: string[],
				options: { metricsOut?: string; timeout?: number },
			) => {
				pending = gate([command, ...args], options).catch((error: unknown) => {
					warn(error instanceof Error ? error.message : String(error));
					return 1;
				});
			},
		);

	program
		.command("test")
		.summary("Run the CI tests quest.toml declares that a change affects")
		.description(
			"Run the tests the repository's quest.toml declares in [tests.<name>] for a tier, and the [setup.<name>] " +
				"steps they run after, each through quest gate, and in the repository's Nix dev shell unless it sets " +
				"nix = false. A task (a test or a setup step) starts once every task it runs after passed, so " +
				"independent tasks run at once, and each line it prints is prefixed with its name.\n\n" +
				"Without --all, it diffs the working tree, untracked files included, against the merge base of HEAD " +
				"and a base ref: --base, else $QUEST_LAND_BASE, else origin/ and [repo] merge (main unless set). A " +
				"test is affected when a changed path matches one of its paths or inputs, or any path when it declares no " +
				"paths, and none of its exclude patterns. The same path can affect tests through an after chain if each " +
				"test is eligible for the tier and platform and allows the path through its exclusions. A setup step has " +
				"no tier, paths, or cache. It runs when a selected test must execute and depends on it, or --only " +
				"requests it or a setup step that depends on it. Dependencies can be direct or through other tasks. " +
				"A change to its inputs, less its exclude patterns, reaches only the tests after it. A change to " +
				"quest.toml or a path [repo] invalidate_all matches selects every test of the tier, and one to " +
				"flake.nix, flake.lock, or a path [repo] shell matches selects every Nix task. The tiers are pr, " +
				"gate, nightly, release-gate, and weekly; a run of one includes the tiers before it, except that a weekly " +
				"run runs only weekly tests, which run after only weekly tests and setup steps, and no other run " +
				"includes them, and a release-gate run skips each nightly test that sets release_gate = false, which " +
				"no release-gating test may run after. --only selects the " +
				"named tests or setup steps whatever their tier or the change, though the change still picks a workspace " +
				"task's units, and --all with it takes every unit. A selected task also selects its prerequisites.\n\n" +
				"Each task runs its run script with bash -eo pipefail -c from the repository root, with QUEST_TIER, " +
				"QUEST_BASE (the merge base, unless --all), and its environment table exported. A Nix task needs " +
				"flake.nix there, a regular file; inside the repository's dev shell, where QUEST_DEV_SHELL names its " +
				"root and every variable nix derivation show gives for its flake's shell matches, it runs directly; " +
				"otherwise it runs through nix develop --command. A cached Nix task, and each Nix " +
				"task it runs after, runs directly in the dev shell's environment, captured once per run with nix develop " +
				"--command env -0 from the caller's PATH, home, temporary and XDG directories, credentials, and gate, " +
				"Nix, and mbx settings, plus its environment table, its pass list, QUEST_TIER, QUEST_BASE, QUEST_UNITS, " +
				"QUEST_CARGO_PACKAGES, QUEST_BUN_FILTERS, and the caller's locale, TZ, CI, and Cargo, rustc, and nextest flags, over the shell's, and its digest " +
				"records each such variable it ends up with, so nothing its digest leaves out reaches it. " +
				"quest and bash must be on PATH, env when a task run outside nix develop has an environment table, " +
				"and nix outside that dev shell, to confirm it, or while the run uses the cache.\n\n" +
				"A task that passes must write the junit and metrics files it declares; --report copies them to " +
				"<dir>/<task>/junit.xml and <dir>/<task>/metrics.json, where <dir> must not exist yet. Each must pass " +
				"Kixel Quest's reader: UTF-8 JUnit XML whose root is testsuites or testsuite, with no DTD and a named " +
				"testcase only inside a testsuite, and metrics of units and a non-empty list of samples in the " +
				"Bencher Metric Format. A malformed report is named, left out of --report, and fails the run, while " +
				"its task passes uncached, so the tasks after it run. A terminal JUnit failure fails the task even " +
				"if it exits 0, names the failed tests, and keeps the report. A cached pass with a terminal JUnit " +
				"failure is a miss. A failed task skips the tasks after it, and " +
				"with --fail-fast also stops every running task. Exits 1 when a task fails or a report is " +
				"malformed.\n\n" +
				'A pr or gate run finishes the tests that set phase = "fast", such as format, lint, and type checks, ' +
				"and the setup steps they run after, before it starts any other task, and skips the rest once one " +
				"of them fails; --no-phases starts them all at once, as nightly, release-gate, and weekly runs " +
				"always do. A fast test may run after setup steps and other fast tests only, and the phases add " +
				"nothing to any digest.\n\n" +
				'A task with workspace = "cargo" has a unit per crate of the Cargo workspace at the repository root, ' +
				"which cargo metadata --locked --all-features lists, less those exclude_units patterns such as " +
				"*-fuzz match. A change selects the crates whose files it touches, with the crates depending on " +
				"them, a crate's own benches/, and examples, tests, or binaries outside its directory, reaching it alone, under --only too, unless --all or a change to " +
				"quest.toml, invalidate_all, the dev shell (flake.nix, flake.lock, or a [repo] shell path), or the root " +
				"Cargo.toml or Cargo.lock takes every crate, as does a task " +
				"another task runs after or that a change reaches through a task it runs after. Cached passes cover " +
				"the complete selection. A miss for any crate runs the full selection with its unified Cargo " +
				"features. The task gets QUEST_UNITS " +
				"naming them and QUEST_CARGO_PACKAGES holding a -p <package ID> for each, which its command must " +
				"honor. Once that run exits 0 with a valid junit report, each crate passes and records its own " +
				"pass with the report's testsuites its nextest test binaries name (crate or crate::target), " +
				"copied to <dir>/<task>/<crate>/junit.xml; a report naming a crate the run was not given fails " +
				"them all, and a failed run caches none, though --report still gets its report's shares.\n\n" +
				'A task with workspace = "js" selects and caches individual packages the root package.json\'s workspaces ' +
				"lists, which must be valid npm names that bun.lock holds as their package.json declares: a change " +
				"selects the packages whose files it touches and their dependents, a package's own bench/ reaching " +
				"it alone, and bun.lock takes every package. Each digest reads its directory and those of the " +
				"workspace packages it depends on, the files its sources name outside it by relative path and the " +
				"sources those import, and the bun.lock packages its closure resolves to. Each miss runs at once in a " +
				"run of its own, with QUEST_UNITS naming it and QUEST_BUN_FILTERS holding its --filter=<package>, " +
				"such as bun run --elide-lines=0 $QUEST_BUN_FILTERS test, so each package that exits 0 records its " +
				"pass whatever its siblings do. A task declaring a junit report runs its misses in one run instead, " +
				"which caches none of them when it fails; the report, written from the repository root, gives each " +
				"package the testsuites whose file lies in its directory.\n\n" +
				"A test with cache, by default a Nix test outside the nightly and weekly tiers that declares no " +
				"metrics and that no other task runs after (a nightly test may opt in; a weekly test cannot), takes a pass this user recorded on this host for the " +
				"same inputs instead of running, or looks it up in Kixel Quest's task cache after a disk miss. " +
				"It records each pass whose inputs did not change as it ran under " +
				"$XDG_CACHE_HOME/quest/tasks (~/.cache/quest/tasks unless set), which must be writable by no other " +
				"user; the sanitized non-secret dev-shell environment delta is cached beside it under " +
				"$XDG_CACHE_HOME/quest/dev-shell-env (disabled by --no-cache, [repo] shell_env_cache = false, or " +
				"QUEST_NO_SHELL_ENV_CACHE=1) and merged with live carried credentials at runtime. The inputs are the derivation of the shell nix develop enters, which nix path-info --derivation gives, the run " +
				"script, environment table, report paths, OS and CPU, the tasks it runs after, and the Git ids of " +
				"the files it reads: its paths and inputs, or every file without paths, less exclude, plus " +
				"invalidate_all, hashing uncommitted and untracked files' own bytes and leaving out untracked nested " +
				"repositories; a task reading a submodule with uncommitted changes, and those after it, run " +
				"uncached. A Cargo batch reads the selected crates and their path dependencies, the registry and " +
				"Git packages they resolve to with their features, the full Cargo.lock and root Cargo.toml, " +
				"every local package manifest Cargo discovers, .cargo/config.toml, rust-toolchain.toml, " +
				".config/nextest.toml, files outside the member crates its paths select, and inputs. A Cargo lockfile " +
				"override leaves a keyed task uncached. A cached task " +
				"must not depend on QUEST_TIER or QUEST_BASE, which the digest leaves out so a pass holds across " +
				"tiers and rebases. A cached pass writes the reports it recorded to the task's paths and under " +
				'--report. Repositories that set [repo] task_cache = "public" or "private" in quest.toml check Kixel Quest ' +
				"after a disk miss. Protected GitHub Actions pushes and schedules on main, nightly, and stable publish " +
				"passes using id-token: write. QUEST_TASK_CACHE_TOKEN supplies a read-only org token (required for private " +
				"lookups; public lookups also work anonymously). --no-cache bypasses both caches. " +
				"--no-remote-cache keeps disk caching. --no-local-cache skips both disk caches (passes and dev-shell " +
				"environments) and uses the remote cache for reads only. " +
				"Each task's summary line reads cached " +
				"(hit) or ran with its time.\n\n" +
				"On a host that opted in to host metrics (quest setup --host-metrics), each pass also records its run's " +
				"CPU time, peak memory, and I/O, as this Quest's own gate measures them, and each run but a weekly one appends one line " +
				"to $XDG_STATE_HOME/quest/cache-savings/ with each unit's outcome (ran, a cache hit with the time, CPU, " +
				"and memory its pass's run took, or skipped by the diff), the dev shell's evaluation and capture times, " +
				"and what Nix substituted, by public cache host name or peer.\n\n" +
				"--query prints the picked tasks as JSON for a CI runner's matrix and runs nothing: " +
				"{include: [{task, os, tier, after, nix, capabilities, caches}]}, one entry per task and operating " +
				"system (tier is null for a setup step), each picking its own tasks and what they run after.",
		)
		.addOption(
			new Option("--tier <tier>", "The tier to run")
				.choices(TASK_TIERS)
				.default("pr"),
		)
		.addOption(
			new Option(
				"--all",
				"Run every test of the tier, whatever changed",
			).conflicts("base"),
		)
		.option(
			"--only <task>",
			"Run this test or setup step whatever its tier or the change, which still picks a workspace task's units (repeatable)",
			(value: string, previous: string[]) => [...previous, value],
			[],
		)
		.option("--base <ref>", "Diff against the merge base of HEAD and this ref")
		.option(
			"--os <os>",
			`Pick tasks for ${HOST.join(", ")} (repeatable; default: this host's). Only --query accepts other operating systems`,
			(value: string, previous: Host[]) => {
				if (!HOST.includes(value as Host))
					throw new InvalidArgumentError(`expected one of ${HOST.join(", ")}`);
				return [...previous, value as Host];
			},
			[],
		)
		.option("--fail-fast", "Stop every running task once one fails")
		.option("--no-phases", "On a pr or gate run, start main-phase tasks without waiting for the fast phase")
		.option("--query", "Print the picked tasks as JSON instead of running them")
		.option(
			"--report <dir>",
			"Copy each task's JUnit XML and metrics into <dir>/<task>/",
		)
		.option("--no-cache", "Run every task, taking and recording no cached pass")
		.option("--no-remote-cache", "Use only this user's disk cache")
		.option("--no-local-cache", "Use only remote cache reads")
		.action(
			(options: {
				tier: TaskTier;
				all?: boolean;
				only: string[];
				base?: string;
				os: Host[];
				failFast?: boolean;
				phases: boolean;
				query?: boolean;
				report?: string;
				cache: boolean;
				localCache: boolean;
				remoteCache: boolean;
			}) => {
				pending = runTests(
					{
						root: root(),
						tier: options.tier,
						all: options.all ?? false,
						only: options.only.length === 0 ? null : options.only,
						base: options.base,
						os:
							options.os.length === 0 ? [nativeOs()] : [...new Set(options.os)],
						failFast: options.failFast ?? false,
						phases: options.phases,
						query: options.query ?? false,
						report: options.report,
						cache: options.cache,
						localCache: options.localCache,
						remoteCache: options.remoteCache,
					},
					{
						stdout: out.stdout,
						stderr: out.stderr,
						env: process.env,
						now: Date.now,
						entry: out.entry,
					},
				).catch((error: unknown) => {
					warn(error instanceof Error ? error.message : String(error));
					return 1;
				});
			},
		);

	program
		.command("fmt")
		.summary("Format the repository in its dev shell")
		.description(
			"Format the repository with the treefmt that quest.lib.mkFlake puts in its Nix dev shell, passing on " +
				"every argument after fmt, such as paths from the current directory, " +
				"--fail-on-change, --help (quest help fmt prints this), or --root; Quest's own --root goes before fmt. Inside the " +
				"repository's dev shell, where QUEST_DEV_SHELL names its root and every variable nix derivation show " +
				"gives for its flake's shell matches, treefmt runs directly after that one cached Nix " +
				"evaluation; otherwise through nix develop --command, which needs flake.nix at the root. nix fmt runs " +
				"the same treefmt.\n\n" +
				"When quest.toml declares a [fmt] table, quest fmt runs its run script instead, from the repository root " +
				"with bash -eo pipefail -c, its environment table, the arguments as $1 onward, and the dev shell " +
				"unless it sets nix = false. " +
				"Exits with the formatter's status.",
		)
		.argument("[args...]", "Arguments for treefmt, or the [fmt] script")
		.action((args: string[]) => {
			try {
				code = fmt(root(), args, process.env);
			} catch (error) {
				warn(error instanceof Error ? error.message : String(error));
				code = 1;
			}
		});

	program
		.command("mise")
		.description(
			"Sync mise.toml's [tools] and mise.lock from the current system's flake.nix dev shell. " +
				"Each named package must be mapped to a mise tool or explicitly ignored by Quest. " +
				"Checking uses locally cached Nix inputs and does not run mise.",
		)
		.option("--check", "Verify the mise files from cached Nix inputs")
		.option("--no-lock", "Skip generating or checking mise.lock")
		.option(
			"--platform <list>",
			"Comma-separated platforms to lock or check, overriding settings.lockfile_platforms",
		)
		.option("--shell <name>", "Nix dev shell to read", "default")
		.action((opts: Parameters<typeof mise>[1]) => {
			pending = mise(root(), opts, process.env)
				.then(() => 0)
				.catch((error: unknown) => {
					warn(error instanceof Error ? error.message : String(error));
					return 1;
				});
		});

	program
		.command("cache")
		.summary("Publish to Kixel Quest's Nix binary cache")
		.command("push")
		.summary(
			"Publish quest.toml's [repo] cache outputs, or the store paths given, to nix.kixel.quest",
		)
		.argument(
			"[paths...]",
			"Store paths the job already built and keeps rooted, published instead of [repo] cache",
		)
		.description(
			"Build the flake outputs quest.toml's [repo] cache lists, each named without its system, such as " +
				"devShells.default or packages.default, for this host's system: a dev shell through nix develop " +
				"--profile, whose closure holds everything nix develop needs, and anything else through nix build. " +
				"Then publish every path of their closures that Kixel Quest's Nix cache at https://nix.kixel.quest " +
				"lacks, holding no storage key and no signing key. Given store paths, such as outputs a job built " +
				"with flake overrides quest cannot name, it builds nothing and publishes their closures instead; the " +
				"job keeps each one rooted until the push ends.\n\n" +
				"It runs in a GitHub Actions job with permissions: id-token: write, and authenticates each request with " +
				"the job's OIDC token for the audience kixel.quest, failing before it builds anything without one. " +
				"Kixel Quest picks the cache from the token: a public repository's protected main or stable run writes " +
				"the CI cache, which expires a path 30 days after its last upload, and its protected v* tag run, or a tag run " +
				"its rulesets let only admins, maintainers, or Apps create or move, the release cache, which keeps every path; a private repository's run writes only the private cache. Kixel Quest " +
				"refuses any other run, and quest reports its reason.\n\n" +
				"It asks Kixel Quest which paths the cache lacks (a release only its own bucket), dumps each with nix " +
				"store dump-path, checking its size and hash against Nix's record, compresses it with zstd, uploads it " +
				"to the B2 URL Kixel Quest presigns for it, and has Kixel Quest sign and store its narinfo, each path " +
				"after the paths it references. A public CI cache push then names every path it reused, and Kixel Quest " +
				"copies each one the CI cache holds onto itself when its NAR or narinfo is over 7 days old, keeping it at " +
				"least another 23 days; a path the cache no longer holds fails the push. " +
				"A request Kixel Quest answers 500 or 503, or an upload B2 answers 500 or 503, is sent again at most twice, " +
				"after 1 and 5 seconds; any other failure fails the push at once.",
		)
		.action((paths: string[]) => {
			pending = cachePush(
				root(),
				{
					env: process.env,
					stderr: out.stderr,
					fetch: (url, init) => fetch(url, init),
					sleep: async (ms, signal) =>
						void (await sleep(ms, undefined, { signal })),
					now: Date.now,
					nix: realNix,
				},
				paths,
			).then(
				() => 0,
				(error: unknown) => {
					warn(error instanceof Error ? error.message : String(error));
					return 1;
				},
			);
		});

	program
		.command("lint")
		.summary("Check static repository hygiene and shared config invariants")
		.description(
			"Run static repository hygiene checks (em dashes, oversized or compiled binaries, " +
				"managed config drift, repo config invariants, and auto-detected Rust invariants) and exit non-zero on any finding.",
		)
		.action(() => {
			const findings = lintRepo(root());
			if (findings.length === 0) {
				print("quest: lint passed");
				return;
			}
			for (const finding of findings) warn(formatLintFinding(finding));
			code = 1;
		});

	program
		.command("check")
		.summary(
			"Report every structural mistake in the tree; exit non-zero if any",
		)
		.description(
			"Report every structural mistake in the tree; exit non-zero if any.\n\n" +
				"A link into a submodule that is not checked out resolves at the commit its gitlink pins, read from " +
				"a local git directory that holds it, such as the main worktree's; with none, its links are skipped " +
				"with a note.\n\n" +
				"With --base, also check that a PR from a quest's branch leaves that quest accurate. When the branch " +
				"is a quest's path without .md (an epic's is quest/<path>/README) and that quest exists at the merge " +
				"base with <ref>, the working tree must delete or edit it; a PR that finishes the quest deletes it, and " +
				"one that leaves work rewrites it to what remains; either may add follow-up quests. Any other branch " +
				"adds no finding. Fetch <ref> first: a stale base can predate the quest and skip it.\n\n" +
				"A repository's own check also compares its skill stubs, audit stubs, and opted-in managed configs with what " +
				"this binary ships, reporting missing, outdated, or retired stubs and drifted or stale managed configs. " +
				"--no-stubs skips those checks, " +
				"accepts any audit name in ## Audit and ## Skipped audits, " +
				"for a binary built from a base that " +
				"checks a PR whose stubs or configs follow the PR's own skills, audits, and templates, and also skips the quest.toml " +
				"check below, since the PR's quest.toml may use a format that binary predates. It also reads the repository's RISK.md, if " +
				"any, as quest review reads the base's, and reports each item of its ## High list that is not a " +
				"backticked path pattern, ` - `, and a reason, and each item of its ## Low list that is not one. " +
				"It also reads the repository's quest.toml, if any, as quest test does, and reports " +
				"each problem with it, a missing or symlinked root flake.nix, which opting into Kixel Quest needs, and a nixConfig that " +
				"does not list https://nix.kixel.quest in extra-substituters or trust its key, " +
				"nix.kixel.quest-2:VxG5pPqlpBKsAoH+pudaBvTehL5DRBbkMtblKZnK8qY=, in extra-trusted-public-keys. " +
				"It also reads each QUEST_TAG and QUEST_SHA256 pair in .github/workflows, and reports one whose tag, " +
				"read with git ls-remote from github:kixel-ai/quest, names a commit other than the one flake.lock " +
				"locks quest at, and a key there that is not a literal pin the quest bump can rewrite.\n\n" +
				"With --fix, first drop every Required, Related, or Closes entry that links to a quest deleted in " +
				"the history of HEAD, and of MERGE_HEAD during a merge, that the working tree lacks, as quest rm " +
				"does, such as the quests a merged base finished, and every epic's Required entry naming a quest in " +
				"its own directory, which the epic already waits for, with any heading left empty, and turns any other " +
				"link to such a deleted quest, such as one in prose, into its plain text. It then promotes a " +
				"section heading written below ## to ## where nothing but its own content follows it before the next " +
				"## heading, and no ## section of that name exists. It prints M for each edited document and leaves " +
				"the edits unstaged. A quest moved rather than deleted, a link that never " +
				"named a quest stay for the check to report. Refuses outside a git work tree " +
				"and while a quest file has unresolved conflicts.",
		)
		.option(
			"--base <ref>",
			"Also check the quest branch's diff from its merge base with this ref: it deletes or edits its quest",
		)
		.option(
			"--branch <name>",
			"The PR's head branch, when it differs from the current branch (needs --base)",
		)
		.option(
			"--no-stubs",
			"Skip the comparison of skill stubs, audit stubs, and managed configs with this binary's, accept any audit name, and skip the quest.toml check",
		)
		.option(
			"--fix",
			"First drop list links to quests the history deleted and epics' links to their own quests, and promote misleveled section headings",
		)
		.action(
			(options: {
				base?: string;
				branch?: string;
				fix?: boolean;
				stubs: boolean;
			}) => {
				if (options.branch !== undefined && options.base === undefined) {
					throw new UsageError("--branch requires --base");
				}
				if (options.fix) {
					// fixLinks checks the repair preconditions before anything is written; it runs again
					// after promotion, since a promoted `Required` can hold links it then drops.
					const edited = new Set([
						...fixLinks(root()),
						...fixHeadings(root()),
						...fixLinks(root()),
					]);
					for (const line of [...edited].sort()) print(line);
				}
				const tree = checkout(root(), warn);
				const findings = check(tree.docs, tree.exists, {
					auditNames: options.stubs,
				});
				if (options.base !== undefined)
					findings.push(
						...landed(root(), options.base, { branch: options.branch }),
					);
				// A tree nested in another checkout, such as an example, has no stubs, risk file, or quest.toml of its own.
				// quest.toml applies at any checkout's root, as quest merge checks it, and outside any checkout, such as a
				// flake's source in the Nix store.
				const own = questRoot(resolve(root())) === resolve(root());
				const manifest = checkoutRoot(resolve(root())) === resolve(root());
				const risk = join(root(), RISK_FILE);
				const repository = [
					...(options.stubs && own ? stubFindings(root()) : []),
					...(own && existsSync(risk)
						? parseRiskFile(readFileSync(risk, "utf8")).problems
						: []),
					...(options.stubs && manifest
						? manifestProblems(workingTree(root()))
						: []),
					...(own ? pinProblems(root(), remoteTag) : []),
				];
				if (findings.length === 0 && repository.length === 0) {
					const count = collect(root()).length;
					print(theme ? theme.checked(count) : `quest: ${count} documents ok`);
					return;
				}
				for (const finding of findings) warn(formatFinding(finding));
				for (const problem of repository) warn(problem);
				code = 1;
			},
		);

	/** The local calendar date as `## Scheduled` writes it, `YYYY-MM-DD`. */
	const today = () => {
		const now = new Date();
		const pad = (n: number) => String(n).padStart(2, "0");
		return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
	};

	/** The quest document `path` names, as the tree writes it, as the shell completes it, or as a filesystem path. */
	const locate = (docs: Doc[], path: string): Doc | null => {
		const inside = withinRoot(root(), path);
		return (
			lookup(docs, path) ?? (inside === null ? null : lookup(docs, inside))
		);
	};

	/** Like `locate`, failing when `path` names no quest. */
	const find = (docs: Doc[], path: string): Doc => {
		const doc = locate(docs, path);
		if (doc === null)
			throw new Error(
				`${path} is not a quest document under ${under(root(), "quest")}`,
			);
		return doc;
	};

	/** Whether the tree passes `quest check`; otherwise report its findings and fail. */
	const valid = ({ docs, exists }: Snapshot): boolean => {
		const findings = check(docs, exists);
		for (const finding of findings) warn(formatFinding(finding));
		if (findings.length > 0) code = 1;
		return findings.length === 0;
	};

	/** `doc`'s own `## Waiting` items, then each epic above it holding some, nearest first, with its items under it. */
	const waitBlockers = (docs: Doc[], doc: Doc): Blocker[] => {
		const items = (d: Doc): Blocker[] =>
			waits(d).map((wait) => ({
				path: null,
				text: `Waiting: ${waitLine(wait)}`,
				blockers: [],
			}));
		const epics = ancestors(docs, doc.path)
			.map((epic) => ({
				path: epic.path,
				text: epic.path,
				blockers: items(epic),
			}))
			.filter((epic) => epic.blockers.length > 0);
		return [...items(doc), ...epics];
	};

	/** Print what blocks `doc`, its `## Waiting` items and its epics' included: the themed log on a terminal, else the blocker list with advice on stderr. */
	const explain = (docs: Doc[], doc: Doc, path: string) => {
		const found = [...blockers(docs, doc, today()), ...waitBlockers(docs, doc)];
		if (theme) {
			// The themed log already names every blocker; stderr keeps only the advice.
			for (const line of theme.blockers(
				new Map(docs.map((d) => [d.path, d])),
				doc,
				found,
			))
				print(line);
		} else {
			for (const blocker of found) {
				for (const line of renderBlocker(blocker)) print(line);
				warn(`blocked by ${label(blocker)}`);
			}
		}
		if (found.length > 0 && blockers(docs, doc, today()).length === 0) {
			// Only waits remain: settling them, not splitting the plan, is what lets it start.
			const outside = standingWaits(docs, doc).every(
				(wait) => !onMaintainer(wait),
			);
			warn(
				outside
					? `${path} is waiting on outside parties; once you verify each wait has cleared, claim it with \`quest start --cleared\`, or delete the cleared items on the default branch`
					: `${path} is waiting on the maintainer; settle each Maintainer item and delete it from '## Waiting' on the default branch before starting it`,
			);
		} else if (found.length > 0) {
			// Blocked is not a verdict on the whole plan: the piece of it that
			// does not need the blocker is split into its own quest.
			warn(
				`${path} is blocked; split any independently landable piece into its own quest (\`quest guide\`, Creation) rather than starting this one as it stands`,
			);
		}
	};

	/** A claim command's outcome: 0 when done, 3 when refused, and 1 for any other failure. */
	const settle = <T>(work: Promise<T>, done: (result: T) => number | void) => {
		pending = work.then(
			(result) => done(result) ?? 0,
			(error: unknown) => {
				warn(error instanceof Error ? error.message : String(error));
				if (error instanceof FixerAgentError) return error.exitCode;
				return error instanceof Refusal
					? 3
					: error instanceof InputError
						? 2
						: 1;
			},
		);
	};

	program
		.command("unblocked")
		.summary("Rank ready quests, or print what blocks one quest")
		.description(
			"Rank ready quests by milestone priority, distinct transitive dependents, then path order. " +
				"Given a path, print what blocks that quest instead.\n\n" +
				"A quest is ready only when neither it nor any epic above it, milestones included, has a ## Required " +
				"section or a ## Scheduled date after today's local date, and the ranking leaves out a ready quest " +
				"with a ## Waiting item on it or an epic above it (quest waiting lists those; quest start --cleared claims one whose " +
				"outside waits have cleared). Counts exclude structural epic membership " +
				"but include the quests an epic's ## Required holds back. Other prerequisites may remain for dependents. " +
				"Invalid trees fail before printing a ranking. Stderr names each quest or epic whose own ## Waiting section stalls " +
				"blocked quests: those with no future Scheduled date or wait of their own or above them, whose every " +
				"open Required quest is ready but held back by a wait, counted alone when that section holds all their waits and " +
				"jointly with other waits otherwise. The held quest may still have work of its own once its waits clear. Prints a count and path per line; --json prints an " +
				"ordered array of {path, dependents, hosts, size, role, arm, cohort, models, advise} objects, where hosts lists the operating systems " +
				"(linux, macos, windows) under the quest's ## Hosts, empty when it runs anywhere, role is the quest's model role " +
				"(code by default, or advice from ## Role or ## Audit), models ranks the {harness, model, effort} " +
				"entries that run the quest (quest models --role lists them), which quest agent start --size records, and advise is true when " +
				"a code quest draws pre-start `quest advise --quest <path>` (75% of L/XL, 25% of M, 0% of XS/S and advice quests). While a writer A/B runs, arm is A or B for " +
				"a code quest of a size that runs one, cohort names the A/B's cohort beside an arm, " +
				"and models opens with that arm's entry; the agent that runs it " +
				"records the arm and cohort with quest records route.\n\n" +
				"--unclaimed ranks the fetched upstream default branch's tree instead of the checkout, then drops " +
				"quests someone holds: a quest branch upstream, or an open PR from that branch in any repository. A " +
				"branch whose tip is a merged PR's head holds nothing, as quest start --help counts merged; any other closed, " +
				"unmerged PR's branch still does. A " +
				"GitHub remote's upstream is its repository, or the furthest parent up its fork chain reached " +
				"through parents whose default branch has quest/README.md, so a fork with its own quests is its own " +
				"upstream. The branches and PRs of the fork the remote pushes to count too. Each skipped quest, a held waiting one included, is listed on stderr with its PR and how long ago that PR was last " +
				"active, so a stale claim can be offered for takeover. A claim whose PR author cannot push to the upstream is a " +
				"contributor's: those are grouped under a line per author with their newest activity, so one answer can take " +
				"over all of them; where the reading token cannot see collaborator permissions, they are listed like the rest. " +
				"Off GitHub, only branches are checked. " +
				FORGE_READS +
				"Outside conditions are never checked.\n\n" +
				"Given a path, piped output lists its blockers, one per line with nesting indented, with an " +
				"explanation on stderr, its ## Waiting items and its epics' as Waiting: lines; no output means it is ready. On a terminal it prints a quest log instead: a " +
				"yellow ! for a ready quest, a grey ! for a blocked one, and each size label in its colour. Set " +
				"NO_COLOR to drop the colours. Exits 0 whether or not the quest is blocked; non-zero means the " +
				"command failed.",
		)
		.argument("[path]", "Quest to explain instead of ranking every ready quest")
		.option("--json", "Print a deterministic JSON array")
		.option(
			"--limit <count>",
			"Maximum number of ready quests to print",
			positiveInteger("limit"),
		)
		.option(
			"--unclaimed",
			"Skip quests with a claim branch or open PR, listing them on stderr",
		)
		.option(
			"--remote <name>",
			"Remote whose upstream holds the claims",
			"origin",
		)
		.action(
			(
				path: string | undefined,
				options: {
					json?: boolean;
					limit?: number;
					unclaimed?: boolean;
					remote: string;
				},
			) => {
				if (path !== undefined) {
					if (
						options.json ||
						options.limit !== undefined ||
						options.unclaimed
					) {
						throw new UsageError(
							"--json, --limit, and --unclaimed apply to the ranking; omit the path",
						);
					}
					const docs = load(root());
					explain(docs, find(docs, path), path);
					return;
				}
				const show = (quests: RankedQuest[], docs: Doc[]) => {
					for (const gate of gating(docs, today()))
						warn(
							`${gate.path}: its waits stall ${gate.alone} blocked quest(s) alone and ${gate.jointly} jointly with other waits; settle them, or ask whether those quests' ## Required links should become ## Related`,
						);
					const shown = quests.slice(0, options.limit);
					if (options.json) {
						const byPath = new Map(docs.map((doc) => [doc.path, doc]));
						print(
							JSON.stringify(
								shown.map((quest) => {
									const doc = byPath.get(quest.path)!;
									return {
										...quest,
										hosts: hosts(doc),
										size: size(doc),
										...questWriters(doc),
									};
								}),
							),
						);
						return;
					}
					if (theme)
						print(
							"Ready quests by milestone and downstream impact (other prerequisites may remain):",
						);
					for (const quest of shown)
						print(`${quest.dependents}\t${quest.path}`);
				};
				if (!options.unclaimed) {
					const tree = checkout(root(), warn);
					if (valid(tree)) show(unblocked(tree.docs, today()), tree.docs);
					return;
				}
				// Readiness comes from the upstream default branch, so a stale checkout cannot offer
				// a deleted quest or one whose prerequisite has since finished.
				const deps = claimDependencies();
				settle(
					(async () => {
						const up = await reach(root(), options.remote, deps);
						const refs = up === null ? null : upstreamRefs(root(), up.git);
						const tree =
							refs === null
								? checkout(root(), warn)
								: snapshot(root(), refs.base, warn);
						if (!valid(tree)) return null;
						const ranked = unblocked(tree.docs, today());
						// A `--cleared` claim leaves its waits on the base until it lands, so claims on ready
						// waiting quests are read too, to offer a stale one for takeover.
						const paths = ready(tree.docs, today());
						const branches = paths.map(questBranch);
						const holdings =
							up === null
								? []
								: (await held(root(), up, branches, refs?.branches)).claims;
						return { ranked, paths, holdings, docs: tree.docs };
					})(),
					(result) => {
						if (result === null) return 1;
						const byBranch = new Map(
							result.holdings.map((claim) => [claim.branch, claim]),
						);
						for (const line of skipped(
							result.paths,
							result.holdings,
							Date.now(),
						))
							warn(line);
						show(
							result.ranked.filter(
								(quest) => !byBranch.has(questBranch(quest.path)),
							),
							result.docs,
						);
					},
				);
			},
		);

	program
		.command("waiting")
		.summary(
			"List quests and draft PRs waiting on the maintainer or an outside party",
		)
		.description(
			"List every quest with a ## Waiting section and every open draft PR handed back with one: those " +
				"waiting on the maintainer first, then milestone priority, distinct " +
				"transitive dependents as quest unblocked counts them, ready before blocked, then path order, with " +
				"drafts after quests by PR number. A draft ranks as the quest its branch carries, or last when it " +
				"carries none. Each item opens with who acts, Maintainer: or an outside party such as moq-dev/moq:, " +
				"followed by the condition and how to check or advance it. Each item has a kind: a Maintainer: item " +
				"whose nested list marks one bullet (Recommended) is a decision, each bullet a choice written label or " +
				"label - description; Maintainer (action): and Maintainer (PC): items are actions, steps only the maintainer " +
				"can take, (PC) marking one only at their computers, such as a local login or a hardware check; every " +
				"other item is prose. A draft's item without a party is the maintainer's prose, with a warning when it " +
				"holds a choice list, which needs Maintainer: to become a decision; a draft's section " +
				"without items is one maintainer item holding its prose; a draft's malformed choice list reads as prose " +
				"with a warning naming the PR and line, since quest check never reads PR bodies.\n\n" +
				"Prints one line per item: dependents, the blocked quests the quest's own waits stall alone and " +
				"jointly with other waits (as quest unblocked's stderr reports them), ready or blocked (whether Required entries or a " +
				"future Scheduled date remain), the quest's path or the draft's URL, and the item with its qualifier and a " +
				"decision's choices. --json prints an ordered array of {path, pr, dependents, " +
				"ready, gates, waits, problems} objects (with `advise` on quest entries: true when a ready code quest draws pre-start `quest advise --quest`), where gates is {alone, jointly}, pr is the draft's URL or null, path is the " +
				"quest, the quest a draft carries, or null, and problems lists a draft's malformed choice lists as " +
				"{line, message}, empty for a quest, whose quest check rejects them. Each wait is {line, party, kind, text}, with party " +
				"Maintainer for an action; a decision adds choices: [{label, description, recommended}], description " +
				"null when absent, and its text leaves out its choice list; an action adds pc, true for Maintainer (PC):, and prose " +
				"carries pc: true for a draft's Maintainer (PC): item read as prose for its malformed choice list. " +
				"--maintainer keeps only the items the maintainer settles, and --no-pc drops every item with pc, " +
				"for a session away from the maintainer's computers; both filter before ranking, so order follows the items kept. " +
				"Invalid trees fail before printing. Whether another session holds a draft is never checked.\n\n" +
				"--check also reads what each listed item references (a decision's question, not its choices) and reports stale " +
				"references as evidence: GitHub PR and issue URLs in its text or link destinations, owner/repo#N, and bare #N " +
				"(in the repository an outside party such as moq-dev/moq: names, else the upstream), " +
				"looked up on GitHub with batched GraphQL queries per repository and over REST where GraphQL refuses; in a " +
				"draft's hand-back, /quest/... paths, checked against the fetched upstream default branch; and " +
				"YYYY-MM-DD dates or RFC 3339 timestamps a condition names with until, after, no earlier than, or " +
				"before (a date with no such word, as in Decided 2026-12-01, is history). Each wait then carries " +
				"evidence: [{kind, ref, detail}], kind pr-merged, pr-closed (unmerged), issue-closed, quest-done (the " +
				"upstream's last change to the path deleted it, unlike a move or a path never added), or date-passed (on or past it, strictly past it for after), ref the reference " +
				"as owner/repo#N, /quest/..., or the date as written, and detail what was seen; plain output adds a " +
				"column before the item listing each as kind ref, or - for none. Evidence shows a reference went " +
				"stale, never that the item's whole condition cleared. A PR or issue GitHub cannot show is left " +
				"unverified with a warning. --check reads GitHub on your token, and fails rather than skipping drafts " +
				"when the remote is missing, off GitHub, or unreadable; free-form outside conditions are never " +
				"checked.\n\n" +
				"Drafts are read from the open PRs of the remote's upstream, found as for quest unblocked " +
				"--unclaimed, using GH_TOKEN, GITHUB_TOKEN, or gh auth token. " +
				FORGE_READS +
				"Without the remote, off GitHub, or when the drafts cannot be read, it lists the quest tree's items alone " +
				"and warns that drafts were skipped.",
		)
		.option("--json", "Print a deterministic JSON array")
		.option("--maintainer", "Only items waiting on the maintainer")
		.option(
			"--no-pc",
			"Skip the steps only the maintainer's computers can take, Maintainer (PC): actions",
		)
		.option(
			"--limit <count>",
			"Maximum number of entries to print",
			positiveInteger("limit"),
		)
		.option(
			"--remote <name>",
			"Remote whose upstream holds the draft PRs",
			"origin",
		)
		.option(
			"--check",
			"Check referenced PRs, issues, quest paths, and dates, adding evidence to each item",
		)
		.action(
			(options: {
				json?: boolean;
				maintainer?: boolean;
				pc: boolean;
				limit?: number;
				remote: string;
				check?: boolean;
			}) => {
				const tree = checkout(root(), warn);
				if (!valid(tree)) return;
				const deps = claimDependencies();
				const kept = {
					maintainer: options.maintainer,
					pc: options.pc,
					limit: options.limit,
				};
				const listed = options.check
					? checkedWaiting(
							root(),
							options.remote,
							tree.docs,
							today(),
							Date.now(),
							kept,
							deps,
						)
					: openDrafts(root(), options.remote, deps).then((drafts) =>
							waiting(tree.docs, today(), { ...kept, drafts }),
						);
				settle(listed, (found) => {
					for (const quest of found)
						for (const problem of quest.problems)
							warn(
								`${quest.pr}: line ${problem.line}: '## Waiting' ${problem.message}; read as prose`,
							);
					if (options.json) {
						const byPath = new Map(tree.docs.map((doc) => [doc.path, doc]));
						print(
							JSON.stringify(
								found.map((entry) => {
									if (entry.pr !== null || entry.path === null) return entry;
									const doc = byPath.get(entry.path);
									const sized = doc === undefined ? null : size(doc);
									return {
										...entry,
										advise:
											doc !== undefined &&
											sized !== null &&
											preStartAdvice(doc.path, sized, questRole(doc)),
									};
								}),
							),
						);
						return;
					}
					if (theme)
						print(
							"Quests and drafts waiting, the maintainer's first, by milestone and downstream impact:",
						);
					for (const quest of found) {
						for (const wait of quest.waits) {
							const marker = options.check
								? `${evidenceColumn(wait.evidence)}\t`
								: "";
							print(
								`${quest.dependents}\t${quest.gates.alone}\t${quest.gates.jointly}\t${quest.ready ? "ready" : "blocked"}\t${quest.pr ?? quest.path}\t${marker}${waitLine(wait)}`,
							);
						}
					}
				});
			},
		);

	program
		.command("start")
		.summary("Claim a ready quest with a draft PR, or release that claim")
		.description(
			"Claim a ready quest: push an empty claim commit, built on the upstream default branch, to the quest's " +
				"branch (its path without .md), then open a draft PR from it right away, and print its URL, or the " +
				"branch off GitHub. A checkout on the default branch, such as the main clone, stays there: a second " +
				"line prints the directory to work in, the one matching where it ran, in a worktree on the claim's " +
				"branch: the one that already has the branch checked out, else a new one under .worktrees/ that " +
				"`quest worktree` owns. Whether a checkout is on the default branch is read from the repository the " +
				"claim was pushed to, a fork's own when it differs from its upstream's. Any other " +
				"checkout switches to the claim on a new local branch, or fast-forwards that branch when it is " +
				"checked out; when another worktree has the branch checked out, the checkout stays as it is and the " +
				"second line prints that worktree's directory to work in. A local branch the base holds, or whose tip a merged PR from it landed (a squash merge " +
				"leaves the base without its commits), starts over at the claim, keeping uncommitted changes; one " +
				"with commits past a merged PR's head is refused before the claim, rather than discarded. Any other " +
				"local branch left from an earlier attempt is not moved: the claim still succeeds, with a warning to " +
				"merge the claim commit into it.\n\n" +
				"Readiness comes from the fetched upstream default branch's tree, not the checkout. Fails on a tree " +
				"quest check rejects, which can hide a blocker. Refuses a blocked quest, a waiting one (one with a ## Waiting item on it " +
				"or an epic above it), one missing from the " +
				"upstream default branch, and one already held: a branch upstream or an open PR from that branch in " +
				"any repository. A branch whose tip is a merged PR's head holds nothing, and the claim replaces it " +
				"with a lease on that tip. A rejected push means someone else pushed the branch first. A branch named after the claim " +
				"branch's directory, or inside it, refuses the claim too, since git cannot hold both; the refusal names it " +
				"and whether it is a merged PR's head, and leaves it in place. A PR counts as merged when GitHub marks it so, " +
				"or when Kixel Quest's queue closed it with its landing comment, at the head the queue tested or the commit " +
				"that landed, with that commit on its base. When two PRs " +
				"race, as from forks, the earliest open PR keeps the claim; a later one is closed and its branch " +
				"deleted.\n\n" +
				"The remote's upstream holds claims: on GitHub, the furthest parent up its fork chain reached through " +
				"parents whose default branch has quest/README.md, or the remote's repository when its parent has " +
				"none, so a fork with its own quests claims on itself. A fork of that upstream pushes the branch to " +
				"itself and opens the PR on the upstream, and so does a remote that fetches from upstream but pushes " +
				"to a fork. A failed lookup of a parent's README is an error. Off GitHub, only the branch is pushed, " +
				"with a warning.\n\n" +
				"--cleared claims a waiting quest anyway once you have verified every outside party's wait on it and its epics " +
				"has cleared; it still refuses while any Maintainer item (a decision, an action, a PC step, or prose) remains, " +
				"since only the maintainer settles those, by deleting them on the default branch.\n\n" +
				"--release deletes the quest's branch on the remote, with a lease on its tip, and closes its PR, only " +
				"while that tip is still an empty commit.\n\n" +
				"Run by a lone Codex session (CODEX_THREAD_ID set without CLAUDE_CODE_SESSION_ID) whose start " +
				"Quest's hooks kept, it notes the claimed branch in $XDG_STATE_HOME/quest/started, so the session's " +
				"record names the PR though its rollout names only the branch it started on.\n\n" +
				"Uses GH_TOKEN, GITHUB_TOKEN, or gh auth token on GitHub. " +
				FORGE_READS.replace("these reads", "the check for an existing claim") +
				"Exits 0 when done, 3 when refused " +
				"(blocked, waiting, held, a branch in the way, or work on the branch), 2 for invalid arguments, and 1 for other " +
				"failures.",
		)
		.argument(
			"<quest>",
			"Quest to claim, as /quest/..., quest/..., or a filesystem path",
		)
		.option(
			"--release",
			"Release the claim instead: delete the empty claim branch and close its PR",
		)
		.option(
			"--cleared",
			"Claim a quest whose only ## Waiting items, on it and its epics, are outside parties' you verified have cleared",
		)
		.option("--remote <name>", "Remote to push the claim to", "origin")
		.action(
			(
				path: string,
				options: { release?: boolean; cleared?: boolean; remote: string },
			) => {
				const deps = claimDependencies();
				if (options.release) {
					settle(
						releaseQuest(
							root(),
							find(load(root()), path).path,
							options.remote,
							deps,
						),
						(released) => {
							print(`deleted ${released.branch}`);
							for (const url of released.closed) print(`closed ${url}`);
						},
					);
					return;
				}
				settle(
					(async () => {
						// Readiness comes from the upstream default branch the claim builds on, not the checkout.
						const at = await target(root(), options.remote, deps);
						const doc = locate(at.tree.docs, path);
						if (doc === null) throw notUpstream(find(load(root()), path).path);
						// A malformed tree can hide a blocker, as a misspelled `## Required` does.
						if (!valid(at.tree)) return 1;
						if (blockers(at.tree.docs, doc, today()).length > 0) {
							explain(at.tree.docs, doc, path);
							return 3;
						}
						// `--cleared` vouches only for outside parties' waits; a Maintainer item is settled on the default branch.
						const held = standingWaits(at.tree.docs, doc);
						if (
							held.length > 0 &&
							!(options.cleared && held.every((wait) => !onMaintainer(wait)))
						) {
							explain(at.tree.docs, doc, path);
							return 3;
						}
						return startQuest(
							root(),
							at,
							doc.path,
							doc.title?.text ?? doc.path,
							deps,
						);
					})(),
					(started) => {
						if (typeof started === "number") return started;
						try {
							noteClaim(process.env, started.branch);
						} catch (error) {
							// The claim stands; only its session's record may name no PR.
							warn(
								`cannot note ${started.branch} for this session's record: ${error instanceof Error ? error.message : String(error)}`,
							);
						}
						print(started.url ?? started.branch);
						if (started.worktree !== null) print(started.worktree);
					},
				);
			},
		);

	program
		.command("wait")
		.summary("Wait for pull request activity on GitHub")
		.description(
			"Wait for a review, comment or comment edit, review-thread reply, reaction to the PR or a review, push, merge, close, " +
				"merge-queue removal, disabled auto-merge or auto-merge left on a moved head, label change, or CI result. Polls every 5 minutes, and once more 30 seconds before the timeout; rate limits and longer GitHub poll intervals delay requests. No timeout by default.\n\n" +
				"Prints one plain line per event: timestamp (or commit SHA), type, actor, URL; the last line adds a resume cursor. " +
				"Reactions print as reacted:<content>, such as reacted:thumbs_up, and label changes as labeled:<name> or unlabeled:<name>. " +
				"The head's first failing required check prints as checks:failed, and every required check passing as checks:passed, " +
				"each once per head, with the required check's name as the actor and its details URL. " +
				"Results count as quest status counts them, so neutral and skipped results pass. " +
				"checks:passed waits until no check is pending, no finished job's GitHub Actions run is still going, no run read to replace a cancelled check is unfinished, and every check and workflow the base branch names is present, then names the last required check that passed. " +
				"Optional failures print separately as check:failed; a base branch requiring no checks requires them all. " +
				"When auto-merge stays enabled on a head other than the current one, which GitHub allows across a writer's push, " +
				"auto-merge:moved prints once per head, with the account that enabled it as the actor and a URL naming the head it " +
				"was enabled on, which it reads as quest status does. " +
				"Pass the final field of the last line to --since to resume without replaying events. " +
				"On timeout, the only line is a resume point for --since (a cursor, or the given --since, else the head SHA, or through Kixel Quest the time the wait started, if setup did not finish), so a retry with it still reports activity from the first wait.\n\n" +
				"Uses GH_TOKEN, GITHUB_TOKEN, or gh auth token. Label changes, replies, and reactions by that account are ignored. " +
				FORGE_READS.replace("these reads", "its polls") +
				"Through Kixel Quest, that account is the person its token names, and a timeout says how current its " +
				"index's last answer was. " +
				"Exits 0 for activity, 3 on timeout, 2 for invalid arguments, and 1 for other failures. " +
				"Issue-comment edits print as edited, including updates to older bot status comments. The account's own edits are ignored.\n\n" +
				"In an agent session, where CLAUDE_CODE_SESSION_ID or CODEX_THREAD_ID is set, the wait is logged under " +
				"$XDG_STATE_HOME/quest/waits for the session's record, named by the first activity's type, or by none on " +
				"timeout; a log it cannot write exits 1 after printing the activity.",
		)
		.argument("<pr>", PR_ARGUMENT)
		.option(
			"--since <point>",
			"ISO timestamp, branch-tip SHA, or resume cursor (default: current head push time)",
		)
		.option("--timeout <seconds>", "Maximum wait in seconds", positiveSeconds)
		.action((value: string, options: { since?: string; timeout?: number }) => {
			const pr = pullRequest(value, root());
			const started = new Date().toISOString();
			// An agent session's wait is logged for its record, named by the first activity, or by none on timeout.
			const logged = (until: string | null): boolean => {
				try {
					logWait({
						kind: pullWaitKind(until),
						start: started,
						end: new Date().toISOString(),
						until,
					});
					return true;
				} catch (error) {
					warn(error instanceof Error ? error.message : String(error));
					return false;
				}
			};
			const choice = {
				choose: (repository: Repository, deadline: number) =>
					forgeFor(repository, forgeDependencies("wait"), deadline),
			};
			pending = waitForActivity(pr, options, choice, {
				now: Date.now,
				sleep,
			}).then(
				(lines) => {
					for (const line of lines) print(line);
					return logged(lines[0]?.split(" ")[1] ?? null) ? 0 : 1;
				},
				(error: unknown) => {
					if (error instanceof WaitTimeout && error.cursor) print(error.cursor);
					warn(error instanceof Error ? error.message : String(error));
					if (error instanceof WaitTimeout) return logged(null) ? 3 : 1;
					return error instanceof InputError ? 2 : 1;
				},
			);
		});

	program
		.command("status")
		.summary("Print pull requests' current state on GitHub")
		.description(
			"Print a pull request's head, checks, merge state, reviews, reactions, and unresolved review threads " +
				"in one call. It reports facts; it does not decide whether the PR is ready. Given several PRs, it prints each in " +
				"order, each starting at its url line (with --json, one object per line), batching the reads they share, so one " +
				"call costs far less quota than a call per PR; any failed read fails the whole call.\n\n" +
				"Plain output prints one record per line, its type first and any free text (a check name or path) last: " +
				"url, author, state, draft, head, mergeable, merge-state, review-decision, review-record, risk, review-unrecorded, security-pass (only for a contributor's PR), auto-merge, merge-queue, " +
				"landing-stopped, and checks, whose state and counts follow the checks that count, pending while an open PR's base requires a check or workflow nothing reports; review-record gives whether the review that counts " +
				"covers the head, as current, diff-identical (git diff <base>...<head> prints the same as for the head it reviewed, or the head only merged the base since, each merge the clean merge of its parents, quest conflicts resolved as quest resolve does), " +
				"stale, or unknown when the forge cannot compare them, or - when none counts, then the head it reviewed, then local-review or no-local-review for whether a local reviewer's round passed it. " +
				"The review that counts, through Kixel Quest or from GitHub alike, is the newest passing quest review commit status a user who can push set on a commit of the PR whose diff from the base is the head's, or that the head only merged the base since, " +
				"as the land gate reads it: current when it is on the head, diff-identical on another such commit, stale when only an older diff passed, unknown when GitHub cannot compare them, " +
				"and - when a later failing status on the head's diff, a non-writer's status, or one bound to another base counts for none (with a warning saying why when read from GitHub, as with QUEST_FORGE=github), " +
				"and stale, with a warning, once the PR is open and RISK.md at the base's tip is not the file the status names; " +
				"review-unrecorded gives the counted quest review status whose run passed but whose Kixel Quest post is not yet stored, so it stays failing: its commit, " +
				"awaiting-record when no writer's post names it, recorded when one is stored but the success status was refused, or unknown when read from GitHub, " +
				"then free text: the outcome and the fix, to rerun quest review with the base it reviewed against (QUEST_USER_ASKED=1 and --accept <reason> again for an acceptance, which is never saved) in the checkout that reviewed it, " +
				"or - when none; security-pass gives a contributor's security pass: clear or failed as a writer's quest review status on the head itself attests it for the PR's current body, " +
				"stale-body once the body changed since, missing when no such status names one, or exempt for a bot's head in the base repository, which needs no pass (quest merge --land, quest land, and the land fixer reread it live and refuse all but clear or exempt); risk gives the review's risk " +
				"tier, the same state for its head, the tier its classifier set, and the " +
				"reason last, - when none counts; the status carries the final tier but not the classifier's tier or the reason, which print -; auto-merge gives its method, who enabled it and when, and the head it was " +
				"enabled on, which differs from head once a push follows, as GitHub keeps auto-merge across a writer's " +
				"push (- when it cannot be told: a quest land pin names it, and otherwise the head branch's push " +
				"activity, which GitHub lists up to minutes late); landing-stopped is the latest exit from the merge queue, auto-merge, or " +
				"quest land's queue, with the reason (such as merge_conflict, failed_checks, manual, or manually_disabled), " +
				"actor, and time, until the PR enters the merge queue or auto-merge again; author gives the PR author's login and whether they can push to " +
				"the base, write or read (an owner, or a collaborator whose permission allows it; a bot or anyone else reads), or - when the forge does not say, " +
				"where QUEST_FORGE=github asks GitHub; read marks a contributor's PR. Then " +
				"a check line per failing or pending check, marked required or optional, counting only each check's latest run (by name, app, and workflow file) " +
				"and dropping a cancelled check once a newer GitHub Actions run of its workflow exists on the head (reading the head's " +
				"workflow runs, which needs Actions read access); a required check or workflow nothing reports prints as pending required " +
				"expected, with its name, followed by (from app <id>) when the requirement names an app, or the workflow's repository and path, as owner/name:path; a review line per " +
				"reviewer's latest review, marked current or stale against the head; a checkpoint line per bot " +
				"reviewer that approves or requests changes, its round, and its review, when that review is of the " +
				"head, while its latest verdict on the head is neither an approval nor a dismissal, and ends its third, sixth, ... round (one commit it reviewed), as " +
				"where /quest-review stops; a reacted:<content> line per " +
				"reaction on the PR or a review; a thread line per unresolved review thread, led by its node ID; a " +
				"signal line per finding or decision that holds the head from landing (see the README). " +
				"When Kixel Quest publishes a repository slug, a short-url line ends each PR's lines. " +
				"A missing value prints as -, and a line break inside a value as \\n. --json prints the same PR facts as one deterministic object per PR, one per line.\n\n" +
				"Uses GH_TOKEN, GITHUB_TOKEN, or gh auth token. " +
				FORGE_READS.replace("these reads", "the read") +
				"Exits 0 for any PR state, 2 for invalid arguments, " +
				"and 1 for other failures.",
		)
		.argument("<pr...>", PR_ARGUMENT)
		.option("--json", "Print a deterministic JSON object per PR")
		.action((values: string[], options: { json?: boolean }) => {
			const prs = values.map((value) => pullRequest(value, root()));
			pending = pullStatuses(prs, forgeDependencies(), !options.json).then(
				(found) => {
					for (const { status, shortUrl } of found) {
						if (options.json) print(JSON.stringify(status));
						else for (const line of statusLines(status, shortUrl)) print(line);
					}
					return 0;
				},
				(error: unknown) => {
					warn(error instanceof Error ? error.message : String(error));
					return 1;
				},
			);
		});

	const OWNERSHIP =
		"Before a session pushes to an existing PR, it runs iterate and hands back any hold with " +
		"release. On GitHub, a taken PR carries the quest:active label; iterate prints a hold token, the ID of the timeline " +
		"event that added it, since sessions often share an account. A command refuses while a quest:active " +
		"label it holds no token for is on the PR, and while the PR is merged, closed, or a draft its starter still " +
		"holds (one whose body has no Waiting heading). A refusal names the holder's label and age, never its " +
		"token; status shows the token, and releasing a stale hold with it is the user's choice. Given a token, a command refuses " +
		"unless the token is still the latest add of its label. When two sessions add the label at once, the " +
		"first added keeps the PR; GitHub records no event when a label already on the PR is added again, so two " +
		"takes within the same moment are not told apart.\n\n" +
		FORGE_WRITES +
		"Exits 0 when done, 3 when refused, 2 for invalid arguments, and 1 for other failures.";
	const printToken = (work: Promise<Hold | null>) =>
		settle(work, (hold) => (hold ? print(hold.token) : undefined));

	program
		.command("iterate")
		.summary(
			"Take a PR to work on it, such as to settle its decisions, fix CI and review findings, and push",
		)
		.description(
			"Take a PR to work on it, such as to settle its decisions, fix CI and review findings, and push. " +
				"Given the token of a hold this session already has, it keeps that hold. A GitHub fork author " +
				"who cannot set labels can proceed on their own unheld PR without a token: iterate prints a " +
				`notice to stderr and nothing to stdout.\n\n${OWNERSHIP}`,
		)
		.argument("<pr>", PR_ARGUMENT)
		.argument("[token]", "Hold token this session already has")
		.action((value: string, token: string | undefined) => {
			const { pull, writes } = located(value);
			printToken(writes.hold(pull, token ?? null));
		});

	program
		.command("ready")
		.summary("Hand a PR this session holds to reviewers")
		.description(
			"Hand a PR this session holds to reviewers: remove the body's Waiting section and mark a " +
				"draft ready for review. The hold stays; it prints the token again. Without a token, it only marks " +
				`a draft ready, refusing while any session holds the PR, and prints nothing.\n\n${OWNERSHIP}`,
		)
		.argument("<pr>", PR_ARGUMENT)
		.argument("[token]", "Hold token printed by iterate")
		.action((value: string, token: string | undefined) => {
			const { pull, writes } = located(value);
			printToken(writes.ready(pull, token ?? null));
		});

	program
		.command("merge")
		.summary("Land a PR's reviewed head")
		.description(
			"Land a PR's reviewed head: enable auto-merge bound to the full head SHA --land names, or merge at " +
				"once when nothing is left to wait for. It takes no label: the auto-merge or merge-queue entry it " +
				"creates is the queue signal. Prints 'queued', 'armed', or 'merged' followed by the full head SHA. " +
				"Disarm an existing auto-merge request and try again if its head differs or cannot be verified, or if the Quest queue requires a missing pin. " +
				"A Quest-managed queue is signaled by arming auto-merge. It refuses while a session holds the PR, so release your own hold " +
				"first, once the head has moved, and while the latest run of any check on the head failed, required " +
				"or not, naming each; a pending or absent check does not block. While the base requires an approval the PR " +
				"lacks (GitHub's review decision is review_required or changes_requested), it only arms auto-merge, which waits " +
				"for it, and refuses where nothing would wait, since an admin's token merges or enqueues past the requirement. It refuses a head on which quest check " +
				"--no-stubs --base <base> --branch <head branch> finds anything, read from git objects fetched from the base repository, " +
				"so nothing from the head runs, except findings the base or the head's merge base with it already has in a list entry or line the head left unchanged; a head without quests skips it when the base or its merge base has none, and one whose quest documents cannot be read is refused. It also refuses a head whose quest.toml quest check reports, which --no-stubs skips. It refuses a PR body that closes an issue whose quest survives the merge, including moved quests. It also refuses while an unanswered finding on the head from an online reviewer " +
				"whose check the base requires, or a newer comment opening with 'Maintainer decision', holds it. It uses the method --squash or --rebase names, refusing one " +
				"the repository disallows; otherwise the only method the repository allows, or else a merge commit. " +
				"On a base with GitHub's merge queue, which applies its own method, it enqueues that head, or arms " +
				"auto-merge bound to it while required checks may be pending; a head behind the base is enqueued as " +
				"is, and a head GitHub refuses to enqueue fails, to be fixed and landed again. On a base " +
				`that requires the \`${LAND_CHECK}\` check, it queues the PR for \`quest land\` instead: auto-merge ` +
				"whose commit body pins the head, with the method named, else squash, else any method the " +
				"repository and the base's rulesets allow, as only a queue signal, since quest land applies its own " +
				"method. On an ungated base with auto-merge disabled, it refuses " +
				"unless --direct is passed, which merges at once without waiting for pending checks. Follow the repository landing instructions in CONTRIBUTING.md or " +
				"AGENTS.md; never retry with --direct unless the user asks. GitHub keeps auto-merge across a " +
				"writer's push, so disable it before pushing to the PR; quest status and quest wait report a head " +
				"that moved since auto-merge was enabled.\n\n" +
				"It refuses when quest runs from the source of the checkout --root names (bun packages/cli/src/bin.ts, or a build there): a PR's own build never lands it, so run an installed quest.\n\n" +
				OWNERSHIP,
		)
		.argument("<pr>", PR_ARGUMENT)
		.requiredOption("--land <sha>", "Land this full 40-character head SHA")
		.addOption(new Option("--squash", "Squash and merge").conflicts("rebase"))
		.option("--rebase", "Rebase and merge")
		.option(
			"--direct",
			"Merge at once when repository auto-merge is disabled; wait for checks to pass first",
		)
		.action(
			(
				value: string,
				options: {
					land: string;
					squash?: boolean;
					rebase?: boolean;
					direct?: boolean;
				},
			) => {
				if (!/^[\da-f]{40}$/i.test(options.land))
					throw new UsageError("--land needs a full 40-character SHA");
				// The URL names the PR whatever --root is, so the head it pins is checked as well.
				if (
					runsFromCheckout(root(), out.entry) ||
					runsFromHead(options.land, out.entry)
				)
					throw new UsageError(OWN_MERGE);
				const { pull, writes } = located(value);
				const method = options.squash
					? "squash"
					: options.rebase
						? "rebase"
						: null;
				settle(
					writes.pick(pull, {
						head: options.land,
						method,
						direct: options.direct ?? false,
					}),
					({ outcome, head }) => out.stdout(`${outcome} ${head}\n`),
				);
			},
		);

	const landCommand = program
		.command("land")
		.summary("Land queued PRs through a host daemon");
	landCommand
		.command("fix")
		.description(
			"Run a mechanical agent fix inside the credential-free fixer container; write quest-land-result.json, whose optional comments the daemon posts. Runs Claude Code with no user or project configuration; model endpoint and client key: ANTHROPIC_BASE_URL and ANTHROPIC_API_KEY. When the daemon left .git/quest-land-generate.json, runs no agent: it runs the base's [land.generated] command on the generate branch and commits the declared paths there.",
		)
		.argument("<log>", "Full failure log exposed by the wrapper")
		.argument("<prs...>", "PR numbers with pr-<n> branches")
		.option("--agent <executable>", "Agent executable", "claude")
		.option(
			"--model <id>",
			"Agent model, passed to default Claude Code; the result records the model its output names, else this",
		)
		.option(
			"--agent-arg <argument>",
			"Replace default claude -p arguments (repeatable)",
			(value: string, previous: string[]) => [...previous, value],
			[] as string[],
		)
		.addOption(
			new Option(
				"--effort <level>",
				`Default Claude Code's effort (default: $${EFFORT_VARIABLE}, or medium)`,
			).choices(EFFORTS),
		)
		.action(
			(
				log: string,
				prs: string[],
				options: {
					agent: string;
					agentArg: string[];
					model?: string;
					effort?: string;
				},
			) => {
				settle(
					fix(
						root(),
						log,
						prs.map(Number),
						options.agent,
						options.agentArg.length ? options.agentArg : undefined,
						options.model,
						options.effort ?? (process.env[EFFORT_VARIABLE] || "medium"),
					),
					() => print("fixer result written"),
				);
			},
		);
	landCommand
		.command("watch")
		.description(
			"Watch the base's queue as a daemon, one per base branch of a repository, resolved once at startup from --base or the default branch: GitHub's merge queue where the base's rules have a merge_queue rule, otherwise the watcher's own serial queue, decided again each full pass from GET /rules/branches/<base>, so enabling GitHub's queue switches the watcher with no host change; a pass that cannot read the rules does nothing. It polls every 60s when idle and adapts to 5-10s (backing off on low API quota) while a queue build or fixer is active, using lightweight ETag-revalidated check reads between 60s full passes on the own queue. On GitHub's queue, read the base's open PRs and the merge queue's removals since the last pass, and comment once on each PR the queue dropped unmerged, naming GitHub's reason and, for a failed `merge_group` build, the failing jobs and their logs' tails. A failed build or a conflict is recorded for the land fixer; a push since the removal, a person's removal, or an unknown reason ends the pick. A PR whose auto-merge was armed, by a writer or by the watcher, that is ready (its required checks passed and it does not conflict) but that GitHub never added to the queue is enqueued at the head auto-merge was armed on, never at a head pushed since. A pick is the latest enqueue by anyone, the App included (as for Dependabot's PRs), except the App's enqueues of heads the watcher itself put back in the queue for the pick. A queued or armed PR whose head draws a signal, an unanswered finding from an online reviewer whose check the base requires or a newer maintainer decision, is taken out of the queue and its auto-merge disarmed, with a comment; the own queue ejects it, and the fixer hands it back rather than re-enqueue it, counting those on the head its fix replaced. " +
				`The own queue, for a base that requires the unreported \`${LAND_CHECK}\` check so GitHub never merges a pick itself, reads its picks from GitHub: PRs whose auto-merge \`quest merge --land\` armed pinned to their head, in arming order, ejecting with a comment each one that cannot land, such as a moved head, requested changes, or unresolved conversations. It tests one at a time: it merges the base into the pick with the quest merge driver, pushes that to quest-queue/<base>/<number>, which the repository's queue workflow builds on push, and waits for the base's required checks other than \`${LAND_CHECK}\` on it, at most --timeout minutes once a workflow run starts or a required check reports. A push with neither within 5 minutes is pushed again, up to 2 times, then held with a stalled check rather than dropped. A pass lands a passing pick with --method, only while the base is still the one it tested; a moved base rebuilds it. It lease-pushes the tested merge to the PR's head and lands it with GitHub's merge API pinned to that head, verifying the landed tree is the tested one, or, when the PR's branch refuses the push, fast-forwards the base to the tested commit and closes the PR with a comment linking it. A failed or timed-out build, or a conflict, disarms the PR's auto-merge and comments with the failing jobs, as GitHub's queue removes a PR, and is recorded for the land fixer; a re-enqueue arms auto-merge again, at the back. A writer's push, a person disarming auto-merge, or a hold ends the build. Each pick carries an informational \`quest queue\` check run with its position, the build in progress and its run, and the outcome. Queue branches go once their pick lands or leaves, and those an earlier process left are pruned on its first pass. ` +
				"With --fixer, a conflict, or a failed build whose log names a dangling quest link, is first merged with the base by the quest merge driver, needing no fixer when the merge is clean (for the failed build, only when it drops a link to a quest the base finished and leaves none dangling); a failed build whose every failing job failed before any workflow step ran, with its runner reporting a full or read-only disk or its job-started hook a warning, is re-enqueued unchanged without the fixer, and two different PRs failed so by one runner within 30 minutes pause taking dropped PRs for 30 minutes; otherwise the fixer runs in the background on the failure, at most --fixer-jobs at once, oldest removal first. A fixed or merged head is lease-pushed and recorded in Review, and each fixed, merged, or flaky head is re-enqueued at the back of the queue (or armed with auto-merge while its checks run). The pick keeps going while each round makes progress: a round with no new commit for a failure that isn't flaky, the failure a fix addressed recurring right after it, three flaky or base rounds in a row, or a second runner-environment round hand it back, as does the fixer, with a comment. State keeps each removal handled, so a restart neither misses nor repeats one, each removal's full log, the fixer's jobs, each pick's rounds, and the own queue's build. It holds a lock on its checkout's repository and base and one on its state directory, so two watchers never run beside each other on one base, while daemons on different bases run side by side, each with its own clone. On GitHub's queue the App needs `actions: read` for the logs, `merge_queues: write` to enqueue, `checks: read` and `statuses: read` to tell a required reviewer's findings from an optional one's, and with a fixer `contents: write` to arm auto-merge and push, and `workflows: write` to push fixes that touch workflows. The own queue's App needs `contents: write`, `pull_requests: write`, `actions: write` to read logs and cancel builds, `checks: write`, `administration: read`, `workflows: write` for heads that touch workflows, and a bypass of the base's ruleset.",
		)
		.option("--base <branch>", "Base branch (default: repository default)")
		.addOption(
			new Option(
				"--method <method>",
				"On the own queue, land each PR as a squash commit or a merge commit",
			)
				.choices(["squash", "merge"])
				.default("squash"),
		)
		.option(
			"--timeout <minutes>",
			"On the own queue, drop a build still running after this long",
			positiveInteger("timeout"),
			60,
		)
		.option(
			"--state <path>",
			"Private daemon state directory (default: <owner>-<repo>@<base> under $STATE_DIRECTORY or the XDG state home)",
		)
		.requiredOption("--app-id <id>", "GitHub App id")
		.option(
			"--fixer <command>",
			"Credential-free fixer wrapper executable, called with the failure log and the PR number (60 minutes from its admission line, 120 in total), reporting its own failure on descriptor 3",
		)
		.option(
			"--fixer-jobs <count>",
			"Most fixer jobs to run at once",
			positiveInteger("fixer-jobs"),
			2,
		)
		.addOption(
			new Option(
				"--fixer-effort <level>",
				`The fixer's effort, passed to the wrapper in $${EFFORT_VARIABLE}`,
			)
				.choices(EFFORTS)
				.default("medium"),
		)
		.option(
			"--fixer-tag <pattern>",
			"Fetch the tags matching this pattern (repeatable), such as `deploy-*`, from GitHub into each fixer checkout, so checks that read them, such as which commit is deployed, run there as in the queue's build",
			refPattern("tag", "deploy-*", 1),
			[] as string[],
		)
		.option(
			"--fixer-branch <pattern>",
			"Fetch the branches matching this pattern (repeatable), such as `release`, from GitHub into each fixer checkout as `origin/<branch>`, so checks that diff against them run there as in the queue's build; the base is always there as `origin/<base>`",
			refPattern("branch", "release"),
			[] as string[],
		)
		.option(
			"--gate <command>",
			"With --bump, the credential-free launcher that runs a target's landed .githooks/pre-push on its bump when the target's base requires no check: run in a checkout of the bump with `base` and `origin/<default branch>` at the default branch, with Git's pre-push arguments (origin and the target's URL) and the branch-update record on stdin; exit 0 passes, any other status fails, 124 for its runtime limit; a failure whose log says the disk is full, or with the state directory's filesystem under 4 GiB free, is the host's, retried on the same head with a backoff doubling from one pass, and the sixth in a row fails the bump",
		)
		.option(
			"--refuse-forks",
			"On the own queue, eject each pick whose head is in a fork, or in a deleted repository, before pushing its build, so a fork's code never reaches a private queue runner",
		)
		.option(
			"--bump",
			"Keep this repository's flake input, in every other repository the App is installed on whose flake.lock locks this repository through exactly one root input, at this repository's base: each pass opens or updates that repository's quest-bump PR as the App and lands it, or leaves one touching a high path for a quest review and a maintainer's pick",
		)
		.action((options: WatchOptions) => {
			const origin = readRemote(root(), "origin");
			const repository = origin && remoteRepository(origin).repository;
			if (!repository)
				throw new Error("origin must name a github.com repository");
			pending = watch(root(), repository, options, warn).then(
				() => 0,
				(error: unknown) => {
					warn(error instanceof Error ? error.message : String(error));
					return 1;
				},
			);
		});
	landCommand
		.command("regate")
		.description(
			"Ask the `quest land watch --bump` daemon of this checkout's repository to run its gate again on a target's failed bump at its exact head, with no new push, such as once a gate host that ran out of disk has room. It leaves a request file in the watcher's state directory, which the watcher's next pass applies only when the target's bump is failed for the current release on <pr> and both its recorded head and the PR's live head are <sha>; it then retries the bump as `checking` with no host-fault attempts counted. The watcher deletes each request it applies or refuses and prints which, with why for a refusal.",
		)
		.argument(
			"<repository>",
			"Target repository, as owner/repo",
			(value: string) => {
				const [owner, repo, ...rest] = value.split("/");
				if (!owner || !repo || rest.length > 0)
					throw new InvalidArgumentError("expected owner/repo");
				return { owner, repo };
			},
		)
		.argument("<pr>", "The target's bump PR number", positiveInteger("pr"))
		.argument("<sha>", "The bump's full head commit SHA", (value: string) => {
			if (!/^[0-9a-f]{40}$/.test(value))
				throw new InvalidArgumentError(
					"expected a full 40-character commit SHA",
				);
			return value;
		})
		.option(
			"--base <branch>",
			"The watcher's base branch (default: origin/HEAD as last fetched)",
		)
		.option(
			"--state <path>",
			"The watcher's state directory (default: as quest land watch resolves it in this shell; a watcher under systemd's StateDirectory needs its path here)",
		)
		.action(
			(
				target: Repository,
				pr: number,
				sha: string,
				options: { base?: string; state?: string },
			) => {
				let state = options.state;
				if (!state) {
					const origin = readRemote(root(), "origin");
					const repository = origin && remoteRepository(origin).repository;
					if (!repository)
						throw new Error("origin must name a github.com repository");
					const base =
						options.base ||
						tryGit(root(), [
							"symbolic-ref",
							"--quiet",
							"--short",
							"refs/remotes/origin/HEAD",
						])
							.stdout.trim()
							.replace(/^origin\//, "");
					if (!base)
						throw new Error("origin/HEAD is unset: pass --base or --state");
					state = defaultState(repository, base);
				}
				print(requestRegate(resolve(root(), state), { target, pr, head: sha }));
			},
		);

	program
		.command("release")
		.summary("Hand back a PR by removing the label a hold token holds")
		.description(
			"Hand back a PR by removing the quest:* label a hold token holds. Refuses when the token is not the " +
				"latest add of that label, since another session holds it now. A label already off the PR counts as " +
				"released, with a warning. Unlike the other PR state commands, it works on a merged or closed PR.\n\n" +
				OWNERSHIP,
		)
		.argument("<pr>", PR_ARGUMENT)
		.argument("<token>", "Hold token printed when the label was taken")
		.action((value: string, token: string) => {
			const { pull, writes } = located(value);
			settle(writes.release(pull, token), (hold) =>
				print(`released ${hold.label}`),
			);
		});

	const pr = program
		.command("pr")
		.summary(
			"Read, open, edit, and comment on pull requests, and resolve their review threads",
		)
		.description(
			"Read, open, edit, and comment on pull requests, and resolve their review threads, as gh pr " +
				"does, with its flags.\n\n" +
				FORGE_WRITES +
				"Exits 0 when done, 3 when refused, 2 for invalid arguments, and 1 for other failures.",
		);
	pr.command("view")
		.description(
			"Print a PR's title, body, comments, reviews, and review threads with their comments, resolved ones " +
				"included. Plain output prints url, state, draft, author, and title lines, followed by a short-url line when " +
				"Kixel Quest publishes a repository slug. Each post comes after a -- " +
				"line, as a header line and its text: the body under a body line, each comment " +
				"(comment <author> <time> <url>) and review (review <state> <reviewer> <time> <url>) by time, and each " +
				"review thread (thread <id> current|outdated resolved|unresolved <path>:<line>) followed by its " +
				"comments. " +
				"--json prints the PR facts as one deterministic object. It reads GitHub itself, through Kixel " +
				"Quest where it serves the repository, never its index, so a comment shows once GitHub's webhook for it arrives.",
		)
		.argument("<pr>", PR_ARGUMENT)
		.option("--json", "Print a deterministic JSON object")
		.action((value: string, options: { json?: boolean }) => {
			const pull = pullRequest(value, root());
			settle(
				(async () => {
					const forge = await forgeFor(pull, forgeDependencies());
					const { value: view } = await forge.view(pull);
					return {
						view,
						shortUrl:
							!options.json && forge instanceof KixelQuestForge
								? await forge.shortUrl(pull)
								: undefined,
					};
				})(),
				({ view, shortUrl }) => {
					if (options.json) print(JSON.stringify(view));
					else for (const line of viewLines(view, shortUrl)) print(line);
				},
			);
		});
	pr.command("list")
		.description(
			"List the open PRs with the paths each changes, of the upstream that holds origin's claims, on " +
				"GitHub: what gh pr list --json number,url,files gives, without its cap of 100 files " +
				"a PR; it fails on a PR with 3,000 files or more, which GitHub cuts. Plain output prints a file <url> <path> line per " +
				"changed path, by PR number, so a grep for a path names the PRs changing it. --json prints a deterministic " +
				"array by number, listing a PR without files too, of {number, url, draft, base, headRef, headSha, author, " +
				"updatedAt, mergeable, handedBack, hold, holdTakenAt, autoMerge, inMergeQueue, reviewStatus, files}: " +
				"mergeable is mergeable, conflicting, or unknown; handedBack means the body has ## Waiting; hold is " +
				"quest:active or null, and holdTakenAt when that label was last added, null if unread; reviewStatus is the " +
				"head's raw quest review commit status, {state, description} or null, advisory only, since quest status " +
				"decides whether a review counts.",
		)
		.option("--json", "Print a deterministic JSON array")
		.action((options: { json?: boolean }) => {
			settle(
				(async () => {
					const up = await upstream(
						root(),
						requireRemote(root(), "origin"),
						claimDependencies(),
					);
					if (up.github === null)
						throw new InputError(
							"origin does not name a github.com repository",
						);
					// Verifies a search, so it reads GitHub itself, through Kixel Quest where it serves the repository, never an index.
					return (await up.github.forge()).files(up.github.repository);
				})(),
				({ value: pulls }) => {
					if (options.json) print(JSON.stringify(pulls));
					else for (const line of pullFileLines(pulls)) print(line);
				},
			);
		});
	const bodyOptions = (command: Command) =>
		command
			.addOption(
				new Option("-b, --body <text>", "Body text").conflicts("bodyFile"),
			)
			.option(
				"-F, --body-file <file>",
				"Read the body from a file, or - for stdin",
			);
	/** The body the options give, `null` when they give none. */
	const body = (options: { body?: string; bodyFile?: string }): string | null =>
		options.body ??
		(options.bodyFile === undefined
			? null
			: readFileSync(options.bodyFile === "-" ? 0 : options.bodyFile, "utf8"));
	bodyOptions(
		pr
			.command("create")
			.description(
				"Open a PR from a branch already pushed to the remote, onto its default branch unless --base names " +
					"another, and print its URL. The remote's upstream holds it, as quest start finds it: on GitHub, a " +
					"fork's PR opens on the repository it came from.",
			)
			.requiredOption("-t, --title <title>", "Title")
			.option(
				"-B, --base <branch>",
				"Branch to merge into (default: the upstream's default branch)",
			)
			.option(
				"-H, --head <branch>",
				"Branch to merge from (default: the current branch)",
			)
			.option("-d, --draft", "Open it as a draft")
			.option("--remote <name>", "Remote the branch was pushed to", "origin"),
	).action(
		(options: {
			title: string;
			body?: string;
			bodyFile?: string;
			base?: string;
			head?: string;
			draft?: boolean;
			remote: string;
		}) => {
			const text = body(options);
			if (text === null) throw new UsageError("pass --body or --body-file");
			const branch = options.head ?? currentBranch(root(), "--head");
			settle(
				(async () => {
					const up = await upstream(
						root(),
						requireRemote(root(), options.remote),
						claimDependencies(),
					);
					if (up.github === null)
						throw new Error(`${options.remote} is not on GitHub`);
					const { repository, head, defaultBranch } = up.github;
					return up.github.writes().open({
						repository,
						head,
						branch,
						base: options.base ?? defaultBranch,
						title: options.title,
						body: text,
						draft: options.draft ?? false,
					});
				})(),
				(opened) => print(opened.url),
			);
		},
	);
	bodyOptions(
		pr
			.command("edit")
			.description("Replace a PR's title, body, or both.")
			.argument("<pr>", PR_ARGUMENT)
			.option("-t, --title <title>", "New title"),
	).action(
		(
			value: string,
			options: { title?: string; body?: string; bodyFile?: string },
		) => {
			const change = { title: options.title ?? null, body: body(options) };
			if (change.title === null && change.body === null)
				throw new UsageError("pass --title, --body, or --body-file");
			const { pull, writes } = located(value);
			settle(writes.edit(pull, change), () => undefined);
		},
	);
	bodyOptions(
		pr
			.command("comment")
			.description(
				"Comment on a PR, or reply in a review thread with --thread, naming the thread's ID as quest status " +
					"prints it, and print the comment's URL.",
			)
			.argument("<pr>", PR_ARGUMENT)
			.option("--thread <id>", "Reply in this review thread"),
	).action(
		(
			value: string,
			options: { thread?: string; body?: string; bodyFile?: string },
		) => {
			const text = body(options);
			if (text === null) throw new UsageError("pass --body or --body-file");
			const { pull, writes } = located(value);
			settle(
				writes.comment(pull, { body: text, thread: options.thread ?? null }),
				(url) => print(url),
			);
		},
	);
	pr.command("resolve")
		.description(
			"Resolve review threads, each named by its ID as quest status prints it.",
		)
		.argument("<pr>", PR_ARGUMENT)
		.argument("<threads...>", "Review thread IDs")
		.action((value: string, threads: string[]) => {
			const { pull, writes } = located(value);
			settle(
				(async () => {
					for (const thread of threads) await writes.resolve(pull, thread);
				})(),
				() => undefined,
			);
		});

	const worktree = program
		.command("worktree")
		.description(
			"Reserve disk for Git checkouts, release it by pruning their scratch in place, and remove finished ones",
		);
	const merged = forgeMerged(claimDependencies());
	const state = () =>
		new Worktrees(undefined, undefined, {
			merged,
			inUse: (path) => agentHeld(path),
		});
	const record = (value: unknown) => print(JSON.stringify(value));
	const settled = (result: Promise<unknown>) => {
		pending = result.then(
			(value) => {
				record(value);
				return 0;
			},
			(error: unknown) => {
				warn(error instanceof Error ? error.message : String(error));
				return 1;
			},
		);
	};
	worktree
		.command("status")
		.description("Print the checkouts as JSON")
		.action(() => record(state().status()));
	worktree
		.command("create <name>")
		.description(
			"Create an exclusively owned detached Git worktree under .worktrees/",
		)
		.requiredOption(
			"--reserve <bytes>",
			"Checkout and expected build growth in bytes",
			positiveInteger("bytes"),
		)
		.option("--ref <ref>", "Initial Git revision", "HEAD")
		.option(
			"--scratch <path...>",
			"Ignored paths release deletes, such as dependencies and build output; they must hold no tracked files",
			[],
		)
		.action(
			(
				name: string,
				options: { reserve: number; ref: string; scratch: string[] },
			) =>
				settled(
					state().create(
						root(),
						name,
						options.reserve,
						options.ref,
						options.scratch,
					),
				),
		);
	worktree
		.command("run")
		.summary(
			"Run a command in a checkout, then release it once every process stops",
		)
		.description(
			"Run a command in the checkout, restoring it first when released, without the repository-location " +
				"variables, such as GIT_DIR, that a Git hook exports. On Linux the command and its descendants " +
				"run in a new systemd user scope; on macOS Quest tracks its process tree instead. Once the command " +
				"exits, descendants still in the scope are killed. On Linux, a `quest gate` inside it runs its command in a scope of its own, bound to this one. " +
				"When no other supervised run remains, the scratch declared at creation is pruned. Put the whole job, " +
				"such as an agent session or a script that installs, builds, and tests, in one run.\n\n" +
				"A supervisor that crashes leaves its run recorded; the next worktree command drops it once its scope " +
				"is empty, and releases the checkout; `quest worktree stop` ends what it left. Needs macOS, or Linux 5.14+ with a systemd 254+ user manager and " +
				"unified cgroup v2, and fails on other hosts. Exits with the command's status; a release that fails is reported, leaves " +
				"the checkout reserved, and turns success into exit 1.",
		)
		.argument("<id>", "Checkout ID, name, or path")
		.argument(
			"<command>",
			"Executable to run; put -- before it when any argument starts with -",
		)
		.argument("[args...]", "Arguments forwarded verbatim")
		.action((id: string, command: string, args: string[]) => {
			pending = state()
				.run(id, [command, ...args])
				.then(
					({ code, failure }) => {
						if (!failure) return code;
						warn(failure);
						return code || 1;
					},
					(error: unknown) => {
						warn(error instanceof Error ? error.message : String(error));
						return 1;
					},
				);
		});
	worktree
		.command("release")
		.argument("<id>", "Checkout ID, name, or path")
		.description(
			"Delete the scratch declared at creation and keep the checkout, which a prune an hour on may remove " +
				"(see prune); refuses while supervised runs are live, and drops the record of a removed checkout",
		)
		.action((id: string) => record(state().release(id)));

	worktree
		.command("prune")
		.summary(
			"Remove idle released checkouts, and with --all other finished Git worktrees",
		)
		.description(
			"Remove every checkout released at least an hour ago with no supervised run, no live Claude Code session, " +
				"no process of this user working in it (Linux and macOS; other hosts prune none this way), and no quest agent turn queued or running there, " +
				"as `remove` does, keeping each that `remove` refuses; `create`, `quest start`, and the WorktreeCreate hook run this first only when free space could not otherwise admit the new checkout. " +
				"With --all, also remove the repository's other linked Git worktrees, such as another tool's, that no tool " +
				"has locked, no process of this user works in (Linux and macOS only), with clean files and no initialized submodules, " +
				"and whose HEAD origin's default branch holds or a PR the GitHub upstream merged holds. Prints {removed, kept} " +
				"as JSON, each kept checkout with its reason.",
		)
		.option("--all", "Also remove finished linked worktrees quest does not own")
		.action((options: { all?: boolean }) =>
			settled(state().prune(options.all ? { repository: root() } : undefined)),
		);
	worktree
		.command("remove")
		.argument("<id>", "Checkout ID, name, or path")
		.description(
			"Delete a finished checkout and drop its record after recursive safety checks. Refuses while supervised runs are live, " +
				"and refuses modified or untracked files, an ignored path holding a nested repository or worktree, and commits no branch " +
				"or remote-tracking ref reaches, unless the GitHub upstream that holds origin's claims merged a PR whose head is " +
				"that commit or descends from it. Every other ignored path, declared as scratch or not, is deleted with the checkout. Submodules must have no changed files and no commits their remote refs do not reach, including in deinitialized module stores, and module stores must have no linked worktrees of their own.",
		)
		.action((id: string) => settled(state().remove(id, merged)));
	worktree
		.command("stop")
		.argument("<id>", "Checkout ID, name, or path")
		.description(
			"Kill the processes crashed supervisors left in the checkout's scopes and wait until they are gone, then " +
				"release the checkout once no run remains. Runs whose supervisor is alive are left to it and reported " +
				"as a failure.",
		)
		.action((id: string) => settled(state().stop(id)));
	worktree
		.command("restore")
		.argument("<id>", "Checkout ID, name, or path")
		.description(
			"Mark a released checkout active again before rebuilding its scratch",
		)
		.action((id: string) => record(state().restore(id)));
	worktree
		.command("hook")
		.summary(
			"Handle a Claude Code worktree, subagent, or session hook event read on stdin",
		)
		.description(
			"Handle the Claude Code hook event whose JSON input arrives on stdin, for " +
				HOOK_EVENTS.join(", ") +
				". `quest setup --worktrees` installs it for those events.\n\n" +
				"WorktreeCreate checks out the remote's default branch as last fetched (origin/HEAD), as Claude does by " +
				"default, or the session's commit without one, as a quest worktree under the main checkout's .worktrees/, " +
				"initializes its submodules recursively, and prints its path. A name pr-<number>, which Claude gives the worktree for --worktree '#<number>' or a " +
				"pull request's URL, checks out that request's head from origin instead, when origin has one. Its scratch is the main checkout's top-level ignored entries, except " +
				".worktrees/, .claude/, and entries holding a nested repository; its reserve is the main checkout's disk " +
				"usage without .git and those checkouts, plus its submodule stores. An existing checkout of that name in the repository is " +
				"restored instead. WorktreeRemove removes the checkout as `remove` does, so Claude keeps one holding " +
				"unpreserved work. SubagentStop releases the subagent's own checkout, named agent-<agent_id> by Claude, " +
				"or a workflow agent's, named for its run and bound to the first subagent that starts in it, " +
				"when it finishes or stops to wait, keeping its .tmp/ workspace for the parent to read until removal, and SubagentStart restores it. " +
				"Every other checkout WorktreeCreate makes is a session's: SessionEnd releases it the same way once no session that " +
				"created it or started in it is left, except when /clear starts another in its place, and SessionStart restores it. " +
				"Other checkouts are left alone. " +
				"Exits 1 on failure, never 2, which would keep a subagent running.",
		)
		.action(() => {
			pending = (async () =>
				claudeHook(
					JSON.parse(readFileSync(0, "utf8")),
					state(),
					merged,
					program.getOptionValueSource("root") === "cli"
						? root()
						: process.env.CLAUDE_PROJECT_DIR,
				))().then(
				(output) => {
					if (output) out.stdout(output);
					return 0;
				},
				(error: unknown) => {
					warn(error instanceof Error ? error.message : String(error));
					return 1;
				},
			);
		});

	const agent = program
		.command("agent")
		// Options come before <worktree>, so a prompt or answer starting with "-" is never read as one.
		.enablePositionalOptions()
		.summary(
			"Start, resume, wait for, and stop headless agents on the logged-in account",
		)
		.description(
			"Run one headless agent turn per start or resume, on the agent CLI's own login, so a spawn " +
				"starts any harness's agent with one legible command.\n\n" +
				"The turn runs in a detached quest process, so it outlives the command that started it, as when a " +
				"harness ends a long background command. Start and resume check the launch, queue the turn, and " +
				"return at once, printing the agent wait that reports its session and outcome; a launch that cannot " +
				"run is refused first. A new start or resume refuses while the worktree's last turn still runs, " +
				"and inside a quest gate or worktree run, which would end the detached process with its command.\n\n" +
				"Codex requires a registered Quest checkout and worktree supervision, on macOS or Linux; these are checked before any agent state is written. " +
				"It uses the quest worktree run lifecycle: restore before each turn and release declared scratch after exit. " +
				"Claude and Antigravity (agy) run in any checkout, using the same supervised lifecycle (keeping .tmp/) when the checkout is registered with quest worktree, supervision is available, and (for Claude) no Claude Code session hooks own it.\n\n" +
				"The agent CLI runs from its absolute path on PATH, never from the worktree; on native Windows " +
				"a batch shim such as npm's claude.cmd runs through System32's cmd.exe, and stop ends the agent's process tree at once.\n\n" +
				"The agent runs in <worktree> with the user's environment minus every CLAUDE* (except CLAUDE_CONFIG_DIR), " +
				"ANTHROPIC*, CODEX_* (except CODEX_HOME), ANTIGRAVITY_*, AGY_*, OP_*, OPENAI_API_KEY, QUEST_GATE_ADMITTED, QUEST_GATE_PRIORITY, " +
				"and MBX_SCHEDULER_PRIORITY when QUEST_GATE_PRIORITY=1, so it uses the CLI's stored login rather than the coordinating session's.\n\n" +
				"A queued turn first waits until the host can carry the agent, as agent admit describes, " +
				"before claiming the worktree; stop ends it while it waits.\n\n" +
				"Wait prints the turn's stderr (its last 64 KiB), then `session <id>`, " +
				"`outcome finished|failed|limited|logged-out|stopped`, a blank line, and the agent's final reply. " +
				"Start and resume exit 0 once the turn is queued; wait exits 0 when the agent finished, 3 when its account hit a " +
				"usage limit or ran out of credit, 4 when the CLI is logged out (after printing its login command), 2 for " +
				"invalid arguments, 128 plus the signal number when interrupted, and 1 otherwise. A Codex turn whose config routes it " +
				"through a gateway or custom provider is stopped and reported limited at the first 429 Codex gives up retrying, " +
				"rather than left to sleep through the pool's Retry-After.",
		);
	const launchOptions = (command: Command) =>
		command
			.addOption(
				new Option("--harness <name>", "Agent CLI to run")
					.choices(HARNESSES)
					.makeOptionMandatory(),
			)
			.requiredOption("--model <model>", "Model the agent runs")
			.requiredOption(
				"--effort <level>",
				"Reasoning effort the agent runs at, never max",
				effortLevel,
			)
			.requiredOption(
				"--permission-mode <mode>",
				"Claude Code's --permission-mode, Codex's sandbox mode, or Antigravity's --mode (accept-edits, auto, plan) or dangerously-skip-permissions; the agent cannot prompt",
			);
	type LaunchOptions = Omit<Launch, "worktree" | "routing">;
	const launch = (
		worktree: string,
		prompt: string,
		session: string | undefined,
		options: Omit<Launch, "worktree">,
	) => {
		pending = startAgent(
			{ ...options, worktree },
			prompt,
			session,
			agentDependencies(),
		).catch(agentFailure);
	};
	const agentDependencies = () =>
		processDependencies(
			{ stdout: out.stdout, stderr: out.stderr },
			out.entry,
			(stopped) => {
				try {
					queue(stopped, process.env, { quiet: true });
				} catch {
					// Record queuing must never fail a finished agent turn.
				}
			},
		);
	const agentFailure = (error: unknown) => {
		if (error instanceof AgentInputError) {
			out.stderr(`error: ${error.message}\n`);
			return 2;
		}
		warn(error instanceof Error ? error.message : String(error));
		return 1;
	};
	launchOptions(
		agent
			.command("start")
			.description(
				"Start a new agent session in a worktree with a prompt. --size names the size whose ranked list the " +
					"entry came from, as quest unblocked --json's size, so the session's record carries its routing: " +
					"that size, the entry, --arm and --cohort when it runs a writer A/B arm, and each entry an earlier " +
					"start in the worktree fell past, because its CLI was missing or its session was logged out or at " +
					"its usage limit, cleared once a turn in the worktree finishes.",
			)
			.argument("[worktree]", "Checkout the agent works in; omit with --quest")
			.argument("[prompt]", "The agent's instructions; omit with --quest")
			.option(
				"--quest <path>",
				"Instead of <worktree> and <prompt>, start /quest-start <path> (Codex: $quest-start) in a new quest worktree " +
					"at origin's default branch, named as quest start names the claim's; repeat to queue several in that order. " +
					"Creating each refuses below the free-disk floor, pruning first when short, as quest worktree create does; " +
					"the first failure stops the batch, and turns already queued keep running",
				(value: string, previous: string[] = []) => [...previous, value],
			)
			.addOption(
				new Option(
					"--size <size>",
					"Size whose ranked list chose this entry",
				).choices(SIZES),
			)
			.addOption(
				new Option(
					"--arm <arm>",
					"Writer A/B arm this entry runs, with --cohort",
				).choices(ARM_NAMES),
			)
			.option("--cohort <cohort>", "Writer A/B cohort of --arm")
			.passThroughOptions(),
	).action(
		(
			worktree: string | undefined,
			prompt: string | undefined,
			{
				size,
				arm,
				cohort,
				quest: quests,
				...options
			}: LaunchOptions & {
				size?: Size;
				arm?: Arm;
				cohort?: string;
				quest?: string[];
			},
		) => {
			if ((arm === undefined) !== (cohort === undefined))
				throw new UsageError("give --arm and --cohort together");
			if (arm !== undefined && size === undefined)
				throw new UsageError("--arm needs --size");
			const routing =
				size === undefined
					? undefined
					: { size, arm: arm ?? null, cohort: cohort ?? null };
			const routed = { ...options, ...(routing && { routing }) };
			if (quests !== undefined) {
				if (worktree !== undefined)
					throw new UsageError(
						"give --quest or <worktree> and <prompt>, not both",
					);
				pending = startQuests(
					routed,
					quests,
					root(),
					state(),
					agentDependencies(),
				).catch(agentFailure);
				return;
			}
			if (worktree === undefined || prompt === undefined)
				throw new UsageError("give <worktree> and <prompt>, or --quest");
			launch(worktree, prompt, undefined, routed);
		},
	);
	launchOptions(
		agent
			.command("resume")
			.description("Resume an agent's session in its worktree with a message")
			.argument("<worktree>", "Checkout the session ran in")
			.argument("<session>", "Session id printed by start")
			.argument(
				"<message>",
				"The next message, such as an answer to its decisions",
			)
			.passThroughOptions(),
	).action(
		(
			worktree: string,
			session: string,
			message: string,
			options: LaunchOptions,
		) => launch(worktree, message, session, options),
	);
	agent
		.command("wait")
		.summary(
			"Wait for the agent turn last started in a worktree and report its outcome",
		)
		.description(
			"Wait until the agent turn last started or resumed in a worktree ends, then print its output and exit " +
				"as the turn did, as agent --help describes. Ending the wait, as a harness ends a long background " +
				"command, leaves the agent running; wait again to collect it. Waiting again after it ended reports " +
				"the same turn, until the next start or resume in the worktree replaces it.",
		)
		.argument("<worktree>", "Checkout the agent works in")
		.action((worktree: string) => {
			pending = waitAgent(worktree, agentDependencies()).catch(agentFailure);
		});
	// Started by start and resume in a process of their own, never by hand.
	agent
		.command("run", { hidden: true })
		.argument("<run>", "Run directory start or resume wrote")
		.action((run: string) => {
			pending = runTurn(run, agentDependencies());
		});
	agent
		.command("admit")
		.summary("Wait until the host can carry one more agent")
		.description(
			"Wait until this host can carry one more agent, for a coordinator to run before it starts or resumes " +
				"an agent of its own, such as a sub-agent; start and resume do the same themselves. The host has room " +
				"while its memory, including on Linux the cap of the user's background.slice where gated commands run " +
				"in it, would admit a gated command with no recorded peak (a whole budget) at once, counting as one recent admission each every " +
				`agent admitted in the last ${PENDING_MS / 60_000} minutes, since an agent adds no gated work until ` +
				"its first build; an agent start or resume runs counts only until its turn ends. CPU load and commands " +
				"queued for quest gate do not count, except on macOS, where the gate reads no memory, and Windows: there the " +
				"host has room while quest gate would admit a command at once, counting every queued command and " +
				"each such agent as one recent admission. Agents already running are never paused.\n\n" +
				"Exits 0 once admitted, 128 plus the signal number when interrupted, and 1 otherwise.",
		)
		.action(() => {
			pending = admitAgent(agentDependencies()).then(
				(status) => status ?? 0,
				agentFailure,
			);
		});
	agent
		.command("stop")
		.summary("Stop the agent in a worktree, or end the spawn with --all")
		.description(
			"Stop the agent running or queued in a worktree and wait until its turn has reported, which agent wait then prints. With --all, " +
				"end the spawn: stop every agent in this repository's worktrees and delete their records.",
		)
		.argument("[worktree]", "Checkout whose agent to stop")
		.option("--all", "Stop every agent in this repository's worktrees")
		.action((worktree: string | undefined, options: { all?: boolean }) => {
			if ((worktree === undefined) === !options.all)
				throw new UsageError("give a worktree or --all");
			const deps = agentDependencies();
			pending = (
				worktree === undefined
					? stopAll(root(), deps)
					: stopAgent(worktree, deps)
			).then(() => 0, agentFailure);
		});

	const entryText = (e: Model) => `${e.harness} ${e.model} ${e.effort}`;
	const shareText = (shareB: number) =>
		`${Math.round(((256 - shareB) * 100) / 256)}/${Math.round((shareB * 100) / 256)}`;
	const armsText =
		COHORTS.length > 0
			? " Running writer A/B cohorts split each enrolled size's code quests by path hash between arm A (the size's first entry) and arm B: " +
				COHORTS.map(
					({ cohort, size, shareB, arms }) =>
						`${cohort} (${size}, ${shareText(shareB)} A/B: B ${entryText(arms.B)})`,
				).join("; ") +
				"."
			: " No writer A/B is running.";
	const groupLevels = (listFor: (level: Size) => readonly Model[]) => {
		const groups: { levels: Size[]; list: string }[] = [];
		for (const level of SIZES) {
			const list = listFor(level).map(entryText).join(", then ");
			const last = groups.at(-1);
			if (last?.list === list) last.levels.push(level);
			else groups.push({ levels: [level], list });
		}
		return groups
			.map(
				({ levels, list }) =>
					`${levels[0]}${levels.length > 1 ? `-${levels.at(-1)}` : ""}: ${list}`,
			)
			.join("; ");
	};
	const advisorLevels = groupLevels((level) => ADVICE[level].models);
	const reviewLevels = SIZES.map(
		(level) => `${level} ${REVIEWS[level].models.map(entryText).join(" + ")}`,
	).join("; ");
	program
		.command("models")
		.summary(
			"Print the harnesses, models, and efforts for a role and size, ranked",
		)
		.description(
			"Print the ranked entries for a role and size, the same for every repository unless its AGENTS.md " +
				"names others. Roles: code (default, sizes XS-XL: " +
				SIZES.map(
					(size) => `${size} ${WRITERS[size].map(entryText).join(", then ")}`,
				).join("; ") +
				"); review (all listed seats run together: " +
				reviewLevels +
				"); advice (used by quest advise, audits, and thinking/planning quests: " +
				advisorLevels +
				"). A spawn starts a quest on the first entry of its role (code or advice) that can run, as quest unblocked --json lists them, and an " +
				"iterate continues a PR on its role's list's first entry that can run, whichever model wrote it, passing over " +
				"a writer at its usage limit." +
				armsText +
				" An iterate on a PR whose first armed writer ran a running cohort tries that arm's entry first, as " +
				"quest writer prints it; --arm with --cohort prints that arm's entry for the cohort's enrollment size " +
				"regardless of the <size> passed, and refuses a cohort that has ended. Prints harness, model, and effort per line, tab-separated; " +
				"--json prints an array of {harness, model, effort} objects.",
		)
		.addArgument(
			new Argument("<size>", "The work's size, or the review level").choices(
				SIZES,
			),
		)
		.addOption(
			new Option(
				"--role <role>",
				"Model list to print: code, review, or advice",
			)
				.choices(MODEL_ROLES)
				.default("code"),
		)
		.addOption(
			new Option(
				"--arm <arm>",
				"Print only this writer A/B arm's entry",
			).choices(ARM_NAMES),
		)
		.option("--cohort <cohort>", "The writer A/B cohort of --arm")
		.option("--json", "Print a JSON array")
		.action(
			(
				size: Size,
				options: {
					role: ModelRole;
					arm?: Arm;
					cohort?: string;
					json?: boolean;
				},
			) => {
				if ((options.arm === undefined) !== (options.cohort === undefined))
					throw new UsageError("give --arm and --cohort together");
				if (options.arm !== undefined && options.role !== "code")
					throw new UsageError("--arm and --cohort apply only to --role code");
				let entries: readonly Model[];
				if (options.role === "review") {
					entries = REVIEWS[size].models;
				} else if (options.role === "advice") {
					entries = ADVICE[size].models;
				} else {
					entries = WRITERS[size];
					if (options.arm !== undefined) {
						const entry = armEntry(options.arm, options.cohort!);
						if (typeof entry === "string") throw new UsageError(entry);
						entries = [entry];
					}
				}
				if (options.json) print(JSON.stringify(entries));
				else
					for (const e of entries)
						print([e.harness, e.model, e.effort].join("\t"));
			},
		);

	program
		.command("implementer")
		.summary(
			"Print the running agent session's Implementer line, read from its transcript",
		)
		.description(
			"Print the `Implementer: <harness>, <model>, <effort>` line for a PR's ## Models record, naming the " +
				"running agent session's model and effort with the most spend so far, as token-max prices its transcript " +
				"on this host, or the routed entry when running in Antigravity. In Claude Code, quest's PreToolUse hook names the session or sub-agent running a " +
				"standalone call, since a sub-agent's commands carry its parent's CLAUDE_CODE_SESSION_ID; elsewhere " +
				"CODEX_THREAD_ID names the Codex thread, else ANTIGRAVITY_CONVERSATION_ID the Antigravity conversation. The effort comes from the " +
				"transcript, not CLAUDE_EFFORT, which keeps the startup value after /effort. Fails outside an agent " +
				"session, in a Claude Code session the hook did not name (which a Codex thread a Claude Code session started, or a Claude Code worker a Codex thread started, cannot be told from, as each inherits the other's variable), without token-max, and when the session's " +
				"spend records no model or effort; the agent then writes the line itself, with unknown for what the " +
				"session does not report.",
		)
		.addOption(
			new Option("--claude-session <id>").argParser(nonEmpty).hideHelp(),
		)
		.action((options: { claudeSession?: string }) => {
			const writer = sessionWriter(
				invokingSession(process.env, options.claudeSession),
				{
					env: process.env,
					home: homedir(),
					sessions: (since) => runTokenMax(since, []),
				},
			);
			print(implementerLine(writer));
		});

	program
		.command("writer")
		.summary(
			"Print the writer A/B arm entry an iterate of an armed PR runs, as Kixel Quest records it",
		)
		.description(
			"Print the writer A/B arm's entry an iterate of <size> on <pr> runs while the cohort the PR's first armed " +
				"implementing or iterating session ran still runs, at the cohort's enrollment size whatever <size> is, " +
				"as after a resize, as Kixel Quest's ClickHouse records the PR's sessions, read through " +
				`the visibility server ${SERVER_URL} names with the read-only token in ${QUERY_TOKEN}. Fails when Kixel ` +
				"Quest records no writer for the PR or its writers ran no running arm; the coordinator then runs the " +
				"first entry of quest models <size> that can run. Prints harness, model, effort, arm, and cohort, " +
				"tab-separated; --json prints one {harness, model, effort, arm, cohort} object. Looks the PR's " +
				"repository up on GitHub first, so sessions recorded under a former name count. " +
				FORGE_WRITES.trim(),
		)
		.argument("<pr>", PR_ARGUMENT)
		.addArgument(new Argument("<size>", "The iterate's size").choices(SIZES))
		.option("--json", "Print one JSON object")
		.action((value: string, _size: Size, options: { json?: boolean }) => {
			const pull = pullRequest(value, root());
			const work = currentRepository(
				new GitHub(claimDependencies().github()),
				pull,
			)
				.then(({ repository, id }) =>
					readPullWriters(
						{
							repository: `${repository.owner}/${repository.repo}`,
							repositoryId: id,
							number: pull.number,
						},
						{ env: process.env, fetch },
					),
				)
				.then((writers) => {
					if (writers === null)
						throw new Error(
							`Kixel Quest records no writer for ${pull.owner}/${pull.repo}#${pull.number}`,
						);
					return iterateEntry(writers);
				});
			settle(work, (entry) => {
				if (options.json) print(JSON.stringify(entry));
				else
					print(
						[
							entry.harness,
							entry.model,
							entry.effort,
							entry.arm,
							entry.cohort,
						].join("\t"),
					);
			});
		});

	program
		.command("usage")
		.summary(
			"Report which models worked on each PR, at what token cost, and how its reviews went",
		)
		.description(
			"Report origin's PRs updated since --since and the agent sessions active since then on this host and each " +
				"--ssh host, as token-max sessions exports and prices them, the cost an estimate at each model's API list " +
				"price; its sub-agents are sessions of their own. Each Claude Code or Codex session gets the record quest records " +
				"sender would send for it. A reviewer or classifier session the window's posted review runs name on exactly one PR belongs to that PR in that role; any other belongs to the PR whose head branch it last names or, for Codex, last reached as Quest noted, else the one it started on, when " +
				"a repository a Codex log recorded at its start, else one its checkout's origin named then (as the start " +
				"hook keeps it on the session's host), else one " +
				"token-max resolved for it on its own host, or either gave another session in the same directory there, is " +
				"this one; a session " +
				"on no such branch belongs to its parent's PRs unless its own repository is known to be another, else, as a coordinator, to every PR its sub-agents worked on, " +
				"its cost counting equally toward each. Its role is classifying when a PR's posted review runs, else its ## Review record, name it as the risk classifier, reviewing when they name it " +
				"as a reviewer or Codex marks it a review, else the one the first quest skill it ran gives (planning, implementing, iterating, " +
				"reviewing, merging, or coordinating), else its parent's unless that is coordinating, else coordinating for a session on its sub-agents' " +
				"PRs only, planning on a quest-plan, quest-recurring, or quest-import branch, implementing when its " +
				"first request since --since came before the PR opened, and iterating otherwise. Each PR sums its sessions' " +
				"waits by kind: queued in and running a quest gate, waiting in quest wait for PR activity or the merge queue, " +
				"each as the tool logged it for its session, and on a person's answer to a blocking question, as its " +
				"transcript times it; a session on an --ssh host has no waits read. Skills and questions are read from " +
				"this host's transcripts, no prompt or reply text read out. A session found on several hosts counts once, at its " +
				"costliest copy, and the report says how many copies it folded from which hosts; a session with a request " +
				"token-max could not price or a line it could not read is listed, its cost a lower bound. A host that fails fails the report. " +
				"Each PR also shows its ## Models size, its risk tier and whether a reviewer raised it, its implementers, and as unread each Implementer line and ## Review record it cannot read, " +
				"each reviewer seat, with its latest round and score and its tally of findings across every round and in its first, marked when it is the shadow, second, or third. " +
				"The tier, seats, and reviewer and classifier sessions come from the runs and finding outcomes quest review posted to Kixel Quest, read with quest query's token, without which the report fails; " +
				"a posted tally leaves out findings a later round superseded, settles those the maintainer accepted, and keeps open those with no recorded outcome; it holds only its own PR's rounds, so each PR counts, where branch records count once per branch, and a tier it changed from the classifier's counts as changed by a reviewer or the maintainer, since posts do not say which. " +
				"A PR reviewed before runs were posted reads its ## Review record instead, " +
				"where a merged PR whose last round left only low findings open counts them settled, since the author fixes or refutes those before merge, " +
				"the later merged PRs whose ## Caused by bullets open with its reference, and each online reviewer's record from GitHub: whether it " +
				"reviewed the last head, and its findings accepted, declined, unclassified, or unanswered. An online reviewer " +
				"is a bot whose review has a body or opens a thread, or a review whose body opens with Automated review by <name>; a finding is a " +
				"review thread it opens or a [P<n>] line in its review body, and its first answer's first word takes or " +
				"declines it. Rollups follow: spend by size, role, harness, model, and " +
				"effort, accuracy by size and implementer, summing each branch's tallies (each posted PR's) but the shadow's once, where an Implementer line's own size, as (iterate, XS), wins " +
				"over the PR's, with its writing cost over the merged PRs it was found on, the writer A/B by size, cohort, and arm, counting a sized PR under the arm, cohort, writer, effort, and advisor its first Implementer line or, after those, writing session's routing on this host or an --ssh host names, with how many a later writer continued off the arm (on a PR with no Implementer line, an unrouted top writing session counts as one), and with first-round findings, the 7-day escape rate among PRs old enough to judge, and all roles' spend. Mean cost per merged PR covers the PRs with sessions and includes any observed spend on their merged fixes, divided evenly among the existing PRs each fix names as culprits. Then come local reviewers by the review level each posted run names (none for older runs and ## Review records), harness, model, and effort that ran each round, whatever seated it, and seat, with their " +
				"tallies, first-round findings, fixes per PR, unique findings (fixed ones on a head another seat reviewed that no other seat raised on the same file within 3 lines), 7-day escapes, and reviewing cost per PR, each risk tier's PRs, merged PRs, tiers a reviewer raised, tiers the maintainer overrode, PRs a later one fixed, and time waited on a person, the same over the merged PRs each low path covers (the built-in quest/ and the default branch's RISK.md ## Low list, whose PRs' changed paths it reads from GitHub), with how many were low, naming merged PRs whose file list GitHub cut short, each online reviewer's coverage and findings over the merged PRs, and each breakage a merged PR in the window names under ## Caused by: its culprit's tier and the breakage's severity beside it, the culprit's size, writers, and local reviewers, read from GitHub when older than the window (unread culprit PRs are listed), who found it and the incident it closes when the line ends with (found by check|reviewer|queue|canary|person|customer; severity low|medium|high; replaces <PR URL>; incident <id>), any part alone allowed, and how long after the culprit merged the fix opened, then the decisions this host's sessions in the repository put to a person, or made unasked as Agent: entries in PR bodies they posted, in the window, by rules version, category, role, harness, model, effort, and writer arm: how many were asked and made unasked and on how many PRs, how many answered against a recommendation agreed with it, with the 95% Wilson interval of that rate, how many took another option or were typed instead, and the median time to answer, each decision counted on the PR it concerns; the same by seat across categories with the 95% Wilson interval of the share asked; and the sessions whose transcripts it could not read for them. Each PR merged since --since and at least 7 or 28 days ago says whether a fix naming it opened within that many days of its merge, counting merged fixes from their bodies at merge and open fixes from authors who can push to the base. An explicit replaces link adopts a closed fix's opening, and a shared incident or claims in a closed fix's body need an author who can push. Without token-max on PATH, it says how to install it and reports the PRs' records alone. " +
				"--json prints the same report as one object.\n\n" +
				"Uses GH_TOKEN, GITHUB_TOKEN, or gh auth token, and QUEST_QUERY_TOKEN or query.json as quest query does. Exits 0 when done, 2 for invalid arguments, and 1 for " +
				"other failures.",
		)
		.option(
			"--since <date>",
			"First local date to report, as YYYY-MM-DD (default: 7 days ago)",
			date,
		)
		.option("--quest <path>", "Report only the PRs of this quest's branch")
		.option("--pr <number>", "Report only this PR", positiveInteger("--pr"))
		.option(
			"--ssh <host>",
			"Also attribute this SSH destination's sessions, read by the token-max installed there (repeatable)",
			(host: string, hosts: string[] = []) => [...hosts, host],
		)
		.option("--json", "Print one JSON object")
		.action(
			(options: {
				since?: string;
				quest?: string;
				pr?: number;
				ssh?: string[];
				json?: boolean;
			}) => {
				const github = claimDependencies();
				const since = options.since ?? daysBefore(new Date(), 7);
				settle(
					usage(
						root(),
						{ since, quest: options.quest, pr: options.pr, ssh: options.ssh },
						usageDependencies(github),
					),
					(report) => {
						if (!report.priced) warn(TOKEN_MAX_MISSING);
						if (options.json) print(JSON.stringify(report));
						else for (const line of usageLines(report)) print(line);
					},
				);
			},
		);

	program
		.command("sync-tree <repository>")
		.description(
			"Seed ClickHouse with a repository's quest tree, open PRs, and claim branches before webhook cutover. Run on the server with its GitHub App and ClickHouse environment.",
		)
		.action((repository: string) => {
			settle(
				import("../../server/src/shared/sync-tree").then(({ syncTree }) =>
					syncTree(repository),
				),
				() => {},
			);
		});

	program
		.command("query")
		.summary(
			"Run read-only SQL against Kixel Quest's ClickHouse telemetry and quest/PR state",
		)
		.description(
			`Run one read-only SQL statement on the visibility server whose origin ${SERVER_URL} names ` +
				`with the read-only token in ${QUERY_TOKEN}, or with both from $XDG_CONFIG_HOME/quest/query.json ({"url", "token"}, owner-only) when ${QUERY_TOKEN} is unset, and print its result. The curated views (v_quests, v_claims, v_milestones, ` +
				"v_burndown, v_open_prs, v_landed, v_pr_cost, v_model_cells, v_escaped_bugs, v_host_health, v_sessions, " +
				"v_priced_sessions, v_session_pulls, v_pr_benchmark, v_pr_review_rounds) " +
				"pre-join and deduplicate the raw tables, which a query may also read; every table reads deduplicated. Queries " +
				"run with a 10 s time limit and a 100,000-row result limit. --schema prints every table and view with its columns " +
				"instead. Pass - as the SQL to read it from stdin.",
		)
		.argument("[sql]", "The SQL statement, or - to read it from stdin")
		.option(
			"--schema",
			"Print the tables and views and their columns instead of running SQL",
		)
		.addOption(
			new Option(
				"--format <format>",
				"Output format: tab-separated with a header row, JSON lines, or a Markdown table",
			)
				.choices(QUERY_FORMATS)
				.default("tsv"),
		)
		.action(
			(
				sql: string | undefined,
				options: { schema?: boolean; format: QueryFormat },
			) => {
				if (options.schema === true && sql !== undefined)
					throw new UsageError("give either SQL or --schema, not both");
				if (options.schema !== true && sql === undefined)
					throw new UsageError("give the SQL to run, - for stdin, or --schema");
				const statement =
					options.schema === true
						? SCHEMA_SQL
						: sql === "-"
							? readFileSync(0, "utf8")
							: sql!;
				settle(
					query(statement, options.format, {
						env: process.env,
						fetch: globalThis.fetch,
					}),
					(output) => {
						out.stdout(
							output.endsWith("\n") || output === "" ? output : `${output}\n`,
						);
					},
				);
			},
		);

	program
		.command("ci")
		.summary("Report CI runs to the visibility server")
		.command("post")
		.summary(
			"Post this GitHub Actions job's status, JUnit results, and benchmark points",
		)
		.description(
			"Post this GitHub Actions job, named --job within the run attempt GITHUB_REPOSITORY, GITHUB_RUN_ID, " +
				"GITHUB_RUN_ATTEMPT, GITHUB_WORKFLOW, GITHUB_EVENT_NAME, GITHUB_REF, and GITHUB_SHA name, to the " +
				`visibility server's /ingest/ci at the origin ${SERVER_URL} names, with its status, its start, and its end ` +
				"(--ended-at, else now). Each job of an attempt posts under its own --job, as a post replaces an earlier one of the " +
				"same job. With --report, it also posts each test of every junit.xml, and each benchmark point of every " +
				"metrics.json measured at GITHUB_SHA, in the directory quest test --report wrote: a test reported twice " +
				"keeps its worst status (failed, flaky, passed, skipped), a failure's message is cut to 16 KiB, and a " +
				"benchmark measure sampled twice keeps its later point in file and path order.\n\n" +
				`It authenticates with the host's ingest token in ${INGEST_TOKEN} (or $XDG_CONFIG_HOME/quest/ingest.json when the environment sets neither ingest variable), else with the job's OIDC ` +
				"token for the audience kixel.quest/ci, which a job with permissions: id-token: write holds. A run too " +
				"large for one post goes in several, each naming the run. It checks everything before sending anything, " +
				"and exits 1 when a report cannot be read or the server refuses a post; a workflow that must not fail " +
				"for it runs it with continue-on-error.",
		)
		.option("--report <dir>", "The directory quest test --report wrote")
		.addOption(
			new Option("--status <status>", "How the job ended")
				.choices(CI_STATUSES)
				.makeOptionMandatory(),
		)
		.requiredOption(
			"--started-at <time>",
			"When the job started, as an ISO 8601 time",
		)
		.option(
			"--ended-at <time>",
			"When the job ended, as an ISO 8601 time, for a later job posting it; default now",
		)
		.requiredOption(
			"--job <name>",
			"The job's name, unique within its run attempt, such as windows-X64",
		)
		.action(
			(options: {
				report?: string;
				status: CiStatus;
				startedAt: string;
				endedAt?: string;
				job: string;
			}) => {
				settle(
					ciPost(
						{
							report: options.report ?? null,
							status: options.status,
							startedAt: options.startedAt,
							endedAt: options.endedAt ?? null,
							job: options.job,
						},
						{
							env: process.env,
							fetch: (url, init) => fetch(url, init),
							now: Date.now,
						},
					),
					(line) => out.stdout(`${line}\n`),
				);
			},
		);

	program
		.command("login")
		.summary(
			"Sign this host in to Kixel Quest, so it can post records and read through Kixel Quest",
		)
		.description(
			`Sign this host in to Kixel Quest (https://kixel.quest, or the one ${KIXEL_QUEST_URL} names). It uses an explicit ` +
				"transcript flag or this origin's pre-login choice from quest setup. Otherwise it asks whether to upload " +
				"agent transcripts, reading one line from stdin, where only y or yes agrees. It then shows a code to enter at " +
				"Kixel Quest's /login page, signed in with GitHub, and waits until someone approves it or it expires, " +
				`then stores the token Kixel Quest issues, named after this host's hostname, in ${tokensPath()}, ` +
				"readable only by this user. Signing in again replaces this host's earlier token there and on Kixel " +
				"Quest. The record sender, quest review, forge reads, and quest records incident use the token, and a " +
				"command that needs Kixel Quest fails without it, naming quest login.",
		)
		.option(
			"--transcripts",
			"Enable transcript uploads, and the decision records read from them, for this origin on the new token",
		)
		.option(
			"--no-transcripts",
			"Decline transcript uploads, and the decision records read from them, for this origin on the new token",
		)
		.action((options: { transcripts?: boolean }) => {
			settle(
				login(
					{
						env: process.env,
						fetch: globalThis.fetch,
						now: Date.now,
						sleep,
						hostname: hostname(),
						ask: (question) => withQuestions((ask) => ask(question)),
						say: print,
					},
					options.transcripts,
				),
				(signedIn) => {
					print(
						`signed in to ${signedIn.url} as ${signedIn.label}; transcript uploads ${signedIn.transcripts ? "agreed" : "declined"}`,
					);
				},
			);
		});
	program
		.command("logout")
		.summary("Revoke and remove this host's Kixel Quest token")
		.description(
			`Revoke the token quest login stored for Kixel Quest (https://kixel.quest, or the one ${KIXEL_QUEST_URL} ` +
				"names) at its /login/revoke, so it stops working at once, then remove the token from this host. A " +
				"transcript choice made before login is also removed. A " +
				"refused revoke fails the command and keeps the token, so running it again retries.",
		)
		.action(() => {
			settle(
				logout({ env: process.env, fetch: globalThis.fetch }),
				({ url, removed, revoked }) => {
					if (revoked)
						print(`revoked and removed this host's token for ${url}`);
					else if (removed)
						print(`removed this host's pre-login transcript choice for ${url}`);
					else print(`this host held no token for ${url}`);
				},
			);
		});

	const recordsCommand = program
		.command("records")
		.summary("Send agent sessions' records to Kixel Quest");
	routeCommand(recordsCommand.command("route"))
		.addOption(
			new Option("--claude-session <id>").argParser(nonEmpty).hideHelp(),
		)
		.action((options: RouteOptions & { claudeSession?: string }) => {
			if (options.harness === "codex")
				throw new UsageError(
					"run the routing command in a standalone Bash call with Quest's trusted Codex hook",
				);
			if (options.harness === "agy") {
				const conversation = process.env.ANTIGRAVITY_CONVERSATION_ID;
				if (!conversation)
					throw new UsageError("the environment names no agy conversation");
				saveRouting(process.env, "agy", conversation, routeOptions(options));
				return;
			}
			if (!process.env.CLAUDE_CODE_SESSION_ID)
				throw new UsageError("the environment names no claude session");
			if (!options.claudeSession)
				throw new UsageError(
					"run the routing command as a standalone Bash call with the Quest hook installed",
				);
			saveRouting(
				process.env,
				"claude",
				options.claudeSession,
				routeOptions(options),
			);
		});
	recordsCommand
		.command("sender")
		.summary("Run the user's record sender until stopped, as its service does")
		.description(
			"Send each session record queued by Stop, SubagentStop, or SessionEnd, with the records of its sub-agents on this host, to " +
				`Kixel Quest's /records (https://kixel.quest, or the one ${KIXEL_QUEST_URL} names), posting {"records": [...], "breakages": []} with ` +
				"the token quest login stored for its URL as a bearer token, one upload per repository, " +
				`at startup and then every ${RECORDS_INTERVAL / 60_000} minutes, at low priority. With QUEST_INGEST_URL and QUEST_INGEST_TOKEN configured, or with neither set and $XDG_CONFIG_HOME/quest/ingest.json present, ` +
				"post to the configured server's /ingest/records, including the backlog queued for the production Worker at https://kixel.quest. " +
				"The production Worker's /forge still decides eligibility for that backlog. Other ingest destination mismatches wait. " +
				"Each pass runs token-max at most once per queued destination. A record is built as quest usage " +
				"builds it, from token-max's sessions on this host since the earliest eligible session start for that destination and " +
				"the PRs updated since then, with the version of the quest that queued its stop (a sub-agent's nearest queued ancestor's, else unknown), " +
				"and replaces its earlier copy, so a resend never doubles. A successful " +
				"upload with skipped lines or an unfinished transcript keeps the stop for one more pass. A repository Kixel " +
				"Quest does not serve, as it says on GET /forge, has its sessions dropped, said once. A sent session whose " +
				"latest branch or the one it started on, or a sub-agent's, heads no PR yet is sent again, with its sub-agents, once a pass for its " +
				"repository reads a PR opened on that branch, until its transcript is gone. A Kixel Quest that " +
				"refuses the token (401 or 403) is sent nothing more with that token. If ingest refuses its token, the production Worker backlog stays queued until the token changes. Other failures keep the " +
				"sessions queued for the first records pass after the backoff. Backoff starts at one minute and doubles up to six hours. The next " +
				"stop hook says so once. After a repository's records, it posts the decisions its sessions put to a person to /decisions as {\"decisions\": [...]}, each answer to a blocking question in a transcript on this host with its category, how it compared with the recommendation, its answer time, the PR its branch headed then, that PR's Waiting depth from its body as it stood then, a writing session's A/B arm and cohort from its routing, and the version of the quest that queued its stop, each kept as first sent, and never the question's words or option labels. The same opt-in sends each Agent: entry a session introduced into a PR body it posted, read from its transcript, as one unasked local-choice decision of that session, never the entry's text. A 5xx or 429 retries them with the records; any other refusal, or a transcript it cannot read for them, drops them, said once, without holding back the records. " +
				"With transcript upload enabled for the signed-in origin, each sent session's gzipped " +
				"transcript follows its record. It uploads again when it, the sign-in, or its repository changes. " +
				"A record carries routing saved by quest records route, quest agent start --size, or quest review. Every 45 to 60 " +
				'minutes, it posts to /heartbeats, {"ended": [...]}, after a records pass when possible, naming ' +
				"each session the sender found served since its last heartbeat, even if the record upload failed, so Kixel " +
				"Quest can tell a host that stopped sending from one with no sessions. " +
				"Once per UTC clock hour it sends GitHub account quota from GET /rate_limit and this host's direct Quest API " +
				"attempts in the preceding hour to Kixel Quest's /quota, keeping the two uploads queued independently " +
				"through an outage or a 503 for up to a week. " +
				"With host metrics on and QUEST_INGEST_URL and QUEST_INGEST_TOKEN, or $XDG_CONFIG_HOME/quest/ingest.json, naming an ingest server and this host's " +
				"token for it, it samples the host every minute (on Linux from /proc and /sys alone, starting no process: " +
				"CPU, cgroup v2 workload groups, memory, swap, OOM kills, pressure stalls, disk and network bytes, and " +
				"running gates and agents), and after each UTC clock hour posts that hour's rollup with the hardware spec " +
				"and the host-runs/ and cache-savings/ entries logged since to its /ingest/host-metrics, keeping uploads " +
				"queued through an outage, a 404, or a 5xx for up to a week and dropping them on a 401 until the token " +
				"changes. With host metrics off it samples nothing and removes what it queued. " +
				"Exactly one sender runs per user, " +
				"as the service quest records install sets up; start no other.\n\nUses GH_TOKEN, GITHUB_TOKEN, or gh auth token.",
		)
		.action(() => {
			background();
			recordSender(
				process.env,
				out.entry ?? [process.argv[1] ?? "", process.execPath],
			);
			const log = (line: string) =>
				print(`${new Date().toISOString()} ${line}`);
			const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
			settle(
				Promise.all([
					runSender(
						{
							env: process.env,
							github: () => gitHubDependencies(warn),
							sessions: (since) => runTokenMax(since, []),
							waits: (since) => readWaits(since),
							calls: (since) => readCalls(since),
							fetch: globalThis.fetch,
							sleep,
							now: Date.now,
							interval: SEND_INTERVAL,
						},
						log,
					),
					runQuota(
						{
							env: process.env,
							github: () => gitHubDependencies(warn),
							fetch: globalThis.fetch,
							sleep,
							now: Date.now,
							host: hostname(),
							interval: SEND_INTERVAL,
						},
						log,
					),
					runHostMetrics(
						{
							env: process.env,
							fetch: globalThis.fetch,
							sleep,
							now: Date.now,
							host: hostname(),
							platform: process.platform,
							root: "/",
							slots: ledgerSlots(),
							nixStoreBytes: () => nixStoreBytes(),
						},
						log,
					),
				]),
				() => 1,
			);
		});
	recordsCommand
		.command("incident")
		.summary(
			"Report a breakage a deploy or alert found, open until its culprit is named",
		)
		.argument(
			"<id>",
			"A stable ID for the incident, such as the alert's URL; a later report with it replaces this one",
		)
		.description(
			"Post one breakage to Kixel Quest's /records " +
				`(https://kixel.quest, or the one ${KIXEL_QUEST_URL} names), with the token quest login stored for it, as {"records": [], "breakages": [...]}, ` +
				'or to an ingest server\'s /ingest/records as {"repositoryId", "records": [], "breakages": [...]}, naming its repository\'s GitHub ID. ' +
				"Without --pr the incident is open, its culprit unknown; report the same ID again with --pr to close it on " +
				"its culprit, whose tier, size, writers, and local reviewers are read from its PR body, or name it on the " +
				"culprit's ## Caused by line of the fix at merge, as (incident <id>), whose record then replaces it; for a fix already merged, use --pr. It posts at once " +
				"and retries nothing, for a deploy or alert to call.\n\nUses GH_TOKEN, GITHUB_TOKEN, or gh auth token. " +
				"Exits 0 when Kixel Quest took it, 2 for invalid arguments, and 1 for other failures, refusal included.",
		)
		.addOption(
			new Option("--found <by>", "Who or what found it")
				.choices(FINDERS)
				.makeOptionMandatory(),
		)
		.option("--pr <number>", "The PR that caused it", positiveInteger("--pr"))
		.option(
			"--at <instant>",
			"When it was found, as an ISO 8601 date and time with a Z or offset (default: now)",
		)
		.action(
			(id: string, options: { found: Finder; pr?: number; at?: string }) => {
				if (/[\r\n]/.test(id) || id.trim() === "")
					throw new UsageError("the incident ID must be one non-empty line");
				const at =
					options.at === undefined ? Date.now() : parseInstant(options.at);
				if (at === null)
					throw new UsageError(
						`--at ${options.at} is not an ISO 8601 date and time with a Z or offset, on a real calendar day`,
					);
				settle(
					reportIncident(
						{
							cwd: root(),
							id,
							found: options.found,
							pull: options.pr ?? null,
							at,
						},
						{
							env: process.env,
							github: () => gitHubDependencies(warn),
							fetch: globalThis.fetch,
						},
					),
					(breakage) =>
						print(
							`reported ${breakage.incident} ${breakage.culprit ? `against #${breakage.culprit.number}` : "open, its culprit unknown"}`,
						),
				);
			},
		);
	const serviceDeps = () => ({
		platform: process.platform,
		env: process.env,
		uid: process.getuid?.() ?? 0,
		run: (command: string, args: string[]) => {
			execFileSync(command, args, { stdio: ["ignore", "inherit", "inherit"] });
		},
		tryRun: (command: string, args: string[]) => {
			// A nonzero exit is the answer; a spawn error or signal exit is not, so it must not read as "failed".
			const { status, error, signal } = spawnSync(command, args, {
				stdio: "ignore",
			});
			if (error) throw error;
			if (status === null)
				throw new Error(
					`${command} ${args.join(" ")} ended by signal ${signal}`,
				);
			return status === 0;
		},
		read: (command: string, args: string[]) => {
			const { status, error, signal, stdout } = spawnSync(command, args, {
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
			});
			if (error) throw error;
			if (status === null)
				throw new Error(
					`${command} ${args.join(" ")} ended by signal ${signal}`,
				);
			return status === 0 ? stdout : null;
		},
		now: () => performance.now(),
		sleep: (ms: number) =>
			void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
	});
	recordsCommand
		.command("install")
		.summary(
			"Install and start the per-user record sender on Linux, macOS, or Windows",
		)
		.description(
			"Install a systemd user service on Linux, a launchd agent on macOS, or a per-user logon task in " +
				"Windows Task Scheduler. Start quest records sender with this shell's PATH, so exactly one sender " +
				"drains this user's queue. On Windows it finds quest.exe on PATH and runs the task without elevation. " +
				"It restarts a running sender only when the definition or the quest on PATH changed since that " +
				"sender started, so a rerun with nothing changed leaves it running. Rerun it after upgrading quest. " +
				"On Linux, a user service stops at logout unless `loginctl enable-linger` keeps it; the queue holds " +
				"records meanwhile.",
		)
		.action(() => {
			const { path, restarted } = installSender(serviceDeps());
			print(
				restarted
					? `installed and restarted ${path}`
					: `installed ${path}, its sender already current`,
			);
		});
	recordsCommand
		.command("uninstall")
		.summary("Stop the record sender and remove its service")
		.description(
			"Stop the record sender and remove its service; queued records stay until a sender runs again.",
		)
		.action(() => {
			const path = uninstallSender(serviceDeps());
			print(path ? `removed ${path}` : "no record sender service is installed");
		});

	program
		.command("messages")
		.summary(
			"Print the messages a person typed to agents on this host, and their answers to agents' questions",
		)
		.description(
			"Print each message a person typed to a Claude Code or Codex session on this host since --since, oldest " +
				"first, with its time, harness, repository, and session, and no agent reply, tool call or output, " +
				"harness reminder, or prompt an agent or scheduler wrote, except the questions answers reply to. Sessions T3 Code drives are read from " +
				"its state ($T3CODE_HOME, or ~/.t3), which records whether a person or an agent sent each message. " +
				"Other Claude Code sessions, from $CLAUDE_CONFIG_DIR (or ~/.config/claude and ~/.claude), count a turn " +
				"Claude Code marks as a human's; other Codex sessions, from $CODEX_HOME (or ~/.codex), count the " +
				"content Codex marks as the user's (before 0.162, which marks none, the parts but its environment, shell commands, and " +
				"AGENTS.md instructions), outside headless and sub-agent sessions. The repository is the " +
				"checkout's configured origin, as owner/name on GitHub, else the directory; a removed worktree under a checkout's .worktrees/ " +
				"or .claude/worktrees/ is named by that checkout, and one T3 Code removed by its project. A Codex session in a directory " +
				"no GitHub origin names takes the GitHub repository of the origin Codex recorded, if any. It prints only the repository of the checkout it runs in, " +
				"comparing names without case: it reads every repository's sessions as --all does, which prints them all, " +
				"and drops the other repositories' entries. Output goes to stdout only, except notes on stderr " +
				"naming each Claude Code session whose malformed lines, such as a partial record a crashed write left, " +
				"were skipped and how many, and counting the other repositories whose entries a scoped read dropped, and how many of them are directories no origin names; nothing is stored or posted. Each answer a person gave an agent's blocking question (Claude Code's AskUserQuestion, " +
				"Codex's request_user_input) prints too, from the harness's own log in every session, T3 Code's " +
				"included, with the skill the session last ran, the question, the options the agent marked " +
				"(Recommended), and the ones picked or the words typed instead. --json prints a JSON array of " +
				'{kind: "message", time, harness, repository, session, text} and {kind: "answer", time, harness, ' +
				"repository, session, skill, header, question, options, recommended, picked}.\n\n" +
				"Exits 0 when done, 2 for invalid arguments or, without --all, a checkout whose origin is not on GitHub, " +
				"and 1 for other failures, such as a log or T3 Code record in any repository in a shape quest does not know.",
		)
		.option(
			"--since <date>",
			"First local date to print, as YYYY-MM-DD (default: 7 days ago)",
			date,
		)
		.option("--all", "Print every repository's, not only this checkout's")
		.option("--json", "Print a JSON array")
		.action((options: { since?: string; all?: boolean; json?: boolean }) => {
			let repository: string | null = null;
			if (!options.all) {
				const dir = resolve(root());
				try {
					repository = checkoutRepository(dir);
				} catch (error) {
					// A root under a regular file, ENOTDIR, names no directory either.
					const code = (error as NodeJS.ErrnoException).code;
					if (code === "ENOENT" || code === "ENOTDIR")
						throw new UsageError(`${dir} is not a directory`);
					throw error;
				}
				if (repository === null)
					throw new UsageError(
						"this checkout's origin names no repository on GitHub; pass --all for every repository's",
					);
			}
			const query = {
				since: options.since ?? daysBefore(new Date(), 7),
				repository,
			};
			const found = messages(query, {
				env: process.env,
				home: homedir(),
				warn,
			});
			if (options.json) print(JSON.stringify(found));
			else for (const line of messageLines(found)) print(line);
		});

	const reviewers = SIZES.map((level) => {
		const named = REVIEWS[level].models.map(
			(e) => `${e.harness} ${e.model} ${e.effort}`,
		);
		return `${level}: ${named.join(" + ")}`;
	}).join("; ");
	const classifiers = CLASSIFIERS.map(
		(e) => `${e.harness} ${e.model} ${e.effort}`,
	).join(", then ");
	/** quest review's exit code for `error`: 2 for a usage error, 3 when no reviewer or classifier could run, else 1. */
	const reviewFailure = (error: unknown): number => {
		const outage =
			error instanceof ReviewerUnavailableError ||
			error instanceof ReviewOutageError ||
			error instanceof TiebreakOutageError;
		if (error instanceof ReviewInputError || outage) {
			out.stderr(`error: ${error.message}\n`);
			return outage ? 3 : 2;
		}
		warn(error instanceof Error ? error.message : String(error));
		return 1;
	};
	program
		.command("review")
		.summary(
			"Have a model no weaker than the PR's writers review the committed branch, read-only",
		)
		.description(
			"Review the checkout's committed branch against its base with reviewers picked by its review level, never one " +
				`weaker than the models that wrote it, each of which may review its own work. The level is the size, one step down for a low risk tier and one up for high, from XS to XL, moved one more down for a quarter of PRs and one up for another quarter, drawn from a hash of the PR so every round of it draws the same, which the report names on an explored line, and never lower than an earlier run on the same work reviewed at (the same PR, or a head descending from the one it reviewed, unless that PR merged and this is another), whatever a later head classifies at or an override says. Each level seats two reviewers of different families, one Codex and one Claude, with no fallback (harness, model, effort): ${reviewers}. ` +
				"A Git older than 2.41, which has no --attr-source to keep the head's .gitattributes from hiding its hunks from the classifier and reviewers, is a usage error, except under --accept. A reviewer that cannot run, as its CLI or provider reports before any " +
				"finding is saved, fails the run as an outage: a CLI that is not installed, " +
				"logged out, or has its login rejected, or sent to a gateway with no credential or one it cannot reach, or a model at its usage limit. " +
				"The run's report names each that could not run and why. " +
				"--exclude-model names each model to avoid, with every model weaker than it; without it, every model " +
				"weaker than a writer is avoided, which only Sonnet is, than any other, " +
				"so a reviewer is never weaker than a writer: every model the implementing and iterating sessions spent on, as " +
				`Kixel Quest records them for the branch's open PR, read through /api/query when this host holds a read-only query token, in ${QUERY_TOKEN} or query.json as for quest query (a host without one reads none), ` +
				"and the model of the latest turn of the agent session running the review, read from its transcript, since a writer reviewing the head it just pushed has not sent its record yet: " +
				"the Claude Code session or sub-agent quest's hook names on a standalone call, else the Codex thread CODEX_THREAD_ID names when CLAUDE_CODE_SESSION_ID is unset. " +
				"If /api/query returns HTTP 5xx or is unreachable, the review warns and uses the PR's ## Models Implementer entries plus the local transcript. " +
				"In a Claude Code session the hook did not name, the review fails. " +
				"--harness names the only reviewer instead of the level's seats, at the model and effort of its first entry whose model is not avoided, and --model and " +
				"--effort override that reviewer's, or without --harness, the first seat's, in place of the entry it names or else the first; a --model the list names, in any spelling such as openai/gpt-6.2-sol, runs on its own entry's harness and effort, passed to the CLI as given, and one it does not at --harness's first entry; a repository whose AGENTS.md names other reviewers " +
				"passes them. A --harness run keeps the other reviewers' sessions for the next run of the pick, and refuses while one has findings to settle, as a run of the pick does while a reviewer only --harness runs has some. When a seat's model changes, as when a higher level seats another model or effort, its new session settles the open findings of the reviewer it replaces. The reviewers run at once, and the first to fail stops the others and fails the " +
				"run, saving no round. The " +
				"size is --size, else the size of the quest a quest/ branch names, read from the base's tip so a " +
				`change cannot lower its own review, else the PR record's Size line, else ${DEFAULT_SIZE}; without --size or --accept, it is raised to the largest size among the leaf quests the change adds or whose title, ## Goal, or ## Plan it edits, each at the larger of its sizes on the merge base and the head, reported as planned. Without --accept, an XS or S change of more than 300 changed lines, or an M one of more than 800, is then raised one size, since such changes caused fixes as often as the next size's PRs; the lines are those mergeBase..head adds and removes with renames found, leaving out lockfiles, files the merge base's .gitattributes marks linguist-generated, and binary files, and the report names the size it was raised from, the line count, and up to three of the files left out, quoted. ` +
				"The reviewer reaches its model as the user's own CLI " +
				"does: Claude Code keeps ANTHROPIC_BASE_URL, ANTHROPIC_CUSTOM_HEADERS, and its cloud providers' " +
				"CLAUDE_CODE_USE_* switches and settings, and Codex keeps CODEX_CA_CERTIFICATE and sends its requests to " +
				"the gateway set by OPENAI_BASE_URL. Without it, quest reads Codex's config.toml (in CODEX_HOME, else ~/.codex), " +
				"using active profile settings over top-level settings. A selected custom model_provider is carried into every " +
				"turn, with the variables its env_key and env_http_headers name, though the rest of that config stays " +
				"ignored; Codex runs its auth command itself, from the config's directory and in the review's stripped " +
				"environment, and its login check is skipped unless the provider sets requires_openai_auth. For Codex's " +
				"default OpenAI provider, quest carries the config's openai_base_url as it does OPENAI_BASE_URL. " +
				"The config setting requires an HTTP(S) URL without userinfo. Since the provider travels in Codex's arguments, a " +
				"field that may hold a literal credential, such as experimental_bearer_token, http_headers, or a query " +
				"parameter other than api-version, is an error, as are an auth command, directory, or argument in the " +
				"checkout under review and an unset env_key. It uses the CLI's own " +
				"stored login; the credential the CLI reads from the environment (ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, " +
				"or CLAUDE_CODE_OAUTH_TOKEN for Claude Code, CODEX_API_KEY or CODEX_ACCESS_TOKEN for Codex) passes only " +
				"when the CLI has no stored login or a gateway or provider is set, and a provider's own keys " +
				"(ANTHROPIC_AWS_API_KEY, ANTHROPIC_FOUNDRY_API_KEY, ANTHROPIC_FOUNDRY_AUTH_TOKEN) only while one is set. " +
				"Claude Code never sends its stored login to a gateway: with ANTHROPIC_BASE_URL set and no cloud provider, it needs " +
				"ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, or an Authorization header in ANTHROPIC_CUSTOM_HEADERS, else it cannot run. " +
				"Codex needs CODEX_API_KEY or CODEX_ACCESS_TOKEN with a gateway set by OPENAI_BASE_URL or openai_base_url. " +
				"It skips its login check, which never asks the gateway. " +
				"Under CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST, as in a T3 Code session, quest review drops every Claude Code gateway, provider, and " +
				"credential in the environment, since the host set them, and reviews on the stored login. A logged-out error names the profile it checked, " +
				"CLAUDE_CONFIG_DIR or CODEX_HOME, or the default when unset, and any gateway or provider.\n\n" +
				"Every turn reviews only the branch's own change, from the merge base of HEAD with the base's tip, so " +
				"a branch behind its base draws no findings on the base's newer code. The first round runs the " +
				"reviewer's own review (`codex exec review` with custom instructions, or Claude Code's " +
				"`/code-review <effort> <merge-base>...HEAD` with text after it), given the range, Quest's shared review rules, the base's REVIEW.md, if " +
				"any (which adds to them and takes precedence), and any responses up front, then resumes that session " +
				"for one turn that reports the review in one " +
				"JSON schema without reading anything again. Each finding is high, medium, or low, its body ending with the " +
				"fix the reviewer recommends; a low one is a note, printed and recorded for the author to take or leave, " +
				"never numbered, answered, or carried, so a round with only notes passes the head. --responses gives the author's fixes and refutations of " +
				"the last round's findings, required while that round reported any; the reply settles each of those " +
				"findings, by its number in the prompt, as fixed, refuted, or still open. Findings are numbered across " +
				"the reviewers in the order the round printed them, and each reviewer settles only its own, given " +
				"--responses only when it has some. A later round starts a fresh CLI session " +
				"that checks only what changed since the last round's head and those findings when nothing " +
				"but the head changed: the same model, effort, and base, a merge base the last round's covers, as " +
				"when the base moved on, the same applicable AGENTS.md, CLAUDE.md, shipped shared review rules, and " +
				"REVIEW.md, and the last round's head still in the clone, which an amend and a prune can remove. Otherwise it " +
				"starts a new review session that audits the whole change and still weighs --responses. A round that would " +
				"check the head the last round reviewed, when that round found nothing, runs no reviewer and " +
				"repeats that round, marked unchanged, so on the same head only a reviewer with findings to settle runs. " +
				"Every prompt lists the findings the branch's rounds refuted or the maintainer accepted, with their reasons, so " +
				"no reviewer reports them again. " +
				"--new starts new review sessions, keeping that list and continuing each reviewer's tally of its findings on the branch, less those it drops unsettled, unless the saved state is one this quest cannot read. Each reviewer's state is kept per branch in the clone's common Git directory, so any worktree of the clone continues it. " +
				"A checked-out branch with an upstream other than the base continues its upstream branch's session, so a " +
				"temporary branch tracking the PR's head shares the head's rounds. " +
				"--branch names the branch instead of the checked-out one, as a detached HEAD requires, such as a " +
				"checkout of a branch another worktree holds.\n\n" +
				"The reviewer is read-only: Codex in its read-only sandbox without execpolicy rules, user config, or its " +
				"skills catalog, Claude Code with " +
				"no settings files, only read tools, and the Bash commands it judges read-only. It follows the base's AGENTS.md and CLAUDE.md, from the root and " +
				"each directory holding a changed path, never the checkout's, so a change cannot instruct its own " +
				"reviewer, and is told to disregard other instructions and run no builds, tests, or quest commands. " +
				"The base is fetched first, since the sandbox has no network.\n\n" +
				"On a PR whose author cannot push to its base, read from GitHub once before any reviewer runs (a failed read refuses " +
				"the run, and a body over 100,000 characters is refused until shortened), each reviewer is told so, shown the PR body as data, and makes the " +
				"security pass over the diff and body without running anything, reporting a failure as a high `Security pass:` finding. " +
				"Its quest review status then names the body's digest and the pass: security clear when no `Security pass:` finding is open, " +
				"whatever else is, and security failed otherwise, which --accept never clears.\n\n" +
				"Before the reviewers run, the head gets a risk tier, low, medium, or high, from its change alone, never " +
				"from who wrote it: who is hurt if it is wrong, and whether anything catches it first. A changed path, " +
				"either side of a rename, that a pattern holds makes it high: RISK.md, .github/workflows/, .github/actions/, and each pattern the `## High` list of the base's " +
				"RISK.md names, read from the base's tip so a change cannot lower its own tier. Each item of that list is a " +
				"backticked path from the repository's root, where `*` and `?` stay within one segment and a whole `**` " +
				"segment spans any number, then ` - ` and why its change is high; a RISK.md that cannot be read is a usage " +
				"error. Otherwise a classifier, " +
				`${classifiers}, reads the diff and the base's RISK.md, if any, which says what is customer-facing, ` +
				"in one read-only turn and replies with a tier and its reason. One that is logged out, whose login the " +
				"API rejects, or at its usage limit passes the turn to the next; when none is left, the run fails on the " +
				"limit that resets first if every one whose CLI is installed hit its own, else as an outage naming why each failed when none could run, and otherwise as a usage error. A later round on the same head, base " +
				"RISK.md, and built-in defaults reuses the tier unless --new. Reviewers never judge it. " +
				"A change that adds or changes a line under quest/, a new quest or a move included, is at least medium whatever " +
				"RISK.md says, since agents start that work unattended, as is any change to agent instructions (AGENTS.md, " +
				"AGENTS.override.md, CLAUDE.md, REVIEW.md, or SKILL.md at any depth, .claude/settings.json or " +
				".claude/settings.local.json at any depth, or a .claude/ or .agents/ rules, repo-rules, skills, agents, or " +
				"commands directory), a deletion or rename included: the classifier may answer only medium or high. " +
				"The tier combines with size to pick the level, so every low head runs a local reviewer. Each seat past the first is its own session, which reviews every head. " +
				"--model and --effort pin the first reviewer and fill the level's other seats from the rest of its models in order, so the seat count holds, though the reviewer it displaces may move to another seat; excluding models until fewer than the level's seats are left requires --harness to run one reviewer alone. " +
				"--override and --reason record the maintainer's tier for the branch, which holds until the reviewed " +
				"tier grows riskier than the one overridden, other than to the override's own tier.\n\n" +
				"Prints the size and where it came from, base, and head, its risk tier and reason, the classifier's tier, " +
				"an overridden line with the tier the maintainer overrode, " +
				"how it was set (model or paths), and reason, and for a model a classifier line (harness, model, " +
				"effort, session) and its usage line, a level line, ending in held when an earlier run's level holds it above this head's, an explored line, -1 or +1, when the PR's draw moved its level a rung, then for each reviewer its harness, model, and " +
				"effort, followed by second or third for those seats, session, round, an " +
				"unchanged line for a repeated round, or an accepted line for a round --accept repeats, a usage line per turn (input tokens, the " +
				"part read from the prompt cache, and output), a score from 0 to 10 for how ready the head is to land with " +
				"its one-sentence rationale, a recommendation line with the approach the reviewer would build instead when it recommends one, the finding count, each finding by its number, a notes line with the count and each note, then the last round's findings with " +
				"their numbers and dispositions; then the `record` line below and a last `next` line naming the author's next step: " +
				"`next decide` when a run still reports findings at the branch's checkpoint, its third review round at first (counting each run that runs a reviewer, across sessions and seats), to stop until the user picks " +
				"fixing them as recommended, accepting them, dropping the PR, or asking /quest-advice. It locks the branch: every later run, --new and --accept " +
				"included, is a usage error that runs nothing unless prefixed with QUEST_USER_ASKED=1 for the user's pick, which unlocks two more rounds (Rounds 4 and 5 after Round 3, " +
				"locking again at Round 5 with findings left); --new so attested starts the checkpoint over at Round 3, and an attestation on an unlocked branch moves nothing. A PR's own build is never locked. " +
				"From the branch's first round, when both seats reviewed the head and either holds a finding, each seat judges the other's findings, anonymized, in a fresh read-only turn of its own model, agreeing or refuting each with evidence; each one refuted goes to a tiebreaker, Neon then Fable at high effort from L and medium below, which upholds or dismisses it and checks the overall PR for simplifications or alternatives (a non-blocking recommendation, or a redesign flag when the approach is broken). A dismissed medium finding that is not irreversible closes as refuted, still posted with its round, printed unnumbered, and refuted in the same post, so the head can pass; any disputed high or irreversible finding, upheld or dismissed, or a redesign flag prints `next decide` with the ruling and locks the branch at once. " +
				"A round's finding count counts its open findings, which alone are numbered, adding closed and the count the tiebreaker closed. A run that cross-checked prints a crosscheck line per seat (harness, model, effort, agreed and refuted counts, or failed and why, when a failed turn or unusable reply leaves its peer's findings open), a skipped tiebreaker line per tiebreaker that could not run, a tiebreaker line, a ruling line per disputed finding with its refutation and ruling, a recommendation line when the tiebreaker suggests a simplification or alternative, and a redesign line when flagged. " +
				"`next respond` to fix or refute the findings, or `next done`, and for --accept `next done` or `next stop`. A reply without a valid score " +
				"fails as any malformed reply does. --json prints " +
				"one object: `rounds`, one per reviewer, `tallies`, every reviewer's findings across the branch's rounds, `risk`, the head's tier with its classification, `level`, `explored`, the PR's draw (-1, 0, or 1) before the XS..XL clamp and the level's floor, `skipped`, empty since a reviewer that cannot run fails the run, `tiebreak`, the cross-check and rulings or null, `accepted`, the maintainer's reason under --accept or null, `record`, and `next`.\n\n" +
				"When quest runs from the source of the checkout it judges (bun packages/cli/src/bin.ts, or a build there), the round still runs but posts nothing and sets no status: it prints `record skipped: ...` " +
				"telling you to rerun with an installed quest, and `next stop` where the round found nothing to fix, so a PR can exercise its own review changes without marking itself reviewed.\n\n" +
				"A fork's own PR can record with a GitHub status alone, and a caller who cannot push to the repository needs no Kixel Quest sign-in and skips recording unless Kixel Quest serves the repository to them. Other recording runs check Kixel Quest sign-in (quest login) and repository coverage before any reviewer runs. " +
				"After each run it finds the branch's open PR into the base: the one from the repository the base's remote pushes to, else the only one from another repository whose pushed head `HEAD` contains. " +
				"On GitHub it first sets the `quest review` commit status on the head, on the GitHub token, so push the head first: failure, which a run with no finding open sets to success once the post below is stored, " +
				"its description the head's risk tier and risk file and its outcome, its target the diff from the head's merge base with the PR's base, which the land gate counts only from a user who can push. " +
				"A pass or acceptance awaiting its post and success status has `, unrecorded` in the description. " +
				"For a token that cannot push, it sets none and prints `; status skipped: <why>` after the record's URL; a status GitHub refuses otherwise prints `; status refused: <why>` and exits 1. A branch whose open PR was replaced after the round was sized, as by one opening upstream mid-round, records nothing and fails. " +
				"A fork whose upstream keeps the quest tree records on its upstream's PR, or, with none there, on the fork's own open PR from the branch into the same base; " +
				"that PR posts below only where Kixel Quest serves the fork, else it prints `; post skipped: <why>` and its status alone records the run, or, for a token that cannot push, nothing does and it prints `record skipped: <why>`. " +
				"It then posts the run to Kixel Quest (POST /reviews, QUEST_KIXEL_URL naming another), and prints `record <url>`: the head, the base and merge base, the risk tier and reason, the classifier's tier and who set it, " +
				"this quest's version, and each reviewer's round, its seat (pick or second, plus third in historical records), session, round number, score and rationale, and findings with their file, line, and severity. " +
				"The interim status's node ID lets quest status identify the stored post. Its numeric ID orders one person's reviewer sessions in a seat. The post goes " +
				"with the outcome of each finding of an earlier posted round that this run fixed, refuted, carried forward, or dropped with --new. A carried or dropped finding is marked superseded. Outcomes go to the PR that held the finding and are kept for the branch's next post when the post fails. Notes are not posted. " +
				"Kixel Quest counts a run toward merging only when its poster can push, and quest status reads the review from its quest review commit status; the PR body is left as is. " +
				"--accept <reason> needs the QUEST_USER_ASKED=1 prefix, attesting the user's own acceptance pick, else it is a usage error. It runs no reviewer or classifier: it repeats each reviewer's last round of the same head, base, and merge base, failing as a usage error " +
				"when none classified and reviewed it, when a round not run alone under --harness ran at a lower level than the head needs, as after a resize or a lone run that raised the level, when a level lacks its second reviewer's round unless every round ran alone under --harness, or when no finding is open and no tiebreaker hand-back of the head awaits the maintainer; sets the status to failure " +
				"described `findings accepted, unrecorded`; posts the rounds as accepted, their findings deferred with the reason; sets the status to success described `findings accepted` once the post is stored; " +
				"and prints `next done`. When no status is set, as for a token that cannot push, or the post fails, it prints `next stop` and exits 1. With no " +
				"such PR, several from other repositories that `HEAD` contains, or a remote off GitHub, it prints `record skipped: <why>` and changes nothing.\n\n" +
				"--carry <reviewed-sha> with --reason carries only a high review: a passing high review of an ancestor of HEAD to HEAD when the edits since are trivial, such as formatting, typos, comments, or a one-line mechanical fix, running no reviewer or classifier and taking none of the flags that run, reset, or settle a round. " +
				"It refuses unless the branch's open PR is into the base repository itself, the token can push to it, the PR's author can too, this host is signed in to a Kixel Quest that serves it, the land gate counts a writer's passing quest review status of <reviewed-sha>'s diff set against the base's current risk file, " +
				"and that review's tier is high, since only high heads are held at landing and nothing ranks above high. " +
				"It sets the quest review status on HEAD with that review's risk and outcome and `, carried from <12 characters of reviewed-sha>`, failing and unrecorded until Kixel Quest stores a run naming the carried head and the reason with no rounds, then success, as a round's record does. " +
				"It prints a `carried <reviewed-sha> to <head>: <reason>` line, a `risk <tier>, <outcome>` line, the record line, and `next done`, or `next stop` and exit 1 when no status counts; --json prints `carried`, `risk`, `outcome`, `record`, and `next`.\n\n" +
				"Exits 0 once the round finishes, whatever it found, 2 for invalid arguments " +
				"or a checkout that cannot be reviewed, 3 when too few reviewers could run to fill the level's seats, no classifier could, or no tiebreaker could rule on a disputed finding, each not installed, logged " +
				"out, its login rejected, at its usage limit, or unable to run on this host, and 1 for other failures, including a PR GitHub will not show, a post Kixel Quest " +
				"refuses, or a status GitHub refuses. A post Kixel Quest refuses for now (HTTP 429 or 503, or no answer) is sent once more after its Retry-After, unless that is over a minute; " +
				"if it still is not stored, the run fails, keeping its rounds in their sessions and its outcomes for the branch's next post. " +
				"A PR replaced, or a contributor's PR body edited, during a retry's wait stops the send. " +
				"Before each send, a run that set a failing status checks that GitHub lists no quest review status of its diff (matched by its target URL) set after it, by GitHub's ascending status ids, and never overturns a newer one: " +
				"one found before a send fails it unsent, keeping its outcomes. GitHub's listing can lag a write, so a read that does not yet list the run's own status is not itself a newer one; only a listed status with a higher id is. " +
				"A passing run sets success once stored only while GitHub lists no quest review status on the head for any diff set after its failing one, checking again before GitHub is asked again after a rate limit; " +
				"otherwise it leaves the status as it is, prints `; status superseded: <why>` and `next stop: a newer quest review of this head governs it; run quest status`, and exits 1. A malformed `## Models` Size line the round reads, such as one naming no size, is a usage error, unless --size replaces it. A reviewer " +
				"named with --harness, --model, or --effort that cannot run prints its own error, such as " +
				"`error: <harness> hit its usage limit; resets <time>`, where <time> is the reset as an ISO 8601 UTC " +
				"timestamp, or `unknown` when the CLI named none; otherwise it prints `error: too few level <level> " +
				"reviewers could run: <model> <effort> (<error>), ...`, the models out for the same reason sharing one.",
		)
		.option(
			"--base <remote/branch>",
			"Base branch to review against (default: origin's default branch)",
		)
		.addOption(
			new Option(
				"--harness <name>",
				"The only reviewer to run, instead of the level's pick and second reviewer",
			).choices(REVIEW_HARNESSES),
		)
		.option(
			"--model <model>",
			"Model the pick, or --harness's reviewer, runs instead",
		)
		.option(
			"--effort <level>",
			"Reasoning effort the pick, or --harness's reviewer, runs at instead, never max",
			effortLevel,
		)
		.option(
			"--exclude-model <model>",
			"A model never picked to review it, with every model weaker than it, in place of avoiding models weaker than the PR's writers; repeat for each",
			(value: string, previous: string[] = []) => [...previous, value],
		)
		.addOption(
			new Option(
				"--size <size>",
				"The PR's size, instead of its quest's, its PR record's, or the default",
			).choices(SIZES),
		)
		.option(
			"--responses <file>",
			"The author's responses to the last round's findings; - reads stdin",
		)
		.option(
			"--new",
			"Start a new review session instead of resuming the branch's",
		)
		.option(
			"--branch <name>",
			"Branch whose review session to continue, instead of the checked-out one or its upstream",
		)
		.addOption(
			new Option(
				"--override <tier>",
				"The maintainer's tier for the branch, in place of the reviewed one until its change grows riskier",
			).choices(TIERS),
		)
		.option(
			"--reason <text>",
			"Why the maintainer overrode the tier, which --override requires, or why the edits --carry passes over are trivial",
		)
		.option(
			"--accept <reason>",
			"Accept the findings the head's last rounds left open, or a tiebreaker's hand-back of it, for the maintainer's reason, running no reviewer",
		)
		.option(
			"--carry <reviewed-sha>",
			"Carry the passing review of an ancestor of HEAD to HEAD for --reason, running no reviewer, when the edits since are trivial",
		)
		.option("--json", "Print one JSON object")
		.addOption(
			new Option("--claude-session <id>").argParser(nonEmpty).hideHelp(),
		)
		.action(
			(options: {
				base?: string;
				branch?: string;
				override?: Tier;
				reason?: string;
				carry?: string;
				harness?: ReviewHarness;
				model?: string;
				effort?: string;
				excludeModel?: string[];
				size?: Size;
				responses?: string;
				new?: boolean;
				accept?: string;
				json?: boolean;
				claudeSession?: string;
			}) => {
				if (options.carry !== undefined) {
					// Carrying repeats a pass, so it takes nothing that would run, reset, or settle a round.
					if (
						(options.responses ??
							options.override ??
							options.harness ??
							options.model ??
							options.effort ??
							options.excludeModel ??
							options.size ??
							options.new ??
							options.accept) !== undefined
					)
						throw new UsageError(
							"--carry runs no reviewer, so it takes no --responses, --override, --harness, --model, --effort, --exclude-model, --size, --new, or --accept",
						);
					const why = options.reason?.replace(/\s+/g, " ").trim();
					if (!why)
						throw new UsageError(
							"--carry needs --reason saying why the edits since are trivial",
						);
					// A PR's own build never records its own review, so it carries none either.
					if (runsFromCheckout(root(), out.entry))
						throw new UsageError(`--carry records a status, but ${OWN_REVIEW}`);
					pending = carryReview(
						{
							root: root(),
							base: options.base,
							branch: options.branch,
							from: options.carry,
							reason: why,
						},
						{ ...forgeDependencies(), ...claimDependencies() },
					).then(
						(carried) => {
							const { status } = carried;
							const next =
								status === undefined
									? `next done: ${carried.head} carries the ${carried.attested.outcome} review of ${carried.from}`
									: "superseded" in status
										? "next stop: a newer quest review of this head governs it; run quest status"
										: "next stop: the carry counts only once a writer's token sets the quest review status on the pushed head";
							const unset =
								status === undefined
									? ""
									: "skipped" in status
										? `; status skipped: ${status.skipped}`
										: "superseded" in status
											? `; status superseded: ${status.superseded}`
											: `; status refused: ${status.refused}`;
							if (options.json)
								print(
									JSON.stringify({
										carried: {
											from: carried.from,
											head: carried.head,
											reason: why,
										},
										risk: {
											tier: carried.attested.tier,
											riskFile: carried.attested.riskFile,
										},
										outcome: carried.attested.outcome,
										record: {
											url: carried.url,
											...(status !== undefined && { status }),
										},
										next,
									}),
								);
							else {
								print(`carried ${carried.from} to ${carried.head}: ${why}`);
								print(
									`risk ${carried.attested.tier}, ${carried.attested.outcome}`,
								);
								print(`record ${carried.url}${unset}`);
								print(next);
							}
							return status === undefined ? 0 : 1;
						},
						(error) => reviewFailure(error),
					);
					return;
				}
				const accept = options.accept?.replace(/\s+/g, " ").trim();
				if (accept === "")
					throw new UsageError("--accept needs the maintainer's reason");
				// Accepting judges the rounds already run on the head, so it takes nothing that would run or reset one.
				if (
					accept !== undefined &&
					(options.responses ??
						options.override ??
						options.harness ??
						options.model ??
						options.effort ??
						options.new) !== undefined
				)
					throw new UsageError(
						"--accept runs no reviewer, so it takes no --responses, --override, --harness, --model, --effort, or --new",
					);
				const responses =
					options.responses === undefined
						? undefined
						: readFileSync(
								options.responses === "-" ? 0 : options.responses,
								"utf8",
							);
				if ((options.override === undefined) !== (options.reason === undefined))
					throw new UsageError("--override and --reason go together");
				const reason = options.reason?.replace(/\s+/g, " ").trim();
				if (reason === "")
					throw new UsageError("--reason needs the maintainer's reason");
				const override =
					options.override === undefined
						? undefined
						: { tier: options.override, reason: reason! };
				const github = claimDependencies();
				// Queued once the round's record names its sessions, so the sender never reads one as ordinary work.
				const started: Started[] = [];
				// Each carries the PR the round recorded on, so the sender never credits a stranger fork's PR on the same branch name.
				const queueStarted = (pull: string | null, fork?: Fork): void => {
					for (const session of started.splice(0)) {
						// Only the dashboard loses a session that is not queued, so it never fails the round.
						try {
							for (const notice of queue(
								{ ...session, pull, ...(fork && { base: fork }) },
								process.env,
							).notices)
								warn(notice.replace(/^quest: /, ""));
						} catch (error) {
							warn(
								`cannot queue this session's record: ${error instanceof Error ? error.message : String(error)}`,
							);
						}
					}
				};
				// Decided once, before the round: a PR's own build never records its own review, whatever it finds.
				const own = runsFromCheckout(root(), out.entry);
				// Check where the review can be recorded before a reviewer spends a round.
				const posting = own
					? undefined
					: (dir: string, base: string, branch: string, baseSha: string) =>
							requirePosting(dir, base, branch, baseSha, {
								...forgeDependencies(),
								...github,
							});
				const run = review(
					{
						...options,
						root: root(),
						exclude: options.excludeModel,
						responses,
						fresh: options.new,
						override,
						accept,
						own,
					},
					{
						env: process.env,
						models: (dir, base, branch) =>
							pullModels(dir, base, branch, github),
						writers: (pull, pullModels) =>
							knownWriters(
								pull,
								invokingSession(process.env, options.claudeSession),
								{
									env: process.env,
									home: homedir(),
									fetch,
									pullModels,
									warn,
								},
							),
						posting,
						// A PR's own build reads no forge, so it takes no PR for merged.
						merged: own ? undefined : (pull) => pullMerged(pull, github),
						// A PR's own build reads no forge, so it can tell no contributor.
						contributor: own
							? undefined
							: (dir, base, branch) =>
									pullContributor(dir, base, branch, github),
						// A build that posts nothing needs no forge login, so without one it tells PRs apart by their heads.
						...(own && {
							identify: (dir: string, base: string, branch: string) =>
								pullOn(dir, base, branch, github).catch(() => null),
						}),
						queue: (session) => started.push(session),
					},
				);
				pending = run.then(
					async (reviewed) => {
						const { rounds, tallies, risk, skipped } = reviewed;
						// The rounds are saved in their sessions either way, so their report prints before a failed record.
						let record: Recorded | undefined;
						let failure: unknown;
						try {
							record = own
								? { skipped: OWN_REVIEW }
								: await recordRounds(root(), reviewed, {
										...forgeDependencies(),
										...github,
									});
						} catch (error) {
							failure = error;
						}
						queueStarted(
							record !== undefined && "url" in record ? record.url : null,
							record !== undefined && "url" in record ? record.fork : undefined,
						);
						const status =
							record !== undefined && "url" in record
								? record.status
								: undefined;
						// An acceptance is the status alone, so one no status records has not happened.
						const accepting = reviewed.accepted !== undefined;
						const attested =
							failure === undefined &&
							record !== undefined &&
							"url" in record &&
							!status;
						if (accepting && attested)
							reviewed.remember?.(
								record !== undefined &&
									"url" in record &&
									record.post !== undefined,
								record !== undefined && "url" in record
									? (record.left ?? [])
									: [],
							);
						const next =
							status !== undefined && "superseded" in status
								? "next stop: a newer quest review of this head governs it; run quest status"
								: !accepting
									? own &&
										nextStep(
											rounds,
											reviewed.checkpoint,
											true,
											reviewed.tiebreak,
										).startsWith("next done")
										? `next stop: nothing was recorded, so ${OWN_REVIEW}`
										: nextStep(
												rounds,
												reviewed.checkpoint,
												!own,
												reviewed.tiebreak,
											)
									: attested
										? "next done: the maintainer accepted the findings left open on this head"
										: failure !== undefined
											? "next stop: the acceptance was not recorded; fix what the error names, then accept again"
											: "next stop: an acceptance counts only once a maintainer's token sets the quest review status on the pushed head";
						if (options.json)
							print(
								JSON.stringify({
									rounds,
									tallies,
									risk,
									level: reviewed.level,
									explored: reviewed.explored,
									skipped,
									tiebreak: reviewed.tiebreak ?? null,
									accepted: reviewed.accepted ?? null,
									record: record ?? null,
									next,
								}),
							);
						else {
							for (const line of roundLines(reviewed)) print(line);
							if (record !== undefined)
								print(
									"url" in record
										? `record ${record.url}${status === undefined ? "" : "skipped" in status ? `; status skipped: ${status.skipped}` : "superseded" in status ? `; status superseded: ${status.superseded}` : `; status refused: ${status.refused}`}${record.post === undefined ? "" : `; post skipped: ${record.post.skipped}`}`
										: `record skipped: ${record.skipped}`,
								);
							print(next);
						}
						if (failure === undefined)
							return (status !== undefined &&
								("refused" in status || "superseded" in status)) ||
								(accepting && !attested)
								? 1
								: 0;
						warn(
							`the round finished, but recording it failed: ${failure instanceof Error ? failure.message : String(failure)}`,
						);
						return 1;
					},
					(error) => {
						queueStarted(null);
						return reviewFailure(error);
					},
				);
			},
		);

	program
		.command("advise")
		.summary(
			"Ask a stronger model, read-only, about a PR decision, a stuck branch, or a quest plan before starting",
		)
		.description(
			"Ask a stronger model about a PR decision, a fresh approach to the checkout's committed branch when work stalls, " +
				"or (with --quest <path>) a pre-start critique of a quest plan against the current base codebase before implementation begins. " +
				"Focuses on the best long-term architectural direction and simplicity, and may challenge settled maintainer decisions when " +
				"reality in the codebase clashes with them or a meaningfully simpler alternative exists. Nothing it says is applied automatically. " +
				"State the choices and constraints, or what was tried and where it is stuck (optional extra focus with --quest). - reads the question from stdin. " +
				"On a branch, the advisor also gets the quest file the branch names, the open PR's body, the review rounds saved for the branch, " +
				"and the base's agent instructions in place of the checkout's, and compares two or three approaches with verdict keep, revise, accept, or drop; " +
				"--limit passes an explicit request limit and the advisor reports whether its recommendation goes past it. " +
				"With --quest <path>, the advisor reads the quest and its epic README from the base branch against the base tree and returns verdict proceed, revise, or drop, " +
				"whether it challenges a settled decision, concrete risks with code evidence, and proposed plan changes.\n\n" +
				"The advisor is the first model that can run on the PR's review level (or the quest's size with --quest), as quest review holds it, or the " +
				"level its size gives at medium risk until a review ran or when the branch has no PR, sized as quest review sizes it, planned quests and oversized diffs included: " +
				`${advisorLevels}. One that is not installed, logged out, at its ` +
				"usage limit, or cannot be sandboxed on this host passes the question on, as does one whose reply does " +
				"not fit the schema, and the output names each in a skipped line. --harness asks only that level's model of that harness, at its listed model and effort unless --model or " +
				"--effort replaces them, and passes it over to none. Each runs read-only: Claude Code and Codex as `quest review` runs its reviewers, " +
				"in the checkout with no write tool and no settings or project config, and agy with no shell, reading " +
				"an export of the head (or base with --quest) and the change's diff from a private directory outside any repository, past deny " +
				"rules on commands, writes, web requests, MCP calls, and reads outside that directory. agy compares its " +
				"rules case-sensitively, so a host whose path to that directory matches names case-insensitively, as " +
				"macOS's default volume, passes it over. It runs agy on the user's own Antigravity login with no " +
				"ANTIGRAVITY_* or AGY_* variable.\n\n" +
				"One call runs on a branch (or quest) at a time: a second refuses before any advisor runs. Every call is kept under the clone's common Git directory in quest/advise/, " +
				"with its level, the models it passed over, and each session it started and, for agy, whose transcripts token-max cannot read, the tokens it " +
				"reported, priced at the model's API list rate, or marked incomplete where no rate is known. Each " +
				"session is queued for Kixel Quest with role advising, and `quest usage` counts it so.\n\n" +
				"Exits 0 with the advice, 1 when another call is running on the branch or on another failure, 2 on a usage " +
				"error, and 3 when no advisor could run.",
		)
		.argument(
			"[question...]",
			"The choices and constraints, or what you tried and where you are stuck (optional with --quest). - reads stdin.",
		)
		.option(
			"--quest <path>",
			"Critique a quest plan on the base before starting work, instead of a branch",
		)
		.option(
			"--base <remote/branch>",
			"Base branch the change is against (default: origin's default branch)",
		)
		.option(
			"--branch <name>",
			"Branch whose quest, PR, and saved rounds the checkout's HEAD stands for, instead of the checked-out one or its upstream",
		)
		.option(
			"--limit <text>",
			"An explicit limit the request you work on states, such as fix the packaging only",
		)
		.option("--json", "Print the advice as JSON")
		.addOption(
			new Option(
				"--harness <name>",
				"The only advisor to ask, at the PR's level",
			).choices([
				...new Set(
					SIZES.flatMap((level) => ADVICE[level].models.map((e) => e.harness)),
				),
			]),
		)
		.option("--model <model>", "Model --harness's advisor runs instead")
		.option(
			"--effort <level>",
			"Reasoning effort --harness's advisor runs at instead, never max",
			effortLevel,
		)
		.action(
			(
				words: string[],
				options: {
					quest?: string;
					base?: string;
					branch?: string;
					harness?: HarnessName;
					model?: string;
					effort?: string;
					limit?: string;
					json?: boolean;
				},
			) => {
				const question =
					words.length === 1 && words[0] === "-"
						? readFileSync(0, "utf8")
						: words.join(" ");
				// An interrupt stops the PR lookup and the running advisor, whose CLI it also reaches, and asks no other.
				const interrupted = new AbortController();
				const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
				const stop = () =>
					interrupted.abort(new Error("quest advise was interrupted"));
				for (const name of signals) process.on(name, stop);
				const github = claimDependencies(interrupted.signal);
				const enqueue = (session: Parameters<typeof queue>[0]) => {
					// Only the dashboard loses a session that is not queued, so it never fails the call.
					try {
						for (const notice of queue(session, process.env).notices)
							warn(notice.replace(/^quest: /, ""));
					} catch (error) {
						warn(
							`cannot queue this session's record: ${error instanceof Error ? error.message : String(error)}`,
						);
					}
				};
				const run =
					options.quest !== undefined
						? (() => {
								if (options.branch !== undefined)
									return Promise.reject(
										new ReviewInputError(
											"--quest critiques a quest on the base, not a branch",
										),
									);
								if (options.limit !== undefined)
									return Promise.reject(
										new ReviewInputError(
											"--limit applies to branch advice, not --quest",
										),
									);
								return adviseQuest(
									{
										root: root(),
										quest: options.quest,
										...(question.trim() !== "" && { question }),
										...(options.base !== undefined && { base: options.base }),
										...(options.harness !== undefined && {
											harness: options.harness,
										}),
										...(options.model !== undefined && {
											model: options.model,
										}),
										...(options.effort !== undefined && {
											effort: options.effort,
										}),
									},
									{
										env: process.env,
										signal: interrupted.signal,
										queue: enqueue,
										resolveBase: async (gitRoot) => {
											const up = await upstream(
												gitRoot,
												requireRemote(gitRoot, "origin"),
												github,
											);
											const refs = upstreamRefs(gitRoot, up.git);
											return { ref: up.git, sha: refs.base };
										},
									},
								).then((advised) => {
									if (options.json)
										print(
											JSON.stringify({ ...advised.call, entry: advised.entry }),
										);
									else for (const line of planAdviceLines(advised)) print(line);
									return 0;
								});
							})()
						: advise(
								{ ...options, root: root(), question },
								{
									env: process.env,
									pull: (dir, base, branch) =>
										pullBody(dir, base, branch, github),
									merged: (pull) => pullMerged(pull, github),
									signal: interrupted.signal,
									queue: enqueue,
								},
							).then((advised) => {
								if (options.json)
									print(
										JSON.stringify({ ...advised.call, entry: advised.entry }),
									);
								else for (const line of adviceLines(advised)) print(line);
								return 0;
							});
				pending = run
					.catch((error) => {
						if (error instanceof AdviseBusyError) {
							out.stderr(`error: ${error.message}\n`);
							return 1;
						}
						if (error instanceof ReviewerUnavailableError) {
							out.stderr(`error: ${error.message}\n`);
							return 3;
						}
						// Every advisor ran but none answered usably: a failure, not a usage error.
						if (error instanceof UnansweredError) {
							warn(error.message);
							return 1;
						}
						return reviewFailure(error);
					})
					.finally(() => {
						for (const name of signals) process.off(name, stop);
					});
			},
		);

	/** Changes on stdout; mentions and check findings on stderr, which fail the command. */
	const report = (result: Report): number => {
		for (const line of result.changes) print(line);
		for (const line of result.warnings) warn(line);
		for (const line of result.findings) warn(line);
		return result.findings.length > 0 ? 1 : 0;
	};

	program
		.command("mv")
		.summary("Move a quest or epic and rewrite the links to it")
		.description(
			"Move a quest, or an epic directory and everything under it, with git mv, and rewrite every " +
				"root-absolute link to it under quest/. The change is staged, except edits to untracked drafts.\n\n" +
				"Refuses the root epic and milestones, which are permanent. Refuses outside a git work tree, when " +
				"the destination exists, and while a moved quest has a claim branch or open PR on origin, or on " +
				"the upstream that holds origin's claims (see quest start), since the old branch would no longer name it. A " +
				"quest belongs to the epic whose directory holds it, so moving it into another directory moves it " +
				"into that epic.\n\n" +
				"Prints R for the move and M for each edited document. Mentions of the old path that are not links, " +
				"or are outside quest/, are reported on stderr and left alone. Runs quest check on the result and " +
				"exits 1 if it fails.",
		)
		.argument(
			"<from>",
			"Quest file or epic directory, as /quest/..., quest/..., or a filesystem path",
		)
		.argument("<to>", "Its new path, which must not exist")
		.action((from: string, to: string) => {
			pending = moveQuest(root(), from, to, claimDependencies()).then(
				report,
				(error: unknown) => {
					warn(error instanceof Error ? error.message : String(error));
					return 1;
				},
			);
		});

	program
		.command("rm")
		.summary("Delete a quest or epic and drop the links to it")
		.description(
			"Delete a quest, or an epic and the quests under it, with git rm, and drop every Required, Related, " +
				"or Closes entry that links to it, with any heading left empty, and turns any other link to it into its " +
				"plain text. It also drops every Required link to a " +
				"finished milestone, one whose directory holds no other quest and whose README has no Required left, " +
				"and every epic's Required entry naming a quest in its own directory. The change is staged, except edits " +
				"to untracked drafts.\n\n" +
				"Refuses outside a git work tree. An epic is its directory or README; removing one that holds other " +
				"tracked quests requires -r. The root epic is permanent. A milestone is removed only once it holds no " +
				"other quest and its README has no claim branch or open PR on origin or its upstream. Only quest documents git " +
				"tracks are deleted: an epic's other tracked files and its untracked drafts stay, each named on stderr, " +
				"and an untracked draft alone is refused.\n\n" +
				"Prints D for each deleted quest and M for each edited document. Mentions that are not links, " +
				"or are outside quest/, are reported on stderr and left alone. Runs quest check on the result and " +
				"exits 1 if it fails.",
		)
		.argument("<path>", "Quest file, or epic directory or README")
		.option("-r, --recursive", "Remove an epic with the quests under it")
		.action((path: string, options: { recursive?: boolean }) => {
			pending = removeQuest(
				root(),
				path,
				options.recursive ?? false,
				claimDependencies(),
			).then(report, (error: unknown) => {
				warn(error instanceof Error ? error.message : String(error));
				return 1;
			});
		});

	program
		.command("resolve")
		.summary(
			"Merge driver: resolve concurrent edits to a quest's link lists and links",
		)
		.description(
			"Merge driver: merge <theirs> into <ours> from <base> by lines, as git merge-file does, and write the " +
				"result to <ours>. A conflict that only edits the entries of one Required, Related, or Closes list is " +
				"resolved: entries either side removed stay removed, entries either side added are kept in their " +
				"place, ours before theirs, and an entry only one side changed takes that change. Entries match by " +
				"their opening link. Any other conflict whose text outside inline [label](target) links is the same on " +
				"all three versions, each link changed on at most one side and none of the changed ones opening a list " +
				"entry or in a heading, takes each link from the side that changed it. Any other conflict, including other prose, a heading, an entry both sides " +
				"changed, or a reordered list, keeps standard conflict markers, showing the base when merge.conflictStyle is diff3 " +
				"or zdiff3. Exits 1 when a conflict remains. A binary file exits 1 too, leaving <ours> as it was, so " +
				"git records a binary conflict. A non-UTF-8 file fails, leaving <ours> as it was, so the driver falls " +
				"back to git merge-file.\n\n" +
				"quest init registers it for quest/**/*.md as the merge.quest driver, replacing an older quest's " +
				"quest/** line. Any other command registers the driver " +
				"in the clone's config when .gitattributes names merge=quest and no config sets it, or the one set is a " +
				"driver an older quest registered; a custom driver stays. Without quest on " +
				"the merge's PATH, the driver falls back to git merge-file, and when conflicts remain it prints to stderr " +
				"that the file's link lists were not auto-resolved. GitHub's merges ignore merge drivers.",
		)
		.argument("<ours>", "Our version, overwritten with the result (git's %A)")
		.argument("<base>", "The common ancestor (git's %O)")
		.argument("<theirs>", "Their version (git's %B)")
		.option(
			"--marker-size <size>",
			"Conflict marker length (git's %L; default: 7)",
			positiveInteger("marker-size"),
		)
		.option(
			"--ours-label <label>",
			"Our conflict label (git's %X; default: ours)",
		)
		.option(
			"--base-label <label>",
			"Ancestor conflict label (git's %S; default: base)",
		)
		.option(
			"--theirs-label <label>",
			"Their conflict label (git's %Y; default: theirs)",
		)
		.action(
			(ours: string, base: string, theirs: string, options: ResolveOptions) => {
				try {
					if (resolveFile(ours, base, theirs, options) > 0) code = 1;
				} catch (error) {
					warn(error instanceof Error ? error.message : String(error));
					// Exit 1 means conflicts remain, so git keeps both sides of a binary file; above it sends the
					// driver to git merge-file.
					code = error instanceof BinaryFile ? 1 : 2;
				}
			},
		);

	program
		.command("guide")
		.summary(
			"Print the quest guide: the format, workflow, and rules agents follow",
		)
		.description(
			"Print the quest guide: the format, workflow, and rules agents follow. Each skill already carries the " +
				`sections it needs. Name sections to print only those, in the guide's order: ${GUIDE_SECTIONS.join(", ")}.`,
		)
		.argument("[section...]", "Sections to print, ignoring case")
		.action((sections: string[]) => {
			if (sections.length === 0) return out.stdout(GUIDE);
			for (const section of sections) {
				try {
					sectionHeading(section);
				} catch (error) {
					throw new UsageError(
						error instanceof Error ? error.message : String(error),
					);
				}
			}
			out.stdout(`${guideSections(sections)}\n`);
		});

	program
		.command("context")
		.summary(
			"Print the engineering rules agents follow in every task, or on-demand topic packs",
		)
		.description(
			"Print the engineering rules agents follow in every task, before the repository's own. The hooks " +
				"`quest setup` installs add them to each Claude Code and Codex session in a repository that uses " +
				"Quest, so its agents need not run this, and check the rules under its last section, Checked, on " +
				"each tool call, so the context they add leaves that section out.\n\n" +
				`Name one or more topic packs to print only those, in order (${CONTEXT_PACKS.map((p) => p.name).join(", ")}). ` +
				"PreToolUse hooks inject matching packs once per session when Claude Code reads or edits matching files (edits and writes only for `prompting`), Codex edits them with `apply_patch`, or an agent runs matching commands; a Codex shell read triggers no language pack.\n\n" +
				"`rule:<name>` prints a standard rule file, named by its path under its rules directory without `.md`: " +
				"the user's in $CLAUDE_CONFIG_DIR/rules (else ~/.claude/rules), ~/.agents/rules, and ~/.agents/repo-rules, and in a repository " +
				"that uses Quest its .claude/rules and .agents/rules, each walked recursively, counting a linked copy once. " +
				"A repository's rule file must resolve inside its checkout, and one reached through a link must be a file " +
				"git tracks. Claude Code loads the .claude/rules files itself, so the hooks add the others at session start " +
				"(those without `paths:` frontmatter) and on reads and edits (those whose `paths:` globs match the file, " +
				"relative to the checkout, or absolute for an absolute glob). Codex loads none, so its hooks add all of " +
				"them: at session start and when `apply_patch` edits a matching file, once per session. " +
				"A file under ~/.agents/repo-rules must name in `repos:` frontmatter the GitHub `origin` repositories it " +
				"applies to (`owner/repo` or `owner/*`, ignoring case), and loads only in a checkout whose origin matches, " +
				"composing with `paths:`; `repos:` anywhere else is an error, so an older quest never loads it everywhere. " +
				"Unconditional rules that do not fit the hook's context limit are named instead. Without a name, this " +
				"also prints the unconditional rules, within the same limit, for agents whose harness runs no hook.",
		)
		.argument(
			"[name...]",
			"Topic packs, ignoring case, and `rule:<name>` rule files to print",
		)
		.option("--list", "List available topic packs and rule files")
		.action((names: string[], options: { list?: boolean }) => {
			if (options.list && names.length > 0)
				throw new UsageError("--list takes no names");
			// A bundled pack needs no rule files, so only a listing or a `rule:` name walks them.
			const wantsRules =
				options.list ||
				names.length === 0 ||
				names.some((name) => name.startsWith("rule:"));
			const rules = wantsRules ? discoverRules(questRoot(resolve(root()))) : [];
			if (options.list) {
				for (const pack of CONTEXT_PACKS)
					print(`${pack.name} - ${pack.description}`);
				for (const rule of rules) {
					const scope =
						"error" in rule
							? `skipped: ${rule.error}`
							: [
									...(rule.repos.length > 0
										? [`repos: ${rule.repos.join(", ")}`]
										: []),
									rule.paths.length > 0
										? `paths: ${rule.paths.join(", ")}`
										: "always",
								].join("; ");
					print(`rule:${rule.name} - ${rule.path} (${scope})`);
				}
				return;
			}
			if (names.length === 0) {
				// The unconditional rules within the hook's limit, so a hookless harness gets them in one call.
				return out.stdout(
					startContext(`${CONTEXT}\n${CHECKED_CONTEXT}`, rules),
				);
			}
			const packs = new Set<string>();
			const named = new Set<(typeof rules)[number]>();
			for (const name of names) {
				if (name.startsWith("rule:")) {
					const matches = rules.filter(
						(rule) => rule.name === name.slice("rule:".length),
					);
					if (matches.length === 0)
						throw new UsageError(
							`no rule named ${name} (have: ${rules.map((rule) => `rule:${rule.name}`).join(", ") || "none"})`,
						);
					// A namesake that cannot be read still leaves the readable ones to print.
					const readable = matches.filter((rule) => "body" in rule);
					if (readable.length === 0)
						throw new UsageError(
							matches
								.map(
									(rule) =>
										`${rule.path}: ${"error" in rule ? rule.error : ""}`,
								)
								.join("\n"),
						);
					for (const rule of readable) named.add(rule);
					continue;
				}
				try {
					packs.add(contextPack(name).name);
				} catch (error) {
					throw new UsageError(
						`${error instanceof Error ? error.message : String(error)}; rule files take \`rule:<name>\``,
					);
				}
			}
			const parts = [
				...(packs.size > 0 ? [contextPacks([...packs])] : []),
				...(named.size > 0
					? [ruleBodies(rules.filter((rule) => named.has(rule)))]
					: []),
			];
			out.stdout(parts.join("\n"));
		});

	program
		.command("skill")
		.summary("Print a skill's instructions, or list the skills with no name")
		.description(
			"Print a skill's instructions, or list the skills with no name.\n\n" +
				"A repository installs only a stub per skill, so the pinned binary decides what every agent follows. " +
				"Claude Code's stub runs this when the skill is invoked and reads its output in place; the stub other " +
				"agents read asks them to run it. It prints the skill's own instructions, then each skill it builds " +
				"on, then the quest guide's sections any of them use, so one call holds everything the skill needs.",
		)
		.argument("[name]", "Skill to print")
		.action((name: string | undefined) => {
			if (name === undefined) {
				for (const s of SKILLS) print(`${s.name} - ${s.description}`);
				return;
			}
			const found = skill(name);
			if (!found)
				throw new Error(
					`no skill named ${name} (have: ${SKILLS.map((s) => s.name).join(", ")})`,
				);
			out.stdout(found.instructions);
		});

	program
		.command("audit")
		.summary(
			"Print a shipped audit's definition, or list the audits with no name",
		)
		.description(
			"Print a shipped audit's definition, or list the audits with no name, each with the title its stub takes, size included.\n\n" +
				"A quest whose ## Audit section names an audit runs it, and the pinned binary decides what the audit checks. " +
				"It prints what to look for and what each finding becomes, then how the run plans the next one. " +
				"`quest init` plants a stub for each audit no quest names, unless the root quest/README.md lists it under " +
				"## Skipped audits.",
		)
		.argument("[name]", "Audit to print")
		.action((name: string | undefined) => {
			if (name === undefined) {
				for (const a of AUDITS) print(`${a.name} - ${a.title}`);
				return;
			}
			const text = audit(name);
			if (text === undefined)
				throw new Error(
					`no audit named ${name} (have: ${AUDITS.map((a) => a.name).join(", ")})`,
				);
			out.stdout(text);
		});

	const listed = (hooks: readonly HookEntry[]) =>
		hooks
			.map((h) => (h.matcher ? `${h.event} (${h.matcher})` : h.event))
			.join(", ");
	program
		.command("setup")
		.summary(
			"Configure your own Claude Code, Codex, and Antigravity settings for quest work",
		)
		.description(
			"Configure your own Claude Code settings for quest work, in $CLAUDE_CONFIG_DIR/settings.json or else " +
				"~/.claude/settings.json, Codex's in $CODEX_HOME/hooks.json or else ~/.codex/hooks.json when " +
				"that directory exists, and Antigravity's in ~/.gemini/config/hooks.json when that directory exists, " +
				"keeping every other setting and hook. ~ is $HOME, or %USERPROFILE% on Windows; with it unset, setup " +
				"fails rather than guess. Touches no repository.\n\n" +
				`Sets Claude Code's env.BASH_MAX_TIMEOUT_MS and env.BASH_DEFAULT_TIMEOUT_MS to ${BASH_MAX_TIMEOUT_MS}, so a ` +
				"foreground command, such as a blocking wait or a long build, runs 55 minutes without the agent passing " +
				"a timeout: just under the 1h prompt-cache TTL. " +
				`Installs Claude Code's ${listed(CLAUDE_HOOKS)} hooks, Codex's ${listed(CODEX_HOOKS)} hooks, and ` +
				`Antigravity's ${listed(AGY_HOOKS)} hook under the name \`${AGY_HOOK_NAME}\`. ` +
				"The start hooks add `quest context` to each session and Claude Code subagent in a repository that " +
				"uses Quest, and again after compaction, so agents never run it themselves. PreToolUse blocks tool " +
				"calls there that break a rule a program can check: em dashes an agent writes, a push without an " +
				"explicit refspec, a force-push or rebase, a GitHub post without its `(Written by ...)` footer, " +
				"scratch files in /tmp, Quest worker launches in calls with shell `&` or under `nohup` or `setsid`, " +
				"waits using `tail --pid` on `/dev/null`, " +
				"and a question dialog that recommends none of its options. Stop and " +
				"SubagentStop refuse to end an agent's turn while a `quest gate` it started runs in the background, and " +
				"so do `quest agent start`, `resume`, or `wait`, or `quest wait`, except in an attended session's Stop. PreToolUse and the PostToolUse hooks also sample each " +
				"shell call's CPU for the session's record; Antigravity's PreToolUse only blocks. Each runs `quest hook`, or `quest hook --codex` for Codex " +
				"or `quest hook --agy` for Antigravity, so `quest` must be on the PATH the agent starts " +
				"with, and Codex asks to trust its hooks once through /hooks.\n\n" +
				"With --worktrees, also installs Claude Code's " +
				WORKTREE_HOOKS.map((h) => h.event).join(", ") +
				" hooks running `quest worktree hook`, which hand Claude Code's worktrees to `quest worktree`; " +
				"--no-worktrees takes them out, and without either a rerun keeps them as they are. Only one hook " +
				"can manage Claude's worktrees, so remove any other WorktreeCreate or WorktreeRemove hook first.\n\n" +
				"Host metrics and transcript uploads default to off. On a terminal, setup asks for each unset preference, " +
				"or asks again with --reconfigure. Explicit flags answer without a prompt. Without a terminal, setup " +
				"keeps preferences as they are unless given flags. Host metrics are host-wide, and disabling them " +
				"clears queued metrics and logs. With host metrics on, the record sender scrapes the Prometheus " +
				"/metrics of each local cache that config.json's telemetry.cacheMetrics names, mbx (an mbx cache " +
				"server) and nix (harmonia), hourly into cache-savings/; none is probed unless named. Its host sampler " +
				"attributes cgroups Quest creates and standard systemd units to workload groups, and telemetry.cgroupGroups " +
				'may map land, ci, agents, or nix to cgroup path prefixes, such as {"ci": ["/ci.slice"]}. ' +
				"Transcript consent, which also covers the decision records read from transcripts, is per Kixel Quest origin; with " +
				"ingest configured (QUEST_INGEST_URL with QUEST_INGEST_TOKEN, or ingest.json when neither variable is set; a URL alone configures none), transcripts stay local and --decisions alone governs decision records. To enable transcripts " +
				"after signing in with them disabled, run `quest login --transcripts`. --remove leaves telemetry preferences alone. " +
				"Explicit flags take effect before any prompt or hook change. Setup fails before asking anything or changing hooks " +
				"while another host holds the sign-ins file's lock, as on a shared config volume.\n\n" +
				"Validates each whole file, then writes it once and prints each change; settings that are not a JSON " +
				"object, or whose env or hooks are malformed, are an error and stay unchanged. Rerun it after " +
				"upgrading Quest; it replaces Quest's earlier hooks and changes nothing when all is set.",
		)
		.option("--worktrees", "Also install the worktree hooks")
		.option("--no-worktrees", "Remove the worktree hooks")
		.option(
			"--decisions",
			"Enable decision record uploads to the ingest server on this host",
		)
		.option(
			"--no-decisions",
			"Disable decision record uploads to the ingest server on this host",
		)
		.option("--host-metrics", "Enable host metrics on this host")
		.option(
			"--no-host-metrics",
			"Disable host metrics and delete their pending local data",
		)
		.option(
			"--transcripts",
			"Opt in to transcript uploads, and the decision records read from them, for this Kixel Quest origin",
		)
		.option(
			"--no-transcripts",
			"Stop transcript uploads, and the decision records read from them, for this Kixel Quest origin",
		)
		.option(
			"--reconfigure",
			"On a terminal, ask about telemetry preferences again",
		)
		.option(
			"--remove",
			"Remove Quest's hooks, and each timeout while it still holds Quest's value",
		)
		.action(
			(
				options: Parameters<typeof setupTelemetry>[0] & {
					remove?: boolean;
					worktrees?: boolean;
				},
			) => {
				const hooks = () => {
					for (const target of targets()) {
						const changes = setup(target, options);
						for (const line of changes) print(line);
						if (
							target.kind === "codex" &&
							changes.length > 0 &&
							!options.remove
						)
							print(
								`${target.path}: review and trust Quest's hooks with /hooks in Codex`,
							);
					}
				};
				if (options.remove) return hooks();
				// Telemetry goes first, so a malformed settings file cannot keep an opt-out from taking effect.
				settle(
					withQuestions((ask) =>
						setupTelemetry(options, {
							env: process.env,
							ask: process.stdin.isTTY ? ask : undefined,
							say: print,
						}),
					).then(hooks),
					() => {},
				);
			},
		);

	program
		.command("hook")
		.summary(
			"Handle a Claude Code, Codex, or Antigravity hook event `quest setup` installed, read on stdin",
		)
		.description(
			"Handle the Claude Code, Codex, or Antigravity hook event whose JSON input arrives on stdin, for the entries " +
				"`quest setup` installs, in a repository whose root AGENTS.md or CLAUDE.md, in the checkout holding " +
				"the input's cwd, has a line starting with `Quests: `, as `quest init` writes; elsewhere it prints " +
				"nothing. SessionStart and SubagentStart print `quest context` as the session's or subagent's " +
				"additional context, and with the PreToolUse hooks add the topic packs and rule files `quest context --help` " +
				"describes. A new session's SessionStart (startup or clear) and SubagentStart also keep the GitHub " +
				"repositories the checkout's origin fetches from and pushes to, and its branch, under " +
				"$XDG_STATE_HOME/quest/started while its transcript stays, so its record names its repository and PR once " +
				"the checkout is deleted. Codex's Stop and SubagentStop also note there each branch a turn ends on in its " +
				"checkout, which a Codex rollout never records. With --codex, the event is Codex's, which loads no rule files itself. PreToolUse denies a call that breaks a checked rule, naming the rule: an edit " +
				"or a commit message or new GitHub post that adds an em dash outside a `>` quote line, a `git push` " +
				"whose refspecs lack a `:`, a force-push, a `git rebase` or `git pull --rebase`, a new GitHub post " +
				"whose body lacks a `(Written by ...)` line, a file written under /tmp, " +
				"a Quest worker launch in a call with shell `&` or under `nohup` or `setsid`, " +
				"a wait using `tail --pid` on `/dev/null`, or a question dialog " +
				"(Claude Code's AskUserQuestion, Codex's request_user_input, Antigravity's ask_question) with a question of two or more " +
				"options none of which ends with `(Recommended)` (or, for ask_question, whose own description puts it first, starts with it). A force-push or rebase the " +
				`user asked for passes with the \`${USER_ASKED}\` prefix. ` +
				"Claude Code's PreToolUse hook appends the calling agent's ID to a standalone quest records route, quest implementer, or quest review call. " +
				"Codex's trusted PreToolUse hook saves a standalone routing call for its session outside the sandbox. " +
				"Around each shell call it lets through, PreToolUse and PostToolUse (or Claude Code's PostToolUseFailure) log the session's cgroup CPU counter " +
				"under $XDG_STATE_HOME/quest/calls, where that cgroup holds the session alone, for its record. " +
				"Stop and SubagentStop refuse to end the " +
				"turn, naming each command, while a `quest gate`, `quest agent start`, `resume`, or `wait`, or `quest wait` " +
				"command the ending agent started runs in Claude Code's background: one whose background ID its " +
				"transcript holds, or without a transcript, any gate. A Stop in a session someone attends " +
				"(CLAUDE_CODE_ENTRYPOINT cli, claude-desktop, claude-vscode, or t3-code), which wakes when each " +
				"command ends, waits only on gates. Once a turn, subagent, or session ends, Claude Code's and Codex's hooks " +
				"queue the session's record for `quest records sender` to send to Kixel Quest. Stop and SubagentStop " +
				"report a missing token, stopped sender, or sender failure once as a system message. " +
				"Exits 1 on malformed input or an event it does not handle.\n\n" +
				"With --agy, the event is Antigravity's PreToolUse, whose run_command, write_file, edit_file, and ask_question " +
				"calls get the same checks, with no context, sampling, or routing. Antigravity runs a call whose hook fails, " +
				"so instead of exiting 1 it denies the call, naming why.",
		)
		.option("--codex", "The event is Codex's, which loads no rule files itself")
		.option("--agy", "The event is Antigravity's PreToolUse")
		.action((options: { codex?: boolean; agy?: boolean }) => {
			if (options.agy) {
				if (options.codex)
					throw new UsageError("--agy and --codex name different agents");
				out.stdout(agyHook(readFileSync(0, "utf8")));
				return;
			}
			settle(
				runHook(JSON.parse(readFileSync(0, "utf8")), {
					env: process.env,
					codex: options.codex === true,
				}),
				(output) => {
					out.stdout(output);
				},
			);
		});

	program
		.command("init")
		.description(
			"Install skill stubs, a quest root, agent pointers, optional managed configs, and the merge driver",
		)
		.option(
			"--configs",
			"Also write and track Quest-managed repo configs (auto-detected from root manifests)",
		)
		.option(
			"--force",
			"Overwrite existing unmanaged config files when syncing with --configs",
		)
		.action((options: { configs?: boolean; force?: boolean }) => {
			if (options.force && !options.configs)
				throw new Error("--force only applies with --configs");
			const changes = init(root(), {
				configs: options.configs,
				force: options.force,
			});
			for (const line of theme ? theme.init(changes) : changes) print(line);
		});

	program
		.command("new <directory>")
		.summary(
			"Create a new repository with Quest's drift-free flake, CI, and managed configs",
		)
		.description(
			"Bootstrap a new repository in <directory> wired to quest.lib.mkFlake, quest.toml, " +
				"and Quest-managed configs (auto-detected from root manifests so setup cannot drift).",
		)
		.option(
			"--rust",
			"Include Rust starter files (Cargo.toml, rust-toolchain.toml, nextest, deny)",
		)
		.option(
			"--ts",
			"Include TypeScript/Bun starter files (package.json, biome.jsonc, tsconfig.json)",
		)
		.option(
			"--python",
			"Include Python/uv starter files (pyproject.toml, py.typed)",
		)
		.option(
			"--name <name>",
			"Repository and package name (defaults to directory basename)",
		)
		.option("--description <text>", "Short repository description")
		.option("--no-git", "Skip running `git init -b main`")
		.action(
			(
				directory: string,
				options: {
					rust?: boolean;
					ts?: boolean;
					python?: boolean;
					name?: string;
					description?: string;
					git?: boolean;
				},
			) => {
				const files = scaffoldRepo(directory, options);
				for (const file of files) print(file);
			},
		);

	program
		.command("uninstall")
		.description(
			"Remove Quest stubs, markers, and the merge driver installed by `quest init`",
		)
		.action(() => {
			const changes = uninstall(root());
			for (const line of theme ? theme.uninstall(changes) : changes)
				print(line);
		});

	// Fresh clones and worktrees get the merge driver from whichever command runs first.
	program.hook("preAction", (_program, action) => {
		const names: string[] = [];
		for (let c: Command | null = action; c && c !== program; c = c.parent)
			names.unshift(c.name());
		attributeGitHubRequests(names.join(" "));
		// `setup` and `hook` act on the user's settings, and every session waits on `hook`.
		if (
			action.parent !== program ||
			!["init", "uninstall", "setup", "hook", "new"].includes(action.name())
		)
			heal(root());
	});

	try {
		program.parse(argumentBoundary(argv), { from: "user" });
		return pending ?? code;
	} catch (error) {
		if (error instanceof CommanderError) {
			// Help and version exit 0; any other parse failure is a usage error.
			return error.exitCode === 0 ? 0 : 2;
		}
		if (error instanceof UsageError || error instanceof InputError) {
			out.stderr(`error: ${error.message}\n`);
			return 2;
		}
		warn(error instanceof Error ? error.message : String(error));
		return 1;
	}
}

/**
 * An agent's effort: any level but `max`, which costs as much as a stronger
 * model at a lower effort without matching it.
 */
function effortLevel(value: string): string {
	if (value === "max")
		throw new InvalidArgumentError(
			"max is never run; use a stronger model instead",
		);
	return nonEmpty(value);
}

/** An empty path names no directory, so it is a usage error rather than `.`. */
function nonEmpty(value: string): string {
	if (value === "") throw new InvalidArgumentError("a value is required");
	return value;
}

/**
 * `path` as a repository-relative path, when it names a file inside `root` by
 * its filesystem path (absolute, or relative to the working directory).
 */
function withinRoot(root: string, path: string): string | null {
	try {
		const rel = relative(realpathSync(root), realpathSync(resolve(path)));
		if (rel === "" || rel.startsWith(`..${sep}`) || rel === "..") return null;
		return rel.split(sep).join("/");
	} catch {
		return null;
	}
}

/** A local calendar date, as YYYY-MM-DD. */
function date(value: string): string {
	const day = new Date(`${value}T00:00:00`);
	if (
		!/^\d{4}-\d{2}-\d{2}$/.test(value) ||
		Number.isNaN(day.getTime()) ||
		daysBefore(day, 0) !== value
	)
		throw new InvalidArgumentError("a date must be YYYY-MM-DD");
	return value;
}

/** A deadline must be finite, positive, and safe for the platform's timer. */
function positiveSeconds(value: string): number {
	const seconds = Number(value);
	if (
		!/^\d+(?:\.\d+)?$/.test(value) ||
		!Number.isFinite(seconds) ||
		seconds <= 0 ||
		seconds * 1000 > 2_147_483_647
	) {
		throw new InvalidArgumentError(
			"timeout must be positive seconds, at most 2147483.647",
		);
	}
	return seconds;
}

/**
 * Stop option parsing before a gated executable, or the formatter's arguments after `fmt`, keeping their own flags
 * intact. Quest's global options still apply on either side of `gate`, and before `fmt`.
 */
export function argumentBoundary(argv: string[]): string[] {
	const skip = (index: number) => {
		for (;;) {
			if (argv[index] === "--root") index += 2;
			else if (argv[index]?.startsWith("--root=")) index += 1;
			else return index;
		}
	};
	const index = skip(0);
	// Every argument after fmt is the formatter's, a --root included; Quest's own goes before fmt.
	if (argv[index] === "fmt")
		return argv[index + 1] === "--"
			? argv
			: [...argv.slice(0, index + 1), "--", ...argv.slice(index + 1)];
	if (argv[index] !== "gate") return argv;
	const command = gateBoundary(argv, index + 1);
	if (!argv[command] || argv[command].startsWith("-")) return argv;
	return [...argv.slice(0, command), "--", ...argv.slice(command)];
}

function gateTimeout(value: string): number {
	const match = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/.exec(value);
	const factors = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };
	const ms = match
		? Number(match[1]) * factors[(match[2] ?? "s") as keyof typeof factors]
		: NaN;
	if (!Number.isSafeInteger(ms) || ms <= 0 || ms > 2 ** 31 - 1)
		throw new InvalidArgumentError(
			"expected a duration from 1ms to 2147483647ms, such as 90m or 2h",
		);
	return ms;
}

/**
 * Collect a repeatable ref name pattern, such as `deploy-*`, refusing one that could read as an option or escape its
 * namespace, or that holds more `*` than `stars`: a pattern that becomes a fetch refspec may hold only one.
 */
function refPattern(kind: string, example: string, stars = Infinity) {
	return (value: string, previous: string[]) => {
		if (
			!/^[\w.*/-]+$/.test(value) ||
			value.startsWith("-") ||
			value.includes("..") ||
			value.split("*").length > stars + 1
		)
			throw new InvalidArgumentError(
				`expected a ${kind} name pattern, such as ${example}`,
			);
		return [...previous, value];
	};
}

/** Parses a positive, safe integer option named `name`. */
function positiveInteger(name: string): (value: string) => number {
	return (value) => {
		const count = Number(value);
		if (!/^\d+$/.test(value) || !Number.isSafeInteger(count) || count <= 0) {
			throw new InvalidArgumentError(`${name} must be a positive safe integer`);
		}
		return count;
	};
}
