// What every command shares: the output it writes and the program it registers on. Every run loads it and each
// command's module, so they import statically only what help and argument parsing need; an action imports the rest.

import { createInterface } from "node:readline";
import type { Infer, Schema } from "@kixel-ai/quest-protocol/schema";
import { Command, Option } from "commander";
import { description } from "../../package.json";
import type { Transport } from "../review/process";
import { version } from "../sys/version";
import { startFlush } from "../telemetry/start-flush";
import { argumentBoundary, nonEmpty } from "./arguments";
import type { errorOutput } from "./failure";
import type { Forge } from "./forge";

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

/** The most characters of one non-writer's post `quest pr view` prints; `--json` has the rest. */
export const NON_WRITER_POST_LIMIT = 10_000;

/** Help for an argument naming a PR. */
export const PR_ARGUMENT = "GitHub PR URL, or a PR number in origin's upstream";

/** Where each command's reference lives. */
export const DOCS = "https://github.com/kixel-ai/quest/blob/main/docs";

/** Help for the token a command that writes to GitHub uses. */
export const FORGE_WRITES = "Uses GH_TOKEN, GITHUB_TOKEN, or gh auth token. ";

/** The exit codes of a `quest pr` command that only reads. */
export const READ_EXITS = "Exits 0 when done, 2 for invalid arguments, and 1 for other failures.";

/** The exit codes of one that writes, which may be refused. */
export const WRITE_EXITS = "Exits 0 when done, 3 when refused, 2 for invalid arguments, and 1 for other failures.";

/** Help for the commands that take, land, and hand back a PR. */
export const OWNERSHIP =
	"One session works on a PR at a time, marked by its quest:active label. Inside an agent session these commands find " +
	"the hold it took by themselves; --token names one another session handed over, or yours outside an agent session. " +
	"A command refuses a PR another session holds, a merged or closed one, and a draft its starter still holds (no " +
	"## Waiting section). quest pr status shows the holder's token; releasing a stale hold is the user's choice.\n\n" +
	FORGE_WRITES +
	`${WRITE_EXITS}\n\n` +
	`${DOCS}/pull-requests/own.md`;

export const TOKEN = "Hold token, instead of the one this session took";

/** A read command's `--json`, loading the schema of what it prints, which `quest schema` prints. */
export class JsonOption<T> extends Option {
	constructor(
		readonly output: () => Schema<T> | Promise<Schema<T>>,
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
	/** What each invocation that prints JSON without a `--json` prints, by its words after `quest`, for `quest schema` to load. */
	const outputs = new Map<string, JsonOption<unknown>["output"]>();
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
	const postingDeps = { env: process.env, fetch: globalThis.fetch, now: Date.now };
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
	const fail = async (error: unknown, partial?: string): Promise<number> => {
		const { describeFailure, failureLines } = await import("./failure");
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

	let clients: Promise<Forge> | undefined;
	/** The clients this command line reads and writes GitHub with, loaded on first use. */
	const forge = (): Promise<Forge> =>
		(clients ??= import("./forge").then(({ createForge }) => createForge({ postingDeps, root, warn })));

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
		postingDeps,
		forge,
	};
}
