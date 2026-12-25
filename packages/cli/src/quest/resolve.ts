// `quest resolve`: the merge driver for quest files. `git merge-file` merges by
// line, then the core resolves the conflicts that only edit a link list or
// different links.

import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

import { type Chunk, type Conflict, LABELS, render, resolveConflicts } from "@kixel-ai/quest-core/merge";
import { GitInterrupted } from "../sys/git";

/** Git's default conflict marker length. */
const MARKER_SIZE = 7;

/**
 * Run `command` from a merge driver's shell with no stdin, its stdout discarded, and its stderr relayed on exit,
 * setting `quest_merge_status` to its exit status. Bun sets `O_NONBLOCK` on the stdout and
 * stderr it inherits, a flag that would land on the pipes git shares with a reader such as
 * `git log --remerge-diff | less`, so git's next write to a lagging reader fails with EAGAIN.
 * The command substitution gives `command` a pipe of its own instead.
 */
export function isolated(command: string): string {
	return (
		`quest_merge_errors=$(${command} </dev/null 2>&1 >/dev/null); quest_merge_status=$?; ` +
		`[ -z "$quest_merge_errors" ] || printf '%s\\n' "$quest_merge_errors" >&2; `
	);
}

/**
 * The command `merge.quest.driver` runs. Git substitutes its temporary file
 * names for `%A`, `%O`, and `%B` and runs it with a shell. A `quest` missing
 * from the merge's PATH, or one without `resolve`, falls back to git's own
 * merge with conflict markers: `quest help <unknown>` exits non-zero, while
 * `quest <unknown> --help` prints the top-level help and exits zero. A
 * fallback that leaves conflicts says why on stderr, naming the file (`%P`),
 * since those markers may be link-list edits `quest resolve` would have
 * merged. Git keeps a placeholder it does not know, such as printf's `%s`.
 */
export const DRIVER =
	"if quest help resolve </dev/null >/dev/null 2>&1; then " +
	isolated("quest resolve %A %O %B --marker-size=%L --ours-label=%X --base-label=%S --theirs-label=%Y") +
	'if [ "$quest_merge_status" -le 1 ]; then exit "$quest_merge_status"; fi; ' +
	"quest_merge_reason='quest resolve failed'; else quest_merge_reason='no quest resolve on PATH'; fi; " +
	"git merge-file --marker-size=%L -L %X -L %S -L %Y %A %O %B && exit 0; quest_merge_status=$?; " +
	"printf 'quest: %s, so link lists in %s were not auto-resolved\\n' \"$quest_merge_reason\" %P >&2; " +
	'exit "$quest_merge_status"';

export interface ResolveOptions {
	markerSize?: number;
	oursLabel?: string;
	baseLabel?: string;
	theirsLabel?: string;
	/** Whether conflicts show the base too; read from git's `merge.conflictStyle` when unset. */
	diff3?: boolean;
}

/** A merge input git would treat as binary, which `quest resolve` reports as a conflict, keeping ours. */
export class BinaryFile extends Error {
	constructor(readonly path: string) {
		super(`cannot merge binary file ${path}`);
	}
}

/**
 * Merge `theirs` into `ours` from their common `base`, as `git merge-file`
 * does, writing the result to `ours`. Returns how many conflicts remain.
 * Throws `BinaryFile`, leaving `ours` as it was, when any version looks binary,
 * since `git merge-file` refuses binaries with a status git takes for a crashed
 * driver, aborting the whole merge. Refuses a file that is not UTF-8, so the
 * driver falls back to git's own merge rather than rewrite its bytes.
 */
export function resolveFile(ours: string, base: string, theirs: string, options: ResolveOptions = {}): number {
	const markerSize = options.markerSize ?? MARKER_SIZE;
	if (!Number.isSafeInteger(markerSize) || markerSize <= 0)
		throw new Error("marker size must be a positive safe integer");
	const labels = {
		ours: options.oursLabel ?? LABELS.ours,
		base: options.baseLabel ?? LABELS.base,
		theirs: options.theirsLabel ?? LABELS.theirs,
	};
	if (Object.values(labels).some((label) => /[\r\n]/.test(label)))
		throw new Error("conflict labels must be single lines");
	const files = [ours, base, theirs].map((file) => ({ file, bytes: readFileSync(file) }));
	// Git's own test for a binary file: a NUL in its first 8000 bytes.
	const binary = files.find(({ bytes }) => bytes.subarray(0, 8000).includes(0));
	if (binary !== undefined) throw new BinaryFile(binary.file);
	const [o, b, t] = files.map(({ file, bytes }) => {
		try {
			return UTF8.decode(bytes);
		} catch {
			throw new Error(`cannot merge ${file}: not UTF-8`);
		}
	});

	const merged = mergeFile([ours, base, theirs], [o!, b!, t!]);
	const resolved = resolveConflicts(ours, merged, { ours: o!, base: b!, theirs: t! });
	const conflicts = resolved.filter((chunk) => !Array.isArray(chunk)).length;
	// The style only renders conflicts, so a clean merge asks git nothing.
	const style = conflicts === 0 ? false : (options.diff3 ?? diff3());
	writeFileSync(ours, render(resolved, markerSize, style, labels));
	return conflicts;
}

/** `quest resolve`'s exit status, passing `warn` why it failed. */
export function resolveStatus(
	[ours, base, theirs]: [ours: string, base: string, theirs: string],
	options: ResolveOptions,
	warn: (message: string) => void,
): 0 | 1 | 2 {
	try {
		return resolveFile(ours, base, theirs, options) > 0 ? 1 : 0;
	} catch (error) {
		warn(error instanceof Error ? error.message : String(error));
		// Exit 1 means conflicts remain, so git keeps both sides of a binary file; above it sends the
		// driver to git merge-file.
		return error instanceof BinaryFile ? 1 : 2;
	}
}

/** `git merge-file --diff3`'s merge of the files at `paths`, ours, base, and theirs, which hold `texts`. */
function mergeFile(paths: string[], texts: string[]): Chunk[] {
	// Markers longer than any run of their characters that opens a line, so no line of the files reads as one.
	let size = MARKER_SIZE;
	for (const text of texts) for (const [run] of text.matchAll(/^[<|=>]+/gm)) size = Math.max(size, run.length + 1);
	const labels = Object.values(LABELS).flatMap((label) => ["-L", label]);
	const result = spawnSync("git", ["merge-file", "-p", "--diff3", `--marker-size=${size}`, ...labels, "--", ...paths], {
		stdio: ["ignore", "pipe", "pipe"],
		maxBuffer: 1 << 30,
	});
	if (result.error) throw result.error;
	if (result.signal) throw new GitInterrupted("merge-file", result.signal);
	// The status counts the conflicts, up to 127; above that git failed.
	if (result.status === null || result.status > 127)
		throw new Error(`git merge-file failed: ${result.stderr.toString().trim()}`);

	const chunks: Chunk[] = [];
	let conflict: Conflict | undefined;
	let into: string[] = [];
	const clean = () => {
		if (into.length > 0) chunks.push(into);
	};
	for (const line of UTF8.decode(result.stdout).split("\n")) {
		const crlf = line.endsWith("\r");
		const marker = crlf ? line.slice(0, -1) : line;
		if (marker === `${"<".repeat(size)} ${LABELS.ours}`) {
			clean();
			conflict = { ours: [], base: [], theirs: [], crlf };
			into = conflict.ours;
		} else if (conflict && marker === `${"|".repeat(size)} ${LABELS.base}`) into = conflict.base;
		else if (conflict && marker === "=".repeat(size)) into = conflict.theirs;
		else if (conflict && marker === `${">".repeat(size)} ${LABELS.theirs}`) {
			chunks.push(conflict);
			conflict = undefined;
			into = [];
		} else into.push(line);
	}
	clean();
	return chunks;
}

/** Strict, and keeping a byte order mark, so the text written back is the bytes read. */
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Whether unresolved conflicts show the base too, as `merge.conflictStyle` says. */
function diff3(): boolean {
	const style = spawnSync("git", ["config", "--get", "merge.conflictStyle"], { encoding: "utf8" });
	return ["diff3", "zdiff3"].includes(style.stdout?.trim() ?? "");
}
