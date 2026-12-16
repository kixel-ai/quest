// The one-time import of the legacy Worker's raw store, the R2 bucket `kixel-quest-raw`, into ClickHouse.
//
// The bucket holds one JSON entry (`{kind, at, context, body}`) per object, in logs whose keys sort in the order the
// Worker accepted them: `log/posts/` (every record, review, decision, and heartbeat post, as sent) and
// `log/repository/<id>/` (each GitHub read of a closed PR or Actions run, and each run attempt's `kixel-metrics`
// artifacts). Each log begins with `rows` entries copying the D1 rows from before it began.
//
// Posts are parsed by the same core parsers and mapped by the same src/rows.ts functions as `/ingest/*`, after
// upgrading the few fields earlier senders wrote differently, and breakages are kept as each sender's reports. A
// repository's log is replayed whole, in order, so a PR reopened since leaves no row, and a run GitHub later lost is
// deleted from an earlier import. Every row's `ingested_at` is its entry's version, in log order (see `clock`), moved
// back a century (`HISTORY`), so re-running the import replaces each row with itself and every live post outranks it.
// Breakage reports, keyed across the whole posts log, take the pass's own time instead, so each pass replaces the last's.
//
// Retired entries stay behind: negative-ID repository logs, `hosted-closed-pull` reads, and what no ClickHouse table
// holds (quest trees, a closed PR's review threads and scores, and the D1 tables a session record already carries).
//
// Usage: bun src/backfill.ts [--dry-run] [--dir <mirror>] [--admit <snapshot>]
// - R2_ENDPOINT, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET: the bucket over R2's S3 API (read-only suffices),
//   unless `--dir` reads a local copy of it, as `aws s3 sync s3://<bucket>/log/ <mirror>/log/` writes one
// - CLICKHOUSE_URL, CLICKHOUSE_USER, CLICKHOUSE_PASSWORD: ClickHouse as a user that may insert, its schema migrated
// `--dry-run` parses and maps everything without ClickHouse. Either way it prints the rows by table and what it skipped,
// and a real run then prints the database's totals. Check parity on a throwaway database holding the import alone,
// since production's totals count live rows too, with `--admit <snapshot>`: a file of the repository IDs the Worker
// indexed at the snapshot (see `snapshotRepositories`), which it admits as the Worker counted them. It refuses a
// database holding any admission, as production does once the App's seed ran, where only that seed admits repositories.

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import {
	type CiBenchmark,
	type BreakageRecord,
	CI_BENCHMARK_LIMIT,
	CI_TEST_LIMIT,
	type CiTest,
	branchQuest,
	claimBranch,
	parseCi,
	parseDecisions,
	parseHeartbeat,
	parseRecord,
	parseWorkerReviews,
	parseWorkerUpload,
	parseBreakage,
	SIZES,
	TEST_RANK,
} from "@kixel-ai/quest-core/core";

import * as archive from "./archive";
import type { Sender } from "./auth";
import { type Connection, exec, insert, rows as query } from "./shared/clickhouse";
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
	/** Delete the rows of `table` matching `where`, a SQL condition, after every insert before it. */
	remove(table: string, where: string): Promise<void>;
	/** The latest `ingested_at` of an imported row in `table`, in ms, or null if it holds none. */
	newest(table: string): Promise<number | null>;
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
			// Throws on a missing log: reading it as empty would replace every imported breakage with nothing.
			yield* readdirSync(join(root, prefix), { recursive: true, withFileTypes: true })
				.filter((d) => d.isFile())
				.map((d) => relative(root, join(d.parentPath, d.name)))
				.sort();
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
		async remove(table, where) {
			await flush(table);
			await exec(db, `DELETE FROM ${table} WHERE ${where}`);
		},
		async newest(table) {
			await flush(table);
			const [row] = await query<{ t: string | null }>(
				db,
				`SELECT toUnixTimestamp64Milli(maxOrNull(ingested_at)) AS t FROM ${table} WHERE ${IMPORTED}`,
			);
			return row?.t == null ? null : Number(row.t);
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
	/** Deletes of rows a later entry took back, such as a run GitHub lost, by table. */
	removed: Record<string, number>;
}

const iso = (ms: number) => new Date(ms).toISOString();

const bump = (counts: Record<string, number>, key: string, by = 1) => {
	counts[key] = (counts[key] ?? 0) + by;
};

/**
 * A log's row versions: when R2 took each entry, raised past the entry before it where the Worker's clock went back, so
 * rows replace each other in the log's order, as the Worker's replay did, a re-run replaces each with itself, and a
 * live post, sent after the log, outranks them.
 */
function clock(): (at: number) => number {
	let last = 0;
	return (at) => (last = Math.max(at, last + 1));
}

/** A repository name as a SQL string literal; one the forge could not have named is refused. */
function literal(repository: string): string {
	if (!/^[a-z\d._-]+\/[a-z\d._-]+$/.test(repository)) throw new Error(`not a repository name: ${repository}`);
	return `'${repository}'`;
}

/**
 * How far back an imported row's `ingested_at` is set from its version, so every live row, versioned by when the server
 * took it, outranks every imported one, whatever the two clocks said during an overlap.
 */
const HISTORY = Date.UTC(2100, 0, 1) - Date.UTC(2000, 0, 1);

/** Every imported row's `ingested_at` is before this, and no live row's is: what a delete of imported rows bounds by. */
export const IMPORTED = `ingested_at < '2000-01-01 00:00:00'`;

/** Rows stamped with their entry's version, moved back by {@link HISTORY}. */
const stamped = (at: number, mapped: rows.Rows): rows.Rows =>
	Object.fromEntries(
		Object.entries(mapped).map(([table, list]) => [
			table,
			list.map((row) => ({ ...row, ingested_at: iso(at - HISTORY) })),
		]),
	);

/**
 * Repository names by GitHub ID, as entries' contexts name them: each one's latest, since a repository may move, and
 * every sighting of an ID under a name, which becomes its repository identity evidence.
 */
interface Names {
	latest: Map<number, { name: string; at: number }>;
	seen: { id: number; name: string; at: number }[];
}

const learn = (names: Names, id: number, name: string, at: number) => {
	name = name.toLowerCase();
	const had = names.latest.get(id);
	if (had === undefined || had.at <= at) names.latest.set(id, { name, at });
	names.seen.push({ id, name, at });
};

/** The latest name of repository `id`, for rows keyed by its ID, which another holder of the name never merges. */
const latest = (names: Names, id: number): string => {
	const had = names.latest.get(id);
	if (had === undefined) throw new Error(`no entry names repository ${id}`);
	return had.name;
};

/**
 * {@link latest}, refusing a name another repository last went by as late or later, for rows keyed by name (breakage
 * reports and CI): the log never says where `id` moved, and writing both under one name would merge their rows. One
 * that took the name and left it again writes under its own latest name, so it merges nothing.
 */
const named = (names: Names, id: number): string => {
	const name = latest(names, id);
	const at = names.latest.get(id)!.at;
	for (const [other, held] of names.latest)
		if (other !== id && held.name === name && held.at >= at)
			throw new Error(`repository ${id} last went by ${name}, which repository ${other} took as late or later`);
	return name;
};

/**
 * The repository_names rows of what the log saw: under each name, the first and last sighting of each consecutive run
 * of one ID, so a name another ID took between keeps both handovers.
 */
function evidence(names: Names): Record<string, unknown>[] {
	const byName = new Map<string, { id: number; at: number }[]>();
	for (const { id, name, at } of names.seen) {
		let sightings = byName.get(name);
		if (sightings === undefined) byName.set(name, (sightings = []));
		sightings.push({ id, at });
	}
	const out: Record<string, unknown>[] = [];
	for (const [name, sightings] of byName) {
		sightings.sort((a, b) => a.at - b.at || a.id - b.id);
		sightings.forEach((sighting, i) => {
			const before = sightings[i - 1];
			const after = sightings[i + 1];
			// A run's ends, as v_repository_aliases reads runs.
			if (before?.id !== sighting.id || after?.id !== sighting.id)
				out.push({ repository_id: sighting.id, name, at: iso(sighting.at), source: "import" });
		});
	}
	return out;
}

/**
 * A record as this release parses it: from before records carried their routing, a null one, and with no split, which
 * no sender fills any longer, though older ones sent classified ones.
 */
const upgradeRecord = (record: Record<string, unknown>) => ({ routing: null, ...record, split: null });

/** A decision without the fields no sender fills any longer, which earlier ones sent empty. */
function upgradeDecision(decision: Record<string, unknown>): Record<string, unknown> {
	const { outcome, disputes, ...rest } = decision;
	if (outcome !== undefined && outcome !== null) throw new Error("a decision carries a legacy outcome");
	if (disputes !== undefined && !(Array.isArray(disputes) && disputes.length === 0))
		throw new Error("a decision carries legacy disputes");
	return rest;
}

interface PostContext {
	sender?: number;
	host?: string;
	repositories?: Record<string, number>;
	pushVerified?: true;
	writers?: number[];
}

/** The sender of the breakages the Worker read from merged fixes' `## Caused by` lines itself. */
const INDEX_SENDER = 0;

/**
 * Each sender's reports of each breakage, keyed as breakage_reports keys them, so a resend replaces only its own copy
 * and v_breakages folds the rest. A report is keyed once the whole posts log is read: a seeded one names its
 * repository by ID alone, which a later post may be the first to name.
 */
class Reports {
	#queued: (() => [BreakageRecord, number, number])[] = [];

	/** Queue a report: its record, sender, and its repository's GitHub ID. */
	queue(next: () => [BreakageRecord, number, number]) {
		this.#queued.push(next);
	}

	/**
	 * The latest report at each key, stamped from `version` up a millisecond each in log order, so v_breakages ranks a
	 * host's later revision of a report above its earlier one, as it ranks live posts by arrival.
	 */
	rows(version: number): Record<string, unknown>[] {
		const kept = new Map<string, Record<string, unknown>>();
		for (const next of this.#queued) {
			const [record, sender, repositoryId] = next();
			const row = rows.breakage(record, sender, { repositoryId });
			const at = Date.parse(row.at as string);
			const key = JSON.stringify([
				row.repository,
				row.incident,
				row.sender,
				row.fix_repository,
				row.fix,
				row.culprit,
				at,
			]);
			kept.delete(key);
			kept.set(key, row);
		}
		return [...kept.values()].map((row, i) => ({ ...row, ingested_at: iso(version + i - HISTORY) }));
	}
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
function postRows(entry: Entry, names: Names, skipped: Record<string, number>, reports: Reports): rows.Rows {
	const context = (entry.context ?? {}) as PostContext;
	// A breakage merges by its repository's GitHub ID, under the latest name, as the Worker keyed it, so a repository
	// renamed between two reports of one incident keeps one row. The ID goes with it, as the Worker's own evidence.
	const current = (b: BreakageRecord): [BreakageRecord, number] => {
		const id = context.repositories?.[b.repository];
		return id === undefined ? [b, 0] : [{ ...b, repository: named(names, id) }, id];
	};
	// The Worker names a sender by GitHub user ID alone; its login is not kept with the post.
	const sender: Sender = { person: "", githubId: context.sender ?? null, host: context.host ?? BACKFILL_HOST };
	const body = () => JSON.parse(entry.body as string) as Record<string, unknown>;
	// Each name a post read resolves by the ID the Worker recorded for it, else as of when the Worker took the post,
	// whatever order the log replays it in.
	const ids = context.repositories ?? {};
	const namedAt = iso(entry.at);
	switch (entry.kind) {
		case "records": {
			const value = body();
			const upload = parseWorkerUpload({
				...value,
				records: (value.records as Record<string, unknown>[]).map(upgradeRecord),
			});
			for (const b of upload.breakages)
				reports.queue(() => {
					const [record, id] = current(b);
					return [record, context.sender ?? INDEX_SENDER, id];
				});
			return {
				sessions: upload.records.map((r) => rows.session(r, sender.host, ids[r.repository] ?? 0, namedAt)),
			};
		}
		case "reviews": {
			// Only trust the Worker's decision at post time, never a name resolved during replay.
			const writers =
				context.pushVerified === true && Array.isArray(context.writers) ? new Set(context.writers) : undefined;
			return rows.reviews(parseWorkerReviews(body()), sender, namedAt, { repositories: ids, writers });
		}
		case "decision-records": {
			const value = body();
			return rows.decisions(
				parseDecisions({ decisions: (value.decisions as Record<string, unknown>[]).map(upgradeDecision) }),
			);
		}
		case "heartbeat":
			return rows.heartbeat(parseHeartbeat(body()), sender, entry.at);
		// A key the Worker reserved for a put that failed, which its replay skips.
		case "unsent":
			bump(skipped, "posts unsent");
			return {};
		case "rows": {
			const { table } = entry.context as { table: string };
			const list = entry.body as Record<string, unknown>[];
			if (table === "session_records") {
				const sessions = list.map((r) => {
					const record = parseRecord(upgradeRecord(JSON.parse(r.record as string)));
					learn(names, r.repository_id as number, record.repository, entry.at);
					return rows.session(record, sender.host, r.repository_id as number, namedAt);
				});
				return { sessions };
			}
			if (table === "breakages") {
				for (const r of list)
					reports.queue(() => [
						parseBreakage(seededBreakage(r, names)),
						r.sender as number,
						r.repository_id as number,
					]);
				return {};
			}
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
	head: { ref: string; sha: string; repo?: { full_name: string } | null };
	base: { ref: string; repo: { default_branch: string } };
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
	const claimed = claimBranch(p.head.ref);
	return {
		number: p.number,
		title: p.title,
		state: p.merged_at === null ? "closed" : "merged",
		draft: p.draft ?? false,
		head_repository: p.head.repo?.full_name.toLowerCase() ?? "",
		head_ref: p.head.ref,
		head_sha: p.head.sha,
		base: p.base.ref,
		// As `pullRow` records it, so `v_claims` frees a claim branch only for a merge into the default branch.
		default_branch: p.base.repo.default_branch,
		author: p.user?.login ?? "",
		quest: claimed === null ? null : branchQuest(claimed),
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
}

/** One job's results in a run attempt, from its metrics artifact, before mapping. */
interface Results {
	/**
	 * The job, as its `kixel-metrics-<job>` artifact names it, which platform.yml names as its live post does; `''` for
	 * a plain `kixel-metrics` artifact or a seeded point.
	 */
	job: string;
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
	/** By {@link resultKey}. */
	results: Map<string, { at: number; results: Results }>;
	/** Each run's PRs, by run ID, from every read of it and the seeded `run_pulls`: GitHub may drop a closed PR's link. */
	links: Map<number, Set<number>>;
	/** Runs or attempts GitHub answered it no longer has, and whether their results go too. */
	gone: { id: number; attempt: number | null; results: boolean }[];
}

const link = (state: Replayed, runId: number, pulls: Iterable<number>) => {
	const set = state.links.get(runId) ?? new Set();
	for (const n of pulls) set.add(n);
	state.links.set(runId, set);
};

const attemptKey = (runId: number, attempt: number) => `${runId}:${attempt}`;

/** A job's results' key: its attempt's key, then the job, so `${attemptKey}:` prefixes every job of the attempt. */
const resultKey = (runId: number, attempt: number, job: string) => `${attemptKey(runId, attempt)}:${job}`;

/** Whether `key`, an attempt's or a job's results', is of attempt `attempt` of run `id`, or of any of its attempts. */
const ofAttempt = (key: string, id: number, attempt: number | null) =>
	attempt === null
		? key.startsWith(`${id}:`)
		: key === attemptKey(id, attempt) || key.startsWith(`${attemptKey(id, attempt)}:`);

/** A job's results, as `/ingest/ci` maps them, less the run row itself. */
function resultRows(
	repository: string,
	key: string,
	{ job, branch, commit, at, tests, benchmarks }: Results,
): rows.Rows {
	const [runId, number] = key.split(":").map(Number) as [number, number];
	const out: rows.Rows = { junit_results: [], benchmarks: [] };
	// A post's limits bound one request, not an archived attempt, so its results are checked a post's worth at a time.
	for (
		let t = 0, b = 0;
		t === 0 || t < tests.length || b < benchmarks.length;
		t += CI_TEST_LIMIT, b += CI_BENCHMARK_LIMIT
	) {
		const mapped = rows.ci(
			parseCi({
				tests: tests.slice(t, t + CI_TEST_LIMIT),
				benchmarks: benchmarks.slice(b, b + CI_BENCHMARK_LIMIT),
				run: {
					repository,
					runId,
					attempt: number,
					workflow: "metrics",
					job,
					event: "push",
					branch,
					commit,
					number: null,
					status: "success",
					startedAt: iso(at),
					endedAt: iso(at),
				},
			}),
			BACKFILL_HOST,
		);
		out.junit_results!.push(...mapped.junit_results!);
		out.benchmarks!.push(...mapped.benchmarks!);
	}
	return out;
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
 * A run attempt's tests and benchmarks from its metrics artifacts, by job, all or none, as the Worker stored them: an
 * unreadable artifact, or one it could not fetch, leaves the attempt without results, and a fork's tests are dropped.
 */
function readResults(
	artifacts: { name: string; zip: string }[],
	unreadable: string | null,
	attempt: MetricsAttempt,
): Results[] | archive.Unreadable {
	const jobs = new Map<string, { tests: Map<string, CiTest>; points: Map<string, CiBenchmark> }>();
	const utf8 = new TextDecoder("utf-8", { fatal: true });
	try {
		if (attempt.branch === null) throw new archive.Unreadable("its run names no branch");
		const budget = { left: archive.FILES };
		let stored = archive.STORED;
		const charge = (n: number) => {
			stored -= n;
			if (stored < 0)
				throw new archive.Unreadable(
					`its points and test results take over the ${archive.STORED} bytes an attempt may store`,
				);
		};
		for (const artifact of artifacts) {
			const zip = archive.unzip(Buffer.from(artifact.zip, "base64"));
			const job = artifact.name.replace(/^kixel-metrics-?/, "");
			const root = job || "kixel-metrics";
			const own = jobs.get(job) ?? { tests: new Map<string, CiTest>(), points: new Map<string, CiBenchmark>() };
			jobs.set(job, own);
			const { tests, points } = own;
			const found = archive.reports(zip.names, root);
			if (found.length === 0) throw new archive.Unreadable(`${artifact.name} holds no metrics.json or junit.xml`);
			const text = (name: string) => {
				const bytes = zip.read(name, budget);
				try {
					return utf8.decode(bytes);
				} catch {
					throw new archive.Unreadable(`${artifact.name} holds a report that is not UTF-8`);
				}
			};
			for (const report of found) {
				const key = report.dir === "" ? artifact.name : `${artifact.name}/${report.dir}`;
				// Read in the Worker's order, metrics first, so the same file passes its budget first.
				const metrics = report.metrics === null ? null : text(report.metrics);
				const junit = report.junit === null ? null : text(report.junit);
				if (metrics !== null) {
					const { points: read, stored: size } = archive.benchmarks(metrics, attempt.sha);
					charge(size);
					// A measure two reports of a job both give keeps the later's: one series point per job.
					for (const point of read)
						points.set(JSON.stringify([point.benchmark, point.measure, point.unit]), point);
				}
				if (junit !== null) {
					const { tests: read, failures } = archive.tests(junit, report.task, report.crate);
					charge(archive.storedTests(read, failures, key));
					// A test two reports of a job both give keeps its worst status, as a test a job ran twice does.
					if (attempt.own)
						for (const test of read) {
							const key = JSON.stringify([test.task, test.crate, test.suite, test.test]);
							const had = tests.get(key);
							if (had === undefined || TEST_RANK[test.status] > TEST_RANK[had.status])
								tests.set(key, test);
						}
				}
			}
		}
		if (unreadable !== null) throw new archive.Unreadable(unreadable);
	} catch (error) {
		if (error instanceof archive.Unreadable) return error;
		throw error;
	}
	const branch = attempt.branch;
	return [...jobs].map(([job, { tests, points }]) => ({
		job,
		branch,
		commit: attempt.sha,
		at: attempt.at,
		tests: [...tests.values()],
		benchmarks: [...points.values()],
	}));
}

/** The end of a seeded run: its last job's completion, or its start when it ran none. */
function seededEnd(row: Record<string, unknown>): number {
	const jobs = JSON.parse((row.jobs as string | null) ?? "[]") as { completed: string | null }[];
	return Math.max(row.started_at as number, ...jobs.map((j) => (j.completed === null ? 0 : Date.parse(j.completed))));
}

/** The names a repository entry shows its repository by: as of `at`, its version, or a seed's own time. */
function sightings(entry: Entry, at: number, id: number): { name: string; at: number }[] {
	switch (entry.kind) {
		case "closed-pull": {
			const { repository } = entry.context as { repository: { owner: string; name: string } };
			return [{ name: `${repository.owner}/${repository.name}`, at }];
		}
		case "run": {
			const { run } = entry.body as { run: GitHubRun };
			return run.repository === undefined ? [] : [{ name: run.repository.full_name, at }];
		}
		case "rows":
			if ((entry.context as { table: string }).table !== "closed_pulls") return [];
			return (entry.body as Record<string, unknown>[]).map((r) => {
				const url = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/\d+$/.exec(r.url as string);
				if (url === null) throw new Error(`repository ${id} seeds a closed PR at ${r.url}`);
				return { name: url[1]!, at: entry.at };
			});
		default:
			return [];
	}
}

/** Each repository log's keys in key order, with its repository's ID; a retired negative-ID log's are passed over. */
async function* repositoryKeys(source: Source, skipped: Record<string, number>) {
	for await (const key of source.keys("log/repository/")) {
		const match = /^log\/repository\/(-?\d+)\//.exec(key);
		if (match === null) throw new Error(`${key} is not in a repository's log`);
		const id = Number(match[1]);
		if (id < 0) {
			bump(skipped, "retired negative-ID repository log");
			continue;
		}
		yield { key, id };
	}
}

/** Apply one repository entry to the replayed state. */
function replay(state: Replayed, entry: Entry, at: number, id: number, skipped: Record<string, number>) {
	if (entry.kind !== "rows") settleSeeds(state, id, skipped);
	switch (entry.kind) {
		case "closed-pull": {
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
			link(state, run.id, linked);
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
				},
			});
			return;
		}
		case "run-gone": {
			const gone = entry.body as { id: number; attempt: number | null };
			const forgetsResults = (entry.context as { metrics?: true } | null)?.metrics === true;
			const matches = (key: string) => ofAttempt(key, gone.id, gone.attempt);
			for (const key of [...state.runs.keys()]) if (matches(key)) state.runs.delete(key);
			if (forgetsResults)
				for (const key of [...state.results.keys()]) if (matches(key)) state.results.delete(key);
			// An earlier import may hold it, so its rows are deleted once replay ends, unless a later read revives it.
			state.gone.push({ ...gone, results: forgetsResults });
			return;
		}
		case "metrics": {
			const { attempt } = entry.context as { attempt: MetricsAttempt };
			const { artifacts, unreadable } = entry.body as {
				artifacts: { name: string; zip: string }[];
				unreadable: string | null;
			};
			// A later read replaces the attempt's every job.
			for (const key of [...state.results.keys()])
				if (ofAttempt(key, attempt.id, attempt.attempt)) state.results.delete(key);
			const results = readResults(artifacts, unreadable, attempt);
			if (results instanceof archive.Unreadable) {
				bump(skipped, "repository metrics the Worker could not read");
				return;
			}
			for (const job of results)
				if (job.tests.length + job.benchmarks.length > 0)
					state.results.set(resultKey(attempt.id, attempt.attempt, job.job), { at, results: job });
			return;
		}
		case "rows": {
			replaySeed(state, entry, at, id, skipped);
			return;
		}
		case "unsent":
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

function replaySeed(state: Replayed, entry: Entry, at: number, id: number, skipped: Record<string, number>) {
	const { table } = entry.context as { table: string };
	const list = entry.body as Record<string, unknown>[];
	const seeds: Seeds = seedsOf.get(state) ?? { series: new Map(), runs: new Map(), points: [] };
	seedsOf.set(state, seeds);
	switch (table) {
		case "closed_pulls":
			for (const r of list) {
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
					},
				});
			}
			return;
		case "run_pulls":
			for (const r of list) link(state, r.id as number, [r.number as number]);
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
		const run = seeds.runs.get(attemptKey(r.run_id as number, r.attempt as number));
		const key = resultKey(r.run_id as number, r.attempt as number, "");
		const series = seeds.series.get(r.series_id as number);
		if (run === undefined || series === undefined)
			throw new Error(`repository ${id} seeds a metric point of an unseeded run or series`);
		if (r.commit_sha !== run.sha) {
			bump(skipped, "repository seed metric point of another commit");
			continue;
		}
		const results: Results = state.results.get(key)?.results ?? {
			job: "",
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

/**
 * Write what a repository's replay left: its PRs, keyed by ID, under its latest name, and its CI rows, keyed by name,
 * only under a name no other repository last went by as late or later in any log.
 */
async function writeRepository(sink: Sink, report: Report, state: Replayed, names: Names, id: number) {
	for (const { at, row } of state.pulls.values())
		await write(
			sink,
			report,
			stamped(at, { pulls: [{ repository: latest(names, id), repository_id: id, ...row }] }),
		);
	if (state.runs.size + state.results.size + state.gone.length === 0) return;
	const repository = named(names, id);
	for (const { at, attempt: a } of state.runs.values()) {
		const pulls = [...(state.links.get(a.runId) ?? [])].sort((x, y) => x - y);
		const upload = parseCi({
			run: {
				repository,
				runId: a.runId,
				attempt: a.attempt,
				workflow: a.workflow,
				// GitHub's run, not one of its jobs.
				job: "",
				event: a.event,
				branch: a.branch,
				commit: a.commit,
				// A run that tested several PRs at once names the lowest.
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
	for (const gone of state.gone) {
		const kept = (map: Map<string, unknown>) =>
			[...map.keys()].filter((k) => k.startsWith(`${gone.id}:`)).map((k) => Number(k.split(":")[1]));
		const where = (left: number[]) =>
			[
				`repository = ${literal(repository)} AND run_id = ${gone.id}`,
				gone.attempt === null ? "" : ` AND attempt = ${gone.attempt}`,
				left.length === 0 ? "" : ` AND attempt NOT IN (${left.join(", ")})`,
			].join("");
		// Only an import's rows: a live post's is the job's own report of its run.
		const tables: [string, string][] = [["ci_runs", `${where(kept(state.runs))} AND ${IMPORTED}`]];
		if (gone.results)
			for (const table of ["junit_results", "benchmarks"])
				tables.push([table, `${where(kept(state.results))} AND ${IMPORTED}`]);
		for (const [table, condition] of tables) {
			bump(report.removed, table);
			await sink.remove(table, condition);
		}
	}
}

/** Import every log under `log/` from `source` into `sink`. */
export async function backfill(source: Source, sink: Sink, now = Date.now()): Promise<Report> {
	const report: Report = { rows: {}, skipped: {}, removed: {} };
	const names: Names = { latest: new Map(), seen: [] };
	const reports = new Reports();
	const post = async (key: string, entry: Entry, version: number) => {
		try {
			await write(sink, report, stamped(version, postRows(entry, names, report.skipped, reports)));
		} catch (error) {
			throw new Error(`${key}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
		}
	};
	const posts = clock();
	let posted = 0;
	for await (const key of source.keys("log/posts/")) {
		posted++;
		const entry = await entryAt(source, key);
		const version = posts(entry.at);
		for (const [name, id] of Object.entries((entry.context as PostContext | null)?.repositories ?? {}))
			learn(names, id, name, entry.at);
		await post(key, entry, version);
	}
	if (posted === 0) throw new Error("the posts log is empty");
	// The bucket is listed once and both passes walk that listing, since a key the Worker writes between two listings
	// would reach the replay without its names.
	const logged = [];
	for await (const key of repositoryKeys(source, report.skipped)) logged.push(key);
	// Every repository log's names come first, so a repository's CI rows, which key by name, are checked against every
	// other repository's latest name, whichever log comes later.
	let ticking = null as { id: number; clock: (at: number) => number } | null;
	for (const { key, id } of logged) {
		if (ticking?.id !== id) ticking = { id, clock: clock() };
		try {
			const entry = await entryAt(source, key);
			for (const seen of sightings(entry, ticking.clock(entry.at), id)) learn(names, id, seen.name, seen.at);
		} catch (error) {
			throw new Error(`${key}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
		}
	}
	// Each repository's keys are contiguous, as they share its prefix.
	let current = null as { id: number; state: Replayed; clock: (at: number) => number } | null;
	const finish = async () => {
		if (current === null) return;
		const { id, state } = current;
		settleSeeds(state, id, report.skipped);
		if (state.pulls.size + state.runs.size + state.results.size + state.gone.length > 0)
			await writeRepository(sink, report, state, names, id);
	};
	for (const { key, id } of logged) {
		if (current?.id !== id) {
			await finish();
			current = {
				id,
				state: { pulls: new Map(), runs: new Map(), results: new Map(), links: new Map(), gone: [] },
				clock: clock(),
			};
		}
		try {
			const entry = await entryAt(source, key);
			replay(current.state, entry, current.clock(entry.at), id, report.skipped);
		} catch (error) {
			throw new Error(`${key}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
		}
	}
	await finish();
	// An imported row goes where the same row landed live, as the Worker's copy of a job's reports would count each test
	// and benchmark point twice. The keys leave out times, which the Worker took differently. Whatever a job's post never
	// landed, such as the batches after a failed one, keeps its imported copy. GitHub's whole-run row goes once any job
	// of its attempt posted, so the attempt's jobs are not counted beside it.
	const live = (table: string, key: string) =>
		sink.remove(table, `${IMPORTED} AND (${key}) IN (SELECT ${key} FROM ${table} WHERE NOT (${IMPORTED}))`);
	await live("ci_runs", "repository, run_id, attempt");
	await live("junit_results", "repository, run_id, attempt, job, task, crate, suite, test");
	await live("benchmarks", "repository, run_id, attempt, job, benchmark, measure, unit");
	// Breakage reports resolve names last, once both logs named every repository. Every pass replays the whole posts log,
	// so its reports replace every one an earlier pass imported: stamped with this pass's time, they outrank them while
	// every live row still outranks them, and once they are written the earlier passes' rows go, such as rows under a name
	// the repository left.
	// Above every earlier pass's, even when the clock has stepped back since.
	const newest = await sink.newest("breakage_reports");
	const version = Math.max(now, newest === null ? 0 : newest + HISTORY + 1);
	const imported = reports.rows(version);
	if (version + imported.length - HISTORY >= Date.UTC(2000, 0, 1))
		throw new Error("imported breakages have run into the live range");
	await write(sink, report, { repository_names: evidence(names), breakage_reports: imported });
	bump(report.removed, "breakage_reports");
	await sink.remove(
		"breakage_reports",
		`ingested_at < fromUnixTimestamp64Milli(toInt64(${version - HISTORY}), 'UTC')`,
	);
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

/**
 * The repository IDs a snapshot of the Worker's indexed repositories lists in `text`, one per line, as
 * `wrangler d1 execute kixel-quest --remote --json --command 'SELECT id FROM repositories' | jq '.[0].results[].id'`
 * writes them.
 */
export function snapshotRepositories(text: string): number[] {
	const ids = text
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "")
		.map((line) => {
			const id = Number(line);
			if (!/^\d+$/.test(line) || !Number.isSafeInteger(id) || id < 1)
				throw new Error(`the repository snapshot holds ${JSON.stringify(line)}, not a repository ID`);
			return id;
		});
	if (ids.length === 0) throw new Error("the repository snapshot lists no repository");
	return ids;
}

/** Fail unless `db` holds no admission, as only a database the App's seed never ran against does. */
export async function unadmitted(db: Connection) {
	const [held] = await query<{ n: string | number }>(db, "SELECT count() AS n FROM app_repositories");
	if (Number(held!.n) > 0)
		throw new Error(
			"app_repositories already holds admissions, as the App's seed writes them; admit a snapshot's repositories only in a database holding the import alone",
		);
}

/**
 * Admit exactly the repositories the Worker indexed at the parity snapshot, the ones its breakages count, so a
 * repository removed before the snapshot stays out however much of its history the log keeps.
 */
export async function admitSnapshot(db: Connection, ids: number[], now = Date.now()) {
	await unadmitted(db);
	const at = iso(now);
	await insert(
		db,
		"app_repositories",
		ids.map((repository_id) => ({ repository_id, installation: 0, admitted: true, at })),
	);
}

/**
 * Read the totals from ClickHouse, each table deduplicated. Breakages count only repositories the App admits, so a
 * database holding reports but no admissions, as a throwaway one does until the server's seed of the App's
 * repositories ran against it, is refused rather than reported as having none.
 */
export async function totals(db: Connection): Promise<Totals> {
	const [held] = await query<{ reports: string | number; admitted: string | number }>(
		db,
		`SELECT (SELECT count() FROM breakage_reports) AS reports,
			(SELECT count() FROM app_repositories FINAL WHERE admitted) AS admitted`,
	);
	if (Number(held!.reports) > 0 && Number(held!.admitted) === 0)
		throw new Error(
			"breakages count only admitted repositories, and none is: for a parity check, import into a database holding the import alone with --admit <snapshot>, the Worker's indexed repositories",
		);
	const [row] = await query<Record<keyof Totals, string | number>>(
		db,
		`SELECT
			(SELECT count() FROM sessions FINAL) AS sessions,
			(SELECT round(sum(cost), 2) FROM sessions FINAL) AS cost,
			(SELECT count() FROM v_pulls WHERE state = 'merged') AS merged,
			(SELECT count() FROM v_breakages) AS breakages,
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
	const usage = "usage: backfill [--dry-run] [--dir <mirror>] [--admit <snapshot>]";
	const value = (flag: string) => {
		const at = args.indexOf(flag);
		if (at < 0) return null;
		const given = args[at + 1];
		if (given === undefined || given.startsWith("--")) throw new Error(usage);
		return given;
	};
	const dry = args.includes("--dry-run");
	const dir = value("--dir");
	const snapshot = value("--admit");
	const known = new Set(["--dry-run", "--dir", "--admit", dir, snapshot]);
	if (args.some((a) => !known.has(a)) || (dry && snapshot !== null)) throw new Error(usage);
	// Read before anything is imported, so a bad snapshot fails first.
	const admitted = snapshot === null ? null : snapshotRepositories(readFileSync(snapshot, "utf8"));
	const source =
		dir !== null
			? dirSource(dir)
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
	if (admitted !== null) await unadmitted(db);
	const sink = dry ? null : clickhouseSink(db);
	const report = await backfill(
		source,
		sink ?? { insert: async () => {}, remove: async () => {}, newest: async () => null },
	);
	await sink?.flush();
	console.log(JSON.stringify(report, null, "\t"));
	if (sink !== null && admitted !== null) await admitSnapshot(db, admitted);
	if (sink !== null) console.log(JSON.stringify(await totals(db), null, "\t"));
}
