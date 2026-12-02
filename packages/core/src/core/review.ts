// A PR body's `## Review` record, which `quest review` once wrote and `quest usage` still reads for older PRs.

import { SIZES, type Size, markdown } from "./doc";

/** The line that opens the record `quest review` writes, which only its rounds keep. */
export const REVIEW_MARK = "Rewritten by `quest review` after each round.";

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

/** The bounds of the PR review record. */
export const reviewSection = (body: string) => section(body, "Review");

/** The size a PR body's `## Models` section records, as `Size: M`, or null when it records no size Quest knows. */
export function recordedSize(body: string): Size | null {
	const heading = /^## Models[ \t]*\r?$/m.exec(body);
	if (!heading) return null;
	const rest = body.slice(heading.index + heading[0].length);
	for (const line of rest.slice(0, /^## /m.exec(rest)?.index ?? rest.length).split(/\r?\n/)) {
		const item = line.replace(/^\s*[-*]\s+/, "").trim();
		if (!item.startsWith("Size:")) continue;
		const size = item.slice("Size:".length).trim();
		if ((SIZES as readonly string[]).includes(size)) return size as Size;
	}
	return null;
}
