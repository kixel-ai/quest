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
	reviewers: string[];
	/** Every classifier session its runs name. */
	classifiers: string[];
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
	classifier: string | null;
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

interface FindingRow {
	number: number;
	harness: string;
	session: string;
	round: number;
	severity: (typeof SEVERITIES)[number];
	/** Null where no outcome is recorded. */
	outcome: Settled | null;
}

/** The `WHERE` clause naming `numbers` of `repository`, refusing a name or number it would have to escape. */
function where(repository: Repository, numbers: readonly number[]): string {
	const name = `${repository.owner}/${repository.repo}`.toLowerCase();
	if (!/^[a-z0-9._-]+\/[a-z0-9._-]+$/.test(name)) throw new Error(`${name} is not a repository name`);
	for (const number of numbers)
		if (!Number.isSafeInteger(number) || number < 1) throw new Error(`${number} is not a PR number`);
	return `repository = '${name}' AND number IN (${numbers.join(", ")})`;
}

/** The SQL reading the runs, rounds, and findings with their outcomes of `numbers`, each oldest first. */
export function postedSql(repository: Repository, numbers: readonly number[]) {
	const at = where(repository, numbers);
	return {
		runs: `SELECT number, run, head, tier, classified, risk_reason AS reason, risk_file AS riskFile,
	classifier_session AS classifier, carried_from IS NOT NULL AS carried
FROM review_runs WHERE ${at} ORDER BY number, ingested_at, run`,
		rounds: `SELECT number, run, harness, session, round, model, effort, seat, score
FROM review_rounds WHERE ${at} ORDER BY number, ingested_at, harness, session, round`,
		findings: `SELECT f.number AS number, f.harness AS harness, f.session AS session, f.round AS round,
	f.severity AS severity, o.outcome AS outcome
FROM (SELECT * FROM review_findings WHERE ${at} AND NOT note) AS f
LEFT JOIN (SELECT * FROM finding_outcomes WHERE ${at}) AS o
	ON o.number = f.number AND o.harness = f.harness AND o.session = f.session AND o.round = f.round
	AND o.finding = f.finding`,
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
		classifier: optional(field("classifier"), "classifier session"),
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
		// The read-only server keeps ClickHouse's default join, which fills a missing outcome with "".
		outcome: field("outcome") === "" ? null : one(SETTLED, field("outcome"), "outcome"),
	}));

const severities = () => ({ high: 0, medium: 0, low: 0 });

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
				for (const finding of found.get(roundId(round)) ?? []) {
					if (round === seat[0]) tally.first[finding.severity]++;
					if (finding.outcome === "superseded") continue;
					tally.findings[finding.severity]++;
					if (finding.outcome === "fixed") tally.fixed++;
					else if (finding.outcome === "refuted") tally.refuted++;
					else if (finding.outcome === "deferred") tally.settled++;
					else {
						tally.open++;
						if (round === last) open[finding.severity]++;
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
				session: latest.classifier,
				head: latest.head,
				overridden: null,
				riskFile: latest.riskFile ?? "none",
			},
			reviewers: [...new Set(posted.map((round) => round.session))],
			classifiers: [...new Set(own.flatMap((run) => (run.classifier === null ? [] : [run.classifier])))],
		});
	}
	return result;
}

/**
 * The posted reviews of `numbers` of `repository`, failing when this host holds no query token, so a report never
 * silently leaves posted reviews out.
 */
export async function readPostedReviews(
	repository: Repository,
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
