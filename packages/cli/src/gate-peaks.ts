// The memory each gated command recently peaked at, kept per command and working context in this user's cache, so
// the gate reserves what a command measured rather than a whole build's memory (see `reservation`).
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

/** How many of a command's latest peaks it keeps; it reserves from the largest. */
export const PEAK_RUNS = 8;

/** How long a recorded peak counts; a command run less often than this starts cold again. */
export const PEAK_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** The least a measured command reserves, which absorbs a peak between the kernel's samples of a short run. */
export const PEAK_FLOOR = 256 * 2 ** 20;

/** How much a measured peak is scaled by before it is reserved, for a run that holds a little more than the last ones. */
export const PEAK_HEADROOM = 1.25;

interface Peak {
	at: number;
	bytes: number;
}

/** Where the peaks live: `$XDG_CACHE_HOME/quest/gate/peaks`, else `~/.cache/quest/gate/peaks`. */
export function peaksDirectory(env: NodeJS.ProcessEnv = process.env): string {
	return join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "quest", "gate", "peaks");
}

/**
 * The repository a directory belongs to, as its main checkout's path, joined with the directory's path inside it, so
 * every worktree of one repository shares its commands' peaks; the directory itself outside any repository.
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

/** The file holding the peaks of `work`. */
function peakFile(directory: string, work: Work): string {
	const key = JSON.stringify([workContext(work.cwd), work.command, work.units ?? null]);
	return join(directory, `${createHash("sha256").update(key).digest("hex").slice(0, 32)}.json`);
}

/** The peaks in `file` recorded since `now - PEAK_AGE_MS`, or none where it is missing or malformed. */
function readPeaks(file: string, now: number): Peak[] {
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
			(peak: Partial<Peak>) =>
				Number.isFinite(peak?.at) && Number.isSafeInteger(peak?.bytes) && peak!.bytes! >= 0,
		)
	)
		return [];
	return (value as Peak[]).filter((peak) => peak.at > now - PEAK_AGE_MS && peak.at <= now);
}

/** One user's recorded command peaks. */
export interface Peaks {
	/** The most `work` held over its recent runs, or undefined when none is recorded. */
	read(work: Work): number | undefined;
	/** Record a run of `work` that peaked at `bytes`, keeping only the latest PEAK_RUNS. */
	record(work: Work, bytes: number): void;
}

/** The peaks kept in `directory`, aged by `now`. */
export function filePeaks(directory = peaksDirectory(), now = Date.now): Peaks {
	return {
		read(work) {
			const peaks = readPeaks(peakFile(directory, work), now());
			return peaks.length === 0 ? undefined : Math.max(...peaks.map((peak) => peak.bytes));
		},
		record(work, bytes) {
			const file = peakFile(directory, work);
			const at = now();
			const peaks = [...readPeaks(file, at), { at, bytes }].slice(-PEAK_RUNS);
			mkdirSync(directory, { recursive: true });
			const draft = `${file}.${randomUUID()}.tmp`;
			writeFileSync(draft, JSON.stringify(peaks));
			// Concurrent runs each replace the file whole, so a lost peak only shortens the history.
			renameSync(draft, file);
		},
	};
}

/** The most a command with recorded peaks reserves, short of a quarter of a small host's usable memory. */
export const PEAK_CAP = 4 * 2 ** 30;

/**
 * The memory a command reserves while it starts: `cold`, the gate's budget, without a recorded peak, else its recent
 * peak with PEAK_HEADROOM, at least PEAK_FLOOR, and at most PEAK_CAP or a quarter of the host's `usable` memory.
 */
export function reservation(cold: number, usable: number, peak: number | undefined): number {
	if (peak === undefined) return cold;
	return Math.min(PEAK_CAP, usable / 4, Math.max(PEAK_FLOOR, Math.ceil(peak * PEAK_HEADROOM)));
}
