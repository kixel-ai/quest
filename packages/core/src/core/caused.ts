import { SEVERITIES, type Severity } from "./reviews";
import { section } from "./review";
import { type BreakageRecord, FINDERS, type Finder } from "./breakage";

// A PR body's `## Caused by` lines, as the guide writes them:
// `- [owner/repo#N](url) - what it got wrong (found by check|reviewer <name>|queue|canary|person|customer; severity
// low|medium|high; replaces <PR URL>; incident <id>)`.
// A line that does not start with its culprit explains why no single PR caused the fix, and needs no finder.

/** One `## Caused by` line that names a culprit. */
export interface Caused {
	/** The culprit's repository as lowercase `owner/repo`. */
	repository: string;
	culprit: number;
	/** Null when the line names none, or one outside {@link FINDERS}. */
	found: Finder | null;
	/** The reviewer a `reviewer` finder names, or null. */
	reviewer: string | null;
	/** The incident ID the line names, if any. */
	incident: string | null;
	/** How far the regression reached, when the line says. */
	severity: Severity | null;
	/** The earlier fix, closed unmerged, that this line's fix redoes, as its URL or a link to it names it. */
	replaces: { repository: string; number: number } | null;
	/** The line's number in the body, from 1. */
	at: number;
}

/** The culprit a line starts with, as the guide's link or a bare reference, with the ` - ` that opens what it got wrong. */
const CULPRIT = /^\[?([\w.-]+\/[\w.-]+)#(\d+)\]?(?:\([^)]*\))?(\s+[-\u2013\u2014:]\s)?/;
/** The parenthesized group that ends a line, where a Markdown link's parentheses may stand. */
const GROUP = /\(((?:[^()]|\([^()]*\))*)\)\s*\.?\s*$/;
/** A group's first field naming its finder, `found by [a|an|the] <finder> …`, and what follows the finder. */
const FOUND = /^\s*found by\s+(?:(?:an?|the)\s+)?([A-Za-z]+)(?![\w-])([^()]*)$/i;
/** An incident runs to the next valid field, with spaces and semicolons allowed in its ID. */
const INCIDENT = /^\s*incident\s+(.*?)\s*$/i;
const SEVERITY = new RegExp(`^\\s*severity\\s+(${SEVERITIES.join("|")})\\s*$`, "i");
const REPLACES = /^\s*replaces\s+(\S+)\s*$/i;
/** A pull request as its URL or a Markdown link to it names it. */
const PULL_URL = /^(?:\[[^\]]*\]\()?https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)\)?$/i;
/** The longest reviewer name a line keeps; anything longer is prose, not a name. */
const NAME_LIMIT = 100;

function replacedFix(field: string): Caused["replaces"] {
	const match = PULL_URL.exec(REPLACES.exec(field)?.[1] ?? "");
	const number = Number(match?.[2]);
	if (match === null || !Number.isSafeInteger(number) || number < 1) return null;
	return { repository: (match[1] as string).toLowerCase(), number };
}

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
		const fields = GROUP.exec(text)?.[1]?.split(";") ?? [];
		const said = FOUND.exec(fields[0] ?? "");
		// A reference opening the line with neither the dash nor a finder after it is context, not the culprit.
		if (culprit === null || (culprit[3] === undefined && said === null)) return [];
		const number = Number(culprit[2]);
		// No pull request is numbered 0 or past what a record holds.
		if (!Number.isSafeInteger(number) || number < 1) return [];
		const word = said?.[1]?.toLowerCase();
		const found = (FINDERS as readonly string[]).includes(word ?? "") ? (word as Finder) : null;
		const name = found === "reviewer" ? (said?.[2]?.trim() ?? "") : "";
		const metadata = fields.map((field) => ({
			severity: (SEVERITY.exec(field)?.[1]?.toLowerCase() as Severity | undefined) ?? null,
			replaces: replacedFix(field),
		}));
		const start = fields.findIndex((field) => INCIDENT.test(field));
		const end = metadata.findIndex(({ severity, replaces }, index) => index > start && (severity || replaces));
		const incident =
			start < 0 ? null : INCIDENT.exec(fields.slice(start, end < 0 ? undefined : end).join(";"))?.[1];
		return [
			{
				repository: (culprit[1] as string).toLowerCase(),
				culprit: number,
				found,
				reviewer: name.length <= NAME_LIMIT && /[\p{L}\p{N}]/u.test(name) ? name : null,
				incident: incident || null,
				severity: metadata.find(({ severity }) => severity !== null)?.severity ?? null,
				replaces: metadata.find(({ replaces }) => replaces !== null)?.replaces ?? null,
				at: line,
			},
		];
	});
}

/**
 * Why the queue refuses a culprit line without a valid finder, reviewer name, or severity, or null when all lines pass.
 * Locate each line by number so the comment needn't repeat the PR body.
 */
export function refused(body: string): string | null {
	const missing: number[] = [];
	const unnamed: number[] = [];
	const unrated: number[] = [];
	for (const line of causedBy(body)) {
		// A line with no finder is fixed by its hint, which already shows the severity.
		if (line.found === null) missing.push(line.at);
		else if (line.found === "reviewer" && line.reviewer === null) unnamed.push(line.at);
		else if (line.severity === null) unrated.push(line.at);
	}
	const subject = (lines: number[]) =>
		`its \`## Caused by\` ${lines.length === 1 ? "line" : "lines"} ${lines.join(", ")} of its description ${lines.length === 1 ? "names" : "name"}`;
	const problems = [];
	if (missing.length > 0)
		problems.push(
			`${subject(missing)} a culprit with no finder from ${FINDERS.join(", ")}. Use (found by <finder>; severity <low|medium|high>), such as "(found by check; severity medium)"`,
		);
	if (unnamed.length > 0)
		problems.push(
			`${subject(unnamed)} a reviewer without giving a name. Add the name of the reviewer who found the bug after "found by reviewer"`,
		);
	if (unrated.length > 0)
		problems.push(
			`${subject(unrated)} a culprit with no severity. Add "severity <${SEVERITIES.join("|")}>" to its parenthesized fields, such as "(found by check; severity medium)"`,
		);
	return problems.length === 0
		? null
		: `${problems.join(". ")} and pick it again, since editing the description is enough`;
}

/** A merged fix, as the index read it. */
export interface Fix {
	/** Its repository as lowercase `owner/repo`. */
	repository: string;
	number: number;
	/** When it opened, ISO 8601 UTC, which is when its breakages count as found. */
	created: string;
	body: string;
}

/**
 * The breakages `fix`'s `## Caused by` lines record, one per culprit and incident, the first line of each kept. Its
 * culprit record holds only the number: the index reads the rest from the culprit's own closed row. Only a culprit in
 * the fix's own repository is recorded, and a replaced fix only there too; a line naming the fix itself records none.
 */
export function breakagesOf(fix: Fix): BreakageRecord[] {
	const out = new Map<string, BreakageRecord>();
	for (const line of causedBy(fix.body)) {
		if (line.repository !== fix.repository || line.culprit === fix.number) continue;
		const replaces = line.replaces?.repository === fix.repository ? line.replaces.number : null;
		// The fields a line does not say are left out, so a Worker older than them still derives the record.
		const record: BreakageRecord = {
			repository: line.repository,
			culprit: { number: line.culprit, merged: null, tier: null, size: null, writers: [], reviewers: [] },
			fix: fix.number,
			incident: line.incident,
			found: line.found,
			at: fix.created,
			...(line.reviewer !== null && { reviewer: line.reviewer }),
			...(line.severity !== null && { severity: line.severity }),
			...(replaces !== null && { replaces }),
		};
		const key = JSON.stringify(line.incident ?? line.culprit);
		if (!out.has(key)) out.set(key, record);
	}
	return [...out.values()];
}
