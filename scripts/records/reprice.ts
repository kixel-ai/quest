// `backfill.ts reprice`: price again the incomplete session records the ingest store holds for transcripts still on
// this host, as when token-max first lacked a model's rates. Each is sent again as the store holds it, with only its
// tokens and cost read afresh. A resend replaces the stored row, since the store keeps a session's latest upload. It
// runs under the flush's pass lock, so no pass posts a newer record of a session between its read and its resend.
import { existsSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { parseRecord, type RecordUpload, type SessionRecord } from "@kixel-ai/quest-core/record";
import { INGEST } from "@kixel-ai/quest-protocol/ingest";

import { query, queryTarget } from "../../packages/cli/src/telemetry/query";
import { refusal, refuse } from "../../packages/cli/src/telemetry/queue";
import { priced, spendOf } from "../../packages/cli/src/telemetry/records";
import { postIngest, type SendDependencies } from "../../packages/cli/src/telemetry/send";
import { fold, type Session } from "../../packages/cli/src/telemetry/sessions";
import { ingestTarget } from "../../packages/cli/src/telemetry/tokens";

/** What the backfill did, for the script to log. */
export interface Repriced {
	/** Incomplete sessions the store holds since the cutoff. */
	stored: number;
	/** Of those, the ones whose transcript token-max lists on this host. */
	local: number;
	/** Of those, the ones whose tokens or cost changed, sent again, and how many of them are now exact. */
	sent: number;
	exact: number;
	/** Each stored record that could not be read or was refused, which is left as it is. */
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

/** The store's own completeness, as `v_priced_sessions.cost_complete` reads it, negated. */
const INCOMPLETE = "NOT (complete AND arrayAll(m -> tupleElement(m, 'complete'), models))";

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

/** Read what `sql` selects for `sessions`, given the condition naming them, each row by its fields. */
export async function readFor(
	deps: SendDependencies,
	sessions: readonly { harness: string; id: string }[],
	sql: (keys: string) => string,
): Promise<((key: string) => string)[]> {
	const keys = sessions.map((s) => `(${literal(s.harness)}, ${literal(s.id)})`).join(", ");
	const text = await query(sql(`(harness, session) IN (${keys})`), "json", { env: deps.env, fetch: deps.fetch });
	return rows(text).map((row) => (key) => field(row, key));
}

/**
 * The ingest server the backfill `name` runs resends to, with its telemetry URL, failing when this host names none,
 * its token was refused, or it queries another server than it sends to.
 */
export function storeTarget(env: NodeJS.ProcessEnv, name: string) {
	const target = ingestTarget(env);
	if (target === null)
		throw new Error(
			`${name} resends to an ingest server, and none is configured; set QUEST_INGEST_URL and QUEST_INGEST_TOKEN or write ingest.json`,
		);
	const url = `${target.url}/ingest`;
	if (existsSync(refusal(env, url, target.token)))
		throw new Error(`${url} refused this host's ingest token, so nothing is sent until it changes`);
	const queried = queryTarget(env).url;
	if (queried !== target.url)
		throw new Error(`the query server ${queried} is not the ingest server ${target.url} records are sent to`);
	return { target, url };
}

/**
 * Price again each incomplete session record the configured ingest server stores since `since` (epoch ms, or all of
 * them) whose transcript token-max lists on this host. Fails before sending anything when {@link storeTarget} does.
 */
export async function repriceIncomplete(deps: SendDependencies, since: number | null): Promise<Repriced> {
	const { target, url } = storeTarget(deps.env, "reprice");
	const ask = (sql: string) => query(sql, "json", { env: deps.env, fetch: deps.fetch });

	const stored: Stored[] = rows(
		await ask(
			`SELECT harness, session, toString(toUnixTimestamp64Milli(start)) AS start_ms FROM sessions FINAL
WHERE session != '' AND ${INCOMPLETE}${
				since === null ? "" : ` AND start >= fromUnixTimestamp64Milli(toInt64(${since}))`
			}`,
		),
	).map((row) => ({
		harness: field(row, "harness"),
		session: field(row, "session"),
		start: Number(field(row, "start_ms")),
	}));
	const result: Repriced = { stored: stored.length, local: 0, sent: 0, exact: 0, unread: [] };
	if (stored.length === 0) return result;

	const sessions = deps.sessions(new Date(stored.reduce((first, s) => Math.min(first, s.start), Infinity)));
	if (sessions === null) throw new Error("token-max is not installed, so no record can be priced");
	const local = new Map<string, Session>();
	for (const s of fold(sessions).kept) if (s.host === null && s.id !== null) local.set(name(s.harness, s.id), s);
	const found = stored.filter((s) => local.has(name(s.harness, s.session)));
	result.local = found.length;

	const endpoint = `${url}/records`;
	// Each batch's raw records are read just before they are sent, so the resend carries what the store last held.
	for (let at = 0; at < found.length; at += BATCH) {
		const keys = found
			.slice(at, at + BATCH)
			.map((s) => `(${literal(s.harness)}, ${literal(s.session)})`)
			.join(", ");
		// A row from before senders carried a repository ID takes the one its name resolved to when it was read, as the
		// store's own views resolve it.
		const sql = `WITH (SELECT aliases FROM v_alias_lookup) AS aliases
SELECT harness, session, toString(if(repository_id != 0, repository_id,
	tupleElement(arrayLast(x -> tupleElement(x, 1) <= named_at, aliases[repository]), 2))) AS repository_id, raw
FROM sessions FINAL WHERE (harness, session) IN (${keys}) AND ${INCOMPLETE}`;
		// Each changed record by the repository ID the store resolved its name to and that name, since an upload
		// names one repository, and a renamed one's records carry both its old and new names.
		const changed = new Map<string, { id: number; repository: string; records: SessionRecord[] }>();
		for (const row of rows(await ask(sql))) {
			const harness = field(row, "harness");
			const id = field(row, "session");
			let record: SessionRecord;
			try {
				record = parseRecord(JSON.parse(field(row, "raw")));
			} catch (error) {
				result.unread.push(`${harness} session ${id}: ${error instanceof Error ? error.message : String(error)}`);
				continue;
			}
			// Only its tokens, cost, and pricing catalog are read afresh; everything else stays as first sent.
			const spend = spendOf(local.get(name(harness, id))!);
			const { models, catalogRevision, cost, complete, ...kept } = record;
			const was = { ...(catalogRevision === undefined ? {} : { catalogRevision }), models, cost, complete };
			if (isDeepStrictEqual(spend, was)) continue;
			const repositoryId = Number(field(row, "repository_id"));
			if (repositoryId === 0) {
				result.unread.push(`${harness} session ${id}: the store resolves ${record.repository} to no repository`);
				continue;
			}
			const key = `${repositoryId}\0${record.repository}`;
			const group = changed.get(key) ?? { id: repositoryId, repository: record.repository, records: [] };
			group.records.push({ ...kept, ...spend });
			changed.set(key, group);
		}

		for (const group of changed.values()) {
			const upload: RecordUpload = { repositoryId: group.id, records: group.records, breakages: [] };
			const { response, oversized, refused } = await postIngest(deps.fetch, endpoint, target.token, upload);
			if (response?.status === 401) {
				refuse(deps.env, url, target.token);
				throw new Error(`${url} refused this host's ingest token (401)`);
			}
			// The store refuses a repository it no longer admits under that name, such as a renamed one's old name.
			if (response !== null && response.status === 422) {
				result.unread.push(
					`${endpoint} refused ${group.records.length} records of ${group.repository}: ${(await response.text()).slice(0, 500)}`,
				);
				continue;
			}
			if (response !== null && !response.ok)
				throw new Error(`${endpoint} answered ${response.status}: ${(await response.text()).slice(0, 500)}`);
			await response?.body?.cancel();
			if (refused) result.unread.push(`${endpoint} refused ${refused.records.size} records: ${refused.reason}`);
			if (oversized.size > 0)
				result.unread.push(`${endpoint} takes no record over ${INGEST.records.limit} bytes; left ${oversized.size}`);
			const sent = group.records.filter((r) => !oversized.has(r) && !refused?.records.has(r));
			result.sent += sent.length;
			result.exact += sent.filter(priced).length;
		}
	}
	return result;
}
