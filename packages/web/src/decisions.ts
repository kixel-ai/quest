import {
	check,
	type Doc,
	entries,
	type Finding,
	formatFinding,
	type NestedList,
	onMaintainer,
	type Part,
	parse,
	readWait,
	remove,
	WAITING,
} from "@kixel-ai/quest-core/core";
import { type Answer, messageOf, type Option } from "./inbox";

/** A person's answer to one of a quest's `Maintainer:` items, as its quest records it. */
export interface Decision {
	/** The item as the index keeps it, which is also how it is found again. */
	message: string;
	options: Option[];
	answer: Answer;
	/** Who answered, by GitHub login. */
	by: string;
	/** The day it was answered, as `YYYY-MM-DD`. */
	day: string;
}

/** Quest documents by path, as their text. */
export type Texts = Map<string, string>;

/**
 * Records each decision in its quest: a line at the top of its Plan, the chosen option marked ✅ and the others
 * rejected, and its item removed from `Waiting`, with the heading when it was the last. The edit is refused, with
 * why, when a quest no longer holds an item verbatim or `quest check` finds something wrong that it added.
 */
export function record(
	texts: Texts,
	decisions: Map<string, Decision[]>,
	paths: ReadonlySet<string> | null = null,
): Texts | string {
	const edited = new Map<string, string>();
	for (const [path, list] of decisions) {
		const text = texts.get(path);
		if (text === undefined) return `${path} is gone`;
		const result = recordOne(parse(path, text), text, list);
		if (typeof result !== "string") edited.set(path, result.text);
		else return result;
	}
	return rejected(texts, edited, paths) ?? edited;
}

/** Each document an edit writes, as its new text, or null to delete it. */
export type Edits = Map<string, string | null>;

/** A pick round's answer on one of a pull request's follow-ups. */
export interface FollowUpAnswer {
	path: string;
	/** Dropped, it returns to what its pull request's base held: deleted when new, its old text when edited. */
	keep: boolean;
	/** The answers to its open decisions, recorded as an inbox answer is; none when dropped. */
	decisions: Decision[];
}

/**
 * The edit that settles a pick round's answers on a pull request's tree, as `quest guide` asks before it lands: each
 * dropped follow-up back to `base`'s text, its links removed as `quest rm` removes them when it was new, then each
 * kept follow-up's decisions recorded. `base` holds each dropped path's text on the base, or null where it had none.
 * Refused, with why, as `record` refuses.
 */
export function settle(
	texts: Texts,
	base: ReadonlyMap<string, string | null>,
	answers: FollowUpAnswer[],
	paths: ReadonlySet<string> | null = null,
): Edits | string {
	const edits: Edits = new Map();
	for (const answer of answers) {
		if (answer.keep) continue;
		const was = base.get(answer.path);
		if (was === undefined) throw new Error(`no base text given for ${answer.path}`);
		if (!texts.has(answer.path)) return `${answer.path} is gone`;
		edits.set(answer.path, was);
	}
	const deleted = new Set([...edits].filter(([, text]) => text === null).map(([path]) => path));
	if (deleted.size > 0) {
		const sources = [...texts].map(([path, text]) => ({ path, text: edits.get(path) ?? text }));
		for (const [path, text] of remove(sources, (path) => deleted.has(path))) edits.set(path, text);
	}
	for (const answer of answers) {
		if (!answer.keep || answer.decisions.length === 0) continue;
		const text = edits.get(answer.path) ?? texts.get(answer.path);
		if (text === undefined || text === null) return `${answer.path} is gone`;
		const result = recordOne(parse(answer.path, text), text, answer.decisions);
		if (typeof result === "string") return result;
		edits.set(answer.path, result.text);
	}
	return rejected(texts, edits, paths) ?? edits;
}

/**
 * Why `quest check` rejects the edits, or null when they add no finding. Only what they add counts, so a tree that
 * already fails, as one still linking a quest another PR just finished, still takes answers; its own findings are its
 * own PRs' to fix.
 */
export function rejected(texts: Texts, edits: Edits, paths: ReadonlySet<string> | null): string | null {
	// Both checks read every document the edits leave alone, so each is parsed once.
	const unedited = new Map<string, Doc>();
	const before = new Map<string, number>();
	for (const finding of findings(texts, new Map(), paths, unedited))
		before.set(key(finding), (before.get(key(finding)) ?? 0) + 1);
	const added = findings(texts, edits, paths, unedited).filter((finding) => {
		const left = before.get(key(finding)) ?? 0;
		before.set(key(finding), left - 1);
		return left <= 0;
	});
	return added.length > 0 ? `quest check rejects the result:\n${added.map(formatFinding).join("\n")}` : null;
}

/**
 * `quest check` on the tree with the edits. `paths` holds what exists at the top of the repository and under
 * `quest/`; deeper paths elsewhere are taken to exist, since the index never lists them. Without it, a path under
 * `quest/` must be a quest document and every other is taken to exist. `unedited` keeps each text's parse that the
 * edits leave alone, for another check of the same texts.
 */
function findings(
	texts: Texts,
	edits: Edits,
	paths: ReadonlySet<string> | null,
	unedited: Map<string, Doc>,
): Finding[] {
	const docs = [...new Set([...texts.keys(), ...edits.keys()])].flatMap((path) => {
		if (edits.has(path)) {
			const text = edits.get(path);
			return text === null || text === undefined ? [] : [parse(path, text)];
		}
		const text = texts.get(path);
		if (text === undefined) return [];
		const doc = unedited.get(path) ?? parse(path, text);
		unedited.set(path, doc);
		return [doc];
	});
	const exists = (path: string) => {
		const quest = path === "quest" || path.startsWith("quest/");
		// The repository root always exists.
		if (path === "") return true;
		if (edits.get(path) === null) return false;
		if (paths !== null && (quest || !path.includes("/"))) return paths.has(path);
		return !quest || docs.some((doc) => doc.path === path || doc.path.startsWith(`${path}/`));
	};
	return check(docs, exists);
}

/** A finding without its line, which an edit above it moves. */
function key(finding: Finding): string {
	return `${finding.path}: ${finding.message}`;
}

function recordOne(doc: Doc, text: string, decisions: Decision[]): { text: string } | string {
	const lines = text.split("\n");
	const items = entries(doc, WAITING).map((entry) => ({ entry, wait: readWait(entry).wait }));
	const drop = new Set<number>();
	const said: string[] = [];
	for (const decision of decisions) {
		const matched = items.filter(
			({ wait }) => wait !== null && onMaintainer(wait) && messageOf(wait) === decision.message,
		);
		const first = matched[0];
		if (!first) return `${doc.path} no longer asks "${decision.message}"`;
		for (const { entry } of matched) for (let i = entry.line; i <= entry.end; i++) drop.add(i - 1);
		// A decision answered with one of its own choices is named by its question, its line naming what was chosen and
		// rejected. One answered only in the person's own words keeps its choice list in the item, so the Plan still says
		// what was offered.
		const { choice } = decision.answer;
		const took = first.wait?.kind === "decision" && first.wait.choices.some((c) => c.label === choice);
		const choices = took ? choiceList(first.entry.parts) : undefined;
		const source = lines
			.slice(first.entry.line - 1, choices === undefined ? first.entry.end : choices.line - 1)
			.join(" ")
			.replace(/^\s*[-*+]\s+/, "")
			.replace(/^Maintainer(?:\s*\([^)]*\))?:\s*/i, "");
		said.push(line(oneLine(source), decision));
	}

	// The section goes with its last item, from its heading to the next, along with any prose about what waited.
	const heading = doc.headings.find((h) => h.text === WAITING);
	if (heading && items.every(({ entry }) => drop.has(entry.line - 1))) {
		const next = doc.headings.find((h) => h.line > heading.line)?.line ?? lines.length + 1;
		for (let i = heading.line - 1; i < next - 1; i++) drop.add(i);
	}

	// Newest first, as each Plan reads.
	const paragraphs = said.flatMap((s, i) => (i === 0 ? [s] : ["", s]));
	const inserts = new Map<number, string[]>();
	const plan = doc.headings.find((h) => h.text === "Plan");
	if (plan) {
		const after = lines[plan.line] ?? "";
		inserts.set(plan.line, ["", ...paragraphs, ...(after.trim() === "" ? [] : [""])]);
	} else {
		const goal = doc.headings.find((h) => h.text === "Goal");
		const next = doc.headings.find((h) => h.line > (goal?.line ?? 0) && h.text !== "Goal");
		const section = ["## Plan", "", ...paragraphs];
		if (next) inserts.set(next.line - 1, [...section, ""]);
		else inserts.set(lines.length, ["", ...section]);
	}

	const out: string[] = [];
	for (let i = 0; i <= lines.length; i++) {
		out.push(...(inserts.get(i) ?? []));
		if (i < lines.length && !drop.has(i)) out.push(lines[i] as string);
	}
	while (out.length > 0 && out[out.length - 1]?.trim() === "") out.pop();
	return { text: `${out.join("\n")}\n` };
}

/** The nested list a decision's choices come from: the one marking a choice `(Recommended)`, as `quest/core` reads it. */
function choiceList(parts: Part[]): NestedList | undefined {
	return parts.find(
		(part): part is NestedList =>
			typeof part !== "string" && part.bullets.some((bullet) => /\(recommended\)/i.test(bullet.text)),
	);
}

/**
 * The decision as its Plan line. Taking one of a choice list's choices rejects the others; an action's other report,
 * or an answer only in the person's own words, rejects nothing.
 */
export function line(item: string, decision: Decision): string {
	const { choice, text } = decision.answer;
	const words = text === null ? null : `"${oneLine(text)}"`;
	const chosen = choice !== null && words !== null ? `${choice}: ${words}` : (choice ?? words);
	const listed = decision.options.some((o) => o.recommended) && decision.options.some((o) => o.label === choice);
	const others = listed ? decision.options.map((o) => o.label).filter((label) => label !== choice) : [];
	const rejected = others.length > 0 ? ` (rejected: ${others.join("; ")})` : "";
	return `Decided ${decision.day} (${decision.by}, kixel.quest inbox) on "${item}": ✅ ${chosen}${rejected}.`;
}

/** Whitespace collapsed, so a person's own words can never open a heading, list, or block of their own. */
function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}
