// Byte sizes as people write them, for `quest gate --memory` and a task's `memory` in quest.toml.

const UNITS: Record<string, number> = Object.fromEntries(
	["K", "M", "G", "T"].flatMap((prefix, index) => [
		[prefix, 1024 ** (index + 1)],
		[`${prefix}iB`, 1024 ** (index + 1)],
		[`${prefix}B`, 1000 ** (index + 1)],
	]),
);

/** What `parseBytes` takes, for an error to name. */
export const BYTES_EXPECTED = "expected a positive size with a unit, such as 512M, 4G, or 20GiB";

/** `text` in whole bytes: `K`, `M`, `G`, and `T`, with or without `iB`, are powers of 1024, and `KB` to `TB` of 1000. */
export function parseBytes(text: string): number | null {
	const [, count, unit] = /^(\d+(?:\.\d+)?)([KMGT](?:i?B)?)$/.exec(text) ?? [];
	const bytes = Math.floor(Number(count) * UNITS[unit!]!);
	return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null;
}
