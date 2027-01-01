import * as fc from "fast-check";
import { expect, test } from "vitest";
import { range } from "../src/nix/range";

const ETAG = '"etag"';
const ask = (size: number, headers: Record<string, string>, method = "GET", etag = ETAG) =>
	range(new Request("https://nix.kixel.quest/", { method, headers }), etag, size);

test("a byte range selects the positions RFC 9110 names", () => {
	const position = fc.option(fc.nat(24), { nil: null });
	fc.assert(
		fc.property(fc.nat(20), position, position, (size, first, last) => {
			const selected = Array.from({ length: size }, (_, at) => at).filter((at) =>
				first === null ? at >= size - (last ?? 0) : at >= first && (last === null || at <= last),
			);
			// No position at all, or a last before the first, is malformed and so ignored.
			const malformed = first === null ? last === null : last !== null && last < first;
			expect(ask(size, { Range: `bytes=${first ?? ""}-${last ?? ""}` })).toEqual(
				malformed ? null : selected.length === 0 ? "unsatisfiable" : { start: selected[0], end: selected.at(-1) },
			);
		}),
		{ numRuns: 2000 },
	);
});

test("a range is ignored off GET, when malformed or multiple, and unless If-Range strongly matches", () => {
	const headers = { Range: "bytes=1-2" };
	expect(ask(9, { ...headers, "If-Range": ETAG })).toEqual({ start: 1, end: 2 });
	expect(ask(9, headers, "HEAD")).toBeNull();
	for (const Range of ["bytes=0-1,3-4", "items=0-1", "bytes=a-1", "bytes 0-1"]) expect(ask(9, { Range })).toBeNull();
	expect(ask(9, { ...headers, "If-Range": '"other"' })).toBeNull();
	expect(ask(9, { ...headers, "If-Range": 'W/"etag"' }, "GET", 'W/"etag"')).toBeNull();
});
