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

/** A span the index read a source over, epoch ms; `until` is null while it still reads it. */
export interface Span {
	source: Source;
	since: number;
	until: number | null;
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

/** The statement reading a repository's spans. */
export const READ = "SELECT source, since, until FROM coverage";

/**
 * Repository `id`'s spans. Asked beside SQL that finds nothing, which is all an object from before the spans runs, so
 * it answers that it has none rather than failing on a table it lacks.
 */
export async function spans(env: Env, id: number): Promise<Span[]> {
	const holder: Holder = repository(env, id);
	const [read] = await holder.sql([
		{ sql: "SELECT NULL AS source, NULL AS since, NULL AS until WHERE 0", params: [], coverage: true },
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

/** Whether `spans` hold `period` whole for `source`, joining spans that touch. */
function holds(spans: Span[], source: Source, period: Period): boolean {
	const sorted = spans.filter((s) => s.source === source).sort((a, b) => a.since - b.since);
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
