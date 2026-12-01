// When the index began reading each of a repository's sources, so a page compares only against periods it holds whole.
// A source's oldest row says nothing about this: a repository whose first PR merged this week was read for months
// before it, and a lone row a backfill posted from long ago is no history of the weeks after it. So each repository's
// object keeps the spans it read each source over, opened when it starts indexing the repository, and a period is
// covered only when one span holds it whole. A period across repositories is covered only when each one's is.

import { repository } from "./repos";
import type { Holder } from "./store";

/** What the index reads a repository from: its closed PRs, its Actions runs, and what `quest` posts for it. */
export const SOURCES = ["pulls", "runs", "posts"] as const;
export type Source = (typeof SOURCES)[number];

/**
 * A span the index read a source over, epoch ms; `until` is null while it still reads it. An `unread` span is instead
 * one it failed to read, such as a run attempt whose read was given up, so no period it touches is whole.
 */
export interface Span {
	source: Source;
	since: number;
	until: number | null;
	unread: 0 | 1;
}

/** A period a comparison reads, epoch ms, `until` exclusive. */
export interface Period {
	since: number;
	until: number;
}

/** What a page says in place of a comparison with a period the index did not read whole. */
export const NO_HISTORY = "no history";

/** Which sources hold a period whole. */
export type History = Record<Source, boolean>;

/**
 * The table of spans, in each repository's object. A removal drops it with the rest, so a repository indexed again
 * starts with no history, although its log replays the rows it held before.
 */
export const SCHEMA = `CREATE TABLE IF NOT EXISTS coverage (
	source TEXT NOT NULL,
	since INTEGER NOT NULL,
	until INTEGER,
	PRIMARY KEY (source, since)
)`;

/** The longest GitHub lets a workflow run take, which bounds an unread attempt whose start is not known. */
const RUN_LIMIT = 35 * 24 * 60 * 60 * 1000;

/**
 * The statement reading a repository's spans, and the run attempts it has not read, each from its start to its end:
 * each given up, ending when GitHub last updated it or else when given up, and each whose read is failing, ending at
 * its first failure, which follows it. A failing read's start is what its own requests learnt, or else what the run
 * that named it said. A read parked once given up is left to its `run_unread` row. An attempt with no start known
 * reaches back as far as any can.
 */
export const READ = `SELECT source, since, until, 0 AS unread FROM coverage
UNION ALL SELECT 'runs', coalesce(unixepoch(started) * 1000, ended - ${RUN_LIMIT}), ended, 1 FROM (
	SELECT started_at AS started, coalesce(unixepoch(updated_at) * 1000, given_up_at) AS ended FROM run_unread
	UNION ALL SELECT coalesce(known ->> '$.seen.started', read ->> '$.known.seen.started'), failed_at FROM run_reads
	WHERE failed_at IS NOT NULL AND (parked = 0 OR NOT EXISTS (SELECT 1 FROM run_unread
		WHERE run_id = run_reads.read ->> '$.id' AND attempt = run_reads.read ->> '$.attempt'))
)`;

/**
 * Repository `id`'s spans. Asked beside SQL that finds nothing, which is all an object from before the spans runs, so
 * it answers that it has none rather than failing on a table it lacks.
 */
export async function spans(env: Env, id: number): Promise<Span[]> {
	const holder: Holder = repository(env, id);
	const [read] = await holder.sql([
		{
			sql: "SELECT NULL AS source, NULL AS since, NULL AS until, NULL AS unread WHERE 0",
			params: [],
			coverage: true,
		},
	]);
	return (read?.results ?? []) as unknown as Span[];
}

/**
 * Opens a span from `now` for each source not already read, as the index starts reading the repository. An object
 * indexing its repository from before it kept spans gets one too, since when it began is not known.
 */
export function begin(storage: DurableObjectStorage, now: number): void {
	for (const source of SOURCES)
		storage.sql.exec(
			"INSERT INTO coverage (source, since) SELECT ?1, ?2 WHERE NOT EXISTS (SELECT 1 FROM coverage WHERE source = ?1 AND until IS NULL)",
			source,
			now,
		);
}

/** Whether every source has a span open, as {@link begin} leaves it. */
export function begun(storage: DurableObjectStorage): boolean {
	const [row] = storage.sql
		.exec<{ n: number }>("SELECT count(DISTINCT source) AS n FROM coverage WHERE until IS NULL")
		.toArray();
	return row?.n === SOURCES.length;
}

/**
 * Forgets every span and opens new ones from `now`, as when another installation takes the repository over: the index
 * may have missed what happened while no installation held it.
 */
export function restart(storage: DurableObjectStorage, now: number): void {
	storage.sql.exec("DELETE FROM coverage");
	begin(storage, now);
}

/** Whether `spans` hold `period` whole for `source`, joining spans that touch, with no unread span in it. */
function holds(spans: Span[], source: Source, period: Period): boolean {
	const mine = spans.filter((s) => s.source === source);
	if (mine.some((s) => s.unread === 1 && s.since < period.until && (s.until ?? s.since) >= period.since)) return false;
	const sorted = mine.filter((s) => s.unread === 0).sort((a, b) => a.since - b.since);
	let start: number | null = null;
	let end = Number.NEGATIVE_INFINITY;
	for (const span of sorted) {
		const until = span.until ?? Number.POSITIVE_INFINITY;
		if (start === null || span.since > end) {
			start = span.since;
			end = until;
		} else end = Math.max(end, until);
		if (start <= period.since && end >= period.until) return true;
	}
	return false;
}

/** Which sources every repository's spans in `repositories` hold `period` whole for. */
export function history(repositories: Span[][], period: Period): History {
	return Object.fromEntries(
		SOURCES.map((source) => [source, repositories.every((spans) => holds(spans, source, period))]),
	) as History;
}

/** Whether `history` holds every one of `sources`. */
export const has = (h: History, sources: readonly Source[]): boolean => sources.every((s) => h[s]);
