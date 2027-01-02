// The checks and types of command-line arguments that several commands share.

import { realpathSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { BYTES_EXPECTED, parseBytes } from "@kixel-ai/quest-core/bytes";
import { gateBoundary } from "@kixel-ai/quest-core/wrappers";
import { InvalidArgumentError } from "commander";
import { envSessions } from "../sys/session";

/** A failure the user caused rather than the command, reported as a usage error. */
export class UsageError extends Error {}

/** Require the user's explicit attestation for a human-only override in an agent session. */
export function requireUserAsked(
	env: NodeJS.ProcessEnv,
	what: string,
	platform: NodeJS.Platform = process.platform,
): void {
	if (envSessions(env).length === 0 || env.QUEST_USER_ASKED === "1") return;
	const hint = platform === "win32" ? " In PowerShell, set $env:QUEST_USER_ASKED = '1' for this command." : "";
	throw new UsageError(
		`${what} requires QUEST_USER_ASKED=1 in an agent session after the user explicitly asks.${hint}`,
	);
}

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

/** Whether `argv` runs `quest audit` or one of its subcommands. */
export const audits = (argv: string[]) => argv[skipRoot(argv, 0)] === "audit";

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
	if (reviews(argv) || audits(argv)) return rootFirst(argv);
	const index = skipRoot(argv, 0);
	// Every argument after fmt is the formatter's, a --root included; Quest's own goes before fmt.
	if (argv[index] === "fmt")
		return argv[index + 1] === "--" ? argv : [...argv.slice(0, index + 1), "--", ...argv.slice(index + 1)];
	if (argv[index] !== "gate") return argv;
	const command = gateBoundary(argv, index + 1);
	if (command === null || !argv[command] || argv[command].startsWith("-")) return argv;
	return [...argv.slice(0, command), "--", ...argv.slice(command)];
}

/**
 * `text` as epoch ms when it is an ISO 8601 date and time with an explicit `Z` or offset on a real calendar day, else
 * null: `Date.parse` alone takes a bare date as UTC midnight, a time without an offset as this host's, and rolls an
 * impossible day such as February 30 into the next month.
 */
export function parseInstant(text: string): number | null {
	const match =
		/^(\d{4})-(\d\d)-(\d\d)T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/.exec(text);
	if (!match) return null;
	const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
	const date = new Date(0);
	date.setUTCFullYear(year, month - 1, day);
	if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
	const at = Date.parse(text);
	return Number.isNaN(at) ? null : at;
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
	const exact = match ? Number(match[1]) * factors[(match[2] ?? "s") as keyof typeof factors] : NaN;
	// Multiplying a decimal can miss a whole millisecond by a rounding error, as 2.01 * 1000 does.
	const ms = Number(exact.toFixed(3));
	if (!Number.isSafeInteger(ms) || ms <= 0 || ms > 2 ** 31 - 1)
		throw new InvalidArgumentError("expected a duration from 1ms to 2147483647ms, such as 90m or 2h");
	return ms;
}

/** A `--memory` size in bytes. */
export function byteSize(value: string): number {
	const bytes = parseBytes(value);
	if (bytes === null) throw new InvalidArgumentError(BYTES_EXPECTED);
	return bytes;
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

/** The hosts `--hosts` lists. */
export function hostList(value: string): string[] {
	const found = value.split(",").map((host) => host.trim());
	// A leading dash would reach ssh as an option.
	if (found.some((host) => !/^[^\s-]\S*$/.test(host)))
		throw new InvalidArgumentError("give local or SSH destinations, separated by commas");
	if (new Set(found).size !== found.length) throw new InvalidArgumentError("give each host once");
	return found;
}
