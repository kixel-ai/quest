// Settling the conflicts git's line merge of a quest file leaves, for the `quest resolve` merge driver.
//
// The common one in a quest tree is a link list both sides touched: the base branch deleting finished quests' lines
// while a branch inserts a new quest next to them. Such a conflict merges item by item: keep what neither side removed
// and add what either side inserted. The other is a prose line linking quests, where a completion PR rewrites the link
// to its finished quest: when the sides changed only different links, each is taken from the side that changed it.
// Anything else, including other prose, a heading, or an item both sides rewrote, stays a conflict.
// A link list (`Required`, `Related`, or `Closes`) the merge empties loses its heading too, since `quest check` rejects
// empty list headings.

import { parse } from "./doc";
import { LINK_LISTS, LIST_SECTIONS } from "./rules";

/** Lines on which neither side conflicts, without their `\n`. */
type Clean = string[];

/** One conflicting region, as each version has it. */
export interface Conflict {
	ours: string[];
	base: string[];
	theirs: string[];
	/** Whether its markers end in `\r\n`, as git decides from the lines around it. */
	crlf: boolean;
}

/** A file merged by lines: clean regions and conflicts, in order. */
export type Chunk = Clean | Conflict;

const SIDES = ["ours", "base", "theirs"] as const;
type Side = (typeof SIDES)[number];

/** A list entry as one side has it: the destination of its opening link, its section, and its source lines. */
interface Item {
	key: string;
	section: string;
	lines: string[];
}

/** Labels, in order, that conflict markers carry unless the caller names others. */
export const LABELS: Record<Side, string> = { ours: "ours", base: "base", theirs: "theirs" };

/**
 * Join chunks back into a file. A conflict is written with standard
 * `size`-character markers, with its base section only when `diff3` is set.
 */
export function render(chunks: Chunk[], size: number, diff3: boolean, labels = LABELS): string {
	const lines: string[] = [];
	for (const chunk of chunks) {
		if (Array.isArray(chunk)) {
			lines.push(...chunk);
			continue;
		}
		const eol = chunk.crlf ? "\r" : "";
		lines.push(`${"<".repeat(size)} ${labels.ours}${eol}`, ...chunk.ours);
		if (diff3) lines.push(`${"|".repeat(size)} ${labels.base}${eol}`, ...chunk.base);
		lines.push(`${"=".repeat(size)}${eol}`, ...chunk.theirs, `${">".repeat(size)} ${labels.theirs}${eol}`);
	}
	return lines.join("\n");
}

/**
 * Resolve every conflict in `merged`, git's line merge of `files`, that the quest merge driver settles: one that only
 * edits the entries of one link list, and then one that only changes different `[label](target)` links, none opening a
 * list entry or in a heading, outside any `Required`, `Related`, or `Closes` entry in the three files. Every other
 * conflict is returned as it was.
 */
export function resolveConflicts(path: string, merged: Chunk[], files: Record<Side, string>): Chunk[] {
	const resolved = resolveLists(path, merged);
	const [o, b, t] = SIDES.map((side) => linked(path, resolved, side, files[side]));
	return resolved.map((chunk, index) =>
		Array.isArray(chunk) ? chunk : (mergeLinks(o.get(index)!, b.get(index)!, t.get(index)!) ?? chunk),
	);
}

/**
 * Resolve every conflict that only edits the entries of one list section
 * (`LIST_SECTIONS`), each opening with a link. Kept are the base entries neither side
 * removed, with the one side's edit when only one side changed one, and
 * inserted are the entries either side added, after the entry that precedes
 * them on that side, ours before theirs. Entries are matched by their opening
 * link's destination. A `Required`, `Related`, or `Closes` section this leaves
 * with nothing but blank lines is dropped with its heading. Every other
 * conflict is returned as it was.
 */
function resolveLists(path: string, merged: Chunk[]): Chunk[] {
	const items = {
		ours: lists(path, merged, "ours"),
		base: lists(path, merged, "base"),
		theirs: lists(path, merged, "theirs"),
	};
	const emptied = new Set<number>();
	const resolved = merged.map((chunk, index) => {
		const [ours, base, theirs] = SIDES.map((side) => items[side].get(index));
		if (ours === undefined || base === undefined || theirs === undefined) return chunk;
		const lines = mergeItems(ours, base, theirs);
		if (lines === null) return chunk;
		if (lines.length === 0 && base.some((item) => LINK_LISTS.includes(item.section))) emptied.add(index);
		return lines;
	});
	return emptied.size === 0 ? resolved : dropEmptyList(path, resolved, emptied);
}

/**
 * `merged` without each `Required`, `Related`, or `Closes` heading whose
 * section holds one of the `emptied` resolutions and otherwise only blank
 * lines, with no conflict left in it, along with that section's lines. As
 * `quest rm` does, a blank line left doubled by the removal goes too.
 */
function dropEmptyList(path: string, merged: Chunk[], emptied: Set<number>): Chunk[] {
	// The document with every conflict taken from ours; `clean` marks lines outside a conflict.
	// `at` and `open` hold where each emptied list and each remaining conflict
	// sits, as the index of the line after it, since either can have no lines.
	const lines: string[] = [];
	const clean: boolean[] = [];
	const at: number[] = [];
	const open: number[] = [];
	merged.forEach((chunk, index) => {
		if (emptied.has(index)) at.push(lines.length);
		if (!Array.isArray(chunk)) open.push(lines.length);
		const own = Array.isArray(chunk) ? chunk : chunk.ours;
		lines.push(...own);
		clean.push(...own.map(() => Array.isArray(chunk)));
	});
	const doc = parse(path, lines.join("\n"));
	// A trailing newline leaves an empty last element, which is not a line.
	const count = lines.length > 0 && lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;

	// Indices, 0-based, of the lines to drop.
	const dropped = new Set<number>();
	doc.headings.forEach((heading, index) => {
		if (!LINK_LISTS.includes(heading.text) || !clean[heading.line - 1]) return;
		const next = doc.headings[index + 1];
		if (next !== undefined && !clean[next.line - 1]) return;
		// The section's body is the 0-based lines from `heading.line` up to `end`.
		const end = next === undefined ? count : next.line - 1;
		const inside = (line: number) => line >= heading.line && line <= end;
		if (!at.some(inside) || open.some(inside)) return;
		const body = Array.from({ length: end - heading.line }, (_, i) => heading.line + i);
		if (!body.every((i) => lines[i].trim() === "")) return;
		dropped.add(heading.line - 1);
		for (const i of body) dropped.add(i);
	});
	if (dropped.size === 0) return merged;

	// Removing a block between two blank lines would leave both; keep one.
	let line = 0;
	let gap = false;
	let blank = false;
	return merged.map((chunk) => {
		if (!Array.isArray(chunk)) {
			line += chunk.ours.length;
			gap = false;
			blank = false;
			return chunk;
		}
		const kept: string[] = [];
		for (const text of chunk) {
			if (dropped.has(line++)) {
				gap = true;
				continue;
			}
			const empty = text.trim() === "";
			if (!(gap && empty && blank)) {
				kept.push(text);
				blank = empty;
			}
			gap = false;
		}
		return kept;
	});
}

/**
 * For the document with every conflict taken from `side`, the entries each
 * conflict holds on that side, keyed by the conflict's index. A conflict is
 * missing when its lines are anything but whole entries of one link list,
 * each opening with an inline link.
 */
function lists(path: string, merged: Chunk[], side: Side): Map<number, Item[]> {
	const lines: string[] = [];
	const ranges = new Map<number, [number, number]>();
	merged.forEach((chunk, index) => {
		if (Array.isArray(chunk)) {
			lines.push(...chunk);
		} else {
			ranges.set(index, [lines.length + 1, lines.length + chunk[side].length]);
			lines.push(...chunk[side]);
		}
	});
	const doc = parse(path, lines.join("\n"));

	const out = new Map<number, Item[]>();
	for (const [index, [first, last]] of ranges) {
		const entries = doc.entries.filter((entry) => entry.end >= first && entry.line <= last);
		let next = first;
		let section: string | null | undefined;
		const valid = entries.every((entry) => {
			// Entries tile the range: no line outside one, and none reaching past it.
			const ok =
				entry.line === next &&
				entry.end <= last &&
				entry.target !== null &&
				entry.section !== null &&
				LIST_SECTIONS.includes(entry.section) &&
				(section === undefined || section === entry.section);
			next = entry.end + 1;
			section = entry.section;
			return ok;
		});
		if (!valid || next !== last + 1) continue;
		const items = entries.map((entry) => ({
			key: entry.target!,
			section: entry.section!,
			lines: lines.slice(entry.line - 1, entry.end),
		}));
		if (items.every((item) => selfContained(path, item))) out.set(index, items);
	}
	return out;
}

/**
 * Whether an entry's own lines name its destination. A reference-style link
 * takes it from a definition outside the conflict, which the clean regions
 * show only as merged, so a side that re-targeted the entry there would look
 * unchanged.
 */
function selfContained(path: string, item: Item): boolean {
	return parse(path, item.lines.join("\n")).entries[0]?.target === item.key;
}

/** The merged entries' lines, or `null` when the sides disagree on an entry or reorder the ones they share. */
function mergeItems(ours: Item[], base: Item[], theirs: Item[]): string[] | null {
	const [o, b, t] = [ours, base, theirs].map((items) => new Map(items.map((item) => [item.key, item])));
	if (o.size !== ours.length || b.size !== base.length || t.size !== theirs.length) return null;

	const kept: Item[] = [];
	for (const item of base) {
		const mine = o.get(item.key);
		const other = t.get(item.key);
		if (mine === undefined || other === undefined) {
			// A removal wins only over a side that left the entry as it was.
			const survivor = mine ?? other;
			if (survivor !== undefined && !same(survivor, item)) return null;
			continue;
		}
		if (same(mine, other) || same(other, item)) kept.push(mine);
		else if (same(mine, item)) kept.push(other);
		else return null;
	}

	// Each side must keep the shared entries in base order: a reorder is a priority change.
	const keys = new Set(kept.map((item) => item.key));
	const order = kept.map((item) => item.key).join("\n");
	for (const side of [ours, theirs]) {
		if (
			side
				.filter((item) => keys.has(item.key))
				.map((item) => item.key)
				.join("\n") !== order
		)
			return null;
	}

	// Inserts, grouped under the kept entry that precedes them on their side.
	const after = new Map<string | null, Item[]>();
	const inserted = new Map<string, Item>();
	for (const side of [ours, theirs]) {
		let anchor: string | null = null;
		for (const item of side) {
			if (keys.has(item.key)) {
				anchor = item.key;
				continue;
			}
			if (b.has(item.key)) continue;
			const twin = inserted.get(item.key);
			if (twin !== undefined) {
				if (!same(twin, item)) return null;
				continue;
			}
			inserted.set(item.key, item);
			after.set(anchor, [...(after.get(anchor) ?? []), item]);
		}
	}

	const out: string[] = [];
	for (const anchor of [null, ...kept]) {
		if (anchor !== null) out.push(...anchor.lines);
		for (const item of after.get(anchor === null ? null : anchor.key) ?? []) out.push(...item.lines);
	}
	return out;
}

function same(a: Item, b: Item): boolean {
	return a.lines.join("\n") === b.lines.join("\n");
}

/** A conflict's side split at its inline links: the text around them, and the links between. */
interface Linked {
	text: string[];
	links: { source: string; fixed: boolean }[];
	/** Whether it may overlap a `Required`, `Related`, or `Closes` entry, which only the list merge may settle. */
	listed: boolean;
}

/**
 * For the document with every conflict taken from `side`, each conflict's side split at the `[label](target)` links
 * Markdown parses wholly inside it, keyed by the conflict's index. A link is fixed, never taken from the other side,
 * when it opens a list entry, whose notes may hold only for its old destination, or sits in a heading. Whether it
 * may overlap a link-list entry is read from `file`, that side's own file, since the clean regions may hold the other
 * side's edits, such as a renamed heading.
 */
function linked(path: string, merged: Chunk[], side: Side, file: string): Map<number, Linked> {
	const lines: string[] = [];
	// Each conflict's offsets in the document.
	const ranges = new Map<number, [number, number]>();
	let offset = 0;
	merged.forEach((chunk, index) => {
		const own = Array.isArray(chunk) ? chunk : chunk[side];
		const start = offset;
		for (const line of own) {
			lines.push(line);
			offset += line.length + 1;
		}
		if (!Array.isArray(chunk)) ranges.set(index, [start, start + own.join("\n").length]);
	});
	const text = lines.join("\n");
	const doc = parse(path, text);
	// A reference-style link's destination is its definition's, which the clean regions show only as merged; an
	// autolink's label is its destination, so its text and target are one edit.
	const inline = doc.links.filter((link) => link.span[1] === link.range[1] && text[link.range[0]] === "[");
	const listEntries = parse(path, file).entries.filter(
		(entry) => entry.section !== null && LINK_LISTS.includes(entry.section),
	);

	const source = file.split("\n").map(bare);

	const out = new Map<number, Linked>();
	for (const [index, [start, end]] of ranges) {
		const conflict = merged[index] as Conflict;
		const own = conflict[side].map(bare);
		// Git does not say where in the file a conflict's lines were, so any place that holds them counts.
		const listed = source.some(
			(_, at) =>
				own.every((line, i) => source[at + i] === line) &&
				listEntries.some((entry) => entry.end > at && entry.line <= at + own.length),
		);
		const linked: Linked = { text: [], links: [], listed };
		let at = start;
		for (const link of inline) {
			const [from, to] = link.range;
			if (from < start || to > end) continue;
			linked.text.push(text.slice(at, from));
			linked.links.push({ source: text.slice(from, to), fixed: link.position === "entry" || link.heading });
			at = to;
		}
		linked.text.push(text.slice(at, end));
		out.set(index, linked);
	}
	return out;
}

/** `line` without the `\r` git may add to one that ended its file. */
const bare = (line: string) => line.replace(/\r$/, "");

/**
 * A conflict's lines when the sides changed only different inline links: the text around the links is the same in all
 * three, none overlaps a link-list entry, and each link (label and target together) is the base's on at least one side
 * and fixed on none it changed. Each link comes from the side that changed it. Otherwise `null`.
 */
function mergeLinks(o: Linked, b: Linked, t: Linked): string[] | null {
	const unchanged = (side: Linked) =>
		side.links.length === b.links.length && side.text.every((text, i) => text === b.text[i]);
	if (b.links.length === 0 || o.listed || b.listed || t.listed || !unchanged(o) || !unchanged(t)) return null;
	const links: string[] = [];
	for (let i = 0; i < b.links.length; i++) {
		const [mine, base, other] = [o.links[i]!, b.links[i]!, t.links[i]!];
		const changed = [mine, base, other].some((link) => link.source !== base.source);
		if (changed && (mine.fixed || base.fixed || other.fixed)) return null;
		if (mine.source === other.source || other.source === base.source) links.push(mine.source);
		else if (mine.source === base.source) links.push(other.source);
		else return null;
	}
	return b.text
		.flatMap((text, i) => (i < links.length ? [text, links[i]!] : [text]))
		.join("")
		.split("\n");
}

/**
 * Whether `modified` changes nothing in the quest `base` but the entries of `## Required` and `## Related` that open
 * with a link, and those headings once empty: an edit that means nothing once the other side of a merge deletes the
 * quest. Prose in those sections counts as a change, as does any edit to a document without a literal `# ` title.
 */
export function isLinkOnlyQuestEdit(path: string, base: string, modified: string): boolean {
	const before = withoutLinks(path, base);
	return before !== null && before === withoutLinks(path, modified);
}

/** `text` without what {@link isLinkOnlyQuestEdit} lets change, or null when its title is not a literal `# `. */
function withoutLinks(path: string, text: string): string | null {
	const doc = parse(path, text);
	if (!doc.title?.literal) return null;
	const lines = text.split("\n");
	const kept: string[] = [];
	let from = 0;
	doc.headings.forEach((heading, index) => {
		if (!heading.literal || !["Required", "Related"].includes(heading.text)) return;
		const end = (doc.headings[index + 1]?.line ?? lines.length + 1) - 1;
		// Lines are 1-based, so the section's body is the 0-based lines from `heading.line` up to `end`.
		const body = lines.slice(heading.line, end);
		for (const entry of doc.entries)
			if (entry.target !== null && entry.line > heading.line && entry.line <= end)
				body.fill("", entry.line - 1 - heading.line, entry.end - heading.line);
		const rest = body.filter((line) => line.trim() !== "");
		kept.push(...lines.slice(from, heading.line - 1), ...(rest.length ? [heading.text, ...rest] : []));
		from = end;
	});
	return [...kept, ...lines.slice(from)].join("\n").trimEnd();
}
