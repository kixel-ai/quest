// The one-time import of the legacy Worker's raw store, the R2 bucket `kixel-quest-raw`, into ClickHouse.
//
// The bucket holds one JSON entry (`{kind, at, context, body}`) per object, in logs whose keys sort in the order the
// Worker accepted them: `log/posts/` (every record, review, decision, and heartbeat post, as sent) and
// `log/repository/<id>/` (each GitHub read of a closed PR or Actions run, and each run attempt's `kixel-metrics`
// artifacts). Each log begins with `rows` entries copying the D1 rows from before it began.
//
// Posts are parsed by the same core parsers and mapped by the same src/rows.ts functions as `/ingest/*`, after
// upgrading the few fields earlier senders wrote differently; breakages merge by the Worker's rules first. A
// repository's log is replayed whole, in order, so a PR reopened since leaves no row, and a run GitHub later lost is
// deleted from an earlier import. Every row's `ingested_at` is its entry's version, in log order (see `clock`), moved
// back a century (`HISTORY`), so re-running the import replaces each row with itself and every live post outranks it.
// Breakages, merged across the whole posts log, take the pass's own time instead, so each pass replaces the last's.
//
// Retired entries stay behind: negative-ID repository logs, `hosted-closed-pull` reads, and what no ClickHouse table
// holds (quest trees, a closed PR's review threads and scores, and the D1 tables a session record already carries).
//
// Usage: bun src/backfill.ts [--dry-run] [--dir <mirror>]
// - R2_ENDPOINT, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET: the bucket over R2's S3 API (read-only suffices),
//   unless `--dir` reads a local copy of it, as `aws s3 sync s3://<bucket>/log/ <mirror>/log/` writes one
// - CLICKHOUSE_URL, CLICKHOUSE_USER, CLICKHOUSE_PASSWORD: ClickHouse as a user that may insert, its schema migrated
// `--dry-run` parses and maps everything without ClickHouse. Either way it prints the rows by table and what it skipped,
// and a real run then prints the database's totals. Check parity on a throwaway database holding the import alone,
// since production's totals count live rows too.

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import {
	type CiBenchmark,
	type BreakageRecord,
	CI_BENCHMARK_LIMIT,
	CI_TEST_LIMIT,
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
import { type Connection, exec, insert, rows as query } from "./clickhouse";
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
			const dir = join(root, prefix);
			let names: string[];
			try {
				names = readdirSync(dir, { recursive: true, withFileTypes: true })
					.filter((d) => d.isFile())
					.map((d) => relative(root, join(d.parentPath, d.name)));
			} catch (error) {
				// A mirror missing a log would read as empty, and replace every imported breakage with nothing.
				if ((error as NodeJS.ErrnoException).code === "ENOENT")
					throw new Error(`${dir} is missing`, { cause: error });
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

/** Repository names by GitHub ID, as entries' contexts name them, each the latest, since a repository may move. */
type Names = Map<number, { name: string; at: number }>;

const learn = (names: Names, id: number, name: string, at: number) => {
	const had = names.get(id);
	if (had === undefined || had.at <= at) names.set(id, { name: name.toLowerCase(), at });
};

/**
 * The latest name of repository `id`, refusing one another repository took as late or later: the log never says where `id` moved,
 * and writing both under one name would merge their rows.
 */
const named = (names: Names, id: number): string => {
	const had = names.get(id);
	if (had === undefined) throw new Error(`no entry names repository ${id}`);
	for (const [other, { name, at }] of names)
		if (other !== id && name === had.name && at >= had.at)
			throw new Error(`repository ${id} last went by ${name}, which repository ${other} took as late or later`);
	return had.name;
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
	/** The repositories among them whose breakages the sender may replace when another sent them. */
	maintains?: number[];
}

/** The sender of the breakages the Worker read from merged fixes' `## Caused by` lines itself. */
const INDEX_SENDER = 0;

/** When a repository's PR merged, in epoch milliseconds, if its archived reads say. */
type Merged = (repository: string, number: number) => number | null;

/** One breakage as the Worker kept it: the record and who sent it. */
interface Kept {
	b: BreakageRecord;
	sender: number;
	/** The latest known merge time of any fix that has held the row, so an undated fix in between hides no older one. */
	latest: number | null;
	/** When the fix naming the kept finder (and reviewer) merged. */
	found: Stamp;
	/** When the fix naming the kept severity merged. */
	severity: Stamp;
}

/**
 * When the fix naming a field merged (`at`, null when unknown) and the merge time an older fix must reach to replace it
 * (`cutoff`): an undated fix that takes a field stores no time but keeps the cutoff of the field it replaced.
 */
interface Stamp {
	at: number | null;
	cutoff: number | null;
}

const stamp = (at: number | null): Stamp => ({ at, cutoff: at });

/** A named incident's field and when the fix naming it merged. */
interface Field<T> extends Stamp {
	value: T | null;
}

/**
 * A named incident's field once a fix merged at `merged` names `value`: it replaces the kept one unless that came from a
 * later merge, falling back to log order where either time is unknown, and `over` (a takeover by authority) always wins,
 * keeping a value it leaves out only as an undated fallback. `took` says whether `value` replaced the kept one.
 */
function later<T>(
	value: T | null | undefined,
	merged: number | null,
	was: Field<T>,
	over: boolean,
): Field<T> & { took: boolean } {
	if (value == null) return over ? { value: was.value, ...stamp(null), took: false } : { ...was, took: false };
	if (over || was.value === null || was.cutoff === null || merged === null || merged >= was.cutoff)
		return { value, at: merged, cutoff: over ? merged : (merged ?? was.cutoff), took: true };
	return { ...was, took: false };
}

/**
 * Breakages merged by the Worker's rules (packages/web/src/records.ts's breakage upsert), since a later report of one
 * updates rather than replaces it: an incident keeps when it was first found and what earlier reports said that a later
 * one leaves out, a fix closing an incident drops its copy naming none, the Worker's own `## Caused by` read keeps its
 * copy over a host's, and only its sender, the Worker, or a maintainer replaces one.
 */
class Breakages {
	#kept = new Map<string, Kept>();

	static key = (b: BreakageRecord) =>
		JSON.stringify(
			b.incident === null ? [b.repository, b.culprit?.number ?? null, b.fix] : [b.repository, b.incident],
		);

	add(b: BreakageRecord, sender: number, maintains: boolean) {
		if (b.incident !== null && b.fix !== null) {
			// Only the copy's sender or a maintainer drops it, and only the index drops the index's own.
			const copy = Breakages.key({ ...b, incident: null });
			const twin = this.#kept.get(copy);
			if (
				twin !== undefined &&
				(maintains || twin.sender === sender) &&
				(twin.sender !== INDEX_SENDER || sender === INDEX_SENDER)
			) {
				this.#kept.delete(copy);
			}
		}
		if (b.incident === null)
			for (const { b: was } of this.#kept.values())
				if (
					was.repository === b.repository &&
					was.incident !== null &&
					was.culprit?.number === b.culprit?.number &&
					was.fix === b.fix
				)
					return;
		const key = Breakages.key(b);
		const had = this.#kept.get(key);
		const merged = b.fix === null ? null : this.#merged(b.repository, b.fix);
		const at = (value: unknown) => (value == null ? null : merged);
		if (had === undefined) {
			this.#kept.set(key, {
				b,
				sender,
				latest: merged,
				found: stamp(at(b.found)),
				severity: stamp(at(b.severity)),
			});
			return;
		}
		if (!(had.sender === sender || had.sender === INDEX_SENDER || maintains)) return;
		const was = had.b;
		const fields = (over: boolean) => {
			const found = later(b.found, merged, { value: was.found, ...had.found }, over);
			const severity = later(b.severity, merged, { value: was.severity ?? null, ...had.severity }, over);
			// A reviewer belongs to the finder that names it.
			const reviewer = (found.took ? b.reviewer : was.reviewer) ?? null;
			return {
				b: { found: found.value, reviewer, severity: severity.value },
				found: { at: found.at, cutoff: found.cutoff },
				severity: { at: severity.at, cutoff: severity.cutoff },
			};
		};
		// Among fixes of equal authority (the index's own read outranks a host's either way), a named incident belongs to
		// its latest-merged fix whatever order the log took them in, as the webhook keeps it: an older fix only adds its
		// finder and severity where they are newer and how early the incident was observed.
		const equal = (had.sender === INDEX_SENDER) === (sender === INDEX_SENDER);
		if (
			was.incident !== null &&
			b.fix !== was.fix &&
			equal &&
			merged !== null &&
			had.latest !== null &&
			merged < had.latest
		) {
			const f = fields(false);
			this.#kept.set(key, {
				...f,
				latest: had.latest,
				b: { ...was, ...f.b, at: Date.parse(was.at) <= Date.parse(b.at) ? was.at : b.at },
				sender: had.sender,
			});
			return;
		}
		const keep = had.sender === INDEX_SENDER && sender !== INDEX_SENDER;
		// The index's own read taking over a host's row restarts its merge order from that read.
		const over = had.sender !== INDEX_SENDER && sender === INDEX_SENDER;
		const named = was.incident !== null;
		const pick = <T>(next: T | null | undefined, old: T | null | undefined) =>
			keep ? old : named ? (next ?? old) : next;
		let culprit = keep ? was.culprit : (b.culprit ?? was.culprit);
		// The Worker's own read of the same culprit keeps the culprit record a host sent.
		if (b.culprit === null || (keep && was.culprit?.number !== b.culprit.number)) culprit = was.culprit;
		else if (sender === INDEX_SENDER && was.culprit?.number === b.culprit.number) culprit = was.culprit;
		const fix = keep ? was.fix : (b.fix ?? was.fix);
		const f = keep
			? {
					b: { found: was.found, reviewer: was.reviewer ?? null, severity: was.severity },
					found: had.found,
					severity: had.severity,
				}
			: named
				? fields(over)
				: {
						b: { found: b.found, reviewer: b.reviewer ?? null, severity: b.severity ?? null },
						found: stamp(at(b.found)),
						severity: stamp(at(b.severity)),
					};
		const next: BreakageRecord = {
			repository: b.repository,
			culprit,
			fix,
			incident: b.incident,
			...f.b,
			at: named ? (Date.parse(was.at) <= Date.parse(b.at) ? was.at : b.at) : keep ? was.at : b.at,
			// A replacement belongs to its fix: a different fix naming none clears it.
			replaces: (fix === was.fix ? pick(b.replaces, was.replaces) : b.replaces) ?? null,
		};
		this.#kept.set(key, {
			b: next,
			sender: keep ? had.sender : sender,
			latest: over
				? merged
				: fix === was.fix || merged === null
					? had.latest
					: Math.max(had.latest ?? merged, merged),
			found: f.found,
			severity: f.severity,
		});
	}

	#queued: (() => [BreakageRecord, number, boolean])[] = [];
	#merged: Merged = () => null;

	/**
	 * Merge a breakage once the whole posts log is read, in the order queued: a seeded one names its repository by ID
	 * alone, which a later post may be the first to name.
	 */
	queue(next: () => [BreakageRecord, number, boolean]) {
		this.#queued.push(next);
	}

	/** Merge everything queued, ordering an incident's fixes by when each merged where `merged` knows both. */
	settle(merged: Merged) {
		this.#merged = merged;
		for (const next of this.#queued.splice(0)) this.add(...next());
	}

	/** The merged rows, all stamped with `version`. */
	rows(version: number): rows.Rows {
		const kept = [...this.#kept.values()];
		const out = rows.records(
			{ records: [], breakages: kept.map(({ b }) => b) },
			{ person: "", githubId: null, host: BACKFILL_HOST },
		);
		const time = (ms: number | null) => (ms === null ? null : iso(ms));
		out.breakages = out.breakages!.map((row, i) => ({
			...row,
			found_merged: time(kept[i]!.found.at),
			severity_merged: time(kept[i]!.severity.at),
		}));
		return stamped(version, out);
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
function postRows(entry: Entry, names: Names, skipped: Record<string, number>, breakages: Breakages): rows.Rows {
	const context = (entry.context ?? {}) as PostContext;
	const maintains = (b: BreakageRecord) => {
		// A post from before the Worker recorded what its sender maintains replaced any breakage, as the Worker let it.
		if (context.maintains === undefined) return true;
		const id = context.repositories?.[b.repository];
		return id !== undefined && context.maintains.includes(id);
	};
	// A breakage merges by its repository's GitHub ID, under the latest name, as the Worker keyed it, so a repository
	// renamed between two reports of one incident keeps one row.
	const current = (b: BreakageRecord): BreakageRecord => {
		const id = context.repositories?.[b.repository];
		return id === undefined ? b : { ...b, repository: named(names, id) };
	};
	// The Worker names a sender by GitHub user ID alone; its login is not kept with the post.
	const sender: Sender = { person: "", githubId: context.sender ?? null, host: context.host ?? BACKFILL_HOST };
	const body = () => JSON.parse(entry.body as string) as Record<string, unknown>;
	switch (entry.kind) {
		case "records": {
			const value = body();
			const upload = parseUpload({
				...value,
				records: (value.records as Record<string, unknown>[]).map(upgradeRecord),
			});
			for (const b of upload.breakages)
				breakages.queue(() => [current(b), context.sender ?? INDEX_SENDER, maintains(b)]);
			return rows.records({ records: upload.records, breakages: [] }, sender);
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
		// A key the Worker reserved for a put that failed, which its replay skips.
		case "unsent":
			bump(skipped, "posts unsent");
			return {};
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
			if (table === "breakages") {
				for (const r of list)
					breakages.queue(() => [parseBreakage(seededBreakage(r, names)), r.sender as number, false]);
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
		head_repository: p.head.repo?.full_name.toLowerCase() ?? "",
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

/** The repository a run's results are posted under, as `/ingest/ci` maps them, less the run row itself. */
function resultRows(
	repository: string,
	attempt: string,
	{ branch, commit, at, tests, benchmarks }: Results,
): rows.Rows {
	const [runId, number] = attempt.split(":").map(Number) as [number, number];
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
			const root = artifact.name.replace(/^kixel-metrics-?/, "") || "kixel-metrics";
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
					// A measure two jobs both report keeps the later artifact's: one series point per attempt.
					for (const point of read)
						points.set(JSON.stringify([point.benchmark, point.measure, point.unit]), point);
				}
				if (junit !== null) {
					const { tests: read, failures } = archive.tests(junit, report.task, report.crate);
					charge(archive.storedTests(read, failures, key));
					// A test two jobs both ran keeps its worst status, as a test a job ran twice does.
					if (attempt.own)
						for (const test of read) {
							const key = JSON.stringify([test.task, test.crate, test.suite, test.test]);
							const had = tests.get(key);
							if (had === undefined || archive.RANK[test.status] > archive.RANK[had.status])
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
function replay(state: Replayed, entry: Entry, at: number, names: Names, id: number, skipped: Record<string, number>) {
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
			const matches = (key: string) =>
				gone.attempt === null ? key.startsWith(`${gone.id}:`) : key === attemptKey(gone.id, gone.attempt);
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
			replaySeed(state, entry, at, names, id, skipped);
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

function replaySeed(
	state: Replayed,
	entry: Entry,
	at: number,
	names: Names,
	id: number,
	skipped: Record<string, number>,
) {
	const { table } = entry.context as { table: string };
	const list = entry.body as Record<string, unknown>[];
	const seeds: Seeds = seedsOf.get(state) ?? { series: new Map(), runs: new Map(), points: [] };
	seedsOf.set(state, seeds);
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
		const pulls = [...(state.links.get(a.runId) ?? [])].sort((x, y) => x - y);
		const upload = parseCi({
			run: {
				repository,
				runId: a.runId,
				attempt: a.attempt,
				workflow: a.workflow,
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
	const names: Names = new Map();
	const breakages = new Breakages();
	const post = async (key: string, entry: Entry, version: number) => {
		try {
			await write(sink, report, stamped(version, postRows(entry, names, report.skipped, breakages)));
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
	// Each repository's merged PRs, by its GitHub ID, so breakages can order an incident's fixes.
	const merges = new Map<number, Map<number, number>>();
	// Each repository's keys are contiguous, as they share its prefix.
	let current = null as { id: number; state: Replayed; clock: (at: number) => number } | null;
	const finish = async () => {
		if (current === null) return;
		const { id, state } = current;
		settleSeeds(state, id, report.skipped);
		const times = new Map<number, number>();
		for (const [number, { row }] of state.pulls)
			if (typeof row.merged_at === "string") times.set(number, Date.parse(row.merged_at));
		// A repository with no merged PR may have no name, as one holding only quest snapshots.
		if (times.size > 0) merges.set(id, times);
		if (state.pulls.size + state.runs.size + state.results.size + state.gone.length > 0)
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
			current = {
				id,
				state: { pulls: new Map(), runs: new Map(), results: new Map(), links: new Map(), gone: [] },
				clock: clock(),
			};
		}
		try {
			const entry = await entryAt(source, key);
			replay(current.state, entry, current.clock(entry.at), names, id, report.skipped);
		} catch (error) {
			throw new Error(`${key}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
		}
	}
	await finish();
	// Breakages resolve names last, once both logs named every repository. Every pass replays the whole posts log, so its
	// merged set replaces every breakage an earlier pass imported: stamped with this pass's time, it outranks them while
	// every live row still outranks it, and once it is written the earlier passes' rows go, such as copies an incident
	// since superseded and rows under a name the repository left.
	const byName = new Map([...merges].map(([id, times]) => [named(names, id), times]));
	breakages.settle((repository, number) => byName.get(repository)?.get(number) ?? null);
	// Above every earlier pass's, even when the clock has stepped back since.
	const newest = await sink.newest("breakages");
	const version = Math.max(now, newest === null ? 0 : newest + HISTORY + 1);
	if (version - HISTORY >= Date.UTC(2000, 0, 1)) throw new Error("imported breakages have run into the live range");
	await write(sink, report, breakages.rows(version));
	bump(report.removed, "breakages");
	await sink.remove("breakages", `ingested_at < fromUnixTimestamp64Milli(toInt64(${version - HISTORY}), 'UTC')`);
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
	const report = await backfill(
		source,
		sink ?? { insert: async () => {}, remove: async () => {}, newest: async () => null },
	);
	await sink?.flush();
	console.log(JSON.stringify(report, null, "\t"));
	if (sink !== null) console.log(JSON.stringify(await totals(db), null, "\t"));
}
