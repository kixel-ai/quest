// Git run on an explicit path. Quest may itself run from a Git hook or `git submodule foreach`, whose
// repository-local variables would otherwise point every such call at the repository that started it.
import { execFileSync, spawnSync } from "node:child_process";
import { collectPiped } from "./piped";
import { commandEnvironment, spawnPiped } from "./program";

let located: string[] | undefined;
/**
 * `env` without the repository-local variables a Git hook or `git submodule foreach` exports, such as
 * GIT_DIR, GIT_WORK_TREE and GIT_INDEX_FILE, which override discovery from a path. Git drops the same
 * ones when it enters another repository, and keeps `-c` config.
 */
export function discoveryEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	located ??= execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8" })
		.split("\n")
		.filter((name) => name && name !== "GIT_CONFIG_PARAMETERS" && name !== "GIT_CONFIG_COUNT");
	const result = { ...env };
	for (const name of located) delete result[name];
	return result;
}

/** A Git command that exited unsuccessfully, with what it printed. */
export class GitError extends Error {
	constructor(
		command: string,
		readonly status: number | null,
		readonly stdout: string,
		readonly stderr: string,
	) {
		super(`git ${command} failed${stderr.trim() ? `: ${stderr.trim()}` : ""}`);
	}
}

/**
 * A signal ended Git, as one sent to the whole process group or service does, so it answered nothing. Never read it as a
 * refusal. It is an `AbortError`, as any interrupted step's error is.
 */
export class GitInterrupted extends Error {
	override readonly name = "AbortError";
	constructor(command: string, signal: NodeJS.Signals | number) {
		super(`git ${command} ended by ${signal}`);
	}
}

/** How to run a Git command. */
export interface GitOptions {
	/** What to write to its standard input, which is closed otherwise. */
	input?: string;
	/** Variables set over the environment it would otherwise get. */
	env?: NodeJS.ProcessEnv;
	/** The whole environment to run in instead of {@link discoveryEnv}, such as a sandbox's; `trusted` ignores it. */
	base?: NodeJS.ProcessEnv;
	/**
	 * Run trusted work beside untrusted commits: nothing of the caller's environment but PATH's absolute directories, no
	 * system or global configuration, and never a hook.
	 */
	trusted?: boolean;
	/** Whether the repository's hooks may run; they do by default, unless `trusted`. */
	hooks?: boolean;
	/** Return the exit status and raw output instead of throwing on a failure; {@link GitInterrupted} still throws. */
	allowFailure?: boolean;
}

/** What a Git command run with `allowFailure` left. */
export interface GitResult {
	status: number | null;
	stdout: string;
	stderr: string;
}

/**
 * Whether Git failed to reach GitHub, or was failed by it, rather than being refused.
 */
export const unreachable = ({ stderr }: Pick<GitResult, "stderr">): boolean =>
	/Internal Server Error|returned error: (?:429|5\d\d)|HTTP (?:429|5\d\d)|Could not resolve host|Failed to connect|Couldn't connect|Connection (?:reset|refused|timed out|was reset)|Operation timed out|unexpected disconnect|early EOF|RPC failed|remote end hung up/i.test(
		stderr,
	);

/**
 * Git run in the repository at `root`, without prompting, returning its output without trailing newlines, or with
 * `allowFailure` its {@link GitResult}. A `config --get` lookup that matches nothing is empty rather than an error.
 */
export function git(root: string, args: string[], options: GitOptions & { allowFailure: true }): GitResult;
export function git(root: string, args: string[], options?: GitOptions & { allowFailure?: false }): string;
export function git(root: string, args: string[], options: GitOptions = {}): string | GitResult {
	const { input, allowFailure = false } = options;
	const command = invocation(root, args, options);
	const { error, signal, status, stdout, stderr } = spawnSync("git", command.args, {
		encoding: "utf8",
		env: command.env,
		input,
		maxBuffer: 1 << 30,
		stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
	});
	if (error) throw error;
	if (signal) throw new GitInterrupted(args[0]!, signal);
	if (allowFailure) return { status, stdout, stderr };
	if (status === 0) return stdout.replace(/\n+$/, "");
	if (status === 1 && args[0] === "config" && args.some((arg) => arg.startsWith("--get"))) return "";
	throw new GitError(args[0], status, stdout, stderr);
}

/**
 * {@link git} with `allowFailure`, without blocking the event loop, so several can run at once. It takes no input.
 */
export async function gitAsync(
	root: string,
	args: string[],
	options: Omit<GitOptions, "input" | "allowFailure"> & { signal?: AbortSignal; killGraceMs?: number } = {},
) {
	const { signal, killGraceMs } = options;
	if (signal?.aborted) throw new GitInterrupted(args[0]!, "SIGTERM");
	const command = invocation(root, args, options);
	const child = spawnPiped(["git", ...command.args], {
		env: command.env,
		stdin: "ignore",
		detached: !!signal && process.platform !== "win32",
	});
	const [status, stdout, stderr] = signal
		? await collectPiped(child, text, signal, killGraceMs)
		: await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
	if (signal?.aborted) throw new GitInterrupted(args[0]!, child.signalCode ?? "SIGTERM");
	if (child.signalCode !== null) throw new GitInterrupted(args[0]!, child.signalCode);
	return { status, stdout, stderr } satisfies GitResult;
}

async function text(chunks: AsyncIterable<Uint8Array>): Promise<string> {
	const decoder = new TextDecoder();
	let output = "";
	for await (const chunk of chunks) output += decoder.decode(chunk, { stream: true });
	return output + decoder.decode();
}

/** The arguments and environment that run Git as `options` say. */
function invocation(root: string, args: string[], { env, base, trusted = false, hooks = true }: GitOptions) {
	const hookless = trusted || !hooks ? ["-c", "core.hooksPath=/dev/null"] : [];
	return {
		args: ["-C", root, ...hookless, ...args],
		env: { ...(trusted ? trustedEnv() : (base ?? discoveryEnv())), GIT_TERMINAL_PROMPT: "0", ...env },
	};
}

/** Git's environment for trusted work: no system or global configuration. */
function trustedEnv(): NodeJS.ProcessEnv {
	return { ...commandEnvironment(), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
}
