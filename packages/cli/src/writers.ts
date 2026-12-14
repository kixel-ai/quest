// A PR's writers as Kixel Quest records them: the implementing and iterating sessions' spend on it, read from
// ClickHouse through `/api/query`, which iterates route on and reviews stay no weaker than.

import { ARMS as ARM_NAMES, type Arm } from "@kixel-ai/quest-core/core";
import { type TranscriptSession, latestModel } from "./implementer";
import { type Model, armEntry } from "./models";
import { canonicalModel, type recorded } from "./models-record";
import { type QueryDependencies, QueryUnavailableError, query, queryConfigured } from "./query";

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

/** The PR's writers: every model its writing sessions spent on, and the A/B arm its first armed session ran. */
export interface PullWriters {
	/** Canonical model names, the most spent on first. */
	models: string[];
	arm: Arm | null;
	cohort: string | null;
}

/** A PR as its writers' sessions name it: its repository's GitHub ID and current lowercase `owner/repo`, and its number. */
export interface WrittenPull {
	repository: string;
	repositoryId: number;
	number: number;
}

/**
 * The SQL that lists `pull`'s writing spend by session and model, oldest session first, by the repository ID each
 * session resolves to, so sessions under a former name count, or by the current name where none resolved.
 */
export function writerSql(pull: WrittenPull): string {
	return `SELECT harness, session, toString(start) AS start, arm, cohort, model, effort, cost / length(pulls) AS cost
FROM v_writer_spend
WHERE ${repositoryFilter(pull)} AND has(pulls, ${pull.number})
ORDER BY start, session`;
}

/** Match a resolved GitHub repository or its unresolved name. */
export function repositoryFilter(pull: WrittenPull) {
	const repository = pull.repository.toLowerCase();
	// The name is a GitHub owner and repository, which never hold a quote or backslash; refuse rather than escape.
	if (!/^[a-z0-9._-]+\/[a-z0-9._-]+$/.test(repository)) throw new Error(`${repository} is not a repository name`);
	if (!Number.isSafeInteger(pull.repositoryId) || pull.repositoryId < 1)
		throw new Error(`${pull.repositoryId} is not a repository ID`);
	if (!Number.isSafeInteger(pull.number) || pull.number < 1) throw new Error(`${pull.number} is not a PR number`);
	return `(id = ${pull.repositoryId} OR unresolved = '${repository}')`;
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
 * The writers `rows` name: each model by its summed cost, most first, skipping a null model, with the arm and cohort
 * of the earliest armed session, which may have no priced model yet; null when no row names a model or an arm.
 */
export function pullWriters(rows: readonly WriterRow[]): PullWriters | null {
	const cost = new Map<string, number>();
	for (const row of rows) {
		if (row.model === null) continue;
		const model = canonicalModel(row.model);
		cost.set(model, (cost.get(model) ?? 0) + row.cost);
	}
	// Rows come oldest first, so the first armed one enrolled the PR.
	const armed = rows.find((row) => row.arm !== null);
	if (cost.size === 0 && armed === undefined) return null;
	return {
		models: [...cost].sort((a, b) => b[1] - a[1]).map(([model]) => model),
		arm: armed?.arm ?? null,
		cohort: armed?.cohort ?? null,
	};
}

/** `pull`'s writers, as Kixel Quest's ClickHouse records its writing sessions, or null when it records none. */
export async function readPullWriters(pull: WrittenPull, deps: QueryDependencies): Promise<PullWriters | null> {
	return pullWriters(parseWriterRows(await query(writerSql(pull), "json", deps)));
}

/** The entry an iterate runs, and the writer A/B arm and cohort it records. */
export interface IterateEntry extends Model {
	arm: Arm | null;
	cohort: string | null;
}

/**
 * The entry an iterate runs on a PR `writer` wrote: its writer A/B arm's entry while its cohort runs
 * ({@link armEntry}), whatever size the iterate runs at. Fails otherwise, so the coordinator runs the size's first
 * entry that can run.
 */
export function iterateEntry(writer: Pick<PullWriters, "arm" | "cohort">): IterateEntry {
	if (writer.arm === null || writer.cohort === null) throw new Error("the PR's writers ran no writer A/B arm");
	const entry = armEntry(writer.arm, writer.cohort);
	if (typeof entry === "string") throw new Error(entry);
	return { ...entry, arm: writer.arm, cohort: writer.cohort };
}

/**
 * The models of the writers a review of `pull` stays no weaker than: the latest turn of the session running it,
 * `turn`, read from its transcript, since a writer reviewing in the turn that pushed its head has not sent its record
 * yet; and every model the PR's writers spent on, as Kixel Quest records them. During a query outage, use the PR's
 * Implementer models instead. A host with no query token in its environment or `query.json` reads no record.
 */
export async function knownWriters(
	pull: WrittenPull | undefined,
	turn: TranscriptSession | null,
	deps: QueryDependencies & {
		home: string;
		pullModels: () => Promise<ReturnType<typeof recorded> | null | undefined>;
		warn: (message: string) => void;
	},
): Promise<string[]> {
	const models: string[] = [];
	const latest = turn === null ? null : latestModel(turn, deps);
	if (latest !== null) models.push(latest);
	if (pull !== undefined && queryConfigured(deps.env)) {
		try {
			const writers = await readPullWriters(pull, deps);
			if (writers !== null) models.push(...writers.models);
		} catch (error) {
			if (!(error instanceof QueryUnavailableError)) throw error;
			deps.warn(`${error.summary}. Using the local transcript and the PR's ## Models for writer lookup.`);
			for (const { fields } of (await deps.pullModels())?.implementers ?? []) {
				if (fields !== null && fields.model !== "unknown") models.push(canonicalModel(fields.model));
			}
		}
	}
	return models;
}
