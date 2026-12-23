// The `quest` command line: argument parsing and output around the core.

import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import type { Hold, PullRequest } from "@kixel-ai/quest-core";
import {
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
	QUERY_FORMATS,
	type QueryFormat,
	questBranch,
	questCommand,
	type RankedQuest,
	Refusal,
	ready,
	renderBlocker,
	SIZES,
	type Size,
	size,
	standingWaits,
	TASK_TIERS,
	type TaskTier,
	unblocked,
	waiting,
	waitLine,
	waits,
} from "@kixel-ai/quest-core";
import { GitHub, type GitHubDependencies, reading } from "@kixel-ai/quest-github/client";
import { GitHubForge } from "@kixel-ai/quest-github/forge";
import { Argument, Command, CommanderError, InvalidArgumentError, Option } from "commander";
import { description } from "../../../package.json";
import { admission, probe as probeAdmission, processAdmission } from "./admission";
import { AdviseBusyError, adviceLines, advise } from "./advise";
import { advisories, advisoryLines, advisoryReader } from "./advisories";
import { push as cachePush, realNix } from "./cache-push";
import { type CacheOptions, serveCache } from "./cache-serve";
import { ciPost } from "./ci-post";
import { ciRun } from "./ci-run";
import {
	type ClaimDependencies,
	currentRepository,
	held,
	openDrafts,
	reach,
	target,
	upstream,
	upstreamRefs,
} from "./claims";
import { codexHooks, describe, describeObservation, listHooks, probe, probeOk, unrouted } from "./codex-hooks";
import { CONTEXT_PACKS, contextPacks } from "./context";
import { type FlushDependencies, flush, RECORDS_INTERVAL, startFlush } from "./flush";
import { fmt } from "./fmt";
import { gate } from "./gate";
import { tmpfsSize } from "./gate-tmpfs";
import { gitHubDependencies, gitHubToken, pullRequest, readRemote, remoteRepository, requireRemote } from "./github";
import { attributeGitHubRequests } from "./github-requests";
import { type HarnessName, REVIEW_HARNESSES, type ReviewHarness } from "./harness";
import { runawaySessionSignal } from "./health";
import { callingSession, forgetHold, holdEnds, recordHold, resumeHolds, type TakenHold } from "./hold-owners";
import { agyHook, hook as handleHook, hookState, setup, targets } from "./hooks";
import { implementerLine, invokingSession, sessionWriter } from "./implementer";
import { cancelled, interrupts } from "./interrupt";
import { currentBranch, landed, landingCheck } from "./landed";
import { checkedWaiting, evidenceColumn } from "./liveness";
import { localHistory } from "./local-history";
import { lockFile } from "./lock";
import {
	ADVICE,
	ARM_NAMES,
	type Arm,
	armEntry,
	MODEL_ROLES,
	type Model,
	type ModelRole,
	questWriters,
	REVIEWS,
	WRITERS,
} from "./models";
import { fixQuests, moveQuests, type Report, removeQuest } from "./move";
import { gather, nextLine, plan } from "./next";
import { OWN_MERGE, OWN_REVIEW, runsFromCheckout, runsFromHead } from "./own-build";
import { which } from "./program";
import { QUERY_TOKEN, query, SCHEMA_SQL, SERVER_URL } from "./query";
import { resendLines, resendMissing } from "./resend";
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
	type UnrecoveredDecisionHold,
} from "./review";
import { rangeLines, readiness, reviewerEntries, reviewRange, unavailable } from "./review-host";
import { postedProgress } from "./review-progress";
import { queueMerge, queueReview } from "./review-queue";
import {
	pullBody,
	pullMerged,
	pullModels,
	pullOn,
	type Recorded,
	recordRounds,
	requirePosting,
	reviewAuthor,
	selectPull,
} from "./review-record";
import { type RouteOptions, routeCommand, routeOptions } from "./route-command";
import { noteClaim, saveRouting } from "./routing";
import { CHECKED_CONTEXT, checkoutRoot, questRoot, USER_ASKED } from "./rules";
import { BACKOFF_START, background, parseInstant, queue, reportIncident } from "./send";
import { removeSender } from "./service";
import { type Fork, pricingKey, runTokenMax } from "./sessions";
import { heal, init, referenceFindings, stubFindings, uninstall } from "./setup";
import { CONTEXT, GUIDE, GUIDE_SECTIONS, guideSections, SKILLS, sectionHeading, skill } from "./skills";
import { notUpstream, releaseQuest, skipped, startQuest } from "./start";
import { pullFileLines, runawayRotationLine, runawayStatusLine, statusLines, viewLines } from "./status";
import { setupTelemetry } from "./telemetry-config";
import { manifestProblems, nativeOs, test as runTests, workingTree } from "./test";
import { type Terminal, Theme } from "./theme";
import { INGEST_TOKEN } from "./tokens";
import { checkout, collect, load, type Snapshot, snapshot, under } from "./tree";
import { installation, upgrade } from "./upgrade";
import { version } from "./version";
import { WaitTimeout, waitForActivity, waitForLanding } from "./wait";
import { envSessions, logWait, pullWaitKind, readWaits } from "./waits";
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

/** Format `next stop: decision list incomplete`, naming each unrecovered hold's head, status, and cause. */
function incompleteDecisionsNext(holds: UnrecoveredDecisionHold[]): string {
	const format = (items: UnrecoveredDecisionHold[]) =>
		items.map(({ head, status }) => `${head} (${status})`).join(", ");
	const historical = holds.filter((hold) => hold.cause === "historical");
	const missing = holds.filter((hold) => hold.cause === "missing");
	const unreadable = holds.filter((hold) => hold.cause === "unreadable");
	const parts: string[] = [];
	if (historical.length)
		parts.push(
			`historical pre-upload review(s) without recorded decisions: ${format(historical)} (flushing uploads cannot recover them; settle from the PR review handoff at maintainer pick)`,
		);
	if (missing.length)
		parts.push(
			`missing verified upload(s): ${format(missing)} (flush queued review records or check the review handoff)`,
		);
	if (unreadable.length)
		parts.push(`unreadable verified upload(s): ${format(unreadable)} (check the warning above and verified uploads)`);
	return parts.length
		? `next stop: decision list incomplete; keep the hold — ${parts.join("; ")}`
		: "next stop: decision list incomplete; keep the hold and check the review handoff and verified uploads";
}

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
	// Only the installed CLI starts a flush of itself; under test nothing runs one.
	const flushRecords = (): void => {
		if (out.entry) startFlush(process.env, out.entry);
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
	let shared: GitHubDependencies | undefined;
	const github = (quota: GitHubDependencies["quota"] = "fail") => {
		shared ??= gitHubDependencies(warn);
		return { ...shared, quota };
	};
	const postingDeps = { env: process.env, fetch: globalThis.fetch, now: Date.now };
	const forge = (quota?: GitHubDependencies["quota"], signal?: AbortSignal) =>
		new GitHubForge(
			reading({ ...cancellable(github(quota), signal), localHistory: localHistory(root()), holdEnds: ends }),
		);
	const ends = holdEnds(postingDeps, () => forge().viewer());
	/** Record this session as the hold's owner. The hold stands whatever goes wrong. */
	const record = async (hold: TakenHold, options?: { handOff: boolean }): Promise<void> => {
		try {
			await recordHold(hold, postingDeps, options);
		} catch (error) {
			warn(`cannot record who holds the PR: ${error instanceof Error ? error.message : String(error)}`);
		}
	};
	/** `deps` with its waits and requests ended by `signal`, so an interrupt stops a lookup backing off at once. */
	const cancellable = <D extends { fetch: typeof fetch; sleep(milliseconds: number): Promise<unknown> }>(
		deps: D,
		signal: AbortSignal | undefined,
	): D =>
		signal === undefined
			? deps
			: {
					...deps,
					fetch: ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
						deps.fetch(input, {
							...init,
							signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
						})) as typeof fetch,
					sleep: (milliseconds: number) => sleep(milliseconds, undefined, { signal }),
				};
	const claimDependencies = (signal?: AbortSignal): ClaimDependencies => ({
		github: () => cancellable(github(), signal),
		forge: async () => forge("fail", signal),
		warn,
	});
	/** The PR `value` names, with the GitHub forge taking its writes. */
	const located = (value: string): { pull: PullRequest; writes: GitHubWrites } => ({
		pull: pullRequest(value, root()),
		writes: new GitHubWrites({ ...github(), localHistory: localHistory(root()) }, landingCheck(root())),
	});
	const theme = out.terminal ? new Theme(out.terminal) : null;
	const PR_ARGUMENT = "GitHub PR URL, or a PR number in origin";
	const DOCS = "https://github.com/kixel-ai/quest/blob/main/docs";
	const FORGE_WRITES = "Uses GH_TOKEN, GITHUB_TOKEN, or gh auth token. ";

	const program = new Command("quest")
		.description(description)
		.version(`quest ${version}`, "-V, --version", "Print version")
		.helpOption("-h, --help", "Print help")
		.helpCommand("help [command]", "Print this message or the help of the given subcommand")
		.addOption(
			new Option("--root <root>", "Repository root holding the quest/ directory").default(".").argParser(nonEmpty),
		)
		.configureOutput({ writeOut: out.stdout, writeErr: out.stderr })
		.configureHelp({ showGlobalOptions: true })
		.addHelpText(
			"after",
			"\nOn a terminal, output is themed as a quest log; set NO_COLOR to drop the colours.\n" +
				"Piped output is plain text for scripts and agents.\n\n" +
				"Reference: https://github.com/kixel-ai/quest#reference",
		)
		.exitOverride();
	const root = () => program.opts<{ root: string }>().root;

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
					pending = admission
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
				pending = runTests(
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
				code = fmt(root(), args, process.env);
			} catch (error) {
				warn(error instanceof Error ? error.message : String(error));
				code = 1;
			}
		});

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
			pending = cachePush(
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

	program
		.command("check")
		.summary("Report every structural mistake in the tree; exit non-zero if any")
		.description(
			"Report every structural mistake in the tree, the skill stubs, and quest.toml; exit non-zero if " +
				"any.\n\n" +
				"--base also checks that a PR from a quest's branch deletes or edits that quest and adds none; fetch " +
				"<ref> first, since a stale base misjudges both. --fix first drops links to finished quests, as " +
				"after merging the base, and repairs misleveled section headings, printing M for each document it " +
				"edits and leaving the edits unstaged.\n\n" +
				`${DOCS}/quest-log.md#check-a-quests-pr`,
		)
		.option(
			"--base <ref>",
			"Also check that the quest branch deletes or edits its quest and adds none, against this ref",
		)
		.option("--branch <name>", "The PR's head branch, when it differs from the current branch (needs --base)")
		.option("--no-stubs", "Skip skill stub validation, and skip the quest.toml check")
		.option(
			"--fix",
			"First drop links to finished quests and repair misleveled section headings, leaving the edits unstaged",
		)
		.action((options: { base?: string; branch?: string; fix?: boolean; stubs: boolean }) => {
			if (options.branch !== undefined && options.base === undefined) {
				throw new UsageError("--branch requires --base");
			}
			if (options.fix) {
				for (const line of fixQuests(root())) print(line);
			}
			const tree = checkout(root(), warn);
			const findings = check(tree.docs, tree.exists);
			if (options.base !== undefined) findings.push(...landed(root(), options.base, { branch: options.branch }));
			// A tree nested in another checkout, such as an example, has no stubs or quest.toml of its own.
			// quest.toml applies at any checkout's root, as quest merge checks it, and outside any checkout, such as a
			// flake's source in the Nix store.
			const own = questRoot(resolve(root())) === resolve(root());
			const manifest = checkoutRoot(resolve(root())) === resolve(root());
			const repository = [
				...(options.stubs && own ? stubFindings(root()) : []),
				...(options.stubs && manifest ? manifestProblems(workingTree(root())) : []),
				...(options.stubs && manifest ? referenceFindings(root()) : []),
			];
			if (findings.length === 0 && repository.length === 0) {
				const count = collect(root()).length;
				print(theme ? theme.checked(count) : `quest: ${count} documents ok`);
				return;
			}
			for (const finding of findings) warn(formatFinding(finding));
			for (const problem of repository) warn(problem);
			code = 1;
		});

	/** The local calendar date as `## Scheduled` writes it, `YYYY-MM-DD`. */
	const today = () => {
		const now = new Date();
		const pad = (n: number) => String(n).padStart(2, "0");
		return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
	};

	/** The quest document `path` names, as the tree writes it, as the shell completes it, or as a filesystem path. */
	const locate = (docs: Doc[], path: string): Doc | null => {
		const inside = withinRoot(root(), path);
		return lookup(docs, path) ?? (inside === null ? null : lookup(docs, inside));
	};

	/** Like `locate`, failing when `path` names no quest. */
	const find = (docs: Doc[], path: string): Doc => {
		const doc = locate(docs, path);
		if (doc === null) throw new Error(`${path} is not a quest document under ${under(root(), "quest")}`);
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
			waits(d).map((wait) => ({ path: null, text: `Waiting: ${waitLine(wait)}`, blockers: [] }));
		const epics = ancestors(docs, doc.path)
			.map((epic) => ({ path: epic.path, text: epic.path, blockers: items(epic) }))
			.filter((epic) => epic.blockers.length > 0);
		return [...items(doc), ...epics];
	};

	/** Print what blocks `doc`, its `## Waiting` items and its epics' included: the themed log on a terminal, else the blocker list with advice on stderr. */
	const explain = (docs: Doc[], doc: Doc, path: string) => {
		const found = [...blockers(docs, doc, today()), ...waitBlockers(docs, doc)];
		if (theme) {
			// The themed log already names every blocker; stderr keeps only the advice.
			for (const line of theme.blockers(new Map(docs.map((d) => [d.path, d])), doc, found)) print(line);
		} else {
			for (const blocker of found) {
				for (const line of renderBlocker(blocker)) print(line);
				warn(`blocked by ${label(blocker)}`);
			}
		}
		if (found.length > 0 && blockers(docs, doc, today()).length === 0) {
			// Only waits remain: settling them, not splitting the plan, is what lets it start.
			const outside = standingWaits(docs, doc).every((wait) => !onMaintainer(wait));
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
	// biome-ignore lint/suspicious/noConfusingVoidType: callers may pass a callback that returns nothing
	const settle = <T>(work: Promise<T>, done: (result: T) => number | void | Promise<number | void>) => {
		pending = work.then(
			async (result) => (await done(result)) ?? 0,
			(error: unknown) => {
				warn(error instanceof Error ? error.message : String(error));
				return error instanceof Refusal ? 3 : error instanceof InputError ? 2 : 1;
			},
		);
	};

	// Let upgrade own --version <tag> without changing global option parsing for other commands.
	if (argv[skipRoot(argv, 0)] === "upgrade") program.enablePositionalOptions();
	program
		.command("upgrade")
		.description("Update a standalone Quest installation from verified GitHub Releases")
		.option("--version <tag>", "Select a release tag (default: latest)")
		.option("--check", "Report the target version and flag downgrades without installing")
		.action((options: { version?: string; check?: boolean }) => {
			settle(upgrade(options, installation(out.entry ?? [process.argv[1], process.execPath])), print);
		});

	program
		.command("unblocked")
		.summary("Rank ready quests, or print what blocks one quest")
		.description(
			"Rank ready quests by milestone, then by how many quests transitively depend on each, then by path. " +
				"Quests with a ## Waiting item on them or their epics are left out; quest waiting lists those. Given " +
				"a path, print what blocks that quest instead, or, piped, nothing when it is ready.\n\n" +
				"Prints a count and path per line. --json prints {path, dependents, hosts, size, role, arm, cohort, " +
				"models} objects, whose models rank the entries that run the quest. Stderr names the waits that " +
				"stall blocked quests.\n\n" +
				"--unclaimed reads the upstream's default branch instead of the checkout and drops quests with a " +
				"claim branch or open PR, listing each on stderr with how long ago its PR was active.\n\n" +
				"Exits 0 whether or not a quest is blocked.\n\n" +
				`${DOCS}/quest-log.md#prioritize-ready-work`,
		)
		.argument("[path]", "Quest to explain instead of ranking every ready quest")
		.option("--json", "Print a deterministic JSON array")
		.option("--limit <count>", "Maximum number of ready quests to print", positiveInteger("limit"))
		.option("--unclaimed", "Skip quests with a claim branch or open PR, listing them on stderr")
		.option("--remote <name>", "Remote whose upstream holds the claims", "origin")
		.action(
			(path: string | undefined, options: { json?: boolean; limit?: number; unclaimed?: boolean; remote: string }) => {
				if (path !== undefined) {
					if (options.json || options.limit !== undefined || options.unclaimed) {
						throw new UsageError("--json, --limit, and --unclaimed apply to the ranking; omit the path");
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
									return { ...quest, hosts: hosts(doc), size: size(doc), ...questWriters(doc) };
								}),
							),
						);
						return;
					}
					if (theme) print("Ready quests by milestone and downstream impact (other prerequisites may remain):");
					for (const quest of shown) print(`${quest.dependents}\t${quest.path}`);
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
						const tree = refs === null ? checkout(root(), warn) : snapshot(root(), refs.base, warn);
						if (!valid(tree)) return null;
						const ranked = unblocked(tree.docs, today());
						// A `--cleared` claim leaves its waits on the base until it lands, so claims on ready
						// waiting quests are read too, to offer a stale one for takeover.
						const paths = ready(tree.docs, today());
						const branches = paths.map(questBranch);
						const holdings = up === null ? [] : (await held(root(), up, branches, refs?.branches)).claims;
						return { ranked, paths, holdings, docs: tree.docs };
					})(),
					(result) => {
						if (result === null) return 1;
						const byBranch = new Map(result.holdings.map((claim) => [claim.branch, claim]));
						for (const line of skipped(result.paths, result.holdings, Date.now())) warn(line);
						show(
							result.ranked.filter((quest) => !byBranch.has(questBranch(quest.path))),
							result.docs,
						);
					},
				);
			},
		);

	program
		.command("waiting")
		.summary("List quests and draft PRs waiting on the maintainer or an outside party")
		.description(
			"List each ## Waiting item of the quests and of the open draft PRs handed back with one, the " +
				"maintainer's first, then in quest unblocked's order. An item is a decision (a Maintainer: item with " +
				"choices), an action (Maintainer (action): or (PC):), or prose.\n\n" +
				"Prints a line per item: dependents, blocked quests its quest stalls alone and jointly, ready or " +
				"blocked, the quest's path or the draft's URL, and the item. --json prints {path, pr, dependents, " +
				"ready, gates, waits, problems} objects.\n\n" +
				"--check adds evidence that a PR, issue, quest, or date an item names has gone stale, never that its " +
				"whole condition cleared, and fails when GitHub cannot be read. Without it, unreadable drafts are " +
				"skipped with a warning.\n\n" +
				`${DOCS}/quest-log.md#find-what-waits-on-you`,
		)
		.option("--json", "Print a deterministic JSON array")
		.option("--maintainer", "Only items waiting on the maintainer")
		.option("--no-pc", "Skip the steps only the maintainer's computers can take, Maintainer (PC): actions")
		.option("--limit <count>", "Maximum number of entries to print", positiveInteger("limit"))
		.option("--remote <name>", "Remote whose upstream holds the draft PRs", "origin")
		.option("--check", "Check referenced PRs, issues, quest paths, and dates, adding evidence to each item")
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
				const kept = { maintainer: options.maintainer, pc: options.pc, limit: options.limit };
				const listed = options.check
					? checkedWaiting(root(), options.remote, tree.docs, today(), Date.now(), kept, deps)
					: openDrafts(root(), options.remote, deps).then((drafts) => waiting(tree.docs, today(), { ...kept, drafts }));
				settle(listed, (found) => {
					for (const quest of found)
						for (const problem of quest.problems)
							warn(`${quest.pr}: line ${problem.line}: '## Waiting' ${problem.message}; read as prose`);
					if (options.json) {
						const byPath = new Map(tree.docs.map((doc) => [doc.path, doc]));
						print(
							JSON.stringify(
								found.map((entry) => {
									if (entry.pr !== null || entry.path === null) return entry;
									const doc = byPath.get(entry.path);
									return { ...entry, hosts: doc && hosts(doc) };
								}),
							),
						);
						return;
					}
					if (theme) print("Quests and drafts waiting, the maintainer's first, by milestone and downstream impact:");
					for (const quest of found) {
						for (const wait of quest.waits) {
							const marker = options.check ? `${evidenceColumn(wait.evidence)}\t` : "";
							print(
								`${quest.dependents}\t${quest.gates.alone}\t${quest.gates.jointly}\t${quest.ready ? "ready" : "blocked"}\t${quest.pr ?? quest.path}\t${marker}${waitLine(wait)}`,
							);
						}
					}
				});
			},
		);

	program
		.command("next")
		.summary("Sort every open PR, ready quest, and wait into ranked next actions")
		.description(
			"Sort the upstream's open PRs, ready quests, and waits into one action each: merge_candidate, " +
				"dispatch_iterate, dispatch_review, ask_human, dispatch_start, or wait, in that order, PRs longest idle " +
				"first. It reads live state and changes nothing.\n\n" +
				"Every action gives its reasons, and under judge each gate the command cannot decide, which you settle " +
				"before acting: a merge_candidate passed only the mechanical gates.\n\n" +
				"Prints action, PR or quest, reasons, and judge per line, tab-separated. --json prints an array of " +
				"{action, pr, quest, head, idleSince, reasons, judge, waits, hosts} objects; ask_human adds afk and gates, " +
				"and dispatch_start adds cleared, overlaps, dependents, size, role, arm, cohort, and models.\n\n" +
				"Uses GH_TOKEN, GITHUB_TOKEN, or gh auth token. Exits 0 whatever it finds, 2 for invalid arguments, " +
				"and 1 for other failures. When the default branch's quests are invalid, it reports why on stderr, prints the " +
				"PRs alone, and exits 1.\n\n" +
				`${DOCS}/pull-requests.md#plan-the-next-actions`,
		)
		.option("--json", "Print a deterministic JSON array")
		.option("--afk", "Mark each ask_human as one /quest-afk may decide or must hold for /quest-back")
		.option("--remote <name>", "Remote whose upstream to read", "origin")
		.action((options: { json?: boolean; afk?: boolean; remote: string }) => {
			const deps = claimDependencies();
			settle(
				(async () => {
					const at = await target(root(), options.remote, deps);
					// An invalid tree starts nothing, but the PR that repairs it still has to land.
					const sound = valid(at.tree);
					const facts = await gather(
						root(),
						at.up,
						{ base: at.base, branches: at.branches, docs: sound ? at.tree.docs : [] },
						{ afk: options.afk ?? false, today: today(), now: Date.now() },
						deps,
					);
					return { sound, actions: plan(facts) };
				})(),
				({ sound, actions }) => {
					if (options.json) print(JSON.stringify(actions));
					else for (const item of actions) print(nextLine(item));
					return sound ? 0 : 1;
				},
			);
		});

	program
		.command("start")
		.summary("Claim a ready quest with a draft PR, or release that claim")
		.description(
			"Claim a ready quest: push an empty commit on the upstream default branch to the quest's branch (its " +
				"path without .md), open a draft PR from it, and print the PR's URL. Off GitHub it only pushes, and " +
				"prints the branch.\n\n" +
				"A checkout on the default branch stays there, and a second line prints the worktree to work in, new " +
				"under .worktrees/ unless one has the branch. Any other checkout switches to the claim, keeping " +
				"uncommitted changes and leaving unlanded commits in place; when another worktree has the branch, " +
				"the second line prints that one.\n\n" +
				"Readiness comes from the upstream default branch, not the checkout. It refuses a quest that is " +
				"blocked, waiting, or held by a branch or open PR, and a branch name git cannot create beside " +
				"another; the refusal names what is in the way. A fork claims on the project it forked when that " +
				"keeps quests, pushing to itself and opening the PR upstream.\n\n" +
				"Uses GH_TOKEN, GITHUB_TOKEN, or gh auth token. Exits 0 when done, 3 when refused, 2 for invalid " +
				"arguments, and 1 for other failures.\n\n" +
				`${DOCS}/quest-log.md#claim-a-quest`,
		)
		.argument("<quest>", "Quest to claim, as /quest/..., quest/..., or a filesystem path")
		.option("--release", "Release the claim instead: delete the branch and close its PR, only while no work is on it")
		.option(
			"--cleared",
			"Claim a waiting quest once you verified every outside wait on it and its epics cleared; Maintainer items still refuse",
		)
		.option("--remote <name>", "Remote to push the claim to", "origin")
		.option(
			"--base <branch>",
			"Upstream branch to build the claim on and open its PR against, instead of the default branch",
		)
		.action((path: string, options: { release?: boolean; cleared?: boolean; remote: string; base?: string }) => {
			const onto = options.base ?? null;
			const deps = claimDependencies();
			if (options.release) {
				settle(
					(async () => {
						// A backport quest may be missing from a checkout on the release branch; the default branch names it.
						const at = await target(root(), options.remote, deps);
						const doc = locate(at.tree.docs, path) ?? find(load(root()), path);
						return releaseQuest(root(), doc.path, options.remote, deps, onto);
					})(),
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
					const at = await target(root(), options.remote, deps, onto);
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
					if (held.length > 0 && !(options.cleared && held.every((wait) => !onMaintainer(wait)))) {
						explain(at.tree.docs, doc, path);
						return 3;
					}
					return startQuest(root(), at, doc.path, doc.title?.text ?? doc.path, deps);
				})(),
				async (started) => {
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
					if (started.repositoryId !== null && started.url !== null) {
						const { owner, repo, number } = pullRequest(started.url, root());
						await record({
							repository: `${owner}/${repo}`,
							repositoryId: started.repositoryId,
							number,
							key: started.sha,
						});
					}
				},
			);
		});

	program
		.command("wait")
		.summary("Wait for pull request activity or landing on GitHub")
		.description(
			"Wait for a review, comment, reply, reaction, push, merge, close, label change, CI result, or " +
				"stopped landing on a pull request, polling every 5 minutes with no timeout by default. Your own " +
				"account's thread replies, reactions, comment edits, and labels do not count, but its new comments " +
				"and reviews do. --land instead watches queued or " +
				"auto-merging PRs, every 2 minutes, until one merges, closes, or stops landing.\n\n" +
				"Prints a line per event: time or commit SHA, type, actor, and URL. The last line ends in a cursor " +
				"to pass to --since on the next call, and a timeout prints only that cursor. --land prints no " +
				"cursor, and nothing on timeout.\n\n" +
				"Uses GH_TOKEN, GITHUB_TOKEN, or gh auth token. Exits 0 for activity, 3 on timeout, 2 for invalid " +
				"arguments, and 1 for other failures.\n\n" +
				`${DOCS}/pull-requests.md#wait-for-pull-request-activity`,
		)
		.argument("<pr...>", PR_ARGUMENT)
		.option("--land", "Wait for queued or auto-merging PRs to merge, close, or stop landing (batched)")
		.option("--since <point>", "ISO timestamp, branch-tip SHA, or resume cursor (default: current head push time)")
		.option("--timeout <seconds>", "Maximum wait in seconds", positiveSeconds)
		.action((values: string[], options: { land?: boolean; since?: string; timeout?: number }) => {
			if (!options.land && values.length > 1) throw new UsageError("pass --land to wait on multiple pull requests");
			if (options.land && options.since !== undefined) throw new UsageError("--since cannot be combined with --land");
			const prs = values.map((value) => pullRequest(value, root()));
			const started = new Date().toISOString();
			// An agent session's wait is logged for its record, named by the first activity, or by none on timeout.
			const logged = (until: string | null): boolean => {
				try {
					logWait({
						kind: options.land ? "merge-queue" : pullWaitKind(until),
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
				choose: async () => forge("wait"),
			};
			const work = options.land
				? waitForLanding(prs, options, choice, { now: Date.now, sleep })
				: waitForActivity(prs[0]!, options, choice, { now: Date.now, sleep });
			pending = work.then(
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
			"Print a pull request's head, checks, merge state, reviews, unresolved threads, holds, and what " +
				"keeps it from landing, in one call. It reports facts and does not decide whether the PR is ready. " +
				"Pass several PRs at once: they share reads and cost less quota than a call each.\n\n" +
				"Prints a record per line, its type first and any free text last, with - for a missing value; each " +
				"PR starts at its url line, and an open one ends with how long and why it is idle. --json prints one object per PR, one per line. " +
				"After the PRs, plain output may add fleet-runaway-sessions, how many recent sessions of any agent reached " +
				"both their role's 28-day and the shared 7-day p98 cost, and this-session-runaway rotate, which asks this one to hand off to a fresh session.\n\n" +
				"Uses GH_TOKEN, GITHUB_TOKEN, or gh auth token. Exits 0 for any PR state, 2 for invalid arguments, " +
				"and 1 for other failures.\n\n" +
				`${DOCS}/pull-requests.md#read-a-pull-requests-state`,
		)
		.argument("<pr...>", PR_ARGUMENT)
		.option("--json", "Print a deterministic JSON object per PR")
		.action((values: string[], options: { json?: boolean }) => {
			const prs = values.map((value) => pullRequest(value, root()));
			const current = [
				...envSessions(process.env),
				process.env.ANTIGRAVITY_CONVERSATION_ID
					? { harness: "agy", session: process.env.ANTIGRAVITY_CONVERSATION_ID }
					: null,
			].filter((value): value is { harness: string; session: string } => value !== null);
			pending = Promise.all([
				forge().statuses(prs),
				!options.json ? runawaySessionSignal(process.env) : Promise.resolve(null),
			]).then(
				([found, runaway]) => {
					for (const { value: status } of found) {
						if (options.json) print(JSON.stringify(status));
						else for (const line of statusLines(status)) print(line);
					}
					if (!options.json && runaway !== null && runaway.count > 0) {
						print(runawayStatusLine(runaway.count));
						if (
							current.length === 1 &&
							runaway.sessions.some(
								(item) => item.harness === current[0].harness && item.session === current[0].session,
							)
						)
							print(runawayRotationLine());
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
		"One session works on a PR at a time, marked by its quest:active label and named by the hold token iterate prints, since sessions " +
		"often share an account. A command refuses a PR another session holds, a merged or closed one, and a draft its starter still " +
		"holds (no ## Waiting section). quest status shows the holder's token; releasing a stale hold is the user's choice.\n\n" +
		FORGE_WRITES +
		"Exits 0 when done, 3 when refused, 2 for invalid arguments, and 1 for other failures.\n\n" +
		`${DOCS}/pull-requests.md#own-a-pull-request`;
	const printToken = (work: Promise<Hold | null>) => settle(work, (hold) => (hold ? print(hold.token) : undefined));

	program
		.command("iterate")
		.summary("Take a PR to work on it, such as to settle its decisions, fix CI and review findings, and push")
		.description(
			"Take a PR before pushing to it, such as to settle its decisions or fix CI and review findings, and " +
				"print a hold token to pass to quest ready and quest release. Given the token of a hold this session " +
				"has, it keeps that hold. --takeover-ended prints the previous session and host, or refuses with why " +
				"it cannot prove that session ended. The author of a fork PR who cannot set labels proceeds without " +
				"a token, as a notice on stderr says.\n\n" +
				`${OWNERSHIP}`,
		)
		.argument("<pr>", PR_ARGUMENT)
		.argument("[token]", "Hold token this session already has")
		.option("--takeover", "Take a starter-held draft (no ## Waiting) without editing its body")
		.option("--takeover-ended", "Take a hold of yours only if its session is proven to have ended")
		.option("--hand-off", "Keep the hold for the session you are about to give its token to")
		.action(
			(
				value: string,
				token: string | undefined,
				options: { takeover?: boolean; takeoverEnded?: boolean; handOff?: boolean },
			) => {
				if ((options.takeover || options.takeoverEnded) && token !== undefined)
					throw new InputError("--takeover cannot be combined with a hold token");
				if (options.takeover && options.takeoverEnded)
					throw new InputError("--takeover cannot be combined with --takeover-ended");
				if (options.handOff && token === undefined) throw new InputError("--hand-off needs the hold token");
				const { pull, writes } = located(value);
				let repositoryId: number | null = null;
				const work = writes.hold(pull, token ?? null, {
					takeover: options.takeover,
					ended: options.takeoverEnded ? ends : undefined,
					taken: (id) => (repositoryId = id),
				});
				settle(work, async (hold) => {
					if (hold === null) return;
					print(hold.token);
					if (repositoryId !== null)
						await record(
							{
								repository: `${pull.owner}/${pull.repo}`,
								repositoryId,
								number: pull.number,
								key: hold.token,
							},
							{ handOff: options.handOff ?? false },
						);
				});
			},
		);

	program
		.command("ready")
		.summary("Hand a PR this session holds to reviewers")
		.description(
			"Remove the PR body's Waiting section and mark a draft ready for review, keeping the hold and " +
				"printing its token again. Without a token, only mark a draft ready that no session holds. Refuses a " +
				"head whose quest/* branch leaves its quest untouched, and an incomplete ## Caused by line.\n\n" +
				`${OWNERSHIP}`,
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
			"Land a PR's reviewed head: enable auto-merge bound to that SHA, enter the base's merge queue, or " +
				"merge at once when nothing is left to wait for. Prints queued, armed, or merged, then the SHA.\n\n" +
				"Refuses while a session holds the PR, once the head has moved, while a check on it failed, while a " +
				"finding, maintainer decision, or AFK (unsure) item is unsettled, while a contributor's head lacks a " +
				"security pass, and when quest check fails on the head. Release your own hold first. Pending checks " +
				"do not block.\n\n" +
				"Without --squash or --rebase it uses the only method the repository allows, else a merge commit; a " +
				"merge queue applies its own. A quest PR into a branch other than the default first opens the PR " +
				"that retires the quest there.\n\n" +
				"Follow the repository's landing instructions, and never retry with --direct unless the user asks. " +
				"GitHub keeps auto-merge across a push, so disable it before pushing. Run an installed quest: a PR's " +
				"own build never lands it.\n\n" +
				`${OWNERSHIP}`,
		)
		.argument("<pr>", PR_ARGUMENT)
		.requiredOption("--land <sha>", "Land this full 40-character head SHA")
		.addOption(new Option("--squash", "Squash and merge").conflicts("rebase"))
		.option("--rebase", "Rebase and merge")
		.option("--auto", "Record a coordinator auto-merge pick (default: manual). Does not change landing behavior")
		.option("--direct", "Merge at once when repository auto-merge is disabled; wait for checks to pass first")
		.action(
			(
				value: string,
				options: { land: string; auto?: boolean; squash?: boolean; rebase?: boolean; direct?: boolean },
			) => {
				if (!/^[\da-f]{40}$/i.test(options.land)) throw new UsageError("--land needs a full 40-character SHA");
				// The URL names the PR whatever --root is, so the head it pins is checked as well.
				if (runsFromCheckout(root(), out.entry) || runsFromHead(options.land, out.entry))
					throw new UsageError(OWN_MERGE);
				const { pull, writes } = located(value);
				const method = options.squash ? "squash" : options.rebase ? "rebase" : null;
				settle(
					writes.pick(
						pull,
						{ head: options.land, method, direct: options.direct ?? false },
						(repositoryId, repository, head) => {
							try {
								const queued = queueMerge(process.env, repositoryId, {
									repository,
									number: pull.number,
									head,
									mode: options.auto ? "auto_merge" : "manual",
									at: new Date().toISOString(),
									rulesVersion: version,
								});
								if (queued) flushRecords();
							} catch (error) {
								warn(`cannot schedule merge pick upload: ${String(error)}`);
							}
						},
					),
					({ outcome, head }) => out.stdout(`${outcome} ${head}\n`),
				);
			},
		);

	program
		.command("release")
		.summary("Hand back a PR by removing the label a hold token holds")
		.description(
			"Hand back a PR by removing the label a hold token holds. Refuses when another session holds it now. " +
				"Unlike the other ownership commands, it works on a merged or closed PR.\n\n" +
				`${OWNERSHIP}`,
		)
		.argument("<pr>", PR_ARGUMENT)
		.argument("<token>", "Hold token printed when the label was taken")
		.action((value: string, token: string) => {
			const { pull, writes } = located(value);
			settle(writes.release(pull, token), (hold) => {
				print(`released ${hold.label}`);
				try {
					forgetHold(process.env, token);
				} catch (error) {
					warn(`cannot forget who held the PR: ${error instanceof Error ? error.message : String(error)}`);
				}
			});
		});

	program
		.command("advisories")
		.summary("List a repository's draft and triage security advisories and their private forks' open PRs")
		.description(
			"List the repository's draft and triage GitHub security advisories, with the open PRs of each " +
				"temporary private fork. It only reads, stores and sends nothing, and leaves out summaries and " +
				"descriptions. GitHub answers accounts without access with an empty list, so an empty result means " +
				"none are visible to this token.\n\n" +
				"Uses GH_TOKEN, GITHUB_TOKEN, or gh auth token. Exits 0 when done, 2 for invalid arguments, and 1 " +
				"for other failures, including a refused listing.\n\n" +
				`${DOCS}/pull-requests.md#list-unpublished-security-advisories-with-quest-advisories`,
		)
		.option("--remote <name>", "Remote naming the GitHub repository", "origin")
		.option("--json", "Print a deterministic JSON array")
		.action((options: { remote: string; json?: boolean }) => {
			settle(
				(async () => {
					const remote = readRemote(root(), options.remote);
					if (remote === null) throw new InputError(`no ${options.remote} remote in ${root()}`);
					const { repository } = remoteRepository(remote);
					if (repository === null) throw new InputError(`${options.remote} does not name a github.com repository`);
					return {
						repository,
						found: await advisories(advisoryReader(gitHubToken(), warn), repository),
					};
				})(),
				({ repository, found }) => {
					if (options.json) print(JSON.stringify(found));
					else for (const line of advisoryLines(repository, found, Date.now())) print(line);
				},
			);
		});

	const pr = program
		.command("pr")
		.summary("Read, open, edit, and comment on pull requests, and resolve their review threads")
		.description(
			"Read, open, edit, and comment on pull requests, and resolve their review threads, as gh pr " +
				"does, with its flags.\n\n" +
				FORGE_WRITES +
				"Exits 0 when done, 3 when refused, 2 for invalid arguments, and 1 for other failures.",
		);
	pr.command("view")
		.description(
			"Print a PR's title, body, comments, reviews, and review threads, resolved ones included. Each post " +
				"follows a -- line, as a header line and its text.",
		)
		.argument("<pr>", PR_ARGUMENT)
		.option("--json", "Print a deterministic JSON object")
		.action((value: string, options: { json?: boolean }) => {
			const pull = pullRequest(value, root());
			settle(forge().view(pull), ({ value: view }) => {
				if (options.json) print(JSON.stringify(view));
				else for (const line of viewLines(view)) print(line);
			});
		});
	pr.command("list")
		.description(
			"List the upstream's open PRs with every path each changes, one `file <url> <path>` line per path, " +
				"so a grep for a path names the PRs changing it. --json adds each PR's draft, merge, hold, and " +
				"review state, and since when and why it is idle. Fails rather than list incompletely.",
		)
		.option("--json", "Print a deterministic JSON array")
		.action((options: { json?: boolean }) => {
			settle(
				(async () => {
					const up = await upstream(root(), requireRemote(root(), "origin"), claimDependencies());
					if (up.github === null) throw new InputError("origin does not name a github.com repository");
					// Verifies a search, so it reads GitHub itself, directly.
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
			.addOption(new Option("-b, --body <text>", "Body text").conflicts("bodyFile"))
			.option("-F, --body-file <file>", "Read the body from a file, or - for stdin");
	/** The body the options give, `null` when they give none. */
	const body = (options: { body?: string; bodyFile?: string }): string | null =>
		options.body ??
		(options.bodyFile === undefined ? null : readFileSync(options.bodyFile === "-" ? 0 : options.bodyFile, "utf8"));
	bodyOptions(
		pr
			.command("create")
			.description(
				"Open a PR from a branch already pushed to the remote and print its URL. A fork's PR opens on its " +
					"upstream, as quest start finds it.",
			)
			.requiredOption("-t, --title <title>", "Title")
			.option("-B, --base <branch>", "Branch to merge into (default: the upstream's default branch)")
			.option("-H, --head <branch>", "Branch to merge from (default: the current branch)")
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
					const up = await upstream(root(), requireRemote(root(), options.remote), claimDependencies());
					if (up.github === null) throw new Error(`${options.remote} is not on GitHub`);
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
	).action((value: string, options: { title?: string; body?: string; bodyFile?: string }) => {
		const change = { title: options.title ?? null, body: body(options) };
		if (change.title === null && change.body === null) throw new UsageError("pass --title, --body, or --body-file");
		const { pull, writes } = located(value);
		settle(writes.edit(pull, change), () => undefined);
	});
	bodyOptions(
		pr
			.command("comment")
			.description("Comment on a PR, or reply in a review thread, and print the comment's URL.")
			.argument("<pr>", PR_ARGUMENT)
			.option("--thread <id>", "Reply in this review thread"),
	).action((value: string, options: { thread?: string; body?: string; bodyFile?: string }) => {
		const text = body(options);
		if (text === null) throw new UsageError("pass --body or --body-file");
		const { pull, writes } = located(value);
		settle(writes.comment(pull, { body: text, thread: options.thread ?? null }), (url) => print(url));
	});
	pr.command("resolve")
		.description("Resolve review threads, each named by its ID as quest status prints it.")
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

	program
		.command("models")
		.summary("Print the harnesses, models, and efforts for a role and size, ranked")
		.description(
			"Print the ranked entries for a role and size, the same for every repository unless its AGENTS.md " +
				"names others. A code or advice quest runs on the first entry that can run; the first two review " +
				"entries that can run review together. --arm with --cohort prints a writer A/B arm's entry at the " +
				"size its cohort enrolls, and refuses an ended cohort.\n\n" +
				"Prints harness, model, and effort per line, tab-separated; --json prints an array of {harness, " +
				"model, effort} objects.\n\n" +
				`${DOCS}/routing.md`,
		)
		.addArgument(new Argument("<size>", "The work's size, or the review level").choices(SIZES))
		.addOption(
			new Option("--role <role>", "Model list to print: code, review, or advice").choices(MODEL_ROLES).default("code"),
		)
		.addOption(new Option("--arm <arm>", "Print only this writer A/B arm's entry").choices(ARM_NAMES))
		.option("--cohort <cohort>", "The writer A/B cohort of --arm")
		.option("--json", "Print a JSON array")
		.action((size: Size, options: { role: ModelRole; arm?: Arm; cohort?: string; json?: boolean }) => {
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
			else for (const e of entries) print([e.harness, e.model, e.effort].join("\t"));
		});

	program
		.command("implementer")
		.summary("Print the running agent session's Implementer line, read from its transcript")
		.description(
			"Print the `Implementer: <harness>, <model>, <effort>` line of the running agent session, naming the " +
				"model and effort with the most spend in its transcript, or in Antigravity its routed entry. In Claude Code, run it as a standalone call " +
				"with quest setup's hook installed. Fails outside an agent session, without token-max, or when the " +
				"session cannot be told apart.\n\n" +
				`${DOCS}/routing.md`,
		)
		.addOption(new Option("--claude-session <id>").argParser(nonEmpty).hideHelp())
		.action((options: { claudeSession?: string }) => {
			const writer = sessionWriter(invokingSession(process.env, options.claudeSession), {
				env: process.env,
				home: homedir(),
				sessions: runTokenMax,
			});
			print(implementerLine(writer));
		});

	program
		.command("writer")
		.summary("Print the writer A/B arm entry an iterate of an armed PR runs, as Kixel Quest records it")
		.description(
			"Print the entry an iterate of <pr> runs when the PR's writer ran a writer A/B cohort that still " +
				"runs, as Kixel Quest records it. Fails when none did; run the first entry of quest models <size> " +
				"that can run then.\n\n" +
				`Reads the server ${SERVER_URL} names with the read-only token in ${QUERY_TOKEN}, as quest query ` +
				"does. Prints harness, model, effort, arm, and cohort, tab-separated. Uses GH_TOKEN, GITHUB_TOKEN, " +
				"or gh auth token.\n\n" +
				`${DOCS}/routing.md`,
		)
		.argument("<pr>", PR_ARGUMENT)
		.addArgument(new Argument("<size>", "The iterate's size").choices(SIZES))
		.option("--json", "Print one JSON object")
		.action((value: string, _size: Size, options: { json?: boolean }) => {
			const pull = pullRequest(value, root());
			const work = currentRepository(new GitHub(claimDependencies().github()), pull)
				.then(({ repository, id }) =>
					readPullWriters(
						{ repository: `${repository.owner}/${repository.repo}`, repositoryId: id, number: pull.number },
						{ env: process.env, fetch },
					),
				)
				.then((writers) => {
					if (writers === null)
						throw new Error(`Kixel Quest records no writer for ${pull.owner}/${pull.repo}#${pull.number}`);
					return iterateEntry(writers);
				});
			settle(work, (entry) => {
				if (options.json) print(JSON.stringify(entry));
				else print([entry.harness, entry.model, entry.effort, entry.arm, entry.cohort].join("\t"));
			});
		});

	program
		.command("host-metrics <config>")
		.description("Publish live host snapshots over MoQ until interrupted, using a host JSON config")
		.action((config: string) => {
			settle(
				import("./host/publish").then(({ publish }) => publish(config)),
				() => {},
			);
		});

	program
		.command("query")
		.summary("Run read-only SQL against Kixel Quest's ClickHouse telemetry, spend, and quest/PR state")
		.description(
			`Run one read-only SQL statement on the server ${SERVER_URL} names, with the read-only token in ` +
				`${QUERY_TOKEN}, or with both from $XDG_CONFIG_HOME/quest/query.json when ${QUERY_TOKEN} is unset. ` +
				"Start from the curated v_* views, which --schema lists before the raw tables. Queries stop at 10 " +
				"seconds or 100,000 rows.\n\n" +
				`${DOCS}/telemetry.md#querying-telemetry`,
		)
		.argument("[sql]", "The SQL statement, or - to read it from stdin")
		.option("--schema", "Print the tables and views and their columns instead of running SQL")
		.addOption(
			new Option("--format <format>", "Output format: tab-separated with a header row, JSON lines, or a Markdown table")
				.choices(QUERY_FORMATS)
				.default("tsv"),
		)
		.action((sql: string | undefined, options: { schema?: boolean; format: QueryFormat }) => {
			if (options.schema === true && sql !== undefined) throw new UsageError("give either SQL or --schema, not both");
			if (options.schema !== true && sql === undefined)
				throw new UsageError("give the SQL to run, - for stdin, or --schema");
			const statement = options.schema === true ? SCHEMA_SQL : sql === "-" ? readFileSync(0, "utf8") : sql!;
			settle(query(statement, options.format, { env: process.env, fetch: globalThis.fetch }), (output) => {
				out.stdout(output.endsWith("\n") || output === "" ? output : `${output}\n`);
			});
		});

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

	const recordsCommand = program.command("records").summary("Send agent sessions' records to Kixel Quest");
	routeCommand(recordsCommand.command("route"))
		.addOption(new Option("--claude-session <id>").argParser(nonEmpty).hideHelp())
		.action((options: RouteOptions & { claudeSession?: string }) => {
			if (options.harness === "codex") {
				// Quest's trusted Codex hook rewrites this call, so reaching here means Codex skipped or never ran it.
				settle(
					unrouted(process.env, process.cwd()).then((reason) => {
						throw new InputError(`Quest's Codex PreToolUse hook did not intercept this routing call: ${reason}`);
					}),
					() => {},
				);
				return;
			}
			if (options.harness === "agy") {
				const conversation = process.env.ANTIGRAVITY_CONVERSATION_ID;
				if (!conversation) throw new UsageError("the environment names no agy conversation");
				saveRouting(process.env, "agy", conversation, routeOptions(options));
				return;
			}
			if (!process.env.CLAUDE_CODE_SESSION_ID) throw new UsageError("the environment names no claude session");
			if (!options.claudeSession)
				throw new UsageError("run the routing command as a standalone Bash call with the Quest hook installed");
			saveRouting(process.env, "claude", options.claudeSession, routeOptions(options));
		});
	recordsCommand
		.command("flush")
		.summary(
			"Send queued reviews, session records, heartbeats, quota, and host metrics, passing until nothing asks for another",
		)
		.description(
			"Send queued session records, review runs, merge picks, heartbeats, quota, and opted-in decisions " +
				"and host metrics to the ingest server. Quest's hooks, quest review, and quest advise start one in " +
				"the background, so run it by hand only to look into a failure, or from an hourly timer on a host " +
				"that should report while no agent runs.\n\n" +
				`One scheduler runs per user, with passes at least ${RECORDS_INTERVAL / 60_000} minutes apart. ` +
				"Outages stay queued and back off up to six hours; uploads the server rejects are dropped.\n\n" +
				"Uses GH_TOKEN, GITHUB_TOKEN, or gh auth token. Exits 1 when any step failed.\n\n" +
				`${DOCS}/telemetry.md#session-records`,
		)
		.option(
			"--reprice-incomplete",
			"First price again the incomplete records the ingest server stores for this host's transcripts",
		)
		.option(
			"--since <date>",
			"The first local date to price again (default: all), or, with --resend-missing, to look from, as YYYY-MM-DD",
			(value) => {
				if (parseInstant(`${value}T00:00:00Z`) === null) throw new InvalidArgumentError("a date must be YYYY-MM-DD");
				return new Date(`${value}T00:00:00`).getTime();
			},
		)
		.option(
			"--resend-missing <owner/repo>",
			"First queue this host's sessions of the repository since --since that the ingest server never stored; repeatable",
			(value: string, all: string[] = []) => {
				if (!/^[\w.-]+\/[\w.-]+$/.test(value)) throw new InvalidArgumentError("a repository must be owner/repo");
				return [...all, value.toLowerCase()];
			},
		)
		.option("--dry-run", "With --resend-missing, print what it would send, and queue and send nothing")
		.action((options: { repriceIncomplete?: boolean; since?: number; resendMissing?: string[]; dryRun?: boolean }) => {
			if (options.repriceIncomplete && options.resendMissing)
				throw new UsageError("--reprice-incomplete and --resend-missing are separate backfills; run one at a time");
			if (options.since !== undefined && !options.repriceIncomplete && !options.resendMissing)
				throw new UsageError("--since only applies with --reprice-incomplete or --resend-missing");
			if (options.resendMissing && options.since === undefined) throw new UsageError("--resend-missing needs --since");
			if (options.dryRun && !options.resendMissing)
				throw new UsageError("--dry-run only applies with --resend-missing");
			background();
			const log = (line: string) => print(`${new Date().toISOString()} ${line}`);
			const deps: FlushDependencies = {
				env: process.env,
				github,
				sessions: runTokenMax,
				pricingKey,
				waits: (since) => readWaits(since),
				fetch: globalThis.fetch,
				now: Date.now,
				interval: BACKOFF_START,
				host: hostname(),
				lock: lockFile,
				sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
			};
			const resend = options.resendMissing && {
				repositories: options.resendMissing,
				since: options.since!,
			};
			if (resend && options.dryRun) {
				settle(resendMissing(deps, resend, { dryRun: true }), (report) => {
					for (const line of resendLines(report, true)) log(line);
					return 0;
				});
				return;
			}
			const backfill = options.repriceIncomplete
				? { reprice: { since: options.since ?? null }, followUp: flushRecords }
				: resend && { resend, followUp: flushRecords };
			settle(flush(deps, log, backfill), (ok) => (ok ? 0 : 1));
		});
	recordsCommand
		.command("install")
		.summary("Deprecated: remove the resident record sender an older quest installed; use quest records flush")
		.description(
			"Stop and remove the resident record sender older quest versions installed; hooks now start quest " +
				"records flush. Queued records stay. Exits 0 when the sender was removed or absent, and 1 when " +
				"removing it failed. This command goes away in a later release.",
		)
		.action(() => {
			warn("quest records install is deprecated and only removes the old sender; hooks run quest records flush");
			const path = removeSender({
				platform: process.platform,
				env: process.env,
				uid: process.getuid?.() ?? 0,
				run: (command, args) => {
					execFileSync(command, args, { stdio: ["ignore", "inherit", "inherit"] });
				},
				read: (command, args) => {
					const { status, error, signal, stdout } = spawnSync(command, args, {
						encoding: "utf8",
						stdio: ["ignore", "pipe", "ignore"],
					});
					if (error) throw error;
					if (status === null) throw new Error(`${command} ${args.join(" ")} ended by signal ${signal}`);
					return status === 0 ? stdout : null;
				},
			});
			print(path ? `removed ${path}` : "no record sender service is installed");
		});
	recordsCommand
		.command("incident")
		.summary("Report a breakage a deploy or alert found, open until its culprit is named")
		.argument("<id>", "A stable ID for the incident, such as the alert's URL; a later report with it replaces this one")
		.description(
			"Post one breakage to Kixel Quest at once, without retrying. Without --pr the incident stays open; " +
				"report the same ID again with --pr, or name it as (incident <id>) on the fix's ## Caused by line " +
				"before it merges, to close it on its culprit.\n\n" +
				"Uses GH_TOKEN, GITHUB_TOKEN, or gh auth token. Exits 0 when Kixel Quest took it, 2 for invalid " +
				"arguments, and 1 for other failures, refusal included.\n\n" +
				`${DOCS}/telemetry.md#session-records`,
		)
		.addOption(new Option("--found <by>", "Who or what found it").choices(FINDERS).makeOptionMandatory())
		.option("--pr <number>", "The PR that caused it", positiveInteger("--pr"))
		.option("--at <instant>", "When it was found, as an ISO 8601 date and time with a Z or offset (default: now)")
		.action((id: string, options: { found: Finder; pr?: number; at?: string }) => {
			if (/[\r\n]/.test(id) || id.trim() === "") throw new UsageError("the incident ID must be one non-empty line");
			const at = options.at === undefined ? Date.now() : parseInstant(options.at);
			if (at === null)
				throw new UsageError(
					`--at ${options.at} is not an ISO 8601 date and time with a Z or offset, on a real calendar day`,
				);
			settle(
				reportIncident(
					{ cwd: root(), id, found: options.found, pull: options.pr ?? null, at },
					{ env: process.env, github, fetch: globalThis.fetch },
				),
				(breakage) =>
					print(
						`reported ${breakage.incident} ${breakage.culprit ? `against #${breakage.culprit.number}` : "open, its culprit unknown"}`,
					),
			);
		});

	/** quest review's exit code for `error`: 2 for a usage error, 3 when no reviewer could run, else 1. */
	const reviewFailure = (error: unknown): number => {
		const outage =
			error instanceof ReviewerUnavailableError ||
			error instanceof ReviewOutageError ||
			error instanceof TiebreakOutageError;
		if (error instanceof ReviewInputError || error instanceof InputError || outage) {
			out.stderr(`error: ${error.message}\n`);
			return outage ? 3 : 2;
		}
		warn(error instanceof Error ? error.message : String(error));
		return 1;
	};
	const enqueue = (session: Parameters<typeof queue>[0]) => {
		// Only the dashboard loses a session that is not queued, so it never fails the call.
		try {
			const queued = queue(session, process.env);
			for (const notice of queued.notices) warn(notice.replace(/^quest: /, ""));
			if (queued.queued) flushRecords();
		} catch (error) {
			warn(`cannot queue this session's record: ${error instanceof Error ? error.message : String(error)}`);
		}
	};
	program
		.command("review")
		.summary("Have a model no weaker than the PR's writers review the committed branch, read-only")
		.description(
			"Review the committed, pushed branch, or --pr, against its base, read-only, and set the result as " +
				"the head's quest review commit status. Two reviewers of different families sit at the PR's size; " +
				"`quest models <size> --role review` prints them. Run an installed quest: a PR's own build reviews " +
				"but records nothing.\n\n" +
				"Round 1 reads the whole change. A later round takes --responses with your fix or refutation for " +
				"each finding, then checks those and what changed, and starts Claude only when Codex leaves a finding open. High and medium findings hold the head; notes do " +
				"not. A tiebreaker rules on Codex's findings that Claude refutes, and an advisor weighs in when scores stall or a third run ends with " +
				"open findings.\n\n" +
				"The last line names your next step:\n" +
				"  next respond  Fix or refute the findings, then run again with --responses\n" +
				"  next revise   Apply the advisor's steps, then run again\n" +
				"  next done     The head passed\n" +
				"  next stop     Nothing counts yet, for the reason given\n" +
				"  next decide   The branch is locked until the user picks\n\n" +
				"QUEST_USER_ASKED=1 before the command attests the user's pick, to unlock a locked branch or to " +
				"--accept its findings. An unattended /quest-afk session may unlock once with QUEST_AFK_UNLOCK=1.\n\n" +
				"A repository whose AGENTS.md names other reviewers passes --harness, --model, and --effort. A " +
				"--harness run alone cannot pass a head that needs two reviewers.\n\n" +
				"Exits 0 once the round finishes, whatever it found, 2 for invalid arguments or a checkout that " +
				"cannot be reviewed, 3 when too few reviewers could run, naming each and why, and 1 for other " +
				"failures, including a refused status.\n\n" +
				`${DOCS}/review.md`,
		)
		.addOption(
			new Option("--pr <number|url>", "Review an open GitHub PR without checking it out here").conflicts(["branch"]),
		)
		.option(
			"--base <remote/branch>",
			"Base branch to review against (default: PR base or origin's default branch), or with --head, a commit",
		)
		.addOption(
			new Option(
				"--harness <name>",
				"The only reviewer to run, instead of the level's pick and second reviewer",
			).choices(REVIEW_HARNESSES),
		)
		.option("--model <model>", "Model the pick, or --harness's reviewer, runs instead")
		.option(
			"--effort <level>",
			"Reasoning effort the pick, or --harness's reviewer, runs at instead, never max",
			effortLevel,
		)
		.option(
			"--exclude-model <model>",
			"Never pick this model or a weaker one, instead of avoiding models weaker than the PR's writers (repeatable)",
			(value: string, previous: string[] = []) => [...previous, value],
		)
		.addOption(
			new Option("--size <size>", "The PR's size, instead of its quest's, its PR record's, or the default").choices(
				SIZES,
			),
		)
		.option("--responses <file>", "The author's responses to the last round's findings; - reads stdin")
		.option("--new", "Start a new review session instead of resuming the branch's")
		.option(
			"--branch <name>",
			"Branch whose review session to continue, instead of the checked-out one or its upstream",
		)
		.option(
			"--accept <reason>",
			"Accept the head's open findings for the maintainer's reason, running no reviewer; needs QUEST_USER_ASKED=1",
		)
		.option(
			"--release-missing-upload <status>",
			"With --accept, release this status's missing decision upload, posting the reason on the PR (repeatable)",
			(value: string, previous: string[] = []) => [...previous, value],
		)
		.option(
			"--head <commit>",
			"Review the range from commit --base to this one offline, with the reviewer --harness, --model, and --effort name",
		)
		.option(
			"--reviewers",
			"Print every reviewer a level seats and whether each harness can run here, running no reviewer",
		)
		.option("--json", "Print one JSON object")
		.addOption(new Option("--claude-session <id>").argParser(nonEmpty).hideHelp())
		.action(
			(options: {
				head?: string;
				reviewers?: boolean;
				pr?: string;
				base?: string;
				branch?: string;
				harness?: ReviewHarness;
				model?: string;
				effort?: string;
				excludeModel?: string[];
				size?: Size;
				responses?: string;
				new?: boolean;
				accept?: string;
				releaseMissingUpload?: string[];
				json?: boolean;
				claudeSession?: string;
			}) => {
				// Every flag given but those `allowed`, as a mode that runs no branch round takes no other. Quest's own
				// Claude Code hook appends the hidden --claude-session to every call, which neither mode reads.
				const given = (allowed: string[]) =>
					Object.entries(options).filter(
						([name, value]) => value !== undefined && !["json", "claudeSession", ...allowed].includes(name),
					);
				if (options.reviewers) {
					if (given(["reviewers"]).length > 0)
						throw new UsageError("--reviewers runs no reviewer, so it takes only --json");
					pending = readiness(process.env).then(
						(harnesses) => {
							const reviewers = reviewerEntries();
							if (options.json) print(JSON.stringify({ reviewers, harnesses }));
							else {
								for (const e of reviewers) print(`reviewer ${e.harness} ${e.model} ${e.effort}`);
								for (const h of harnesses)
									print(
										`harness ${h.harness} ${h.state}${h.state === "ready" ? "" : ` ${h.error.replace(/\s+/g, " ").trim()}`}`,
									);
							}
							return 0;
						},
						(error) => reviewFailure(error),
					);
					return;
				}
				if (options.head !== undefined) {
					const { head, base, harness, model, effort } = options;
					if (given(["head", "base", "harness", "model", "effort"]).length > 0)
						throw new UsageError(
							"--head reviews a range offline with one named reviewer, so it takes only --base, --harness, --model, --effort, and --json",
						);
					if (base === undefined || harness === undefined || model === undefined || effort === undefined)
						throw new UsageError(
							"--head needs --base naming the base commit, and --harness, --model, and --effort naming the reviewer",
						);
					pending = reviewRange({ root: root(), base, head, reviewer: { harness, model, effort } }, process.env).then(
						(reviewed) => {
							if (options.json) print(JSON.stringify(reviewed));
							else for (const line of rangeLines(reviewed)) print(line);
							return 0;
						},
						(error) => {
							if (options.json && error instanceof ReviewerUnavailableError)
								print(JSON.stringify({ unavailable: unavailable(error) }));
							return reviewFailure(error);
						},
					);
					return;
				}
				const accept = options.accept?.replace(/\s+/g, " ").trim();
				if (accept === "") throw new UsageError("--accept needs the maintainer's reason");
				if (options.releaseMissingUpload?.length && accept === undefined)
					throw new UsageError("--release-missing-upload needs --accept <reason>");
				if (
					options.releaseMissingUpload &&
					(options.releaseMissingUpload.some((id) => !id.trim()) ||
						new Set(options.releaseMissingUpload).size !== options.releaseMissingUpload.length)
				)
					throw new UsageError("--release-missing-upload needs distinct nonempty status IDs");
				// Accepting judges the rounds already run on the head, so it takes nothing that would run or reset one.
				if (
					accept !== undefined &&
					(options.responses ?? options.harness ?? options.model ?? options.effort ?? options.new) !== undefined
				)
					throw new UsageError(
						"--accept runs no reviewer, so it takes no --responses, --harness, --model, --effort, or --new",
					);
				const responses =
					options.responses === undefined
						? undefined
						: readFileSync(options.responses === "-" ? 0 : options.responses, "utf8");
				// Queued once the round's record names its sessions, so a flush never reads one as ordinary work.
				const started: Started[] = [];
				let queuedReview = false;
				// Each carries the PR the round recorded on, so a flush never credits a stranger fork's PR on the same branch name.
				const queueStarted = (pull: string | null, fork?: Fork): void => {
					let any = queuedReview;
					for (const session of started.splice(0)) {
						// Only the dashboard loses a session that is not queued, so it never fails the round.
						try {
							const queued = queue({ ...session, pull, ...(fork && { base: fork }) }, process.env);
							for (const notice of queued.notices) warn(notice.replace(/^quest: /, ""));
							any ||= queued.queued;
						} catch (error) {
							warn(`cannot queue this session's record: ${error instanceof Error ? error.message : String(error)}`);
						}
					}
					if (any) flushRecords();
				};
				const run = async () => {
					const deps = claimDependencies();
					const selected =
						options.pr === undefined ? undefined : await selectPull(root(), options.pr, options.base, deps);
					const github = { ...deps, selected };
					// Decided once, before the round: a PR's own build never records its own review, whatever it finds.
					const own =
						runsFromCheckout(root(), out.entry) || (selected !== undefined && runsFromHead(selected.head, out.entry));
					// Check where the review can be recorded before a reviewer spends a round.
					const posting = own
						? undefined
						: (dir: string, base: string, branch: string, baseSha: string) =>
								requirePosting(dir, base, branch, baseSha, github);
					const reviewed = await review(
						{
							...options,
							selected,
							root: root(),
							exclude: options.excludeModel,
							responses,
							fresh: options.new,
							accept,
							releaseMissingUpload: options.releaseMissingUpload,
							own,
						},
						{
							env: process.env,
							models: (dir, base, branch) => pullModels(dir, base, branch, github),
							progress: (pull) => postedProgress(pull, { env: process.env, fetch, warn }),
							writers: (pull) =>
								knownWriters(pull, invokingSession(process.env, options.claudeSession), {
									warn,
									env: process.env,
									home: homedir(),
									fetch,
								}),
							posting,
							// Keep checkout-only runs possible without a forge login.
							merged: own ? undefined : (pull) => pullMerged(pull, github),
							// Only --pr requires a forge lookup for a checkout's own build.
							author: own && !selected ? undefined : (dir, base, branch) => reviewAuthor(dir, base, branch, github),
							...(own && {
								identify: (dir: string, base: string, branch: string) =>
									pullOn(dir, base, branch, github).catch(() => null),
							}),
							queue: (session) => started.push(session),
						},
					);
					return { reviewed, own, github };
				};
				pending = run().then(
					async ({ reviewed, own, github }) => {
						const { rounds, tallies, skipped } = reviewed;
						// The rounds are saved in their sessions either way, so their report prints before a failed record.
						let record: Recorded | undefined;
						let failure: unknown;
						try {
							record = own
								? { skipped: OWN_REVIEW }
								: await recordRounds(root(), reviewed, {
										...github,
										...postingDeps,
										enqueue: (upload, hold) =>
											queueReview(upload, hold, {
												...postingDeps,
												warn,
												queued: () => {
													queuedReview = true;
												},
											}),
									});
						} catch (error) {
							failure = error;
						}
						queueStarted(
							record !== undefined && "url" in record ? record.url : null,
							record !== undefined && "url" in record ? record.fork : undefined,
						);
						const status = record !== undefined && "url" in record ? record.status : undefined;
						// Both explicit `--accept` and advisor `accept` count only once GitHub attests the status.
						const explicitAccept = options.accept !== undefined;
						const advisorAccept = reviewed.acceptedBy === "advisor";
						const attested = failure === undefined && record !== undefined && "url" in record && !status;
						const unattestedAdvisor = advisorAccept && !reviewed.partial && !attested && !own;
						const step = nextStep(
							rounds,
							reviewed.checkpoint,
							!own,
							reviewed.tiebreak,
							reviewed.decisions?.length,
							explicitAccept || unattestedAdvisor ? undefined : reviewed.accepted,
						);
						const next =
							reviewed.incompleteDecisions !== undefined && attested
								? incompleteDecisionsNext(reviewed.incompleteDecisions)
								: explicitAccept
									? attested
										? "next done: the maintainer accepted the findings left open on this head"
										: failure !== undefined
											? "next stop: the acceptance was not recorded; fix what the error names, then accept again"
											: "next stop: an acceptance counts only once a maintainer's token sets the quest review status on the pushed head"
									: unattestedAdvisor
										? failure !== undefined
											? "next stop: the acceptance was not recorded; fix what the error names, then run quest review again"
											: "next stop: an advisor acceptance counts only once a maintainer's token sets the quest review status on the pushed head"
										: reviewed.partial && step.startsWith("next done")
											? "next stop: run quest review without --harness to complete the level's seats"
											: own && step.startsWith("next done")
												? `next stop: nothing was recorded, so ${OWN_REVIEW}`
												: step;
						if (options.json)
							print(
								JSON.stringify({
									rounds,
									tallies,
									level: reviewed.level,
									skipped,
									unneeded: reviewed.unneeded ?? null,
									tiebreak: reviewed.tiebreak ?? null,
									decisions: reviewed.decisions ?? [],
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
										? `record ${record.url}${status === undefined ? "" : "skipped" in status ? `; status skipped: ${status.skipped}` : `; status refused: ${status.refused}`}${record.post === undefined ? "" : `; post skipped: ${record.post.skipped}`}`
										: `record skipped: ${record.skipped}`,
								);
							print(next);
						}
						if (failure === undefined)
							return (status !== undefined && "refused" in status) || (explicitAccept && !attested) || unattestedAdvisor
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
		.summary("Ask a stronger model, read-only, about a PR decision or a stuck branch")
		.description(
			"Ask a stronger model about a PR decision, or for a fresh approach when a branch is stuck. State the " +
				"choices and constraints, or what you tried and where it is stuck. The advisor also reads the " +
				"change, its quest, the PR's body, and the saved review rounds, compares two or three approaches, " +
				"and answers keep, revise, accept, or drop. It may challenge settled decisions. The command edits " +
				"nothing.\n\n" +
				"The first model that can run answers, at the PR's review level; `quest models <size> --role advice` " +
				"prints them. One call runs on a branch at a time.\n\n" +
				"Exits 0 with the advice, 1 when another call is running on the branch or on another failure, 2 on a " +
				"usage error, and 3 when no advisor could run.\n\n" +
				`${DOCS}/review.md#ask-for-advice`,
		)
		.argument("<question...>", "The choices and constraints, or what you tried and where you are stuck. - reads stdin.")
		.option("--base <remote/branch>", "Base branch the change is against (default: origin's default branch)")
		.option(
			"--branch <name>",
			"Branch whose quest, PR, and saved rounds the checkout's HEAD stands for, instead of the checked-out one or its upstream",
		)
		.option("--limit <text>", "An explicit limit the request you work on states, such as fix the packaging only")
		.option("--json", "Print the advice as JSON")
		.addOption(
			new Option("--harness <name>", "The only advisor to ask, at the PR's level").choices([
				...new Set(SIZES.flatMap((level) => ADVICE[level].models.map((e) => e.harness))),
			]),
		)
		.option("--model <model>", "Model --harness's advisor runs instead")
		.option("--effort <level>", "Reasoning effort --harness's advisor runs at instead, never max", effortLevel)
		.action(
			(
				words: string[],
				options: {
					base?: string;
					branch?: string;
					harness?: HarnessName;
					model?: string;
					effort?: string;
					limit?: string;
					json?: boolean;
				},
			) => {
				const question = words.length === 1 && words[0] === "-" ? readFileSync(0, "utf8") : words.join(" ");
				// An interrupt stops the PR lookup and the running advisor, whose CLI it also reaches, and asks no other.
				const interrupted = new AbortController();
				const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
				const stop = () => interrupted.abort(new Error("quest advise was interrupted"));
				for (const name of signals) process.on(name, stop);
				const github = claimDependencies(interrupted.signal);
				const run = advise(
					{ ...options, root: root(), question },
					{
						env: process.env,
						pull: (dir, base, branch) => pullBody(dir, base, branch, github),
						merged: (pull) => pullMerged(pull, github),
						signal: interrupted.signal,
						queue: enqueue,
					},
				).then((advised) => {
					if (options.json) print(JSON.stringify({ ...advised.call, entry: advised.entry }));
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
		.summary("Move quests or epics and rewrite the links to them")
		.description(
			"Move quests or epic directories with git mv and rewrite every link to them under quest/. The last " +
				"path is the destination, as in git mv: an existing directory, or a single source's new name. It " +
				"checks every move first and changes nothing if one is refused, such as a milestone or a quest with " +
				"a claim branch or open PR.\n\n" +
				"Prints R for each move and M for each edited document, reports other mentions of the old paths on " +
				"stderr, and exits 1 if quest check fails on the staged result.\n\n" +
				`${DOCS}/quest-log.md#move-and-delete-quests`,
		)
		.argument(
			"<paths...>",
			"Quest files or epic directories, then the destination, as /quest/..., quest/..., or filesystem paths",
		)
		.action((paths: string[]) => {
			pending = moveQuests(root(), paths, claimDependencies()).then(report, (error: unknown) => {
				warn(error instanceof Error ? error.message : String(error));
				return 1;
			});
		});

	program
		.command("rm")
		.summary("Delete a quest or epic and drop the links to it")
		.description(
			"Delete a quest, or an epic with -r, with git rm, dropping the list entries that link to it and " +
				"turning other links into plain text. A milestone goes only once it is empty and unclaimed. Files " +
				"that are not tracked quests stay, named on stderr.\n\n" +
				"Prints D for each deleted quest and M for each edited document, reports other mentions on stderr, " +
				"and exits 1 if quest check fails on the staged result.\n\n" +
				`${DOCS}/quest-log.md#move-and-delete-quests`,
		)
		.argument("<path>", "Quest file, or epic directory or README")
		.option("-r, --recursive", "Remove an epic with the quests under it")
		.action((path: string, options: { recursive?: boolean }) => {
			pending = removeQuest(root(), path, options.recursive ?? false, claimDependencies()).then(
				report,
				(error: unknown) => {
					warn(error instanceof Error ? error.message : String(error));
					return 1;
				},
			);
		});

	program
		.command("resolve")
		.summary("Merge driver: resolve concurrent edits to a quest's link lists and links")
		.description(
			"Merge <theirs> into <ours> from <base> as git merge-file does, resolving conflicts that only edit " +
				"entries of one Required, Related, or Closes list, or different links on one line. Other conflicts " +
				"keep their markers. quest init registers it as the merge.quest driver for quest/**/*.md.\n\n" +
				"Exits 1 when a conflict remains or the file is binary, and 2 on a failure, where the driver falls " +
				"back to git merge-file.\n\n" +
				`${DOCS}/quest-log.md#merge-quest-lists`,
		)
		.argument("<ours>", "Our version, overwritten with the result (git's %A)")
		.argument("<base>", "The common ancestor (git's %O)")
		.argument("<theirs>", "Their version (git's %B)")
		.option("--marker-size <size>", "Conflict marker length (git's %L; default: 7)", positiveInteger("marker-size"))
		.option("--ours-label <label>", "Our conflict label (git's %X; default: ours)")
		.option("--base-label <label>", "Ancestor conflict label (git's %S; default: base)")
		.option("--theirs-label <label>", "Their conflict label (git's %Y; default: theirs)")
		.action((ours: string, base: string, theirs: string, options: ResolveOptions) => {
			try {
				if (resolveFile(ours, base, theirs, options) > 0) code = 1;
			} catch (error) {
				warn(error instanceof Error ? error.message : String(error));
				// Exit 1 means conflicts remain, so git keeps both sides of a binary file; above it sends the
				// driver to git merge-file.
				code = error instanceof BinaryFile ? 1 : 2;
			}
		});

	program
		.command("guide")
		.summary("Print the quest guide: the format, workflow, and rules agents follow")
		.description(
			"Print the quest guide: the format, workflow, and rules agents follow. Each skill already carries " +
				`the sections it needs. Name sections to print only those: ${GUIDE_SECTIONS.join(", ")}.`,
		)
		.argument("[section...]", "Sections to print, ignoring case")
		.action((sections: string[]) => {
			if (sections.length === 0) return out.stdout(GUIDE);
			for (const section of sections) {
				try {
					sectionHeading(section);
				} catch (error) {
					throw new UsageError(error instanceof Error ? error.message : String(error));
				}
			}
			out.stdout(`${guideSections(sections)}\n`);
		});

	program
		.command("context")
		.summary("Print the engineering rules agents follow in every task, or on-demand topic packs")
		.description(
			"Print the engineering rules agents follow in every task, or the named topic packs: " +
				`${CONTEXT_PACKS.map((p) => p.name).join(", ")}. The hooks quest setup installs already add the ` +
				"rules and the checkout's primary language packs to each session.\n\n" +
				`${DOCS}/agents.md#configure-your-agent`,
		)
		.argument("[name...]", "Topic packs to print, ignoring case")
		.option("--list", "List available topic packs")
		.action((names: string[], options: { list?: boolean }) => {
			if (options.list && names.length > 0) throw new UsageError("--list takes no names");
			if (options.list) {
				for (const pack of CONTEXT_PACKS) print(`${pack.name} - ${pack.description}`);
				return;
			}
			if (names.length === 0) return out.stdout(`${CONTEXT}\n${CHECKED_CONTEXT}`);
			try {
				out.stdout(contextPacks(names));
			} catch (error) {
				throw new UsageError(error instanceof Error ? error.message : String(error));
			}
		});

	program
		.command("skill")
		.summary("Print a skill's instructions, or list the skills with no name")
		.description(
			"Print a skill's instructions, with every skill and guide section it builds on, or list the skills " +
				"with no name. The stubs quest init writes run this, so the installed binary decides what an agent " +
				"follows.\n\n" +
				`${DOCS}/agents.md`,
		)
		.argument("[name]", "Skill to print")
		.action((name: string | undefined) => {
			if (name === undefined) {
				for (const s of SKILLS) print(`${s.name} - ${s.description}`);
				return;
			}
			const found = skill(name);
			if (!found) throw new Error(`no skill named ${name} (have: ${SKILLS.map((s) => s.name).join(", ")})`);
			out.stdout(found.instructions);
		});

	type SetupOptions = Parameters<typeof setupTelemetry>[0] & {
		remove?: boolean;
		status?: boolean;
		probe?: boolean;
	};
	// Report each agent's hooks; for Codex, whether it trusts them, and with `probe`, whether they ran in a fresh turn.
	const setupStatus = async (wantProbe: boolean): Promise<boolean> => {
		let ok = true;
		const found = targets();
		const codex = found.find((target) => target.kind === "codex");
		if (wantProbe && codex === undefined)
			throw new UsageError("--probe needs Codex's home directory ($CODEX_HOME, else ~/.codex)");
		for (const target of found) {
			if (target.kind === "codex") {
				const hooks = await codexHooks(target, () => listHooks(process.env, process.cwd()));
				print(`${target.name}: ${describe(hooks)}`);
				if (hooks.kind !== "trusted") ok = false;
				continue;
			}
			let state: ReturnType<typeof hookState>;
			try {
				state = hookState(target);
			} catch (error) {
				print(`${target.name}: ${error instanceof Error ? error.message : String(error)}`);
				ok = false;
				continue;
			}
			if (state === "current") print(`${target.name}: ${target.path} holds Quest's hooks`);
			else {
				print(
					`${target.name}: ${target.path} ${state === "missing" ? "lacks Quest's hooks" : `holds Quest hooks other than quest ${version} installs`}; run \`quest setup\``,
				);
				ok = false;
			}
		}
		if (wantProbe && codex !== undefined) {
			const observed = await probe(process.env, codex.path);
			print(`Codex probe: ${describeObservation("SessionStart", observed.sessionStart)}`);
			print(`Codex probe: ${describeObservation("PreToolUse", observed.preToolUse)}`);
			if (!probeOk(observed)) ok = false;
		}
		return ok;
	};
	program
		.command("setup")
		.summary("Configure your own Claude Code, Codex, and Antigravity settings for quest work")
		.description(
			"Configure your own Claude Code, Codex, and Antigravity settings for quest work, touching no " +
				"repository: hooks that load quest context, block calls that break its checked rules, and record " +
				"sessions, and Claude Code's Bash timeouts. Keeps every other setting and prints each change. Rerun " +
				"it after upgrading, and trust Codex's hooks through /hooks when it asks. `quest` must be on the " +
				"PATH the agent starts with.\n\n" +
				"Decision uploads (--decisions) and host metrics (--host-metrics: gated runs, admission waits, and " +
				"cache savings) are off until you enable them; on a terminal, setup asks about unset host metrics. " +
				"The hooks send session records whenever an ingest server and token are configured, whatever these " +
				"are set to.\n\n" +
				"--status exits 1 unless every hook is current, trusted, and, with --probe, ran.\n\n" +
				`${DOCS}/agents.md#configure-your-agent`,
		)
		.option("--decisions", "Enable decision record uploads to the ingest server on this host")
		.option("--no-decisions", "Disable decision record uploads to the ingest server on this host")
		.option("--host-metrics", "Enable host metrics on this host")
		.option("--no-host-metrics", "Disable host metrics and delete their pending local data")
		.option("--reconfigure", "On a terminal, ask about telemetry preferences again")
		.option("--remove", "Remove Quest's hooks, and each timeout while it still holds Quest's value")
		.option(
			"--status",
			"Change nothing; report whether each agent has Quest's current hooks, and whether Codex trusts them",
		)
		.option(
			"--probe",
			"With --status, run one short Codex turn and report whether its SessionStart and PreToolUse hooks ran",
		)
		.action((options: SetupOptions) => {
			if (options.probe && !options.status) throw new UsageError("--probe needs --status");
			if (options.status) {
				const { status: _, probe: wantProbe, ...rest } = options;
				if (Object.values(rest).some((value) => value !== undefined))
					throw new UsageError("--status changes nothing; give it no other option but --probe");
				return settle(setupStatus(wantProbe === true), (ok) => (ok ? 0 : 1));
			}
			const hooks = () => {
				for (const target of targets()) {
					const changes = setup(target, options);
					for (const line of changes) print(line);
					if (target.kind === "codex" && changes.length > 0 && !options.remove)
						print(`${target.path}: review and trust Quest's hooks with /hooks in Codex`);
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
		});

	program
		.command("hook")
		.summary("Handle a Claude Code, Codex, or Antigravity hook event `quest setup` installed, read on stdin")
		.description(
			"Handle a hook event quest setup installed, whose JSON arrives on stdin, in a repository whose root " +
				"AGENTS.md or CLAUDE.md has a line starting with `Quests: ` or naming `quest context`. Agents run it; you do not need to.\n\n" +
				"SessionStart and SubagentStart add quest context. PreToolUse denies calls that break a checked " +
				`rule, naming it; a force-push, rebase, or single job log the user asked for passes with the ${USER_ASKED} prefix. ` +
				"Stop and SubagentStop hold a Claude Code turn while its gated commands or quest wait run in the " +
				"background, though Stop holds none in a session someone attends, and queue the session's record.\n\n" +
				"Exits 1 on malformed input or an event it does not handle, where --agy denies the call instead.\n\n" +
				`${DOCS}/agents.md#configure-your-agent`,
		)
		.option("--codex", "The event is Codex's")
		.option("--agy", "The event is Antigravity's")
		.option("--packs", "Print only the primary language packs for Claude Code's start event")
		.action((options: { codex?: boolean; agy?: boolean; packs?: boolean }) => {
			if ([options.codex, options.agy, options.packs].filter(Boolean).length > 1)
				throw new UsageError("--codex, --agy, and --packs name different hooks");
			if (options.agy) {
				out.stdout(agyHook(readFileSync(0, "utf8"), process.env, flushRecords));
				return;
			}
			const input = JSON.parse(readFileSync(0, "utf8"));
			out.stdout(
				handleHook(input, {
					env: process.env,
					codex: options.codex === true,
					packs: options.packs === true,
					flush: flushRecords,
				}),
			);
			if (input.hook_event_name !== "SessionStart" || options.packs || typeof input.session_id !== "string") return;
			const variable = options.codex ? "CODEX_THREAD_ID" : "CLAUDE_CODE_SESSION_ID";
			const { pid } = callingSession({ CLAUDE_PID: process.env.CLAUDE_PID, [variable]: input.session_id });
			const resumed = { harness: options.codex ? "codex" : "claude", session: input.session_id, pid };
			settle(
				resumeHolds(resumed, postingDeps).catch((error: unknown) =>
					warn(`cannot renew this session's holds: ${error instanceof Error ? error.message : String(error)}`),
				),
				() => 0,
			);
		});

	program
		.command("init")
		.description("Install skill stubs, a quest root, agent pointers, and the merge driver")
		.action(() => {
			const changes = init(root());
			for (const line of theme ? theme.init(changes) : changes) print(line);
		});

	program
		.command("uninstall")
		.description("Remove Quest stubs, markers, and the merge driver installed by `quest init`")
		.action(() => {
			const changes = uninstall(root());
			for (const line of theme ? theme.uninstall(changes) : changes) print(line);
		});

	// Fresh clones and worktrees get the merge driver from whichever command runs first.
	program.hook("preAction", (_program, action) => {
		const names: string[] = [];
		for (let c: Command | null = action; c && c !== program; c = c.parent) names.unshift(c.name());
		attributeGitHubRequests(names.join(" "));
		// `setup` and `hook` act on the user's settings, and every session waits on `hook`.
		if (
			action.parent !== program ||
			!["init", "uninstall", "setup", "hook", "host-metrics", "upgrade"].includes(action.name())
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
	if (value === "max") throw new InvalidArgumentError("max is never run; use a stronger model instead");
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

/** A deadline must be finite, positive, and safe for the platform's timer. */
function positiveSeconds(value: string): number {
	const seconds = Number(value);
	if (!/^\d+(?:\.\d+)?$/.test(value) || !Number.isFinite(seconds) || seconds <= 0 || seconds * 1000 > 2_147_483_647) {
		throw new InvalidArgumentError("timeout must be positive seconds, at most 2147483.647");
	}
	return seconds;
}

function skipRoot(argv: string[], index: number) {
	for (;;) {
		if (argv[index] === "--root") index += 2;
		else if (argv[index]?.startsWith("--root=")) index += 1;
		else return index;
	}
}

/**
 * Stop option parsing before a gated executable, or the formatter's arguments after `fmt`, keeping their own flags
 * intact. Quest's global options still apply on either side of `gate`, and before `fmt`.
 */
export function argumentBoundary(argv: string[]): string[] {
	const index = skipRoot(argv, 0);
	// Every argument after fmt is the formatter's, a --root included; Quest's own goes before fmt.
	if (argv[index] === "fmt")
		return argv[index + 1] === "--" ? argv : [...argv.slice(0, index + 1), "--", ...argv.slice(index + 1)];
	if (argv[index] !== "gate") return argv;
	const command = gateBoundary(argv, index + 1);
	if (command === null || !argv[command] || argv[command].startsWith("-")) return argv;
	return [...argv.slice(0, command), "--", ...argv.slice(command)];
}

function gateTmpfs(value: string): number {
	try {
		return tmpfsSize(value);
	} catch (error) {
		throw new InvalidArgumentError((error as Error).message);
	}
}

function gateTimeout(value: string): number {
	const match = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/.exec(value);
	const factors = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };
	const ms = match ? Number(match[1]) * factors[(match[2] ?? "s") as keyof typeof factors] : NaN;
	if (!Number.isSafeInteger(ms) || ms <= 0 || ms > 2 ** 31 - 1)
		throw new InvalidArgumentError("expected a duration from 1ms to 2147483647ms, such as 90m or 2h");
	return ms;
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
