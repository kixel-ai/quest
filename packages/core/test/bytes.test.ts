import { expect, test } from "bun:test";
import { parseBytes } from "../src/bytes";

test("sizes read binary and decimal units", () => {
	const sizes: Record<string, number> = {
		"512M": 512 * 2 ** 20,
		"4G": 4 * 2 ** 30,
		"20GiB": 20 * 2 ** 30,
		"1.5K": 1536,
		"1KiB": 1024,
		"2T": 2 * 2 ** 40,
		"1TiB": 2 ** 40,
		"1KB": 1000,
		"3MB": 3e6,
		"0.5GB": 5e8,
		"2TB": 2e12,
	};
	for (const [text, bytes] of Object.entries(sizes)) expect([text, parseBytes(text)]).toEqual([text, bytes]);
});

test("a size without a unit, without a byte, or with anything else is refused", () => {
	const refused = [
		"",
		"4",
		"0G",
		"0.0001K",
		"-1G",
		"+1G",
		"1e3M",
		"4g",
		"4 G",
		" 4G",
		"4GB\n",
		"1P",
		"4B",
		"InfinityG",
		"99999T",
	];
	for (const text of refused) expect([text, parseBytes(text)]).toEqual([text, null]);
});
