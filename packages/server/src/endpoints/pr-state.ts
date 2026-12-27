// `POST /ingest/pr-state`, which stores nothing, and the ClickHouse reads behind it and `GET /ingest/review-decisions`.
// The asker must be able to push to every repository first; each read then answers only for the repository IDs its refs
// name.

import { storedSize } from "@kixel-ai/quest-core/doc";
import type { AskFirst, ReviewDecision } from "@kixel-ai/quest-core/reviews";
import { json } from "@kixel-ai/quest-protocol/http";
import {
	type HeldPullRef,
	type HoldState,
	PR_STATE,
	PR_STATE_REFS,
	type PrStateRequest,
	type PrStateResponse,
	type PullProgress,
	type PullRef,
	type PullWriterState,
	parsePrStateRequest,
	type ReviewAttempt,
	type ReviewedFinding,
	type ReviewedSeat,
	type ReviewReplay,
} from "@kixel-ai/quest-protocol/pr-state";
import { type IngestConfig, refuse, repositories, writerAccess } from "../admission";
import type { Poster } from "../endpoint";
import { type Connection, rows } from "../shared/clickhouse";
import { pool } from "../shared/limits";

export const { path } = PR_STATE;
export const admission = "push-access" as const;
export const rateLimit = "github" as const;

export const parse = (body: unknown) => parsePrStateRequest(body);

/** Run `query`, which reads `refs` as the table `name`, sent beside it so a full batch stays out of the URL. */
function read<T>(db: Connection, query: string, name: string, structure: string, refs: object[]): Promise<T[]> {
	const form = new FormData();
	form.set(name, new Blob([refs.map((ref) => JSON.stringify(ref)).join("\n")]), `${name}.json`);
	return rows<T>(db, form, {
		query,
		[`${name}_format`]: "JSONEachRow",
		[`${name}_structure`]: structure,
		output_format_json_quote_64bit_integers: "0",
	});
}

/** A ref's PR as a query returns it. */
interface PullRow {
	repository_id: number;
	number: number;
}

const pullKey = ({ repository_id, number }: PullRow) => `${repository_id}#${number}`;
const refKey = ({ repositoryId, number }: PullRef) => `${repositoryId}#${number}`;

function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
	const groups = new Map<string, T[]>();
	for (const item of items) {
		const group = groups.get(key(item));
		if (group) group.push(item);
		else groups.set(key(item), [item]);
	}
	return groups;
}

/** Whether each hold's newest recorded session ended, proven only to `person`, whose token posted it. */
async function holdStates(db: Connection, refs: HeldPullRef[], person: string): Promise<HoldState[]> {
	if (refs.length === 0) return [];
	type Row = PullRow & {
		key: string;
		harness: string;
		session: string;
		person: string;
		host: string;
		gone: string | null;
	};
	const found = await read<Row>(
		db,
		`SELECT repository_id, number, key, harness, session, person, host,
			formatDateTime(gone_at, '%Y-%m-%dT%H:%i:%SZ', 'UTC') AS gone
		FROM v_hold_owners WHERE (repository_id, number, key) IN (SELECT repository_id, number, key FROM refs)`,
		"refs",
		"repository_id UInt64, number UInt32, key String",
		refs.map(({ repositoryId, number, key }) => ({ repository_id: repositoryId, number, key })),
	);
	const owners = new Map(found.map((row) => [`${pullKey(row)}#${row.key}`, row]));
	return refs.map((ref) => {
		const row = owners.get(`${refKey(ref)}#${ref.key}`);
		if (row === undefined) return { state: "unrecorded" };
		const owner = { harness: row.harness, session: row.session, person: row.person, host: row.host };
		if (row.gone === null) return { state: "unknown", owner };
		if (row.person.toLowerCase() !== person.toLowerCase()) return { state: "foreign", owner };
		return { state: "ended", owner, goneAt: row.gone };
	});
}

/**
 * The refs a view's rows match by the repository ID they resolve to (`id`), so rows under a former name count, or by
 * the repository's current name where none resolved (`unresolved`).
 */
const RESOLVED = "id UInt64, unresolved String, number UInt32, repository_id UInt64";
const resolved = (pulls: PullRef[], names: ReadonlyMap<number, string>) =>
	pulls.flatMap(({ repositoryId, number }) => [
		{ id: repositoryId, unresolved: "", number, repository_id: repositoryId },
		{ id: 0, unresolved: names.get(repositoryId)!, number, repository_id: repositoryId },
	]);

/** Each PR's writing spend by model, each session's split equally over its PRs, and its earliest armed session's arm. */
async function writerStates(
	db: Connection,
	pulls: PullRef[],
	names: ReadonlyMap<number, string>,
): Promise<Map<string, PullWriterState>> {
	type Row = PullRow & { arm: PullWriterState["arm"] | ""; cohort: string | null; model: string | null; cost: number };
	const found = await read<Row>(
		db,
		`SELECT r.repository_id AS repository_id, r.number AS number, w.arm AS arm, w.cohort AS cohort, w.model AS model,
			w.cost / w.shares AS cost
		FROM (
			SELECT id, unresolved, harness, session, start, arm, cohort, model, cost, length(pulls) AS shares,
				arrayJoin(arrayDistinct(pulls)) AS number
			FROM v_writer_spend
		) AS w
		INNER JOIN refs AS r ON (r.id, r.unresolved, r.number) = (w.id, w.unresolved, w.number)
		ORDER BY w.start, w.session, w.harness`,
		"refs",
		RESOLVED,
		resolved(pulls, names),
	);
	return new Map(
		[...groupBy(found, pullKey)].map(([key, spent]) => {
			const cost = new Map<string, number>();
			for (const { model, cost: spend } of spent) if (model) cost.set(model, (cost.get(model) ?? 0) + spend);
			// Rows come oldest first, so the first armed one enrolled the PR.
			const armed = spent.find(({ arm }) => arm);
			return [
				key,
				{
					models: [...cost].map(([model, cost]) => ({ model, cost })).sort((a, b) => b.cost - a.cost),
					arm: armed?.arm || null,
					cohort: armed?.cohort || null,
				},
			];
		}),
	);
}

/** A reviewing turn on a PR, as the finding tables key it. */
type TurnRow = PullRow & { harness: string; session: string; round: number };
const turnId = ({ harness, session, round }: Pick<TurnRow, "harness" | "session" | "round">) =>
	`${harness}:${session}:${round}`;

/** A verified run, with the seats that gated it. */
type RunRow = PullRow & {
	level: string | null;
	outcome: string;
	head: string;
	base_ref: string;
	base_sha: string;
	/** Null when GitHub recorded no review status to order the run by. */
	review_order: number | null;
	author_access: string | null;
	diff_digest: string | null;
	rules_digest: string | null;
	decisions: string;
	ask_first: AskFirst[];
	disputes: string;
	seats: {
		seat: ReviewedSeat["seat"];
		harness: string;
		session: string;
		round: number;
		score: number | null;
		open_findings: number[];
		open_high_findings: number[];
	}[];
};

/** What telemetry says of a finding: its text, and how it settled. */
type FindingRow = TurnRow & { finding: number };
type ToldRow = FindingRow & Pick<ReviewedFinding, "severity" | "line" | "title" | "body"> & { path: string };
type SettledRow = FindingRow & {
	outcome: ReviewedFinding["outcome"];
	reason: string;
	carried_round: string | null;
	carried_finding: number | null;
};

/**
 * The rows of `source`, a finding table, on the external table `turns`, taking `columns` of it as `f`. Those tables hold
 * the name a post used, so a row counts only for the repository its round was posted for or, where no round holds an ID,
 * one that has held the name. Otherwise a turn claimed in one repository would read another's findings. Rows from before
 * every post was checked count only where proven a writer's.
 */
const onTurns = (source: string, id: string, columns: string) => `
	SELECT t.repository_id AS repository_id, f.number AS number, f.harness AS harness, f.session AS session,
		f.round AS round, f.finding AS finding, f.ingested_at AS ingested_at, ${columns}
	FROM (
		SELECT *, ${id} AS own FROM ${source} FINAL
		WHERE push_verified AND (number, harness, session, round) IN (SELECT number, harness, session, round FROM turns)
	) AS f
	INNER JOIN turns AS t ON (t.number, t.harness, t.session, t.round) = (f.number, f.harness, f.session, f.round)
	LEFT JOIN (
		SELECT repository, repository_id, number, harness, session, round FROM review_rounds FINAL
		WHERE (number, harness, session, round) IN (SELECT number, harness, session, round FROM turns)
	) AS p ON (p.repository, p.number, p.harness, p.session, p.round)
		= (f.repository, f.number, f.harness, f.session, f.round)
	WHERE if(p.repository_id != 0, p.repository_id, f.own) = t.repository_id
		OR (p.repository_id = 0 AND f.own = 0
			AND (f.repository, t.repository_id) IN (SELECT name, repository_id FROM repository_names))`;

const TOLD = `SELECT * EXCEPT ingested_at FROM (${onTurns(
	"review_findings",
	"0",
	"f.note AS note, f.severity AS severity, f.path AS path, f.line_start AS line, f.title AS title, ifNull(f.body, '') AS body",
)}) WHERE NOT note
	ORDER BY ingested_at DESC LIMIT 1 BY repository_id, number, harness, session, round, finding`;

// A ruling outranks a supersession, whichever came last.
const SETTLED = `SELECT * EXCEPT ingested_at FROM (${onTurns(
	"finding_outcomes",
	"repository_id",
	"toString(f.outcome) AS outcome, f.reason AS reason, CAST(NULL, 'Nullable(String)') AS carried_round, CAST(NULL, 'Nullable(UInt16)') AS carried_finding",
)} UNION ALL ${onTurns(
	"finding_supersessions",
	"0",
	"'superseded' AS outcome, f.reason AS reason, f.carried_round AS carried_round, f.carried_finding AS carried_finding",
)})
	ORDER BY outcome = 'superseded', ingested_at DESC
	LIMIT 1 BY repository_id, number, harness, session, round, finding`;

const findingKey = (row: FindingRow) => `${pullKey(row)}#${turnId(row)}`;

/** Only verified runs supply gating facts, and only verified writers the findings' text and outcomes. */
async function progressStates(
	db: Connection,
	pulls: PullRef[],
	names: ReadonlyMap<number, string>,
): Promise<Map<string, PullProgress>> {
	const [runs, skipped] = await Promise.all([
		read<RunRow>(
			db,
			`SELECT repository_id, number, level, outcome, disputes, seats, head, base_ref, base_sha, review_order,
				author_access, diff_digest, rules_digest, decisions, ask_first
			FROM verified_review_runs FINAL
			WHERE (repository_id, number) IN (SELECT repository_id, number FROM refs)
			AND carried_from IS NULL AND notEmpty(seats)
			ORDER BY review_order, ingested_at, head, run, outcome, base_sha, review_status`,
			"refs",
			"repository_id UInt64, number UInt32",
			pulls.map(({ repositoryId, number }) => ({ repository_id: repositoryId, number })),
		),
		read<PullRow>(
			db,
			`SELECT DISTINCT r.repository_id AS repository_id, r.number AS number FROM v_review_runs AS v
			INNER JOIN refs AS r ON (r.id, r.unresolved, r.number) = (v.id, v.unresolved, v.number)
			WHERE v.push_verified IS NULL`,
			"refs",
			RESOLVED,
			resolved(pulls, names),
		),
	]);
	const turns = new Map(
		runs.flatMap(({ repository_id, number, seats }) =>
			seats.map(({ harness, session, round }) => {
				const turn = { repository_id, number, harness, session, round };
				return [`${pullKey(turn)}#${turnId(turn)}`, turn] as const;
			}),
		),
	);
	const structure = "repository_id UInt64, number UInt32, harness String, session String, round UInt16";
	const [told, settled] =
		turns.size === 0
			? [[], []]
			: await Promise.all([
					read<ToldRow>(db, TOLD, "turns", structure, [...turns.values()]),
					read<SettledRow>(db, SETTLED, "turns", structure, [...turns.values()]),
				]);
	const texts = groupBy(told, findingKey);
	const outcomes = groupBy(settled, findingKey);
	const progress = new Map<string, PullProgress>();
	const of = (row: PullRow) => {
		const known = progress.get(pullKey(row)) ?? { attempts: [], skipped: false, replay: null };
		progress.set(pullKey(row), known);
		return known;
	};
	for (const row of skipped) of(row).skipped = true;
	for (const run of runs) {
		const known = of(run);
		known.attempts.push(attempt(run, texts, outcomes));
		// Runs come oldest first, so findings left open void every pass before them. A maintainer's acceptance has no
		// order and sorts last, so it voids them all: nothing proves a pass came after it.
		if (run.outcome === "findings open" || run.seats.some((seat) => seat.open_findings.length > 0)) known.replay = null;
		else known.replay = replayOf(run) ?? known.replay;
	}
	return progress;
}

/**
 * A run with no open findings as a later identical diff can replay it, or null: only a pass on a writer's PR, since a
 * contributor's every head needs its own security pass, and only one with an order, since one without sorts last
 * whatever ran after it.
 */
function replayOf(run: RunRow): ReviewReplay | null {
	const { diff_digest: diffDigest, rules_digest: rulesDigest } = run;
	if (run.outcome !== "passed" || run.author_access !== "write" || run.review_order === null) return null;
	if (diffDigest === null || rulesDigest === null || run.level === null) return null;
	return {
		head: run.head,
		mergeBase: run.base_sha,
		baseRef: run.base_ref,
		level: storedSize(run.level) as ReviewReplay["level"],
		diffDigest,
		rulesDigest,
		decisions: JSON.parse(run.decisions),
		askFirst: run.ask_first,
	};
}

function attempt(
	run: RunRow,
	texts: ReadonlyMap<string, ToldRow[]>,
	outcomes: ReadonlyMap<string, SettledRow[]>,
): ReviewAttempt {
	const held = run.outcome === "findings open";
	const disputes = JSON.parse(run.disputes) as {
		roundId: string;
		finding: number;
		ruling: { irreversible: boolean; closed?: boolean } | null;
	}[];
	let handBack = false;
	// `pick`, `second` and `third` sort in panel order.
	const seats = run.seats
		.sort((a, b) => (a.seat < b.seat ? -1 : 1))
		.map((seat): ReviewedSeat => {
			const id = turnId(seat);
			const open = new Set(seat.open_findings);
			for (const { roundId, finding, ruling } of disputes) {
				if (roundId !== id || !ruling || !seat.open_findings.includes(finding)) continue;
				if (ruling.closed === true) open.delete(finding);
				else if (held && (ruling.irreversible || seat.open_high_findings.includes(finding))) handBack = true;
			}
			const key = `${pullKey(run)}#${id}`;
			const text = new Map(texts.get(key)?.map((row) => [row.finding, row]));
			const settled = new Map(outcomes.get(key)?.map((row) => [row.finding, row]));
			const findings = [...new Set([...seat.open_findings, ...text.keys()])]
				.sort((a, b) => a - b)
				.map((finding): ReviewedFinding => {
					const said = text.get(finding);
					const now = settled.get(finding);
					return {
						turn: id,
						finding,
						severity: said?.severity ?? "medium",
						file: said?.path ?? "",
						line: said?.line ?? null,
						title: said?.title ?? "",
						body: said?.body ?? "",
						open: open.has(finding),
						outcome: now?.outcome ?? null,
						reason: now?.reason ?? null,
						carriedTo: now?.carried_round ? `${now.carried_round}#${now.carried_finding}` : null,
					};
				});
			return { id, seat: seat.seat, score: seat.score, open: held && open.size > 0, findings };
		});
	return {
		level: storedSize(run.level) as ReviewAttempt["level"],
		seats,
		// A redesign can hold the run even after every finding was dismissed.
		handBack: handBack || (held && !seats.some((seat) => seat.open)),
		ordered: run.review_order !== null,
	};
}

/** A PR whose flagged decisions to recover, with review statuses to find on any of the repository's PRs. */
export interface DecisionLookupRef extends PullRef {
	/** The statuses' GitHub node IDs. */
	statuses: string[];
}

/** The decisions a verified review recorded with one status. */
interface RecordedDecisions {
	number: number;
	head: string;
	status: string;
	/** Null when the run settled without recording a list. */
	decisions: ReviewDecision[] | null;
	/** Earlier statuses whose lists this one carries forward. */
	coveredStatuses: string[];
}

/**
 * Each lookup's verified decision lists: its PR's, and those recorded with its statuses on the repository's other PRs.
 * A settled run that recorded no list reads as null.
 */
export async function recordedDecisions(db: Connection, refs: DecisionLookupRef[]): Promise<RecordedDecisions[][]> {
	if (refs.length === 0) return [];
	type Row = {
		lookup: number;
		number: number;
		head: string;
		status: string;
		list: string;
		covered: string[];
		recorded: boolean;
	};
	const found = await read<Row>(
		db,
		`SELECT l.lookup AS lookup, r.number AS number, r.head AS head, r.status AS status, r.decisions AS list,
			r.covered_statuses AS covered, r.recorded AS recorded
		FROM (
			SELECT repository_id, number, head, assumeNotNull(review_status) AS status, decisions, covered_statuses,
				ingested_at, toBool(propagated OR decisions != '[]') AS recorded
			FROM verified_review_runs FINAL
			WHERE repository_id IN (SELECT repository_id FROM lookups) AND review_status IS NOT NULL
			AND (recorded OR outcome != 'findings open')
		) AS r
		INNER JOIN lookups AS l ON l.repository_id = r.repository_id
		WHERE r.number = l.number OR has(l.statuses, r.status)
		ORDER BY lookup, r.ingested_at, status`,
		"lookups",
		"lookup UInt32, repository_id UInt64, number UInt32, statuses Array(String)",
		refs.map(({ repositoryId, number, statuses }, lookup) => ({
			lookup,
			repository_id: repositoryId,
			number,
			statuses,
		})),
	);
	const answers: RecordedDecisions[][] = refs.map(() => []);
	for (const { lookup, number, head, status, list, covered, recorded } of found)
		answers[lookup]!.push({
			number,
			head,
			status,
			decisions: recorded ? JSON.parse(list) : null,
			coveredStatuses: recorded ? covered : [],
		});
	return answers;
}

/** Answer `request` for `person`, who can push to every repository it names, each named now as `names` holds. */
async function prState(
	db: Connection,
	request: PrStateRequest,
	person: string,
	names: ReadonlyMap<number, string>,
): Promise<PrStateResponse> {
	const { holds = [], pulls = [] } = request;
	// A repeated ref would double the rows it joins.
	const distinct = [...new Map(pulls.map((ref) => [refKey(ref), ref])).values()];
	const [held, writers, progress] = await Promise.all([
		holdStates(db, holds, person),
		distinct.length === 0 ? new Map<string, PullWriterState>() : writerStates(db, distinct, names),
		distinct.length === 0 ? new Map<string, PullProgress>() : progressStates(db, distinct, names),
	]);
	return {
		holds: held,
		writers: pulls.map((ref) => writers.get(refKey(ref)) ?? { models: [], arm: null, cohort: null }),
		progress: pulls.map((ref) => progress.get(refKey(ref)) ?? { attempts: [], skipped: false, replay: null }),
	};
}

/** How long a request's reads may take together, under Bun's idle timeout (src/main.ts), as `/api/query` allows. */
const READ_TIMEOUT = 20_000;

/** Each check costs two GitHub reads. Queue at most one full page of refs across requests. */
const checks = pool(8, PR_STATE_REFS);

/** Answer a {@link PR_STATE} request whole, or refuse it whole when its poster cannot push to one repository it names. */
export async function answerPrState(
	body: unknown,
	poster: Poster,
	config: IngestConfig,
	reader: Connection,
	signal: AbortSignal,
	reserve: (checks: number) => Response | null,
) {
	let asked: PrStateRequest;
	try {
		asked = parse(body);
	} catch (error) {
		return refuse(400, (error as Error).message);
	}
	if (poster.kind !== "token") return refuse(403, "this endpoint takes an ingest token");
	const { holds = [], pulls = [] } = asked;
	const named = new Set([...holds, ...pulls].map(({ repositoryId }) => repositoryId));
	const admitted = new Map([...(await repositories(config.db)).values()].map((row) => [row.repository_id, row]));
	// Every repository must be admitted before GitHub is asked about any, so a request cannot choose how many it checks.
	const uncovered = [...named].some((id) => !admitted.has(id));
	if (uncovered) return refuse(403, "writer access required");
	const limited = reserve(named.size);
	if (limited) return limited;
	const batch = new AbortController();
	const pending = AbortSignal.any([signal, batch.signal]);
	const refusals = await Promise.all(
		[...named].map((id) => checks(() => writerAccess(poster, admitted.get(id), config, { fresh: false }), pending)),
	).finally(() => batch.abort());
	// Refused for good before refused for now, so a caller never retries what cannot succeed.
	const refused = refusals.find((r) => r?.status === 403) ?? refusals.find((r) => r !== null);
	if (refused) return refused;
	const names = new Map([...named].map((id) => [id, admitted.get(id)!.name]));
	const bounded = { ...reader, signal: AbortSignal.timeout(READ_TIMEOUT) };
	return json(200, await prState(bounded, asked, poster.sender.person, names), { "Cache-Control": "no-store" });
}
