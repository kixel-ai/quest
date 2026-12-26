// Declarative schemas: one definition gives a TypeScript type (`Infer`), a strict runtime parser whose errors name the
// failing field's path (`parse`), and a JSON Schema (`toJsonSchema`).

import { SIZES, type Size, storedSize } from "./constants";

/** A JSON Schema node. */
export type JsonSchema = { readonly [keyword: string]: unknown };

/** What a value of type `T` looks like: how to read one, and its JSON Schema. */
export interface Schema<T> {
	/** Read `value`, failing through `at` on a mismatch. Call {@link parse} instead. */
	read(value: unknown, at: At): T;
	json(): JsonSchema;
	/** The only values it takes, on a literal or enum, by which a union picks its member. */
	readonly values?: readonly unknown[];
	/** Its fields, on an object. */
	readonly shape?: Shape;
	/** What an absent field reads as, on a defaulted one. */
	readonly fallback?: { value: T };
	/** Whether an object may leave the field out, or takes it only to drop it. */
	readonly presence?: "optional" | "ignored";
}

/** An object's fields by name. */
export type Shape = { readonly [key: string]: Schema<unknown> };

/** A field an object may leave out. */
export interface Optional<T> extends Schema<T> {
	readonly presence: "optional";
}

/** A field an object takes but drops, and its JSON Schema leaves out. */
export interface Ignored extends Schema<unknown> {
	readonly presence: "ignored";
}

/** An object schema, whose `shape` another can spread. */
export interface ObjectSchema<P extends Shape> extends Schema<Fields<P>> {
	readonly shape: P;
}

/** The type a schema reads. */
export type Infer<S> = S extends Schema<infer T> ? T : never;

type Flat<T> = { [K in keyof T]: T[K] };

/** The object type a shape reads. */
type Fields<P extends Shape> = Flat<
	{ -readonly [K in keyof P as P[K] extends Optional<unknown> | Ignored ? never : K]: Infer<P[K]> } & {
		-readonly [K in keyof P as P[K] extends Optional<unknown> ? K : never]?: Infer<P[K]>;
	}
>;

/** A key of an object, or an index of a list. */
type Key = string | number;

/** The error {@link parse} throws, naming the field that failed. */
export class SchemaError extends Error {
	constructor(
		label: string,
		/** The failing field, as `sessions[0].rounds[1].score`; empty for the whole value. */
		readonly path: string,
		/** How many keys deep it is. */
		readonly depth: number,
		problem: string,
	) {
		super(`malformed ${label}: ${path || "it"} ${problem}`);
	}
}

const render = (keys: readonly Key[]): string =>
	keys.reduce<string>((path, key) => {
		if (typeof key === "number") return `${path}[${key}]`;
		if (!/^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(key)) return `${path}[${JSON.stringify(key)}]`;
		return path === "" ? key : `${path}.${key}`;
	}, "");

/** Where a parse is: what a refinement fails through. */
export class At {
	/** The path to the value being read. */
	readonly keys: Key[] = [];

	constructor(
		private readonly label: string,
		/** Whether an unknown field fails, rather than being dropped. */
		readonly strict: boolean,
		private readonly clock: number | undefined,
	) {}

	/** Fail the field `keys` name under the value being read, as `<path> <problem>`. */
	fail(problem: string, ...keys: Key[]): never {
		const path = [...this.keys, ...keys];
		throw new SchemaError(this.label, render(path), path.length, problem);
	}

	/** The time, epoch ms, that {@link parse} was given. */
	get now(): number {
		if (this.clock === undefined) throw new Error(`parsing a ${this.label} needs the time`);
		return this.clock;
	}

	/** Read `value`, which `key` holds. */
	in<T>(key: Key, schema: Schema<T>, value: unknown): T {
		this.keys.push(key);
		const read = schema.read(value, this);
		this.keys.pop();
		return read;
	}
}

interface ParseOptions {
	/** False drops an unknown field instead of failing on it. */
	strict?: boolean;
	/** The time, epoch ms, for a schema that bounds an instant by it. */
	now?: number;
}

/** Read `value` as `schema`, or throw a {@link SchemaError}: `malformed <label>: <path> <problem>`. */
export const parse = <T>(schema: Schema<T>, value: unknown, label: string, options: ParseOptions = {}): T =>
	schema.read(value, new At(label, options.strict ?? true, options.now));

/**
 * The JSON Schema of what `schema` reads. Every object refuses unknown fields unless it keeps them, and requires each
 * field that is not optional, as strict structured output does. What a refinement checks is left out.
 */
export const toJsonSchema = (schema: Schema<unknown>): JsonSchema => schema.json();

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

interface Bounds {
	min?: number;
	max?: number;
}

function within({ min, max }: Bounds): string {
	if (min !== undefined && max !== undefined) return ` from ${min} to ${max}`;
	if (min !== undefined) return ` of at least ${min}`;
	return max === undefined ? "" : ` of at most ${max}`;
}

const numeric = (type: "integer" | "number", bounds: Bounds, valid: (value: number) => boolean): Schema<number> => {
	const { min = -Infinity, max = Infinity } = bounds;
	return {
		read: (value, at) =>
			typeof value === "number" && valid(value) && value >= min && value <= max
				? value
				: at.fail(`is not ${type === "integer" ? "an integer" : "a number"}${within(bounds)}`),
		json: () => ({
			type,
			...(bounds.min !== undefined && { minimum: bounds.min }),
			...(bounds.max !== undefined && { maximum: bounds.max }),
		}),
	};
};

/** A safe integer. */
const integer = (bounds: Bounds = {}) => numeric("integer", bounds, Number.isSafeInteger);

/** A finite number. */
const number = (bounds: Bounds = {}) => numeric("number", bounds, Number.isFinite);

interface StringOptions extends Bounds {
	pattern?: RegExp;
	/** What the pattern takes, as an error says a value is not it. */
	expected?: string;
}

/** A string, of `min` to `max` characters. */
function string({ min = 0, max = Infinity, pattern, expected = "well formed" }: StringOptions = {}): Schema<string> {
	return {
		read(value, at) {
			if (typeof value !== "string") return at.fail("is not a string");
			if (value.length < min) return at.fail(min === 1 ? "is empty" : `is shorter than ${min} characters`);
			if (value.length > max) return at.fail(`is longer than ${max} characters`);
			return pattern === undefined || pattern.test(value) ? value : at.fail(`is not ${expected}`);
		},
		json: () => ({
			type: "string",
			...(min > 0 && { minLength: min }),
			...(max < Infinity && { maxLength: max }),
			...(pattern && { pattern: pattern.source }),
		}),
	};
}

const boolean: Schema<boolean> = {
	read: (value, at) => (typeof value === "boolean" ? value : at.fail("is not a boolean")),
	json: () => ({ type: "boolean" }),
};

/** Any JSON value. */
const unknown: Schema<unknown> = { read: (value) => value, json: () => ({}) };

/** Exactly `only`. */
const literal = <const T extends string | number | boolean | null>(only: T): Schema<T> => ({
	read: (value, at) => (value === only ? only : at.fail(`is not ${JSON.stringify(only)}`)),
	json: () => (only === null ? { type: "null" } : { type: typeof only, enum: [only] }),
	values: [only],
});

/** One of `values`. */
const oneOf = <const T extends string>(values: readonly T[]): Schema<T> => ({
	read: (value, at) => (values.includes(value as T) ? (value as T) : at.fail(`is not one of ${values.join(", ")}`)),
	json: () => ({ type: "string", enum: values }),
	values,
});

/** `schema` or null. */
const nullable = <T>(schema: Schema<T>): Schema<T | null> => ({
	read: (value, at) => (value === null ? null : schema.read(value, at)),
	json() {
		const json = schema.json();
		if (typeof json.type !== "string" || json.type === "object" || json.type === "array")
			return { anyOf: [json, { type: "null" }] };
		return {
			...json,
			type: [json.type, "null"],
			...(Array.isArray(json.enum) && { enum: [...json.enum, null] }),
		};
	},
});

/** A field an object may leave out, which stays absent. */
const optional = <T>(schema: Schema<T>): Optional<T> => ({ ...schema, presence: "optional" });

/** A field an object may leave out, read then as `value`. Its JSON Schema still requires it. */
const defaulted = <T>(schema: Schema<T>, value: T): Schema<T> => ({ ...schema, fallback: { value } });

/** A field an object may hold, by default of any value, which is dropped and its JSON Schema leaves out. */
const ignored = (schema: Schema<unknown> = unknown): Ignored => ({ ...schema, presence: "ignored" });

interface ObjectOptions {
	/** Keep an unknown field as it is, instead of failing on it. */
	passthrough?: boolean;
}

/** An object of exactly `shape`'s fields. */
function object<P extends Shape>(shape: P, { passthrough = false }: ObjectOptions = {}): ObjectSchema<P> {
	const fields = Object.entries(shape);
	const listed = fields.filter(([, field]) => field.presence !== "ignored");
	return {
		shape,
		read(value, at) {
			if (!isObject(value)) return at.fail("is not an object");
			if (at.strict && !passthrough) {
				const extra = Object.keys(value).find((key) => !Object.hasOwn(shape, key));
				if (extra !== undefined) return at.fail(`has an unknown field ${extra}`);
			}
			// Kept in its own order, so what was saved reads back byte for byte.
			const parsed: Record<string, unknown> = passthrough ? { ...value } : {};
			for (const [key, field] of fields) {
				const held = Object.hasOwn(value, key) ? value[key] : undefined;
				if (held !== undefined) {
					const read = at.in(key, field, held);
					if (field.presence === "ignored") delete parsed[key];
					else parsed[key] = read;
				} else if (field.fallback) parsed[key] = field.fallback.value;
				else if (field.presence === undefined) return at.fail("is missing", key);
			}
			return parsed as Fields<P>;
		},
		json: () => ({
			type: "object",
			additionalProperties: passthrough,
			required: listed.filter(([, field]) => field.presence === undefined).map(([key]) => key),
			properties: Object.fromEntries(listed.map(([key, field]) => [key, field.json()])),
		}),
	};
}

type RecordOf<K extends string, T> = string extends K ? Record<string, T> : Partial<Record<K, T>>;

/** An object of any number of fields, up to `max`, each named by `key` and holding `schema`. */
const record = <K extends string, T>(
	key: Schema<K>,
	schema: Schema<T>,
	{ max = Infinity }: { max?: number } = {},
): Schema<RecordOf<K, T>> => ({
	read(value, at) {
		if (!isObject(value)) return at.fail("is not an object");
		const entries = Object.entries(value);
		if (entries.length > max) return at.fail(`holds more than ${max} fields`);
		return Object.fromEntries(
			entries.map(([name, held]) => [at.in(name, key, name), at.in(name, schema, held)]),
		) as RecordOf<K, T>;
	},
	json: () => ({
		type: "object",
		additionalProperties: schema.json(),
		propertyNames: key.json(),
		...(max < Infinity && { maxProperties: max }),
	}),
});

interface ArrayOptions<T> extends Bounds {
	/** What no two items may share. */
	unique?: (item: T) => unknown;
}

/** A list of `min` to `max` items. */
const array = <T>(item: Schema<T>, { min = 0, max = Infinity, unique }: ArrayOptions<T> = {}): Schema<T[]> => ({
	read(value, at) {
		if (!Array.isArray(value)) return at.fail("is not a list");
		if (value.length < min) return at.fail(min === 1 ? "is empty" : `holds fewer than ${min} items`);
		if (value.length > max) return at.fail(`holds more than ${max} items`);
		const items = value.map((each: unknown, index) => at.in(index, item, each));
		if (unique) {
			const seen = new Set<unknown>();
			for (const [index, each] of items.entries())
				if (seen.size === seen.add(unique(each)).size) return at.fail("appears twice", index);
		}
		return items;
	},
	json: () => ({
		type: "array",
		items: item.json(),
		...(min > 0 && { minItems: min }),
		...(max < Infinity && { maxItems: max }),
	}),
});

/** The field whose values tell every one of `members` apart, if they are objects with one. */
function tagOf(members: readonly Schema<unknown>[]): string | undefined {
	return Object.keys(members[0]?.shape ?? {}).find((key) => {
		const values = members.map((member) => member.shape?.[key]?.values);
		if (!values.every((each) => each !== undefined)) return false;
		const all = values.flat();
		return new Set(all).size === all.length;
	});
}

/**
 * Any of `members`. Where one field's literals tell them apart, that field picks the member to read, so an error names
 * the field it malforms; otherwise the first that reads wins, and an error is the one that got deepest.
 */
function union<const M extends readonly Schema<unknown>[]>(...members: M): Schema<Infer<M[number]>> {
	const tag = tagOf(members);
	const json = () => ({ anyOf: members.map((member) => member.json()) });
	if (tag !== undefined)
		return {
			read(value, at) {
				if (!isObject(value)) return at.fail("is not an object");
				const member = members.find((each) => each.shape![tag]!.values!.includes(value[tag]));
				if (member) return member.read(value, at) as Infer<M[number]>;
				if (value[tag] === undefined) return at.fail("is missing", tag);
				return at.fail(`is not one of ${members.flatMap((each) => each.shape![tag]!.values!).join(", ")}`, tag);
			},
			json,
		};
	return {
		read(value, at) {
			const depth = at.keys.length;
			let deepest: SchemaError | undefined;
			for (const member of members) {
				try {
					return member.read(value, at) as Infer<M[number]>;
				} catch (error) {
					if (!(error instanceof SchemaError)) throw error;
					at.keys.length = depth;
					if (!deepest || error.depth > deepest.depth) deepest = error;
				}
			}
			throw deepest;
		},
		json,
	};
}

/** `present` for an object that holds `key`, else `absent`. */
const having = <T, U>(key: string, present: Schema<T>, absent: Schema<U>): Schema<T | U> => ({
	read: (value, at) => (isObject(value) && value[key] !== undefined ? present : absent).read(value, at),
	json: () => ({ anyOf: [present.json(), absent.json()] }),
});

/** `schema`, then `check`, which fails through `at` on a value its JSON Schema cannot rule out. */
const refine = <T>(schema: Schema<T>, check: (value: T, at: At) => void): Schema<T> => ({
	...schema,
	read(value, at) {
		const read = schema.read(value, at);
		check(read, at);
		return read;
	},
});

/** What `change` makes of a value `schema` reads. Its JSON Schema stays `schema`'s. */
const transform = <T, U>(schema: Schema<T>, change: (value: T, at: At) => U): Schema<U> => ({
	read: (value, at) => change(schema.read(value, at), at),
	json: schema.json,
	shape: schema.shape,
});

/** Every field of `shape`, each one an object may leave out. */
const partial = <P extends Shape>(shape: P) =>
	Object.fromEntries(Object.entries(shape).map(([key, field]) => [key, optional(field)])) as {
		[K in keyof P]: Optional<Infer<P[K]>>;
	};

/** `schema`, reading what `change` makes of the raw value, as to read a retired spelling. */
const preprocess = <T>(change: (value: unknown) => unknown, schema: Schema<T>): Schema<T> => ({
	...schema,
	read: (value, at) => schema.read(change(value), at),
});

/** A non-empty string. */
const text = string({ min: 1 });

/** A finite number from 0. */
const count = number({ min: 0 });

/** A whole number from 0. */
const whole = integer({ min: 0 });

/** A whole number from 1, such as a GitHub ID or a place in a list. */
const ordinal = integer({ min: 1 });

/** A PR number, which a UInt32 column holds. */
const pull = integer({ min: 1, max: 0xffffffff });

/** A full commit SHA. */
const sha = string({ pattern: /^[0-9a-f]{40}$/, expected: "a full lowercase SHA" });

/** A SHA-256 digest. */
const sha256 = string({ pattern: /^[0-9a-f]{64}$/, expected: "a lowercase SHA-256 hash" });

/** A repository as `owner/repo`. */
const repository = string({ pattern: /^[a-z\d._-]+\/[a-z\d._-]+$/, expected: "a lowercase owner/repo" });

/** A review score. */
const score = integer({ min: 0, max: 10 });

/** A round's id as `harness:session:round`, which a finding's outcome names by the same three fields. */
const roundId = string({ pattern: /^[^:\s]+:.+:[1-9]\d*$/, expected: "harness:session:round" });

const INSTANT = /^(\d{4})-(\d\d)-(\d\d)T\d\d:\d\d:\d\d(\.\d+)?Z$/;

/** A real instant, ISO 8601 UTC. */
const instant: Schema<string> = {
	read(value, at) {
		const match = typeof value === "string" ? INSTANT.exec(value) : null;
		if (!match || Number.isNaN(Date.parse(match[0]))) return at.fail("is not an ISO 8601 UTC instant");
		// Date.parse rolls a day past its month's end, such as 30 February, into the next month.
		const date = new Date(0);
		date.setUTCFullYear(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
		return date.getUTCMonth() === Number(match[2]) - 1 && date.getUTCDate() === Number(match[3])
			? match[0]
			: at.fail("is not a day of the calendar");
	},
	json: () => ({ type: "string", format: "date-time" }),
};

/** The first and last instants a ClickHouse DateTime64 column holds, epoch ms. */
export const DATETIME64 = [Date.parse("1900-01-01T00:00:00Z"), Date.parse("2299-12-31T23:59:59.999Z")] as const;

/** An instant a DateTime64 column holds. */
const stored: Schema<string> = refine(instant, (value, at) => {
	const ms = Date.parse(value);
	if (ms < DATETIME64[0] || ms > DATETIME64[1]) at.fail("is out of range");
});

/** An instant at most `age` ms before the parse's `now` and `skew` ms after it. */
const recent = (age: number, skew: number): Schema<string> =>
	refine(instant, (value, at) => {
		const ms = Date.parse(value);
		if (ms < at.now - age || ms > at.now + skew) at.fail(`is not within the last ${age / 86_400_000} days`);
	});

/** One line, not blank, of at most `max` characters. */
const line = (max: number): Schema<string> =>
	refine(string({ min: 1, max }), (value, at) => {
		if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)) at.fail("is not one line");
	});

/** {@link line}, once trimmed. */
const trimmed = (max: number): Schema<string> =>
	preprocess((value) => (typeof value === "string" ? value.trim() : value), line(max));

/** A quest size, reading a retired one as the size it became. */
const size: Schema<Size> = preprocess(storedSize, oneOf(SIZES));

/** The fields of a line range: both null where none fits. Refine their object with {@link range}. */
const lines = { start: nullable(ordinal), end: nullable(ordinal) };

/** Refuse a line range with one end, or that ends before it starts. */
function range({ start, end }: { start: number | null; end: number | null }, at: At): void {
	if ((start === null) !== (end === null) || (start !== null && end !== null && end < start))
		at.fail("has lines that are not a range");
}

/** Refuse an interval that ends before it starts. */
function ordered({ start, end }: { start: string; end: string }, at: At): void {
	if (Date.parse(end) < Date.parse(start)) at.fail("ends before it starts");
}

/** The schema combinators, and the atoms the wire formats share. */
export const s = {
	object,
	record,
	array,
	string,
	integer,
	number,
	boolean,
	unknown,
	literal,
	enum: oneOf,
	nullable,
	optional,
	default: defaulted,
	ignored,
	union,
	having,
	refine,
	transform,
	preprocess,
	partial,
	text,
	count,
	whole,
	ordinal,
	pull,
	sha,
	sha256,
	repository,
	score,
	roundId,
	instant,
	stored,
	recent,
	line,
	trimmed,
	size,
	lines,
	range,
	ordered,
};
