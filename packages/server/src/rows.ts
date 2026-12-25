// The rows endpoints write, and what ClickHouse's column types hold that the core parsers allow (a whole token count, a PR
// number that fits UInt32, an instant DateTime64 can store): an endpoint checks its fields here as it maps them, following
// the column comments in migrations/, so a post ClickHouse would refuse is the sender's 400 rather than a 502 its retries
// repeat forever.

import { DATETIME64 } from "@kixel-ai/quest-protocol/schema";

/** Rows to insert, by table. */
export type Rows = Record<string, Record<string, unknown>[]>;

/** A post the core parser took but a column cannot hold. */
export class Unfit extends Error {}

const whole =
	(max: number) =>
	(value: number, field: string): number => {
		if (!Number.isSafeInteger(value) || value < 0 || value > max)
			throw new Unfit(`${field} is not a whole number to ${max}`);
		return value;
	};
export const u16 = whole(0xffff);
export const u32 = whole(0xffffffff);
export const u64 = whole(Number.MAX_SAFE_INTEGER);

// DateTime's range, which the epoch-second columns use.
const DATETIME = [0, 0xffffffff * 1000] as const;

export function instant(iso: string, field: string, [min, max]: readonly [number, number] = DATETIME64): string {
	const at = Date.parse(iso);
	if (!(at >= min && at <= max)) throw new Unfit(`${field} is out of range`);
	return iso;
}

/** Epoch seconds as an ISO 8601 instant a DateTime column holds. */
export const seconds = (epoch: number, field: string): string =>
	instant(new Date(epoch * 1000).toISOString(), field, DATETIME);
