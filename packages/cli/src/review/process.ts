// Running a reviewer's CLI as a child process, in the checkout or a private workspace.

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { nativeRealpath } from "../sys/path";
import { directProgram, programEnvironment, requireProgram, signalProcess, spawnPiped } from "../sys/program";
import { privateDirectory } from "../sys/state-io";
import { ReviewerUnavailableError, ReviewRefusal } from "./errors";
import {
	agentDirectory,
	boundedLines,
	LINE_LIMIT,
	linuxReviewDirectory,
	type ReviewHarness,
	reviewDirectoryOverride,
} from "./harness";
import type { Reader } from "./harnesses/types";
import { digest } from "./values";

export function reviewDirectory(env: NodeJS.ProcessEnv): string {
	return nativeRealpath(privateDirectory(reviewDirectoryOverride(env) ?? linuxReviewDirectory ?? agentDirectory(env)));
}

/** A stable, per-seat directory outside the Git store, whose private Quest state stays hidden in the sandbox. */
export function diffDirectory(env: NodeJS.ProcessEnv, seat: string): string {
	return join(reviewDirectory(env), `diff-${digest(seat)}`);
}

/**
 * A new private directory holding `files`, for `harness`'s CLI to run in: under the user's review directory, which no
 * other user can write, and outside any repository, whose agent configuration a CLI run there would load.
 */
export function workspace(files: Record<string, string>, env: NodeJS.ProcessEnv, harness?: ReviewHarness): string {
	const dir = mkdtempSync(join(reviewDirectory(env), "review-"));
	try {
		for (let up = dir; up !== dirname(up); up = dirname(up))
			if (existsSync(join(up, ".git"))) {
				const message =
					`the reviewer's workspace ${dir} lies in the repository at ${up}, whose agent configuration the ` +
					"reviewer would load";
				if (!harness) throw new ReviewRefusal(message);
				throw new ReviewerUnavailableError(harness, "not supported", message);
			}
		for (const [path, content] of Object.entries(files)) {
			mkdirSync(dirname(join(dir, path)), { recursive: true, mode: 0o700 });
			writeFileSync(join(dir, path), content, { mode: 0o600 });
		}
	} catch (error) {
		rmSync(dir, { recursive: true, force: true });
		throw error;
	}
	return dir;
}

/** The longest output tail kept for an error message. */
const TAIL = 16 * 1024;

/** The longest stderr start kept beside its tail, since a CLI often names its cause before a long trace. */
const START = 4 * 1024;

/** Where `harness`'s CLI is on PATH, else the error that it is not installed, which passes the round on. */
export function installed(harness: string, env: NodeJS.ProcessEnv): string {
	try {
		return requireProgram(harness, env);
	} catch (error) {
		throw new ReviewerUnavailableError(harness as ReviewHarness, "not installed", (error as Error).message);
	}
}

/** Resolve the reviewer and the environment for all its invocations, including status checks. */
function reviewerCommand(harness: string, args: string[], env: NodeJS.ProcessEnv) {
	const program = installed(harness, env);
	try {
		return directProgram(program, args, programEnvironment(env));
	} catch (error) {
		throw new ReviewerUnavailableError(harness as ReviewHarness, "not supported", (error as Error).message);
	}
}

/**
 * Run one turn in `cwd`, forwarding termination signals so the reviewer never
 * outlives the command. The CLI is found on PATH's absolute directories, never
 * in the checkout under review, and the CLI's own commands keep only those too.
 * `argv[0]` is a harness's CLI, named as the harness is.
 */
export async function run(
	argv: string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
	stdin: string,
	{ reader, signal }: { reader?: Reader; signal?: AbortSignal } = {},
): Promise<{ code: number | null; signal: NodeJS.Signals | number | null; stderr: string; forwarded: boolean }> {
	signal?.throwIfAborted();
	const command = reviewerCommand(argv[0]!, argv.slice(1), env);
	const windows = process.platform === "win32";
	// A CLI that cannot start passes its seat on: not installed, or handed more arguments than the system takes,
	// which Bun reports as one or the other depending on the platform.
	let child: ReturnType<typeof spawnPiped<Blob>>;
	try {
		// Bun's exit promise, since a fast CLI can exit inside node:child_process.spawn() before a close listener is
		// attached, leaving the turn waiting forever. On Unix the CLI leads its own process group, so stopping it also
		// stops what it started; Windows stops the tree with taskkill instead.
		child = spawnPiped([command.file, ...command.args], {
			cwd,
			env: command.env,
			stdin: new Blob([stdin]),
			detached: !windows,
		});
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") {
			throw new ReviewerUnavailableError(argv[0] as ReviewHarness, "not installed", `${argv[0]} is not installed`);
		}
		if (code === "E2BIG" || code === "ENAMETOOLONG") {
			throw new ReviewerUnavailableError(
				argv[0] as ReviewHarness,
				"not supported",
				`${argv[0]}'s command line is longer than this system takes`,
			);
		}
		throw error;
	}
	let terminated = false;
	let forwarded = false;
	// A CLI that cannot be stopped fails the turn at once rather than when it next exits on its own.
	let failed!: (error: unknown) => void;
	const unstoppable = new Promise<never>((_, reject) => (failed = reject));
	const forward = (name: NodeJS.Signals, external = false) => {
		forwarded ||= external;
		if (!windows) {
			try {
				process.kill(-child.pid, name);
			} catch {
				// The group already exited.
			}
		} else if (child.exitCode === null && !terminated) {
			try {
				signalProcess(child.pid, name, env);
				terminated = true;
			} catch (error) {
				failed(error);
			}
		}
	};
	const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
	const handlers = signals.map((name) => [name, () => forward(name, true)] as const);
	for (const [name, handler] of handlers) process.on(name, handler);
	const stdout = child.stdout.getReader();
	const stderrReader = child.stderr.getReader();
	// An abort, or a line that settles the turn, stops the CLI, killing it after a grace period, and the turn ends
	// once it has exited. A process that left the group, or outlived the kill, can still hold a pipe open, so the
	// pipes are closed then too rather than read until it exits.
	let killing: ReturnType<typeof setTimeout> | undefined;
	const stop = () => {
		if (killing !== undefined) return;
		forward("SIGTERM");
		killing = setTimeout(() => {
			if (!windows) forward("SIGKILL");
			void stdout.cancel().catch(() => {});
			void stderrReader.cancel().catch(() => {});
		}, ABORT_GRACE_MS);
	};
	signal?.addEventListener("abort", stop, { once: true });
	try {
		const lines = boundedLines(LINE_LIMIT, (line) => {
			if (reader?.line(line) === "end") stop();
		});
		let start = "";
		let tail = "";
		let cut = false;
		const finished = Promise.all([
			child.exited,
			decode(stdout, (chunk) => lines.data(chunk)).then(() => lines.end()),
			decode(stderrReader, (chunk) => {
				const room = START - start.length;
				start += chunk.slice(0, room);
				const rest = tail + chunk.slice(room);
				cut ||= rest.length > TAIL;
				tail = rest.slice(-TAIL);
			}),
		]);
		await Promise.race([finished, unstoppable]);
		signal?.throwIfAborted();
		// The code is null when a signal ended the CLI.
		const stderr = cut ? `${start}\n…\n${tail}` : start + tail;
		return { code: child.exitCode, signal: child.signalCode, stderr, forwarded };
	} finally {
		for (const [name, handler] of handlers) process.off(name, handler);
		signal?.removeEventListener("abort", stop);
		clearTimeout(killing);
	}
}

/** How a review runs each of its CLIs' command lines: {@link run}, unless a test answers in its place. */
export type Transport = typeof run;

/** What `argv` prints to either stream, given no input, run by `transport` as a turn is. */
export async function printed(
	transport: Transport,
	argv: string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
	signal?: AbortSignal,
) {
	let stdout = "";
	const reader: Reader = {
		line: (line) => {
			stdout = `${stdout}${line}\n`.slice(-TAIL);
		},
		reply: () => ({}),
	};
	const { stderr } = await transport(argv, cwd, env, "", { reader, signal });
	return `${stdout}${stderr}`;
}

/** How a CLI ended, for an error message: its exit status, or the signal that killed it. */
export function ended({ code, signal }: { code: number | null; signal: NodeJS.Signals | number | null }): string {
	return signal !== null || code === null ? `terminated by signal ${signal ?? "unknown"}` : `exit status ${code}`;
}

/** Read `stream` as UTF-8 text, a chunk at a time, until it ends or is cancelled. */
async function decode(
	stream: { read(): Promise<{ done: boolean; value?: Uint8Array }> },
	read: (chunk: string) => void,
) {
	const decoder = new TextDecoder();
	for (;;) {
		const { done, value } = await stream.read();
		if (done) break;
		read(decoder.decode(value, { stream: true }));
	}
	read(decoder.decode());
}

/** How long an aborted reviewer CLI has to exit before it is killed. */
export const ABORT_GRACE_MS = 10_000;
