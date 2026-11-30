import { section } from "./review";
import { FINDERS, type Finder } from "./schema";

// A PR body's `## Caused by` lines, as the guide writes them:
// `- [owner/repo#N](url) - what it got wrong (found by check|reviewer <name>|queue|canary|person|customer; incident <id>)`.
// A line that does not start with its culprit explains why no single PR caused the fix, and needs no finder.

/** One `## Caused by` line that names a culprit. */
export interface Caused {
	/** The culprit's repository as lowercase `owner/repo`. */
	repository: string;
	culprit: number;
	/** Null when the line names none, or one outside {@link FINDERS}. */
	found: Finder | null;
	/** The reviewer a `reviewer` finder names, such as `Pullfrog`; null for any other finder or a bare `reviewer`. */
	reviewer: string | null;
	/** The incident ID the line names, if any. */
	incident: string | null;
	/** The line's number in the body, from 1. */
	at: number;
}

/** The culprit a line starts with, as the guide's link or a bare reference, with the ` - ` that opens what it got wrong. */
const CULPRIT = /^\[?([\w.-]+\/[\w.-]+)#(\d+)\]?(?:\([^)]*\))?(\s+[-\u2013\u2014:]\s)?/;
/** The `(found by [a|an|the] <finder> …; incident <id>)` group that ends a line, as the records reader reads it. */
const FOUND = /\(\s*found by\s+(?:(?:an?|the)\s+)?([A-Za-z]+)(?![\w-])([^;()]*)(?:;[^()]*)?\)\s*\.?\s*$/i;
const INCIDENT = /\bincident\s+([^\s;)]+)/i;

/** The list items of a body's `## Caused by` section with their line numbers, each with its continuation lines joined. */
function items(body: string): { line: number; text: string }[] {
	const found = section(body, "Caused by");
	if (found === null) return [];
	const out: { line: number; text: string }[] = [];
	const first = body.slice(0, found.start).split("\n").length;
	let fenced = false;
	let open = false;
	let after = false;
	for (const [i, raw] of body.slice(found.start, found.end).split(/\r?\n/).entries()) {
		// An example in a code fence is text, as the section's own headings are.
		if (/^\s*(```|~~~)/.test(raw)) {
			fenced = !fenced;
			open = false;
			continue;
		}
		if (fenced) continue;
		if (/^\s*([-*+]|\d+[.)])\s/.test(raw)) {
			out.push({ line: first + i, text: raw.replace(/^\s*([-*+]|\d+[.)])\s+/, "").trim() });
			open = true;
			after = false;
		} else if (raw.trim() === "") after = open;
		// A continuation line, as Markdown renders it, belongs to the item above: lazy, or indented after a blank line.
		else if (open && (!after || /^\s/.test(raw))) {
			(out[out.length - 1] as { text: string }).text += ` ${raw.trim()}`;
			after = false;
		} else open = false;
	}
	return out;
}

/** Every line of `body`'s `## Caused by` that starts with a culprit. */
export function causedBy(body: string): Caused[] {
	return items(body).flatMap(({ line, text }) => {
		const culprit = CULPRIT.exec(text);
		const said = FOUND.exec(text);
		// A reference opening the line with neither the dash nor a finder after it is context, not the culprit.
		if (culprit === null || (culprit[3] === undefined && said === null)) return [];
		const word = said?.[1]?.toLowerCase();
		const found = (FINDERS as readonly string[]).includes(word ?? "") ? (word as Finder) : null;
		const name = found === "reviewer" ? (said?.[2]?.trim() ?? "") : "";
		return [
			{
				repository: (culprit[1] as string).toLowerCase(),
				culprit: Number(culprit[2]),
				found,
				reviewer: name === "" ? null : name,
				incident: INCIDENT.exec(said?.[0] ?? "")?.[1] ?? null,
				at: line,
			},
		];
	});
}

/**
 * Why the queue refuses a PR whose body's `## Caused by` has lines naming a culprit but no valid finder, or null when
 * every such line passes or there are none. It names the body's lines by number and never quotes one, since a line may
 * be as long as the body, and a comment is not.
 */
export function refused(body: string): string | null {
	const bad = causedBy(body).filter((c) => c.found === null);
	if (bad.length === 0) return null;
	const lines = bad.map((c) => c.at).join(", ");
	return `its \`## Caused by\` ${bad.length === 1 ? "line" : "lines"} ${lines} of its description ${bad.length === 1 ? "names" : "name"} a culprit with no finder from ${FINDERS.join(", ")}; end each with (found by <finder>), such as "(found by check)", push, and pick it again`;
}
