// The comment by which a person picks one head of a PR to land, whatever its review leaves to the maintainer.

/**
 * Its first line, with nothing else on it, after markup such as `**`: `Maintainer decision: land <40-character sha>`,
 * or `land unreviewed <sha>`. It captures the `unreviewed`, if any, and the SHA. Any reason goes on the lines after.
 */
export const LAND_PICK =
	/^ {0,3}(?![ \t])[^A-Za-z>`~\n]*Maintainer decision\b[*_ \t]*:?[*_ \t]*land[ \t]+(unreviewed[ \t]+)?([\da-f]{40})[*_ \t]*(?:\r?\n|$)/i;

/** The comment that records a person's pick of `sha`, and why it needed one. */
export const landPickComment = (sha: string, why: string): string => `Maintainer decision: land ${sha}\n\n${why}`;

/** A writer's decision at the start of a comment, outside quotes and indented code. */
export const DECISION = /^ {0,3}(?![ \t])[^A-Za-z>`~\n]*(Maintainer|Orchestrator) decision\b/i;

/** Includes every spelling GitHub signals recognize, even a pick without a colon. */
export const maintainerDecision = (body: string): boolean => DECISION.exec(body)?.[1]?.toLowerCase() === "maintainer";
