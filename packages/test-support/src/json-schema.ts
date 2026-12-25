// The part of JSON Schema that Quest's schemas use, read independently of the combinators that write it.

type Node = Record<string, unknown>;

const TYPES: Record<string, (value: unknown) => boolean> = {
	array: Array.isArray,
	boolean: (value) => typeof value === "boolean",
	integer: Number.isInteger,
	null: (value) => value === null,
	number: (value) => typeof value === "number",
	object: (value) => typeof value === "object" && value !== null && !Array.isArray(value),
	string: (value) => typeof value === "string",
};

const holds = (value: unknown, schema: Node): boolean => jsonSchemaErrors(value, schema).length === 0;

/** Whether a value meets each keyword. One for another type passes, as JSON Schema has it. */
const KEYWORDS: Record<string, (value: unknown, given: never) => boolean> = {
	type: (value, given: string | string[]) => [given].flat().some((type) => TYPES[type]!(value)),
	enum: (value, given: unknown[]) => given.includes(value),
	anyOf: (value, given: Node[]) => given.some((schema) => holds(value, schema)),
	minimum: (value, given: number) => typeof value !== "number" || value >= given,
	maximum: (value, given: number) => typeof value !== "number" || value <= given,
	minLength: (value, given: number) => typeof value !== "string" || value.length >= given,
	maxLength: (value, given: number) => typeof value !== "string" || value.length <= given,
	pattern: (value, given: string) => typeof value !== "string" || new RegExp(given).test(value),
	minItems: (value, given: number) => !Array.isArray(value) || value.length >= given,
	maxItems: (value, given: number) => !Array.isArray(value) || value.length <= given,
	maxProperties: (value, given: number) => !TYPES.object!(value) || Object.keys(value as Node).length <= given,
	required: (value, given: string[]) =>
		!TYPES.object!(value) || given.every((key) => Object.hasOwn(value as Node, key)),
	propertyNames: (value, given: Node) =>
		!TYPES.object!(value) || Object.keys(value as Node).every((key) => holds(key, given)),
	// Annotations, or read below with the values they describe.
	format: () => true,
	items: () => true,
	properties: () => true,
	additionalProperties: () => true,
};

/** Every place `value` breaks `schema`, as `<path>: <keyword>`. Fails on a keyword it does not know. */
export function jsonSchemaErrors(value: unknown, schema: Node, path = "$"): string[] {
	const errors: string[] = [];
	for (const [keyword, given] of Object.entries(schema)) {
		const check = KEYWORDS[keyword];
		if (check === undefined) throw new Error(`unknown JSON Schema keyword ${keyword}`);
		if (!check(value, given as never)) errors.push(`${path}: ${keyword}`);
	}
	if (Array.isArray(value) && schema.items)
		for (const [index, item] of value.entries())
			errors.push(...jsonSchemaErrors(item, schema.items as Node, `${path}[${index}]`));
	if (TYPES.object!(value)) {
		const { properties = {}, additionalProperties = true } = schema as {
			properties?: Record<string, Node>;
			additionalProperties?: boolean | Node;
		};
		for (const [key, held] of Object.entries(value as Node)) {
			const known = Object.hasOwn(properties, key) ? properties[key]! : additionalProperties;
			if (known === false) errors.push(`${path}.${key}: additionalProperties`);
			else if (known !== true) errors.push(...jsonSchemaErrors(held, known, `${path}.${key}`));
		}
	}
	return errors;
}
