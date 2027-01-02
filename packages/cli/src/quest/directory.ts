// Where each command on a shell line runs, for the rules that judge a command by its directory.

import { statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, parse, resolve } from "node:path";
import type { ScriptSyntax, SimpleCommand } from "@kixel-ai/quest-core/command";
import { programName, unwrap } from "@kixel-ai/quest-core/wrappers";
import { nativeRealpath } from "../sys/path";

/** Where a command runs: a directory, or unknown, which no rule may take for any other. */
export type Directory = { known: true; path: string } | { known: false };

const UNKNOWN: Directory = { known: false };

export const known = (path: string): Directory => ({ known: true, path });

/** Whether where `path` leads depends on the directory it is read in, as no root, drive, `~`, or expansion starts it. */
export const isRelative = (path: string) => !/^(?:[/\\$%~\0]|[A-Za-z]:)/.test(path);

/** What a shell, or a substitution, puts something else in place of; a name that holds one in quotes is rare. */
const COMPUTED = /[\0$`*?[{]|^~|%(?:\w+%|~)/;

/**
 * `path` with a leading home directory, as the shell reading `syntax` in `from` hands it over, or null where that cannot
 * be told, which is settled before a `..` could take away a part that is computed. On Windows only Git Bash has a `/c/`
 * for each drive and a `/tmp`, and its other rooted paths are where Git is installed.
 */
function expand(from: Directory, path: string, syntax: ScriptSyntax): string | null {
	const expanded = path.replace(
		/^(?:~|\$HOME|\$\{HOME\}|\$env:USERPROFILE)(?=[\\/]|$)/i,
		(tilde) => process.env.HOME ?? process.env.USERPROFILE ?? tilde,
	);
	const windows = process.platform === "win32";
	const native =
		windows && syntax === "posix"
			? expanded.replace(/^\/([a-z])(?=\/|$)/i, "$1:/").replace(/^\/tmp(?=\/|$)/, () => tmpdir().replaceAll("\\", "/"))
			: expanded;
	if (COMPUTED.test(native) || (windows && syntax === "posix" && /^\/(?!\/)/.test(native))) return null;
	return windows ? onDrive(from, native) : native;
}

/**
 * The Windows `path` with the drive it has in `from`, or null when that is unknown. Node would take the drive, or the
 * directory `D:name` is read in, from this process, which can be on another than the command.
 */
function onDrive(from: Directory, path: string): string | null {
	const { root } = from.known ? parse(from.path) : { root: null };
	if (/^[\\/](?![\\/])/.test(path)) return root === null ? null : root.replace(/[\\/]$/, "") + path;
	const [drive] = /^[a-z]:(?![\\/])/i.exec(path) ?? [];
	return drive === undefined || root?.slice(0, 2).toLowerCase() === drive.toLowerCase() ? path : null;
}

/** The path `path` names in `from`, or null when only the directory, which is unknown, or the shell could tell. */
export function reach(from: Directory, path: string, syntax: ScriptSyntax): string | null {
	const expanded = expand(from, path, syntax);
	if (expanded === null || (!from.known && isRelative(path))) return null;
	return resolve(from.known ? from.path : "/", expanded);
}

/**
 * Each directory `path` names in `from` to one shell or another, for a rule that must miss none. On Windows `\src` is on
 * the current drive to PowerShell and `cmd`, and `/src` where Git is installed to Git Bash.
 */
export function readings(from: Directory, path: string): string[] {
	const slashed = path.replaceAll("\\", "/");
	return (["posix", "powershell"] as const).flatMap((syntax) => reach(from, slashed, syntax) ?? []);
}

/**
 * Where entering `path` from `from` leads. Entering one that is no directory now would fail, or follow its creation. A
 * program, such as `git -C` or `cd -P`, leaves a linked directory through `..` for its target's parent, where a shell's
 * `cd` goes back to the link's.
 */
export function enter(from: Directory, path: string, syntax: ScriptSyntax, program = false): Directory {
	let to = reach(from, path, syntax);
	if (to === null) return UNKNOWN;
	const raw = expand(from, path, syntax)!;
	try {
		// A shell's `cd` fails when what a `..` takes away is not there.
		for (const { index } of raw.matchAll(/(?<=[^/])\/+\.\.(?=\/|$)/g))
			if (!statSync(reach(from, raw.slice(0, index), syntax)!).isDirectory()) return UNKNOWN;
		if (program) to = nativeRealpath(from.known && !isAbsolute(raw) ? `${from.path}/${raw}` : raw);
		return statSync(to).isDirectory() ? known(to) : UNKNOWN;
	} catch {
		return UNKNOWN;
	}
}

/** Apply wrapper chdir options (`env -C`, `sudo -D`, `bun -C`) to `from` without moving the shell. */
export function enterDirs(from: Directory, dirs: readonly string[], syntax: ScriptSyntax): Directory {
	let at = from;
	for (const dir of dirs) at = enter(at, dir, syntax, true);
	return at;
}

/** The programs that change directory in each shell, and their options that leave the one operand's meaning alone. */
const CHANGES: Record<ScriptSyntax, { programs: readonly string[]; plain: RegExp }> = {
	posix: { programs: ["cd"], plain: /^-[-LP]$/ },
	powershell: { programs: ["cd", "chdir", "sl", "set-location"], plain: /^-(?:path|literalpath|passthru)$/i },
	cmd: { programs: ["cd", "chdir"], plain: /^\/d$/i },
};

/** The programs that move by a directory stack, which is not followed. */
const STACK = ["pushd", "popd", "push-location", "pop-location"];

/** A Windows shell's `cd` with its operand or option joined on, as in `cd..` and `cd\\`, which is not followed. */
const JOINED = /^(?:cd|chdir)[.\\/~]/i;

/** Whether `argv` moves the shell running it. */
export function moves(argv: string[], syntax: ScriptSyntax): boolean {
	const program = programName(argv[0] ?? "");
	return (
		CHANGES[syntax].programs.includes(program) ||
		STACK.includes(program) ||
		(syntax !== "posix" && JOINED.test(argv[0] ?? ""))
	);
}

/** Where `argv`, which moves its shell, leads from `from`; unknown for any form but one literal operand or none. */
function change(from: Directory, argv: string[], syntax: ScriptSyntax): Directory {
	if (!CHANGES[syntax].programs.includes(programName(argv[0] ?? ""))) return UNKNOWN;
	const operands = argv.slice(1).filter((arg) => !CHANGES[syntax].plain.test(arg));
	// Alone, Bash's goes home and `cmd`'s prints where it is.
	if (operands.length === 0 && syntax !== "powershell") operands.push(syntax === "posix" ? "~" : ".");
	const [path = "-"] = operands;
	if (operands.length !== 1 || path.startsWith("-")) return UNKNOWN;
	// Without `/d`, `cmd` stays on its drive.
	if (syntax === "cmd" && argv.length === 2 && /^[a-z]:/i.test(path)) return UNKNOWN;
	// PowerShell takes either slash on every platform.
	return enter(
		from,
		syntax === "posix" ? path : path.replaceAll("\\", "/"),
		syntax,
		syntax === "posix" && argv.includes("-P"),
	);
}

/** Where a command leaves its shell when it succeeds and when it fails, each null when it is taken never to. */
interface Outcome {
	ok: Directory | null;
	fail: Directory | null;
}

const either = (at: Directory | null): Outcome => ({ ok: at, fail: at });
const same = (a: Directory, b: Directory) => a.known && b.known && a.path === b.path;
/** Where a shell is that is at one or the other. */
const merge = (a: Directory | null, b: Directory | null) =>
	a === null || b === null ? (a ?? b) : same(a, b) ? a : UNKNOWN;
const settle = ({ ok, fail }: Outcome) => merge(ok, fail);

/** The words before a command that leave it to run in the shell itself. */
const IN_PLACE = /^(?:[!{}]|if|then|elif|else|while|until|do|time|command|builtin|\w+=.*)$/s;

/**
 * Where each of a line's commands runs, when the line runs from `from`. A `cd` to a directory that is there is taken to
 * succeed. Where a branch, a loop, or a function may or may not have moved the shell, it is in an unknown directory.
 */
export function follow(commands: readonly SimpleCommand[], syntax: ScriptSyntax, from: Directory): Directory[] {
	const places = commands.map(() => UNKNOWN);
	const argvs = commands.map(({ argv }) => unwrap(argv).argv);
	const moving = argvs.map((argv) =>
		syntax === "cmd" ? argv.some((_, i) => moves(argv.slice(i), syntax)) : moves(argv, syntax),
	);
	// Whether a function or script block that moves the shell may be defined, which any command from there may call.
	let moved = false;

	/** Whether a command from `lo` up to `hi` moves the shell `depth` blocks deep, rather than a subshell of it. */
	const movesIn = (lo: number, hi: number, depth: number) =>
		commands
			.slice(lo, hi)
			.some(({ blocks }, i) => moving[lo + i] && !blocks.slice(depth).some(({ kind }) => kind === "subshell"));

	const simple = (at: number, start: Directory): Outcome => {
		places[at] = moved ? UNKNOWN : start;
		const words = commands[at]!.argv;
		const argv = argvs[at]!;
		if (argv[0] === "exit") return { ok: null, fail: null };
		if (!moving[at])
			return words.every((word) => /^\w+=[^\0]*$/.test(word)) ? { ok: start, fail: null } : either(start);
		const before = words.slice(0, Math.max(words.length - argv.length, 0));
		if (!before.every((word) => IN_PLACE.test(word))) return either(UNKNOWN);
		const to = change(start, argv, syntax);
		const { ok, fail }: Outcome = { ok: to, fail: to.known ? null : start };
		return before.includes("!") ? { ok: fail, fail: ok } : { ok, fail };
	};

	/** What the commands from `lo` up to `hi`, one or all those of a block `depth` blocks deep, do from `start`. */
	const take = (lo: number, hi: number, depth: number, start: Directory): Outcome => {
		const block = commands[lo]!.blocks[depth];
		if (block === undefined) return simple(lo, start);
		const within = (at: Directory) => list(lo, hi, depth + 1, at);
		const moves = movesIn(lo, hi, depth + 1);
		switch (block.kind) {
			case "once":
				return either(within(start));
			case "maybe":
				return either(merge(start, within(start)));
			case "subshell":
				within(start);
				return either(start);
			case "try":
				within(start);
				return either(moves ? UNKNOWN : start);
			case "loop": {
				const end = within(start);
				const leaves = argvs.slice(lo, hi).some(([name = ""]) => name === "break" || name === "continue");
				if (!moves || (end !== null && same(end, start) && !leaves && !moved)) return either(start);
				if (start.known) within(UNKNOWN);
				return either(UNKNOWN);
			}
			case "later":
				// The body may call what is defined after it.
				moved ||= commands.slice(hi).some(({ blocks }, i) => {
					const inner = blocks.findIndex(({ kind }) => kind === "later");
					return inner !== -1 && movesIn(hi + i, hi + i + 1, inner);
				});
				within(moves || moving.includes(true, hi) ? UNKNOWN : start);
				moved ||= moves;
				return either(start);
		}
	};

	/** Run the lists from `lo` up to `hi`, which are `depth` blocks deep, from `start`, and return where they end. */
	const list = (lo: number, hi: number, depth: number, start: Directory): Directory | null => {
		let at = lo;
		/** Run the next command or block, which `joined` may hold to what comes before, from `start`. */
		const next = (start: Directory): { outcome: Outcome; moves: boolean } => {
			const first = at;
			const block = commands[first]!.blocks[depth];
			at++;
			if (block !== undefined) while (at < hi && commands[at]!.blocks[depth] === block) at++;
			const outcome = take(first, at, depth, start);
			const { joined, argv } = commands[first]!;
			const apart = commands[at - 1]!.detached || (syntax !== "powershell" && joined === "|") || argv[0] === "coproc";
			return { outcome: apart ? either(merge(start, settle(outcome))) : outcome, moves: movesIn(first, at, depth) };
		};
		const pipeline = (start: Directory): Outcome => {
			let { outcome } = next(start);
			while (at < hi && commands[at]!.joined === "|") {
				const end = settle(outcome);
				const after = next(syntax !== "powershell" || (end !== null && same(start, end)) ? start : UNKNOWN);
				outcome = either(after.moves ? UNKNOWN : end);
			}
			return outcome;
		};
		let state: Directory | null = start;
		while (at < hi) {
			let outcome = pipeline(state ?? UNKNOWN);
			while (at < hi && commands[at]!.joined !== undefined) {
				const { ok, fail }: Outcome = outcome;
				if (commands[at]!.joined === "&&") {
					const then = pipeline(ok ?? UNKNOWN);
					outcome = ok === null ? outcome : { ok: then.ok, fail: merge(fail, then.fail) };
				} else {
					const then = pipeline(fail ?? UNKNOWN);
					outcome = fail === null ? outcome : { ok: merge(ok, then.ok), fail: then.fail };
				}
			}
			if (state !== null) state = settle(outcome);
		}
		return state;
	};
	list(0, commands.length, 0, from);
	return places;
}
