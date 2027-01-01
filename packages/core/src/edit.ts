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
	markdown,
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
 * stays for `quest check` to report. Promoting one heading can free the one
 * before it, so this repeats until none moves. Returns the new text of every
 * document that changed.
 */
export function promote(sources: Source[]): Map<string, string> {
	const texts = new Map<string, string>();
	for (const source of sources) {
		let text = source.text;
		// Each pass shortens one heading, so this ends.
		for (;;) {
			const doc = parse(source.path, text);
			const heading = doc.offLevel.find((each) => promotable(doc, each));
			if (heading === undefined) break;
			const lines = splitLines(text);
			lines[heading.line - 1] = lines[heading.line - 1].replace(/^#+/, "##");
			text = lines.join("");
		}
		if (text !== source.text) texts.set(source.path, text);
	}
	return texts;
}

/** Whether `promote` may make this off-level heading of `doc` a section. */
function promotable(doc: Doc, heading: Heading): boolean {
	if (heading.nested || heading.depth < 3 || !heading.literal) return false;
	if (!HEADINGS.includes(heading.text) || has(doc, heading.text)) return false;
	// The next top-level heading, since a nested one is the section's own content.
	const next = [...doc.headings, ...doc.offLevel]
		.filter((other) => !other.nested && other.line > heading.line)
		.sort((a, b) => a.line - b.line)[0];
	return next === undefined || next.depth === 2;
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
	const apply = (path: string, text: string | null) => {
		if (text === null) return false;
		texts.set(path, text);
		parsed.set(path, parse(path, text));
		changed.add(path);
		return true;
	};
	// Every edit shortens a document, so this ends.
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
			if (apply(doc.path, text)) progress = true;
		}
		if (progress) continue;
		// Only once no entry goes: a dropped entry takes its links with it.
		for (const [path, doc] of parsed) {
			const text = unlink(texts.get(path)!, doc, (link) => {
				const target = rooted(link.target);
				return target !== null && deleted(target, path);
			});
			if (apply(path, text)) progress = true;
		}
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

/** `text`'s lines as Markdown counts them, where a bare `\r` ends one too, each keeping its ending. */
function splitLines(text: string): string[] {
	return text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
}

/**
 * `doc` without the list entries `dropping` accepts, or `null` if it has none.
 * A list section that lost entries and has no block left goes with its heading,
 * since an empty `Required` would block its quest forever. Link definitions and
 * other headings in it stay: neither is an entry, and other text may use them.
 */
function drop(text: string, doc: Doc, dropping: (entry: Entry) => boolean): string | null {
	const doomed = new Set(doc.entries.filter(dropping).map((entry) => entry.line));
	if (doomed.size === 0) return null;

	const lines = splitLines(text);
	const dropped = new Set<number>();
	const blocks = markdown(text).children.map((node) => ({
		node,
		start: node.position!.start.line,
		end: node.position!.end.line,
	}));
	for (const { line, end } of doc.entries) {
		if (doomed.has(line)) for (let each = line; each <= end; each++) dropped.add(each);
	}
	type Block = (typeof blocks)[number];
	const emptied = new Set<number>();
	const gone = ({ node, start }: Block) =>
		emptied.has(start) ||
		(node.type === "list" && node.children.every((item) => doomed.has(item.position!.start.line)));
	const aside = ({ node, start }: Block) =>
		!emptied.has(start) && (node.type === "definition" || node.type === "heading");
	// Last first, so a `### Required` emptied inside a `## Required` no longer counts as its content.
	const named = [...doc.headings, ...doc.offLevel]
		.filter(({ nested, depth, text }) => !nested && depth > 1 && LIST_SECTIONS.includes(text))
		.sort((a, b) => b.line - a.line);
	for (const heading of named) {
		const after = blocks.filter(({ start }) => start > heading.line);
		const next = after.find(({ node }) => node.type === "heading" && (node.depth === 2 || heading.depth > 2));
		const until = next?.start ?? lines.length + 1;
		const body = after.filter(({ start }) => start < until);
		if (!body.some(gone) || !body.every((block) => gone(block) || aside(block))) continue;
		emptied.add(heading.line);
		for (let line = heading.line; line < until; line++) {
			if (!body.some((block) => aside(block) && block.start <= line && line <= block.end)) dropped.add(line);
		}
	}

	const blockAt = (line: number) => blocks.find(({ start, end }) => start <= line && line <= end);
	const out: string[] = [];
	let kept = 0;
	lines.forEach((line, i) => {
		const number = i + 1;
		if (dropped.has(number)) return;
		if (out.length > 0 && kept !== number - 1) {
			const last = out[out.length - 1];
			const blank = line.trim() === "";
			if (last.trim() === "") {
				// Removing a block between two blank lines would leave both; keep one.
				if (blank) out.pop();
			} else if (!blank) {
				// Nothing divides two blocks that now touch, so a definition would join the paragraph above it.
				const above = blockAt(kept);
				if (above !== blockAt(number) && above?.node.type !== "heading") out.push(/[\r\n]+$/.exec(last)![0]);
			}
		}
		out.push(line);
		kept = number;
	});
	// A removal at the end leaves the blank line that came before it.
	if (kept !== lines.length && out.length > 1 && out[out.length - 1].trim() === "") out.pop();
	return out.join("");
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
