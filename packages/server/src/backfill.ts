// The one-time import of the legacy Worker's raw store, the R2 bucket `kixel-quest-raw`, into ClickHouse.
//
// The bucket holds one JSON entry (`{kind, at, context, body}`) per object, in logs whose keys sort in the order the
// Worker accepted them: `log/posts/` (every record, review, decision, and heartbeat post, as sent) and
// `log/repository/<id>/` (each GitHub read of a closed PR or Actions run, and each run attempt's `kixel-metrics`
// artifacts). Each log begins with `rows` entries copying the D1 rows from before it began.
//
// Posts are parsed by the same core parsers and mapped by the same src/rows.ts functions as `/ingest/*`, after
// upgrading the few fields earlier senders wrote differently. A repository's log is replayed whole, in order, so a run
// GitHub later lost or a PR reopened since leaves no row. Every row's `ingested_at` is when R2 took its entry, so
// re-running the import replaces each row with itself, and any live post since outranks it.
//
// Retired entries stay behind: negative-ID repository logs, `hosted-closed-pull` reads, and what no ClickHouse table
// holds (quest trees, a closed PR's review threads and scores, and the D1 tables a session record already carries).
//
// Usage: bun src/backfill.ts [--dry-run] [--dir <mirror>]
// - R2_ENDPOINT, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET: the bucket over R2's S3 API (read-only suffices),
//   unless `--dir` reads a local copy of it, as `aws s3 sync s3://<bucket>/log/ <mirror>/log/` writes one
// - CLICKHOUSE_URL, CLICKHOUSE_USER, CLICKHOUSE_PASSWORD: ClickHouse as a user that may insert, its schema migrated
// `--dry-run` parses and maps everything without ClickHouse. Either way it prints the rows by table and what it skipped,
// and a real run then prints the totals to check against the Worker's pages before cutover.

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import {
	type CiBenchmark,
	type CiTest,
	branchQuest,
	parseCi,
	parseDecisions,
	parseHeartbeat,
	parseRecord,
	parseReviews,
	parseUpload,
	parseBreakage,
	SIZES,
} from "@kixel-ai/quest-core/core";

import * as archive from "./archive";
import type { Sender } from "./auth";
import { type Connection, insert, rows as query } from "./clickhouse";
import { DATABASE } from "./migrate";
import * as rows from "./rows";

/** The host backfilled rows name where their entry does not say which host sent it. */
export const BACKFILL_HOST = "r2-backfill";

/** One object of a log. */
export interface Entry {
	kind: string;
	/** When R2 took it, epoch ms. */
	at: number;
	context: unknown;
	body: unknown;
}

/** Where the logs are read from. */
export interface Source {
	/** Every key under `prefix`, in key order. */
	keys(prefix: string): AsyncIterable<string>;
	read(key: string): Promise<string>;
}

/** Where rows go. */
export interface Sink {
	insert(table: string, values: Record<string, unknown>[]): Promise<void>;
}

/** The bucket over R2's S3 API. */
export function s3Source(options: {
	endpoint: string;
	accessKeyId: string;
	secretAccessKey: string;
	bucket: string;
}): Source {
	const client = new Bun.S3Client({ ...options, region: "auto" });
	return {
		async *keys(prefix) {
			let continuationToken: string | undefined;
			do {
				const page = await client.list({ prefix, continuationToken, maxKeys: 1000 });
				for (const object of page.contents ?? []) yield object.key;
				continuationToken = page.isTruncated ? page.nextContinuationToken : undefined;
			} while (continuationToken !== undefined);
		},
		read: (key) => client.file(key).text(),
	};
}

/** A local copy of the bucket, its keys as paths under `root`. */
export function dirSource(root: string): Source {
	return {
		async *keys(prefix) {
			const dir = join(root, prefix);
			let names: string[];
			try {
				names = readdirSync(dir, { recursive: true, withFileTypes: true })
					.filter((d) => d.isFile())
					.map((d) => relative(root, join(d.parentPath, d.name)));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
				throw error;
			}
			yield* names.sort();
		},
		read: async (key) => readFileSync(join(root, key), "utf8"),
	};
}

/** ClickHouse, in batches. */
export function clickhouseSink(db: Connection, batch = 5000): Sink & { flush(): Promise<void> } {
	const pending = new Map<string, Record<string, unknown>[]>();
	const flush = async (table: string) => {
		const values = pending.get(table) ?? [];
		pending.delete(table);
		if (values.length > 0) await insert(db, table, values);
	};
	return {
		async insert(table, values) {
			const list = pending.get(table) ?? [];
			list.push(...values);
			pending.set(table, list);
			if (list.length >= batch) await flush(table);
		},
		async flush() {
			for (const table of [...pending.keys()]) await flush(table);
		},
	};
}

/** What an import wrote and passed over. */
export interface Report {
	/** Rows by table. */
	rows: Record<string, number>;
	/** Entries passed over, by why. */
	skipped: Record<string, number>;
}

const iso = (ms: number) => new Date(ms).toISOString();

const bump = (counts: Record<string, number>, key: string, by = 1) => {
	counts[key] = (counts[key] ?? 0) + by;
};

/** An entry's rows stamped with when R2 took it, so a re-run replaces each with itself. */
const stamped = (at: number, mapped: rows.Rows): rows.Rows =>
	Object.fromEntries(
		Object.entries(mapped).map(([table, list]) => [table, list.map((row) => ({ ...row, ingested_at: iso(at) }))]),
	);

/** Repository names by GitHub ID, as entries' contexts name them, each the latest, since a repository may move. */
type Names = Map<number, { name: string; at: number }>;

const learn = (names: Names, id: number, name: string, at: number) => {
	const had = names.get(id);
	if (had === undefined || had.at <= at) names.set(id, { name: name.toLowerCase(), at });
};

const named = (names: Names, id: number): string => {
	const name = names.get(id)?.name;
	if (name === undefined) throw new Error(`no entry names repository ${id}`);
	return name;
};

/** A record from before records carried their routing, which it now names as null. */
const upgradeRecord = (record: Record<string, unknown>) =>
	"routing" in record ? record : { ...record, routing: null };

/** A decision without the fields no sender fills any longer, which earlier ones sent empty. */
function upgradeDecision(decision: Record<string, unknown>): Record<string, unknown> {
	const { outcome, disputes, ...rest } = decision;
	if (outcome !== undefined && outcome !== null) throw new Error("a decision carries a legacy outcome");
	if (disputes !== undefined && !(Array.isArray(disputes) && disputes.length === 0)) return { ...rest, disputes };
	return rest;
}

interface PostContext {
	sender?: number;
	host?: string;
	repositories?: Record<string, number>;
}

/** A D1 breakage row from before the log, as the record its sender posted. */
function seededBreakage(row: Record<string, unknown>, names: Names): unknown {
	return {
		repository: named(names, row.repository_id as number),
		culprit: row.culprit_record === null ? null : JSON.parse(row.culprit_record as string),
		fix: row.fix,
		incident: row.incident,
		found: row.found,
		at: iso(row.at as number),
		...(row.reviewer === undefined ? {} : { reviewer: row.reviewer }),
		...(row.severity === undefined ? {} : { severity: row.severity }),
		...(row.replaces === undefined ? {} : { replaces: row.replaces }),
	};
}

/** The D1 tables of the posts log that a seeded session record already holds whole. */
const COVERED = new Set(["session_models", "session_times", "session_pulls", "session_owners"]);

/** The rows of one posts entry. */
function postRows(entry: Entry, names: Names, skipped: Record<string, number>): rows.Rows {
	const context = (entry.context ?? {}) as PostContext;
	const sender: Sender = { person: String(context.sender ?? ""), host: context.host ?? BACKFILL_HOST };
	const body = () => JSON.parse(entry.body as string) as Record<string, unknown>;
	switch (entry.kind) {
		case "records": {
			const value = body();
			const upload = parseUpload({
				...value,
				records: (value.records as Record<string, unknown>[]).map(upgradeRecord),
			});
			return rows.records(upload, sender);
		}
		case "reviews":
			return rows.reviews(parseReviews(body()), sender);
		case "decision-records": {
			const value = body();
			return rows.decisions(
				parseDecisions({ decisions: (value.decisions as Record<string, unknown>[]).map(upgradeDecision) }),
			);
		}
		case "heartbeat":
			return rows.heartbeat(parseHeartbeat(body()), sender, entry.at);
		case "rows": {
			const { table } = entry.context as { table: string };
			const list = entry.body as Record<string, unknown>[];
			if (table === "session_records") {
				const records = list.map((r) => {
					const record = parseRecord(upgradeRecord(JSON.parse(r.record as string)));
					learn(names, r.repository_id as number, record.repository, entry.at);
					return record;
				});
				return rows.records({ records, breakages: [] }, sender);
			}
			if (table === "breakages")
				return rows.records(
					{ records: [], breakages: list.map((r) => parseBreakage(seededBreakage(r, names))) },
					sender,
				);
			if (COVERED.has(table)) {
				bump(skipped, `posts seed ${table} (in its session record)`, list.length);
				return {};
			}
			throw new Error(`the posts log seeds an unknown table ${table}`);
		}
		default:
			throw new Error(`the posts log holds an unknown kind ${entry.kind}`);
	}
}

/** Read `key` as an entry. */
async function entryAt(source: Source, key: string): Promise<Entry> {
	const entry = JSON.parse(await source.read(key)) as Entry;
	if (typeof entry.kind !== "string" || typeof entry.at !== "number") throw new Error(`${key} is not a log entry`);
	return entry;
}

async function write(sink: Sink, report: Report, mapped: rows.Rows) {
	for (const [table, values] of Object.entries(mapped)) {
		if (values.length === 0) continue;
		bump(report.rows, table, values.length);
		await sink.insert(table, values);
	}
}

/** A closed PR as GitHub's REST API (and a webhook's payload) gives it. */
interface GitHubPull {
	number: number;
	title: string;
	draft?: boolean;
	body: string | null;
	user: { login: string } | null;
	head: { ref: string; sha: string };
	base: { ref: string };
	created_at: string;
	updated_at: string;
	closed_at: string | null;
	merged_at: string | null;
}

/** The size a PR body's `## Models` section records as `Size: M`, or null. */
export function modelsSize(body: string): string | null {
	const heading = /^## Models[ \t]*\r?$/m.exec(body);
	if (!heading) return null;
	const rest = body.slice(heading.index + heading[0].length);
	for (const line of rest.slice(0, /^## /m.exec(rest)?.index ?? rest.length).split(/\r?\n/)) {
		const item = line.replace(/^\s*[-*]\s+/, "").trim();
		if (!item.startsWith("Size:")) continue;
		const size = item.slice("Size:".length).trim();
		if ((SIZES as readonly string[]).includes(size)) return size;
	}
	return null;
}

/** A closed PR's `pulls` row. A closed PR waits on nothing, so it lists no `## Waiting` items. */
function closedPull(p: GitHubPull): Record<string, unknown> {
	const body = p.body ?? "";
	return {
		number: p.number,
		title: p.title,
		state: p.merged_at === null ? "closed" : "merged",
		draft: p.draft ?? false,
		head_ref: p.head.ref,
		head_sha: p.head.sha,
		base: p.base.ref,
		author: p.user?.login ?? "",
		quest: p.head.ref.startsWith("quest/") ? branchQuest(p.head.ref) : null,
		size: modelsSize(body),
		waits: [],
		body,
		opened_at: p.created_at,
		merged_at: p.merged_at,
		closed_at: p.closed_at ?? p.updated_at,
		updated_at: p.updated_at,
	};
}

/** An Actions run attempt as GitHub's REST API gives it. */
interface GitHubRun {
	id: number;
	name: string | null;
	event: string;
	head_branch: string | null;
	head_sha: string;
	run_attempt: number;
	status: string;
	conclusion: string | null;
	created_at: string;
	updated_at: string;
	run_started_at?: string;
	repository?: { full_name: string };
}

/** A finished attempt's conclusion as `ci_runs` names it; null for one that has not ended for good. */
function ciStatus(conclusion: string | null): "success" | "failure" | "cancelled" | "skipped" | null {
	switch (conclusion) {
		case "success":
			return "success";
		case "failure":
		case "timed_out":
		case "startup_failure":
			return "failure";
		case "cancelled":
			return "cancelled";
		case "skipped":
		case "neutral":
			return "skipped";
		// Awaiting approval, or superseded before it ran.
		case "action_required":
		case "stale":
		case null:
			return null;
		default:
			throw new Error(`a run concluded ${conclusion}`);
	}
}

/** One finished run attempt, before it is mapped: its run fields, and the PR it ran for. */
interface Attempt {
	runId: number;
	attempt: number;
	workflow: string;
	event: string;
	branch: string;
	commit: string;
	status: "success" | "failure" | "cancelled" | "skipped";
	startedAt: number;
	endedAt: number;
	pulls: number[];
}

/** A run attempt's results from its metrics artifacts, before mapping. */
interface Results {
	branch: string;
	commit: string;
	at: number;
	tests: CiTest[];
	benchmarks: CiBenchmark[];
}

/** A repository log's state as replay leaves it: each closed PR, run attempt, and attempt's results, with its entry time. */
interface Replayed {
	pulls: Map<number, { at: number; row: Record<string, unknown> }>;
	runs: Map<string, { at: number; attempt: Attempt }>;
	results: Map<string, { at: number; results: Results }>;
	/** Runs' PRs from the seeded `run_pulls`, by run ID. */
	runPulls: Map<number, number[]>;
}

const attemptKey = (runId: number, attempt: number) => `${runId}:${attempt}`;

/** The repository a run's results are posted under, as `/ingest/ci` maps them, less the run row itself. */
function resultRows(
	repository: string,
	attempt: string,
	{ branch, commit, at, tests, benchmarks }: Results,
): rows.Rows {
	const [runId, number] = attempt.split(":").map(Number) as [number, number];
	const parsed = parseCi({
		tests,
		benchmarks,
		run: {
			repository,
			runId,
			attempt: number,
			workflow: "metrics",
			event: "push",
			branch,
			commit,
			number: null,
			status: "success",
			startedAt: iso(at),
			endedAt: iso(at),
		},
	});
	const mapped = rows.ci(parsed, BACKFILL_HOST);
	return { junit_results: mapped.junit_results!, benchmarks: mapped.benchmarks! };
}

/** What a metrics entry says of its attempt. */
interface MetricsAttempt {
	id: number;
	attempt: number;
	sha: string;
	/** Null when its run named no branch GitHub still had. */
	branch: string | null;
	at: number;
	/** Whether its head is the repository's own rather than a fork's, whose tests the Worker never kept. */
	own: boolean;
}

/**
 * A run attempt's tests and benchmarks from its metrics artifacts, all or none, as the Worker stored them: an
 * unreadable artifact, or one it could not fetch, leaves the attempt without results, and a fork's tests are dropped.
 */
function readResults(
	artifacts: { name: string; zip: string }[],
	unreadable: string | null,
	attempt: MetricsAttempt,
): Results | archive.Unreadable {
	const tests = new Map<string, CiTest>();
	const points = new Map<string, CiBenchmark>();
	const utf8 = new TextDecoder("utf-8", { fatal: true });
	try {
		if (attempt.branch === null) throw new archive.Unreadable("its run names no branch");
		for (const artifact of artifacts) {
			const files = archive.unzip(Buffer.from(artifact.zip, "base64"));
			const root = artifact.name.replace(/^kixel-metrics-?/, "") || "kixel-metrics";
			const found = archive.reports(files, root);
			if (found.length === 0) throw new archive.Unreadable(`${artifact.name} holds no metrics.json or junit.xml`);
			const text = (bytes: Uint8Array) => {
				try {
					return utf8.decode(bytes);
				} catch {
					throw new archive.Unreadable(`${artifact.name} holds a report that is not UTF-8`);
				}
			};
			for (const report of found) {
				if (report.junit !== null) {
					const read = archive.tests(text(report.junit), report.task, report.crate);
					// A test two jobs both ran keeps its worst status, as a test a job ran twice does.
					if (attempt.own)
						for (const test of read) {
							const key = JSON.stringify([test.task, test.crate, test.suite, test.test]);
							const had = tests.get(key);
							if (had === undefined || archive.RANK[test.status] > archive.RANK[had.status])
								tests.set(key, test);
						}
				}
				if (report.metrics !== null)
					// A measure two jobs both report keeps the later artifact's: one series point per attempt.
					for (const point of archive.benchmarks(text(report.metrics), attempt.sha))
						points.set(JSON.stringify([point.benchmark, point.measure, point.unit]), point);
			}
		}
		if (unreadable !== null) throw new archive.Unreadable(unreadable);
	} catch (error) {
		if (error instanceof archive.Unreadable) return error;
		throw error;
	}
	return {
		branch: attempt.branch,
		commit: attempt.sha,
		at: attempt.at,
		tests: [...tests.values()],
		benchmarks: [...points.values()],
	};
}

/** The end of a seeded run: its last job's completion, or its start when it ran none. */
function seededEnd(row: Record<string, unknown>): number {
	const jobs = JSON.parse((row.jobs as string | null) ?? "[]") as { completed: string | null }[];
	return Math.max(row.started_at as number, ...jobs.map((j) => (j.completed === null ? 0 : Date.parse(j.completed))));
}

/** Apply one repository entry to the replayed state. */
function replay(state: Replayed, entry: Entry, names: Names, id: number, skipped: Record<string, number>) {
	const { at } = entry;
	if (entry.kind !== "rows") settleSeeds(state, id, skipped);
	switch (entry.kind) {
		case "closed-pull": {
			const context = entry.context as { repository: { owner: string; name: string } };
			learn(names, id, `${context.repository.owner}/${context.repository.name}`, at);
			const { pull } = entry.body as { pull: GitHubPull };
			state.pulls.set(pull.number, { at, row: closedPull(pull) });
			return;
		}
		case "pull-reopened": {
			const { pull } = entry.body as { pull: { number: number } };
			state.pulls.delete(pull.number);
			return;
		}
		case "run": {
			const { run } = entry.body as { run: GitHubRun };
			const { linked } = entry.context as { linked: number[] };
			if (run.repository !== undefined) learn(names, id, run.repository.full_name, at);
			const key = attemptKey(run.id, run.run_attempt);
			const status = run.status === "completed" ? ciStatus(run.conclusion) : null;
			if (status === null) {
				bump(skipped, "repository run not finished when read");
				return;
			}
			const startedAt = Date.parse(run.run_started_at ?? run.created_at);
			state.runs.set(key, {
				at,
				attempt: {
					runId: run.id,
					attempt: run.run_attempt,
					workflow: run.name ?? "",
					event: run.event,
					branch: run.head_branch ?? "",
					commit: run.head_sha,
					status,
					startedAt,
					endedAt: Math.max(startedAt, Date.parse(run.updated_at)),
					pulls: linked,
				},
			});
			return;
		}
		case "run-gone": {
			const gone = entry.body as { id: number; attempt: number | null };
			const forgetsResults = (entry.context as { metrics?: true } | null)?.metrics === true;
			const matches = (key: string) =>
				gone.attempt === null ? key.startsWith(`${gone.id}:`) : key === attemptKey(gone.id, gone.attempt);
			for (const key of [...state.runs.keys()]) if (matches(key)) state.runs.delete(key);
			if (forgetsResults)
				for (const key of [...state.results.keys()]) if (matches(key)) state.results.delete(key);
			return;
		}
		case "metrics": {
			const { attempt } = entry.context as { attempt: MetricsAttempt };
			const { artifacts, unreadable } = entry.body as {
				artifacts: { name: string; zip: string }[];
				unreadable: string | null;
			};
			const key = attemptKey(attempt.id, attempt.attempt);
			const results = readResults(artifacts, unreadable, attempt);
			if (results instanceof archive.Unreadable) {
				bump(skipped, "repository metrics the Worker could not read");
				state.results.delete(key);
			} else if (results.tests.length + results.benchmarks.length === 0) state.results.delete(key);
			else state.results.set(key, { at, results });
			return;
		}
		case "rows": {
			replaySeed(state, entry, names, id, skipped);
			return;
		}
		case "hosted-closed-pull":
		case "pull-scores":
		case "quests":
			bump(skipped, `repository ${entry.kind}`);
			return;
		default:
			throw new Error(`repository ${id}'s log holds an unknown kind ${entry.kind}`);
	}
}

/** Seeded metric series and run attempts, which the seeded points name. */
interface Seeds {
	series: Map<number, { branch: string; benchmark: string; measure: string; unit: string }>;
	runs: Map<string, { branch: string; sha: string; at: number }>;
	/** Seeded points, which sort before the series and runs they name, with their seed's time. */
	points: { at: number; row: Record<string, unknown> }[];
}

const seedsOf = new WeakMap<Replayed, Seeds>();

function replaySeed(state: Replayed, entry: Entry, names: Names, id: number, skipped: Record<string, number>) {
	const { table } = entry.context as { table: string };
	const list = entry.body as Record<string, unknown>[];
	const seeds: Seeds = seedsOf.get(state) ?? { series: new Map(), runs: new Map(), points: [] };
	seedsOf.set(state, seeds);
	const { at } = entry;
	switch (table) {
		case "closed_pulls":
			for (const r of list) {
				const url = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/\d+$/.exec(r.url as string);
				if (url === null) throw new Error(`repository ${id} seeds a closed PR at ${r.url}`);
				learn(names, id, url[1]!, entry.at);
				const closed = r.closed_at as number;
				state.pulls.set(r.number as number, {
					at,
					row: {
						number: r.number,
						title: r.title,
						state: r.merged_at === null ? "closed" : "merged",
						draft: false,
						head_ref: r.head_ref,
						head_sha: r.head_sha,
						base: r.base,
						author: r.author ?? "",
						quest: r.quest,
						size: r.size,
						waits: [],
						body: "",
						opened_at: iso(r.created_at as number),
						merged_at: r.merged_at === null ? null : iso(r.merged_at as number),
						closed_at: iso(closed),
						updated_at: iso(closed),
					},
				});
			}
			return;
		case "runs":
			for (const r of list) {
				const status = ciStatus(r.conclusion as string | null);
				if (status === null) {
					bump(skipped, "repository seed run not finished");
					continue;
				}
				state.runs.set(attemptKey(r.id as number, r.attempt as number), {
					at,
					attempt: {
						runId: r.id as number,
						attempt: r.attempt as number,
						workflow: r.workflow as string,
						event: r.event as string,
						branch: (r.head_branch as string | null) ?? "",
						commit: r.head_sha as string,
						status,
						startedAt: r.started_at as number,
						endedAt: seededEnd(r),
						pulls: [],
					},
				});
			}
			return;
		case "run_pulls":
			for (const r of list) {
				const pulls = state.runPulls.get(r.id as number) ?? [];
				pulls.push(r.number as number);
				state.runPulls.set(r.id as number, pulls);
			}
			return;
		case "metric_series":
			for (const r of list)
				seeds.series.set(r.id as number, {
					branch: r.branch as string,
					benchmark: r.benchmark as string,
					measure: r.measure as string,
					unit: r.unit as string,
				});
			return;
		case "metric_runs":
			for (const r of list)
				seeds.runs.set(attemptKey(r.run_id as number, r.attempt as number), {
					branch: r.branch as string,
					sha: r.head_sha as string,
					at: r.at as number,
				});
			return;
		case "metric_points":
			for (const row of list) seeds.points.push({ at, row });
			return;
		default:
			throw new Error(`repository ${id}'s log seeds an unknown table ${table}`);
	}
}

/** Turn the seeded points into their attempts' results, once every seed of the log is in. */
function settleSeeds(state: Replayed, id: number, skipped: Record<string, number>) {
	const seeds = seedsOf.get(state);
	if (seeds === undefined) return;
	seedsOf.delete(state);
	for (const { at, row: r } of seeds.points) {
		const key = attemptKey(r.run_id as number, r.attempt as number);
		const run = seeds.runs.get(key);
		const series = seeds.series.get(r.series_id as number);
		if (run === undefined || series === undefined)
			throw new Error(`repository ${id} seeds a metric point of an unseeded run or series`);
		if (r.commit_sha !== run.sha) {
			bump(skipped, "repository seed metric point of another commit");
			continue;
		}
		const results: Results = state.results.get(key)?.results ?? {
			branch: series.branch,
			commit: run.sha,
			at: run.at,
			tests: [],
			benchmarks: [],
		};
		const point = {
			benchmark: series.benchmark,
			measure: series.measure,
			unit: series.unit,
			value: r.value as number,
			lower: r.lower as number | null,
			upper: r.upper as number | null,
		};
		// A measure two jobs both reported keeps the later: one series point per attempt.
		const same = results.benchmarks.findIndex(
			(b) => b.benchmark === point.benchmark && b.measure === point.measure && b.unit === point.unit,
		);
		if (same >= 0) results.benchmarks[same] = point;
		else results.benchmarks.push(point);
		state.results.set(key, { at, results });
	}
}

/** Write what a repository's replay left. */
async function writeRepository(sink: Sink, report: Report, state: Replayed, repository: string) {
	for (const { at, row } of state.pulls.values())
		await write(sink, report, stamped(at, { pulls: [{ repository, ...row }] }));
	for (const { at, attempt: a } of state.runs.values()) {
		const pulls = a.pulls.length > 0 ? a.pulls : (state.runPulls.get(a.runId) ?? []);
		const upload = parseCi({
			run: {
				repository,
				runId: a.runId,
				attempt: a.attempt,
				workflow: a.workflow,
				event: a.event,
				branch: a.branch,
				commit: a.commit,
				// A run that tested several PRs at once names the first.
				number: pulls[0] ?? null,
				status: a.status,
				startedAt: iso(a.startedAt),
				endedAt: iso(a.endedAt),
			},
			tests: [],
			benchmarks: [],
		});
		await write(sink, report, stamped(at, { ci_runs: rows.ci(upload, BACKFILL_HOST).ci_runs! }));
	}
	for (const [key, { at, results }] of state.results)
		await write(sink, report, stamped(at, resultRows(repository, key, results)));
}

/** Import every log under `log/` from `source` into `sink`. */
export async function backfill(source: Source, sink: Sink): Promise<Report> {
	const report: Report = { rows: {}, skipped: {} };
	const names: Names = new Map();
	// Seeded breakages name their repository by ID alone, which the entries after them name.
	const deferred: [string, Entry][] = [];
	const post = async (key: string, entry: Entry) => {
		try {
			await write(sink, report, stamped(entry.at, postRows(entry, names, report.skipped)));
		} catch (error) {
			throw new Error(`${key}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
		}
	};
	for await (const key of source.keys("log/posts/")) {
		const entry = await entryAt(source, key);
		for (const [name, id] of Object.entries((entry.context as PostContext | null)?.repositories ?? {}))
			learn(names, id, name, entry.at);
		if (entry.kind === "rows" && (entry.context as { table: string }).table === "breakages")
			deferred.push([key, entry]);
		else await post(key, entry);
	}
	for (const [key, entry] of deferred) await post(key, entry);
	// Each repository's keys are contiguous, as they share its prefix.
	let current = null as { id: number; state: Replayed } | null;
	const finish = async () => {
		if (current === null) return;
		const { id, state } = current;
		settleSeeds(state, id, report.skipped);
		if (state.pulls.size + state.runs.size + state.results.size > 0)
			await writeRepository(sink, report, state, named(names, id));
	};
	for await (const key of source.keys("log/repository/")) {
		const match = /^log\/repository\/(-?\d+)\//.exec(key);
		if (match === null) throw new Error(`${key} is not in a repository's log`);
		const id = Number(match[1]);
		if (id < 0) {
			bump(report.skipped, "retired negative-ID repository log");
			continue;
		}
		if (current?.id !== id) {
			await finish();
			current = { id, state: { pulls: new Map(), runs: new Map(), results: new Map(), runPulls: new Map() } };
		}
		try {
			replay(current.state, await entryAt(source, key), names, id, report.skipped);
		} catch (error) {
			throw new Error(`${key}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
		}
	}
	await finish();
	return report;
}

/** The totals to check against the Worker's pages before cutover. */
export interface Totals {
	sessions: number;
	cost: number;
	merged: number;
	breakages: number;
	reviewRuns: number;
	benchmarkSeries: number;
	ciRuns: number;
	tests: number;
	decisions: number;
}

/** Read the totals from ClickHouse, each table deduplicated. */
export async function totals(db: Connection): Promise<Totals> {
	const [row] = await query<Record<keyof Totals, string | number>>(
		db,
		`SELECT
			(SELECT count() FROM sessions FINAL) AS sessions,
			(SELECT round(sum(cost), 2) FROM sessions FINAL) AS cost,
			(SELECT count() FROM pulls FINAL WHERE state = 'merged') AS merged,
			(SELECT count() FROM breakages FINAL) AS breakages,
			(SELECT count() FROM review_runs FINAL) AS reviewRuns,
			(SELECT uniqExact(repository, branch, benchmark, measure, unit) FROM benchmarks FINAL) AS benchmarkSeries,
			(SELECT count() FROM ci_runs FINAL) AS ciRuns,
			(SELECT count() FROM junit_results FINAL) AS tests,
			(SELECT count() FROM decisions FINAL) AS decisions`,
	);
	return Object.fromEntries(Object.entries(row!).map(([k, v]) => [k, Number(v)])) as unknown as Totals;
}

const required = (name: string): string => {
	const value = process.env[name];
	if (value === undefined || value === "") throw new Error(`${name} is not set`);
	return value;
};

if (import.meta.main) {
	const args = process.argv.slice(2);
	const dry = args.includes("--dry-run");
	const dirAt = args.indexOf("--dir");
	const unknown = args.filter((a, i) => a !== "--dry-run" && a !== "--dir" && !(dirAt >= 0 && i === dirAt + 1));
	if (unknown.length > 0 || (dirAt >= 0 && args[dirAt + 1] === undefined))
		throw new Error("usage: bun src/backfill.ts [--dry-run] [--dir <mirror>]");
	const source =
		dirAt >= 0
			? dirSource(args[dirAt + 1]!)
			: s3Source({
					endpoint: required("R2_ENDPOINT"),
					accessKeyId: required("R2_ACCESS_KEY_ID"),
					secretAccessKey: required("R2_SECRET_ACCESS_KEY"),
					bucket: required("R2_BUCKET"),
				});
	const db: Connection = {
		url: process.env.CLICKHOUSE_URL || "http://127.0.0.1:8123",
		user: process.env.CLICKHOUSE_USER || "default",
		password: process.env.CLICKHOUSE_PASSWORD ?? "",
		database: DATABASE,
	};
	const sink = dry ? null : clickhouseSink(db);
	const report = await backfill(source, sink ?? { insert: async () => {} });
	await sink?.flush();
	console.log(JSON.stringify(report, null, "\t"));
	if (sink !== null) console.log(JSON.stringify(await totals(db), null, "\t"));
}
