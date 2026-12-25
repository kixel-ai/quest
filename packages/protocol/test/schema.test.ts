import { describe, expect, test } from "bun:test";
import { jsonSchemaErrors } from "@kixel-ai/quest-test-support/json-schema";
import { type Infer, type JsonSchema, parse, type Schema, SchemaError, s, toJsonSchema } from "../src/schema";

/** What `schema` says of `value`: the message its parse fails with, or null when it reads. */
function refusal(schema: Schema<unknown>, value: unknown, options?: Parameters<typeof parse>[3]): string | null {
	try {
		parse(schema, value, "post", options);
		return null;
	} catch (error) {
		if (!(error instanceof SchemaError)) throw error;
		return error.message;
	}
}

const session = s.object({
	id: s.text,
	level: s.optional(s.enum(["S", "M"])),
	note: s.nullable(s.string({ max: 5 })),
	rounds: s.array(s.object({ score: s.score, "a b": s.optional(s.boolean) }), { min: 1, max: 2 }),
	units: s.record(s.string({ pattern: /^[a-z]+$/, expected: "a unit" }), s.count),
});
const good: Infer<typeof session> = { id: "a", note: null, rounds: [{ score: 7 }], units: { build: 1.5 } };

describe("parse", () => {
	test("keeps a well-formed value exactly, leaving an absent optional field absent", () => {
		expect(parse(session, good, "post")).toStrictEqual(good);
		expect(parse(session, { ...good, level: undefined }, "post")).toStrictEqual(good);
	});

	test.each([
		["a wrong type", { ...good, id: 3 }, "id is not a string"],
		["an empty text", { ...good, id: "" }, "id is empty"],
		["a missing field", { ...good, id: undefined }, "id is missing"],
		["a null optional field", { ...good, level: null }, "level is not one of S, M"],
		["a long string", { ...good, note: "abcdef" }, "note is longer than 5 characters"],
		[
			"a nested field",
			{ ...good, rounds: [{ score: 1 }, { score: 11 }] },
			"rounds[1].score is not an integer from 0 to 10",
		],
		["a fraction", { ...good, rounds: [{ score: 1.5 }] }, "rounds[0].score is not an integer from 0 to 10"],
		["a nested extra field", { ...good, rounds: [{ score: 1, x: 1 }] }, "rounds[0] has an unknown field x"],
		["a key that is no identifier", { ...good, rounds: [{ score: 1, "a b": 1 }] }, 'rounds[0]["a b"] is not a boolean'],
		["too few items", { ...good, rounds: [] }, "rounds is empty"],
		["too many items", { ...good, rounds: Array(3).fill({ score: 1 }) }, "rounds holds more than 2 items"],
		["a record's key", { ...good, units: { B: 1 } }, "units.B is not a unit"],
		["a record's value", { ...good, units: { build: -1 } }, "units.build is not a number of at least 0"],
		["a list for an object", [], "it is not an object"],
	])("names the field that holds %s", (_, value, problem) => {
		expect(refusal(session, value)).toBe(`malformed post: ${problem}`);
	});

	test("refuses NaN, infinities, and integers past what a double holds", () => {
		for (const value of [Number.NaN, Number.POSITIVE_INFINITY, "1", null])
			expect(refusal(s.number(), value)).not.toBeNull();
		expect(refusal(s.integer(), 2 ** 53)).not.toBeNull();
	});

	test("an unknown field fails at any depth unless the parse is lax or the object keeps it, and lax drops it", () => {
		const nested = { ...good, extra: 1, rounds: [{ score: 7, extra: 1 }] };
		expect(refusal(session, nested)).toBe("malformed post: it has an unknown field extra");
		expect(parse(session, nested, "post", { strict: false })).toStrictEqual(good);
		const kept = s.object({ id: s.text }, { passthrough: true });
		expect(parse(kept, { extra: 1, id: "a" }, "post")).toEqual({ extra: 1, id: "a" } as Infer<typeof kept>);
	});

	test("an inherited or prototype-named key is no field", () => {
		expect(refusal(session, Object.create(good))).toBe("malformed post: id is missing");
		expect(refusal(session, JSON.parse('{"__proto__":{"id":"a"}}'))).toBe(
			"malformed post: it has an unknown field __proto__",
		);
		expect(refusal(session, { ...good, toString: 1 })).toBe("malformed post: it has an unknown field toString");
	});

	test("a default fills an absent field, and an ignored one is checked, then dropped", () => {
		const schema = s.object({ list: s.default(s.array(s.text), []), old: s.ignored(s.literal(null)) });
		expect(parse(schema, { old: null }, "post")).toStrictEqual({ list: [] });
		expect(refusal(schema, { old: 1 })).toBe("malformed post: old is not null");
	});

	test("a union reads the member its tag names, so an error is that member's", () => {
		const shape = s.union(
			s.object({ kind: s.literal("circle"), radius: s.count }),
			s.object({ kind: s.enum(["square", "line"]), side: s.count }),
		);
		expect(parse(shape, { kind: "line", side: 1 }, "post")).toEqual({ kind: "line", side: 1 });
		expect(refusal(shape, { kind: "circle", side: 1 })).toBe("malformed post: it has an unknown field side");
		expect(refusal(shape, { kind: "blob" })).toBe("malformed post: kind is not one of circle, square, line");
		expect(refusal(shape, {})).toBe("malformed post: kind is missing");
	});

	test("an untagged union reports the member that read furthest, at its own path", () => {
		const either = s.object({
			record: s.union(
				s.object({ url: s.string(), post: s.object({ id: s.ordinal }) }),
				s.object({ skipped: s.string() }),
			),
		});
		expect(parse(either, { record: { skipped: "why" } }, "post")).toEqual({ record: { skipped: "why" } });
		expect(refusal(either, { record: { url: "u", post: { id: 0 } } })).toBe(
			"malformed post: record.post.id is not an integer of at least 1",
		);
	});

	test("a repeated item, an impossible day, and a stale instant are refused", () => {
		expect(refusal(s.array(s.text, { unique: (item) => item.toLowerCase() }), ["a", "b", "A"])).toBe(
			"malformed post: [2] appears twice",
		);
		expect(refusal(s.instant, "2024-02-29T10:00:00Z")).toBeNull();
		for (const bad of ["2026-02-29T10:00:00Z", "2026-02-20T25:00:00Z", "2026-02-20T10:00:00+00:00", "2026-02-20"])
			expect(refusal(s.instant, bad)).not.toBeNull();
		const now = Date.parse("2026-11-08T00:00:00Z");
		const week = s.recent(7 * 86_400_000, 1000);
		expect(refusal(week, "2026-11-01T00:00:00Z", { now })).toBeNull();
		for (const stale of ["2026-10-31T23:59:59Z", "2026-11-08T00:00:02Z"])
			expect(refusal(week, stale, { now })).toBe("malformed post: it is not within the last 7 days");
	});
});

describe("toJsonSchema", () => {
	test("writes the strict schema a structured reply is held to", () => {
		expect(toJsonSchema(session)).toEqual({
			type: "object",
			additionalProperties: false,
			required: ["id", "note", "rounds", "units"],
			properties: {
				id: { type: "string", minLength: 1 },
				level: { type: "string", enum: ["S", "M"] },
				note: { type: ["string", "null"], maxLength: 5 },
				rounds: {
					type: "array",
					minItems: 1,
					maxItems: 2,
					items: {
						type: "object",
						additionalProperties: false,
						required: ["score"],
						properties: { score: { type: "integer", minimum: 0, maximum: 10 }, "a b": { type: "boolean" } },
					},
				},
				units: {
					type: "object",
					propertyNames: { type: "string", pattern: "^[a-z]+$" },
					additionalProperties: { type: "number", minimum: 0 },
				},
			},
		});
	});

	test("requires a defaulted field, omits an ignored one, and lists null in a nullable enum", () => {
		expect(
			toJsonSchema(
				s.object({
					list: s.default(s.array(s.text), []),
					old: s.ignored(),
					arm: s.nullable(s.enum(["A"])),
					at: s.nullable(s.object({})),
				}),
			),
		).toEqual({
			type: "object",
			additionalProperties: false,
			required: ["list", "arm", "at"],
			properties: {
				list: { type: "array", items: { type: "string", minLength: 1 } },
				arm: { type: ["string", "null"], enum: ["A", null] },
				at: {
					anyOf: [{ type: "object", additionalProperties: false, required: [], properties: {} }, { type: "null" }],
				},
			},
		});
	});
});

/** A seeded generator (mulberry32), so a failure reproduces from the seed its message names. */
function random(seed: number) {
	let state = seed;
	const next = () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
	};
	const int = (max: number) => Math.floor(next() * max);
	return { int, pick: <T>(items: readonly T[]): T => items[int(items.length)]! };
}
type Random = ReturnType<typeof random>;

/** A schema with a generator of the values it takes. */
type Sample = { schema: Schema<unknown>; value: () => unknown };

const KEYS = ["a", "b", "c d", "constructor"];

function sample(rng: Random, depth: number): Sample {
	const kind = rng.int(depth === 0 ? 6 : 10);
	const inner = () => sample(rng, depth - 1);
	switch (kind) {
		case 0:
			return { schema: s.string({ min: 1, max: 3 }), value: () => rng.pick(["x", "yy", "zzz"]) };
		case 1:
			return { schema: s.integer({ min: -2, max: 9 }), value: () => rng.int(12) - 2 };
		case 2:
			return { schema: s.number({ min: 0 }), value: () => rng.int(9) / 2 };
		case 3:
			return { schema: s.boolean, value: () => rng.int(2) === 0 };
		case 4:
			return { schema: s.enum(["on", "off"]), value: () => rng.pick(["on", "off"]) };
		case 5:
			return { schema: s.literal(7), value: () => 7 };
		case 6: {
			const { schema, value } = inner();
			return { schema: s.nullable(schema), value: () => (rng.int(3) === 0 ? null : value()) };
		}
		case 7: {
			const { schema, value } = inner();
			return {
				schema: s.array(schema, { min: 1, max: 3 }),
				value: () => Array.from({ length: 1 + rng.int(3) }, value),
			};
		}
		case 8: {
			const members = [inner(), inner()];
			return { schema: s.union(...members.map((each) => each.schema)), value: () => rng.pick(members).value() };
		}
		default: {
			const fields = KEYS.slice(0, 1 + rng.int(KEYS.length)).map((key) => ({
				key,
				...inner(),
				optional: rng.int(3) === 0,
			}));
			const schema = s.object(
				Object.fromEntries(fields.map((each) => [each.key, each.optional ? s.optional(each.schema) : each.schema])),
			);
			const value = () =>
				Object.fromEntries(
					fields.filter((each) => !each.optional || rng.int(2) === 0).map((each) => [each.key, each.value()]),
				);
			return { schema, value };
		}
	}
}

/** `value` with one place in it replaced, dropped, or given an extra field. */
function broken(rng: Random, value: unknown): unknown {
	if (typeof value === "object" && value !== null && rng.int(4) > 0) {
		const copy = structuredClone(value) as Record<string, unknown>;
		const keys = Object.keys(copy);
		const key =
			keys.length > 0 && rng.int(5) > 0 ? rng.pick(keys) : Array.isArray(value) ? String(keys.length) : "extra";
		if (rng.int(4) === 0 && !Array.isArray(value)) delete copy[key];
		else copy[key] = broken(rng, copy[key]);
		return copy;
	}
	return rng.pick<unknown>([null, "", "x", "long", "on", -3, 0, 7, 1.5, 99, true, [], {}]);
}

test("over random schemas, a parse returns what it takes, and takes exactly what the JSON Schema does", () => {
	let refused = 0;
	for (let seed = 1; seed <= 3000; seed++) {
		const rng = random(seed);
		const { schema, value } = sample(rng, 3);
		const json: JsonSchema = toJsonSchema(schema);
		const valid = value();
		expect(parse(schema, valid, "post"), `seed ${seed}`).toStrictEqual(valid);
		for (const each of [valid, ...Array.from({ length: 4 }, () => broken(rng, valid))]) {
			const errors = jsonSchemaErrors(each, json);
			const message = refusal(schema, each);
			expect(message === null, `seed ${seed}: ${JSON.stringify(each)}: ${message ?? errors.join("; ")}`).toBe(
				errors.length === 0,
			);
			if (message !== null) refused++;
		}
	}
	expect(refused).toBeGreaterThan(1000);
});
