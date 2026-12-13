// `quest records flush --reprice-incomplete`: price again the incomplete session records the ingest store holds for
// transcripts still on this host, as when token-max first lacked a model's rates. A session this host remembers
// sending is queued again with its stop, so the pass rebuilds it whole; any other, such as one sent before the host
// remembered incomplete sessions, is sent again as the store holds it, with only its tokens and cost read afresh. A
// resend replaces the stored row, since the store keeps a session's latest upload.
import { existsSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

import { type RecordUpload, type SessionRecord, INGEST, QUERY_LIMIT, parseRecord } from "@kixel-ai/quest-core/core";
import { GitHub } from "@kixel-ai/quest-core/github/client";

import { currentRepository } from "./claims";
import { query, queryTarget } from "./query";
import { priced, spendOf } from "./records";
import { type SendDependencies, postIngest, refusal, refuse, rememberedSessions, requeue } from "./send";
import { ingestTarget, telemetryUrl } from "./tokens";
import { TOKEN_MAX_MISSING, type Session, fold } from "./usage";

/** What the backfill did, for the flush to log. */
export interface Repriced {
	/** Incomplete sessions the store holds since the cutoff. */
	stored: number;
	/** Of those, the ones this host remembers sending, queued again for the pass to rebuild. */
	queued: number;
	/** Of the rest, the ones whose transcript token-max lists on this host. */
	local: number;
	/** Of those, the ones whose tokens or cost changed, sent again, and how many of them are now exact. */
	sent: number;
	exact: number;
	/** Each stored record that could not be read, which is left as it is. */
	unread: string[];
}

/** A stored session, as the first query answers it. */
interface Stored {
	harness: string;
	session: string;
	start: number;
}

/**
 * How many sessions one raw-record read names, under the query's length limit, and its 64 MiB result limit even at the
 * largest stored record's size (about 400 KiB).
 */
const BATCH = 50;

const name = (harness: string, session: string) => `${harness}\0${session}`;

/** `text` as a ClickHouse string literal. */
const literal = (text: string) => `'${text.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;

/** The rows a `json` query answered, one object per line. */
const rows = (text: string) =>
	text
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => JSON.parse(line) as Record<string, unknown>);

const field = (row: Record<string, unknown>, key: string): string => {
	const value = row[key];
	if (typeof value !== "string") throw new Error(`the query answered a row without ${key}`);
	return value;
};

/**
 * Price again each incomplete session record the configured ingest server stores since `since` (epoch ms, or all of
 * them) whose transcript token-max lists on this host, before the flush's pass sends what it queues. Fails before
 * sending anything when this host names no ingest server, or queries another one than it sends to.
 */
export async function repriceIncomplete(deps: SendDependencies, since: number | null): Promise<Repriced> {
	const target = ingestTarget(deps.env);
	if (target === null)
		throw new Error(
			"--reprice-incomplete resends to an ingest server, and none is configured; set QUEST_INGEST_URL and QUEST_INGEST_TOKEN or write ingest.json",
		);
	const url = telemetryUrl(deps.env, target);
	if (existsSync(refusal(deps.env, url, target.token)))
		throw new Error(`${url} refused this host's ingest token, so nothing is sent until it changes`);
	const queried = queryTarget(deps.env).url;
	if (queried !== target.url)
		throw new Error(`the query server ${queried} is not the ingest server ${target.url} records are sent to`);
	const ask = (sql: string) => query(sql, "json", { env: deps.env, fetch: deps.fetch });

	// The store's own completeness, as `v_priced_sessions.cost_complete` reads it.
	const stored: Stored[] = rows(
		await ask(
			`SELECT harness, session, toString(toUnixTimestamp64Milli(start)) AS start_ms FROM sessions
WHERE session != '' AND NOT (complete AND arrayAll(m -> tupleElement(m, 'complete'), models))${
				since === null ? "" : ` AND start >= fromUnixTimestamp64Milli(toInt64(${since}))`
			}`,
		),
	).map((row) => ({
		harness: field(row, "harness"),
		session: field(row, "session"),
		start: Number(field(row, "start_ms")),
	}));
	const result: Repriced = { stored: stored.length, queued: 0, local: 0, sent: 0, exact: 0, unread: [] };
	if (stored.length === 0) return result;
	const version = deps.tokenMaxVersion();
	if (version === null) throw new Error(TOKEN_MAX_MISSING);

	// One this host remembers is rebuilt from its stop, keeping its PR, role, and rules as the pass builds them.
	const remembered = new Map<string, ReturnType<typeof rememberedSessions>>();
	for (const each of rememberedSessions(deps.env)) {
		const key = name(each.kept.pending.harness, each.kept.pending.session);
		remembered.set(key, [...(remembered.get(key) ?? []), each]);
	}
	const rest: Stored[] = [];
	for (const s of stored) {
		const kept = remembered.get(name(s.harness, s.session));
		if (kept === undefined) rest.push(s);
		else if (kept.map((each) => requeue(deps.env, each, version)).some(Boolean)) result.queued++;
	}
	if (rest.length === 0) return result;

	const sessions = deps.sessions(new Date(Math.min(...rest.map((s) => s.start))));
	if (sessions === null) throw new Error(TOKEN_MAX_MISSING);
	const local = new Map<string, Session>();
	for (const s of fold(sessions).kept) if (s.host === null && s.id !== null) local.set(name(s.harness, s.id), s);
	const found = rest.filter((s) => local.has(name(s.harness, s.session)));
	result.local = found.length;

	// Each changed record by the repository ID the store resolved its name to, else, for a row from before senders
	// carried one, by its name.
	const changed = new Map<string, { id: number; repository: string; records: SessionRecord[] }>();
	for (let at = 0; at < found.length; at += BATCH) {
		const keys = found
			.slice(at, at + BATCH)
			.map((s) => `(${literal(s.harness)}, ${literal(s.session)})`)
			.join(", ");
		const sql = `SELECT harness, session, toString(repository_id) AS repository_id, raw FROM sessions WHERE (harness, session) IN (${keys})`;
		if (Buffer.byteLength(sql) > QUERY_LIMIT) throw new Error("a raw-record read is longer than the query allows");
		for (const row of rows(await ask(sql))) {
			const harness = field(row, "harness");
			const id = field(row, "session");
			let record: SessionRecord;
			try {
				record = parseRecord(JSON.parse(field(row, "raw")));
			} catch (error) {
				result.unread.push(
					`${harness} session ${id}: ${error instanceof Error ? error.message : String(error)}`,
				);
				continue;
			}
			// Only its tokens and cost are read afresh; everything else stays as first sent.
			const spend = spendOf(local.get(name(harness, id))!);
			if (isDeepStrictEqual(spend, { models: record.models, cost: record.cost, complete: record.complete }))
				continue;
			const repositoryId = Number(field(row, "repository_id"));
			const key = repositoryId > 0 ? String(repositoryId) : record.repository;
			const group = changed.get(key) ?? { id: repositoryId, repository: record.repository, records: [] };
			group.records.push({ ...record, ...spend });
			changed.set(key, group);
		}
	}

	const client = new GitHub(deps.github());
	const endpoint = `${url}/records`;
	for (const group of changed.values()) {
		const [owner, repo] = group.repository.split("/") as [string, string];
		const repositoryId = group.id > 0 ? group.id : (await currentRepository(client, { owner, repo })).id;
		const upload: RecordUpload = { repositoryId, records: group.records, breakages: [] };
		const { response, oversized, refused } = await postIngest(deps.fetch, endpoint, target.token, upload);
		if (response !== null && (response.status === 401 || response.status === 403)) {
			refuse(deps.env, url, target.token);
			throw new Error(`${url} refused this host's ingest token (${response.status})`);
		}
		if (response !== null && !response.ok)
			throw new Error(`${endpoint} answered ${response.status}: ${(await response.text()).slice(0, 500)}`);
		await response?.body?.cancel();
		if (refused) result.unread.push(`${endpoint} refused ${refused.records.size} records: ${refused.reason}`);
		if (oversized > 0)
			result.unread.push(`${endpoint} takes no record over ${INGEST.records.limit} bytes; left ${oversized}`);
		const sent = group.records.filter((r) => !refused?.records.has(r));
		result.sent += sent.length - oversized;
		result.exact += sent.filter(priced).length;
	}
	return result;
}
