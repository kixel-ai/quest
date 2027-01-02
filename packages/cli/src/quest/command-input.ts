// The text a command an agent runs will read, as far as `quest hook` can tell before it runs.

import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import type { SimpleCommand } from "@kixel-ai/quest-core/command";
import { type Directory, reach } from "./directory";

export const STDIN_FILES = new Set(["-", "/dev/stdin", "/dev/fd/0"]);

/** What a command reads besides its arguments. */
export interface CommandInput {
	/** The directory it runs in (after any wrapper chdir such as `env -C`). */
	dir: Directory;
	/** The shell's directory where redirections such as `< file` open; defaults to `dir`. */
	stdinDir?: Directory;
	stdin?: SimpleCommand["stdin"];
	/** The command line holding it, whose here-documents and pipes can supply its stdin. */
	line: string;
	/** The names of files that line writes, whose contents now are not what the command will read. */
	written?: ReadonlySet<string>;
}

/** The most UTF-8 bytes of a comment's body, which GitHub cuts off at 65,536 characters. */
const BODY_LIMIT = 4 * 65_536;

/** The path of `file` with the variables either shell expands in it, read as Git Bash does on Windows, resolved; null when it cannot be told. */
function filePath(dir: Directory, file: string): string | null {
	const expanded = file.replace(
		/\$(?:\{(?:env:)?(\w+)\}|(?:env:)?(\w+))/gi,
		(whole, braced, plain) => process.env[braced ?? plain] ?? whole,
	);
	return reach(dir, expanded, "posix");
}

/**
 * The text of a file a command names, or null when it cannot be known: the file is missing or named relative to an
 * unknown directory, its command line writes it, or it is a device or pipe, which could block the hook. An empty or oversized file reads as `unsized`.
 */
export function namedText<T>(file: string, { dir, written }: CommandInput, unsized: T): string | T | null {
	if (file === "/dev/null") return "";
	if (written?.has(basename(file))) return null;
	try {
		const path = filePath(dir, file);
		if (path === null) return null;
		const stat = statSync(path);
		if (!stat.isFile()) return null;
		return stat.size === 0 || stat.size > BODY_LIMIT ? unsized : readFileSync(path, "utf8");
	} catch {
		return null;
	}
}
