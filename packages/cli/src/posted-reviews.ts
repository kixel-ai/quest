// The local reviews `quest review` posted to Kixel Quest, read from ClickHouse through `/api/query` and summed per seat
// the way a PR body's `## Review` record summed them before runs were posted.

import {
	type RecordedRisk,
	type Repository,
	SEATS,
	SETTLED,
	SIZES,
	type SeatRole,
	type Settled,
	type Size,
	TIERS,
	type Tier,
	storedSize,
} from "@kixel-ai/quest-core/core";
import { canonicalModel } from "./models-record";
import { type QueryDependencies, query } from "./query";
import { type Counts, HARNESSES, type ReviewSummary } from "./review-record";
import { SEVERITIES } from "./review";

/** What Kixel Quest holds of one PR's posted reviews. */
export interface PostedReview {
	/** Each seat's latest round and its tally over every round posted on the PR, as {@link parseReview} reads a body. */
	review: ReviewSummary[];
	/** Each seat's rounds split by the level that seated them and the model and effort that ran them. */
	cells: ReviewCell[];
	/** The latest run's risk, null when it set no tier. */
	risk: RecordedRisk | null;
	/** Every reviewing session the PR's rounds name. */
	reviewers: PostedSession[];
	/** Every classifier session its runs name. */
	classifiers: PostedSession[];
}

/**
 * One seat's rounds on a PR at one level by one model and effort, as `quest usage` calibrates the review ladder by
 * them; a PR body's record gives its seats with no level and no unique findings.
 */
export interface ReviewCell {
	/** Null where the run named none, as one an older release posted or a PR body records. */
	level: Size | null;
	/** The reviewer's harness as a body's record names it, such as `Codex`. */
	harness: string;
	model: string;
	effort: string;
	seat: SeatRole;
	sessions: string[];
	/** Its findings over its rounds, `first` null unless it holds its seat's first round; null on a body without tallies. */
	tally: Counts | null;
	/**
	 * Its findings on a head another seat also reviewed that a later round fixed and that no other seat on the PR
	 * raised, by the same file within {@link SAME_LINES} lines; null when no other seat reviewed any of its heads.
	 */
	unique: number | null;
}

/** How far apart two seats' findings on one file may start and still count as the same finding. */
export const SAME_LINES = 3;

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
	/** Null on a run an older release posted. */
	level: Size | null;
	/** Null, as is `classified`, on a run that set no tier. */
	tier: Tier | null;
	classified: Tier | null;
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

/** One finding a round raised, with its effective outcome and where it starts. */
interface FindingRow {
	number: number;
	harness: string;
	session: string;
	round: number;
	severity: (typeof SEVERITIES)[number];
	/** Null while open. */
	outcome: Settled | null;
	path: string;
	/** Null where the finding names no line. */
	line: number | null;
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
 * The SQL reading the runs and rounds of `numbers`, each oldest first, and their findings with the effective outcome
 * `v_finding_outcomes` resolves from verdicts and supersessions alike, and the file and line each starts at. Each view
 * keeps one copy of a run, round or finding reposted under a renamed repository's new name.
 */
export function postedSql(repository: PostedRepository, numbers: readonly number[]) {
	const at = where(repository, numbers);
	return {
		runs: `SELECT number, run, head, level, tier, classified, risk_reason AS reason, risk_file AS riskFile,
	classifier_harness AS classifierHarness, classifier_session AS classifier, carried_from IS NOT NULL AS carried
FROM v_review_runs WHERE ${at} ORDER BY number, ingested_at, run`,
		rounds: `SELECT number, run, harness, session, round, model, effort, seat, score
FROM v_review_rounds WHERE ${at} ORDER BY number, ingested_at, harness, session, round`,
		findings: `SELECT number, harness, session, round, severity, outcome, path, line_start AS line
FROM v_finding_outcomes WHERE ${at}`,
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
		level: field("level") === null ? null : one(SIZES, storedSize(field("level")), "level"),
		tier: field("tier") === "" ? null : one(TIERS, field("tier"), "tier"),
		classified: field("classified") === "" ? null : one(TIERS, field("classified"), "classified tier"),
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
		path: text(field("path"), "path"),
		line: field("line") === null ? null : count(field("line"), "line"),
	}));

const severities = () => ({ high: 0, medium: 0, low: 0 });

/** Each session once, first named first. */
const distinct = (sessions: readonly PostedSession[]): PostedSession[] => [
	...new Map(
		sessions.map(({ harness, session }) => [JSON.stringify([harness, session]), { harness, session }]),
	).values(),
];

type Round = {
	number: number;
	harness: string;
	session: string;
	round: number;
};
const roundId = (each: Round) => JSON.stringify([each.number, each.harness, each.session, each.round]);
/** A seat: a harness in one seat role. */
const seatId = (each: { harness: string; seat: SeatRole }) => JSON.stringify([each.harness, each.seat]);

/** Group `items` by `id`, in the order each group first appears. */
function grouped<T>(items: readonly T[], id: (item: T) => string): T[][] {
	const groups = new Map<string, T[]>();
	for (const item of items) {
		const key = id(item);
		groups.set(key, [...(groups.get(key) ?? []), item]);
	}
	return [...groups.values()];
}

/**
 * The tally of `rounds`, counting each finding once and leaving out copies a later round or session superseded:
 * fixed, refuted, deferred by the maintainer's acceptance as settled, and open while no outcome is recorded. Its first
 * round's findings are `first`'s, superseded ones included, and null when `first` is not among `rounds`; the findings
 * the last round left open are `open`.
 */
function tallyOf(rounds: RoundRow[], first: RoundRow, found: Map<string, FindingRow[]>) {
	const last = rounds.at(-1)!;
	const holdsFirst = rounds.includes(first);
	const tally: Counts = {
		rounds: rounds.length,
		first: holdsFirst ? severities() : null,
		findings: severities(),
		fixed: 0,
		refuted: 0,
		settled: 0,
		open: 0,
	};
	const open = severities();
	for (const round of rounds)
		for (const { severity, outcome } of found.get(roundId(round)) ?? []) {
			if (round === first) tally.first![severity]++;
			if (outcome === "superseded") continue;
			tally.findings[severity]++;
			if (outcome === "fixed") tally.fixed++;
			else if (outcome === "refuted") tally.refuted++;
			else if (outcome === "deferred") tally.settled++;
			else {
				tally.open++;
				if (round === last) open[severity]++;
			}
		}
	return { tally, open };
}

/**
 * Each PR's posted reviews from its rows. A seat is a harness in one seat role, whose latest round names its model,
 * effort, and score, its round and score null when the PR's latest reviewed run left it out. Its tally counts every
 * round it posted on the PR, as {@link tallyOf} does, merged or not. Its cells split those rounds by the level of the
 * run that seated them and the model and effort that ran them.
 */
export function postedReviews(runs: RunRow[], rounds: RoundRow[], findings: FindingRow[]): PostedReviews {
	const found = new Map(grouped(findings, roundId).map((each) => [roundId(each[0]!), each]));
	const result: PostedReviews = new Map();
	for (const number of new Set(runs.map((run) => run.number))) {
		const own = runs.filter((run) => run.number === number);
		const byId = new Map(own.map((run) => [run.run, run]));
		const latest = own.at(-1)!;
		const reviewed = own.filter((run) => !run.carried).at(-1);
		const posted = rounds.filter((round) => round.number === number);
		const runOf = (round: RoundRow) => {
			const run = byId.get(round.run);
			if (run === undefined) throw new Error(`posted round ${round.session} on PR ${number} names no posted run`);
			return run;
		};
		const seats = grouped(posted, seatId);
		const harness = (id: string) => HARNESSES[id as keyof typeof HARNESSES] ?? id;
		const review = seats.map((seat): ReviewSummary => {
			const last = seat.at(-1)!;
			const inLatest = reviewed !== undefined && last.run === reviewed.run;
			return {
				harness: harness(last.harness),
				model: last.model,
				effort: last.effort,
				seat: last.seat,
				sessions: [...new Set(seat.map((round) => round.session))],
				round: inLatest ? last.round : null,
				score: inLatest ? last.score : null,
				...tallyOf(seat, seat[0]!, found),
			};
		});
		// The seats that reviewed each head, so a finding is compared only where another seat looked at the same code.
		const seatsOn = new Map<string, Set<string>>();
		for (const round of posted) {
			const { head } = runOf(round);
			seatsOn.set(head, (seatsOn.get(head) ?? new Set()).add(seatId(round)));
		}
		const shared = (round: RoundRow) => seatsOn.get(runOf(round).head)!.size > 1;
		const raised = posted.flatMap((round) =>
			(found.get(roundId(round)) ?? []).map((finding) => ({
				seat: seatId(round),
				finding,
			})),
		);
		const unique = (round: RoundRow, finding: FindingRow) =>
			finding.outcome === "fixed" &&
			!raised.some(
				(other) =>
					other.seat !== seatId(round) &&
					other.finding.path === finding.path &&
					(other.finding.line === null ||
						finding.line === null ||
						Math.abs(other.finding.line - finding.line) <= SAME_LINES),
			);
		const cells = seats.flatMap((seat) =>
			grouped(seat, (round) =>
				JSON.stringify([runOf(round).level, canonicalModel(round.model), round.effort]),
			).map((cell): ReviewCell => {
				const multi = cell.filter(shared);
				return {
					level: runOf(cell[0]!).level,
					harness: harness(cell[0]!.harness),
					model: canonicalModel(cell[0]!.model),
					effort: cell[0]!.effort,
					seat: cell[0]!.seat,
					sessions: [...new Set(cell.map((round) => round.session))],
					tally: tallyOf(cell, seat[0]!, found).tally,
					unique:
						multi.length === 0
							? null
							: multi.flatMap((round) =>
									(found.get(roundId(round)) ?? []).filter((each) => unique(round, each)),
								).length,
				};
			}),
		);
		result.set(number, {
			review,
			cells,
			risk:
				latest.tier === null || latest.classified === null
					? null
					: {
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
	// Ingest stores a run before its rounds, so runs read after the rounds hold every run those rounds name.
	const [rounds, findings] = await Promise.all([query(sql.rounds, "json", deps), query(sql.findings, "json", deps)]);
	const runs = await query(sql.runs, "json", deps);
	return postedReviews(parseRuns(runs), parseRounds(rounds), parseFindings(findings));
}
