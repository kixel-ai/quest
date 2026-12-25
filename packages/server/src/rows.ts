// The rows endpoints write, and what ClickHouse's column types hold that the core parsers allow (a whole token count, a PR
// number that fits UInt32, an instant DateTime64 can store): an endpoint checks its fields here as it maps them, following
// the column comments in migrations/, so a post ClickHouse would refuse is the sender's 400 rather than a 502 its retries
// repeat forever.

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

// DateTime64's range, and DateTime's, which the epoch-second columns use.
const DATETIME64 = [Date.parse("1900-01-01T00:00:00Z"), Date.parse("2299-12-31T23:59:59.999Z")] as const;
const DATETIME = [0, 0xffffffff * 1000] as const;

export function instant(iso: string, field: string, [min, max]: readonly [number, number] = DATETIME64): string {
	const at = Date.parse(iso);
	if (!(at >= min && at <= max)) throw new Unfit(`${field} is out of range`);
	return iso;
}

/** Epoch seconds as an ISO 8601 instant a DateTime column holds. */
export const seconds = (epoch: number, field: string): string =>
	instant(new Date(epoch * 1000).toISOString(), field, DATETIME);
