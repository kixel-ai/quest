import { parser } from "./parse";

// A transcript post, `POST /ingest/transcripts`: one chunk of one session transcript file, which the server stores as
// one row per line keyed by the line's byte offset, so a retried or overlapping chunk replaces its own lines.

/**
 * One transcript file's consecutive complete lines from a byte offset, as the harness wrote them, in the one repository
 * whose GitHub ID it carries.
 */
export interface TranscriptUpload {
	repositoryId: number;
	/** The repository as lowercase `owner/repo`. */
	repository: string;
	/** The CLI that ran the session, as its record names it. */
	harness: string;
	/** The harness's session ID, as its record names it. */
	session: string;
	/** The file's name, never its local path: the session's own transcript or a sub-agent's. */
	file: string;
	/** The byte offset in the file where `text` starts, at the start of a line. */
	offset: number;
	/** The file's bytes from `offset` as UTF-8 text: one or more whole lines, each ending in `\n`. */
	text: string;
}

const { fail, isObject, text, exact, whole, pull, repository } = parser("transcript post");

/** The longest harness, session, or file name a post keeps, in characters; each is part of the table's sort key. */
export const TRANSCRIPT_NAME_LIMIT = 256;

/**
 * The most lines a post holds. Each becomes a row repeating the post's names, so this bounds what a post of many short
 * lines expands to; a sender splits a longer run of lines across posts.
 */
export const TRANSCRIPT_LINE_LIMIT = 10_000;

const name = (value: unknown, field: string): string => {
	const named = text(value, field);
	return named.length <= TRANSCRIPT_NAME_LIMIT
		? named
		: fail(`${field} is longer than ${TRANSCRIPT_NAME_LIMIT} characters`);
};

/**
 * A transcript post's body, failing whole on any missing or extra field, an overlong name, a file name that is a path,
 * or text that is not whole lines, holds more than {@link TRANSCRIPT_LINE_LIMIT} of them, or holds a lone surrogate.
 * The server derives each line's byte offset from its UTF-8 length, so a sender must post the file's bytes exactly as
 * UTF-8 text, never decoded with replacements.
 */
export function parseTranscript(value: unknown): TranscriptUpload {
	if (!isObject(value)) return fail("not an object");
	exact(value, ["repositoryId", "repository", "harness", "session", "file", "offset", "text"], "the post");
	const file = name(value.file, "the file");
	if (/[/\\\0]/.test(file) || file === "." || file === "..") fail("the file is not a file name");
	const body = text(value.text, "the text");
	if (!body.endsWith("\n")) fail("the text does not end in a whole line");
	let lines = 0;
	for (let at = body.indexOf("\n"); at !== -1; at = body.indexOf("\n", at + 1))
		if (++lines > TRANSCRIPT_LINE_LIMIT) fail(`the text holds more than ${TRANSCRIPT_LINE_LIMIT} lines`);
	// Under `u`, a surrogate pair reads as one code point, so only a lone surrogate matches.
	if (/\p{Surrogate}/u.test(body)) fail("the text is not well-formed Unicode");
	return {
		repositoryId: pull(value.repositoryId, "the repository ID"),
		repository: repository(value.repository, "the repository"),
		harness: name(value.harness, "the harness"),
		session: name(value.session, "the session"),
		file,
		offset: whole(value.offset, "the offset"),
		text: body,
	};
}
