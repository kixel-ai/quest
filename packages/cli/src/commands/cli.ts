// What every command shares: the output it writes, the program it registers on, and the clients it reads GitHub with.

import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { type Forge, InputError, type PullRequest, Refusal, type Repository } from "@kixel-ai/quest-core";
import { type GitHubDependencies, GitHubReader, reading } from "@kixel-ai/quest-github/client";
import { GitHubForge } from "@kixel-ai/quest-github/forge";
import { Command, Option } from "commander";
import { description } from "../../package.json";
import type { ClaimDependencies } from "../pr/claims";
import { gitHubDependencies, gitHubReadDependencies, pullRequest } from "../pr/github";
import { holdEnds, recordHold, type TakenHold } from "../pr/hold-owners";
import { landingCheck } from "../pr/landed";
import { localHistory } from "../pr/local-history";
import { type ReadCredential, readTokenResolver } from "../pr/read-token";
import { GitHubWrites } from "../pr/writes";
import { type Terminal, Theme } from "../sys/theme";
import { version } from "../sys/version";
import { startFlush } from "../telemetry/flush";
import { nonEmpty } from "./arguments";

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
export class UsageError extends Error {}

/** Help for an argument naming a PR. */
export const PR_ARGUMENT = "GitHub PR URL, or a PR number in origin";

/** Where each command's reference lives. */
export const DOCS = "https://github.com/kixel-ai/quest/blob/main/docs";

/** Help for the token a command that writes to GitHub uses. */
export const FORGE_WRITES = "Uses GH_TOKEN, GITHUB_TOKEN, or gh auth token. ";

/** The exit code a command leaves: `pending`'s once it settles, else `code`. */
interface Outcome {
	pending?: Promise<number>;
	code: number;
}

/** The context each command registers with. */
export type Cli = ReturnType<typeof createCli>;

/** The program `argv` runs on, with no command registered yet, writing to `out`. */
export function createCli(argv: string[], out: Output) {
	const outcome: Outcome = { code: 0 };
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
	const isolation = new Map<string, boolean>();
	let shared: GitHubDependencies | undefined;
	const github = (quota: GitHubDependencies["quota"] = "fail") => {
		shared ??= gitHubDependencies(warn, "fail", isolation);
		return { ...shared, quota };
	};
	const postingDeps = { env: process.env, fetch: globalThis.fetch, now: Date.now };
	const resolveReadToken = readTokenResolver({ ...postingDeps, warn });
	let knownViewer: string | undefined;
	let personalViewerPromise: Promise<string> | undefined;
	const personalViewer = (quota: GitHubDependencies["quota"] = "fail", signal?: AbortSignal) => {
		if (knownViewer !== undefined) return Promise.resolve(knownViewer);
		if (quota === "fail" && signal === undefined && personalViewerPromise !== undefined) return personalViewerPromise;
		const read = personalForge(quota, signal)
			.viewer()
			.then((login) => {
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
	const personalForge = (quota?: GitHubDependencies["quota"], signal?: AbortSignal) =>
		new GitHubForge(
			reading({ ...cancellable(github(quota), signal), localHistory: localHistory(root()), holdEnds: ends }),
		);
	const sameRepo = (a: Repository, b: Repository) =>
		a.owner.toLowerCase() === b.owner.toLowerCase() && a.repo.toLowerCase() === b.repo.toLowerCase();
	const readDeps = (
		repository: Repository,
		initial: ReadCredential,
		quota: GitHubDependencies["quota"] = "fail",
		signal?: AbortSignal,
	) => {
		let current = {
			token: initial.token,
			expiresAt: initial.expiresAt ? Date.parse(initial.expiresAt) : undefined,
		};
		const readToken = async () => {
			const refreshed = await resolveReadToken(repository);
			if (refreshed !== null) {
				if (refreshed.viewer !== undefined) knownViewer = refreshed.viewer;
				current = {
					token: refreshed.token,
					expiresAt: refreshed.expiresAt ? Date.parse(refreshed.expiresAt) : undefined,
				};
				return current.token;
			}
			// Keep an unexpired App token during a brief outage; once near or past expiry, fall back to the personal token.
			if (current.expiresAt === undefined || Date.now() < current.expiresAt - 60_000) return current.token;
			return github(quota).token;
		};
		return cancellable(
			{
				...gitHubReadDependencies(readToken, warn, quota, {
					isolation,
					cacheIdentity: initial.cacheIdentity,
				}),
				localHistory: localHistory(root()),
				holdEnds: ends,
			},
			signal,
		);
	};
	const forge = async (
		repository?: Repository,
		quota?: GitHubDependencies["quota"],
		signal?: AbortSignal,
	): Promise<Forge> => {
		if (repository !== undefined) {
			const credential = await resolveReadToken(repository);
			if (credential !== null) {
				if (credential.viewer !== undefined) knownViewer = credential.viewer;
				const scoped = new GitHubForge(
					readDeps(repository, credential, quota, signal),
					credential.viewer ?? (() => personalViewer(quota, signal)),
				);
				return {
					name: scoped.name,
					viewer: () => scoped.viewer(),
					status: (pull) => scoped.status(pull),
					statuses: (pulls) => scoped.statuses(pulls),
					pulls: (repo) => scoped.pulls(repo),
					files: (repo) => scoped.files(repo),
					held: (sources, branches) =>
						sources.fork !== undefined && !sameRepo(sources.fork.repository, repository)
							? personalForge(quota, signal).held(sources, branches)
							: scoped.held(sources, branches),
					watch: (pull, options) => scoped.watch(pull, options),
					watchLanding: (pulls, options) => scoped.watchLanding(pulls, options),
					view: (pull) => scoped.view(pull),
				};
			}
		}
		return personalForge(quota, signal);
	};
	const reader = async (
		repository: Repository,
		quota: GitHubDependencies["quota"] = "fail",
		signal?: AbortSignal,
	): Promise<GitHubReader> => {
		const credential = await resolveReadToken(repository);
		if (credential !== null) {
			if (credential.viewer !== undefined) knownViewer = credential.viewer;
			return new GitHubReader(readDeps(repository, credential, quota, signal));
		}
		return new GitHubReader(reading(cancellable(github(quota), signal)));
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
		github: () => cancellable(github(), signal),
		forge: (repository) => forge(repository, "fail", signal),
		reader: (repository) => reader(repository, "fail", signal),
		warn,
	});
	/** The PR `value` names, with the GitHub forge taking its writes. */
	const located = (value: string): { pull: PullRequest; writes: GitHubWrites } => ({
		pull: pullRequest(value, root()),
		writes: new GitHubWrites({ ...github(), localHistory: localHistory(root()) }, landingCheck(root())),
	});
	const theme = out.terminal ? new Theme(out.terminal) : null;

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
		warn,
		theme,
		settle,
		flushRecords,
		withQuestions,
		github,
		postingDeps,
		forge,
		ends,
		record,
		claimDependencies,
		located,
	};
}
