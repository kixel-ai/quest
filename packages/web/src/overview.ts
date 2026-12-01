import { Access } from "./access";
import { waiting as waitingCards } from "./cards";
import * as coverage from "./coverage";
import { type Flagged, flagged, type Span } from "./factory";
import * as fanout from "./fanout";
import { deferred, MAINTAINED, QUEUE_OF, QUEUES, type Queue } from "./inbox";
import { gated } from "./queue";
import { CULPRIT, CULPRITS, FOUND, REPOSITORY } from "./records";
import type { Db } from "./store";
import { FAILURE, VISIBLE } from "./visible";

// What the home page leads with beyond the index's counts: the inbox's queues, how the factory did, and what is
// broken. A live page reads it again on every change, so each is a few aggregate queries, never a page's worth of rows.

const DAY = 24 * 60 * 60 * 1000;

/** How many cards and prompts wait in each of the inbox's queues. */
export type Counts = Record<Queue, number>;

/** The inbox's queues for the person, in total and by repository's `owner/name`, counted as `/inbox` lists them. */
export interface Tally {
	total: Counts;
	repos: Map<string, Counts>;
}

/** Every inbox queue at zero. */
export function none(): Counts {
	return Object.fromEntries(QUEUES.map((q) => [q, 0])) as Counts;
}

/** How many of everything in the inbox wait on the person, all queues together. */
export function waiting(counts: Counts): number {
	return QUEUES.reduce((sum, q) => sum + counts[q], 0);
}

/** The person's inbox at `now`, counted: the cards and prompts `/inbox` shows them, each in the queue it lists it under. */
export async function tally(env: Env, person: number, now: number): Promise<Tally> {
	const total = none();
	const repos = new Map<string, Counts>();
	const maintained = await fanout.repositories(env, person, Access.maintain);
	// Each repository's cards and prompts in one call to its object.
	const parts = await fanout.latest(env, { name: "tally", person }, maintained, async (db, repo) => {
		const [cards, prompts] = await db.batch<{ queue: Queue | null; n: number }>([
			waitingCards(db, repo.id),
			db
				.prepare(
					`SELECT ${QUEUE_OF} AS queue, COUNT(*) AS n FROM prompts p
					LEFT JOIN pulls u ON u.repository_id = p.repository_id AND u.number = p.pull
					WHERE p.repository_id = ?3 AND p.present = 1 AND p.answered_at IS NULL AND NOT ${deferred("?1", "?2")}
					GROUP BY 1`,
				)
				.bind(person, now, repo.id),
		]);
		return [
			{ queue: "merge" as const, n: cards?.results[0]?.n ?? 0 },
			...((prompts?.results ?? []) as { queue: Queue; n: number }[]),
		];
	});
	for (const [i, repo] of maintained.entries()) {
		const rows = (parts[i] ?? []).filter((row) => row.n > 0);
		if (rows.length === 0) continue;
		const counts = none();
		repos.set(`${repo.owner}/${repo.name}`, counts);
		for (const row of rows) {
			counts[row.queue] += row.n;
			total[row.queue] += row.n;
		}
	}
	return { total, repos };
}

/** One span's numbers against the span before, as `/factory` counts them for the same span. */
export interface Period {
	days: Span;
	/** PRs that closed merged in the span, and in the span before. */
	merged: number;
	mergedBefore: number;
	/** How many of the span's merged PRs a breakage, revert, or red run names as culprit. */
	culprits: number;
	/** Breakages found in the span, and in the span before. */
	broke: number;
	brokeBefore: number;
	/** Agent sessions' price at API list rates, by when each started, and whether every price was complete. */
	spend: number;
	spendBefore: number;
	complete: boolean;
	completeBefore: boolean;
	/** Which sources the index read the span before whole for, in every repository. */
	history: coverage.History;
}

/** How the factory did over the last day and the last week, each against the one before. */
export interface Pulse {
	day: Period;
	week: Period;
}

/**
 * The home page's numbers on how the factory did, from aggregates over the last two weeks: each repository's sums,
 * added up, and the least of whether each priced every session.
 */
export async function pulse(env: Env, person: number, now: number): Promise<Pulse> {
	const repos = await fanout.repositories(env, person, Access.read);
	const windows = (days: Span) => ({ since: now - 2 * days * DAY, until: now - days * DAY });
	const parts = await fanout.latest(env, { name: "pulse", person }, repos, async (db, repo) => {
		const [part, spans] = await Promise.all([pulseOf(db, repo, now), coverage.spans(env, repo.id)]);
		// Judged against the spans this read sums, since a kept part may stand in for a later read.
		return {
			...part,
			history: { day: coverage.history([spans], windows(1)), week: coverage.history([spans], windows(7)) },
		};
	});
	const sum = (rows: Record<string, number>[]) => {
		const out: Record<string, number> = {};
		for (const row of rows)
			for (const [key, value] of Object.entries(row))
				out[key] = key.endsWith("_complete") ? Math.min(out[key] ?? 1, value) : (out[key] ?? 0) + value;
		return out;
	};
	const c = sum(parts.map((part) => part.closed));
	const s = sum(parts.map((part) => part.spent));
	const b = sum(parts.map((part) => part.broke));
	// Every repository's history holds a source only when each one's does, as `coverage.history` judges many.
	const history = (key: "day" | "week"): coverage.History =>
		Object.fromEntries(
			coverage.SOURCES.map((source) => [source, parts.every((part) => part.history[key][source])]),
		) as coverage.History;
	const period = (days: Span, key: "day" | "week"): Period => ({
		days,
		merged: c[key] ?? 0,
		mergedBefore: c[`${key}_before`] ?? 0,
		culprits: c[`${key}_culprits`] ?? 0,
		broke: b[key] ?? 0,
		brokeBefore: b[`${key}_before`] ?? 0,
		spend: s[key] ?? 0,
		spendBefore: s[`${key}_before`] ?? 0,
		complete: (s[`${key}_complete`] ?? 1) === 1,
		completeBefore: (s[`${key}_before_complete`] ?? 1) === 1,
		history: history(key),
	});
	return {
		day: period(1, "day"),
		week: period(7, "week"),
	};
}

/** One repository's part of {@link pulse}, read in its object. */
async function pulseOf(
	db: Db,
	repo: fanout.Repository,
	now: number,
): Promise<Record<"closed" | "spent" | "broke", Record<string, number>>> {
	// ?2 now, ?3 a day ago, ?4 two days ago, ?5 a week ago, ?6 two weeks ago.
	const bounds = [now, now - DAY, now - 2 * DAY, now - 7 * DAY, now - 14 * DAY];
	const within = (at: string, from: number, to: number) => `${at} >= ?${from} AND ${at} < ?${to}`;
	const [closed, spent, broke] = await db.batch<Record<string, number>>([
		db
			.prepare(
				// Materialized, so each PR of the last week is judged a culprit once rather than once per span.
				`WITH ${CULPRITS}, m AS MATERIALIZED (
				SELECT c.closed_at, CASE WHEN ${within("c.closed_at", 5, 2)} THEN ${CULPRIT} ELSE 0 END AS culprit
				FROM closed_pulls c WHERE c.merged_at IS NOT NULL AND ${within("c.closed_at", 6, 2)}
			)
			SELECT coalesce(sum(${within("closed_at", 3, 2)}), 0) AS day, coalesce(sum(${within("closed_at", 4, 3)}), 0) AS day_before,
				coalesce(sum(${within("closed_at", 5, 2)}), 0) AS week, coalesce(sum(${within("closed_at", 6, 5)}), 0) AS week_before,
				coalesce(sum(culprit), 0) AS week_culprits,
				coalesce(sum(CASE WHEN ${within("closed_at", 3, 2)} THEN culprit END), 0) AS day_culprits
			FROM m`,
			)
			.bind(null, ...bounds),
		db
			.prepare(
				`SELECT coalesce(sum(CASE WHEN ${within("s.started_at", 3, 2)} THEN s.cost END), 0) AS day,
				coalesce(sum(CASE WHEN ${within("s.started_at", 4, 3)} THEN s.cost END), 0) AS day_before,
				coalesce(sum(CASE WHEN ${within("s.started_at", 5, 2)} THEN s.cost END), 0) AS week,
				coalesce(sum(CASE WHEN ${within("s.started_at", 6, 5)} THEN s.cost END), 0) AS week_before,
				coalesce(min(CASE WHEN ${within("s.started_at", 3, 2)} THEN s.complete END), 1) AS day_complete,
				coalesce(min(CASE WHEN ${within("s.started_at", 4, 3)} THEN s.complete END), 1) AS day_before_complete,
				coalesce(min(CASE WHEN ${within("s.started_at", 5, 2)} THEN s.complete END), 1) AS week_complete,
				coalesce(min(CASE WHEN ${within("s.started_at", 6, 5)} THEN s.complete END), 1) AS week_before_complete
			FROM session_records s WHERE ${within("s.started_at", 6, 2)}`,
			)
			.bind(null, ...bounds),
		// The breakages' own bounds are ?4 and ?5, so the breakages of the last two weeks are counted at ?6 a day ago, ?7 two
		// days ago, and ?8 a week ago.
		db
			.prepare(
				`WITH ${REPOSITORY}, ${CULPRITS}, found AS (${FOUND})
			SELECT coalesce(sum(at >= ?6), 0) AS day, coalesce(sum(at >= ?7 AND at < ?6), 0) AS day_before,
				coalesce(sum(at >= ?8), 0) AS week, coalesce(sum(at < ?8), 0) AS week_before
			FROM found`,
			)
			.bind(null, null, null, bounds[4], now, bounds[1], bounds[2], bounds[3], repo.id, repo.owner, repo.name),
	]);
	return { closed: closed?.results[0] ?? {}, spent: spent?.results[0] ?? {}, broke: broke?.results[0] ?? {} };
}

/** A gated base whose queue is not running, and why. */
export interface BrokenQueue {
	repository: string;
	base: string;
	error: string;
	/** When the queue last wrote its row, epoch ms. */
	at: number;
}

/** A repository whose reads fail, why, and since when. */
export interface FailingRead {
	repository: string;
	/** Why, for a maintainer of the repository; null for anyone else, since a thrown error's text could name anything. */
	error: string | null;
	/** Epoch ms; null for a failure recorded before the index kept when. */
	since: number | null;
}

/** What needs steering, each list empty when it is healthy. */
export interface Anomalies {
	queues: BrokenQueue[];
	reads: FailingRead[];
	/** The low paths whose breakage rose. */
	low: Flagged[];
	/** How many gated queues this app runs without an error. */
	running: number;
	/** How many gated bases another app's queue lands, which this one leaves alone. */
	elsewhere: number;
}

/** Whether nothing needs steering, so the home page leaves the section out. */
export function healthy(a: Anomalies): boolean {
	return a.queues.length + a.reads.length + a.low.length === 0;
}

type GatedQueue = Omit<BrokenQueue, "error"> & { error: string | null; elsewhere: string | null };

/** The gated queues of each repository person `person` maintains, read from its object, by repository, then base. */
async function gatedQueues(env: Env, person: number): Promise<GatedQueue[]> {
	const repos = await fanout.repositories(env, person, Access.maintain);
	const parts = await fanout.latest(env, { name: "queues", person }, repos, async (db, repo) =>
		(await gated(db, repo.id)).map((row) => ({ repository: `${repo.owner}/${repo.name}`, ...row })),
	);
	return parts.flat();
}

/** What needs attention in the repositories the person can read, merge queues only where they maintain. */
export async function anomalies(env: Env, person: number, now: number): Promise<Anomalies> {
	const [queues, { results: reads }, low] = await Promise.all([
		gatedQueues(env, person),
		env.DB.prepare(
			`SELECT r.owner || '/' || r.name AS repository, CASE WHEN ${MAINTAINED} THEN ${FAILURE} END AS error,
					min(coalesce(r.errored_at, r.runs_errored_at), coalesce(r.runs_errored_at, r.errored_at)) AS since
				FROM repositories r WHERE ${VISIBLE} AND ${FAILURE} IS NOT NULL ORDER BY r.owner COLLATE NOCASE, r.name COLLATE NOCASE`,
		)
			.bind(person)
			.all<FailingRead>(),
		flagged(env, person, 7, now),
	]);
	return {
		queues: queues.filter((q): q is GatedQueue & BrokenQueue => q.error !== null),
		running: queues.filter((q) => q.error === null && q.elsewhere === null).length,
		elsewhere: queues.filter((q) => q.error === null && q.elsewhere !== null).length,
		reads,
		low,
	};
}
