// How long each gated command recently ran, kept per command and working context in this user's cache, so a command
// whose recent runs were all short starts without waiting for a slot (see `light`).
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

/** How many of a command's latest runs it keeps; it is light only while every one of them was. */
export const RECENT_RUNS = 8;

/** How long a recorded run counts; a command run less often than this waits for a slot again. */
export const RUN_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** The longest a light command's recent runs took, from start to exit. */
export const LIGHT_MS = 10_000;

interface Run {
	at: number;
	ms: number;
}

/** Where the run times live: `$XDG_CACHE_HOME/quest/gate/runs`, else `~/.cache/quest/gate/runs`. */
export function runsDirectory(env: NodeJS.ProcessEnv = process.env): string {
	return join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "quest", "gate", "runs");
}

/**
 * The repository a directory belongs to, as its main checkout's path, joined with the directory's path inside it, so
 * every worktree of one repository shares its commands' run times; the directory itself outside any repository.
 */
export function workContext(cwd: string): string {
	for (let dir = resolve(cwd); ; dir = dirname(dir)) {
		const git = join(dir, ".git");
		let file: boolean | undefined;
		try {
			file = statSync(git).isFile();
		} catch (error) {
			if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
		}
		if (file !== undefined) {
			// A linked worktree's `.git` file names `<main>/.git/worktrees/<name>`.
			const gitdir = file ? /^gitdir: (.+)$/m.exec(readFileSync(git, "utf8"))?.[1]?.trim() : undefined;
			const main = gitdir && /^(.*)[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/.exec(resolve(dir, gitdir))?.[1];
			return join(main || dir, relative(dir, resolve(cwd)));
		}
		if (dirname(dir) === dir) return resolve(cwd);
	}
}

/** One kind of gated work: a command, where it runs, and the workspace units `quest test` selected for it, if any. */
export interface Work {
	command: string[];
	cwd: string;
	/** `QUEST_UNITS`, which narrows a workspace task's command without changing its arguments. */
	units: string | undefined;
}

/** The file holding the runs of `work`. */
function runFile(directory: string, work: Work): string {
	const key = JSON.stringify([workContext(work.cwd), work.command, work.units ?? null]);
	return join(directory, `${createHash("sha256").update(key).digest("hex").slice(0, 32)}.json`);
}

/** The runs in `file` recorded since `now - RUN_AGE_MS`, or none where it is missing or malformed. */
function readRuns(file: string, now: number): Run[] {
	let value: unknown;
	try {
		value = JSON.parse(readFileSync(file, "utf8"));
	} catch (error) {
		if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	if (
		!Array.isArray(value) ||
		!value.every((run: Partial<Run>) => Number.isFinite(run?.at) && Number.isFinite(run?.ms) && run!.ms! >= 0)
	)
		return [];
	return (value as Run[]).filter((run) => run.at > now - RUN_AGE_MS && run.at <= now);
}

/** One user's recorded command run times. */
export interface Runs {
	/** The longest of `work`'s recent runs in milliseconds, or undefined when none is recorded. */
	read(work: Work): number | undefined;
	/** Record a run of `work` that took `ms`, keeping only the latest RECENT_RUNS. */
	record(work: Work, ms: number): void;
}

/** The run times kept in `directory`, aged by `now`. */
export function fileRuns(directory = runsDirectory(), now = Date.now): Runs {
	return {
		read(work) {
			const runs = readRuns(runFile(directory, work), now());
			return runs.length === 0 ? undefined : Math.max(...runs.map((run) => run.ms));
		},
		record(work, ms) {
			const file = runFile(directory, work);
			const at = now();
			const runs = [...readRuns(file, at), { at, ms }].slice(-RECENT_RUNS);
			mkdirSync(directory, { recursive: true });
			const draft = `${file}.${randomUUID()}.tmp`;
			writeFileSync(draft, JSON.stringify(runs));
			// Concurrent runs each replace the file whole, so a lost run only shortens the history.
			renameSync(draft, file);
		},
	};
}

/** Whether a command whose recent runs took at most `longest` is light: known, and every recent run under LIGHT_MS. */
export function light(longest: number | undefined): boolean {
	return longest !== undefined && longest < LIGHT_MS;
}
