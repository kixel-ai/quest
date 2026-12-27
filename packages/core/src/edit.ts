// Moving and deleting quests, as pure edits of the documents that link to them.
//
// The caller owns the files: it moves or deletes them, then writes back what
// these return. Only root-absolute links are edited, since those are the
// dependency graph; a link to a deleted document becomes its text. Any other
// mention of a path is plain text, which the caller reports rather than
// rewriting.

import {
	type Doc,
	type Entry,
	type Heading,
	has,
	holds,
	type Link,
	owner,
	parse,
	permanent,
	rooted,
	withoutFragment,
} from "./doc";
import { check, finishedMilestone, HEADINGS, LIST_SECTIONS, UNSIZED } from "./rules";

/** One quest document as loaded: its repository-relative path and source text. */
export interface Source {
	path: string;
	text: string;
}

/** A link that names a moved path but whose destination is not written as parsed, such as one with escapes. */
interface Missed {
	path: string;
	line: number;
	target: string;
}

/** One path's move: a quest, or an epic directory that moves everything beneath it. */
export interface Move {
	from: string;
	to: string;
}

/** What a move changes. */
interface Moved {
	/** The new text of every document whose links changed, keyed by its path after the move. */
	texts: Map<string, string>;
	/** Links to a moved path that could not be rewritten in place, at their document's path after the move. */
	missed: Missed[];
}

/**
 * Where `path` lands when `from` moves to `to`, or `null` if it stays. `from`
 * is a quest, or an epic directory that moves everything beneath it.
 */
export function relocate(path: string, from: string, to: string): string | null {
	if (path === from) return to;
	return path.startsWith(`${from}/`) ? to + path.slice(from.length) : null;
}

/** Where `path` lands under the first of `moves` that moves it, or `null` if it stays. */
export function relocateAll(path: string, moves: readonly Move[]): string | null {
	for (const { from, to } of moves) {
		const moved = relocate(path, from, to);
		if (moved !== null) return moved;
	}
	return null;
}

/**
 * Rewrite every root-absolute link to a moved path, or to a document under
 * one, to point at its new path, all in one pass. The moves must not overlap.
 * Fragments are kept; each path segment is percent-encoded the way a Markdown
 * destination needs.
 */
export function move(sources: Source[], moves: readonly Move[]): Moved {
	const texts = new Map<string, string>();
	const missed: Missed[] = [];
	for (const source of sources) {
		const doc = parse(source.path, source.text);
		const path = relocateAll(source.path, moves) ?? source.path;
		const edits = new Map<number, { length: number; text: string }>();
		for (const link of doc.links) {
			const target = rooted(link.target);
			const moved = target === null ? null : relocateAll(target, moves);
			if (moved === null) continue;
			const at = source.text.indexOf(link.target, link.span[0]);
			if (at < 0 || at + link.target.length > link.span[1]) {
				missed.push({ path, line: link.line, target: link.target });
				continue;
			}
			const fragment = link.target.slice(withoutFragment(link.target).length);
			// Reference-style links share their definition, which is rewritten once.
			edits.set(at, { length: link.target.length, text: `/${encode(moved)}${fragment}` });
		}
		if (edits.size > 0) texts.set(path, splice(source.text, edits));
	}
	return { texts, missed };
}

/**
 * Promote each section heading below `## ` whose name the rules read, where
 * that moves no other text into the section: the heading is literal, the
 * document has no `## ` section of that name yet, and nothing but its own
 * content follows it before the next `## ` heading or the end. Anything else
 * stays for `quest check` to report. Returns the new text of every document
 * that changed.
 */
export function promote(sources: Source[]): Map<string, string> {
	const texts = new Map<string, string>();
	for (const source of sources) {
		const doc = parse(source.path, source.text);
		const lines = source.text.split("\n");
		let changed = false;
		for (const heading of doc.offLevel) {
			if (heading.depth < 3 || !heading.literal || !HEADINGS.includes(heading.text) || has(doc, heading.text)) {
				continue;
			}
			const next = following(doc, heading)[0];
			if (next !== undefined && next.depth !== 2) continue;
			lines[heading.line - 1] = lines[heading.line - 1].replace(/^#+/, "##");
			changed = true;
		}
		if (changed) texts.set(source.path, lines.join("\n"));
	}
	return texts;
}

/** The headings after `heading` in source order. */
function following(doc: Doc, heading: Heading): Heading[] {
	return [...doc.headings, ...doc.offLevel]
		.filter((other) => other.line > heading.line)
		.sort((a, b) => a.line - b.line);
}

/**
 * Drop every list entry, in a list section, that opens with a link to a deleted
 * document, and a section heading left with no entries; any other link to a
 * deleted document becomes its plain text. Then drop every `Required` link to
 * a finished milestone, whether this removal emptied it or the link was
 * already stale, and every epic's `Required` link to a quest it holds, which
 * it already waits for, repeating until nothing changes so the result passes
 * `quest check`. The predicate also receives the linking document (the path itself when
 * deciding whether to keep a source), so a merge can limit repairs to the other side's edits.
 * Returns the new text of every surviving document that changed.
 */
export function remove(sources: Source[], deleted: (path: string, from: string) => boolean): Map<string, string> {
	const texts = new Map(sources.filter((s) => !deleted(s.path, s.path)).map((s) => [s.path, s.text]));
	const parsed = new Map([...texts].map(([path, text]) => [path, parse(path, text)] as const));
	const changed = new Set<string>();
	const target = (entry: Entry) => (entry.target === null ? null : rooted(entry.target));
	const linksDeleted = (entry: Entry, from: string) => {
		if (entry.section === null || !LIST_SECTIONS.includes(entry.section)) return false;
		const path = target(entry);
		return path !== null && deleted(path, from);
	};
	// Only a quest that exists is held: a mistyped link stays for `quest check` to report.
	const held = (doc: Doc, entry: Entry) => {
		const path = target(entry);
		return entry.section === "Required" && path !== null && texts.has(path) && holds(doc.path, path);
	};
	for (let progress = true; progress; ) {
		progress = false;
		const docs = [...parsed.values()];
		const finished = finishedMilestone(docs);
		for (const doc of docs) {
			const text = drop(
				texts.get(doc.path)!,
				doc,
				(entry) => linksDeleted(entry, doc.path) || finished(doc, entry) || held(doc, entry),
			);
			if (text === null) continue;
			texts.set(doc.path, text);
			parsed.set(doc.path, parse(doc.path, text));
			changed.add(doc.path);
			progress = true;
		}
	}
	for (const [path, text] of texts) {
		const unlinked = unlink(text, parsed.get(path)!, (link) => {
			const target = rooted(link.target);
			return target !== null && deleted(target, path);
		});
		if (unlinked === null) continue;
		texts.set(path, unlinked);
		changed.add(path);
	}
	return new Map([...changed].map((path) => [path, texts.get(path)!]));
}

/** Whether `doc` writes a section name the rules read below `## `, which `quest check` reports and `promote` corrects. */
const misleveled = (doc: Doc) => doc.offLevel.some((heading) => HEADINGS.includes(heading.text));

/** Sections an emptied epic still owes: waits, schedules, prerequisites and issue ownership. */
const OBLIGATIONS = ["Waiting", "Scheduled", "Required", "Closes"];

/**
 * The grouping epic READMEs that removing the `removed` quests from `staged` left with no child, then each parent
 * that removing those empties in turn, judged on `staged` with the caller's `edits` applied. Only an unsized README
 * owing no obligation counts: a sized one is the epic's own final work, and an obligation, a malformed title, any
 * `quest check` finding on it but the unsized title its emptying causes, the root and the milestones stay for
 * `quest check`. `exists` answers for non-quest link targets.
 */
export function emptiedEpics(
	staged: readonly Source[],
	edits: ReadonlyMap<string, string>,
	removed: readonly string[],
	exists: (path: string) => boolean,
	cache?: Map<string, { text: string; doc: Doc }>,
): Set<string> {
	const docs = new Map(staged.map((source) => [source.path, source.text]));
	const parsed = new Map<string, Doc>();
	for (const { path, text } of staged) {
		const next = edits.get(path) ?? text;
		const cached = cache?.get(path);
		const doc = cached?.text === next ? cached.doc : parse(path, next);
		parsed.set(path, doc);
		cache?.set(path, { text: next, doc });
	}
	// A malformed section, such as a misleveled `### Waiting`, may still hold an obligation `has` cannot see. Promoting
	// it, as `quest check --fix` does, is the one edit that corrects malformed input, so the staged text is read for it.
	let malformed: Set<string> | undefined;
	const flagged = (path: string) => {
		malformed ??= new Set(
			check([...parsed.values()], exists)
				.filter((finding) => finding.message !== UNSIZED)
				.map((finding) => finding.path),
		);
		return malformed.has(path) || misleveled(parse(path, docs.get(path)!));
	};
	const emptied = new Set<string>();
	const pending = [...removed];
	for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
		const readme = `${owner(path)}/README.md`;
		const doc = parsed.get(readme);
		if (doc === undefined || emptied.has(readme) || permanent(readme)) continue;
		const grouping =
			doc.title?.literal === true &&
			!doc.title.text.startsWith("[") &&
			!OBLIGATIONS.some((heading) => has(doc, heading)) &&
			!flagged(readme);
		if (!grouping || [...docs.keys()].some((other) => !emptied.has(other) && holds(readme, other))) continue;
		emptied.add(readme);
		pending.push(readme);
	}
	return emptied;
}

/** `doc` with each link `unlinking` accepts replaced by its text as written, or `null` if it has none. */
function unlink(text: string, doc: Doc, unlinking: (link: Link) => boolean): string | null {
	const edits = new Map<number, { length: number; text: string }>();
	for (const link of doc.links) {
		if (!unlinking(link)) continue;
		const [start, end] = link.range;
		edits.set(start, { length: end - start, text: text.slice(link.label[0], link.label[1]) });
	}
	return edits.size === 0 ? null : splice(text, edits);
}

/** `doc` without the list entries `dropping` accepts, or `null` if it has none. */
function drop(text: string, doc: Doc, dropping: (entry: Entry) => boolean): string | null {
	const lines = text.split("\n");
	// A trailing newline leaves an empty last element, which is not a line.
	const count = text.endsWith("\n") ? lines.length - 1 : lines.length;
	const dropped = new Set<number>();
	for (const entry of doc.entries) {
		if (!dropping(entry)) continue;
		for (let line = entry.line; line <= entry.end; line++) dropped.add(line - 1);
	}
	if (dropped.size === 0) return null;

	// A section that lost entries and has nothing left but blank lines goes
	// with its heading: an empty `Required` would block its quest forever.
	doc.headings.forEach((heading, index) => {
		if (!LIST_SECTIONS.includes(heading.text)) return;
		const end = index + 1 < doc.headings.length ? doc.headings[index + 1].line - 1 : count;
		const body = Array.from({ length: end - heading.line }, (_, i) => heading.line + i);
		if (!body.some((i) => dropped.has(i))) return;
		if (!body.every((i) => dropped.has(i) || lines[i].trim() === "")) return;
		dropped.add(heading.line - 1);
		for (const i of body) dropped.add(i);
	});

	// Removing a block between two blank lines would leave both; keep one.
	const out: string[] = [];
	let gap = false;
	lines.forEach((line, i) => {
		if (dropped.has(i)) {
			gap = true;
			return;
		}
		const blank = line.trim() === "";
		if (!(gap && blank && out.length > 0 && out[out.length - 1].trim() === "")) out.push(line);
		gap = false;
	});
	return out.join("\n");
}

/**
 * A repository-relative path as a root-absolute Markdown destination's path.
 * Parentheses are encoded too, since an unmatched one ends an inline link.
 */
function encode(path: string): string {
	return path
		.split("/")
		.map((name) => encodeURIComponent(name).replace(/\(/g, "%28").replace(/\)/g, "%29"))
		.join("/");
}

/** `text` with each replacement, keyed by offset, applied. */
function splice(text: string, edits: Map<number, { length: number; text: string }>): string {
	let out = "";
	let from = 0;
	for (const at of [...edits.keys()].sort((a, b) => a - b)) {
		const edit = edits.get(at)!;
		out += text.slice(from, at) + edit.text;
		from = at + edit.length;
	}
	return out + text.slice(from);
}
