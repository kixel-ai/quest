// A pull request body's `## Models` record, which names the PR's size and each session that implemented it.

import { SIZES } from "@kixel-ai/quest-core";
import { ADVICE, ARM_NAMES, type Arm, REVIEWS, WRITER_MODELS, WRITERS } from "../review/models";

const SECTION = /^## Models[ \t]*\r?$/m;

/** Where `body`'s `## Models` section runs, after its heading, or null without one. */
function section(body: string): { start: number; end: number } | null {
	const heading = SECTION.exec(body);
	if (!heading) return null;
	const start = heading.index + heading[0].length;
	const next = /^## /m.exec(body.slice(start));
	return { start, end: next ? start + next.index : body.length };
}

/** The fields an `Implementer:` item names, with its model as an ID and `unknown` for what it leaves out. */
export interface Implementer {
	harness: string;
	model: string;
	effort: string;
	/** The size its own line ends with, as `(iterate, XS)`. */
	size: string | null;
	/** The writer A/B arm its line ends with, as `(arm B)` or `(iterate, S, arm B)`. */
	arm: Arm | null;
	/** The writer A/B cohort its line ends with, as `(arm B, cohort advisor-2026-11)`. */
	cohort: string | null;
	/** The model its advisor tool consulted, as an ID, from a note such as `advisor claude-opus-5-5`. */
	advisor: string | null;
}

/**
 * What `body`'s `## Models` section records: each `Size:` item's whole value, even a blank or malformed one, and each
 * `Implementer:` item with its fields, or null when they do not parse.
 * The caller checks only the fields it uses, so a flag that replaces one is not blocked by a malformed one.
 */
export function recorded(body: string): {
	sizes: string[];
	implementers: { item: string; fields: Implementer | null }[];
} {
	const found = section(body);
	if (!found) return { sizes: [], implementers: [] };
	const items = body
		.slice(found.start, found.end)
		.split(/\r?\n/)
		.map((line) => line.replace(/^\s*[-*]\s+/, "").trim());
	return {
		sizes: items.filter((item) => item.startsWith("Size:")).map((item) => item.slice("Size:".length).trim()),
		implementers: items
			.filter((item) => item.startsWith("Implementer:"))
			.map((item) => ({ item, fields: implementer(item) })),
	};
}

// Display names and IDs compare alike: `Opus 5.5`, `Claude Opus 5.5`, and `claude-opus-5-5` share a key, as do
// `GPT 6.2 Sol` and `openai/gpt-6.2-sol`.
const key = (name: string) =>
	name
		.toLowerCase()
		.replace(/^.*\//, "")
		.replace(/[\s.]+/g, "-")
		.replace(/^claude-/, "");
// Models the tables no longer list, which older records still name.
const RETIRED = [
	"gpt-6.1-sol",
	"gpt-6.2-sol",
	"gpt-6.2-astra",
	"claude-haiku-5-5",
	"claude-sonnet-5-5",
	"claude-opus-5-5",
	"claude-fable-5-2",
];
const LISTED = [
	...new Set(
		[
			...Object.values(WRITERS),
			...Object.values(REVIEWS).map((level) => level.models),
			...Object.values(ADVICE).map((level) => level.models),
			...Object.values(WRITER_MODELS).flatMap((arms) => Object.values(arms)),
		]
			.flat()
			.map(({ model }) => model),
	),
];
const KNOWN = new Map([...LISTED, ...RETIRED].map((model) => [key(model), model]));

/** A listed, retired, or named model's ID for any spelling of it, as `openai/gpt-6.3-astra` or `GPT-6.1 Sol`, else the name. */
export const canonicalModel = (name: string): string => KNOWN.get(key(name)) ?? name;

/** Whether two model names mean the same model, however each is spelled. */
export const sameModel = (a: string, b: string): boolean => canonicalModel(a) === canonicalModel(b);

/**
 * The model ID `name` means: a listed model by its ID or display name, a Claude harness's `<Family> <version>` as
 * its `claude-` ID, else `name` itself when it reads as an ID: one with a version digit, or, where the line's three
 * fields place the model (`loose`), any lowercase token, such as `openrouter/kimi`.
 */
function modelId(name: string, harness: string, loose = false): string | null {
	const listed = KNOWN.get(key(name));
	if (listed) return listed;
	if (/^claude\b/i.test(harness) && /^(claude )?[a-z]+ \d+(\.\d+)*$/i.test(name)) return `claude-${key(name)}`;
	return (loose ? /^(unknown|[a-z][\w./-]*)$/ : /^(unknown|[a-z][\w./-]*\d[\w./-]*)$/).test(name) ? name : null;
}

/**
 * The advisor an Implementer note names, as Claude Code's `--advisor` takes it: a listed model by any spelling, a
 * bare Claude family such as `opus` as that family's listed model, else the name as written, so a spelling no table
 * knows still keeps the line readable and only counts apart.
 */
function advisorId(name: string): string {
	const family = /^(?:claude[\s-]+)?([a-z]+)$/i.exec(name)?.[1]?.toLowerCase();
	const listed = family && LISTED.filter((id) => id.startsWith(`claude-${family}-`));
	if (listed && listed.length === 1) return listed[0]!;
	return modelId(name, "Claude Code") ?? name;
}

/**
 * The fields of an `Implementer: <harness>, <model>, <effort> effort` item, as agents write it: the model by ID or
 * display name, the harness or effort left out, the effort bare or `effort not reported`, and a size, writer A/B
 * arm and cohort, and advisor model among the notes of a parenthetical it ends with, as
 * `(iterate, XS, arm B, cohort advisor-2026-11, advisor claude-opus-5-5)`. Null when it names no model or has more
 * fields; a lone field reads only as a listed model's ID or display name, or as an ID.
 */
export function implementer(item: string): Implementer | null {
	let rest = item.trim().replace(/^Implementer:\s*/, "");
	const notes = /\s*\(([^()]*)\)$/.exec(rest);
	if (notes) rest = rest.slice(0, notes.index);
	const parts = rest.split(/,\s*/).map((part) => part.trim());
	if (parts.length > 3) return null;
	const listed = notes ? notes[1]!.split(/,\s*/) : [];
	const labeled = (label: string) =>
		listed
			.find((each) => each.startsWith(`${label} `))
			?.slice(label.length + 1)
			.trim();
	const size = listed.find((note) => (SIZES as readonly string[]).includes(note)) ?? null;
	const arm = ARM_NAMES.find((name) => listed.includes(`arm ${name}`)) ?? null;
	const cohort = labeled("cohort") || null;
	const advising = labeled("advisor");
	const extra = { size, arm, cohort, advisor: advising ? advisorId(advising) : null };
	// A lone field is a model only as a listed name or an ID, since `unknown` or another name alone may be a harness.
	if (parts.length === 1) {
		const id = modelId(parts[0]!, "");
		return id !== null && id !== "unknown" ? { harness: "unknown", model: id, effort: "unknown", ...extra } : null;
	}
	// The model is the last field, or the one before the effort; a second field `unknown` is the effort, since a
	// two-field line names its model.
	const second = parts.length === 2 ? modelId(parts[1]!, parts[0]!) : null;
	const effortless = second !== null && second !== "unknown";
	const at = effortless ? 1 : parts.length - 2;
	// Claude Code's harness is written `Claude` too; one name keeps its usage rows together.
	const written = parts.slice(0, at).join(", ") || "unknown";
	const harness = /^claude( code)?$/i.test(written) ? "Claude Code" : written;
	const model = modelId(parts[at]!, harness, parts.length === 3);
	if (model === null) return null;
	let effort = "unknown";
	if (!effortless && !/^(|effort not reported|unknown effort)$/i.test(parts.at(-1)!)) {
		const named = /^(\S+)(?: effort)?$/.exec(parts.at(-1)!);
		if (!named) return null;
		effort = named[1]!;
	}
	return { harness, model, effort, ...extra };
}
