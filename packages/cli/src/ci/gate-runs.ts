// What each gated command recently used, kept per command and working context in this user's cache: how long it ran,
// how many CPUs it kept busy, and its peak working set. The gate charges a command the most its recent runs used
// against the host's CPU budget and available memory (see `charge`), and lets a short and light one skip CPU pressure
// (see `quick`) and, once proven, backfill (see `light`).
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { DEFAULT_TIMEOUT } from "./gate-lifetime";

/** How many of a command's latest runs it keeps and charges by; it is light only once it has this many. */
export const RECENT_RUNS = 8;

/**
 * How many recorded runs, all light-shaped, make a command quick. On two 64-CPU hosts the next run after 3 or more was
 * light-shaped 121 of 123 times, and both misses were slight (1.03 CPUs, 15 s); after 2, one of 6 misses was heavy
 * (https://github.com/kixel-ai/quest/issues/2408).
 */
export const QUICK_RUNS = 3;

/** How long a recorded run counts; a command run less often than this is charged as cold again. */
export const RUN_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** The longest a light command's recent runs took, from admission to exit. */
export const LIGHT_MS = 10_000;

/** The most CPUs a light command's recent runs kept busy on average. */
export const LIGHT_CPU = 1;

/** The largest peak working set of a light command's recent runs. */
export const LIGHT_MEMORY = 512 * 2 ** 20;

/** What a command holds while it runs: CPUs kept busy on average, and peak working-set bytes. */
export interface Charge {
	cpu: number;
	memory: number;
}

/** The longest deadline a command's recent successes can earn it without `--timeout`. */
export const MAX_DEFAULT_TIMEOUT = 4 * 60 * 60_000;

/** One finished run: how long it took in milliseconds, what it held, and whether it succeeded uncancelled. */
export interface Usage extends Charge {
	ms: number;
	ok: boolean;
}

interface Run extends Usage {
	at: number;
}

/**
 * Where the runs live: `$XDG_CACHE_HOME/quest/gate/runs/<hostname>`, else under `~/.cache`, per host as the ledger is,
 * since a home directory may be shared between machines whose commands use what each host gives them.
 */
export function runsDirectory(env: NodeJS.ProcessEnv = process.env, host = hostname()): string {
	return join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "quest", "gate", "runs", host);
}

/**
 * The repository a directory belongs to, as its main checkout's path, joined with the directory's path inside it, so
 * every worktree of one repository shares its commands' runs; the directory itself outside any repository.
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

const measure = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0;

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
		!value.every(
			(run: Partial<Run>) =>
				Number.isFinite(run?.at) &&
				measure(run?.ms) &&
				measure(run?.cpu) &&
				measure(run?.memory) &&
				(run?.ok === undefined || typeof run.ok === "boolean"),
		)
	)
		return [];
	// A run recorded before outcomes were kept still charges its use, but proves no success.
	return (value as Run[])
		.filter((run) => run.at > now - RUN_AGE_MS && run.at <= now)
		.map((run) => ({ ...run, ok: run.ok ?? false }));
}

/** One user's recorded command runs. */
export interface Runs {
	/** What each of `work`'s recent runs used, oldest first. */
	read(work: Work): Usage[];
	/** Record a run of `work`, keeping only the latest RECENT_RUNS. */
	record(work: Work, usage: Usage): void;
}

/** The runs kept in `directory`, aged by `now`. */
export function fileRuns(directory = runsDirectory(), now = Date.now): Runs {
	return {
		read(work) {
			return readRuns(runFile(directory, work), now()).map(({ ms, cpu, memory, ok }) => ({
				ms,
				cpu,
				memory,
				ok,
			}));
		},
		record(work, { ms, cpu, memory, ok }) {
			const file = runFile(directory, work);
			const at = now();
			const runs = [...readRuns(file, at), { at, ms, cpu, memory, ok }].slice(-RECENT_RUNS);
			mkdirSync(directory, { recursive: true });
			const draft = `${file}.${randomUUID()}.tmp`;
			writeFileSync(draft, JSON.stringify(runs));
			// Concurrent runs each replace the file whole, so a lost run only shortens the history.
			renameSync(draft, file);
		},
	};
}

/** The most `runs` used of each resource, or `cold` for a command with none recorded. */
export function charge(runs: Usage[], cold: Charge): Charge {
	if (runs.length === 0) return cold;
	return {
		cpu: Math.max(...runs.map(({ cpu }) => cpu)),
		memory: Math.max(...runs.map(({ memory }) => memory)),
	};
}

/** Whether `runs` are at least `count`, each light-shaped: under LIGHT_MS, at most LIGHT_CPU, and at most LIGHT_MEMORY. */
const lightShaped = (runs: Usage[], count: number) =>
	runs.length >= count &&
	runs.every(({ ms, cpu, memory }) => ms < LIGHT_MS && cpu <= LIGHT_CPU && memory <= LIGHT_MEMORY);

/** Whether RECENT_RUNS light-shaped `runs` prove a command light enough to backfill, where a wrong guess delays the head. */
export const light = (runs: Usage[]): boolean => lightShaped(runs, RECENT_RUNS);

/** Whether QUICK_RUNS light-shaped `runs` make a command quick enough to skip CPU pressure, where a wrong guess costs little. */
export const quick = (runs: Usage[]): boolean => lightShaped(runs, QUICK_RUNS);

/**
 * The deadline a command gets without `--timeout`: twice its longest recent success, at least DEFAULT_TIMEOUT and at
 * most MAX_DEFAULT_TIMEOUT. Failures and cancellations never lengthen it, so a hung run cannot teach a longer one.
 */
export function deadline(runs: Usage[]): number {
	const longest = Math.max(0, ...runs.filter(({ ok }) => ok).map(({ ms }) => ms));
	return Math.max(DEFAULT_TIMEOUT, Math.min(MAX_DEFAULT_TIMEOUT, Math.ceil(2 * longest)));
}
