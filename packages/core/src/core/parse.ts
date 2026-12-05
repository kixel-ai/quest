// Strict field checks for the records `quest` sends, so a store never keeps one in part.

import { SIZES } from "./doc";

/**
 * A review level: a PR's size, one step down for low risk, one up for high risk, and one up per stall. No quest is
 * sized `XXS` or `XXL`, so those two are reachable only by that arithmetic.
 */
export const LEVELS = ["XXS", ...SIZES, "XXL"] as const;
export type Level = (typeof LEVELS)[number];

/** Checks that throw `malformed <what>: <field>` on any missing, extra, or ill-typed field. */
export function parser(what: string) {
	const fail = (field: string): never => {
		throw new Error(`malformed ${what}: ${field}`);
	};
	const isObject = (value: unknown): value is Record<string, unknown> =>
		typeof value === "object" && value !== null && !Array.isArray(value);
	const text = (value: unknown, field: string): string =>
		typeof value === "string" && value !== "" ? value : fail(field);
	const maybe = (value: unknown, field: string): string | null => (value === null ? null : text(value, field));
	const count = (value: unknown, field: string): number =>
		typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fail(field);
	const flag = (value: unknown, field: string): boolean => (typeof value === "boolean" ? value : fail(field));
	const instant = (value: unknown, field: string): string => {
		const at = text(value, field);
		const match = /^(\d{4})-(\d\d)-(\d\d)T\d\d:\d\d:\d\d(\.\d+)?Z$/.exec(at);
		if (!match || Number.isNaN(Date.parse(at))) return fail(field);
		const date = new Date(0);
		date.setUTCFullYear(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
		const valid = date.getUTCMonth() === Number(match[2]) - 1 && date.getUTCDate() === Number(match[3]);
		return valid ? at : fail(field);
	};
	const oneOf = <T extends string>(value: unknown, options: readonly T[], field: string): T =>
		options.includes(value as T) ? (value as T) : fail(field);
	const exact = (value: Record<string, unknown>, keys: string[], field: string) => {
		const extra = Object.keys(value).find((key) => !keys.includes(key));
		if (extra !== undefined) fail(`${field} has an unknown field ${extra}`);
	};
	/** A whole number from `min` to `max`. */
	const whole = (value: unknown, field: string, max = Number.MAX_SAFE_INTEGER, min = 0): number =>
		Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max
			? (value as number)
			: fail(field);
	const ordinal = (value: unknown, field: string): number => whole(value, field, Number.MAX_SAFE_INTEGER, 1);
	const repository = (value: unknown, field: string): string => {
		const name = text(value, field);
		return /^[a-z\d._-]+\/[a-z\d._-]+$/.test(name) ? name : fail(`${field} is not a lowercase owner/repo`);
	};
	const sha = (value: unknown, field: string): string =>
		typeof value === "string" && /^[0-9a-f]{40}$/.test(value)
			? value
			: fail(`${field} is not a full lowercase SHA`);
	const score = (value: unknown, field: string): number =>
		Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 10
			? (value as number)
			: fail(`${field} is not 0 to 10`);
	/** A round's id as `harness:session:round`, which a finding's outcome names by the same three fields. */
	const roundId = (value: unknown, field: string): string => {
		const id = text(value, field);
		return /^[^:\s]+:.+:[1-9]\d*$/.test(id) ? id : fail(`${field} is not harness:session:round`);
	};
	/** A line range as `start` and `end`, both null where none fits, else both from 1 with `end` no earlier. */
	const lines = (start: unknown, end: unknown, field: string): { start: number | null; end: number | null } => {
		const first = start === null ? null : ordinal(start, `${field}'s start`);
		const last = end === null ? null : ordinal(end, `${field}'s end`);
		if ((first === null) !== (last === null) || (first !== null && last !== null && last < first))
			fail(`${field}'s lines are not a range`);
		return { start: first, end: last };
	};
	return {
		fail,
		isObject,
		text,
		maybe,
		count,
		flag,
		instant,
		oneOf,
		exact,
		whole,
		pull: ordinal,
		repository,
		sha,
		ordinal,
		score,
		roundId,
		lines,
	};
}
