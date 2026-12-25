// A parked quest: a blocked draft's commits kept on a `parked/*` branch, which one line of the quest's `## Plan` names
// so `quest start` can resume them.
import { type Doc, type Entry, parse } from "./doc";

/** Where a parked quest's work is kept. */
export interface Parked {
	/** The branch, `parked/<quest path without .md>` as the quest was named when parked. */
	branch: string;
	/** The commit the work ended at, as 40 hexadecimal characters. */
	sha: string;
	/** The draft PR it came from. */
	pull: string | null;
}

const LINE = /^Parked: (parked\/\S+) @ ([0-9a-f]{40})(?: \((https:\/\/\S+)\))?$/;

/** The branch keeping the work of the quest at `path` while it is parked. */
export function parkedBranch(path: string): string {
	return `parked/${path.replace(/^quest\//, "").replace(/\.md$/, "")}`;
}

/** The `## Plan` line that names `parked`. */
export function parkedLine({ branch, sha, pull }: Parked): string {
	return `Parked: ${branch} @ ${sha}${pull === null ? "" : ` (${pull})`}`;
}

/** Whether `line` is one {@link parkedLine} writes. */
export const isParkedLine = (line: string): boolean => LINE.test(line.trimEnd());

/** Where `doc`'s `## Plan` says its work is parked, or null. */
export function parkedAt(doc: Doc): Parked | null {
	const found = doc.blocks.flatMap(({ section, text }) => {
		const match = section === "Plan" ? LINE.exec(text) : null;
		return match ? [{ branch: match[1]!, sha: match[2]!, pull: match[3] ?? null }] : [];
	});
	return found.at(-1) ?? null;
}

/** What {@link park} adds to a quest. */
export interface Parking {
	parked: Parked;
	/** Items for `## Waiting`, as Markdown list items; one the quest already has is left out. */
	waiting: readonly string[];
	/** Items for `## Scheduled`, which holds one date, so any replace the quest's. */
	scheduled: readonly string[];
	/** Whether a `## Waiting` item the quest has is dropped, as one the draft found cleared. */
	cleared(entry: Entry): boolean;
}

/** The sections that follow each one {@link park} may add, in the order the guide gives. */
const AFTER_PLAN = ["Role", "Hosts", "Waiting", "Scheduled", "Required", "Closes", "Related"];

/** The quest `text` parked: its waits merged with the draft's, and its `## Plan` naming where the work is kept. */
export function park(text: string, { parked, waiting, scheduled, cleared }: Parking): string {
	const eol = text.includes("\r\n") ? "\r\n" : "\n";
	const doc = parse("quest.md", text);
	const dropped = doc.entries.filter(
		(entry) =>
			(entry.section === "Waiting" && cleared(entry)) || (entry.section === "Scheduled" && scheduled.length > 0),
	);
	let lines = text.split(/\r?\n/).filter((line, index, all) => {
		// With the blank line that set it apart.
		const parked = isParkedLine(line) || (line.trim() === "" && isParkedLine(all[index + 1] ?? ""));
		return !parked && !dropped.some(({ line, end }) => index + 1 >= line && index < end);
	});
	lines = add(lines, "Plan", [parkedLine(parked)]);
	lines = add(lines, "Waiting", missing(lines, "Waiting", waiting));
	lines = add(lines, "Scheduled", missing(lines, "Scheduled", scheduled));
	return `${lines.join("\n").trimEnd()}\n`.replaceAll("\n", eol);
}

/** The lines of those `items` that no entry of `title` already reads the same as. */
function missing(lines: readonly string[], title: string, items: readonly string[]): string[] {
	const has = (text: string, section: string | null) =>
		parse("quest.md", text)
			.entries.filter((entry) => entry.section === section)
			.map((entry) => entry.text);
	const seen = new Set(has(lines.join("\n"), title));
	return items.flatMap((item) => {
		const [text] = has(item, null);
		if (text === undefined || seen.has(text)) return [];
		seen.add(text);
		return item.split(/\r?\n/);
	});
}

/** `lines` with `added` at the end of its `## <title>` section, made where the guide puts it, or gone if left empty. */
function add(lines: string[], title: string, added: string[]): string[] {
	const { headings, entries } = parse("quest.md", lines.join("\n"));
	// One blank line on each side of what is spliced in, whatever was there.
	const splice = (at: number, block: string[]) => [
		...lines.slice(0, at),
		...(lines[at - 1]?.trim() === "" ? [] : [""]),
		...block,
		...(lines[at]?.trim() === "" ? [] : [""]),
		...lines.slice(at),
	];
	const index = headings.findIndex(({ text }) => text === title);
	if (index < 0) {
		if (added.length === 0) return lines;
		const later = AFTER_PLAN.slice(AFTER_PLAN.indexOf(title) + 1);
		const next = headings.find(({ text }) => later.includes(text));
		return splice(next === undefined ? lines.length : next.line - 1, [`## ${title}`, "", ...added]);
	}
	const start = headings[index]!.line - 1;
	if (added.length === 0 && !entries.some(({ section }) => section === title))
		return [
			...lines.slice(0, start),
			...lines.slice(headings[index + 1] ? headings[index + 1]!.line - 1 : lines.length),
		];
	let end = headings[index + 1] ? headings[index + 1]!.line - 1 : lines.length;
	while (end > start + 1 && lines[end - 1]!.trim() === "") end--;
	// A list goes on without a gap; anything else, or the section's first line, needs one.
	const joins = end > start + 1 && title !== "Plan";
	return joins ? [...lines.slice(0, end), ...added, ...lines.slice(end)] : splice(end, added);
}
