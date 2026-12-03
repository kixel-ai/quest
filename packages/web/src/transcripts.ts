import { Access, holds } from "./access";
import { reread, Unknown } from "./auth";
import * as raw from "./raw";
import { bearer, replayPosts } from "./records";

// Session transcripts, stored for people who agreed at `quest login`: each gzipped in the raw store under its sender as
// `quest` sent it, nothing scrubbed, so a metric added later can be derived again from the whole session. One is
// readable by its sender and by the maintainers of the repository its session's record names, each such read logged
// before it is served. Turning the setting off deletes every one its person sent.

/** The most a transcript upload sends, gzipped: Cloudflare's own limit on a request body. */
export const LIMIT = 100 * 1024 * 1024;

/**
 * How recent a maintainer's membership read must be to read someone else's transcript: one read again at each read but
 * for a minute's run of them, so a lost ownership stops reads within a minute and a script reading a repository's
 * history costs GitHub a read a minute.
 */
const READ_AGE = 60 * 1000;

/** What `PUT /transcripts/<harness>/<session>` sends. */
export interface Upload {
	authorization: string | undefined;
	harness: string;
	session: string;
	/** Its `Content-Length`, which a stream into R2 needs ahead. */
	length: string | undefined;
	body: ReadableStream<Uint8Array> | null;
}

/**
 * What became of an upload. A 403 says its sender has not agreed to store transcripts, so `quest` sends none until it
 * logs in again; a 404 says the store holds no record of the session from its sender yet, so it sends the record first.
 */
export type Stored = { status: 200 } | { status: 400 | 401 | 403 | 404 | 411 | 413; error: string };

const NOT_AGREED = "Its sender has not agreed at quest login to store their transcripts, or turned that off since.";

/** When the person last agreed to store their transcripts, or null while they have not. */
async function agreed(env: Env, githubId: number): Promise<number | null> {
	return env.DB.prepare("SELECT transcripts_at FROM people WHERE github_id = ?")
		.bind(githubId)
		.first<number | null>("transcripts_at");
}

/** The repository of session `session`'s record, when the person sent it, and whether they can still read it. */
async function sent(
	env: Env,
	sender: number,
	harness: string,
	session: string,
): Promise<{ repository: number; readable: boolean } | null> {
	const row = await env.DB.prepare(
		`SELECT s.repository_id AS repository,
			EXISTS (SELECT 1 FROM repositories r WHERE r.id = s.repository_id AND ${holds(Access.read, "?3")}) AS readable
		FROM session_owners s WHERE s.harness = ?1 AND s.session = ?2 AND s.sender = ?3`,
	)
		.bind(harness, session, sender)
		.first<{ repository: number; readable: number }>();
	return row === null ? null : { repository: row.repository, readable: row.readable === 1 };
}

/**
 * Stores the transcript of a session whose record its sender sent, replacing an earlier copy, once it is whole gzip.
 * It streams into R2, so the Worker never holds more than a chunk of it, and lands only if the person still agreed, as
 * they had when it began, once it is there: turning the setting off meanwhile deletes it, here or in the turning off.
 */
export async function store(env: Env, upload: Upload, now: number): Promise<Stored> {
	const token = await bearer(env, upload.authorization, now);
	if (token === null) return { status: 401, error: "This token was never issued here, or it was revoked." };
	if (!token.member)
		return { status: 403, error: "Only members of an allowed organization may store session transcripts." };
	const sender = token.githubId;
	const since = await agreed(env, sender);
	if (since === null) return { status: 403, error: NOT_AGREED };
	if (upload.length === undefined || upload.body === null)
		return { status: 411, error: "Send its length in Content-Length." };
	const length = /^[0-9]{1,10}$/.test(upload.length) ? Number(upload.length) : Number.NaN;
	if (!(length > 0)) return { status: 400, error: "Content-Length is not a length, or names an empty body." };
	if (length > LIMIT) return { status: 413, error: `Over ${LIMIT / 1024 / 1024} MiB gzipped.` };
	const { harness, session } = upload;
	let owned = await sent(env, sender, harness, session);
	if (owned === null) {
		// A record whose derive the posts upload left owed is derived here, as by the next upload.
		await replayPosts(env).catch((err) => console.error("deriving the posts log failed", err));
		owned = await sent(env, sender, harness, session);
		if (owned === null)
			return { status: 404, error: `No record of ${harness} session ${session} from its sender: send it first.` };
	}
	if (!owned.readable)
		return { status: 403, error: "Its sender no longer belongs to that session's repository's organization." };
	const repository = owned.repository;
	const of = { sender, harness, session };
	const check = { failed: false };
	try {
		const checked = whole(upload.body, check).pipeThrough(new FixedLengthStream(length));
		await raw.putTranscript(env, of, checked, { repository, agreed: since });
	} catch (err) {
		if (check.failed) return { status: 400, error: "Not one whole gzip stream." };
		throw err;
	}
	if ((await agreed(env, sender)) !== since) {
		await env.RAW.delete(raw.transcriptKey(of));
		return { status: 403, error: NOT_AGREED };
	}
	return { status: 200 };
}

/**
 * `body` as it streams by, erroring and marking `check` failed unless it is one whole gzip stream, so R2 never keeps a
 * transcript that would not read back. Its last chunk waits for the check, since R2 may end the put once it has the
 * length's bytes, before the stream closes; what it inflates is dropped as it comes.
 */
function whole(body: ReadableStream<Uint8Array>, check: { failed: boolean }): ReadableStream<Uint8Array> {
	const inflate = new DecompressionStream("gzip");
	const writer = inflate.writable.getWriter();
	const inflated = inflate.readable.pipeTo(new WritableStream());
	// Awaited at the end; a failure before then fails the write that meets it.
	inflated.catch(() => {});
	const fail = (err: unknown): never => {
		check.failed = true;
		throw err;
	};
	let last: Uint8Array | undefined;
	return body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			async transform(chunk, controller) {
				await writer.write(chunk).catch(fail);
				if (last !== undefined) controller.enqueue(last);
				last = chunk;
			},
			async flush(controller) {
				await writer.close().catch(fail);
				await inflated.catch(fail);
				if (last !== undefined) controller.enqueue(last);
			},
		}),
	);
}

/** What `GET /transcripts/<harness>/<session>` asks. */
export interface Ask {
	authorization: string | undefined;
	harness: string;
	session: string;
}

/** A transcript as served, gzipped, or why not. */
export type Read = { status: 200; body: ReadableStream; size: number } | { status: 401 | 404; error: string };

/**
 * The transcript of a session, for its sender or, under the agreement and repository it was uploaded with, an owner of
 * the account that holds that repository, as GitHub's memberships say within the last minute (of the accounts they
 * own in, or every account for anyone who owns none). An owner's read is logged
 * before it is served. Anyone else, and a session with no transcript, is told the same: there is none they may read.
 */
export async function read(env: Env, ask: Ask, now: number): Promise<Read> {
	const token = await bearer(env, ask.authorization, now);
	if (token === null) return { status: 401, error: "This token was never issued here, or it was revoked." };
	const reader = token.githubId;
	const none = { status: 404, error: "No transcript of that session that this token's holder may read." } as const;
	if (!token.member) return none;
	const record = () =>
		env.DB.prepare(
			`SELECT s.sender, s.repository_id, p.transcripts_at AS agreed,
				EXISTS (SELECT 1 FROM repositories r WHERE r.id = s.repository_id AND ${holds(Access.read, "?3")}) AS readable
			FROM session_owners s
			LEFT JOIN people p ON p.github_id = s.sender WHERE s.harness = ?1 AND s.session = ?2`,
		)
			.bind(ask.harness, ask.session, reader)
			.first<{ sender: number; repository_id: number; agreed: number | null; readable: number }>();
	const row = await record();
	if (row?.sender === reader) {
		// Even the sender must still belong to the session's repository's organization to read its transcript.
		if (row.readable !== 1) return none;
	} else {
		// What is read again comes from the reader, never the row, so a partial outage answers a session that exists and
		// one that does not alike. A maintainer waits only on the accounts they maintain in, an outage elsewhere holding
		// them up no more than it does a transcript they could not read anyway; anyone else waits on every account.
		const { results: maintained } = await env.DB.prepare(
			`SELECT min(r.id) AS id FROM repositories r WHERE ${holds(Access.maintain)} GROUP BY r.installation_id`,
		)
			.bind(reader)
			.all<{ id: number }>();
		if (
			!(await reread(
				env,
				reader,
				now - READ_AGE,
				now,
				maintained.map(({ id }) => id),
			))
		)
			throw new Unknown();
		// Only a sender who still agrees shares with maintainers, so what a failed turning off left is theirs alone.
		const id = row?.agreed != null ? row.repository_id : null;
		// Checked since the re-read, should the repository have moved to an account it did not ask.
		const maintains = await env.DB.prepare(
			`SELECT 1 FROM repositories r WHERE r.id = ?2 AND ${holds(Access.maintain, "?1", "?3")}`,
		)
			.bind(reader, id, now - READ_AGE)
			.all();
		if (maintains.results.length === 0) return none;
	}
	if (row === null) return none;
	const object = await env.RAW.get(
		raw.transcriptKey({ sender: row.sender, harness: ask.harness, session: ask.session }),
	);
	if (object === null) return none;
	if (reader === row.sender) return { status: 200, body: object.body, size: object.size };
	try {
		// A maintainer reads it only under the agreement and repository it was uploaded with, both read again now that it
		// is fetched: one left from an earlier agreement, or whose record moved to another repository since, is not theirs.
		const again = await record();
		const bound = object.customMetadata ?? {};
		if (
			again === null ||
			again.agreed === null ||
			bound.agreed !== String(again.agreed) ||
			bound.repository !== String(again.repository_id) ||
			again.repository_id !== row.repository_id
		) {
			await object.body.cancel();
			return none;
		}
		await env.DB.prepare(
			`INSERT INTO transcript_reads (sender, harness, session, repository_id, reader, read_at)
			VALUES (?, ?, ?, ?, ?, ?)`,
		)
			.bind(row.sender, ask.harness, ask.session, row.repository_id, reader, now)
			.run();
	} catch (err) {
		await object.body.cancel();
		throw err;
	}
	return { status: 200, body: object.body, size: object.size };
}

/** One read of a person's transcript by a maintainer. */
export interface Reading {
	/** Its place in the log, which pages older reads. */
	id: number;
	reader: string;
	repository: string;
	harness: string;
	session: string;
	at: number;
}

/** Where a person's transcripts stand, as their Tokens page shows it. */
export interface Setting {
	/** When they last agreed to store them, or null while they have not. */
	since: number | null;
	/** Whether any they sent may be stored: always while it is on, and while off, any a failed turning off left. */
	stored: boolean;
	/** A page of reads of them by maintainers, newest first. */
	reads: Reading[];
	/** Where the next page of older reads starts, or null when this page holds the oldest. */
	older: number | null;
}

/** How many of a person's reads a page lists. */
const READS_SHOWN = 20;

/** Where the person's transcripts stand, with the page of reads before read `before`, or the latest. */
export async function setting(env: Env, githubId: number, before: number | null = null): Promise<Setting> {
	const [turned, reads] = await Promise.all([
		env.DB.prepare("SELECT transcripts_at AS since, transcripts_off_at AS off FROM people WHERE github_id = ?")
			.bind(githubId)
			.first<{ since: number | null; off: number | null }>(),
		env.DB.prepare(
			`SELECT coalesce((SELECT login FROM people p WHERE p.github_id = t.reader), '#' || t.reader) AS reader,
				coalesce((SELECT r.owner || '/' || r.name FROM repositories r WHERE r.id = t.repository_id), '') AS repository,
				t.rowid AS id, t.harness, t.session, t.read_at AS at
			FROM transcript_reads t WHERE t.sender = ?1 AND (?2 IS NULL OR t.rowid < ?2)
			ORDER BY t.rowid DESC LIMIT ${READS_SHOWN + 1}`,
		)
			.bind(githubId, before)
			.all<Reading>(),
	]);
	// While it is on, the page offers turning it off whatever is stored. Off, only one turned off before, which may have
	// left some, lists the bucket: none was ever stored for one never turned on.
	const since = turned?.since ?? null;
	const stored = since !== null || (turned?.off != null && (await raw.hasTranscripts(env, githubId)));
	const page = reads.results.slice(0, READS_SHOWN);
	const older = reads.results.length > READS_SHOWN ? (page.at(-1)?.id ?? null) : null;
	return { since, stored, reads: page, older };
}

/**
 * Turns the person's setting off, then deletes every transcript they sent, and returns how many: an upload under way
 * either lands before the delete lists it or finds the setting changed and deletes its own. A `quest login` they
 * approved whose host has not yet collected its token is cancelled with it, so an agreement given before cannot turn it
 * on again; that host runs `quest login` again.
 */
export async function turnOff(env: Env, githubId: number, now: number): Promise<number> {
	await env.DB.batch([
		env.DB.prepare("UPDATE people SET transcripts_at = NULL, transcripts_off_at = ?2 WHERE github_id = ?1").bind(
			githubId,
			now,
		),
		env.DB.prepare("DELETE FROM logins WHERE github_id = ?").bind(githubId),
	]);
	return raw.withdraw(env, githubId);
}
