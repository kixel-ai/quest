// The comment by which a person picks one head of a PR to land, whatever its review leaves to the maintainer.

/**
 * Its first line, with nothing else on it, after markup such as `**`: `Maintainer decision: land <40-character sha>`,
 * or `land unreviewed <sha>`. It captures the `unreviewed`, if any, and the SHA. Any reason goes on the lines after.
 */
export const LAND_PICK =
	/^ {0,3}(?![ \t])[^A-Za-z>`~\n]*Maintainer decision\b[*_ \t]*:?[*_ \t]*land[ \t]+(unreviewed[ \t]+)?([\da-f]{40})[*_ \t]*(?:\r?\n|$)/i;

/** The comment that records a person's pick of `sha`, and why it needed one. */
export const landPickComment = (sha: string, why: string): string => `Maintainer decision: land ${sha}\n\n${why}`;

/** What follows `land` in a pick a command line writes: a SHA, or what the shell would replace with one. */
const TARGET = String.raw`land[ \t]+(?:unreviewed[ \t]+)?(?:[\da-f]{7,40}\b|[$\x60%\0])`;
const TYPED = new RegExp(String.raw`^[^A-Za-z>\x60~\n]*Maintainer decision\b[*_ \t]*:?[*_ \t]*${TARGET}`, "i");
const TYPED_DECISION = new RegExp(String.raw`^[*_ \t]*${TARGET}`, "i");

/** Whether a comment typed as `body` opens as {@link LAND_PICK} does, before the shell fills in its SHA. */
export const typesLandPick = (body: string): boolean => TYPED.test(body);

/** Whether `text` makes a `Maintainer decision: <text>` comment {@link typesLandPick} finds. */
export const typesLandDecision = (text: string): boolean => TYPED_DECISION.test(text);
