// Uploading session transcripts to the configured ingest server, for a host whose user opted in at `quest setup
// --transcripts`: each session whose record the server stored, started at or after the opt-in, sub-agents included.
// Each file goes up as append-only chunks of complete lines from a per-file cursor, never the whole file again, and the
// server keys each line by its byte offset, so a resent chunk replaces its own rows. Kept apart from the legacy signed-in
// path in `transcripts.ts`, which the Worker's retirement deletes.
import {
	closeSync,
	existsSync,
	fstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";

import { INGEST, TRANSCRIPT_LINE_LIMIT, type TranscriptUpload, parseTranscript } from "@kixel-ai/quest-core/core";

import { eachLine } from "./messages";
import {
	type TranscriptConsent,
	holdingTelemetry,
	ingestTranscriptsDirectory,
	transcriptConsent,
} from "./telemetry-config";
import type { Session } from "./usage";
import { type Target, digest, readObject, writeObject } from "./user-config";

/** The field each harness's transcript lines stamp their instant in. */
const STAMPS: Record<string, RegExp> = {
	claude: /"timestamp"\s*:\s*"([^"]+)"/,
	codex: /"timestamp"\s*:\s*"([^"]+)"/,
	agy: /"created_at"\s*:\s*"([^"]+)"/,
};

/** The first instant a `harness` transcript records, epoch ms, or null when it records none. */
export function transcriptStart(harness: string, path: string): number | null {
	const stamp = STAMPS[harness];
	if (stamp === undefined) throw new Error(`quest cannot read a ${harness} transcript`);
	let found: number | null = null;
	eachLine(path, (line) => {
		const at = stamp.exec(line)?.[1];
		const ms = at === undefined ? NaN : Date.parse(at);
		if (Number.isNaN(ms)) return true;
		found = ms;
		return false;
	});
	return found;
}

/** One file's upload cursor: the byte offset its next chunk starts at, or "short" once the file shrank below it. */
type Cursor = number | "short";

/** One enrolled session's upload state, bound to the origin and opt-in it was enrolled under. */
interface Enrolled {
	origin: string;
	since: number;
	repositoryId: number;
	harness: string;
	session: string;
	/** Each transcript file, by local path, with its cursor. */
	files: Record<string, Cursor>;
	/** Whether a file may hold lines past its cursor: set at each enrollment, cleared once a pass reaches every end. */
	due: boolean;
}

const enrolledPath = (env: NodeJS.ProcessEnv, origin: string, harness: string, session: string) =>
	join(ingestTranscriptsDirectory(env, origin), `${digest(`${harness}\0${session}`)}.json`);

const same = (a: TranscriptConsent | null, b: TranscriptConsent) => a?.origin === b.origin && a.since === b.since;

/** The earliest instant `session`'s transcript files record, or null when none records one or a file is gone. */
function sessionStart(session: Session): number | null {
	let start: number | null = null;
	for (const file of session.files) {
		let at: number | null;
		try {
			at = transcriptStart(session.harness, file);
		} catch {
			// Deleted since token-max listed it, or a harness whose instants quest cannot read: never shown in scope.
			return null;
		}
		if (at !== null) start = start === null ? at : Math.min(start, at);
	}
	return start;
}

/**
 * Enroll each of `sessions`, whose records the ingest server at `origin` just stored under `repositoryId`, for
 * transcript upload when this host holds consent for `origin` and the session's transcript starts at or after it.
 * An enrolled session stays in scope, takes any new files, and is marked due, so its next pass sends the lines added
 * since.
 */
export async function enrollTranscripts(
	env: NodeJS.ProcessEnv,
	origin: string,
	repositoryId: number,
	sessions: Iterable<Session>,
): Promise<void> {
	const consent = transcriptConsent(env);
	if (consent?.origin !== origin) return;
	const inScope = [...sessions].filter((s) => {
		if (s.host !== null || s.id === null || s.files.length === 0) return false;
		if (existsSync(enrolledPath(env, origin, s.harness, s.id))) return true;
		const start = sessionStart(s);
		return start !== null && start >= consent.since;
	});
	if (inScope.length === 0) return;
	await holdingTelemetry(env, () => {
		if (!same(transcriptConsent(env), consent)) return;
		for (const s of inScope) {
			const path = enrolledPath(env, origin, s.harness, s.id!);
			const prior = readObject(path) as Partial<Enrolled>;
			const files: Record<string, Cursor> = { ...prior.files };
			for (const file of s.files) files[file] ??= 0;
			writeObject(path, {
				origin,
				since: consent.since,
				repositoryId,
				harness: s.harness,
				session: s.id!,
				files,
				due: true,
			} satisfies Enrolled);
		}
	});
}

/** POST one transcript chunk to the ingest server at `origin`, after checking its own parser takes it. */
export function postTranscript(
	fetch: typeof globalThis.fetch,
	origin: string,
	token: string,
	upload: TranscriptUpload,
): Promise<Response> {
	try {
		parseTranscript(upload);
	} catch (error) {
		throw new Error(
			`this quest built a transcript chunk its own parseTranscript refuses: ${(error as Error).message}`,
		);
	}
	return fetch(origin + INGEST.transcripts.path, {
		method: "POST",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: JSON.stringify(upload),
		// The token is the ingest server's alone, and a transcript must never leave the origin consent names.
		redirect: "error",
	});
}

/** What reading a file from its cursor found. */
type Read =
	| { kind: "gone" }
	| { kind: "short"; size: number }
	/** Complete lines from the cursor, none when the file holds no complete line past it. */
	| { kind: "lines"; bytes: Buffer }
	/** One line longer than any post takes, which ends `length` bytes past the cursor, newline included. */
	| { kind: "overlong"; length: number };

/** The most of a file one read holds: as much as one post takes, before JSON escaping grows it. */
const READ_LIMIT = INGEST.transcripts.limit;

function readFrom(path: string, offset: number): Read {
	let fd: number;
	try {
		fd = openSync(path, "r");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "gone" };
		throw error;
	}
	try {
		const { size } = fstatSync(fd);
		if (size < offset) return { kind: "short", size };
		const buffer = Buffer.alloc(Math.min(READ_LIMIT, size - offset));
		const read = readSync(fd, buffer, 0, buffer.length, offset);
		const bytes = buffer.subarray(0, read);
		const end = bytes.lastIndexOf(10);
		if (end >= 0) return { kind: "lines", bytes: bytes.subarray(0, end + 1) };
		if (read < READ_LIMIT) return { kind: "lines", bytes: Buffer.alloc(0) };
		// One line fills the whole read: find where it ends, without holding it, or wait while it is unfinished.
		const piece = Buffer.alloc(1 << 20);
		for (let at = offset + read; ;) {
			const n = readSync(fd, piece, 0, piece.length, at);
			if (n === 0) return { kind: "lines", bytes: Buffer.alloc(0) };
			const newline = piece.subarray(0, n).indexOf(10);
			if (newline >= 0) return { kind: "overlong", length: at + newline + 1 - offset };
			at += n;
		}
	} finally {
		closeSync(fd);
	}
}

const UTF8 = new TextDecoder("utf-8", { fatal: true });

/** A run of consecutive lines to post, or one line no post can carry, each `length` bytes of the file. */
type Piece =
	{ kind: "post"; text: string; lines: number; length: number } | { kind: "skip"; why: string; length: number };

/**
 * `bytes`, whole lines, as posts under the endpoint's size and line limits, with each line that is not UTF-8 or alone
 * is over the size limit as a skip between them, so every post holds consecutive lines exactly as the file has them.
 */
function pieces(bytes: Buffer, envelope: number): Piece[] {
	const out: Piece[] = [];
	const room = INGEST.transcripts.limit - envelope;
	let run: { lines: string[]; size: number; length: number } = { lines: [], size: 0, length: 0 };
	const flush = () => {
		if (run.lines.length > 0)
			out.push({ kind: "post", text: run.lines.join(""), lines: run.lines.length, length: run.length });
		run = { lines: [], size: 0, length: 0 };
	};
	for (let start = 0; start < bytes.length;) {
		const end = bytes.indexOf(10, start) + 1;
		const length = end - start;
		let line: string;
		try {
			line = UTF8.decode(bytes.subarray(start, end));
		} catch {
			flush();
			out.push({ kind: "skip", why: "is not UTF-8", length });
			start = end;
			continue;
		}
		start = end;
		// Its size inside the post's JSON string, escapes included.
		const size = Buffer.byteLength(JSON.stringify(line)) - 2;
		if (size > room) {
			flush();
			out.push({ kind: "skip", why: `is over ${INGEST.transcripts.limit} bytes posted`, length });
			continue;
		}
		if (run.size + size > room || run.lines.length === TRANSCRIPT_LINE_LIMIT) flush();
		run.lines.push(line);
		run.size += size;
		run.length += length;
	}
	flush();
	return out;
}

/** What a drain reports: notes for the stop hook, and whether the server refused this host's token. */
export interface Drained {
	notes: string[];
	refusedToken: boolean;
}

/**
 * Post every due enrolled transcript's lines past its cursors to `target`, the configured ingest server, while this
 * host's consent names it. Consent is rechecked under the lock an opt-out takes, before each post starts and before
 * each cursor moves, so no chunk leaves after an opt-out returns. A server without the endpoint (404), or a failure
 * that may pass, leaves the rest for a later pass; a refused chunk is dropped and said; a repository the server does
 * not admit (403) drops its sessions' uploads; a refused token (401) stops, for the caller to refuse it.
 */
export async function drainTranscripts(
	env: NodeJS.ProcessEnv,
	fetch: typeof globalThis.fetch,
	target: Target,
): Promise<Drained> {
	const drained: Drained = { notes: [], refusedToken: false };
	const consent = transcriptConsent(env);
	if (consent?.origin !== target.url) return drained;
	const dir = ingestTranscriptsDirectory(env, target.url);
	if (!existsSync(dir)) return drained;
	const endpoint = target.url + INGEST.transcripts.path;
	const once = (key: string, note: string) => {
		const marker = join(dir, "said", digest(key));
		if (existsSync(marker)) return;
		drained.notes.push(note);
		mkdirSync(join(dir, "said"), { recursive: true, mode: 0o700 });
		writeFileSync(marker, `${key}\n`);
	};
	/** Run `change` under the consent lock while consent stands, returning false once it does not. */
	const holding = async (change: () => void): Promise<boolean> => {
		let held = false;
		await holdingTelemetry(env, () => {
			if (!same(transcriptConsent(env), consent)) return;
			held = true;
			change();
		});
		return held;
	};
	const unadmitted = new Set<number>();
	for (const name of readdirSync(dir)
		.filter((n) => n.endsWith(".json"))
		.sort()) {
		const path = join(dir, name);
		let entry: Enrolled;
		try {
			entry = JSON.parse(readFileSync(path, "utf8")) as Enrolled;
		} catch (error) {
			// Purged between the listing and this read.
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw error;
		}
		if (!entry.due || entry.origin !== target.url || entry.since !== consent.since) continue;
		if (unadmitted.has(entry.repositoryId)) continue;
		const save = () => holding(() => existsSync(path) && writeObject(path, entry));
		const label = `${entry.harness} session ${entry.session}'s transcript`;
		let finished = true;
		files: for (const [file, cursor] of Object.entries(entry.files)) {
			if (cursor === "short") continue;
			let offset = cursor;
			for (;;) {
				const read = readFrom(file, offset);
				if (read.kind === "gone") {
					// Deleted locally: nothing more can come of it.
					delete entry.files[file];
					if (!(await save())) return drained;
					continue files;
				}
				if (read.kind === "short") {
					drained.notes.push(
						`${label} file ${basename(file)} is ${read.size} bytes, shorter than the ${offset} already uploaded, so it is not uploaded again`,
					);
					entry.files[file] = "short";
					if (!(await save())) return drained;
					continue files;
				}
				if (read.kind === "overlong") {
					drained.notes.push(
						`${label} file ${basename(file)} has a line at byte ${offset} over ${READ_LIMIT} bytes, which was dropped`,
					);
					offset += read.length;
					entry.files[file] = offset;
					if (!(await save())) return drained;
					continue;
				}
				if (read.bytes.length === 0) continue files;
				const upload = (text: string): TranscriptUpload => ({
					repositoryId: entry.repositoryId,
					harness: entry.harness,
					session: entry.session,
					file: basename(file),
					offset,
					text,
				});
				const envelope = Buffer.byteLength(JSON.stringify(upload("")));
				for (const piece of pieces(read.bytes, envelope)) {
					if (piece.kind === "skip") {
						drained.notes.push(
							`${label} file ${basename(file)} has a line at byte ${offset} that ${piece.why}, which was dropped`,
						);
					} else {
						let pending: Promise<Response> | undefined;
						if (
							!(await holding(
								() =>
									void (pending = postTranscript(
										fetch,
										target.url,
										target.token,
										upload(piece.text),
									)),
							))
						)
							return drained;
						// Started under the lock, so an opt-out waits for it to leave; answered outside it.
						let response: Response;
						try {
							response = await pending!;
						} catch (error) {
							drained.notes.push(
								`${endpoint} failed: ${error instanceof Error ? error.message : String(error)}; transcripts stay pending`,
							);
							return drained;
						}
						const said = `${endpoint} answered ${response.status}: ${(await response.text()).slice(0, 500)}`;
						if (response.status === 401) {
							drained.refusedToken = true;
							return drained;
						}
						if (response.status === 404) {
							once(
								`404:${target.url}`,
								`${said}; transcripts stay pending on this host until the server takes them`,
							);
							return drained;
						}
						if (response.status === 403) {
							unadmitted.add(entry.repositoryId);
							drained.notes.push(
								`${said}; dropped the pending transcripts of repository ${entry.repositoryId}`,
							);
							if (!(await holding(() => dropRepository(dir, entry.repositoryId)))) return drained;
							finished = false;
							break files;
						}
						if ([400, 413, 422].includes(response.status))
							drained.notes.push(
								`${said}; dropped ${label} file ${basename(file)}'s ${piece.lines} lines from byte ${offset}`,
							);
						else if (!response.ok) {
							drained.notes.push(`${said}; transcripts stay pending`);
							return drained;
						}
					}
					offset += piece.length;
					entry.files[file] = offset;
					if (!(await save())) return drained;
				}
			}
		}
		if (finished) {
			entry.due = false;
			if (!(await save())) return drained;
		}
	}
	return drained;
}

/** Remove every pending upload of `repositoryId` from an origin's directory. */
function dropRepository(dir: string, repositoryId: number): void {
	for (const name of readdirSync(dir).filter((n) => n.endsWith(".json"))) {
		const path = join(dir, name);
		if ((readObject(path) as Partial<Enrolled>).repositoryId === repositoryId) rmSync(path, { force: true });
	}
}
