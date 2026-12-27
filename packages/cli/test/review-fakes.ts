// How the review tests run the fake Codex and Claude Code CLIs (review-clis.ts), and the fixture clone they run in.
import { test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stubEnv } from "@kixel-ai/quest-test-support/stubs";
import type { Output } from "../src/commands/cli";
import { main } from "../src/main";
import { REVIEWS } from "../src/review/models";
import { installed, run, type Transport } from "../src/review/process";
import { flushReviews } from "../src/review/queue";
import { review as reviewWith } from "../src/review/review";
import type { ReviewDependencies, ReviewOptions } from "../src/review/types";
import { programEnvironment } from "../src/sys/program";
import { configure, describedOutput, onTestEnd, tempDir, template } from "./fixture";
import { configureIngest } from "./kixel-fakes";
import { CLIS, FINDING } from "./review-clis";

export { FINDING };

/** The Kixel Quest every review run posts to, signed in by `setup`. */
export const KIXEL = "https://kixel.example";

/** The fake CLIs are shebang scripts found on a POSIX PATH, which Windows cannot run. */
export const fakes = test.skipIf(process.platform === "win32");

export const CODEX_LOGGED_OUT =
	"codex is not logged in to its default profile (CODEX_HOME is unset); run `codex login`";
export const CLAUDE_LOGGED_OUT =
	"claude is not logged in to its default profile (CLAUDE_CONFIG_DIR is unset); run `claude auth login`";

/** A fake CLI's end: its exit status, or the signal that ended it. */
class Ended {
	constructor(
		readonly code: number | null,
		readonly signal: NodeJS.Signals | null = null,
	) {}
}

/** Set up only the fakes, after the production environment has been filtered. */
const fakeEnvironment = (env: NodeJS.ProcessEnv) => ({
	...env,
	...Object.fromEntries(Object.entries(process.env).filter(([name]) => name.startsWith("FAKE_"))),
});

/**
 * Answers a review's command lines with the fake CLIs in this process, as `run` answers with a child's: the CLI is
 * found on PATH, given only PATH's absolute directories, and stopped by an abort or the line that settles its turn.
 */
export const inProcess: Transport = async (argv, cwd, env, stdin, { reader, signal } = {}) => {
	env = fakeEnvironment(env);
	signal?.throwIfAborted();
	const name = argv[0]!;
	installed(name, env);
	const hanging = Object.keys(env).filter((key) => key.startsWith("FAKE_HANG") && env[key] !== undefined);
	if (hanging.length > 0) throw new Error(`${hanging} synchronizes real processes; call spawned() in this test`);
	let abort!: () => void;
	const stopped = new Promise<never>((_, reject) => {
		abort = () => reject(signal!.reason);
	});
	stopped.catch(() => {});
	signal?.addEventListener("abort", abort, { once: true });
	let stderr = "";
	const end = (code: number | null, by?: NodeJS.Signals): never => {
		throw new Ended(code, by);
	};
	const program = async () => {
		// A real CLI starts only after its caller yields, so seats started together run together.
		await new Promise(setImmediate);
		signal?.throwIfAborted();
		await CLIS[name]!({
			argv: argv.slice(1),
			stdin,
			env: { ...programEnvironment(env) },
			cwd,
			out: (line) => {
				if (reader?.line(line) === "end") end(null, "SIGTERM");
			},
			err: (line) => {
				stderr += `${line}\n`;
			},
			exit: (code) => end(code),
			die: async (by) => end(null, by),
			hang: () => stopped,
		});
		return new Ended(0);
	};
	try {
		const { code, signal: by } = await Promise.race([program(), stopped]).catch((error: unknown) => {
			if (error instanceof Ended) return error;
			throw error;
		});
		signal?.throwIfAborted();
		return { code, signal: by, stderr, forwarded: false };
	} finally {
		signal?.removeEventListener("abort", abort);
	}
};

/** The fake CLI `name` as a script for Node or Bun. */
export function script(name: string): string {
	const entry = fileURLToPath(new URL("review-cli-main.ts", import.meta.url));
	const args = ["--target=node", "--format=cjs", "--define", `FAKE_CLI=${JSON.stringify(name)}`];
	return execFileSync(process.execPath, ["build", entry, ...args], { encoding: "utf8" });
}

/** The fake CLIs as executables, built once for a file's tests of real processes. */
const scripts = template((dir) => {
	for (const name of Object.keys(CLIS))
		writeFileSync(join(dir, name), `#!${process.execPath}\n${script(name)}`, { mode: 0o755 });
});

/** Run `s`'s fake CLIs as real child processes for the rest of the test, instead of {@link inProcess}. */
export function spawned(s: Setup): Setup {
	scripts(s.bin);
	spawns = true;
	onTestEnd(async () => {
		spawns = false;
	});
	return s;
}

/** Whether the running test spawns the fake CLIs. */
let spawns = false;

/** The transport for a review: the fakes in this process, unless the test spawns them or, as on Windows, its own. */
const transport = (): Transport =>
	process.platform === "win32" || spawns
		? (argv, cwd, env, stdin, options) => run(argv, cwd, fakeEnvironment(env), stdin, options)
		: inProcess;

/** Review with the fake CLIs, outside the command. */
export const review = (options: ReviewOptions, deps: Omit<ReviewDependencies, "transport">) =>
	reviewWith(options, { ...deps, transport: transport() });

/** Without Git's background maintenance, whose lock file comes and goes while a test lists files. */
export const git = (dir: string, ...args: string[]) =>
	execFileSync(
		"git",
		[
			...["-C", dir, "-c", "user.name=Fixture", "-c", "user.email=fixture@localhost"],
			...["-c", "maintenance.auto=false", ...args],
		],
		{ encoding: "utf8" },
	).trim();

export function write(dir: string, path: string, text: string) {
	mkdirSync(join(dir, path, ".."), { recursive: true });
	writeFileSync(join(dir, path), text);
}

export interface Setup {
	repo: string;
	bin: string;
	/** Every logged invocation of the fake Codex and Claude Code, less `probes`. */
	calls(): Call[];
	/** The fake Codex's sandbox checks, which run each time a review or readiness check prepares it. */
	probes(): Call[];
}

export interface Call {
	argv: string[];
	stdin: string;
	env: Record<string, string>;
	cwd: string;
	/** The instructions Claude read from its prompt file, or Codex from its developer instructions. */
	instructions?: string;
	/** The files of the directory a Claude Code turn was let read beside the checkout, as they stood. */
	readable?: Record<string, string> | undefined;
	/** The checkout's `src/lib.ts` as a Claude Code turn read it, if any. */
	lib?: string;
}

/** Credentials and routes the running session may hold, cleared so each test sets its own. */
const HOST_CREDENTIALS = [
	"ANTHROPIC_API_KEY",
	"ANTHROPIC_AUTH_TOKEN",
	"ANTHROPIC_AWS_API_KEY",
	"ANTHROPIC_BASE_URL",
	"ANTHROPIC_CUSTOM_HEADERS",
	"ANTHROPIC_FOUNDRY_API_KEY",
	"ANTHROPIC_FOUNDRY_AUTH_TOKEN",
	"CLAUDE_CODE_OAUTH_TOKEN",
	"CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST",
	...["BEDROCK", "VERTEX", "FOUNDRY", "MANTLE", "ANTHROPIC_AWS", "ANTHROPIC_GOOGLE_CLOUD"].map(
		(provider) => `CLAUDE_CODE_USE_${provider}`,
	),
	"CODEX_API_KEY",
	"CODEX_ACCESS_TOKEN",
	"CODEX_CA_CERTIFICATE",
];

/**
 * The non-agent tools quest and the tests run, found on the host's PATH once as the tests load, before any test
 * narrows it.
 */
const TOOLS = (
	process.platform === "win32"
		? []
		: ["git", process.platform === "darwin" ? "lockf" : "flock", "mkfifo", "cat", "true"]
).map((name) => {
	return [name, execFileSync("which", [name], { encoding: "utf8" }).trim()] as const;
});

const BASE_INSTRUCTIONS = "BASE-ROOT rule\n";

/**
 * What `setup` copies for each test: the fake CLIs in `bin`, and `repo`, a clone of `origin.git` without its remote,
 * whose URL is the copy's own path.
 */
const fixture = template((dir) => {
	const bin = join(dir, "bin");
	mkdirSync(bin);
	// Found on PATH as the real CLIs are, though only `spawned` makes them runnable.
	if (process.platform !== "win32")
		for (const name of Object.keys(CLIS))
			writeFileSync(join(bin, name), `#!/bin/sh\necho "${name}: call spawned() to run it" >&2\nexit 97\n`, {
				mode: 0o755,
			});
	const origin = join(dir, "origin.git");
	// Without Git's sample hooks, which every copy would carry.
	execFileSync("git", ["init", "-q", "--template=", "--bare", "-b", "main", origin]);
	// A push starts maintenance here whatever the pusher's config, and its lock file could vanish mid-copy.
	configure(origin, { "receive.autogc": "false" });
	const repo = join(dir, "repo");
	execFileSync("git", ["init", "-q", "--template=", "-b", "main", repo]);
	write(repo, "AGENTS.md", BASE_INSTRUCTIONS);
	write(repo, "src/AGENTS.md", "BASE-SRC rule\n");
	write(repo, "docs/AGENTS.md", "BASE-DOCS rule\n");
	write(repo, "REVIEW.md", "BASE-REVIEW rule\n");
	write(repo, "src/lib.ts", "export const x = 1;\n");
	write(repo, ".gitignore", ".tmp/\n");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "base");
	git(repo, "push", "-q", origin, "main");
	git(repo, "update-ref", "refs/remotes/origin/main", "main");
	git(repo, "checkout", "-qb", "feature");
	write(repo, "src/lib.ts", "export const x = 2;\n");
	git(repo, "commit", "-qam", "change");
});

/**
 * A clone whose origin's main holds instructions and review rules, checked out
 * on a branch that edits a file in `src/`.
 */
export function setup(
	host: "CLAUDECODE" | "CODEX_THREAD_ID" | null = "CLAUDECODE",
	instructions = BASE_INSTRUCTIONS,
): Setup {
	const dir = fixture();
	const bin = join(dir, "bin");
	const repo = join(dir, "repo");
	configure(repo, {
		"remote.origin.url": join(dir, "origin.git"),
		"remote.origin.fetch": "+refs/heads/*:refs/remotes/origin/*",
	});
	if (instructions !== BASE_INSTRUCTIONS) {
		git(repo, "checkout", "-q", "main");
		write(repo, "AGENTS.md", instructions);
		git(repo, "commit", "-qam", "instructions");
		git(repo, "push", "-q", "origin", "main");
		git(repo, "checkout", "-q", "feature");
		git(repo, "rebase", "-q", "main");
	}

	const log = join(dir, "calls");
	mkdirSync(log);
	stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
	stubEnv("FAKE_LOG", log);
	// A home of its own, so the host's CLI configs, such as Codex's default provider, never reach a review.
	stubEnv("HOME", dir);
	stubEnv("BUN_INSTALL", undefined);
	// The sandbox lists only existing caches. A child process could otherwise create one between review rounds.
	mkdirSync(process.env.XDG_CACHE_HOME!, { recursive: true });
	mkdirSync(join(dir, ".bun", "install", "cache"), { recursive: true });
	// The session's own profile would change the logged-out errors.
	const unset = [
		...HOST_CREDENTIALS,
		"CLAUDECODE",
		"CODEX_THREAD_ID",
		"CLAUDE_CONFIG_DIR",
		"CODEX_HOME",
		"OPENAI_BASE_URL",
	];
	for (const name of [
		...unset,
		"FAKE_LOGGED_OUT",
		"FAKE_REJECTED",
		"FAKE_LIMITED",
		"FAKE_FAILS",
		"FAKE_HANG",
		"FAKE_HANG_CLAUDE",
		"FAKE_HANG_CODEX",
		"FAKE_HANG_READY",
		"FAKE_CONFIG_WARNING",
		"FAKE_DISPOSITION",
		"FAKE_NO_RESULT_ONCE",
	]) {
		stubEnv(name, undefined);
	}
	const config = join(dir, "config");
	stubEnv("XDG_CONFIG_HOME", config);
	stubEnv("XDG_STATE_HOME", config);
	configureIngest({ XDG_CONFIG_HOME: config }, KIXEL);
	if (host === "CLAUDECODE") stubEnv("CLAUDECODE", "1");
	if (host === "CODEX_THREAD_ID") stubEnv("CODEX_THREAD_ID", "parent");
	// Only whole calls: a fake's unfinished write stays a .tmp file.
	const read = (): Call[] =>
		readdirSync(log)
			.filter((name) => name.endsWith(".json"))
			.sort()
			.map((name) => JSON.parse(readFileSync(join(log, name), "utf8")));
	const probe = (call: Call) => call.argv[0] === "sandbox";
	return {
		repo,
		bin,
		calls: () => read().filter((call) => !probe(call)),
		probes: () => read().filter(probe),
	};
}

/** Put only the non-agent tools and the named fake CLIs on `PATH`, so no other agent CLI is found. */
export function only(s: Setup, ...names: string[]): void {
	const dir = tempDir();
	for (const [name, path] of TOOLS) symlinkSync(path, join(dir, name));
	for (const name of names) symlinkSync(join(s.bin, name), join(dir, name));
	stubEnv("PATH", dir);
}

/** Delete a fake CLI and leave only the others and the non-agent tools on `PATH`, so no installed one answers for it. */
export function without(s: Setup, name: string): void {
	rmSync(join(s.bin, name));
	only(s, ...readdirSync(s.bin));
}

/** The effort a Codex or Claude Code turn runs at, or null for a status check. */
export function effortOf(call: Call): string | null {
	const flag = call.argv.indexOf("--effort");
	if (flag >= 0) return call.argv[flag + 1]!;
	const setting = call.argv.find((arg) => arg.startsWith("model_reasoning_effort="));
	return setting ? JSON.parse(setting.slice("model_reasoning_effort=".length)) : null;
}

/** The review turns at `effort` (optionally for one harness). */
export const at = (calls: Call[], effort: string, harness?: "codex" | "claude") =>
	calls.filter(
		(call) => effortOf(call) === effort && (!harness || (call.argv[0] === "exec") === (harness === "codex")),
	);

/** The turns given the change to review, one per round, optionally for one harness. */
export const reviewed = (calls: Call[], harness?: "codex" | "claude") =>
	calls.filter(
		(call) =>
			call.stdin.includes("The change under review is") &&
			(!harness || (call.argv[0] === "exec") === (harness === "codex")),
	);

export const quest = async (...args: string[]) => {
	const result = await questFrom(undefined, ...args);
	if (
		args.includes("review") &&
		process.env.XDG_STATE_HOME &&
		process.env.XDG_STATE_HOME === process.env.XDG_CONFIG_HOME
	)
		await flushReviews({ env: process.env, fetch, now: Date.now });
	return result;
};

/** Run the CLI as the quest executing from `entry`, as `bin.ts` reports it. */
export async function questFrom(
	entry: string[] | undefined,
	...args: string[]
): Promise<{ code: number; stdout: string; stderr: string }> {
	let stdout = "";
	let stderr = "";
	const out: Output = {
		stdout: (text) => {
			stdout += text;
		},
		stderr: (text) => {
			stderr += text;
		},
		entry,
		transport: transport(),
	};
	const code = await main(args, out);
	await describedOutput(args, stdout);
	return { code, stdout, stderr };
}

/** The exit code of a run that finished but GitHub does not attest, as in a repository with no PR. */
export const UNRECORDED = 1;

/** Accept `repo`'s open findings, or those of the PR `args` names, on the user's own pick. */
export const accept = (repo: string, reason: string, ...args: string[]) =>
	quest("--root", repo, "review", "accept", ...args, "--reason", reason, "--user-asked");

/** Seat two reviewers at every size, as a host's models.json may and every contributor's PR does. */
export function seatTwo(): void {
	const reviews = Object.fromEntries(Object.entries(REVIEWS).map(([size, ladder]) => [size, { ...ladder, seats: 2 }]));
	const path = join(tempDir(), "models.json");
	writeFileSync(path, JSON.stringify({ reviews }));
	stubEnv("QUEST_MODELS_FILE", path);
}
