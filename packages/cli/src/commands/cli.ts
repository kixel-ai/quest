// What every command shares: the output it writes, the program it registers on, and the clients it reads GitHub with.

import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { InputError, type PullRequest, Refusal, type Repository } from "@kixel-ai/quest-core/forge";
import {
	type GitHubDependencies,
	type GitHubReadDependencies,
	GitHubReader,
	reading,
} from "@kixel-ai/quest-github/client";
import type { Schema } from "@kixel-ai/quest-protocol/schema";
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
import { nonEmpty } from "./arguments";

/** Where the command writes; the process streams, or a buffer under test. */
export interface Output {
	stdout(text: string): void;
	stderr(text: string): void;
	/** The files the running quest executes from, so `review` and `merge` can tell a PR's own build; none under test. */
	entry?: string[];
	/** Answers for the reviewers' CLIs under test; child processes run them otherwise. */
	transport?: Transport;
}

/** A failure the user caused rather than the command, reported as a usage error. */
export class UsageError extends Error {}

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
		initial: ReadCredential,
		quota: GitHubDependencies["quota"] = "fail",
		signal?: AbortSignal,
	): GitHubReadDependencies => {
		let current: ReadCredential = initial;
		let rejected: string | undefined;
		// A request may fail after a later one moved to another token, so each token keeps its source.
		const sources = new Map([[initial.token, initial.source]]);
		const readToken = async () => {
			const refreshed = await readTokens.resolve(repository);
			if (refreshed !== null) {
				if (refreshed.viewer !== undefined) knownViewer = refreshed.viewer;
				current = refreshed;
				sources.set(current.token, current.source);
				return current.token;
			}
			// Keep an unexpired App token during a brief outage; once rejected or near expiry, use the personal token.
			if (
				current.token !== rejected &&
				(current.expiresAt === undefined || Date.now() < Date.parse(current.expiresAt) - 60_000)
			)
				return current.token;
			return github(quota).token;
		};
		const invalidateToken = (token: string) => {
			// The personal token has no cached copy to evict.
			if (!sources.has(token)) return;
			rejected = token;
			readTokens.invalidate(repository, token);
		};
		return cancellable(
			{
				...gitHubReadDependencies(readToken, warn, quota, {
					isolation,
					cacheIdentity: initial.cacheIdentity,
					credentialSource: (token) => sources.get(token) ?? shared?.credentialSource,
					// A token the user set explicitly fails by name rather than giving way to another.
					...(initial.source !== "direct_read_token" && { invalidateToken }),
				}),
				baseMergeReaches: mergesRead(readToken),
				holdEnds: ends,
				viewer: async () => initial.viewer ?? personalViewer(quota, signal),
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
		if (repository === undefined || credential === null) return reading(personal(quota, signal));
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
		.exitOverride();
	const root = () => program.opts<{ root: string }>().root;

	/** A claim command's outcome: 0 when done, 3 when refused, and 1 for any other failure. */
	// biome-ignore lint/suspicious/noConfusingVoidType: callers may pass a callback that returns nothing
	const settle = <T>(work: Promise<T>, done: (result: T) => number | void | Promise<number | void>) => {
		outcome.pending = work.then(
			async (result) => (await done(result)) ?? 0,
			(error: unknown) => {
				warn(error instanceof Error ? error.message : String(error));
				return error instanceof Refusal ? 3 : error instanceof InputError ? 2 : 1;
			},
		);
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
