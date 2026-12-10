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

/** One stored line: its byte offset in its file and its text without the newline. */
export interface TranscriptLine {
	offset: number;
	line: string;
}

const { fail, isObject, text, exact, whole, pull, repository } = parser("transcript post");

/**
 * A transcript post's body, failing whole on any missing or extra field, a file name that is a path, or text that is
 * not whole lines of well-formed Unicode, whose byte offsets would then not be the file's.
 */
export function parseTranscript(value: unknown): TranscriptUpload {
	if (!isObject(value)) return fail("not an object");
	exact(value, ["repositoryId", "repository", "harness", "session", "file", "offset", "text"], "the post");
	const file = text(value.file, "the file");
	if (/[/\\\0]/.test(file) || file === "." || file === "..") fail("the file is not a file name");
	const body = text(value.text, "the text");
	if (!body.endsWith("\n")) fail("the text does not end in a whole line");
	// Under `u`, a surrogate pair reads as one code point, so only a lone surrogate matches.
	if (/\p{Surrogate}/u.test(body)) fail("the text is not well-formed Unicode");
	return {
		repositoryId: pull(value.repositoryId, "the repository ID"),
		repository: repository(value.repository, "the repository"),
		harness: text(value.harness, "the harness"),
		session: text(value.session, "the session"),
		file,
		offset: whole(value.offset, "the offset"),
		text: body,
	};
}

/** The UTF-8 length of well-formed `text`, counted by code point, as the core has no ambient encoder. */
function utf8Length(text: string): number {
	let bytes = 0;
	for (const char of text) {
		const point = char.codePointAt(0)!;
		bytes += point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
	}
	return bytes;
}

/** A post's lines, each at its byte offset in the file: the post's offset plus the UTF-8 bytes before it. */
export function transcriptLines(upload: TranscriptUpload): TranscriptLine[] {
	const lines = upload.text.slice(0, -1).split("\n");
	let offset = upload.offset;
	return lines.map((line) => {
		const at = offset;
		offset += utf8Length(line) + 1;
		return { offset: at, line };
	});
}
