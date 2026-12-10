// The local reviews `quest review` posted to Kixel Quest, read from ClickHouse through `/api/query` and summed per seat
// the way a PR body's `## Review` record summed them before runs were posted.

import {
	type RecordedRisk,
	type Repository,
	SEATS,
	SETTLED,
	type SeatRole,
	type Settled,
	TIERS,
	type Tier,
} from "@kixel-ai/quest-core/core";
import { type QueryDependencies, query } from "./query";
import { HARNESSES, type ReviewSummary } from "./review-record";
import { SEVERITIES } from "./review";

/** What Kixel Quest holds of one PR's posted reviews. */
export interface PostedReview {
	/** Each seat's latest round and its tally over every round posted on the PR, as {@link parseReview} reads a body. */
	review: ReviewSummary[];
	/** The latest run's risk. */
	risk: RecordedRisk;
	/** Every reviewing session the PR's rounds name. */
	reviewers: PostedSession[];
	/** Every classifier session its runs name. */
	classifiers: PostedSession[];
}

/** A session a posted run names, by its harness's ID for the CLI and its own ID. */
export interface PostedSession {
	harness: string;
	session: string;
}

/** The posted reviews of the PRs that have any, by PR number. */
export type PostedReviews = Map<number, PostedReview>;

interface RunRow {
	number: number;
	run: string;
	head: string;
	tier: Tier;
	classified: Tier;
	reason: string;
	riskFile: string | null;
	classifier: PostedSession | null;
	carried: boolean;
}

interface RoundRow {
	number: number;
	run: string;
	harness: string;
	session: string;
	round: number;
	model: string;
	effort: string;
	seat: SeatRole;
	score: number | null;
}

/** How many findings of one severity a round raised that share an effective outcome. */
interface FindingRow {
	number: number;
	harness: string;
	session: string;
	round: number;
	severity: (typeof SEVERITIES)[number];
	/** Null while open. */
	outcome: Settled | null;
	count: number;
}

/** A repository as Kixel Quest keys its posted reviews: its GitHub ID, and its name now for rows no evidence resolves. */
export interface PostedRepository extends Repository {
	id: number;
}

/**
 * The `WHERE` clause naming `numbers` of `repository` by the GitHub ID each row resolves to, so rows posted under a
 * former name read back, or by its current name where no evidence resolved one; refuses a name, ID or number it would
 * have to escape.
 */
function where(repository: PostedRepository, numbers: readonly number[]): string {
	const name = `${repository.owner}/${repository.repo}`.toLowerCase();
	if (!/^[a-z0-9._-]+\/[a-z0-9._-]+$/.test(name)) throw new Error(`${name} is not a repository name`);
	if (!Number.isSafeInteger(repository.id) || repository.id < 1)
		throw new Error(`${repository.id} is not a repository ID`);
	for (const number of numbers)
		if (!Number.isSafeInteger(number) || number < 1) throw new Error(`${number} is not a PR number`);
	return `(id = ${repository.id} OR unresolved = '${name}') AND number IN (${numbers.join(", ")})`;
}

/**
 * The SQL reading the runs and rounds of `numbers`, each oldest first, and their findings counted by round, severity,
 * and effective outcome, which `v_finding_outcomes` resolves from verdicts and supersessions alike. Each view keeps one
 * copy of a run, round or finding reposted under a renamed repository's new name.
 */
export function postedSql(repository: PostedRepository, numbers: readonly number[]) {
	const at = where(repository, numbers);
	return {
		runs: `SELECT number, run, head, tier, classified, risk_reason AS reason, risk_file AS riskFile,
	classifier_harness AS classifierHarness, classifier_session AS classifier, carried_from IS NOT NULL AS carried
FROM v_review_runs WHERE ${at} ORDER BY number, ingested_at, run`,
		rounds: `SELECT number, run, harness, session, round, model, effort, seat, score
FROM v_review_rounds WHERE ${at} ORDER BY number, ingested_at, harness, session, round`,
		findings: `SELECT number, harness, session, round, severity, outcome, toUInt32(count()) AS count
FROM v_finding_outcomes WHERE ${at} GROUP BY number, harness, session, round, severity, outcome`,
	};
}

/** One JSON object per line of `text`, read field by field. */
function rows<T>(text: string, read: (field: (name: string) => unknown) => T): T[] {
	return text
		.split("\n")
		.filter((line) => line.trim() !== "")
		.map((line) => {
			const row = JSON.parse(line) as Record<string, unknown>;
			return read((name) => {
				if (!(name in row)) throw new Error(`a posted review row has no ${name}`);
				return row[name];
			});
		});
}

const text = (value: unknown, what: string): string => {
	if (typeof value !== "string") throw new Error(`a posted review row's ${what} is not a string`);
	return value;
};
const optional = (value: unknown, what: string): string | null => (value === null ? null : text(value, what));
const count = (value: unknown, what: string): number => {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
		throw new Error(`a posted review row's ${what} is not a count`);
	return value;
};
const one = <T extends string>(choices: readonly T[], value: unknown, what: string): T => {
	if (!(choices as readonly unknown[]).includes(value))
		throw new Error(`a posted review row's ${what} is ${JSON.stringify(value)}`);
	return value as T;
};

/** The rows of {@link postedSql}'s runs. */
export const parseRuns = (json: string): RunRow[] =>
	rows(json, (field) => ({
		number: count(field("number"), "number"),
		run: text(field("run"), "run"),
		head: text(field("head"), "head"),
		tier: one(TIERS, field("tier"), "tier"),
		classified: one(TIERS, field("classified"), "classified tier"),
		reason: text(field("reason"), "risk reason"),
		riskFile: optional(field("riskFile"), "risk file"),
		classifier: (() => {
			const session = optional(field("classifier"), "classifier session");
			const harness = optional(field("classifierHarness"), "classifier harness");
			if ((session === null) !== (harness === null))
				throw new Error("a posted review row names a classifier session without its harness");
			return session === null ? null : { harness: harness!, session };
		})(),
		carried: field("carried") === true || field("carried") === 1,
	}));

/** The rows of {@link postedSql}'s rounds. */
export const parseRounds = (json: string): RoundRow[] =>
	rows(json, (field) => ({
		number: count(field("number"), "number"),
		run: text(field("run"), "run"),
		harness: text(field("harness"), "harness"),
		session: text(field("session"), "session"),
		round: count(field("round"), "round"),
		model: text(field("model"), "model"),
		effort: text(field("effort"), "effort"),
		seat: one(SEATS, field("seat"), "seat"),
		score: field("score") === null ? null : count(field("score"), "score"),
	}));

/** The rows of {@link postedSql}'s findings. */
export const parseFindings = (json: string): FindingRow[] =>
	rows(json, (field) => ({
		number: count(field("number"), "number"),
		harness: text(field("harness"), "harness"),
		session: text(field("session"), "session"),
		round: count(field("round"), "round"),
		severity: one(SEVERITIES, field("severity"), "severity"),
		// `v_finding_outcomes` names an open finding's outcome "".
		outcome: field("outcome") === "" ? null : one(SETTLED, field("outcome"), "outcome"),
		count: count(field("count"), "count"),
	}));

const severities = () => ({ high: 0, medium: 0, low: 0 });

/** Each session once, first named first. */
const distinct = (sessions: readonly PostedSession[]): PostedSession[] => [
	...new Map(
		sessions.map(({ harness, session }) => [JSON.stringify([harness, session]), { harness, session }]),
	).values(),
];

/**
 * Each PR's posted reviews from its rows. A seat is a harness in one seat role, whose latest round names its model,
 * effort, and score, its round and score null when the PR's latest reviewed run left it out. Its tally counts every
 * round it posted on the PR and each finding once, leaving out copies a later round or session superseded: fixed,
 * refuted, deferred by the maintainer's acceptance as settled, and open while no outcome is recorded, merged or not.
 */
export function postedReviews(runs: RunRow[], rounds: RoundRow[], findings: FindingRow[]): PostedReviews {
	const roundId = (each: { number: number; harness: string; session: string; round: number }) =>
		JSON.stringify([each.number, each.harness, each.session, each.round]);
	const found = new Map<string, FindingRow[]>();
	for (const finding of findings) {
		const id = roundId(finding);
		found.set(id, [...(found.get(id) ?? []), finding]);
	}
	const result: PostedReviews = new Map();
	for (const number of new Set(runs.map((run) => run.number))) {
		const own = runs.filter((run) => run.number === number);
		const latest = own.at(-1)!;
		const reviewed = own.filter((run) => !run.carried).at(-1);
		const posted = rounds.filter((round) => round.number === number);
		const seats = new Map<string, RoundRow[]>();
		for (const round of posted) {
			const id = JSON.stringify([round.harness, round.seat]);
			seats.set(id, [...(seats.get(id) ?? []), round]);
		}
		const review = [...seats.values()].map((seat): ReviewSummary => {
			const last = seat.at(-1)!;
			const inLatest = reviewed !== undefined && last.run === reviewed.run;
			const tally = {
				rounds: seat.length,
				first: severities(),
				findings: severities(),
				fixed: 0,
				refuted: 0,
				settled: 0,
				open: 0,
			};
			const open = severities();
			for (const round of seat)
				for (const { severity, outcome, count } of found.get(roundId(round)) ?? []) {
					if (round === seat[0]) tally.first[severity] += count;
					if (outcome === "superseded") continue;
					tally.findings[severity] += count;
					if (outcome === "fixed") tally.fixed += count;
					else if (outcome === "refuted") tally.refuted += count;
					else if (outcome === "deferred") tally.settled += count;
					else {
						tally.open += count;
						if (round === last) open[severity] += count;
					}
				}
			return {
				harness: HARNESSES[last.harness as keyof typeof HARNESSES] ?? last.harness,
				model: last.model,
				effort: last.effort,
				seat: last.seat,
				sessions: [...new Set(seat.map((round) => round.session))],
				round: inLatest ? last.round : null,
				score: inLatest ? last.score : null,
				tally,
				open,
			};
		});
		result.set(number, {
			review,
			risk: {
				tier: latest.tier,
				reason: latest.reason,
				classified: latest.classified,
				by: latest.classifier === null ? "paths" : "model",
				session: latest.classifier?.session ?? null,
				head: latest.head,
				// A posted run names only the tier after any override, so a change from the classifier's has no known source.
				overridden: null,
				riskFile: latest.riskFile ?? "none",
			},
			reviewers: distinct(posted),
			classifiers: distinct(own.flatMap((run) => (run.classifier === null ? [] : [run.classifier]))),
		});
	}
	return result;
}

/**
 * The posted reviews of `numbers` of `repository`, failing when this host holds no query token, so a report never
 * silently leaves posted reviews out.
 */
export async function readPostedReviews(
	repository: PostedRepository,
	numbers: readonly number[],
	deps: QueryDependencies,
): Promise<PostedReviews> {
	if (numbers.length === 0) return new Map();
	const sql = postedSql(
		repository,
		[...new Set(numbers)].sort((a, b) => a - b),
	);
	const [runs, rounds, findings] = await Promise.all([
		query(sql.runs, "json", deps),
		query(sql.rounds, "json", deps),
		query(sql.findings, "json", deps),
	]);
	return postedReviews(parseRuns(runs), parseRounds(rounds), parseFindings(findings));
}
