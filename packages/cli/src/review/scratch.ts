// The private directory tree each review run keeps everything it writes in: its checkout, its seats' diffs, and its CLIs'
// workspaces and temporary files. One owner file beside the tree names the process that removes it, so a later run can
// clean up after one that was killed.

import { randomBytes } from "node:crypto";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { nativeRealpath } from "../sys/path";
import { parseOwner, privateDirectory } from "../sys/state-io";
import { alive, currentOwner } from "../sys/supervise";
import { ReviewerUnavailableError, ReviewRefusal } from "./errors";
import { agentDirectory, linuxReviewDirectory, type ReviewHarness, reviewDirectoryOverride } from "./harness";
import { digest } from "./values";

/** The directory holding every run's tree, which no other user can enter. */
export function reviewDirectory(env: NodeJS.ProcessEnv): string {
	return nativeRealpath(privateDirectory(reviewDirectoryOverride(env) ?? linuxReviewDirectory ?? agentDirectory(env)));
}

const OWNED = /^(review-[a-zA-Z0-9]+)\.owner$/;

/** Prints a line for the person, as the CLI prints its own unless a caller says otherwise. */
type Warn = (text: string) => void;
const print: Warn = (text) => void process.stderr.write(`quest: ${text}\n`);

const code = (error: unknown) => (error as NodeJS.ErrnoException).code;

/** The Linux PID namespace this process sees, outside which its PIDs name other processes or none. */
function pidNamespace(): string | undefined {
	return process.platform === "linux" ? readlinkSync("/proc/self/ns/pid") : undefined;
}

/** Only within this scope can we tell whether the PID on a temporary fetch ref still exists. */
export const fetchScope = () => digest(JSON.stringify([hostname(), pidNamespace()]));

/**
 * A new tree for this process. Its owner file comes first, so a crash at any point leaves nothing that
 * {@link reapAbandoned} cannot judge. The names and the owner's format are those earlier releases wrote and reap.
 */
function open(env: NodeJS.ProcessEnv, harness?: ReviewHarness): string {
	const parent = reviewDirectory(env);
	// A CLI run inside a repository would load its agent configuration.
	for (let up = parent; up !== dirname(up); up = dirname(up))
		if (existsSync(join(up, ".git"))) {
			const message =
				`the reviewer's workspace ${parent} lies in the repository at ${up}, whose agent configuration the ` +
				"reviewer would load";
			if (!harness) throw new ReviewRefusal(message);
			throw new ReviewerUnavailableError(harness, "not supported", message);
		}
	const owner = JSON.stringify({ ...currentOwner(), pidNamespace: pidNamespace() });
	for (;;) {
		// Short, since Claude Code binds `cc-socks/<pid>.sock` in its temporary directory here, and Linux allows such a
		// path 107 characters. It puts one too long in `/tmp/cc-socks-<uid>` instead, as under macOS's longer `$TMPDIR`.
		const dir = join(parent, `review-${randomBytes(4).toString("hex")}`);
		try {
			writeFileSync(`${dir}.owner`, owner, { flag: "wx", mode: 0o600 });
		} catch (error) {
			if (code(error) === "EEXIST") continue;
			throw error;
		}
		try {
			mkdirSync(dir, { mode: 0o700 });
			return dir;
		} catch (error) {
			// Whoever made the directory keeps it.
			rmSync(`${dir}.owner`, { force: true });
			if (code(error) !== "EEXIST") throw error;
		}
	}
}

/** Remove `dir`, where a reviewer's command may have left directories nobody can list or change. */
export function removeTree(dir: string): void {
	try {
		rmSync(dir, { recursive: true, force: true });
		return;
	} catch (error) {
		if (!["EACCES", "EPERM", "ENOTEMPTY"].includes(code(error) ?? "")) throw error;
	}
	const unlock = (path: string) => {
		chmodSync(path, 0o700);
		// A link is never followed out of the tree.
		for (const entry of readdirSync(path, { withFileTypes: true }))
			if (entry.isDirectory()) unlock(join(path, entry.name));
	};
	if (lstatSync(dir).isDirectory()) unlock(dir);
	rmSync(dir, { recursive: true, force: true });
}

/** Remove a directory of a live run's tree early. One that cannot go waits for the run's end, which warns of it. */
export function discard(dir: string): void {
	try {
		removeTree(dir);
	} catch {}
}

/**
 * Remove the tree `dir`, or warn, since one that cannot go, as where a command made a file immutable, is no reason to
 * lose a review. Its owner file goes last, so the next run finishes what this one could not.
 */
function close(dir: string, warn: Warn): void {
	try {
		removeTree(dir);
		rmSync(`${dir}.owner`, { force: true });
	} catch (error) {
		// Another review may be reaping it too.
		if (code(error) !== "ENOENT")
			warn(`cannot remove ${dir}, which a finished review left, so later ones try again: ${(error as Error).message}`);
	}
}

/** Run `use` with a new private tree, for `harness`'s CLI alone if given, and remove the tree once it settles. */
export async function withScratch<T>(
	env: NodeJS.ProcessEnv,
	use: (scratch: string) => Promise<T>,
	{ harness, warn = print }: { harness?: ReviewHarness; warn?: Warn } = {},
): Promise<T> {
	const dir = open(env, harness);
	try {
		return await use(dir);
	} finally {
		close(dir, warn);
	}
}

/**
 * Remove the trees of runs that were killed: those whose owner file names a process of this host and PID namespace that
 * has exited. Anything else here stays, such as a live run's tree, or an earlier release's, whose owner file names no
 * namespace. One it cannot read or remove only warns.
 */
export function reapAbandoned(env: NodeJS.ProcessEnv, warn: Warn = print): void {
	const parent = reviewDirectory(env);
	for (const name of readdirSync(parent)) {
		const tree = OWNED.exec(name)?.[1];
		if (tree === undefined) continue;
		let owner: (ReturnType<typeof parseOwner> & { pidNamespace?: string }) | undefined;
		try {
			owner = parseOwner(readFileSync(join(parent, name), "utf8"));
		} catch (error) {
			// Another review may have finished or reaped it since the directory listing.
			if (code(error) !== "ENOENT") warn(`cannot tell whose ${join(parent, tree)} is: ${(error as Error).message}`);
			continue;
		}
		if (owner === undefined || owner.pidNamespace !== pidNamespace() || alive(owner)) continue;
		close(join(parent, tree), warn);
	}
}

/** Write `files`, by relative path, in `dir`, readable by this user alone. */
export function fill(dir: string, files: Record<string, string>): string {
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, path)), { recursive: true, mode: 0o700 });
		writeFileSync(join(dir, path), content, { mode: 0o600 });
	}
	return dir;
}

/** A new directory in the tree `scratch` holding `files`, for one turn of a CLI to run in. */
export const workspace = (scratch: string, files: Record<string, string>): string =>
	fill(mkdtempSync(join(scratch, "turn-")), files);
