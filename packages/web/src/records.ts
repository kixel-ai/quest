import type { Role } from "@kixel-ai/quest-core/core";
import { Access, ELIGIBLE, holds } from "./access";
import { ACCESS_AGE, current, type ReviewCheck, reread, Unknown } from "./auth";
import { breakagesOf, type Fix } from "./caused";
import { chunks } from "./chunks";
import { sha256 } from "./crypto";
import * as decisionRecords from "./decision-records";
import * as fanout from "./fanout";
import * as heartbeats from "./heartbeats";
import { notify } from "./live";
import * as raw from "./raw";
import { repository } from "./repos";
import type { LocalReview } from "./review";
import * as rounds from "./rounds";

export { chunks, fits } from "./chunks";

import {
	type BreakageRecord,
	type Finder,
	parseBreakage,
	parseUpload,
	type RecordUpload,
	type SessionRecord,
	type SessionWait,
	WAIT_KINDS,
} from "./schema";
import { type Db, people, type Query, type Value } from "./store";
import { VISIBLE } from "./visible";

// The benchmark's record store: each agent session's record and each breakage as `quest` uploads them, beside what the
// index reads from GitHub of each closed PR and Actions run. Each upload is appended to the raw store as sent before
// anything derives from it, and these tables are views replayed from that log into each repository's object. A page
// lists from D1 the repositories the person can read, asks each object for its part, and adds the parts up.

/** One of a person's tokens for `quest`'s record sender, without the token, which is shown once. */
export interface RecordToken {
	id: number;
	label: string;
	createdAt: number;
	usedAt: number | null;
}

/** The longest label a token takes. */
export const LABEL_LIMIT = 100;

/** A token's label as given, trimmed, or null when it is not one line of at most {@link LABEL_LIMIT} characters. */
export function parseLabel(value: unknown): string | null {
	const label = typeof value === "string" ? value.trim() : "";
	return label === "" || label.length > LABEL_LIMIT || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(label) ? null : label;
}

/** The person's tokens, newest first. */
export async function tokens(env: Env, githubId: number): Promise<RecordToken[]> {
	const { results } = await env.DB.prepare(
		"SELECT id, label, created_at, used_at FROM record_tokens WHERE github_id = ? ORDER BY id DESC",
	)
		.bind(githubId)
		.all<{ id: number; label: string; created_at: number; used_at: number | null }>();
	return results.map((row) => ({ id: row.id, label: row.label, createdAt: row.created_at, usedAt: row.used_at }));
}

/**
 * The statements revoking one of the person's tokens, or when `id` is null every one, with the `quest login` approval
 * not yet collected that would issue the next.
 */
export function revocations(env: Env, githubId: number, id: number | null): D1PreparedStatement[] {
	const tokens = env.DB.prepare("DELETE FROM record_tokens WHERE github_id = ?1 AND (?2 IS NULL OR id = ?2)").bind(
		githubId,
		id,
	);
	return id === null ? [tokens, env.DB.prepare("DELETE FROM logins WHERE github_id = ?").bind(githubId)] : [tokens];
}

/** Revokes what {@link revocations} names, at once. */
export async function revoke(env: Env, githubId: number, id: number | null): Promise<void> {
	await env.DB.batch(revocations(env, githubId, id));
}

/** Revokes the token itself, as `quest logout` does: nothing, as with a token never issued, when it is not held. */
export async function revokeHash(env: Env, token: string): Promise<void> {
	await env.DB.prepare("DELETE FROM record_tokens WHERE hash = ?")
		.bind(await sha256(token))
		.run();
}

/** Who holds a bearer token. */
export interface Bearer {
	githubId: number;
	tokenId: number;
	/** What the token is named: the machine `quest login` ran on, which names the host of what it sends. */
	label: string;
}

/**
 * The person and token behind a bearer `authorization`, marking the token used, with the person's membership read again
 * first when it is stale; null for a token never issued or since revoked, and for a holder GitHub confirmed in no allowed
 * account, so a token from before this site was internal serves its holder only while they belong to one. Throws
 * {@link Unknown} when that could not be confirmed, which is a 503 to retry, never a 401.
 */
export async function bearer(
	env: Env,
	authorization: string | undefined,
	now: number,
	review?: ReviewCheck,
): Promise<Bearer | null> {
	const token = /^Bearer ([A-Za-z0-9_-]+)$/.exec(authorization ?? "")?.[1];
	if (token === undefined) return null;
	const row = await env.DB.prepare(
		`UPDATE record_tokens SET used_at = ?1 WHERE hash = ?2
		RETURNING id, github_id, label, (SELECT members_at FROM people p WHERE p.github_id = record_tokens.github_id) AS members_at`,
	)
		.bind(now, await sha256(token))
		.first<{ id: number; github_id: number; label: string; members_at: number | null }>();
	if (!row) return null;
	await current(env, row.github_id, row.members_at, now, review);
	const state = await env.DB.prepare(
		`SELECT ${ELIGIBLE} AS eligible, (SELECT members_at FROM people WHERE github_id = ?1) AS members_at`,
	)
		.bind(row.github_id)
		.first<{ eligible: number; members_at: number | null }>();
	if (state?.eligible === 1) return { githubId: row.github_id, tokenId: row.id, label: row.label };
	// No row, and the last read in full is not recent: nothing says they belong to none.
	if (state?.members_at == null || state.members_at <= now - ACCESS_AGE) throw new Unknown();
	return null;
}

/**
 * What became of an upload. `quest` drops the sessions of a 401 or 403 and sends that endpoint nothing more until its
 * token changes, so only a token this store does not know is a 401, and nothing is a 403; any other refusal keeps them
 * queued for a retry. A record the sender may not send is no reason to retry, so it is left out and named in `refused`
 * while the rest is stored.
 */
export type Outcome =
	| { status: 200; records: number; breakages: number; refused: string[] }
	| { status: 400 | 401 | 404 | 409; error: string };

/** The kind of entry an upload to `/records` is: its text as sent, with who sent it and the id of each repository it names. */
const UPLOAD = "records";

/** What an upload's entry keeps of what the Worker knew when it accepted it. */
interface UploadContext {
	sender: number;
	/** The label of the token that sent it, its sessions' host; absent from an entry appended before it was kept. */
	host?: string;
	repositories: Record<string, number>;
	/**
	 * The repositories among them the sender maintains, where they may replace a breakage another person sent. Absent
	 * from an entry appended before anyone was checked, which replaced whatever it named.
	 */
	maintains?: number[];
}

/** The tables the posts log derives in each repository's object: that repository's sessions, breakages, and reviews. */
const POSTED: raw.Table[] = [
	...["session_records", "session_pulls", "session_models", "session_times", "breakages", "review_records"].map(
		(name) => ({ name, gone: true as const }),
	),
	// Shared with the online reviewers' rounds a repository's reads derive, so only posted rows are this stream's.
	...["review_rounds", "review_findings"].map((name) => ({
		name,
		// Literal, since `rounds` imports this module and is not yet evaluated when this is.
		where: { sql: "origin = 'post'", bind: [] },
		gone: true as const,
	})),
	// Literal, since `decision-records` imports this module and is not yet evaluated when this is. D1 never held these.
	...["decision_records", "decision_record_disputes"].map((name) => ({ name, fresh: true as const })),
];

/**
 * The tables the posts log derives in D1: each host's heartbeats, which span repositories, and whose each session is,
 * which a transcript, whose URL names neither its sender nor its repository, finds in one query.
 */
const SHARED: raw.Table[] = ["heartbeats", "heartbeat_sessions", "session_owners"].map((name) => ({
	name,
	late: true as const,
}));

/** Every post `quest` sends, in the order accepted, and the views in D1 replaying them writes. */
export const POSTS: raw.Stream = {
	name: "posts",
	tables: SHARED,
	others: POSTED,
	async derive(env, entry, shadow) {
		if (entry.kind === heartbeats.KIND) return { statements: heartbeats.derive(env, entry, shadow), unseen: true };
		if (entry.kind === UPLOAD) return { statements: owners(env, entry, shadow), unseen: true };
		if (entry.kind === decisionRecords.KIND) return { statements: [], unseen: true };
		if (entry.kind !== rounds.KIND) throw new Error(`the posts log holds no ${entry.kind}`);
		// Their rows derive in the objects of the repositories they name, which tell those who read them.
		return { statements: [], unseen: true };
	},
};

/** Who sends the uploads the index appends of each merged fix it reads: no person, as no GitHub ID is 0. */
export const INDEX_SENDER = 0;

/** In a breakage's upsert, that a person's copy meets the index's row, which it changes only in part. */
const HOST_OVER_INDEX = `(was.sender = ${INDEX_SENDER} AND excluded.sender <> ${INDEX_SENDER})`;

/** In a breakage's upsert, that the new copy names another fix, whose replaced fix is its own, not the earlier one's. */
const REFIXED = `(excluded.fix IS NOT NULL
	AND (was.fix IS NOT excluded.fix OR was.fix_repository IS NOT excluded.fix_repository))`;

/** An incident reported against a fix's own repository and still open there: when it was found, and by what. */
export interface Reported {
	at: number;
	found: Finder | null;
}

/**
 * Appends to the posts log, as {@link INDEX_SENDER}'s upload, the breakages merged `fix`'s `## Caused by` lines
 * record, however it merged, so a host's copy is not their only source, and returns the ids of the repositories it
 * names, whose objects derive it at their next replay of the posts log, as a rebuild does again. The fix is in
 * repository `id`. A breakage lives in its culprit's repository, which must be indexed here, and {@link breakages} shows
 * one whose fix is in another repository only to who can read both. A line naming a culprit in another repository
 * needs one of `closers`, the fix's author, merger, and whoever tapped its merge, to be able to write there as GitHub
 * last said within {@link ACCESS_AGE}, since no maintainer of the culprit's repository can remove what it records. An
 * incident it names that is `reported` open in the fix's own repository moves to the culprit's, keeping when and by
 * what it was found. A line naming none of those, or one no store would take, is left out, and a replaced fix in a
 * repository not indexed here is left off its line; nothing is appended when no line is left.
 */
export async function indexFix(
	env: Env,
	fix: Fix,
	id: number,
	who: { closers: number[]; reported: Map<string, Reported> },
	now: number,
): Promise<number[]> {
	const found = breakagesOf(fix).flatMap((b) => {
		try {
			return [parseBreakage(b)];
		} catch (err) {
			console.error(`${fix.repository}#${fix.number}: a Caused by line no store takes:`, err);
			return [];
		}
	});
	if (found.length === 0) return [];
	const names = [...new Set(found.flatMap((b) => [b.repository, b.replacesRepository ?? fix.repository]))].filter(
		(name) => name !== fix.repository,
	);
	const { results: indexed } = names.length
		? await env.DB.prepare(
				`SELECT r.id, lower(r.owner || '/' || r.name) AS name FROM repositories r
				WHERE lower(r.owner || '/' || r.name) IN (SELECT value FROM json_each(?1)) AND r.id > 0`,
			)
				.bind(JSON.stringify(names))
				.all<{ id: number; name: string }>()
		: { results: [] };
	const ids = new Map<string, number>([[fix.repository, id], ...indexed.map((row) => [row.name, row.id] as const)]);
	const elsewhere = [
		...new Set(found.flatMap((b) => (b.repository === fix.repository ? [] : [ids.get(b.repository) ?? 0]))),
	].filter((repository) => repository !== 0);
	const writes = new Set<number>();
	// One query per closer, at most three, so `holds` stays the one definition of who may write. A membership GitHub
	// could not confirm lately grants nothing, so a line it leaves out stays to a host's report.
	if (elsewhere.length > 0)
		for (const closer of new Set(closers(who.closers))) {
			if (!(await reread(env, closer, now - ACCESS_AGE, now, elsewhere).catch(() => false))) continue;
			const { results } = await env.DB.prepare(
				`SELECT r.id FROM repositories r WHERE r.id IN (SELECT value FROM json_each(?2)) AND ${holds(Access.write)}`,
			)
				.bind(closer, JSON.stringify(elsewhere))
				.all<{ id: number }>();
			for (const row of results) writes.add(row.id);
		}
	const breakages = found.flatMap((b): BreakageRecord[] => {
		const home = ids.get(b.repository);
		if (home === undefined) return [];
		if (home !== id && !writes.has(home)) {
			console.error(
				`${fix.repository}#${fix.number}: no author or merger can write ${b.repository}, so its line is left out`,
			);
			return [];
		}
		const report = home !== id && b.incident !== null ? who.reported.get(b.incident) : undefined;
		const moved = report
			? {
					...b,
					at: new Date(Math.min(report.at, Date.parse(b.at))).toISOString(),
					found: b.found ?? report.found,
				}
			: b;
		if (moved.replacesRepository && !ids.has(moved.replacesRepository)) {
			const { replaces: _, replacesRepository: __, ...rest } = moved;
			return [rest];
		}
		return [moved];
	});
	if (breakages.length === 0) return [];
	const named = new Set(
		breakages.flatMap((b) => [b.repository, b.fixRepository ?? b.repository, b.replacesRepository ?? b.repository]),
	);
	const context: UploadContext = {
		sender: INDEX_SENDER,
		repositories: Object.fromEntries([...named].map((name) => [name, ids.get(name) as number])),
	};
	await raw.append(env, POSTS, { kind: UPLOAD, at: now, context, body: JSON.stringify({ records: [], breakages }) });
	// The fix's own repository too, when a line moves an incident reported there.
	return [...new Set(Object.values(context.repositories))];
}

/** The ids of `people`, without the unknown author GitHub names as none. */
const closers = (people: number[]) => people.filter((person) => person > 0);

/** How far the per-repository post index holds the log. */
const INDEXED_AT = "indexed/posts";
const INDEX_SEEDED = "indexed/posts/seeded";

/**
 * The post keys each repository needs, with session locations as of this index's cursor. The transcript lookup's
 * `session_owners` can lead or lag this replay, so it cannot tell where a session was just before this upload.
 */
const INDEX: raw.Stream = {
	name: POSTS.name,
	cursor: INDEXED_AT,
	tables: [
		{ name: "posts_by_repository", fresh: true },
		{ name: "posts_index_holders", fresh: true, seedFrom: "session_records" },
	],
	others: [...SHARED, ...POSTED],
	async derive(env, entry, shadow, location) {
		if (entry.kind === heartbeats.KIND) return null;
		if (entry.kind !== UPLOAD && entry.kind !== rounds.KIND && entry.kind !== decisionRecords.KIND)
			throw new Error(`the posts log holds no ${entry.kind}`);
		if (location === null) throw new Error("a post must be appended before indexing");
		const { key, size } = location;
		const { repositories } = entry.context as { repositories: Record<string, number> };
		const posts = `${shadow}posts_by_repository`;
		const statements = chunks([...new Set(Object.values(repositories))]).map((part) =>
			env.DB.prepare(
				`INSERT INTO ${posts} (repository_id, key, size) SELECT value, ?2, ?3 FROM json_each(?1) WHERE true
				ON CONFLICT (repository_id, key) DO NOTHING`,
			).bind(part, key, size),
		);
		if (entry.kind === UPLOAD) {
			const holders = `${shadow}posts_index_holders`;
			// Every repository that ever held a session, whatever its sender, so a move one refused still reaches it.
			for (const part of sessionLocations(entry).parts) {
				// This SELECT runs after every preceding entry's changes, and before our changes, in the cursor batch.
				statements.push(
					env.DB.prepare(
						`INSERT INTO ${posts} (repository_id, key, size)
						SELECT DISTINCT h.repository_id, ?2, ?3 FROM json_each(?1) j JOIN ${holders} h
						ON h.harness = j.value ->> 'harness' AND h.session = j.value ->> 'session'
						WHERE h.repository_id <> (j.value ->> 'repository')
						ON CONFLICT (repository_id, key) DO NOTHING`,
					).bind(part, key, size),
					env.DB.prepare(
						`INSERT INTO ${holders} (harness, session, repository_id)
						SELECT value ->> 'harness', value ->> 'session', value ->> 'repository' FROM json_each(?1)
						WHERE value ->> 'repository' IS NOT NULL ON CONFLICT DO NOTHING`,
					).bind(part),
				);
			}
		}
		return { statements, unseen: true };
	},
};

/** Brings the post index up to the log, resuming where a sweep cut short stopped. */
export async function indexPosts(env: Env): Promise<void> {
	const { cursor, seeded } = await postIndexState(env);
	if (cursor === null) {
		// The cursor and its projection start empty together. The log may take several sweeps to index.
		await env.DB.batch([
			...INDEX.tables.map(({ name }) =>
				env.DB.prepare(`DELETE FROM ${name} WHERE NOT EXISTS (SELECT 1 FROM raw_cursors WHERE stream = ?)`).bind(
					INDEXED_AT,
				),
			),
			env.DB.prepare(
				"DELETE FROM raw_skipped WHERE stream = ?1 AND NOT EXISTS (SELECT 1 FROM raw_cursors WHERE stream = ?1)",
			).bind(INDEXED_AT),
			env.DB.prepare(
				"DELETE FROM raw_cursors WHERE stream = ?1 AND NOT EXISTS (SELECT 1 FROM raw_cursors WHERE stream = ?2)",
			).bind(INDEX_SEEDED, INDEXED_AT),
			env.DB.prepare("INSERT INTO raw_cursors (stream, key) VALUES (?, 'log/posts/') ON CONFLICT DO NOTHING").bind(
				INDEXED_AT,
			),
		]);
	}
	await raw.seed(env, POSTS);
	const replayed = await raw.replay(env, INDEX);
	if (!seeded || cursor === null)
		await env.DB.prepare("INSERT INTO raw_cursors (stream, key) VALUES (?, ?) ON CONFLICT DO NOTHING")
			.bind(INDEX_SEEDED, replayed.key)
			.run();
}

async function postIndexState(env: Env): Promise<{ cursor: string | null; seeded: boolean }> {
	const found = await env.DB.prepare(
		`SELECT (SELECT key FROM raw_cursors WHERE stream = ?1) AS cursor,
		EXISTS (SELECT 1 FROM raw_cursors WHERE stream = ?2) AS seeded`,
	)
		.bind(INDEXED_AT, INDEX_SEEDED)
		.first<{ cursor: string | null; seeded: number }>();
	return { cursor: found?.cursor ?? null, seeded: found?.seeded === 1 };
}

/** Whether the post index has finished its first backfill. */
export async function postIndexSeeded(env: Env): Promise<boolean> {
	return (await postIndexState(env)).seeded;
}

/** A first-time repository alarm can leave its post initialization to the sweep while the index catches up. */
export async function postIndexBackfilling(env: Env): Promise<boolean> {
	const { cursor, seeded } = await postIndexState(env);
	return cursor !== null && !seeded;
}

/** Rebuilds the index for the repository views after the shared posts rebuild has checked for intentional losses. */
export async function rebuildPostIndex(env: Env, skipped: { key: string; error: string }[]): Promise<void> {
	// With no index yet, each repository rebuild reads the raw log directly.
	if ((await postIndexState(env)).cursor === null) return;
	for (const part of chunks(skipped)) {
		await env.DB.prepare(
			`INSERT INTO raw_skipped (stream, key, error)
			SELECT ?2, value ->> 'key', value ->> 'error' FROM json_each(?1) WHERE true ON CONFLICT DO NOTHING`,
		)
			.bind(part, INDEXED_AT)
			.run();
	}
	await raw.rebuild(env, INDEX);
}

/**
 * The repository's next indexed keys, with enough of the global cursor to advance over irrelevant keys.
 * After an indexing error the index may have missed a move, so the replay reads that suffix directly. A move a
 * repository refused needs no bound: the index keeps every repository that held a session, so later moves reach them.
 */
async function indexed(env: Env, id: number, at: string): Promise<{ objects: raw.Location[]; through: string } | null> {
	const page = 128;
	const [state, keys] = await env.DB.batch<{ key: string; skipped: string | null; size: number }>([
		// A post D1's own views skip too, as one an admin named a meant loss, holds no move anything derives.
		env.DB.prepare(
			`SELECT key, (SELECT min(key) FROM raw_skipped WHERE stream = ?1
				AND key NOT IN (SELECT key FROM raw_skipped WHERE stream = ?2)) AS skipped
			FROM raw_cursors WHERE stream = ?1`,
		).bind(INDEXED_AT, POSTS.name),
		env.DB.prepare(
			"SELECT key, size FROM posts_by_repository WHERE repository_id = ? AND key > ? ORDER BY key LIMIT ?",
		).bind(id, at, page),
	]);
	const cursor = state?.results[0];
	if (cursor === undefined) return null;
	// The key without its extension sorts immediately before the object it names.
	const beforeSkip = cursor.skipped?.slice(0, -".json".length);
	const through = beforeSkip !== undefined && beforeSkip < cursor.key ? beforeSkip : cursor.key;
	if (through <= at) return null;
	const objects = (keys?.results ?? []).filter(({ key }) => key <= through);
	return { objects, through: objects.length === page ? (objects.at(-1)?.key ?? through) : through };
}

/**
 * The statements keeping whose each session of upload `entry` is: its sender's, and its
 * repository's as the upload names it, a session sent again for another repository moving there. Only its sender
 * moves it, as only they replace its record.
 */
function owners(env: Env, entry: raw.Entry, shadow: string): D1PreparedStatement[] {
	const { sender, parts } = sessionLocations(entry);
	return parts.map((part) => keepOwners(env, `${shadow}session_owners`, part, sender));
}

/** The session locations in an upload, ready to bind to SQLite. */
function sessionLocations(entry: raw.Entry): { sender: number; parts: string[] } {
	const { sender, repositories } = entry.context as UploadContext;
	const ids = new Map(Object.entries(repositories));
	const rows = parseUpload(JSON.parse(entry.body as string)).records.map((r) => ({
		harness: r.harness,
		session: r.session,
		repository: ids.get(r.repository),
	}));
	return { sender, parts: chunks(rows) };
}

/** Updates session locations, as only the original sender can. */
function keepOwners(env: Env, table: string, part: string, sender: number): D1PreparedStatement {
	return env.DB.prepare(
		`INSERT INTO ${table} (harness, session, sender, repository_id)
		SELECT value ->> 'harness', value ->> 'session', ?2, value ->> 'repository' FROM json_each(?1) WHERE true
		ON CONFLICT (harness, session) DO UPDATE SET repository_id = excluded.repository_id
		WHERE ${table}.sender = excluded.sender`,
	).bind(part, sender);
}

/**
 * The posts log as repository `repositoryId`'s object derives it into `db`, its own database: from each upload and
 * review post, only what names the repository, and from the rows seeded before the log, only its own. A session its
 * sender sends again for another repository leaves this one.
 */
export function posted(repositoryId: number, db: D1Database): raw.Stream {
	return {
		name: POSTS.name,
		tables: POSTED,
		others: SHARED,
		db,
		index: (env, at) => indexed(env, repositoryId, at),
		async derive(env, entry, shadow) {
			if (entry.kind === heartbeats.KIND) return { statements: [], unseen: true };
			if (entry.kind === rounds.KIND) {
				const statements = rounds.derive(env, entry, shadow, repositoryId);
				// One naming only other repositories changes nothing a page here shows.
				return statements.length > 0 ? { statements } : { statements, unseen: true };
			}
			if (entry.kind === decisionRecords.KIND) {
				// No page reads a decision's rows, so even one that writes tells no viewer.
				return { statements: decisionRecords.derive(env, entry, shadow, repositoryId), unseen: true };
			}
			if (entry.kind !== UPLOAD) throw new Error(`the posts log holds no ${entry.kind}`);
			const { sender, host, repositories, maintains } = entry.context as UploadContext;
			const upload = parseUpload(JSON.parse(entry.body as string));
			const ids = new Map(Object.entries(repositories));
			const here = (r: { repository: string }) => ids.get(r.repository) === repositoryId;
			// One naming only other repositories changes nothing a page here shows, unless a session it sends again
			// leaves this one.
			const elsewhere = upload.records.filter((r) => !here(r));
			// An incident this repository's fix closes on a culprit in another moves there: its open report here goes.
			const moved = upload.breakages.filter(
				(b) => b.incident !== null && b.fixRepository && ids.get(b.fixRepository) === repositoryId,
			);
			const unseen =
				!upload.records.some(here) &&
				!upload.breakages.some(here) &&
				moved.length === 0 &&
				(await leaves(env, shadow, elsewhere, sender)) === false;
			return {
				...(unseen ? { unseen } : {}),
				statements: [
					...leaving(env, shadow, elsewhere, sender),
					...chunks(moved.map((b) => `incident:${b.incident}`)).map((part) =>
						env.DB.prepare(
							`DELETE FROM ${shadow}breakages WHERE repository_id = ?1 AND culprit IS NULL
							AND key IN (SELECT value FROM json_each(?2))`,
						).bind(repositoryId, part),
					),
					...sessionStatements(env, shadow, upload.records.filter(here), ids, { sender, host: host ?? null }, entry.at),
					...breakageStatements(
						env,
						shadow,
						upload.breakages.filter(here),
						ids,
						{ sender, maintains: maintains ?? null },
						entry.at,
					),
				],
			};
		},
		seeded(env, table, rows, shadow) {
			// A session's models and times name no repository: its record does, and it sorts after its models and before
			// its times, so each page of records drops the models of the sessions another repository has.
			if (table === "session_models") return { rows };
			if (table === "session_times")
				return {
					rows: rows.filter((row) => typeof row.axis === "string" && row.axis.startsWith("wait:")),
					after: [
						env.DB.prepare(
							`DELETE FROM ${shadow}session_times WHERE (harness, session) NOT IN
							(SELECT harness, session FROM ${shadow}session_records)`,
						),
					],
				};
			const own = rows.filter((row) => row.repository_id === repositoryId);
			if (table !== "session_records") return { rows: own };
			const elsewhere = rows
				.filter((row) => row.repository_id !== repositoryId)
				.map((row) => [row.harness, row.session]);
			return {
				rows: own,
				after: chunks(elsewhere).map((part) =>
					env.DB.prepare(
						`DELETE FROM ${shadow}session_models
						WHERE (harness, session) IN (SELECT value ->> '$[0]', value ->> '$[1]' FROM json_each(?1))`,
					).bind(part),
				),
			};
		},
	};
}

/** Whether this repository holds a copy of any of `records` that `sender` sent, which {@link leaving} deletes. */
async function leaves(env: Env, shadow: string, records: SessionRecord[], sender: number): Promise<boolean> {
	for (const part of chunks(records.map((r) => [r.harness, r.session]))) {
		const found = await env.DB.prepare(
			`SELECT 1 FROM ${shadow}session_records WHERE sender = ?2
			AND (harness, session) IN (SELECT value ->> '$[0]', value ->> '$[1]' FROM json_each(?1)) LIMIT 1`,
		)
			.bind(part, sender)
			.first();
		if (found !== null) return true;
	}
	return false;
}

/**
 * The statements deleting this repository's copy of each of `records`, sessions `sender` now sends for another
 * repository, when it was theirs.
 */
function leaving(env: Env, shadow: string, records: SessionRecord[], sender: number): D1PreparedStatement[] {
	const keys = chunks(records.map((r) => [r.harness, r.session]));
	const named = "(harness, session) IN (SELECT value ->> '$[0]', value ->> '$[1]' FROM json_each(?1))";
	return keys.flatMap((part) => [
		...["session_pulls", "session_models", "session_times"].map((table) =>
			env.DB.prepare(
				`DELETE FROM ${shadow}${table} WHERE ${named} AND EXISTS (SELECT 1 FROM ${shadow}session_records r
				WHERE r.harness = ${shadow}${table}.harness AND r.session = ${shadow}${table}.session AND r.sender = ?2)`,
			).bind(part, sender),
		),
		env.DB.prepare(`DELETE FROM ${shadow}session_records WHERE ${named} AND sender = ?2`).bind(part, sender),
	]);
}

/**
 * Stores an upload sent with `authorization`. Its sender must be able to read each repository it names, a malformed
 * record refuses all of it, and so does a session another person sent. Of the rest, it leaves out a session or breakage
 * in a repository the sender cannot push to, and a breakage under a key another person sent that the sender does not
 * maintain. What is left is appended to the raw store as sent, less what was left out, so nobody keeps there what they may not post, and
 * answered only once it is durable there; a failed append fails the upload. Its rows then derive from the log: a resent session replaces its earlier copy, as does a breakage
 * under its key, an incident keeping when it was first found, and who found it, what broke it, and what fixed it when
 * the new copy names none. A derive that fails is retried by the next upload or sweep, since the log already holds the
 * upload.
 */
export async function store(env: Env, authorization: string | undefined, body: string, now: number): Promise<Outcome> {
	const token = await bearer(env, authorization, now);
	if (token === null) return { status: 401, error: "This token was never issued here, or it was revoked." };
	const sender = token.githubId;
	let upload: RecordUpload;
	try {
		upload = parseUpload(JSON.parse(body));
	} catch (err) {
		return { status: 400, error: err instanceof Error ? err.message : String(err) };
	}
	const names = [...new Set([...upload.records, ...upload.breakages].map((r) => r.repository))];
	const found = await readable(env, sender, names);
	const ids = new Map(found.map((row) => [row.name, row.id]));
	const held = new Map(found.map((row) => [row.id, { level: row.level }]));
	const unread = names.filter((name) => !ids.has(name));
	if (unread.length > 0)
		return { status: 404, error: `Not indexed here, or not readable by its sender: ${unread.join(", ")}.` };
	const level = (repository: string) => held.get(ids.get(repository) ?? 0)?.level ?? 0;
	const refused: string[] = [];
	const records = upload.records.map((r) => {
		if (level(r.repository) >= Access.write) return true;
		refused.push(
			`session ${r.harness} ${r.session}: only people who can push to ${r.repository} post its sessions, for now`,
		);
		return false;
	});
	const pushed = upload.breakages.map((b) => {
		// The index records such a line from the merged fix itself, where it checks who may close what.
		if (b.fixRepository || b.replacesRepository) {
			refused.push(
				`breakage ${b.repository} #${b.culprit?.number} by ${b.fixRepository ?? b.repository}#${b.fix}: only Kixel Quest's index records a line naming another repository`,
			);
			return false;
		}
		if (level(b.repository) >= Access.write) return true;
		refused.push(
			`breakage ${b.repository} ${breakageKey(b, ids)}: only people who can push to a repository report its breakages`,
		);
		return false;
	});
	const maintains = [...held].filter(([, h]) => h.level >= Access.maintain).map(([id]) => id);
	const kept = upload.records.filter((_, i) => records[i]);
	/** The entry holding the upload's kept records and the breakages `keep` marks: as sent, less what was left out. */
	const entry = (keep: boolean[]): raw.Entry => {
		const sent = JSON.parse(body) as { records: unknown[]; breakages: unknown[] };
		const whole = !records.includes(false) && !keep.includes(false);
		const context: UploadContext = { sender, host: token.label, repositories: Object.fromEntries(ids) };
		// Only a breakage can replace another person's row.
		if (keep.includes(true)) context.maintains = maintains;
		return {
			kind: UPLOAD,
			at: now,
			context,
			body: whole
				? body
				: JSON.stringify({
						records: sent.records.filter((_, i) => records[i]),
						breakages: sent.breakages.filter((_, i) => keep[i]),
					}),
		};
	};
	let breakages = pushed;
	// Whose session it is is judged in D1, and whose breakage in each repository it names, against views that hold every
	// upload before this one, and the append lands only if none came between, so the log never holds an upload that
	// replaces what another person sent.
	const named = [...new Set(ids.values())];
	const asked = [
		claimed(
			breakageKeys(
				upload.breakages.filter((_, i) => pushed[i]),
				ids,
			),
			sender,
			maintains,
		),
	];
	for (let appended: string | null = null; appended === null && (kept.length > 0 || breakages.includes(true)); ) {
		// Each turn but the first follows another upload's append, so the loop ends when they do. The log keeps an entry
		// for good, so it takes none that would not derive: a row no column holds, or one the database refuses for what
		// it holds. Asked first, since a session too large to bind fails the check of whose it is as well; leaving out
		// another person's breakage below only takes rows away.
		const checked = await check(env, entry(pushed), named, asked, [othersSessions(kept, sender)]);
		if (checked === null) continue;
		if (checked.refusal !== null)
			return { status: 400, error: `The database would refuse its rows: ${checked.refusal}` };
		const [found = []] = checked.results as [{ name: string }[]];
		const [sessions = []] = checked.shared as [{ harness: string; session: string }[]];
		if (sessions.length > 0)
			return {
				status: 409,
				error: `Sent by another person, so only they may replace it: ${sessions.map((row) => `${row.harness} ${row.session}`).join(", ")}.`,
			};
		const others = new Set(found.map((row) => row.name));
		breakages = upload.breakages.map(
			(b, i) => pushed[i] === true && breakageKeys([b], ids).every(([id, k]) => !others.has(`${id} ${k}`)),
		);
		// Nothing left to keep or derive.
		if (kept.length === 0 && !breakages.includes(true)) break;
		appended = await raw.append(env, POSTS, entry(breakages), checked.key);
		if (appended !== null) await derived(env, named);
	}
	upload.breakages.forEach((b, i) => {
		if (pushed[i] && !breakages[i])
			refused.push(
				`breakage ${b.repository} ${breakageKey(b, ids)}: another person sent it, so only they or a maintainer replace it`,
			);
	});
	// Breakages alone, as an incident report sends once with nothing to retry it, are refused outright when none is
	// taken. A sender's upload always carries a session, so its 200 still keeps one refused breakage from holding the
	// sessions queued.
	if (upload.records.length === 0 && upload.breakages.length > 0 && !breakages.includes(true))
		return { status: 409, error: `None of its breakages was taken: ${refused.join("; ")}` };
	return { status: 200, records: kept.length, breakages: breakages.filter(Boolean).length, refused };
}

/** What one repository's object answers when asked to check a post against its views of the posts log. */
export interface Checked {
	/** How far its views held the log as it checked. */
	key: string;
	/** Why its database would refuse the post's rows, or null. */
	refusal: string | null;
	/** What each query read. */
	results: Record<string, Value>[][];
	/** Whether the objects checking the post can derive its GitHub push proof. */
	reviewVerification?: true;
}

/**
 * Checks post `entry` against the posts log's views in D1 and in each repository of `ids`: whether any would refuse its
 * rows, what each of `queries` read across the repositories, and what each of `shared` read in D1, while every one held
 * the log through the key returned. Null when they held it through different keys, as when another post came between,
 * so the caller asks again.
 */
export async function check(
	env: Env,
	entry: raw.Entry,
	ids: number[],
	queries: Query[],
	shared: Query[] = [],
): Promise<(Checked & { shared: Record<string, Value>[][] }) | null> {
	const { key } = await replayPosts(env);
	const refusal = await raw.refusal(env, POSTS, entry);
	const read = await raw.reading<Record<string, Value>>(
		env,
		POSTS,
		key,
		shared.map((query) => env.DB.prepare(query.sql).bind(...query.params)),
	);
	if (read === null) return null;
	const each: Checked[] = await Promise.all(ids.map((id) => repository(env, id).posting(entry, queries)));
	if (each.some((checked) => !raw.sameKey(POSTS, checked.key, key))) return null;
	return {
		key,
		refusal: refusal ?? each.find((checked) => checked.refusal !== null)?.refusal ?? null,
		results: queries.map((_, i) => each.flatMap((checked) => checked.results[i] ?? [])),
		...(each.every((checked) => checked.reviewVerification === true) && { reviewVerification: true }),
		shared: read,
	};
}

/**
 * Derives a post just appended into the posts log's views: D1's, and those of each repository of `ids` it names. One
 * that fails is owed to the next post or sweep, since the log already holds the post.
 */
export async function derived(env: Env, ids: number[]): Promise<void> {
	const each = await Promise.allSettled([replayPosts(env), ...ids.map((id) => repository(env, id).replayPosts())]);
	for (const result of each)
		if (result.status === "rejected")
			console.error("deriving the posts log failed, and is owed to the next post or sweep", result.reason);
}

/**
 * Derives the posts log into its views in D1, and tells every open page when that derived an entry, whichever upload
 * or sweep it was for or left owed: a page cannot tell whose rows moved, and a message carries nothing it could not
 * read. An entry no open page shows, such as a heartbeat, tells none. Each repository's object derives its own views.
 */
export async function replayPosts(env: Env): Promise<{ key: string }> {
	const at = () =>
		env.DB.prepare("SELECT key FROM raw_cursors WHERE stream = ?").bind(POSTS.name).first<{ key: string }>();
	const before = await at();
	try {
		const done = await raw.replay(env, POSTS);
		if (done.shown > 0) await notify(env, null);
		return done;
	} catch (err) {
		// Batches that committed before the replay failed are rows no page has seen, and no later replay derives them.
		// Told when the cursor cannot be read as well, since then it is unknown whether any did.
		const moved = await at().then(
			(now) => now?.key !== before?.key,
			() => true,
		);
		if (moved) await notify(env, null);
		throw err;
	}
}

/** A readable repository and the person's current access to it. */
export interface Found {
	id: number;
	installationId: number;
	name: string;
	level: number;
}

/**
 * The named repositories, as lowercase `owner/repo`, that are indexed and the person can read, each by the row its name
 * resolves to, with what the person may do there, as {@link holds} decides it.
 */
export async function readable(env: Env, githubId: number, names: string[]): Promise<Found[]> {
	const { results } = await env.DB.prepare(
		`SELECT r.id, r.installation_id AS installationId, lower(r.owner || '/' || r.name) AS name,
		CASE WHEN ${holds(Access.maintain)} THEN ${Access.maintain}
			WHEN ${holds(Access.write)} THEN ${Access.write} ELSE ${Access.read} END AS level
		FROM repositories r WHERE lower(r.owner || '/' || r.name) IN (SELECT value FROM json_each(?2)) AND ${VISIBLE}`,
	)
		.bind(githubId, JSON.stringify(names))
		.all<Found>();
	return results;
}

/**
 * Every breakage row an upload writes or deletes, as `[repository id, key]`: each breakage's own, and for an incident
 * its fix closes, the copy naming none that it replaces.
 */
function breakageKeys(breakages: BreakageRecord[], ids: Map<string, number>): [number, string][] {
	return breakages.flatMap((b) => {
		const id = ids.get(b.repository) ?? 0;
		const own: [number, string] = [id, breakageKey(b, ids)];
		return b.incident !== null && b.fix !== null ? [own, [id, breakageKey({ ...b, incident: null }, ids)]] : [own];
	});
}

/**
 * The query reading the breakage rows, as `name`, `repository-id key`, these keys name that another person sent in a
 * repository the sender does not maintain.
 */
function claimed(keys: [number, string][], sender: number, maintains: number[]): Query {
	return {
		// The index's own rows are none: a host's copy of one is taken, and derives nothing over it.
		sql: `SELECT repository_id || ' ' || key AS name FROM breakages
			WHERE (repository_id, key) IN (SELECT value ->> '$[0]', value ->> '$[1]' FROM json_each(?1))
				AND sender <> ?2 AND sender <> ${INDEX_SENDER} AND repository_id NOT IN (SELECT value FROM json_each(?3))`,
		params: [JSON.stringify(keys), sender, JSON.stringify(maintains)],
	};
}

/**
 * The query of D1 reading the upload's sessions already stored from another person's token, as `harness` and
 * `session`, in any repository: a session has one sender, whose transcripts `session_owners` finds.
 */
function othersSessions(records: SessionRecord[], sender: number): Query {
	return {
		sql: `SELECT harness, session FROM session_owners WHERE sender <> ?2
			AND (harness, session) IN (SELECT value ->> '$[0]', value ->> '$[1]' FROM json_each(?1))`,
		params: [JSON.stringify(records.map((r) => [r.harness, r.session])), sender],
	};
}

/** The milliseconds `waits` cover, overlaps counted once. */
export function covered(waits: SessionWait[]): number {
	const spans = waits.map((w) => [Date.parse(w.start), Date.parse(w.end)] as const).sort((a, b) => a[0] - b[0]);
	let total = 0;
	let until = Number.NEGATIVE_INFINITY;
	for (const [start, end] of spans) {
		if (end <= until) continue;
		total += end - Math.max(start, until);
		until = end;
	}
	return total;
}

/** The condition that sender ?2 may write the session `harness` and `session` name: no other holds it. */
const unclaimed = (shadow: string, harness: string, session: string) =>
	`NOT EXISTS (SELECT 1 FROM ${shadow}session_records r WHERE r.harness = ${harness}
		AND r.session = ${session} AND r.sender <> ?2)`;

/**
 * Replaces each session's rows: the record, then its PRs, models, and time on each axis. Only its own sender's upload
 * reaches the log, and every statement holds to that as well, since a rebuild may change the views it was checked on.
 */
function sessionStatements(
	env: Env,
	shadow: string,
	records: SessionRecord[],
	ids: Map<string, number>,
	from: { sender: number; host: string | null },
	now: number,
): D1PreparedStatement[] {
	if (records.length === 0) return [];
	const { sender, host } = from;
	const statements: D1PreparedStatement[] = [];
	const keys = chunks(records.map((r) => [r.harness, r.session]));
	for (const table of ["session_pulls", "session_models", "session_times"])
		for (const part of keys)
			statements.push(
				env.DB.prepare(
					`DELETE FROM ${shadow}${table} WHERE (harness, session) IN (SELECT value ->> '$[0]', value ->> '$[1]' FROM json_each(?1))
					AND ${unclaimed(shadow, `${shadow}${table}.harness`, `${shadow}${table}.session`)}`,
				).bind(part, sender),
			);
	const rows = records.map((r) => ({
		harness: r.harness,
		session: r.session,
		repository: ids.get(r.repository),
		parent: r.parent,
		branch: r.branch,
		quest: r.quest,
		role: r.role,
		cost: r.cost,
		complete: r.complete,
		start: Date.parse(r.start),
		end: Date.parse(r.end),
		pulls: r.pulls.length,
		record: JSON.stringify(r),
	}));
	for (const part of chunks(rows))
		statements.push(
			env.DB.prepare(
				`INSERT INTO ${shadow}session_records (harness, session, repository_id, sender, parent, branch, quest, role, cost, complete,
					started_at, ended_at, pulls, record, received_at, host)
				SELECT value ->> 'harness', value ->> 'session', value ->> 'repository', ?2, value ->> 'parent',
					value ->> 'branch', value ->> 'quest', value ->> 'role', value ->> 'cost', value ->> 'complete',
					value ->> 'start', value ->> 'end', value ->> 'pulls', value ->> 'record', ?3, ?4
				FROM json_each(?1) WHERE true
				ON CONFLICT (harness, session) DO UPDATE SET repository_id = excluded.repository_id, parent = excluded.parent,
					branch = excluded.branch, quest = excluded.quest, role = excluded.role, cost = excluded.cost,
					complete = excluded.complete, started_at = excluded.started_at, ended_at = excluded.ended_at,
					pulls = excluded.pulls, record = excluded.record, received_at = excluded.received_at, host = excluded.host
				WHERE ${shadow}session_records.sender = excluded.sender`,
			).bind(part, sender, now, host),
		);
	const pulls = records.flatMap((r) =>
		r.pulls.map((number) => ({ harness: r.harness, session: r.session, repository: ids.get(r.repository), number })),
	);
	for (const part of chunks(pulls))
		statements.push(
			env.DB.prepare(
				`INSERT INTO ${shadow}session_pulls (harness, session, repository_id, number)
				SELECT value ->> 'harness', value ->> 'session', value ->> 'repository', value ->> 'number' FROM json_each(?1)
				WHERE ${unclaimed(shadow, "value ->> 'harness'", "value ->> 'session'")}`,
			).bind(part, sender),
		);
	const models = records.flatMap((r) => r.models.map((m) => ({ harness: r.harness, session: r.session, ...m })));
	for (const part of chunks(models))
		statements.push(
			env.DB.prepare(
				`INSERT INTO ${shadow}session_models (harness, session, model, effort, input, cache_write, cache_read, output, cost, complete)
				SELECT value ->> 'harness', value ->> 'session', value ->> 'model', value ->> 'effort', value ->> 'input',
					value ->> 'cacheWrite', value ->> 'cacheRead', value ->> 'output', value ->> 'cost', value ->> 'complete'
				FROM json_each(?1) WHERE ${unclaimed(shadow, "value ->> 'harness'", "value ->> 'session'")}`,
			).bind(part, sender),
		);
	const times = records.flatMap((r) =>
		WAIT_KINDS.flatMap((kind) => {
			const waits = (r.waits ?? []).filter((w) => w.kind === kind);
			return waits.length === 0
				? []
				: [{ harness: r.harness, session: r.session, axis: `wait:${kind}`, ms: covered(waits) }];
		}),
	);
	for (const part of chunks(times))
		statements.push(
			env.DB.prepare(
				`INSERT INTO ${shadow}session_times (harness, session, axis, ms)
				SELECT value ->> 'harness', value ->> 'session', value ->> 'axis', value ->> 'ms'
				FROM json_each(?1) WHERE ${unclaimed(shadow, "value ->> 'harness'", "value ->> 'session'")}`,
			).bind(part, sender),
		);
	return statements;
}

/**
 * A breakage's key within its repository, as Quest's `breakageKey` keys it, a fix in another repository by that
 * repository's id in `ids`, so a rename keeps it.
 */
function breakageKey(b: BreakageRecord, ids: Map<string, number>): string {
	if (b.incident !== null) return `incident:${b.incident}`;
	const elsewhere = b.fixRepository ? `${ids.get(b.fixRepository)}/` : "";
	return `pull:${b.culprit?.number}:${elsewhere}${b.fix}`;
}

/**
 * Upserts each breakage under its key. A fix that closes an incident replaces its own copy naming none, which an
 * earlier version of its `## Caused by` may have sent, and such a copy sent later is dropped, so one breakage is never
 * counted twice. Only `who.sender`, or a maintainer of its repository, replaces another person's row: the upload was
 * checked against the views it followed, and every statement holds to that as well, since a rebuild may change them.
 * The index's own reading of a merged fix ({@link INDEX_SENDER}) replaces any row, keeping a host's culprit record of
 * the same culprit, which the index's lacks. A replaced fix stays with the fix that names it: an incident whose fix
 * changes keeps none of the earlier fix's. A host's copy of the index's row changes only what the index cannot know:
 * the culprit record of the same culprit, and an incident's earlier report.
 */
function breakageStatements(
	env: Env,
	shadow: string,
	breakages: BreakageRecord[],
	ids: Map<string, number>,
	who: { sender: number; maintains: number[] | null },
	now: number,
): D1PreparedStatement[] {
	if (breakages.length === 0) return [];
	const statements: D1PreparedStatement[] = [];
	const { sender } = who;
	const maintains = who.maintains && JSON.stringify(who.maintains);
	const twins = breakages
		.filter((b) => b.incident !== null && b.fix !== null)
		.map((b) => [ids.get(b.repository), breakageKey({ ...b, incident: null }, ids)]);
	for (const part of chunks(twins))
		statements.push(
			env.DB.prepare(
				`DELETE FROM ${shadow}breakages WHERE (repository_id, key) IN (SELECT value ->> '$[0]', value ->> '$[1]' FROM json_each(?1))
				AND (?2 IS NULL OR sender = ?3 OR repository_id IN (SELECT value FROM json_each(?2)))
				AND (sender <> ${INDEX_SENDER} OR ?3 = ${INDEX_SENDER})`,
			).bind(part, maintains, sender),
		);
	const rows = breakages.map((b) => ({
		repository: ids.get(b.repository),
		key: breakageKey(b, ids),
		culprit: b.culprit?.number ?? null,
		record: b.culprit && JSON.stringify(b.culprit),
		fix: b.fix,
		fixRepository: b.fixRepository ? (ids.get(b.fixRepository) ?? null) : null,
		incident: b.incident,
		found: b.found,
		reviewer: b.reviewer ?? null,
		severity: b.severity ?? null,
		replaces: b.replaces ?? null,
		replacesRepository: b.replacesRepository ? (ids.get(b.replacesRepository) ?? null) : null,
		at: Date.parse(b.at),
	}));
	// Incidents go first, so a copy naming none, sent with its incident or after it, finds it and is dropped.
	const parts = [
		...chunks(rows.filter((row) => row.incident !== null)),
		...chunks(rows.filter((row) => row.incident === null)),
	];
	for (const part of parts)
		statements.push(
			env.DB.prepare(
				`INSERT INTO ${shadow}breakages AS was (repository_id, key, culprit, culprit_record, fix, fix_repository,
					incident, found, reviewer, severity, replaces, replaces_repository, at, sender, received_at)
				SELECT value ->> 'repository', value ->> 'key', value ->> 'culprit', value ->> 'record', value ->> 'fix',
					value ->> 'fixRepository', value ->> 'incident', value ->> 'found', value ->> 'reviewer',
					value ->> 'severity', value ->> 'replaces', value ->> 'replacesRepository', value ->> 'at', ?2, ?3
				FROM json_each(?1) WHERE (value ->> 'incident' IS NOT NULL OR NOT EXISTS (
					SELECT 1 FROM ${shadow}breakages b WHERE b.repository_id = value ->> 'repository' AND b.incident IS NOT NULL
					AND b.culprit = value ->> 'culprit' AND b.fix = value ->> 'fix'
					AND b.fix_repository IS value ->> 'fixRepository'))
				ON CONFLICT (repository_id, key) DO UPDATE SET
					culprit = CASE WHEN ${HOST_OVER_INDEX} THEN was.culprit ELSE coalesce(excluded.culprit, was.culprit) END,
					culprit_record = CASE WHEN excluded.culprit IS NULL
							OR (was.culprit IS NOT excluded.culprit AND ${HOST_OVER_INDEX}) THEN was.culprit_record
						WHEN excluded.sender = ${INDEX_SENDER} AND was.culprit = excluded.culprit THEN was.culprit_record
						ELSE excluded.culprit_record END,
					fix = CASE WHEN ${HOST_OVER_INDEX} THEN was.fix ELSE coalesce(excluded.fix, was.fix) END,
					fix_repository = CASE WHEN ${HOST_OVER_INDEX} OR excluded.fix IS NULL THEN was.fix_repository
						ELSE excluded.fix_repository END,
					found = CASE WHEN ${HOST_OVER_INDEX} THEN was.found WHEN was.incident IS NULL THEN excluded.found
						ELSE coalesce(excluded.found, was.found) END,
					reviewer = CASE WHEN ${HOST_OVER_INDEX} THEN was.reviewer
						WHEN was.incident IS NULL OR excluded.found IS NOT NULL THEN excluded.reviewer ELSE was.reviewer END,
					severity = CASE WHEN ${HOST_OVER_INDEX} THEN was.severity WHEN was.incident IS NULL THEN excluded.severity
						ELSE coalesce(excluded.severity, was.severity) END,
					replaces = CASE WHEN ${HOST_OVER_INDEX} THEN was.replaces WHEN was.incident IS NULL OR ${REFIXED} THEN excluded.replaces
						ELSE coalesce(excluded.replaces, was.replaces) END,
					replaces_repository = CASE WHEN ${HOST_OVER_INDEX} THEN was.replaces_repository
						WHEN was.incident IS NULL OR ${REFIXED} OR excluded.replaces IS NOT NULL THEN excluded.replaces_repository
						ELSE was.replaces_repository END,
					at = CASE WHEN was.incident IS NOT NULL THEN min(was.at, excluded.at)
						WHEN ${HOST_OVER_INDEX} THEN was.at ELSE excluded.at END,
					sender = CASE WHEN ${HOST_OVER_INDEX} THEN was.sender ELSE excluded.sender END,
					received_at = excluded.received_at
				WHERE ?4 IS NULL OR was.sender = excluded.sender OR was.sender = ${INDEX_SENDER}
					OR was.repository_id IN (SELECT value FROM json_each(?4))`,
			).bind(part, sender, now, maintains),
		);
	return statements;
}

/** What a rollup groups by: each PR, or a fact of its repository, PR, session, or model. */
export const DIMENSIONS = ["pull", "repository", "tier", "size", "role", "model", "effort"] as const;
export type Dimension = (typeof DIMENSIONS)[number];

/** Which facts a rollup counts; each bound applies to a fact's own time: a session's start, a run's, a PR's close. */
export interface Filter {
	repository?: number;
	pull?: number;
	/** Epoch ms, inclusive. */
	since?: number;
	/** Epoch ms, exclusive. */
	until?: number;
	/** Only the facts of PRs that closed in this span, whenever each fact happened, each counted by its part per PR. */
	closed?: { since: number; until: number };
	/** Only the sessions of this role, which leaves out runs and closed PRs. */
	role?: Role;
}

/** Token counts. */
export interface Tokens {
	input: number;
	cacheWrite: number;
	cacheRead: number;
	output: number;
}

/**
 * Every axis of one group. A session counts toward each of its PRs an equal part, as a run does toward each PR of a
 * queue candidate, so a PR's total is the sum of its parts. Time belongs to a session, not a model, so a model's or
 * effort's group has no `time`; nor does any group but a repository's or a PR's have runs or PRs.
 */
export interface Totals {
	/** The group: `owner/repo#n` for a PR, `owner/repo`, the tier, size, role, model, or effort; null where none. */
	key: string | null;
	/** Sessions, each counted by its part in the group. */
	sessions: number;
	/** At API list price in USD. */
	cost: number;
	/** False when a session's cost is a lower bound. */
	complete: boolean;
	tokens: Tokens;
	time: {
		/** First request to last. */
		wallMs: number;
		/** The union of each kind of timed wait, as `quest` timed them. */
		waits: Record<string, number>;
	} | null;
	forge: {
		/** Actions run attempts, each counted by its part in the group, and their runner time. */
		runs: number;
		runnerMs: number;
		/** Closed PRs, those merged, their time picked or queued, and how many a breakage or revert names as culprit. */
		closed: number;
		merged: number;
		queuedMs: number;
		culprits: number;
	} | null;
	/** The part of `sessions`, `cost`, and `complete` that advising sessions make up; null for a model's or effort's group. */
	advising: { sessions: number; cost: number; complete: boolean } | null;
}

/**
 * The common table expression standing in for D1's `repositories` in a query a repository's object runs: the one row
 * of that repository, bound at ?9 to ?11, so a query that joins it reads as it did on D1.
 */
export const REPOSITORY = "repositories AS (SELECT ?9 AS id, ?10 AS owner, ?11 AS name)";

/** Where a query reading {@link Filter} binds the ids of every repository the person can read, as a JSON array. */
export const READABLE = "?12";

/**
 * That breakage `b`, which lives in its culprit's repository, is one the person can see: its fix is in that repository,
 * or in one of those `readable`, a placeholder for a JSON array of ids, names. What a fix elsewhere says, an incident it
 * closes included, is that fix's to show.
 */
export function seen(readable: string): string {
	return `(b.fix_repository IS NULL OR b.fix_repository IN (SELECT value FROM json_each(${readable})))`;
}

/**
 * What a query reading {@link Filter} binds at ?1 to ?11 in repository `repo`'s object, and at ?12 the person's
 * `readable` repositories, given only to a query reading {@link READABLE}; ?1 is bound to nothing.
 */
export function filterBinds(repo: fanout.Repository, filter: Filter, readable?: fanout.Repository[]): Value[] {
	// Each part is read only when the filter's repository lists it, a moved one's history among them, but a PR the filter
	// names is that repository's own.
	const repository = filter.repository === undefined ? null : filter.pull === undefined ? repo.id : filter.repository;
	return [
		null,
		repository,
		filter.pull ?? null,
		filter.since ?? null,
		filter.until ?? null,
		filter.closed?.since ?? null,
		filter.closed?.until ?? null,
		filter.role ?? null,
		repo.id,
		repo.owner,
		repo.name,
		...(readable ? [JSON.stringify(readable.map((r) => r.id))] : []),
	];
}

/** The SQL naming a group, where `r` is the repository, `pr` the PR number's column, `c` its closed row, `s` the session. */
function groupKey(by: Dimension, pr: string): string {
	switch (by) {
		case "pull":
			return `r.owner || '/' || r.name || '#' || ${pr}`;
		case "repository":
			return "r.owner || '/' || r.name";
		case "tier":
		case "size":
			return `c.${by}`;
		case "role":
			return "s.role";
		default:
			return "NULL";
	}
}

/** The groups that are a PR or one of its facts, which runs and closed PRs count toward. */
const PULL_DIMENSIONS: readonly Dimension[] = ["pull", "repository", "tier", "size"];

/** The filter on closed row `c` of a PR that closed in the span `filter.closed` names, when it names one. */
const CLOSED_IN = "(?6 IS NULL OR (c.closed_at >= ?6 AND c.closed_at < ?7))";

/** The filter on session `s` of the role `filter.role` names, when it names one. */
const ROLE = "(?8 IS NULL OR s.role = ?8)";

/** The filters on repository `r` and, where there is one, PR number `number` and instant `at`. */
const filters = (number: string | null, at: string) =>
	`(?2 IS NULL OR r.id = ?2) AND (?3 IS NULL OR ${number ?? "FALSE"}) AND (?4 IS NULL OR ${at} >= ?4)
	AND (?5 IS NULL OR ${at} < ?5)`;

/**
 * Each session's part in a group: a session counts whole toward its repository or role, and one part per PR toward
 * a PR, or a PR's tier or size, whose closed row names it once it closes.
 */
function sessionUnits(by: Dimension, filter: Filter): string {
	const perPull =
		by === "pull" || by === "tier" || by === "size" || filter.pull !== undefined || filter.closed !== undefined;
	const key = groupKey(by, "p.number");
	return perPull
		? `SELECT s.harness, s.session, 1.0 / s.pulls AS share, ${key} AS key FROM session_pulls p
			JOIN session_records s USING (harness, session) JOIN repositories r ON r.id = p.repository_id
			LEFT JOIN closed_pulls c ON c.repository_id = p.repository_id AND c.number = p.number
			WHERE ${filters("p.number = ?3", "s.started_at")} AND ${CLOSED_IN} AND ${ROLE}`
		: `SELECT s.harness, s.session, 1.0 AS share, ${key} AS key FROM session_records s
			JOIN repositories r ON r.id = s.repository_id WHERE ${filters(null, "s.started_at")} AND ${ROLE}`;
}

/**
 * The PRs each run tested, with each one's equal part of it: those the run names itself as testing, or, for a pull
 * request run that names none, as a fork's, every PR the index read at its head, open or closed, even one that has
 * since moved on. Matched as queried, so a PR the index reads at a head after its runs were read still finds them.
 */
const TESTED = `SELECT *, 1.0 / count(*) OVER (PARTITION BY repository_id, id) AS share FROM (
	SELECT repository_id, id, number FROM run_pulls
	UNION SELECT u.repository_id, u.id, h.number FROM runs u
	JOIN (SELECT repository_id, head_sha, number FROM pull_heads
		UNION SELECT repository_id, head_sha, number FROM closed_pulls) h
		ON h.repository_id = u.repository_id AND h.head_sha = u.head_sha
	WHERE u.event IN ('pull_request', 'pull_request_target')
		AND NOT EXISTS (SELECT 1 FROM run_pulls z WHERE z.repository_id = u.repository_id AND z.id = u.id))`;

/**
 * What the index of repository `id`, in `db`, its object, holds of each of its closed PRs in `rows`: whether the
 * control plane opened it, its taps, and who last tapped Delete at the head it closed at, in `rows`' order.
 */
async function withIndex(db: Db, id: number, rows: ClosedRow[]): Promise<Held[]> {
	if (rows.length === 0) return [];
	const numbers = JSON.stringify(rows.map((row) => row.number));
	const [own, taps] = await db.batch<{ number: number; kind: string; action: string; head: string; github_id: number }>(
		[
			db
				.prepare(
					"SELECT number, kind FROM own_pulls WHERE repository_id = ? AND number IN (SELECT value FROM json_each(?))",
				)
				.bind(id, numbers),
			db
				.prepare(
					`SELECT number, action, head, github_id FROM taps WHERE repository_id = ? AND number IN (SELECT value FROM json_each(?))
					ORDER BY at`,
				)
				.bind(id, numbers),
		],
	);
	const kinds = new Map((own?.results ?? []).map((row) => [row.number, row.kind]));
	const byNumber = new Map(rows.map((row) => [row.number, row]));
	const count = new Map<number, number>();
	const deleters = new Map<number, number>();
	for (const tap of taps?.results ?? []) {
		count.set(tap.number, (count.get(tap.number) ?? 0) + 1);
		const row = byNumber.get(tap.number);
		if (tap.action === "delete" && row && row.merged_at === null && tap.head === row.head_sha)
			deleters.set(tap.number, tap.github_id);
	}
	return rows.map((row) => ({
		own: kinds.get(row.number) ?? null,
		deleter: deleters.get(row.number) ?? null,
		taps: count.get(row.number) ?? 0,
	}));
}

/** The closed PRs of `rows`, each with what its index held, and the logins of who tapped Merge and Delete on it. */
async function closedOf(env: Env, rows: [ClosedRow, Held][]): Promise<Closed[]> {
	const logins = await people(
		env,
		rows.flatMap(([row, held]) => [row.tapped_by, held.deleter]),
	);
	// One no longer on kixel.quest shows as no one, as a login of `""`.
	const login = (id: number | null) => (id === null ? null : (logins.get(id)?.login ?? ""));
	return rows.map(([row, held]) =>
		toClosed({ ...row, tapped: login(row.tapped_by), own: held.own, deleted: login(held.deleter), taps: held.taps }),
	);
}

/** Each run attempt's part in a group: whole toward its repository, one part per PR it tested toward a PR. */
function runUnits(by: Dimension, filter: Filter): string | null {
	if (by === "repository" && filter.pull === undefined && filter.closed === undefined)
		return `SELECT 1.0 AS share, u.runner_ms, r.owner || '/' || r.name AS key FROM runs u
			JOIN repositories r ON r.id = u.repository_id WHERE ${filters(null, "u.started_at")}`;
	if (!PULL_DIMENSIONS.includes(by)) return null;
	return `SELECT q.share, u.runner_ms, ${groupKey(by, "q.number")} AS key
		FROM (${TESTED}) q JOIN runs u ON u.repository_id = q.repository_id AND u.id = q.id
		JOIN repositories r ON r.id = q.repository_id
		LEFT JOIN closed_pulls c ON c.repository_id = q.repository_id AND c.number = q.number
		WHERE ${filters("q.number = ?3", "u.started_at")} AND ${CLOSED_IN}`;
}

/**
 * Each revert, as a merged PR `fix` and the `culprit` it reverts: one its body names, or one whose merge is a commit
 * its body says it reverts, so a revert read before its culprit closed still finds it.
 * CROSS JOIN pins `j` before `y`, so `y` is found by `closed_pulls_merge_sha`; otherwise SQLite searches `y` by
 * repository alone, joining every closed PR to every other.
 */
export const REVERTS = `SELECT x.repository_id, x.number AS fix, x.merged_at, j.value AS culprit
	FROM closed_pulls x, json_each(x.reverts) j WHERE x.merged_at IS NOT NULL
	UNION SELECT x.repository_id, x.number, x.merged_at, y.number
	FROM closed_pulls x CROSS JOIN json_each(x.reverted_commits) j CROSS JOIN closed_pulls y
	WHERE y.repository_id = x.repository_id AND y.merge_sha = j.value AND x.merged_at IS NOT NULL AND y.number <> x.number`;

/**
 * Each push run on its default branch, as first read, that starts a break: its latest attempt failed where its
 * workflow's last finished run before it passed, and its next finished run failed too, so the failure outlasted the
 * run, as a runner killed mid-test or a flake's does not. Runs are ordered by id, as GitHub creates them on each push.
 * `adjacent` says whether the run just before it passed on the commit its own merged onto, the previous PR merged
 * into the same base, which makes its commit the first bad one; after a cancelled run, a commit no run was read for,
 * or a push no PR merged, a commit between may have broken it and the culprit is not known. Nor is it when another PR
 * merged into the base the same second as its PR or as the one before, since the queue lands a batch in one push that
 * GitHub often dates alike. Each closed PR it looks among is a seek of `closed_pulls_base_merged`, without which a red
 * run cost the square of its base's history.
 */
export const RED = `SELECT u.*, u.just_before IS 'success' AND u.just_before_sha IS (SELECT CASE WHEN COUNT(*) = 1
			THEN MAX(p.merge_sha) END FROM closed_pulls c
		JOIN closed_pulls p ON p.repository_id = c.repository_id AND p.base = c.base
			AND p.merged_at = (SELECT max(q.merged_at) FROM closed_pulls q
				WHERE q.repository_id = c.repository_id AND q.base = c.base AND q.merged_at < c.merged_at)
		WHERE c.repository_id = u.repository_id AND c.merge_sha = u.head_sha
			AND NOT EXISTS (SELECT 1 FROM closed_pulls s WHERE s.repository_id = c.repository_id AND s.base = c.base
				AND s.merged_at = c.merged_at AND s.number <> c.number)) AS adjacent
	FROM (
	SELECT u.*, lag(u.conclusion) OVER w AS before, lead(u.conclusion) OVER w AS after FROM (
		SELECT u.*, lag(u.conclusion) OVER w AS just_before, lag(u.head_sha) OVER w AS just_before_sha FROM runs u
		WHERE u.event = 'push' AND u.on_default = 1
		AND u.attempt = (SELECT max(z.attempt) FROM runs z WHERE z.repository_id = u.repository_id AND z.id = u.id)
		WINDOW w AS (PARTITION BY u.repository_id, coalesce(u.workflow_id, u.workflow) ORDER BY u.id)) u
	WHERE u.conclusion IN ('success', 'failure')
	WINDOW w AS (PARTITION BY u.repository_id, coalesce(u.workflow_id, u.workflow) ORDER BY u.id)) u
	WHERE u.conclusion = 'failure' AND u.before = 'success' AND u.after = 'failure'`;

/**
 * The CTEs every query reading {@link culprit} holds: each PR a revert names its culprit, and each red run that starts a
 * break. Materialized once, where a subquery of each closed PR would read them all again for each PR.
 */
export const CULPRITS = `reverted AS MATERIALIZED (SELECT DISTINCT repository_id, culprit FROM (${REVERTS})),
	red AS MATERIALIZED (${RED})`;

/**
 * Whether closed PR `c` is a culprit, as `breakages` lists them to a person who can read the repositories in
 * `readable`, a placeholder for a JSON array of their ids: reported, reverted, or its merge started a break. Its query
 * holds `CULPRITS` among its CTEs.
 */
export const culprit = (readable: string): string => `(EXISTS (SELECT 1 FROM breakages b
		WHERE b.repository_id = c.repository_id AND b.culprit = c.number AND ${seen(readable)})
	OR EXISTS (SELECT 1 FROM reverted v WHERE v.repository_id = c.repository_id AND v.culprit = c.number)
	OR (c.merge_sha IS NOT NULL AND EXISTS (SELECT 1 FROM red e WHERE e.repository_id = c.repository_id
		AND e.head_sha = c.merge_sha AND e.adjacent)))`;

/** Each closed PR in a group. */
function pullUnits(by: Dimension): string | null {
	if (!PULL_DIMENSIONS.includes(by)) return null;
	return `SELECT ${groupKey(by, "c.number")} AS key, c.merged_at, c.queued_ms, ${culprit(READABLE)} AS culprit FROM closed_pulls c
		JOIN repositories r ON r.id = c.repository_id WHERE ${filters("c.number = ?3", "c.closed_at")} AND ${CLOSED_IN}`;
}

interface TotalsRow {
	key: string | null;
	sessions: number | null;
	cost: number | null;
	complete: number | null;
	input: number | null;
	cache_write: number | null;
	cache_read: number | null;
	output: number | null;
	wall: number | null;
	times: string | null;
	runs: number | null;
	runner: number | null;
	closed: number | null;
	merged: number | null;
	queued: number | null;
	culprits: number | null;
	advising_sessions: number | null;
	advising_cost: number | null;
	advising_complete: number | null;
}

/**
 * Every axis of each group `by` forms of what the person can read, one query in each repository, whose parts it adds
 * up: tokens, price, runner time, wall time, each kind of timed wait, and for PRs their merges,
 * queue time, and culprits.
 */
export async function rollup(env: Env, githubId: number, by: Dimension, filter: Filter = {}): Promise<Totals[]> {
	const model = by === "model" || by === "effort";
	// Runs and closed PRs are no session's, so a role has none.
	const sessionsOnly = model || filter.role !== undefined;
	const runs = sessionsOnly ? null : runUnits(by, filter);
	const pulls = sessionsOnly ? null : pullUnits(by);
	const ctes = [
		REPOSITORY,
		CULPRITS,
		`su AS (${sessionUnits(by, filter)})`,
		model
			? // A session with two models of one group counts once, by its part.
				`s AS (SELECT key, sum(share) AS sessions, sum(cost) AS cost, min(complete) AS complete, NULL AS wall,
				NULL AS advising_sessions, NULL AS advising_cost, NULL AS advising_complete
				FROM (SELECT m.${by} AS key, su.share, sum(su.share * m.cost) AS cost, min(m.complete) AS complete
					FROM (SELECT harness, session, sum(share) AS share FROM su GROUP BY harness, session) su
					JOIN session_models m USING (harness, session) GROUP BY m.${by}, su.harness, su.session, su.share)
				GROUP BY key)`
			: `s AS (SELECT su.key, sum(su.share) AS sessions, sum(su.share * x.cost) AS cost, min(x.complete) AS complete,
				sum(su.share * (x.ended_at - x.started_at)) AS wall,
				sum(CASE WHEN x.role = 'advising' THEN su.share END) AS advising_sessions,
				sum(CASE WHEN x.role = 'advising' THEN su.share * x.cost END) AS advising_cost,
				min(CASE WHEN x.role = 'advising' THEN x.complete END) AS advising_complete
				FROM su JOIN session_records x USING (harness, session) GROUP BY su.key)`,
		`m AS (SELECT ${model ? `m.${by}` : "su.key"} AS key, sum(su.share * m.input) AS input,
			sum(su.share * m.cache_write) AS cache_write, sum(su.share * m.cache_read) AS cache_read,
			sum(su.share * m.output) AS output FROM su JOIN session_models m USING (harness, session)
			GROUP BY ${model ? `m.${by}` : "su.key"})`,
		`t AS (SELECT key, json_group_object(kind, ms) AS times FROM (SELECT su.key, substr(t.axis, 6) AS kind,
			sum(su.share * t.ms) AS ms FROM su JOIN session_times t USING (harness, session)
			WHERE t.axis GLOB 'wait:*' GROUP BY su.key, t.axis) GROUP BY key)`,
		`u AS (${runs ? `SELECT key, sum(share) AS runs, sum(share * runner_ms) AS runner FROM (${runs}) GROUP BY key` : "SELECT NULL AS key, NULL AS runs, NULL AS runner WHERE FALSE"})`,
		`c AS (${pulls ? `SELECT key, count(*) AS closed, count(merged_at) AS merged, sum(queued_ms) AS queued, sum(culprit) AS culprits FROM (${pulls}) GROUP BY key` : "SELECT NULL AS key, NULL AS closed, NULL AS merged, NULL AS queued, NULL AS culprits WHERE FALSE"})`,
	];
	const columns = [
		["s", "sessions", "cost", "complete", "wall", "advising_sessions", "advising_cost", "advising_complete"],
		["m", "input", "cache_write", "cache_read", "output"],
		["t", "times"],
		["u", "runs", "runner"],
		["c", "closed", "merged", "queued", "culprits"],
	];
	const every = columns.flatMap(([, ...names]) => names);
	// Each axis's rows side by side by key: every CTE is read once, since D1 refuses a statement that expands CTEs and
	// their subqueries about a hundred times, as joining each to the keys of all would.
	const sides = columns.map(
		([cte, ...names]) =>
			`SELECT key, ${every.map((name) => (names.includes(name) ? name : `NULL AS ${name}`)).join(", ")} FROM ${cte}`,
	);
	const sql = `WITH ${ctes.join(",\n")}
		SELECT key, ${every.map((name) => `max(${name}) AS ${name}`).join(", ")}
		FROM (${sides.join(" UNION ALL ")}) GROUP BY key`;
	const readable = await fanout.repositories(env, githubId, Access.read);
	const parts = await fanout.each(
		env,
		fanout.only(readable, filter.repository ?? null),
		async (db, repo) =>
			(
				await db
					.prepare(sql)
					.bind(...filterBinds(repo, filter, pulls === null ? undefined : readable))
					.all<TotalsRow>()
			).results,
	);
	const merged = new Map<string | null, TotalsRow>();
	for (const row of parts.flat()) {
		const was = merged.get(row.key);
		merged.set(row.key, was ? added(was, row) : row);
	}
	return [...merged.values()]
		.sort((a, b) => byKey(a.key, b.key))
		.map((row) => totals(row, model, runs !== null || pulls !== null));
}

/** Orders keys as SQLite does: null first, then by code unit. */
function byKey(a: string | null, b: string | null): number {
	if (a === b) return 0;
	if (a === null) return -1;
	if (b === null) return 1;
	return a < b ? -1 : 1;
}

/** One group's row of two repositories as one: each sum added, each `complete` the lesser, each axis's time added. */
function added(a: TotalsRow, b: TotalsRow): TotalsRow {
	const sum = (x: number | null, y: number | null) => (x === null ? y : y === null ? x : x + y);
	const least = (x: number | null, y: number | null) => (x === null ? y : y === null ? x : Math.min(x, y));
	const times = (x: string | null, y: string | null) => {
		if (x === null || y === null) return x ?? y;
		const into = JSON.parse(x) as Record<string, number>;
		for (const [kind, ms] of Object.entries(JSON.parse(y) as Record<string, number>))
			into[kind] = (into[kind] ?? 0) + ms;
		return JSON.stringify(into);
	};
	return {
		key: a.key,
		sessions: sum(a.sessions, b.sessions),
		cost: sum(a.cost, b.cost),
		complete: least(a.complete, b.complete),
		input: sum(a.input, b.input),
		cache_write: sum(a.cache_write, b.cache_write),
		cache_read: sum(a.cache_read, b.cache_read),
		output: sum(a.output, b.output),
		wall: sum(a.wall, b.wall),
		times: times(a.times, b.times),
		runs: sum(a.runs, b.runs),
		runner: sum(a.runner, b.runner),
		closed: sum(a.closed, b.closed),
		merged: sum(a.merged, b.merged),
		queued: sum(a.queued, b.queued),
		culprits: sum(a.culprits, b.culprits),
		advising_sessions: sum(a.advising_sessions, b.advising_sessions),
		advising_cost: sum(a.advising_cost, b.advising_cost),
		advising_complete: least(a.advising_complete, b.advising_complete),
	};
}

function totals(row: TotalsRow, model: boolean, forge: boolean): Totals {
	return {
		key: row.key,
		sessions: row.sessions ?? 0,
		cost: row.cost ?? 0,
		complete: row.complete !== 0,
		tokens: {
			input: row.input ?? 0,
			cacheWrite: row.cache_write ?? 0,
			cacheRead: row.cache_read ?? 0,
			output: row.output ?? 0,
		},
		time: model ? null : { wallMs: row.wall ?? 0, waits: JSON.parse(row.times ?? "{}") as Record<string, number> },
		forge: forge
			? {
					runs: row.runs ?? 0,
					runnerMs: row.runner ?? 0,
					closed: row.closed ?? 0,
					merged: row.merged ?? 0,
					queuedMs: row.queued ?? 0,
					culprits: row.culprits ?? 0,
				}
			: null,
		advising: model
			? null
			: {
					sessions: row.advising_sessions ?? 0,
					cost: row.advising_cost ?? 0,
					complete: row.advising_complete !== 0,
				},
	};
}

/** One PR's every axis, or null when nothing of it is stored or the person cannot read its repository. */
export async function pull(env: Env, githubId: number, repository: number, number: number): Promise<Totals | null> {
	const [found] = await rollup(env, githubId, "pull", { repository, pull: number });
	return found ?? null;
}

/** A closed PR as the index recorded it, with how it landed and whether something it changed broke. */
export interface Closed {
	repositoryId: number;
	repository: string;
	number: number;
	title: string;
	url: string;
	author: string | null;
	/** Its body's own summary, as one line. */
	summary: string | null;
	/** Epoch ms; `merged` is null for a PR closed without merging. */
	closed: number;
	merged: number | null;
	tier: string | null;
	reason: string | null;
	size: string | null;
	/** The class of change it merged on its own under. */
	mergedClass: string | null;
	/** The `## Automatic` class its review record named, which a tap may have landed it in. */
	recordedClass: string | null;
	/** What it is, when the control plane opened it itself. */
	own: string | null;
	/**
	 * Who tapped Merge on its card at the head that landed, and who tapped Delete at the head it closed at; `""` for a
	 * person no longer on kixel.quest.
	 */
	tapped: string | null;
	deleted: string | null;
	/** How many taps on its card acted, Merge and Delete, at any head. */
	taps: number;
	/** The paths it changed; null when unread, or too many to read whole. */
	paths: string[] | null;
	/** The local reviewers its `## Review` record names; null when unread. */
	reviewers: LocalReview[] | null;
	/** Each round a writer posted, in the order posted. */
	rounds: rounds.ShownRound[];
	/** Its local reviewers as metrics count them: the record's, and each seat only posted rounds name; null when neither. */
	tallies: LocalReview[] | null;
	/** Whether a breakage, a revert, or its merge's red run names it the culprit. */
	culprit: boolean;
	/** Whether a run that tested it failed. */
	failed: boolean;
	/** Who wrote it, as its sessions record it, once {@link attribute} read it: more than one model is a mixed PR. */
	writers: Writer[];
	/** What the PRs that fixed or reverted it cost, as its share of each, once {@link attribute} read it; null when none names it. */
	rework: { cost: number; complete: boolean } | null;
}

/**
 * One model's part in writing a PR: its implementing and iterating sessions' cost on the PR spent on that model, at
 * that effort, under that A/B arm. A session's cost on a PR is its share of its PRs, split among its models by their
 * own cost, with any rest the models leave as an unknown model, so a PR's parts sum to its writing sessions' cost.
 */
export interface Writer {
	harness: string;
	/** Null where the session's models leave part of its cost unattributed. */
	model: string | null;
	effort: string | null;
	/** The arm its session was routed under, when this is the model that routing ran. */
	arm: string | null;
	cost: number;
	/** False when the cost is a lower bound. */
	complete: boolean;
}

/**
 * Each culprit's merged fixes in its own repository and reverts other than itself, as `repository_id, culprit, fix`.
 * A fix in another repository is left out: its closed row is that repository's, and who reads it may not read the fix.
 */
export const FIXES = `SELECT * FROM (SELECT b.repository_id, b.culprit, b.fix FROM breakages b JOIN closed_pulls x
		ON x.repository_id = b.repository_id AND x.number = b.fix AND x.merged_at IS NOT NULL AND b.fix_repository IS NULL
	UNION SELECT repository_id, culprit, fix FROM (${REVERTS})) WHERE culprit IS NOT NULL AND culprit <> fix`;

/** What {@link attributeWriters} reads and sets of a PR. */
export type Written = Pick<Closed, "repositoryId" | "number" | "writers">;

/** The roles whose sessions write a PR. */
const WRITING = ["implementing", "iterating"];

/**
 * Sets each PR's writers and rework, as {@link Writer} and {@link FIXES} define them, reading only the PRs given, so a
 * page reads them only for the PRs it shows. A fix charges each culprit it names an equal part of its sessions' cost,
 * as the workflow series charges rework.
 */
export function attribute(env: Env, pulls: Closed[]): Promise<void> {
	return attributing(env, pulls, true);
}

/** Sets each PR's writers alone, as {@link attribute} does, without the rework read that scans every fix. */
export function attributeWriters(env: Env, pulls: Written[]): Promise<void> {
	return attributing(env, pulls, false);
}

async function attributing(
	env: Env,
	pulls: (Written & Partial<Pick<Closed, "rework">>)[],
	rework: boolean,
): Promise<void> {
	if (pulls.length === 0) return;
	// A PR may be listed apart more than once, as several breakages' culprit.
	const listed = new Map<string, (typeof pulls)[number][]>();
	for (const p of new Set(pulls))
		listed.set(`${p.repositoryId} ${p.number}`, [...(listed.get(`${p.repositoryId} ${p.number}`) ?? []), p]);
	await Promise.all(
		[...new Set(pulls.map((p) => p.repositoryId))].map((id) =>
			attributingIn(
				fanout.index(env, id),
				[...listed.keys()].filter((k) => k.startsWith(`${id} `)).map((k) => k.split(" ").map(Number)),
				listed,
				rework,
			),
		),
	);
	for (const pull of pulls)
		pull.writers.sort((a, b) => b.cost - a.cost || (a.model ?? "").localeCompare(b.model ?? ""));
}

/** Sets the writers, and the rework when asked, of the PRs `listed` names whose keys are `keys`, all of `db`'s repository. */
async function attributingIn(
	db: Db,
	keys: number[][],
	listed: Map<string, (Written & Partial<Pick<Closed, "rework">>)[]>,
	rework: boolean,
): Promise<void> {
	const PULLS = "k AS (SELECT value ->> '$[0]' AS repository_id, value ->> '$[1]' AS number FROM json_each(?1))";
	const found = await db.batch<Record<string, unknown>>(
		chunks(keys).flatMap((part) => [
			db
				.prepare(
					`WITH ${PULLS}, y AS (SELECT p.repository_id, p.number, s.harness, s.cost, s.pulls, s.complete,
					s.record ->> '$.routing' AS routing,
					coalesce((SELECT sum(m.cost) FROM session_models m WHERE m.harness = s.harness AND m.session = s.session), 0)
						AS models,
					coalesce((SELECT min(m.complete) FROM session_models m WHERE m.harness = s.harness AND m.session = s.session), 1)
						AS attributed, s.session
					FROM k JOIN session_pulls p ON p.repository_id = k.repository_id AND p.number = k.number
					JOIN session_records s ON s.harness = p.harness AND s.session = p.session
					WHERE s.role IN (SELECT value FROM json_each(?2))),
				parts AS (
					SELECT y.repository_id, y.number, y.harness, m.model, m.effort,
						-- A transcript often leaves effort unrecorded, which matches whatever routing picked.
						CASE WHEN y.routing ->> '$.picked.harness' = y.harness AND y.routing ->> '$.picked.model' = m.model
							AND (m.effort IS NULL OR m.effort IS y.routing ->> '$.picked.effort') THEN y.routing ->> '$.arm' END AS arm,
						m.cost * CASE WHEN y.models > y.cost THEN y.cost / y.models ELSE 1 END / y.pulls AS cost,
						min(m.complete, y.complete) AS complete
					FROM y JOIN session_models m ON m.harness = y.harness AND m.session = y.session
					-- The rest is a lower bound only when no model already carries the session's incompleteness, as the model
					-- split in src/trends.tsx decides, so a session whose one model holds its whole cost names no unknown writer.
					UNION ALL SELECT repository_id, number, harness, NULL, NULL, NULL, max(0, cost - models) / pulls,
						max(complete, 1 - attributed) FROM y)
				SELECT repository_id, number, harness, model, effort, arm, sum(cost) AS cost, min(complete) AS complete
				FROM parts GROUP BY 1, 2, 3, 4, 5, 6
				-- A named model wrote even at no cost; only an empty, complete remainder names no one.
				HAVING model IS NOT NULL OR sum(cost) > 1e-9 OR min(complete) = 0`,
				)
				.bind(part, JSON.stringify(WRITING)),
			...(rework
				? [
						db
							.prepare(
								`WITH ${PULLS}, fixes AS (SELECT * FROM (${FIXES}) WHERE repository_id IN (SELECT repository_id FROM k)),
				n AS (SELECT repository_id, fix, count(*) AS culprits FROM fixes GROUP BY 1, 2)
				SELECT f.repository_id, f.culprit AS number, sum(s.cost / s.pulls / n.culprits) AS cost,
					min(s.complete) AS complete
				FROM k JOIN fixes f ON f.repository_id = k.repository_id AND f.culprit = k.number
				JOIN n ON n.repository_id = f.repository_id AND n.fix = f.fix
				JOIN session_pulls p ON p.repository_id = f.repository_id AND p.number = f.fix
				JOIN session_records s ON s.harness = p.harness AND s.session = p.session
				GROUP BY 1, 2`,
							)
							.bind(part),
					]
				: []),
		]),
	);
	for (const [i, result] of found.entries())
		for (const row of result.results) {
			const complete = row.complete === 1;
			for (const pull of listed.get(`${row.repository_id} ${row.number}`) ?? [])
				if (rework && i % 2 === 1) pull.rework = { cost: row.cost as number, complete };
				else
					pull.writers.push({
						harness: row.harness as string,
						model: row.model as string | null,
						effort: row.effort as string | null,
						arm: row.arm as string | null,
						cost: row.cost as number,
						complete,
					});
		}
}

interface ClosedRow {
	repository_id: number;
	repository: string;
	number: number;
	title: string;
	url: string;
	author: string | null;
	summary: string | null;
	closed_at: number;
	merged_at: number | null;
	tier: string | null;
	reason: string | null;
	size: string | null;
	merged_class: string | null;
	recorded_class: string | null;
	head_sha: string | null;
	tapped_by: number | null;
	paths: string | null;
	reviewers: string | null;
	rounds: string;
	culprit: number;
	failed: number;
}

/** Each closed PR that a run testing it failed on before it merged or closed, as `repository_id, number`. */
const FAILED = `SELECT DISTINCT q.repository_id, q.number FROM (${TESTED}) q
	JOIN runs u ON u.repository_id = q.repository_id AND u.id = q.id
	JOIN closed_pulls c ON c.repository_id = q.repository_id AND c.number = q.number
	WHERE u.conclusion = 'failure' AND u.started_at < coalesce(c.merged_at, c.closed_at)`;

/**
 * The columns of closed PR `c` in repository `r` that make a `Closed`, where `fl` is its row of `FAILED`, if any. Who
 * tapped Merge is a person id, whose login D1 holds; the index's taps are read after, by {@link withIndex}.
 */
const CLOSED_COLUMNS = `r.id AS repository_id, r.owner || '/' || r.name AS repository, c.number, c.title, c.url,
	c.author, c.summary, c.closed_at, c.merged_at, c.tier, c.reason, c.size, c.merged_class, c.recorded_class,
	c.head_sha, c.tapped_by, c.paths, c.reviewers, ${rounds.shownRounds("c")} AS rounds, ${culprit(READABLE)} AS culprit,
	fl.number IS NOT NULL AS failed`;

/** What {@link withIndex} reads of a closed PR from its repository's index: who tapped Delete as a person id. */
interface Held {
	own: string | null;
	deleter: number | null;
	taps: number;
}

/** A closed PR's row with what its index held, and the logins of who tapped it. */
type Shown = Omit<ClosedRow, "tapped_by"> & {
	tapped: string | null;
	own: string | null;
	deleted: string | null;
	taps: number;
};

function toClosed(row: Shown): Closed {
	const reviewers = row.reviewers === null ? null : (JSON.parse(row.reviewers) as LocalReview[]);
	const posted = JSON.parse(row.rounds) as rounds.ShownRound[];
	return {
		repositoryId: row.repository_id,
		repository: row.repository,
		number: row.number,
		title: row.title,
		// The URL as read when it closed names the repository as it was then; a transferred or renamed one's is current.
		url: `${new URL(row.url).origin}/${row.repository}/pull/${row.number}`,
		author: row.author,
		summary: row.summary,
		closed: row.closed_at,
		merged: row.merged_at,
		tier: row.tier,
		reason: row.reason,
		size: row.size,
		mergedClass: row.merged_class,
		recordedClass: row.recorded_class,
		own: row.own,
		tapped: row.tapped,
		deleted: row.deleted,
		taps: row.taps,
		paths: row.paths === null ? null : (JSON.parse(row.paths) as string[]),
		reviewers,
		rounds: posted,
		tallies: reviewers === null && posted.length === 0 ? null : rounds.withPosted(reviewers ?? [], posted),
		culprit: row.culprit === 1,
		failed: row.failed === 1,
		writers: [],
		rework: null,
	};
}

/**
 * Every PR of what the person can read that closed from `since` until `until`, epoch ms, newest first. `published`, for
 * text posted in the PR's repository, flags a culprit only by breakages every reader of that repository sees: none
 * whose fix is in another repository.
 */
export async function closedPulls(
	env: Env,
	githubId: number,
	{
		since,
		until,
		repository = null,
		published = false,
	}: { since: number; until: number; repository?: number | null; published?: boolean },
): Promise<Closed[]> {
	const readable = await fanout.repositories(env, githubId, Access.read);
	const parts = await fanout.each(env, fanout.only(readable, repository), async (db, repo) => {
		const { results } = await db
			.prepare(
				`WITH ${REPOSITORY}, ${CULPRITS}, failed AS (${FAILED})
				SELECT ${CLOSED_COLUMNS} FROM closed_pulls c JOIN repositories r ON r.id = c.repository_id
				LEFT JOIN failed fl ON fl.repository_id = c.repository_id AND fl.number = c.number
				WHERE c.closed_at >= ?4 AND c.closed_at < ?5`,
			)
			.bind(...filterBinds(repo, { since, until }, published ? [] : readable))
			.all<ClosedRow>();
		const held = await withIndex(db, repo.id, results);
		return results.map((row, i) => [row, held[i] as Held] as [ClosedRow, Held]);
	});
	const rows = parts
		.flat()
		.sort(([a], [b]) => b.closed_at - a.closed_at || byKey(a.repository, b.repository) || a.number - b.number);
	return closedOf(env, rows);
}

/** Something a merged PR broke, as a fix's `## Caused by` or an incident reported it, a revert, or a red run. */
export interface Breakage {
	repository: string;
	source: "reported" | "revert" | "red";
	/**
	 * The PR that broke it; null for an open incident, or a red run on a commit no closed PR merged or after a run a
	 * cancel left untested.
	 */
	culprit: number | null;
	/** The PR that fixed or reverted it. */
	fix: number | null;
	/** The fix's repository as `owner/repo` when it is not the culprit's. */
	fixRepository: string | null;
	incident: string | null;
	/** Who or what found it; a red run is found by a check. */
	found: string | null;
	/** The reviewer a `reviewer` finder names, such as `Pullfrog`. */
	reviewer: string | null;
	/** How far it reached, as the fix's line says. */
	severity: string | null;
	/** The closed fix that the fix redoes; null, too, when it is in a repository the person cannot read. */
	replaces: number | null;
	/** Its repository as `owner/repo` when it is not the fix's. */
	replacesRepository: string | null;
	/** When it was found, epoch ms. */
	at: number;
	/** The red run's id. */
	run: number | null;
	/** The culprit's merge, tier, and size, as the index read them when it closed, else as its report recorded them. */
	merged: number | null;
	tier: string | null;
	size: string | null;
	/** The culprit as the index recorded it; null when the index never saw it close. */
	pull: Closed | null;
}

type BreakageRow = ClosedRow & {
	source: Breakage["source"];
	breakage_culprit: number | null;
	fix: number | null;
	fix_repository: number | null;
	incident: string | null;
	found: string | null;
	reviewer: string | null;
	severity: string | null;
	replaces: number | null;
	replaces_repository: number | null;
	at: number;
	run: number | null;
	merged: number | null;
	breakage_tier: string | null;
	breakage_size: string | null;
	indexed: number;
	breakage_repository: string;
};

/** That revert `v` is a breakage its own `## Caused by` reports too, which counts it once, with its finder. */
export const REPORTED_REVERT = `EXISTS (SELECT 1 FROM breakages rb WHERE rb.repository_id = v.repository_id
	AND rb.culprit = v.culprit AND rb.fix = v.fix AND rb.fix_repository IS NULL)`;

/**
 * Every breakage in a repository's object that a person who can read the repositories in {@link READABLE} sees, one
 * row each (its repository_id, source, culprit, fix, fix_repository, incident, found, reviewer, severity, replaces,
 * replaces_repository, at, run, and culprit record), filtered by repository ?2, culprit PR ?3, and found in [?4, ?5)
 * when given. Its query holds {@link REPOSITORY} among its CTEs.
 */
export const FOUND = `
		SELECT b.repository_id, 'reported' AS source, b.culprit, b.fix, b.fix_repository, b.incident, b.found, b.reviewer,
			b.severity, b.replaces, b.replaces_repository, b.at, NULL AS run, b.culprit_record AS record
		FROM breakages b JOIN repositories r ON r.id = b.repository_id
		WHERE ${filters("b.culprit = ?3", "b.at")} AND ${seen(READABLE)}
		UNION ALL
		SELECT v.repository_id, 'revert', v.culprit, v.fix, NULL, NULL, NULL, NULL, NULL, NULL, NULL, v.merged_at, NULL,
			NULL
		FROM (${REVERTS}) v JOIN repositories r ON r.id = v.repository_id WHERE ${filters("v.culprit = ?3", "v.merged_at")}
			AND NOT ${REPORTED_REVERT}
		UNION ALL
		SELECT u.repository_id, 'red', CASE WHEN u.adjacent THEN (SELECT c.number FROM closed_pulls c
			WHERE c.repository_id = u.repository_id AND c.merge_sha = u.head_sha) END, NULL, NULL, NULL, 'check', NULL, NULL,
			NULL, NULL, u.started_at, u.id, NULL
		FROM (${RED}) u JOIN repositories r ON r.id = u.repository_id
		WHERE ${filters("u.adjacent AND u.head_sha IN (SELECT c.merge_sha FROM closed_pulls c WHERE c.repository_id = r.id AND c.number = ?3)", "u.started_at")}`;

/**
 * Every breakage of what the person can read, newest first: those reported, each merged PR's reverts, and each run on
 * a default branch that starts a break (`RED`), under the PR whose merge it tested. One whose fix is in a repository
 * the person cannot read is left out, and a replaced fix in one is left off its breakage.
 */
export async function breakages(env: Env, githubId: number, filter: Filter = {}): Promise<Breakage[]> {
	const readable = await fanout.repositories(env, githubId, Access.read);
	const names = new Map(readable.map((r) => [r.id, `${r.owner}/${r.name}`]));
	const parts = await fanout.each(env, fanout.only(readable, filter.repository ?? null), async (db, repo) => {
		const { results } = await db
			.prepare(
				`WITH ${REPOSITORY}, ${CULPRITS}, found AS (${FOUND}), failed AS (${FAILED})
				SELECT f.source, f.culprit AS breakage_culprit, f.fix, f.fix_repository, f.incident, f.found, f.reviewer,
					f.severity, f.replaces, f.replaces_repository, f.at, f.run,
					coalesce(c.merged_at, (julianday(f.record ->> '$.merged') - 2440587.5) * 86400000) AS merged,
					coalesce(c.tier, f.record ->> '$.tier') AS breakage_tier, coalesce(c.size, f.record ->> '$.size') AS breakage_size,
					c.number IS NOT NULL AS indexed, r.owner || '/' || r.name AS breakage_repository, ${CLOSED_COLUMNS}
				FROM found f JOIN repositories r ON r.id = f.repository_id
				LEFT JOIN closed_pulls c ON c.repository_id = f.repository_id AND c.number = f.culprit
				LEFT JOIN failed fl ON fl.repository_id = c.repository_id AND fl.number = c.number`,
			)
			.bind(...filterBinds(repo, { ...filter, closed: undefined, role: undefined }, readable))
			.all<BreakageRow>();
		const culprits = results.filter((row) => row.indexed === 1);
		const held = await withIndex(db, repo.id, culprits);
		const of = new Map(culprits.map((row, i) => [row, held[i] as Held]));
		return results.map((row) => [row, of.get(row) ?? null] as [BreakageRow, Held | null]);
	});
	const results = parts
		.flat()
		.sort(
			([a], [b]) =>
				b.at - a.at ||
				byKey(a.breakage_repository, b.breakage_repository) ||
				(a.breakage_culprit ?? 0) - (b.breakage_culprit ?? 0),
		);
	const culprits = results.filter((pair): pair is [BreakageRow, Held] => pair[1] !== null);
	const shown = await closedOf(env, culprits);
	const pulls = new Map(culprits.map(([row], i) => [row, shown[i]]));
	// The query left out a breakage whose fix the person cannot read; a replaced fix they cannot read hides only that link.
	const name = (id: number | null) => (id === null ? null : (names.get(id) ?? null));
	const found: Breakage[] = results.map(([row]) => {
		const replaced = row.replaces_repository === null || names.has(row.replaces_repository);
		return {
			repository: row.breakage_repository,
			source: row.source,
			culprit: row.breakage_culprit,
			fix: row.fix,
			fixRepository: name(row.fix_repository),
			incident: row.incident,
			found: row.found,
			reviewer: row.reviewer,
			severity: row.severity,
			replaces: replaced ? row.replaces : null,
			replacesRepository: replaced ? name(row.replaces_repository) : null,
			at: row.at,
			run: row.run,
			merged: row.merged === null ? null : Math.round(row.merged),
			tier: row.breakage_tier,
			size: row.breakage_size,
			pull: pulls.get(row) ?? null,
		};
	});
	return found;
}
