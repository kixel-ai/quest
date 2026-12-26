// The checks and types of command-line arguments that several commands share.

import { realpathSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { gateBoundary } from "@kixel-ai/quest-core/wrappers";
import { InvalidArgumentError } from "commander";
import { parseInstant } from "../telemetry/send";

/**
 * An agent's effort: any level but `max`, which costs as much as a stronger
 * model at a lower effort without matching it.
 */
export function effortLevel(value: string): string {
	if (value === "max") throw new InvalidArgumentError("max is never run; use a stronger model instead");
	return nonEmpty(value);
}

/** An empty path names no directory, so it is a usage error rather than `.`. */
export function nonEmpty(value: string): string {
	if (value === "") throw new InvalidArgumentError("a value is required");
	return value;
}

/**
 * `path` as a repository-relative path, when it names a file inside `root` by
 * its filesystem path (absolute, or relative to the working directory).
 */
export function withinRoot(root: string, path: string): string | null {
	try {
		const rel = relative(realpathSync(root), realpathSync(resolve(path)));
		if (rel === "" || rel.startsWith(`..${sep}`) || rel === "..") return null;
		return rel.split(sep).join("/");
	} catch {
		return null;
	}
}

/** Text that must stay one Markdown list item. */
export function oneLine(value: string): string {
	const text = value.trim();
	if (text === "" || /[\r\n]/.test(text)) throw new InvalidArgumentError("one nonempty line is required");
	return text;
}

/** A deadline must be finite, positive, and safe for the platform's timer. */
export function positiveSeconds(value: string): number {
	const seconds = Number(value);
	if (!/^\d+(?:\.\d+)?$/.test(value) || !Number.isFinite(seconds) || seconds <= 0 || seconds * 1000 > 2_147_483_647) {
		throw new InvalidArgumentError("timeout must be positive seconds, at most 2147483.647");
	}
	return seconds;
}

/** The index of the first argument from `index` that is not a `--root`. */
export function skipRoot(argv: string[], index: number) {
	for (;;) {
		if (argv[index] === "--root") index += 2;
		else if (argv[index]?.startsWith("--root=")) index += 1;
		else return index;
	}
}

/** Whether `argv` runs `quest review` or one of its subcommands. */
export const reviews = (argv: string[]) => argv[skipRoot(argv, 0)] === "review";

/** `argv` with every `--root` before the command, where a program that reads its options only there finds it. */
function rootFirst(argv: string[]): string[] {
	const roots: string[] = [];
	const rest: string[] = [];
	for (let index = 0; index < argv.length; ) {
		if (argv[index] === "--") {
			rest.push(...argv.slice(index));
			break;
		}
		const next = skipRoot(argv, index);
		if (next === index) rest.push(argv[index++]!);
		else {
			roots.push(...argv.slice(index, next));
			index = next;
		}
	}
	return [...roots, ...rest];
}

/**
 * Stop option parsing before a gated executable, or the formatter's arguments after `fmt`, keeping their own flags
 * intact. Quest's global options still apply on either side of `gate` and `review`, and before `fmt`.
 */
export function argumentBoundary(argv: string[]): string[] {
	if (reviews(argv)) return rootFirst(argv);
	const index = skipRoot(argv, 0);
	// Every argument after fmt is the formatter's, a --root included; Quest's own goes before fmt.
	if (argv[index] === "fmt")
		return argv[index + 1] === "--" ? argv : [...argv.slice(0, index + 1), "--", ...argv.slice(index + 1)];
	if (argv[index] !== "gate") return argv;
	const command = gateBoundary(argv, index + 1);
	if (command === null || !argv[command] || argv[command].startsWith("-")) return argv;
	return [...argv.slice(0, command), "--", ...argv.slice(command)];
}

/** An ISO 8601 instant with its time zone, as epoch milliseconds. */
export function instant(value: string): number {
	const at = parseInstant(value);
	if (at === null) throw new InvalidArgumentError("give a time and zone, such as 2026-12-24T09:00:00Z");
	return at;
}

/** A `--timeout` duration in milliseconds. */
export function gateTimeout(value: string): number {
	const match = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/.exec(value);
	const factors = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };
	const ms = match ? Number(match[1]) * factors[(match[2] ?? "s") as keyof typeof factors] : NaN;
	if (!Number.isSafeInteger(ms) || ms <= 0 || ms > 2 ** 31 - 1)
		throw new InvalidArgumentError("expected a duration from 1ms to 2147483647ms, such as 90m or 2h");
	return ms;
}

/** Parses a positive, safe integer option named `name`. */
export function positiveInteger(name: string): (value: string) => number {
	return (value) => {
		const count = Number(value);
		if (!/^\d+$/.test(value) || !Number.isSafeInteger(count) || count <= 0) {
			throw new InvalidArgumentError(`${name} must be a positive safe integer`);
		}
		return count;
	};
}
