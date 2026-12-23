// The head's files and diffs written out for a CLI with no shell, showing it every byte a diff could hide.

import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	closeSync,
	mkdirSync,
	openSync,
	readSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { GitError, git } from "../sys/git";
import type { Context, Reply, Turn } from "./harnesses/types";
import { DIFF_FLAGS, emptyTree } from "./history";

/** `env` for the review directory, where no shell launched should source a hook from the calling shell. */
export function withoutHooks(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return Object.fromEntries(Object.entries(env).filter(([key]) => !/^(BASH_ENV$|ENV$|ZDOTDIR$|DIRENV_)/i.test(key)));
}

/** `env` for a Git that reads no configuration or attributes but the repository's own. */
export function exportEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return {
		...Object.fromEntries(Object.entries(withoutHooks(env)).filter(([key]) => !/^GIT_/i.test(key))),
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_ATTR_NOSYSTEM: "1",
		GIT_TERMINAL_PROMPT: "0",
	};
}

/**
 * Write the tracked files of `head` in the checkout at `root` to `into` exactly as committed. A scratch Git directory
 * borrows the checkout's objects and reads no configuration or attributes: the head's `.gitattributes`
 * could otherwise run a filter driver or hide a file, as an archive leaves out what it marks `export-ignore`, and the
 * user's could run one the head's own attributes turn off, or a hook path run a hook. The checkout's own index stays
 * untouched. A symlink becomes a file holding its target, so no read follows one. The scratch directory's HEAD is detached at
 * `head`; with `keep` as `"keep"` it is `into`'s `.git`, so a reviewer reading `into` can run `git` there, and with
 * `"drop"` it is removed.
 */
export function exportHead(root: string, head: string, into: string, keep: "keep" | "drop"): void {
	// The scratch directory has no refs, so the head is named by its commit.
	const commit = git(root, ["rev-parse", "--verify", `${head}^{commit}`]);
	const objects = join(git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]), "objects");
	const format = git(root, ["rev-parse", "--show-object-format"]);
	const empty = emptyTree(root);
	// A partial clone may lack some of the head's objects, which the scratch directory has no remote to fetch, so the
	// checkout fetches them first, in one batch, as a diff from the empty tree does.
	const listed = git(root, ["rev-list", "--objects", "--missing=print", "--no-walk", commit]);
	if (listed.split("\n").some((line) => line.startsWith("?")))
		git(root, ["diff", "--no-ext-diff", "--no-textconv", "--numstat", empty, commit]);
	const scratch = keep === "keep" ? join(into, ".git") : `${into}.git`;
	mkdirSync(join(scratch, "objects", "info"), { recursive: true, mode: 0o700 });
	mkdirSync(join(scratch, "refs"), { mode: 0o700 });
	writeFileSync(join(scratch, "HEAD"), `${commit}\n`);
	writeFileSync(join(scratch, "objects", "info", "alternates"), `${objects}\n`);
	// The files hold symlinks as their targets, which a kept repository's own `git` must read the same way. Its own
	// configuration outranks the user's, so a reviewer's `git` there runs no hook or fsmonitor the user's names, and
	// Git reads no attributes file of the user's, which it otherwise does even with no configuration.
	writeFileSync(
		join(scratch, "config"),
		`[core]\n\trepositoryformatversion = ${format === "sha1" ? 0 : 1}\n\tsymlinks = false\n` +
			"\thooksPath = /dev/null\n\tfsmonitor = false\n\tattributesFile = /dev/null\n" +
			(format === "sha1" ? "" : `[extensions]\n\tobjectFormat = ${format}\n`),
	);
	// None of the caller's Git variables, such as GIT_CONFIG_PARAMETERS, carries configuration in.
	const env = {
		...exportEnvironment(process.env),
		GIT_DIR: scratch,
		GIT_INDEX_FILE: join(scratch, "index"),
	};
	const run = (command: string, args: string[]) => {
		const result = spawnSync("git", args, {
			cwd: dirname(into),
			encoding: "utf8",
			env,
			maxBuffer: 1 << 30,
			stdio: ["ignore", "pipe", "pipe"],
		});
		if (result.error) throw result.error;
		if (result.status !== 0) throw new GitError(command, result.status, result.stdout, result.stderr);
	};
	try {
		run("read-tree", ["read-tree", commit]);
		run("checkout-index", [`--attr-source=${empty}`, "checkout-index", "--all", `--prefix=${into}/`]);
	} finally {
		if (keep === "drop") rmSync(scratch, { recursive: true, force: true });
	}
}

/**
 * Write into a turn's directory `dir` what `git` would show a CLI with no shell: an export of the reviewed head and
 * the diff of each range the prompt names, written by {@link exportDiff}. Returns the diff paths relative to `dir`.
 */
export function exported(context: Context, dir: string): string[] {
	if (context.head !== undefined) exportHead(context.root, context.head, join(dir, "head"), "drop");
	const ranges = context.ranges ?? [];
	const empty = ranges.length > 0 ? emptyTree(context.root) : "";
	return ranges.flatMap((range, index) =>
		exportDiff(context.root, empty, range, join(dir, `diff-${index + 1}`)).map((file) => relative(dir, file)),
	);
}

/** How an escaped diff writes its bytes, which a reviewer reading one is told. */
export const ESCAPES = "with each byte outside printable ASCII, and each backslash, written as \\xHH";

/**
 * `bytes` with each byte outside printable ASCII, and each backslash, written as `\xHH`, so an escape reads apart from
 * the same text in the source; tabs and newlines stay unless `controls`.
 */
function escaped(bytes: Buffer, controls = false): Buffer {
	const out = Buffer.alloc(bytes.length * 4);
	let at = 0;
	for (const byte of bytes) {
		if ((!controls && (byte === 9 || byte === 10)) || (byte >= 32 && byte < 127 && byte !== 92)) out[at++] = byte;
		else at += out.write(`\\x${byte.toString(16).padStart(2, "0")}`, at, "latin1");
	}
	return out.subarray(0, at);
}

/**
 * Whether `file` holds any NUL byte or invalid UTF-8 sequence, read a chunk at a time. `agy`'s `read_file` rejects
 * both as binary, even when a NUL or non-UTF-8 byte appears past Git's 8,000-byte binary sniff or the MIME probe's
 * first 512 bytes.
 */
function needsEscape(file: string): boolean {
	const input = openSync(file, "r");
	try {
		const chunk = Buffer.alloc(1 << 20);
		const decoder = new TextDecoder("utf-8", { fatal: true });
		for (let read = readSync(input, chunk); read > 0; read = readSync(input, chunk)) {
			const slice = chunk.subarray(0, read);
			if (slice.includes(0)) return true;
			try {
				decoder.decode(slice, { stream: true });
			} catch {
				return true;
			}
		}
		try {
			decoder.decode();
		} catch {
			return true;
		}
		return false;
	} finally {
		closeSync(input);
	}
}

/**
 * Copy `from` to `to` {@link escaped} a chunk at a time, since a patch of large binaries outgrows a string.
 * Returns whether the written file is non-empty and ends with a newline.
 */
function escapeFile(from: string, to: string): { size: number; endsWithNewline: boolean } {
	const input = openSync(from, "r");
	let size = 0;
	let endsWithNewline = false;
	try {
		const output = openSync(to, "wx", 0o600);
		try {
			const chunk = Buffer.alloc(1 << 20);
			for (let read = readSync(input, chunk); read > 0; read = readSync(input, chunk)) {
				const out = escaped(chunk.subarray(0, read));
				if (out.length > 0) {
					writeSync(output, out);
					size += out.length;
					endsWithNewline = out[out.length - 1] === 10;
				}
			}
		} finally {
			closeSync(output);
		}
	} finally {
		closeSync(input);
	}
	return { size, endsWithNewline };
}

/** Whether a non-empty file lacks a trailing newline, so appended lines stay separated. */
function trailingBreak(file: string): string {
	const size = statSync(file).size;
	if (size === 0) return "";
	const input = openSync(file, "r");
	try {
		const last = Buffer.alloc(1);
		readSync(input, last, 0, 1, size - 1);
		return last[0] === 10 ? "" : "\n";
	} finally {
		closeSync(input);
	}
}

/**
 * Write `range`'s diff, as a model reads it, to `${to}.diff` in a form `agy`'s `read_file` accepts (valid UTF-8 with
 * no NUL bytes). Each path Git finds binary by its content leaves the main diff for a summary stub naming its own
 * escaped file under `to`, holding its forced-text patch {@link escaped}; a main diff still holding a NUL byte or
 * invalid UTF-8 (past Git's 8,000-byte binary sniff) is escaped whole. Git writes each patch itself with no
 * attributes, since a head that adds large binaries makes a patch no string holds and could mark its own hunks binary.
 * Returns the files written.
 */
export function exportDiff(root: string, empty: string, range: string, to: string): string[] {
	const args = range.split(" ");
	const noTextFlags = DIFF_FLAGS.filter((flag) => flag !== "--text");
	const diff = (output: string, pathspecs: string[]) =>
		git(root, [
			"-c",
			"core.quotePath=false",
			`--attr-source=${empty}`,
			"diff",
			...DIFF_FLAGS,
			`--output=${output}`,
			...args,
			...(pathspecs.length > 0 ? ["--", ...pathspecs] : []),
		]);
	// Without `--text`, so Git counts a binary path's lines as `-`; with no renames, so each side is a path of its own.
	const binary = git(root, [
		"-c",
		"core.quotePath=false",
		`--attr-source=${empty}`,
		"diff",
		...noTextFlags,
		"--numstat",
		"--no-renames",
		"-z",
		...args,
	])
		.split("\0")
		.flatMap((line) => /^-\t-\t([\s\S]+)$/.exec(line)?.[1] ?? []);
	const file = `${to}.diff`;
	diff(file, binary.length === 0 ? [] : [":(top)", ...binary.map((path) => `:(top,literal,exclude)${path}`)]);
	// Git judges a path binary by its first 8,000 bytes alone, and does not flag non-UTF-8 text without NULs.
	if (needsEscape(file)) {
		const { size, endsWithNewline } = escapeFile(file, `${file}.escaped`);
		renameSync(`${file}.escaped`, file);
		appendFileSync(file, `${size > 0 && !endsWithNewline ? "\n" : ""}This diff is written ${ESCAPES}.\n`);
	}
	if (binary.length === 0) return [file];
	const statusParts = git(root, [
		"-c",
		"core.quotePath=false",
		`--attr-source=${empty}`,
		"diff",
		...noTextFlags,
		"--name-status",
		"--no-renames",
		"-z",
		...args,
		"--",
		...binary.map((path) => `:(top,literal)${path}`),
	]).split("\0");
	const statuses = new Map<string, string>();
	for (let i = 0; i + 1 < statusParts.length; i += 2) {
		const code = statusParts[i];
		const path = statusParts[i + 1];
		if (code && path !== undefined) statuses.set(path, code);
	}
	mkdirSync(to, { mode: 0o700 });
	const written: string[] = [file];
	const stubs = binary.map((path, index) => {
		const readable = join(to, `${index + 1}.diff`);
		const raw = `${readable}.raw`;
		diff(raw, [`:(top,literal)${path}`]);
		escapeFile(raw, readable);
		rmSync(raw);
		written.push(readable);
		const named = escaped(Buffer.from(path), true).toString("latin1");
		const code = statuses.get(path);
		const summary =
			code === "A"
				? `Binary file b/${named} added`
				: code === "D"
					? `Binary file a/${named} deleted`
					: `Binary files a/${named} and b/${named} differ`;
		return `diff --git a/${named} b/${named}\n${summary}; ${readable} holds its diff, ${ESCAPES}\n`;
	});
	appendFileSync(file, `${trailingBreak(file)}${stubs.join("")}`);
	return written;
}

/** `path` as a filesystem path, which a reviewer's read tool may give as a `file:` URI. */
function filePath(path: string): string {
	if (!path.startsWith("file:")) return path;
	try {
		return fileURLToPath(path);
	} catch {
		return path;
	}
}

/**
 * The diff files an exported turn was given that `reply` reports it tried to read and never could, by their paths
 * inside its directory, however the reads spelled them.
 */
export function unreadDiffs(call: Turn, reply: Reply): string[] {
	const ws = call.workspace;
	if (ws?.diffs === undefined) return [];
	let base = ws.dir;
	try {
		base = realpathSync(base);
	} catch {
		// Keep the given directory path when it has already been removed.
	}
	const read = new Map<string, boolean>();
	for (const each of reply.reads ?? []) {
		let target = resolve(ws.cwd, filePath(each.path));
		try {
			target = realpathSync(target);
		} catch {
			// A missing path still matches by resolved path.
		}
		const inside = relative(base, target);
		read.set(inside, read.get(inside) === true || each.read);
	}
	return ws.diffs.filter((file) => read.get(file) === false);
}
