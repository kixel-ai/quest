import { entries, parse, REVIEW_MARK, reviewSection, rooted } from "@kixel-ai/quest-core/core";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmStrikethroughFromMarkdown } from "mdast-util-gfm-strikethrough";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmStrikethrough } from "micromark-extension-gfm-strikethrough";
import { gfmTable } from "micromark-extension-gfm-table";

// A PR body's `## Review` record, which `quest review` wrote before it posted each run to Kixel Quest. It counts for
// nothing: a card's and the queue's review comes from posted rounds alone (`counted` in `src/rounds.ts`), and this reads the body only for
// the reviewers it names, which a merge card and a closed PR's row show until the backfill gives them rows.

/** Markdown's tree as GitHub renders a PR body, which parses tables and strikethrough, and no other GFM syntax. */
export const markdown = (text: string) =>
	fromMarkdown(text, {
		extensions: [gfmStrikethrough(), gfmTable()],
		mdastExtensions: [gfmStrikethroughFromMarkdown(), gfmTableFromMarkdown()],
	});

/**
 * Where the body of the first level-2 section titled `title` runs: from after its heading's line to the next level-1
 * or level-2 heading's line, or the end. Only top-level headings count, as Markdown parses them, so an example inside
 * a code fence, a list, or a quote is text. Null without one.
 */
export function section(text: string, title: string): { start: number; end: number } | null {
	const lineStart = (offset: number) => text.lastIndexOf("\n", offset - 1) + 1;
	let start: number | undefined;
	for (const node of markdown(text).children) {
		if (node.type !== "heading" || node.depth > 2) continue;
		// Parsed from text, so every node has its offsets.
		const from = node.position?.start.offset ?? 0;
		if (start !== undefined) return { start, end: lineStart(from) };
		const to = node.position?.end.offset ?? text.length;
		if (
			node.depth === 2 &&
			text
				.slice(lineStart(from), to)
				.replace(/^##[ \t]+/, "")
				.trimEnd() === title
		)
			start = text[to] === "\r" ? to + 1 : to;
	}
	return start === undefined ? null : { start, end: text.length };
}

/** The quests a body's `## Follow-ups` links in its own repository, each once, in order. */
export function linked(body: string): string[] {
	const paths = entries(parse("pull.md", body), "Follow-ups").flatMap((entry) => {
		const path = entry.target === null ? null : rooted(entry.target);
		return path?.startsWith("quest/") ? [path] : [];
	});
	return [...new Set(paths)];
}

/** A local reviewer a `## Review` record names, and what its rounds on the branch found and got fixed. */
export interface LocalReview {
	/** Its harness, model, and effort, as the record names them. */
	seat: string;
	/** Whether it is the shadow, which runs beside the reviewer to measure a lower effort and gates nothing. */
	shadow: boolean;
	/** How many rounds it ran on the branch; missing from a record read before rounds were. */
	rounds?: number;
	findings: number;
	fixed: number;
	/** Missing from a record read before refutations were. */
	refuted?: number;
	/**
	 * Its latest round's score from 0 to 10, null when the latest run left it out or the record predates scores. Missing
	 * from a row read before scores were, which a full pass reads again once to fill.
	 */
	score?: number | null;
	/** Its score's one-sentence rationale, null without a score. */
	rationale?: string | null;
	/** Its latest round's session and number in it, which a reviewer in the latest round names; missing otherwise. */
	session?: string;
	round?: number;
	/** The head, or its prefix, the latest round reviewed, for a reviewer in it; missing otherwise. */
	head?: string;
}

/**
 * Each local reviewer `body`'s `## Review` record names, with its `Rounds:` line's findings, fixes, and refutations, and
 * its `Score:` line's score and rationale, which only a reviewer in the latest round has; none when it names none. A
 * block whose `Rounds:` or `Score:` line this version cannot read counts no findings or has no score.
 */
export function localReviews(body: string): LocalReview[] {
	const found = reviewSection(body);
	if (found === null) return [];
	const text = body.slice(found.start, found.end);
	const at = text.indexOf(REVIEW_MARK);
	if (at < 0) return [];
	const reviews: LocalReview[] = [];
	const head = /^- Head: ([0-9a-f]{12,40})\b/m.exec(text.slice(at))?.[1];
	for (const line of text.slice(at).split(/\r?\n/)) {
		const reviewer = /^- Reviewer: (.+?)(, shadow)?$/.exec(line);
		if (reviewer) {
			reviews.push({
				seat: reviewer[1] ?? "",
				shadow: reviewer[2] !== undefined,
				findings: 0,
				fixed: 0,
				refuted: 0,
				score: null,
				rationale: null,
			});
			continue;
		}
		const session = /^- Session: `([^`]+)`, round (\d+)$/.exec(line);
		const named = reviews.at(-1);
		if (session && named) {
			named.session = session[1] ?? "";
			named.round = Number(session[2]);
			if (head !== undefined) named.head = head;
			continue;
		}
		const score = parseScore(line);
		const scored = reviews.at(-1);
		if (score && scored) {
			scored.score = score.score;
			scored.rationale = score.rationale;
			continue;
		}
		const rounds = /^- Rounds: (?:(\d+);)?.*\bfindings (\d+)\b.*: fixed (\d+)\b(?:, refuted (\d+)\b)?/.exec(line);
		const last = reviews.at(-1);
		if (rounds && last) {
			if (rounds[1] !== undefined) last.rounds = Number(rounds[1]);
			last.findings = Number(rounds[2]);
			last.fixed = Number(rounds[3]);
			last.refuted = Number(rounds[4] ?? 0);
		}
	}
	return reviews;
}

// Reads `- Score: N/10, <code span>` in one pass: a backreference regex here
// backtracks cubically on a long backtick run in a hostile PR body.
function parseScore(line: string): { score: number; rationale: string } | null {
	const head = /^- Score: (\d+)\/10, /.exec(line);
	if (!head || Number(head[1]) > 10) return null;
	const rest = line.slice(head[0].length);
	let fence = 0;
	while (rest[fence] === "`") fence++;
	if (fence === 0 || rest.length < 2 * fence || !rest.endsWith("`".repeat(fence))) return null;
	let inner = rest.slice(fence, rest.length - fence);
	if (inner.startsWith(" ")) inner = inner.slice(1);
	if (inner.endsWith(" ")) inner = inner.slice(0, -1);
	return { score: Number(head[1]), rationale: inner };
}
