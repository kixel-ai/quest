// Notices when a gated command keeps failing. The count lives on disk, so an agent sees it even after its context,
// with its memory of the earlier attempts, was compacted. It only advises: nothing here changes a gate's outcome.
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../sys/git";
import { acquire, save, unlock, waiting } from "../sys/state-io";
import { gateDirectory } from "./gate-directory";

/** How a command last failed. */
interface Failure {
	exit: number;
	/** The {@link worktree} it failed on, or null outside a Git checkout. */
	tree: string | null;
	/** Failures in a row on that tree. */
	unchanged: number;
	/** Failures in a row with that exit status, whatever changed between them. */
	repeats: number;
	/** When, in epoch milliseconds. */
	at: number;
}

/** The commands remembered, newest first; enough for every worktree in use without the file growing forever. */
const KEPT = 500;

const ADVICE =
	"Stop varying it blindly: test the assumption the attempts share, or commit a checkpoint and hand it back or ask the user.";

const OOM_ADVICE =
	"Do not retry it blindly: wait for memory pressure to clear, or reduce its concurrency, such as with fewer build jobs.";

/**
 * The Git tree of everything in `directory`'s checkout, untracked files included, so committing alone does not change
 * it; null outside a checkout. It leaves the checkout's index and objects alone.
 */
export function worktree(directory: string): string | null {
	let scratch: string | undefined;
	try {
		const [index, objects] = git(directory, [
			"rev-parse",
			"--path-format=absolute",
			"--git-path",
			"index",
			"--git-path",
			"objects",
		]).split("\n") as [string, string];
		scratch = mkdtempSync(join(tmpdir(), "quest-gate-tree-"));
		const env = {
			GIT_INDEX_FILE: join(scratch, "index"),
			GIT_OBJECT_DIRECTORY: join(scratch, "objects"),
			GIT_ALTERNATE_OBJECT_DIRECTORIES: objects,
		};
		mkdirSync(env.GIT_OBJECT_DIRECTORY);
		// The copy keeps each file's stat, so Git rehashes only what changed. Git also rehashes files no older than the
		// index, which may have changed in the second their stat was taken, so the copy must not look newer.
		if (existsSync(index)) {
			copyFileSync(index, env.GIT_INDEX_FILE);
			const written = Math.floor(statSync(index).mtimeMs / 1000);
			utimesSync(env.GIT_INDEX_FILE, written, written);
		}
		git(directory, ["add", "--all"], { env, hooks: false });
		return git(directory, ["write-tree", "--missing-ok"], { env });
	} catch {
		return null;
	} finally {
		if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
	}
}

function read(path: string): Record<string, Failure> {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}
}

/**
 * Record how `command`, started in `directory` on `tree`, exited, and return the notice its caller should read, if
 * any: on every repeat without a change, and on every third failure in a row with the same exit status across changes,
 * since editing between failures is ordinary work. Exit status 137, a SIGKILL most often sent for lack of memory, is
 * noticed from the second in a row, since an edit seldom changes what a build uses. A success forgets the command.
 */
export async function repeated(
	command: string[],
	directory: string,
	tree: string | null,
	exit: number,
	{ env = process.env, now = Date.now() }: { env?: NodeJS.ProcessEnv; now?: number } = {},
): Promise<string | undefined> {
	const path = join(gateDirectory([], env), "failures.json");
	// Hashed, since arguments may hold secrets. `quest test` runs each unit of a task with the same command, naming the
	// unit in the environment alone.
	const { QUEST_RUN_TASK: task, QUEST_UNITS: units } = env;
	const key = createHash("sha256")
		.update(JSON.stringify([directory, command, task, units]))
		.digest("hex");
	if (exit === 0 && !(key in read(path))) return undefined;
	return waiting(() => {
		const lock = `${path}.lock`;
		const token = acquire(lock, "the gate's failure log");
		try {
			const { [key]: last, ...others } = read(path);
			if (exit === 0) {
				save(path, others);
				return undefined;
			}
			const unchanged = last !== undefined && tree !== null && last.tree === tree ? last.unchanged + 1 : 1;
			const repeats = last?.exit === exit ? last.repeats + 1 : 1;
			const kept = Object.entries(others)
				.sort(([, a], [, b]) => b.at - a.at)
				.slice(0, KEPT - 1);
			save(path, { [key]: { exit, tree, unchanged, repeats, at: now } satisfies Failure, ...Object.fromEntries(kept) });
			if (exit === 137 && (unchanged > 1 || repeats > 1))
				return `this command failed again, now killed by SIGKILL (exit status 137), likely for running out of memory. ${OOM_ADVICE}`;
			if (unchanged > 1)
				return `this command has failed ${unchanged} times in a row with no change to this checkout. ${ADVICE}`;
			if (repeats % 3 === 0)
				return `this command has failed ${repeats} times in a row with exit status ${exit}. ${ADVICE}`;
			return undefined;
		} finally {
			unlock(lock, token);
		}
	});
}
