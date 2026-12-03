// A PR's writers as Kixel Quest records them: the implementing and iterating sessions' spend on it, read from
// ClickHouse through `/api/query`, which iterates route on and reviews stay no weaker than.

import { ARMS as ARM_NAMES, type Arm, type Repository, type Size } from "@kixel-ai/quest-core/core";
import { type EnvSession } from "./waits";
import { latestTurn } from "./implementer";
import { ARMS, COHORT, type Model, writerAt } from "./models";
import { canonicalModel } from "./models-record";
import { QUERY_TOKEN, type QueryDependencies, query } from "./query";

/** One model's spend in one writing session on the PR, as the query returns it. */
export interface WriterRow {
	harness: string;
	session: string;
	/** Its first request, as ClickHouse prints a DateTime64. */
	start: string;
	arm: Arm | null;
	cohort: string | null;
	/** Null where the transcript named none. */
	model: string | null;
	effort: string | null;
	/** The session's spend on this model, split equally over the PRs it worked on. */
	cost: number;
}

/** The PR's writer: the model with the largest share of its writing cost, and the A/B arm its first armed session ran. */
export interface PullWriter {
	harness: string;
	model: string;
	/** The effort that model spent the most at, or null when none was recorded. */
	effort: string | null;
	arm: Arm | null;
	cohort: string | null;
}

/** The SQL that lists `pull`'s writing spend by session and model, oldest session first. */
export function writerSql(pull: Repository & { number: number }): string {
	const repository = `${pull.owner}/${pull.repo}`.toLowerCase();
	// The name is a GitHub owner and repository, which never hold a quote or backslash; refuse rather than escape.
	if (!/^[a-z0-9._-]+\/[a-z0-9._-]+$/.test(repository)) throw new Error(`${repository} is not a repository name`);
	if (!Number.isSafeInteger(pull.number) || pull.number < 1) throw new Error(`${pull.number} is not a PR number`);
	return `SELECT harness, session, toString(start) AS start, arm, cohort,
	tupleElement(m, 'model') AS model, tupleElement(m, 'effort') AS effort,
	tupleElement(m, 'cost') / length(pulls) AS cost
FROM v_sessions
ARRAY JOIN models AS m
WHERE repository = '${repository}' AND has(pulls, ${pull.number}) AND role IN ('implementing', 'iterating')
ORDER BY start, session`;
}

const nullable = (value: unknown, what: string): string | null => {
	if (value === null || typeof value === "string") return value === "" ? null : value;
	throw new Error(`a writer row's ${what} is not a string`);
};

/** The rows of {@link writerSql}'s JSON output, one object per line. */
export function parseWriterRows(text: string): WriterRow[] {
	return text
		.split("\n")
		.filter((line) => line.trim() !== "")
		.map((line) => {
			const row = JSON.parse(line) as Record<string, unknown>;
			const arm = nullable(row.arm, "arm");
			if (arm !== null && !(ARM_NAMES as readonly string[]).includes(arm))
				throw new Error(`a writer row names arm ${arm}`);
			if (typeof row.cost !== "number" || !Number.isFinite(row.cost))
				throw new Error("a writer row's cost is not a number");
			return {
				harness: nullable(row.harness, "harness") ?? "unknown",
				session: nullable(row.session, "session") ?? "",
				start: nullable(row.start, "start") ?? "",
				arm: arm as Arm | null,
				cohort: nullable(row.cohort, "cohort"),
				model: nullable(row.model, "model"),
				effort: nullable(row.effort, "effort"),
				cost: row.cost,
			};
		});
}

/**
 * The writer `rows` name: the model with the largest summed cost, skipping a null model, at the harness and effort
 * that model spent most on, with the arm and cohort of the earliest armed session; null when no row names a model.
 */
export function pullWriter(rows: readonly WriterRow[]): PullWriter | null {
	const byModel = new Map<string, Map<string, { harness: string; effort: string | null; cost: number }>>();
	for (const row of rows) {
		if (row.model === null) continue;
		const model = canonicalModel(row.model);
		const pairs = byModel.get(model) ?? new Map();
		byModel.set(model, pairs);
		const id = JSON.stringify([row.harness, row.effort]);
		const pair = pairs.get(id) ?? { harness: row.harness, effort: row.effort, cost: 0 };
		pairs.set(id, pair);
		pair.cost += row.cost;
	}
	const total = (pairs: Map<string, { cost: number }>) => [...pairs.values()].reduce((sum, p) => sum + p.cost, 0);
	const top = [...byModel].reduce<
		[string, Map<string, { harness: string; effort: string | null; cost: number }>] | null
	>((best, each) => (best === null || total(each[1]) > total(best[1]) ? each : best), null);
	if (top === null) return null;
	const pair = [...top[1].values()].reduce((a, b) => (b.cost > a.cost ? b : a));
	// Rows come oldest first, so the first armed one enrolled the PR.
	const armed = rows.find((row) => row.arm !== null);
	return {
		harness: pair.harness,
		model: top[0],
		effort: pair.effort,
		arm: armed?.arm ?? null,
		cohort: armed?.cohort ?? null,
	};
}

/** `pull`'s writer, as Kixel Quest's ClickHouse records its writing sessions, or null when it records none. */
export async function readPullWriter(
	pull: Repository & { number: number },
	deps: QueryDependencies,
): Promise<PullWriter | null> {
	return pullWriter(parseWriterRows(await query(writerSql(pull), "json", deps)));
}

/** The entry an iterate of `size` runs, and the writer A/B arm and cohort it records. */
export interface IterateEntry extends Model {
	arm: Arm | null;
	cohort: string | null;
}

/**
 * The entry an iterate of `size` runs on a PR `writer` wrote: its arm's entry while its cohort runs, at the size's arms
 * or, after a resize to a size that runs none, at the one armed size; else the entry that runs its model at `size`
 * ({@link writerAt}). Fails when no list names the model, so the caller falls back to the size's own writers.
 */
export function iterateEntry(size: Size, writer: PullWriter): IterateEntry {
	if (writer.arm !== null && writer.cohort !== null && writer.cohort === COHORT) {
		const armed = Object.values(ARMS);
		const arms = ARMS[size] ?? (armed.length === 1 ? armed[0] : undefined);
		if (arms) return { ...arms[writer.arm], arm: writer.arm, cohort: writer.cohort };
	}
	const entry = writerAt(size, writer.model);
	if (entry === null) throw new Error(`no write list names ${writer.model}, the PR's writer`);
	return { ...entry, arm: null, cohort: null };
}

/**
 * The models of the writers a review of `pull` stays no weaker than: the latest turn of the session running it,
 * `turn`, read from its transcript, since a writer reviewing in the turn that pushed its head has not sent its record
 * yet; and the PR's writer, as Kixel Quest records it. A host without the query token reads no record.
 */
export async function knownWriters(
	pull: { repository: string; number: number } | undefined,
	turn: EnvSession | null,
	deps: QueryDependencies & { home: string },
): Promise<string[]> {
	const models: string[] = [];
	const latest = turn === null ? null : latestTurn(turn, deps);
	if (latest !== null) models.push(latest.model);
	if (pull !== undefined && deps.env[QUERY_TOKEN]) {
		const [owner, repo] = pull.repository.split("/");
		const recorded = await readPullWriter({ owner: owner!, repo: repo!, number: pull.number }, deps);
		if (recorded !== null) models.push(recorded.model);
	}
	return models;
}
