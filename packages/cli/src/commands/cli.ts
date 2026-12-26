// What every command shares: the output it writes, the program it registers on, and the clients it reads GitHub with.

import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import type { PullRequest, Repository } from "@kixel-ai/quest-core/forge";
import {
	type GitHubDependencies,
	type GitHubReadDependencies,
	GitHubReader,
	reading,
} from "@kixel-ai/quest-github/client";
import type { Infer, Schema } from "@kixel-ai/quest-protocol/schema";
import { Command, Option } from "commander";
import { description } from "../../package.json";
import { baseMergeReaches, tokenFetch } from "../pr/base-merge";
import { type ClaimDependencies, resolvePulls } from "../pr/claims";
import { gitHubDependencies, gitHubReadDependencies } from "../pr/github";
import { holdEnds, recordHold, type TakenHold } from "../pr/hold-owners";
import { landingCheck } from "../pr/landed";
import { type ReadCredential, readTokenResolver } from "../pr/read-token";
import { GitHubWrites } from "../pr/writes";
import type { Transport } from "../review/process";
import { version } from "../sys/version";
import { startFlush } from "../telemetry/flush";
import { argumentBoundary, nonEmpty } from "./arguments";
import { describeFailure, type errorOutput, failureLines } from "./failure";

export { UsageError } from "./failure";

/** Where the command writes; the process streams, or a buffer under test. */
export interface Output {
	stdout(text: string): void;
	stderr(text: string): void;
	/** The files the running quest executes from, so `review` and `merge` can tell a PR's own build; none under test. */
	entry?: string[];
	/** Answers for the reviewers' CLIs under test; child processes run them otherwise. */
	transport?: Transport;
}

/** Help for an argument naming a PR. */
export const PR_ARGUMENT = "GitHub PR URL, or a PR number in origin's upstream";

/** Where each command's reference lives. */
export const DOCS = "https://github.com/kixel-ai/quest/blob/main/docs";

/** Help for the token a command that writes to GitHub uses. */
export const FORGE_WRITES = "Uses GH_TOKEN, GITHUB_TOKEN, or gh auth token. ";

/** A read command's `--json`, holding the schema of what it prints, which `quest schema` prints. */
export class JsonOption<T> extends Option {
	constructor(
		readonly output: Schema<T>,
		description: string,
	) {
		super("--json", description);
	}
}

type Immutable<T> = T extends object ? { readonly [K in keyof T]: Immutable<T[K]> } : T;

/** The exit code a command leaves: `pending`'s once it settles, else `code`. */
interface Outcome {
	pending?: Promise<number>;
	code: number;
}

/** The context each command registers with. */
export type Cli = ReturnType<typeof createCli>;

/** The `help` command of the program and of each command with subcommands. */
export const HELP_COMMAND = ["help [command]", "Print this message or the help of the given subcommand"] as const;

/** The program `argv` runs on, with no command registered yet, writing to `out`. */
export function createCli(argv: string[], out: Output) {
	const outcome: Outcome = { code: 0 };
	// Block bodies: process.stdout.write returns a boolean, which settle would take for the exit code.
	const print = (line: string): void => {
		out.stdout(`${line}\n`);
	};
	/** Print `value` as one line of what `output`, which `quest schema` prints, describes. */
	const printJson = <T>(_output: Schema<T>, value: Immutable<T>): void => print(JSON.stringify(value));
	/** What each invocation that prints JSON without a `--json` prints, by its words after `quest`, for `quest schema`. */
	const outputs = new Map<string, Schema<unknown>>();
	/** Whether the JSON error object is out: it is stderr's last line, so reads still running warn no more. */
	let reported = false;
	const warn = (line: string): void => {
		if (!reported) out.stderr(`quest: ${line}\n`);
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
	const isolation = new Map<string, boolean>();
	let shared: GitHubDependencies | undefined;
	const github = (quota: GitHubDependencies["quota"] = "fail") => {
		shared ??= gitHubDependencies(warn, "fail", isolation);
		return { ...shared, quota };
	};
	const postingDeps = { env: process.env, fetch: globalThis.fetch, now: Date.now };
	const readTokens = readTokenResolver({ ...postingDeps, warn });
	let knownViewer: string | undefined;
	let personalViewerPromise: Promise<string> | undefined;
	const personalViewer = (quota: GitHubDependencies["quota"] = "fail", signal?: AbortSignal) => {
		if (knownViewer !== undefined) return Promise.resolve(knownViewer);
		if (quota === "fail" && signal === undefined && personalViewerPromise !== undefined) return personalViewerPromise;
		const read = new GitHubReader(reading(personal(quota, signal))).viewer().then((login) => {
			knownViewer = login;
			return login;
		});
		if (quota === "fail" && signal === undefined) {
			personalViewerPromise = read;
			read.catch(() => {
				if (personalViewerPromise === read) personalViewerPromise = undefined;
			});
		}
		return read;
	};
	const mergesRead = (token: Parameters<typeof tokenFetch>[1]) => baseMergeReaches(root(), tokenFetch(root(), token));
	/** The person's own token, checking merges of the base in this checkout. */
	const personal = (quota?: GitHubDependencies["quota"], signal?: AbortSignal): GitHubDependencies => ({
		...cancellable(github(quota), signal),
		baseMergeReaches: mergesRead(github().token),
		holdEnds: ends,
	});
	const scoped = (
		repository: Repository,
		initial: ReadCredential | null,
		quota: GitHubDependencies["quota"] = "fail",
		signal?: AbortSignal,
	): GitHubReadDependencies => {
		let current: ReadCredential | null = initial;
		let rejected: string | undefined;
		const rejectedTokens = new Set<string>();
		const exhaustedUntil = new Map<string, number>();
		// A request may fail after a later one moved to another token, so each token keeps its source.
		const sources = new Map<string, ReadCredential["source"]>(initial ? [[initial.token, initial.source]] : []);
		const isUnavailable = (token: string): boolean => {
			if (rejectedTokens.has(token)) return true;
			const until = exhaustedUntil.get(token);
			if (until === undefined) return false;
			if (Date.now() < until) return true;
			exhaustedUntil.delete(token);
			return false;
		};
		const readToken = async () => {
			const refreshed = await readTokens.resolve(repository);
			if (refreshed !== null && !isUnavailable(refreshed.token)) {
				if (refreshed.viewer !== undefined) knownViewer = refreshed.viewer;
				current = refreshed;
				sources.set(current.token, current.source);
				return current.token;
			}
			// Keep an unexpired App token during a brief outage; once rejected, exhausted, or near expiry, fall back.
			if (
				current !== null &&
				!isUnavailable(current.token) &&
				(current.expiresAt === undefined || Date.now() < Date.parse(current.expiresAt) - 60_000)
			)
				return current.token;
			if (initial?.source === "direct_read_token") return (refreshed ?? current)!.token;
			try {
				const fallback = github(quota).token;
				if (!isUnavailable(fallback)) return fallback;
			} catch (error) {
				// Preserve CredentialError on 401 rotation or when no App token exists yet; let a rate-limit error stand otherwise.
				if (rejected !== undefined || current === null) throw error;
			}
			return current?.token ?? github(quota).token;
		};
		const invalidateToken = (token: string) => {
			rejectedTokens.add(token);
			// The personal token has no cached copy to evict.
			if (!sources.has(token)) return;
			rejected = token;
			readTokens.invalidate(repository, token);
		};
		const exhaustToken = (token: string, info: { resource: string; resetAt: number | undefined }) => {
			const now = Date.now();
			const until =
				info.resetAt !== undefined && Number.isFinite(info.resetAt) && info.resetAt > now
					? Math.min(info.resetAt, now + 65 * 60_000)
					: now + 60_000;
			exhaustedUntil.set(token, Math.max(exhaustedUntil.get(token) ?? 0, until));
			if (!sources.has(token)) return;
			readTokens.exhaust(repository, token, info.resetAt);
		};
		return cancellable(
			{
				...gitHubReadDependencies(readToken, warn, quota, {
					isolation,
					cacheIdentity: initial?.cacheIdentity,
					credentialSource: (token) => sources.get(token) ?? shared?.credentialSource,
					// A token the user set explicitly fails by name rather than giving way to another on 401.
					...(initial?.source !== "direct_read_token" && { invalidateToken }),
					exhaustToken,
				}),
				baseMergeReaches: mergesRead(readToken),
				holdEnds: ends,
				viewer: async () => current?.viewer ?? personalViewer(quota, signal),
			},
			signal,
		);
	};
	/** What reads `repository`, or several without one: its App read token when there is one, else the person's own. */
	const readDeps = async (
		repository: Repository | undefined,
		quota?: GitHubDependencies["quota"],
		signal?: AbortSignal,
	): Promise<GitHubReadDependencies> => {
		const credential = repository === undefined ? null : await readTokens.resolve(repository);
		if (repository === undefined) return reading(personal(quota, signal));
		if (credential === null) {
			// A long wait started while the broker pool is temporarily rate-limited re-checks it once the backoff clears.
			return quota === "wait" ? scoped(repository, null, quota, signal) : reading(personal(quota, signal));
		}
		if (credential.viewer !== undefined) knownViewer = credential.viewer;
		return scoped(repository, credential, quota, signal);
	};
	const ends = holdEnds(postingDeps, personalViewer);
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
		github: () => personal("fail", signal),
		reader: async (repository) => new GitHubReader(await readDeps(repository, "fail", signal)),
		warn,
	});
	/** The PRs `values` name. */
	const pulls = (values: string[]): Promise<PullRequest[]> =>
		resolvePulls(root(), values, async (repository) => new GitHubReader(await readDeps(repository)));
	/** The PR `value` names, with what writes to it. */
	const located = async (value: string): Promise<{ pull: PullRequest; writes: GitHubWrites }> => {
		const [pull] = await pulls([value]);
		return { pull: pull!, writes: new GitHubWrites(personal(), landingCheck(root())) };
	};

	const program = new Command("quest")
		.description(description)
		.version(`quest ${version}`, "-V, --version", "Print version")
		.helpOption("-h, --help", "Print help")
		.helpCommand(...HELP_COMMAND)
		.addOption(
			new Option("--root <root>", "Repository root holding the quest/ directory").default(".").argParser(nonEmpty),
		)
		.configureOutput({ writeOut: out.stdout, writeErr: out.stderr })
		.configureHelp({ showGlobalOptions: true })
		.addHelpText("after", "\nReference: https://github.com/kixel-ai/quest#reference")
		.configureOutput({
			// A `--json` command reports it as the error object instead.
			outputError: (text, write) => {
				if (!asJson()) write(text);
			},
		})
		.exitOverride();
	let running: Command | undefined;
	program.hook("preAction", (_program, action) => {
		running = action;
	});
	/** Whether the command prints JSON: as it parsed, or as `argv` asks when it did not parse. */
	const asJson = (): boolean => {
		if (running !== undefined) return running.opts<{ json?: boolean }>().json === true;
		const given = argumentBoundary(argv);
		const end = given.indexOf("--");
		const words = end < 0 ? given : given.slice(0, end);
		let named: Command = program;
		for (const word of words) named = named.commands.find((command) => command.name() === word) ?? named;
		// `quest records route --json <entry>` reads an entry rather than printing one.
		return words.includes("--json") && !named.options.some((option) => option.long === "--json" && option.required);
	};
	/**
	 * Report `error` on stderr, as one JSON line under `--json`, and return the exit code it leaves: 2 for bad usage or
	 * input, 3 for a refusal or a wait that ran out, and 1 for any other failure. `partial` says what stands despite it.
	 */
	const fail = (error: unknown, partial?: string): number => {
		const { exit, failure } = describeFailure(error);
		if (asJson()) {
			const envelope: Infer<typeof errorOutput> = {
				error: { ...failure, ...(partial !== undefined && { partialState: partial }) },
			};
			out.stderr(`${JSON.stringify(envelope)}\n`);
			reported = true;
		} else for (const line of failureLines(error)) out.stderr(`${line}\n`);
		return exit;
	};
	const root = () => program.opts<{ root: string }>().root;

	/** Leave the code `done` returns, 0 by default, or the one {@link fail} gives for what `work` or `done` throws. */
	// biome-ignore lint/suspicious/noConfusingVoidType: callers may pass a callback that returns nothing
	const settle = <T>(work: Promise<T>, done: (result: T) => number | void | Promise<number | void>) => {
		outcome.pending = work.then(async (result) => (await done(result)) ?? 0).catch((error: unknown) => fail(error));
	};

	return {
		argv,
		out,
		outcome,
		program,
		root,
		print,
		printJson,
		outputs,
		warn,
		fail,
		asJson,
		settle,
		flushRecords,
		withQuestions,
		github,
		postingDeps,
		readDeps,
		pulls,
		ends,
		record,
		claimDependencies,
		located,
	};
}
