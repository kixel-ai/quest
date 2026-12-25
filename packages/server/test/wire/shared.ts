// What the payload modules beside this one share. Each, <kind>.ts, holds the canonical bodies of one endpoint of
// src/endpoints/ as its senders post them: the first fills every optional field its senders post, so a field a sender
// gains fails tsc there until a payload carries it to the server-skew check; the rest leave optional fields out. Beside
// them, one variant per value of each enum field varies that field alone, so a value one tree emits and the other's parser
// refuses fails the check too. A payload names only what its tree's core exports, so the check can load a merge base's
// copy beside this one.
//
// An endpoint narrows those demands with two types of its own:
//
// - `Unsent`, the optional fields, by name at any depth, that its parser takes but no sender posts: a field a server
//   accepts before its senders switch to it, and one every sender stopped posting before the server drops it. A payload
//   must leave these out, so listing a field is the claim the skew check rests on: drop it in the PR whose sender starts
//   posting it, and add it in the one whose senders stop.
// - `Unemitted`, the enum values, as `path=value` (a dotted path from the body, array elements unnamed), that its body
//   type holds but no sender emits: a value a server accepts before its senders emit it, one every sender stopped emitting
//   before the server drops it, and one a parser rule refuses in every body (a value only some bodies refuse gets another
//   base body in its variant instead). A variant must leave these out, so as with `Unsent`, drop a value in the PR whose
//   sender starts emitting it, and add it in the one whose senders stop.

/**
 * The payloads of an endpoint a server serves before any sender posts to it, empty until the PR whose sender starts
 * posting, so a server-first endpoint passes the skew check against a base that lacks it.
 */
export type Unposted = [];

/** `T` with every optional field present at every depth, except those named `Unsent`, which are absent. */
type Complete<T, Omitted extends PropertyKey = never> = T extends readonly (infer U)[]
	? Complete<U, Omitted>[]
	: T extends object
		? { [K in keyof T as K extends Omitted ? never : K]-?: Complete<Exclude<T[K], undefined>, Omitted> } & {
				[K in keyof T as K extends Omitted ? K : never]?: never;
			}
		: T;

/** An endpoint's canonical bodies: one with every field its senders post, then any without the optional ones. */
export type Canonical<T, Unsent extends PropertyKey = never> = [Complete<T, Unsent>, ...T[]];

type Present<V> = Exclude<V, null | undefined>;

/** Each value of each enum field `T` holds at any depth, as `path=value`. */
type Enums<T, P extends string = ""> = T extends readonly (infer U)[]
	? Enums<U, P>
	: T extends object
		? { [K in keyof T & string]-?: Enum<Present<T[K]>, `${P}${K}`> }[keyof T & string]
		: never;
type Enum<V, P extends string> = [V] extends [string] ? (string extends V ? never : `${P}=${V}`) : Enums<V, `${P}.`>;

/** The enum values an endpoint's senders emit, and those listed under `Unemitted`. */
type Withheld<T, Unemitted> = Extract<Enums<T>, Unemitted>;
type Emitted<T, Unemitted> = Exclude<Enums<T>, Unemitted>;
type FieldOf<E> = E extends `${infer F}=${string}` ? F : never;
type ValueOf<E, F extends string> = E extends `${F}=${infer V}` ? V : never;

/**
 * An endpoint's variants: each emitted value of each enum field, mapped to the body whose field at every depth it
 * replaces, or null for the endpoint's first canonical body (another where a cross-field rule refuses it there).
 */
export type Variants<T, Unemitted = never> = {
	[F in FieldOf<Emitted<T, Unemitted>>]: { [V in ValueOf<Emitted<T, Unemitted>, F>]: T | null } & {
		[V in ValueOf<Withheld<T, Unemitted>, F>]?: never;
	};
};

/** `body` with its `path` field set to `value` in every element holding one; fails when none does. */
function vary<T>(body: T, path: string, value: string): T {
	let found = false;
	const walk = (node: unknown, [key, ...rest]: string[]): unknown => {
		if (Array.isArray(node)) return node.map((n) => walk(n, [key!, ...rest]));
		if (typeof node !== "object" || node === null || !(key! in node)) return node;
		const field = (node as Record<string, unknown>)[key!];
		if (rest.length === 0) found = true;
		return { ...node, [key!]: rest.length === 0 ? value : walk(field, rest) };
	};
	const varied = walk(body, path.split(".")) as T;
	if (!found) throw new Error(`no ${path} field to set to ${value}`);
	return varied;
}

/**
 * An endpoint's bodies the skew check posts: the canonical ones, then one per emitted enum value, varying that field
 * alone so the variants grow with the values rather than their product. tsc refuses a call that does not name `T`, the
 * endpoint's body, so both lists are always checked against its parser.
 */
export const bodies = <T = never, Unsent extends PropertyKey = never, Unemitted = never>(
	canonical: Canonical<NoInfer<T>, Unsent>,
	variants: Variants<NoInfer<T>, Unemitted>,
): T[] => [
	...(canonical as T[]),
	...Object.entries(variants as Record<string, Record<string, T | null>>).flatMap(([path, values]) =>
		Object.entries(values).map(([value, base]) => vary(base ?? (canonical[0] as T), path, value)),
	),
];

/** The receipt time the payloads are dated against, epoch ms. */
export const NOW = Date.parse("2030-03-04T12:30:00Z");

/** The GitHub ID the payloads' repository carries. */
export const REPOSITORY_ID = 7;

/** The repository the payloads name. */
export const REPOSITORY = "kixel-ai/quest";

export const iso = (ms: number) => new Date(ms).toISOString();
export const sha = (n: number) => String(n).padStart(40, "0");
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
/** The last whole UTC hour before {@link NOW}. */
export const HOUR_START = Math.floor(NOW / HOUR) * HOUR - HOUR;
export const SESSION = "0d8f2c1e-5b6a-4c3d-9e8f-1a2b3c4d5e6f";
export const seat = { harness: "claude", model: "claude-opus-5-5", effort: "high" };

export const GATE_COMMANDS = ["bun", "lake build", "lake env", "nix develop ?", "nix shell ?", "nix-shell ?"];

// Values several endpoints' variants share, each varied from the first canonical body.
export const SIZES = { XS: null, S: null, M: null, L: null, XL: null } as const;
export const TIERS = { low: null, medium: null, high: null } as const;
export const ROLES = {
	advising: null,
	auditing: null,
	classifying: null,
	coordinating: null,
	implementing: null,
	interactive: null,
	iterating: null,
	merging: null,
	planning: null,
	reviewing: null,
} as const;
