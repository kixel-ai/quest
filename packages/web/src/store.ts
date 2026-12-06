import { PLANS } from "@kixel-ai/quest-core/core";
import * as coverage from "./coverage";

// A repository's own database: the SQLite of its `Repository` Durable Object, which holds its index rather than D1, so
// one repository's load never reaches the rest of the site. Its statements read as D1's do, and keep each table's
// `repository_id`, so a row read from it names its repository wherever its rows are merged with another's.

/** A value a statement binds or a row holds. */
export type Value = string | number | null | ArrayBuffer;

/** A statement as sent to the repository's object. */
export interface Query {
	sql: string;
	params: Value[];
	/** An exact indexed quest document read. Its SQL is an empty result on an older object. */
	questDocument?: { commit: string; path: string };
	/** A read of the index's coverage spans (src/coverage.ts). Its SQL is an empty result on an older object. */
	coverage?: true;
}

/** What a statement returned: its rows, and how many it changed. */
export interface Result<T = Record<string, unknown>> {
	results: T[];
	meta: { changes: number; last_row_id: number };
}

/** A statement on a repository's database, bound as D1's are. */
export interface Statement {
	readonly query: Query;
	bind(...values: unknown[]): Statement;
	first<T = Record<string, unknown>>(): Promise<T | null>;
	first<T = unknown>(column: string): Promise<T | null>;
	all<T = Record<string, unknown>>(): Promise<Result<T>>;
	run(): Promise<Result>;
}

/** A repository's database, answering statements as D1 does, a batch in one transaction. */
export interface Db {
	prepare(sql: string): Statement;
	batch<T = Record<string, unknown>>(statements: Statement[]): Promise<Result<T>[]>;
}

/** How a database runs statements: in order, in one transaction. */
type Runner = (queries: Query[]) => Promise<Result[]>;

/** A bound value as SQLite takes it, refusing what D1 would. */
export function value(v: unknown): Value {
	if (typeof v === "boolean") return v ? 1 : 0;
	if (v === null || typeof v === "string" || typeof v === "number" || v instanceof ArrayBuffer) return v;
	throw new TypeError(`a statement cannot bind ${v === undefined ? "undefined" : typeof v}`);
}

class Bound implements Statement {
	readonly #runner: Runner;

	constructor(
		runner: Runner,
		readonly query: Query,
	) {
		this.#runner = runner;
	}

	bind(...values: unknown[]): Statement {
		return new Bound(this.#runner, { sql: this.query.sql, params: values.map(value) });
	}

	async first<T>(column?: string): Promise<T | null> {
		const [result] = await this.#runner([this.query]);
		const row = result?.results[0];
		if (row === undefined) return null;
		return (column === undefined ? row : (row[column] ?? null)) as T;
	}

	async all<T>(): Promise<Result<T>> {
		const [result] = await this.#runner([this.query]);
		return result as Result<T>;
	}

	async run(): Promise<Result> {
		const [result] = await this.#runner([this.query]);
		return result as Result;
	}
}

/** A database whose statements `run` executes. */
function database(run: Runner): Db {
	return {
		prepare: (sql) => new Bound(run, { sql, params: [] }),
		batch: async <T>(statements: Statement[]) =>
			statements.length === 0 ? [] : ((await run(statements.map((s) => s.query))) as Result<T>[]),
	};
}

/**
 * Runs `queries` on an object's own SQLite in one transaction, but for a batch only of reads, which needs none: nothing
 * else runs in the object meanwhile.
 */
export function execute(storage: DurableObjectStorage, queries: Query[]): Result[] {
	const run = () =>
		queries.map((query) => {
			const cursor = storage.sql.exec(query.sql, ...query.params);
			const results = cursor.toArray();
			// `changes()` keeps the last write's count through any read after it, so a statement that wrote nothing is 0.
			const meta =
				cursor.rowsWritten === 0
					? { changes: 0, last_row_id: 0 }
					: storage.sql
							.exec<{ changes: number; last_row_id: number }>(
								"SELECT changes() AS changes, last_insert_rowid() AS last_row_id",
							)
							.one();
			return { results, meta: { changes: meta.changes, last_row_id: meta.last_row_id } };
		});
	return queries.every(reads) ? run() : storage.transactionSync(run);
}

/**
 * Whether a statement only reads: a `SELECT`, or a `WITH` leading one, naming no keyword that writes. A string or name
 * holding such a word counts as a write, which only costs the transaction a read would not need.
 */
function reads(query: Query): boolean {
	return (
		/^\s*(SELECT|WITH)\b/i.test(query.sql) && !/\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/i.test(query.sql)
	);
}

/** The object's own database, for the object that holds it. */
export function local(storage: DurableObjectStorage): Db {
	return database(async (queries) => execute(storage, queries));
}

/** What a repository's object answers statements with. */
export interface Holder {
	sql(queries: Query[]): Promise<Result[]>;
}

/** Repository `id`'s database, from outside its object: each statement or batch is one call to it. */
export function remote(holder: Holder): Db {
	return database((queries) => holder.sql(queries));
}

/** The index's tables, as each repository's object creates them; D1 kept them until they moved here. */
export const TABLES = [
	"quests",
	"pulls",
	"claims",
	"prompts",
	"prompt_defers",
	"card_skips",
	"card_answers",
	"taps",
	"own_pulls",
	"pull_heads",
	"quest_history",
] as const;

/** The index's schema: the tables D1 held, but for references to D1's own tables, and the open issues read since. */
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS github_webhook_routes (
	reset INTEGER NOT NULL,
	installation_id INTEGER NOT NULL,
	trigger TEXT NOT NULL,
	route TEXT NOT NULL,
	requests INTEGER NOT NULL,
	free INTEGER NOT NULL,
	PRIMARY KEY (reset, installation_id, trigger, route)
);

CREATE TABLE IF NOT EXISTS quests (
	repository_id INTEGER NOT NULL,
	path TEXT NOT NULL,
	-- The \`# \` heading as written, size included; null when the document has none.
	title TEXT,
	size TEXT,
	-- An epic still holds other quests, and milestones and the root always do.
	kind TEXT NOT NULL CHECK (kind IN ('quest', 'epic')),
	-- Blocked by its own or an ancestor's \`## Required\` or a future \`## Scheduled\`, or for an epic by its children.
	state TEXT NOT NULL CHECK (state IN ('ready', 'blocked')),
	-- Paths it waits on: its \`## Required\` targets, then an epic's children.
	requires TEXT NOT NULL,
	-- Its \`## Waiting\` items, as [{ party, text }].
	waits TEXT NOT NULL,
	hosts TEXT NOT NULL DEFAULT '[]',
	claimed INTEGER NOT NULL DEFAULT 0,
	claim_url TEXT,
	goal TEXT,
	plan TEXT,
	PRIMARY KEY (repository_id, path)
);
CREATE TABLE IF NOT EXISTS pulls (
	repository_id INTEGER NOT NULL,
	number INTEGER NOT NULL,
	title TEXT NOT NULL,
	url TEXT NOT NULL,
	author TEXT,
	base TEXT NOT NULL,
	head_ref TEXT NOT NULL,
	head_sha TEXT NOT NULL,
	-- The quest its head branch claims, when the branch is under \`quest/\`.
	quest TEXT,
	draft INTEGER NOT NULL,
	-- A session holds it with the \`quest:active\` label.
	held INTEGER NOT NULL,
	-- A draft whose body has a \`## Waiting\` section, handing it back, and that section's items as [{ party, text }].
	handed_back INTEGER NOT NULL,
	waits TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	reviews TEXT NOT NULL DEFAULT '[]',
	review_record TEXT,
	checks TEXT NOT NULL DEFAULT '{"state":null,"passed":0,"failing":[],"pending":[]}',
	auto_merge TEXT,
	merge_queue TEXT,
	landing_stopped TEXT,
	fork INTEGER NOT NULL DEFAULT 1,
	risk TEXT,
	signals INTEGER NOT NULL DEFAULT 0,
	summary TEXT,
	review TEXT,
	follow_ups TEXT,
	status TEXT,
	status_at INTEGER,
	marked_at INTEGER,
	open_pull TEXT,
	merges TEXT,
	size TEXT,
	local_reviews TEXT NOT NULL DEFAULT '[]',
	author_id INTEGER,
	-- The head of the posted run that applies to this one, with findings open or not, as \`rounds.counted\` finds it.
	review_head TEXT,
	PRIMARY KEY (repository_id, number)
);
CREATE INDEX IF NOT EXISTS pulls_head ON pulls (repository_id, head_sha);
-- Each open issue without the \`quest\` label, which \`/quest-import\` has yet to triage, as the sweep last listed them.
CREATE TABLE IF NOT EXISTS issues (
	repository_id INTEGER NOT NULL,
	number INTEGER NOT NULL,
	title TEXT NOT NULL,
	url TEXT NOT NULL,
	author TEXT,
	created_at TEXT NOT NULL,
	PRIMARY KEY (repository_id, number)
);
CREATE TABLE IF NOT EXISTS claims (
	repository_id INTEGER NOT NULL,
	branch TEXT NOT NULL,
	-- Its tip upstream; null when there is no such branch.
	tip TEXT,
	-- The earliest open PR from a branch of that name, from any head repository; null when none.
	pull INTEGER,
	-- Someone holds it: that PR, or a tip that is no merged PR's head.
	held INTEGER NOT NULL,
	PRIMARY KEY (repository_id, branch)
);
CREATE TABLE IF NOT EXISTS prompts (
	-- Never reused, so a page left open cannot answer a later prompt that took a deleted one's id.
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	repository_id INTEGER NOT NULL,
	-- The quest whose item it is, or the draft whose item it is; exactly one.
	quest TEXT,
	pull INTEGER,
	-- The item as written, which is also its identity: a reworded item is a new prompt.
	message TEXT NOT NULL,
	-- The choices offered, as [{ label, recommended }].
	options TEXT NOT NULL,
	-- Its place in \`quest waiting\`'s order.
	priority INTEGER,
	dependents INTEGER NOT NULL,
	ready INTEGER NOT NULL,
	position INTEGER NOT NULL,
	-- The quest or draft still holds the item; a quest's answered item outlives it for the decisions log.
	present INTEGER NOT NULL,
	-- The answer, as { choice, text }, and who gave it when; the person's id is kept though they leave.
	answer TEXT,
	answered_by INTEGER,
	answered_at INTEGER,
	-- A draft's answer whose comment was sent but not yet recorded, as { answer, person, send }.
	sending TEXT,
	decision INTEGER,
	recorded_at INTEGER,
	returned TEXT,
	kind TEXT NOT NULL DEFAULT 'decision',
	CHECK ((quest IS NULL) <> (pull IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS prompts_item ON prompts (repository_id, ifnull(quest, ''), ifnull(pull, 0), message);
-- The prompts still asked, which every page's inbox count reads.
CREATE INDEX IF NOT EXISTS prompts_waiting ON prompts (repository_id, present, answered_at);
-- A person's deferral of a waiting prompt, which keeps it out of their inbox and its counts until \`until\`, epoch ms.
CREATE TABLE IF NOT EXISTS prompt_defers (
	prompt INTEGER NOT NULL REFERENCES prompts (id) ON DELETE CASCADE,
	person INTEGER NOT NULL,
	until INTEGER NOT NULL,
	PRIMARY KEY (prompt, person)
);
CREATE TABLE IF NOT EXISTS card_skips (
	repository_id INTEGER NOT NULL,
	number INTEGER NOT NULL,
	skipped_by INTEGER,
	skipped_at INTEGER NOT NULL,
	PRIMARY KEY (repository_id, number)
);
CREATE TABLE IF NOT EXISTS card_answers (
	repository_id INTEGER NOT NULL,
	number INTEGER NOT NULL,
	card_head TEXT NOT NULL,
	-- The head the card's review record names: the card's head, or an earlier one whose diff it kept.
	reviewed TEXT NOT NULL,
	head TEXT NOT NULL,
	-- The quests the body's \`## Follow-ups\` linked that the tap answered, as a JSON array of paths.
	links TEXT NOT NULL,
	answered_by INTEGER,
	answered_at INTEGER NOT NULL,
	PRIMARY KEY (repository_id, number, head)
);
CREATE TABLE IF NOT EXISTS taps (
	repository_id INTEGER NOT NULL,
	number INTEGER NOT NULL,
	action TEXT NOT NULL CHECK (action IN ('merge', 'delete')),
	head TEXT NOT NULL,
	picked_at TEXT,
	github_id INTEGER NOT NULL,
	at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS taps_pull ON taps (repository_id, number);
-- A direct merge confirmed by GitHub, kept so closing reads can record its tap in the raw log.
CREATE TABLE IF NOT EXISTS card_merges (
	repository_id INTEGER NOT NULL,
	number INTEGER NOT NULL,
	head TEXT NOT NULL,
	github_id INTEGER NOT NULL,
	at INTEGER NOT NULL,
	PRIMARY KEY (repository_id, number)
);
CREATE TABLE IF NOT EXISTS own_pulls (
	repository_id INTEGER NOT NULL,
	number INTEGER NOT NULL,
	head TEXT NOT NULL,
	-- What it is, as the queue page names it, such as \`quest pin bump\`.
	kind TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	PRIMARY KEY (repository_id, number)
);
-- Each finished wait of a Merge tap, from when Merge taps could wait. Only \`retireIntents\` fills it, from an older
-- object's table; a PR's closing read logs its waits, which a reopened PR needs again at its next close.
CREATE TABLE IF NOT EXISTS merge_waits (
	repository_id INTEGER NOT NULL,
	number INTEGER NOT NULL,
	head TEXT NOT NULL,
	github_id INTEGER NOT NULL,
	state TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	ended_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS merge_waits_pull ON merge_waits (repository_id, number);
CREATE TABLE IF NOT EXISTS pull_heads (
	repository_id INTEGER NOT NULL,
	head_sha TEXT NOT NULL,
	number INTEGER NOT NULL,
	seen_at INTEGER,
	PRIMARY KEY (repository_id, head_sha, number)
);
CREATE TABLE IF NOT EXISTS quest_history (
	repository_id INTEGER NOT NULL,
	path TEXT NOT NULL,
	-- Epoch ms: when the index first saw it, first saw it ready, and saw it gone; null for what has not happened.
	seen_at INTEGER NOT NULL,
	ready_at INTEGER,
	gone_at INTEGER,
	-- 0 when it was already in the tree as this table began, so its times are only when the history did.
	observed INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS quest_history_current ON quest_history (repository_id, path) WHERE gone_at IS NULL;
CREATE INDEX IF NOT EXISTS quest_history_path ON quest_history (repository_id, path, seen_at);
-- The landing of each PR whose \`## Caused by\` lines the index appended to the posts log: its merge commit, or the
-- queue's commit of the head it landed while GitHub left it unmerged. A later read of that landing appends nothing,
-- while a landing after a reopen does, whatever the closed row from before the reopen says.
CREATE TABLE IF NOT EXISTS indexed_fixes (
	repository_id INTEGER NOT NULL,
	number INTEGER NOT NULL,
	landing TEXT NOT NULL,
	PRIMARY KEY (repository_id, number)
);
`;

/** The measurements rebuilt from the repository's log. */
export const METRIC_VIEWS = ["metric_points", "metric_series", "metric_runs", "test_results", "test_passes"] as const;

/** The measurements' schema, as D1 held it but for references to D1's own tables. */
export const METRICS = `
-- One benchmark's measure on one branch, in one unit; a fork's branch is named \`owner:branch\`. Its id is hashed from
-- that key (src/metrics.ts), so a replay names it as the first write did.
CREATE TABLE IF NOT EXISTS metric_series (
	id INTEGER PRIMARY KEY,
	repository_id INTEGER NOT NULL,
	branch TEXT NOT NULL,
	benchmark TEXT NOT NULL,
	measure TEXT NOT NULL,
	unit TEXT NOT NULL,
	-- Whether its branch was the repository's default when its points were written.
	main INTEGER NOT NULL DEFAULT 0,
	UNIQUE (repository_id, branch, main, benchmark, measure, unit)
);
CREATE TABLE IF NOT EXISTS metric_points (
	series_id INTEGER NOT NULL,
	run_id INTEGER NOT NULL,
	attempt INTEGER NOT NULL,
	artifact TEXT NOT NULL,
	sample INTEGER NOT NULL,
	commit_sha TEXT NOT NULL,
	-- When its run attempt started, epoch ms.
	at INTEGER NOT NULL,
	value REAL NOT NULL,
	lower REAL,
	upper REAL,
	PRIMARY KEY (series_id, run_id, attempt, artifact, sample)
);
CREATE INDEX IF NOT EXISTS metric_points_at ON metric_points (series_id, at);
CREATE INDEX IF NOT EXISTS metric_points_run ON metric_points (run_id, attempt);
-- Each finished run attempt that uploaded a \`kixel-metrics\` artifact: how many points it added, or why none were read.
CREATE TABLE IF NOT EXISTS metric_runs (
	repository_id INTEGER NOT NULL,
	run_id INTEGER NOT NULL,
	attempt INTEGER NOT NULL,
	branch TEXT NOT NULL,
	workflow_id INTEGER NOT NULL,
	workflow TEXT NOT NULL,
	head_sha TEXT NOT NULL,
	at INTEGER NOT NULL,
	points INTEGER NOT NULL,
	main INTEGER NOT NULL DEFAULT 0,
	error TEXT,
	PRIMARY KEY (repository_id, run_id, attempt)
);
CREATE INDEX IF NOT EXISTS metric_runs_source ON metric_runs (repository_id, branch, workflow_id, at);
-- Each test an attempt failed, by name and by the hash \`test_passes\` keeps a pass by.
CREATE TABLE IF NOT EXISTS test_results (
	repository_id INTEGER NOT NULL,
	run_id INTEGER NOT NULL,
	attempt INTEGER NOT NULL,
	artifact TEXT NOT NULL,
	test TEXT NOT NULL,
	passed INTEGER NOT NULL,
	at INTEGER NOT NULL,
	hash TEXT,
	PRIMARY KEY (repository_id, run_id, attempt, artifact, test)
);
CREATE INDEX IF NOT EXISTS test_results_at ON test_results (repository_id, at);
CREATE INDEX IF NOT EXISTS test_results_hash ON test_results (repository_id, artifact, hash);
-- The tests each artifact of an attempt passed, as the first 64 bits of each name's SHA-256 in hex, concatenated.
CREATE TABLE IF NOT EXISTS test_passes (
	repository_id INTEGER NOT NULL,
	run_id INTEGER NOT NULL,
	attempt INTEGER NOT NULL,
	artifact TEXT NOT NULL,
	hashes TEXT NOT NULL,
	at INTEGER NOT NULL,
	PRIMARY KEY (repository_id, run_id, attempt, artifact)
);
CREATE INDEX IF NOT EXISTS test_passes_at ON test_passes (repository_id, at);
-- Each finished run attempt whose artifacts were ingested.
CREATE TABLE IF NOT EXISTS judged_runs (
	repository_id INTEGER NOT NULL,
	id INTEGER NOT NULL,
	attempt INTEGER NOT NULL,
	PRIMARY KEY (repository_id, id, attempt)
) WITHOUT ROWID;
-- How far the views this object holds follow a stream of the raw store, and the entries a replay skipped (src/raw.ts).
CREATE TABLE IF NOT EXISTS raw_cursors (
	stream TEXT NOT NULL PRIMARY KEY,
	key TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS raw_skipped (
	stream TEXT NOT NULL,
	key TEXT NOT NULL,
	error TEXT NOT NULL,
	PRIMARY KEY (stream, key)
);
`;

/**
 * The record store's views of the repository, as its object derives them from the raw store's logs: its closed PRs,
 * Actions runs, review rounds, and quest days from its own log, and its sessions, breakages, and posted reviews from
 * the posts log. D1 kept them until they moved here.
 */
export const RECORD_TABLES = [
	"closed_pulls",
	"runs",
	"run_pulls",
	"review_runs",
	"review_rounds",
	"review_findings",
	"quest_days",
	"session_records",
	"session_pulls",
	"session_models",
	"session_times",
	"breakages",
	"review_records",
	"decision_records",
	"decision_record_disputes",
	"workflow_series",
	"workflow_points",
	"workflow_versions",
	"workflow_marks",
] as const;

/**
 * The record store's schema, as D1 held it, with the triggers that mark each PR whose workflow points a change needs
 * derived again, and the run reads waiting.
 */
export const RECORDS = `
CREATE TABLE IF NOT EXISTS closed_pulls (
	repository_id INTEGER NOT NULL,
	number INTEGER NOT NULL,
	title TEXT NOT NULL,
	url TEXT NOT NULL,
	author TEXT,
	base TEXT NOT NULL,
	head_ref TEXT NOT NULL,
	-- Its head when it closed, so a run read later on that commit, as a fork's GitHub links to no PR, still finds it.
	head_sha TEXT NOT NULL,
	quest TEXT,
	-- Epoch ms; merged_at and merge_sha are null for a PR closed without merging.
	created_at INTEGER NOT NULL,
	closed_at INTEGER NOT NULL,
	merged_at INTEGER,
	merge_sha TEXT,
	-- Its \`## Review\` record's risk tier and reason, and its \`## Models\` size; null where its body records none.
	tier TEXT,
	reason TEXT,
	size TEXT,
	-- Each submitted review, oldest first, as [{ reviewer, state, at, commit }].
	reviews TEXT NOT NULL,
	-- How long it sat picked or queued before it merged or left, in ms.
	queued_ms INTEGER NOT NULL,
	-- What it reverts, as JSON arrays: the PRs its body names, and the commits, whose PRs a query finds by their merge,
	-- so a revert read before its culprit still names it.
	reverts TEXT NOT NULL,
	reverted_commits TEXT NOT NULL,
	merged_class TEXT,
	summary TEXT,
	paths TEXT,
	reviewers TEXT,
	tapped_by INTEGER,
	ready_at INTEGER,
	picked_at INTEGER,
	recorded_class TEXT,
	posted_risk INTEGER NOT NULL DEFAULT 0,
	author_id INTEGER,
	-- 1 when it adds to the plans directory, a new or moved quest or a line in one, which no tier lands on its own; 0 when
	-- not; null when its paths are unread.
	plans_added INTEGER,
	PRIMARY KEY (repository_id, number)
);
CREATE INDEX IF NOT EXISTS closed_pulls_head_sha ON closed_pulls (repository_id, head_sha);
CREATE INDEX IF NOT EXISTS closed_pulls_merge_sha ON closed_pulls (repository_id, merge_sha);
-- The PRs merged into a base in order, which a red run's culprit is found among.
CREATE INDEX IF NOT EXISTS closed_pulls_base_merged ON closed_pulls (repository_id, base, merged_at);
-- The PRs that closed in a span, which every page's counts and the factory's report read.
CREATE INDEX IF NOT EXISTS closed_pulls_closed ON closed_pulls (closed_at);
CREATE TABLE IF NOT EXISTS runs (
	repository_id INTEGER NOT NULL,
	id INTEGER NOT NULL,
	attempt INTEGER NOT NULL,
	workflow TEXT NOT NULL,
	event TEXT NOT NULL,
	head_branch TEXT,
	-- 1 when it ran on its repository's default branch as first read, kept through a later rename of that branch.
	on_default INTEGER NOT NULL,
	head_sha TEXT NOT NULL,
	-- Null until the run completes.
	conclusion TEXT,
	-- When the attempt started, epoch ms.
	started_at INTEGER NOT NULL,
	runner_ms INTEGER NOT NULL,
	-- Its jobs, as [{ name, runner, labels, started, completed, conclusion, failed }], \`failed\` whether it failed on
	-- its own rather than being killed or cancelled, as \`jobs.failedOnItsOwn\` judges it: from annotations only on a
	-- failed or cancelled push run on the default branch, the only run a read keeps them for, and from its conclusion alone on any
	-- other. Rows seeded before the raw log have none.
	jobs TEXT NOT NULL,
	workflow_id INTEGER,
	-- Its check suite, the same for every attempt; null for a row derived before it was kept, until a read or rebuild.
	check_suite_id INTEGER,
	PRIMARY KEY (repository_id, id, attempt)
);
CREATE INDEX IF NOT EXISTS runs_head ON runs (repository_id, head_sha);
CREATE INDEX IF NOT EXISTS runs_pushed ON runs (repository_id, id) WHERE event = 'push' AND on_default = 1;
-- Each workflow's default-branch runs by start, which a failed job's last pass reads within its window.
CREATE INDEX IF NOT EXISTS runs_window ON runs (repository_id, workflow_id, started_at) WHERE on_default = 1;
CREATE INDEX IF NOT EXISTS runs_scheduled ON runs (repository_id, workflow_id, id DESC, attempt DESC)
	WHERE on_default = 1 AND event = 'schedule' AND workflow_id IS NOT NULL;
-- The runs that started in a span, which the factory's runner time reads.
CREATE INDEX IF NOT EXISTS runs_started ON runs (repository_id, started_at);
CREATE TABLE IF NOT EXISTS run_pulls (
	repository_id INTEGER NOT NULL,
	id INTEGER NOT NULL,
	number INTEGER NOT NULL,
	PRIMARY KEY (repository_id, id, number)
);
CREATE INDEX IF NOT EXISTS run_pulls_pull ON run_pulls (repository_id, number);
CREATE TABLE IF NOT EXISTS review_runs (
	repository_id INTEGER NOT NULL,
	id INTEGER NOT NULL,
	attempt INTEGER NOT NULL,
	number INTEGER,
	reviewer TEXT NOT NULL,
	harness TEXT,
	model TEXT,
	effort TEXT,
	input INTEGER,
	cache_read INTEGER,
	cache_write INTEGER,
	output INTEGER,
	cost REAL,
	-- When the attempt started, epoch ms.
	at INTEGER NOT NULL,
	PRIMARY KEY (repository_id, id, attempt)
);
CREATE INDEX IF NOT EXISTS review_runs_pull ON review_runs (repository_id, number);
CREATE TABLE IF NOT EXISTS review_rounds (
	repository_id INTEGER NOT NULL,
	number INTEGER NOT NULL,
	-- Unique within the PR: \`github:<review id>\` for an online review.
	id TEXT NOT NULL,
	-- \`forge\` for an online reviewer's, which the repository's log derives, or \`post\` for one \`quest review\` posted.
	origin TEXT NOT NULL,
	-- Who reviewed: an online reviewer's GitHub login without \`[bot]\`, such as \`coderabbitai\`.
	reviewer TEXT NOT NULL,
	-- The seat, when known: an online review's are on its run, in \`review_runs\`.
	harness TEXT,
	model TEXT,
	effort TEXT,
	-- The commit it reviewed.
	head TEXT,
	-- Its place among this reviewer's rounds on the PR, from 1.
	round INTEGER NOT NULL,
	-- When it was submitted, epoch ms.
	at INTEGER NOT NULL,
	seat TEXT,
	session TEXT,
	score INTEGER,
	rationale TEXT,
	record TEXT,
	PRIMARY KEY (repository_id, number, id)
);
CREATE TABLE IF NOT EXISTS review_findings (
	repository_id INTEGER NOT NULL,
	number INTEGER NOT NULL,
	-- Unique within the PR: \`github:<comment id>\` for an online reviewer's thread.
	id TEXT NOT NULL,
	origin TEXT NOT NULL,
	-- The \`review_rounds\` row that raised it.
	round_id TEXT NOT NULL,
	path TEXT,
	start_line INTEGER,
	end_line INTEGER,
	-- Lowercase, as the reviewer named it, such as \`major\`; null when it names none.
	severity TEXT,
	title TEXT,
	outcome TEXT NOT NULL,
	-- The start of the reply that settled it, when one did.
	reason TEXT,
	PRIMARY KEY (repository_id, number, id)
);
-- Each round's findings, which every round's tally on a card and the factory read.
CREATE INDEX IF NOT EXISTS review_findings_round ON review_findings (repository_id, number, round_id);
CREATE TABLE IF NOT EXISTS quest_days (
	repository_id INTEGER NOT NULL,
	-- The UTC day, as \`2030-03-04\`.
	day TEXT NOT NULL,
	-- The directory under \`quest/\`, such as \`m0\`; empty for a quest directly in \`quest/\`.
	milestone TEXT NOT NULL,
	-- As the home page counts quests: claimed, waiting, ready, or blocked. Empty, with an empty size and no quests, on
	-- the row each milestone the tree held that day has, so one with nothing open counts zero rather than nothing.
	state TEXT NOT NULL,
	-- Its title's size; empty for none.
	size TEXT NOT NULL,
	quests INTEGER NOT NULL,
	UNIQUE (repository_id, day, milestone, state, size)
);
CREATE TABLE IF NOT EXISTS session_records (
	harness TEXT NOT NULL,
	session TEXT NOT NULL,
	repository_id INTEGER NOT NULL,
	-- The person whose token sent it; only they may replace it.
	sender INTEGER NOT NULL,
	parent TEXT,
	branch TEXT,
	quest TEXT,
	role TEXT NOT NULL,
	-- At API list price in USD, and false when that is a lower bound.
	cost REAL NOT NULL,
	complete INTEGER NOT NULL,
	-- Its first and last request, epoch ms.
	started_at INTEGER NOT NULL,
	ended_at INTEGER NOT NULL,
	-- How many PRs share its cost, each an equal part.
	pulls INTEGER NOT NULL,
	-- The record exactly as sent, so a question its columns do not answer still has the data.
	record TEXT NOT NULL,
	received_at INTEGER NOT NULL,
	-- The label of the token that sent it, its host.
	host TEXT,
	PRIMARY KEY (harness, session)
);
CREATE INDEX IF NOT EXISTS session_records_host ON session_records (sender, host, repository_id);
CREATE INDEX IF NOT EXISTS session_records_parent ON session_records (harness, parent);
CREATE INDEX IF NOT EXISTS session_records_repository ON session_records (repository_id, started_at);
CREATE TABLE IF NOT EXISTS session_pulls (
	harness TEXT NOT NULL,
	session TEXT NOT NULL,
	repository_id INTEGER NOT NULL,
	number INTEGER NOT NULL,
	PRIMARY KEY (harness, session, number)
);
CREATE INDEX IF NOT EXISTS session_pulls_pull ON session_pulls (repository_id, number);
CREATE TABLE IF NOT EXISTS session_models (
	harness TEXT NOT NULL,
	session TEXT NOT NULL,
	model TEXT,
	effort TEXT,
	input INTEGER NOT NULL,
	cache_write INTEGER NOT NULL,
	cache_read INTEGER NOT NULL,
	output INTEGER NOT NULL,
	cost REAL NOT NULL,
	complete INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS session_models_session ON session_models (harness, session);
CREATE TABLE IF NOT EXISTS session_times (
	harness TEXT NOT NULL,
	session TEXT NOT NULL,
	axis TEXT NOT NULL,
	ms INTEGER NOT NULL,
	tokens INTEGER,
	PRIMARY KEY (harness, session, axis)
);
CREATE TABLE IF NOT EXISTS breakages (
	repository_id INTEGER NOT NULL,
	key TEXT NOT NULL,
	-- Null only for an incident whose culprit is not known yet.
	culprit INTEGER,
	fix INTEGER,
	incident TEXT,
	found TEXT,
	-- What the culprit's body records of how it was made and checked, as Quest's \`Culprit\` JSON.
	culprit_record TEXT,
	-- When it was found, epoch ms.
	at INTEGER NOT NULL,
	-- Who sent it: a person's GitHub ID, or 0 for the index's own reading of the fix's description.
	sender INTEGER NOT NULL,
	received_at INTEGER NOT NULL,
	PRIMARY KEY (repository_id, key)
);
CREATE INDEX IF NOT EXISTS breakages_culprit ON breakages (repository_id, culprit);
CREATE TABLE IF NOT EXISTS review_records (
	repository_id INTEGER NOT NULL,
	number INTEGER NOT NULL,
	id TEXT NOT NULL,
	head TEXT NOT NULL,
	base_ref TEXT NOT NULL,
	-- The merge base the run diffed the head from.
	base TEXT NOT NULL,
	tier TEXT NOT NULL,
	reason TEXT NOT NULL,
	-- The classifier's own tier, lower when a reviewer raised it.
	classified TEXT NOT NULL,
	class TEXT,
	-- The classifier's seat and session; null when a path held high or the default set the tier.
	classifier_harness TEXT,
	classifier_model TEXT,
	classifier_effort TEXT,
	classifier_session TEXT,
	-- One of quest's \`RUN_OUTCOMES\`.
	outcome TEXT NOT NULL,
	-- Who posted it, and whether the Worker considered them a writer when they did.
	sender INTEGER NOT NULL,
	writer INTEGER NOT NULL,
	-- When it was accepted, epoch ms.
	at INTEGER NOT NULL,
	risk_file TEXT,
	PRIMARY KEY (repository_id, number, id)
);
CREATE INDEX IF NOT EXISTS review_records_latest ON review_records (repository_id, number, writer, at);
-- A decision an agent made, as \`quest\` posts it: who decided under which experiment arm, whether the maintainer saw it,
-- how they answered, and what they carried. A resend by its sender replaces its row, so each counts once. The posts log
-- keeps the whole post.
CREATE TABLE IF NOT EXISTS decision_records (
	-- What its disputes name it by, since a session's name is as long as its sender made it and each dispute would repeat it.
	id INTEGER PRIMARY KEY,
	repository_id INTEGER NOT NULL,
	-- The deciding session, as its actor's harness names it, and the decision's place in it from 1, asked and unasked
	-- decisions numbering apart.
	harness TEXT NOT NULL,
	session TEXT NOT NULL,
	surfaced INTEGER NOT NULL,
	idx INTEGER NOT NULL,
	-- The PR it concerns; null for a decision made before one existed.
	number INTEGER,
	-- When it was decided, epoch ms.
	at INTEGER NOT NULL,
	title TEXT NOT NULL,
	role TEXT NOT NULL,
	model TEXT NOT NULL,
	effort TEXT NOT NULL,
	arm TEXT,
	cohort TEXT,
	category TEXT NOT NULL,
	recommended TEXT,
	picked TEXT,
	-- How the maintainer answered, null until observed; and what became of the work afterwards, which nothing sets.
	answer TEXT,
	outcome TEXT,
	-- The maintainer's load when it was decided: the prompts the PR had put to them, its open \`## Waiting\` items, and how
	-- long the answer took in milliseconds, null for a decision nobody was asked.
	prompts INTEGER NOT NULL,
	waiting INTEGER NOT NULL,
	answer_ms INTEGER,
	rules_version TEXT NOT NULL,
	sender INTEGER NOT NULL,
	-- When it was accepted, epoch ms.
	received_at INTEGER NOT NULL,
	UNIQUE (repository_id, harness, session, surfaced, idx)
);
CREATE INDEX IF NOT EXISTS decision_records_pull ON decision_records (repository_id, number);
-- The ruling on each finding a \`review-dispute\` decision settled, and whom it sided with, by the reviewer's seat and the writer's.
CREATE TABLE IF NOT EXISTS decision_record_disputes (
	decision INTEGER NOT NULL,
	-- Its place among the decision's disputes, from 1.
	position INTEGER NOT NULL,
	round_id TEXT NOT NULL,
	finding INTEGER NOT NULL,
	reviewer_harness TEXT NOT NULL,
	reviewer_model TEXT NOT NULL,
	reviewer_effort TEXT NOT NULL,
	writer_harness TEXT NOT NULL,
	writer_model TEXT NOT NULL,
	writer_effort TEXT NOT NULL,
	ruled_by TEXT NOT NULL,
	sided_with TEXT NOT NULL,
	sender INTEGER NOT NULL,
	PRIMARY KEY (decision, position)
);
CREATE TABLE IF NOT EXISTS workflow_series (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	repository_id INTEGER NOT NULL,
	axis TEXT NOT NULL,
	measure TEXT NOT NULL,
	unit TEXT NOT NULL,
	grouping TEXT NOT NULL,
	UNIQUE (repository_id, axis, measure, unit, grouping)
);
CREATE TABLE IF NOT EXISTS workflow_points (
	series_id INTEGER NOT NULL,
	repository_id INTEGER NOT NULL,
	subject TEXT NOT NULL,
	-- The PR it belongs to: the merged PR it measures, or an escaped bug's culprit; null for a snapshot and a bug whose
	-- culprit is not known.
	pull INTEGER,
	-- Epoch ms: the PR's merge, the bug's finding, or the snapshot's taking.
	at INTEGER NOT NULL,
	value REAL NOT NULL,
	PRIMARY KEY (series_id, subject)
);
CREATE INDEX IF NOT EXISTS workflow_points_at ON workflow_points (series_id, at);
CREATE INDEX IF NOT EXISTS workflow_points_pull ON workflow_points (repository_id, pull);
-- What the derivation read when it last derived every merged PR, so one that reads more derives them all again.
CREATE TABLE IF NOT EXISTS workflow_versions (
	repository_id INTEGER PRIMARY KEY,
	version INTEGER NOT NULL
);
-- Each PR whose points a change needs derived again, 0 for the escaped bugs.
CREATE TABLE IF NOT EXISTS workflow_marks (
	id INTEGER PRIMARY KEY,
	repository_id INTEGER NOT NULL,
	number INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS workflow_marks_repository ON workflow_marks (repository_id, id);
CREATE TRIGGER IF NOT EXISTS workflow_closed_insert AFTER INSERT ON closed_pulls BEGIN
	INSERT INTO workflow_marks (repository_id, number) VALUES (NEW.repository_id, NEW.number), (NEW.repository_id, 0);
END;
CREATE TRIGGER IF NOT EXISTS workflow_closed_update AFTER UPDATE ON closed_pulls BEGIN
	INSERT INTO workflow_marks (repository_id, number) VALUES (NEW.repository_id, NEW.number), (NEW.repository_id, 0);
	INSERT INTO workflow_marks (repository_id, number) SELECT OLD.repository_id, value FROM json_each(OLD.reverts);
	INSERT INTO workflow_marks (repository_id, number) SELECT y.repository_id, y.number FROM json_each(OLD.reverted_commits) j
	JOIN closed_pulls y ON y.repository_id = OLD.repository_id AND y.merge_sha = j.value;
END;
CREATE TRIGGER IF NOT EXISTS workflow_closed_delete AFTER DELETE ON closed_pulls BEGIN
	INSERT INTO workflow_marks (repository_id, number) VALUES (OLD.repository_id, OLD.number), (OLD.repository_id, 0);
	INSERT INTO workflow_marks (repository_id, number) SELECT OLD.repository_id, value FROM json_each(OLD.reverts);
	INSERT INTO workflow_marks (repository_id, number) SELECT y.repository_id, y.number FROM json_each(OLD.reverted_commits) j
	JOIN closed_pulls y ON y.repository_id = OLD.repository_id AND y.merge_sha = j.value;
END;
CREATE TRIGGER IF NOT EXISTS workflow_session_insert AFTER INSERT ON session_pulls BEGIN
	INSERT INTO workflow_marks (repository_id, number) VALUES (NEW.repository_id, NEW.number);
END;
CREATE TRIGGER IF NOT EXISTS workflow_session_delete AFTER DELETE ON session_pulls BEGIN
	INSERT INTO workflow_marks (repository_id, number) VALUES (OLD.repository_id, OLD.number);
END;
CREATE TRIGGER IF NOT EXISTS workflow_child_insert AFTER INSERT ON session_records WHEN NEW.parent IS NOT NULL BEGIN
	INSERT INTO workflow_marks (repository_id, number)
	SELECT repository_id, number FROM session_pulls WHERE harness = NEW.harness AND session = NEW.parent;
END;
CREATE TRIGGER IF NOT EXISTS workflow_child_update AFTER UPDATE ON session_records
WHEN NEW.parent IS NOT NULL OR OLD.parent IS NOT NULL BEGIN
	INSERT INTO workflow_marks (repository_id, number)
	SELECT repository_id, number FROM session_pulls WHERE harness = NEW.harness AND session IN (NEW.parent, OLD.parent);
END;
CREATE TRIGGER IF NOT EXISTS workflow_child_delete AFTER DELETE ON session_records WHEN OLD.parent IS NOT NULL BEGIN
	INSERT INTO workflow_marks (repository_id, number)
	SELECT repository_id, number FROM session_pulls WHERE harness = OLD.harness AND session = OLD.parent;
END;
CREATE TRIGGER IF NOT EXISTS workflow_breakage_insert AFTER INSERT ON breakages BEGIN
	INSERT INTO workflow_marks (repository_id, number)
	SELECT NEW.repository_id, value FROM json_each(json_array(0, NEW.culprit, NEW.fix)) WHERE value IS NOT NULL;
END;
CREATE TRIGGER IF NOT EXISTS workflow_breakage_update AFTER UPDATE ON breakages BEGIN
	INSERT INTO workflow_marks (repository_id, number)
	SELECT NEW.repository_id, value FROM json_each(json_array(0, NEW.culprit, NEW.fix, OLD.culprit, OLD.fix))
	WHERE value IS NOT NULL;
END;
CREATE TRIGGER IF NOT EXISTS workflow_breakage_delete AFTER DELETE ON breakages BEGIN
	INSERT INTO workflow_marks (repository_id, number)
	SELECT OLD.repository_id, value FROM json_each(json_array(0, OLD.culprit, OLD.fix)) WHERE value IS NOT NULL;
END;
CREATE TRIGGER IF NOT EXISTS workflow_run_insert AFTER INSERT ON runs WHEN NEW.event = 'push' AND NEW.on_default = 1 BEGIN
	INSERT INTO workflow_marks (repository_id, number) VALUES (NEW.repository_id, 0);
END;
CREATE TRIGGER IF NOT EXISTS workflow_run_update AFTER UPDATE ON runs WHEN NEW.event = 'push' AND NEW.on_default = 1 BEGIN
	INSERT INTO workflow_marks (repository_id, number) VALUES (NEW.repository_id, 0);
END;
CREATE TRIGGER IF NOT EXISTS workflow_run_delete AFTER DELETE ON runs WHEN OLD.event = 'push' AND OLD.on_default = 1 BEGIN
	INSERT INTO workflow_marks (repository_id, number) VALUES (OLD.repository_id, 0);
END;
CREATE TRIGGER IF NOT EXISTS workflow_review_record_insert AFTER INSERT ON review_records BEGIN
	INSERT INTO workflow_marks (repository_id, number) VALUES (NEW.repository_id, NEW.number);
END;
CREATE TRIGGER IF NOT EXISTS workflow_review_record_delete AFTER DELETE ON review_records BEGIN
	INSERT INTO workflow_marks (repository_id, number) VALUES (OLD.repository_id, OLD.number);
END;
CREATE TRIGGER IF NOT EXISTS workflow_review_round_insert AFTER INSERT ON review_rounds WHEN NEW.origin = 'post' BEGIN
	INSERT INTO workflow_marks (repository_id, number) VALUES (NEW.repository_id, NEW.number);
END;
CREATE TRIGGER IF NOT EXISTS workflow_review_round_update AFTER UPDATE ON review_rounds WHEN NEW.origin = 'post' BEGIN
	INSERT INTO workflow_marks (repository_id, number) VALUES (NEW.repository_id, NEW.number);
END;
CREATE TRIGGER IF NOT EXISTS workflow_review_round_delete AFTER DELETE ON review_rounds WHEN OLD.origin = 'post' BEGIN
	INSERT INTO workflow_marks (repository_id, number) VALUES (OLD.repository_id, OLD.number);
END;
CREATE TRIGGER IF NOT EXISTS workflow_review_finding_insert AFTER INSERT ON review_findings WHEN NEW.origin = 'post' BEGIN
	INSERT INTO workflow_marks (repository_id, number) VALUES (NEW.repository_id, NEW.number);
END;
CREATE TRIGGER IF NOT EXISTS workflow_review_finding_update AFTER UPDATE ON review_findings WHEN NEW.origin = 'post' BEGIN
	INSERT INTO workflow_marks (repository_id, number) VALUES (NEW.repository_id, NEW.number);
END;
CREATE TRIGGER IF NOT EXISTS workflow_review_finding_delete AFTER DELETE ON review_findings WHEN OLD.origin = 'post' BEGIN
	INSERT INTO workflow_marks (repository_id, number) VALUES (OLD.repository_id, OLD.number);
END;
-- The Actions run reads waiting, oldest first, each kept once by its key; \`version\` is bumped each time it is enqueued
-- again, so a read that began before that leaves it for another, and \`due\` is when a failed one is tried again.
-- \`failed_at\` is when it first failed since it last succeeded, and \`known\` what its last failure learnt of the attempt
-- (a JSON \`Known\`). \`parked\` marks the read of a default-branch attempt given up on, kept with \`due\` a year out so a
-- Worker from before it, which holds a release while any row waits and tries none before its \`due\`, still holds it.
-- \`open\` adds the last three to older tables.
CREATE TABLE IF NOT EXISTS run_reads (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	key TEXT NOT NULL UNIQUE,
	read TEXT NOT NULL,
	version INTEGER NOT NULL DEFAULT 0,
	due INTEGER NOT NULL,
	failed_at INTEGER,
	parked INTEGER NOT NULL DEFAULT 0,
	known TEXT
);
-- The run attempts whose reads were given up after failing for a day, each until a read of it succeeds or a maintainer
-- clears it: why, what it was on GitHub when last seen (\`status\`, \`conclusion\`, \`updated_at\`),
-- its triggering event, and whether it held releases when given up (\`main\`).
CREATE TABLE IF NOT EXISTS run_unread (
	run_id INTEGER NOT NULL,
	attempt INTEGER NOT NULL,
	branch TEXT NOT NULL,
	workflow TEXT NOT NULL,
	main INTEGER NOT NULL,
	error TEXT NOT NULL,
	given_up_at INTEGER NOT NULL,
	status TEXT,
	conclusion TEXT,
	updated_at TEXT NOT NULL,
	event TEXT,
	-- When the attempt started, as GitHub last reported it; null where it did not say.
	started_at TEXT,
	-- A maintainer cleared it: it holds nothing and is not listed, but is kept so the daily pass leaves it be.
	cleared INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (run_id, attempt)
);
`;

/** The alert incidents the repository's alerts log derives (src/incidents.ts), with each one's latest samples. */
export const ALERT_VIEWS = ["alerts", "alert_samples"] as const;

/**
 * The alerts log's views. An incident is keyed by who raised it, `namespace` (`ext` for a key's post, or a built-in
 * producer), its `source`, and its `fingerprint`, as separate columns, so no two sources' fingerprints meet; at most one
 * incident of a key is unresolved.
 */
export const ALERTS = `
CREATE TABLE IF NOT EXISTS alerts (
	id TEXT NOT NULL PRIMARY KEY,
	repository_id INTEGER NOT NULL,
	namespace TEXT NOT NULL,
	source TEXT NOT NULL,
	fingerprint TEXT NOT NULL,
	env TEXT NOT NULL,
	severity TEXT NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
	title TEXT NOT NULL,
	url TEXT,
	-- open, linked, muted, or resolved.
	status TEXT NOT NULL,
	hit_count INTEGER NOT NULL,
	first_seen_at INTEGER NOT NULL,
	last_seen_at INTEGER NOT NULL,
	-- When its status last changed, and the GitHub id of who changed it; null for a hit or a producer.
	status_at INTEGER NOT NULL,
	status_by INTEGER,
	linked_fix_pr INTEGER,
	linked_quest_pr INTEGER,
	linked_quest TEXT,
	linked_prompt TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS alerts_unresolved ON alerts (namespace, source, fingerprint) WHERE status != 'resolved';
CREATE INDEX IF NOT EXISTS alerts_key ON alerts (namespace, source, fingerprint, last_seen_at);
-- An incident's latest hits, each by the key of its entry in the alerts log, its detail cut short when long.
CREATE TABLE IF NOT EXISTS alert_samples (
	alert_id TEXT NOT NULL,
	key TEXT NOT NULL,
	at INTEGER NOT NULL,
	occurred_at TEXT,
	env TEXT NOT NULL,
	severity TEXT NOT NULL,
	title TEXT NOT NULL,
	detail TEXT NOT NULL,
	truncated INTEGER NOT NULL,
	url TEXT,
	metadata TEXT,
	PRIMARY KEY (alert_id, key)
) WITHOUT ROWID;
`;

/**
 * Columns the record views and the index gained after objects had created them, which `CREATE TABLE IF NOT EXISTS` leaves out: each
 * is added where its table lacks it, so an object made before and one made after hold the same tables. A `fill` gives
 * the statement, on the table it names, that infers the column for rows written without it.
 */
const ADDED: [
	table: (typeof RECORD_TABLES)[number] | "pulls",
	name: string,
	type: string,
	fill?: (table: string) => string,
][] = [
	["pulls", "review_head", "TEXT"],
	// A writer flag from a review recorded before GitHub push access was checked cannot govern a merge.
	["review_records", "push_verified", "INTEGER NOT NULL DEFAULT 0"],
	// What a posted run holds past the columns beside it, exactly as parsed, as JSON: its rounds and calibration fields
	// as it was posted with them, since a later run sending one of its rounds again replaces that round's rows.
	["review_records", "run", "TEXT"],
	// A posted round's low-severity notes as JSON, which gate nothing and so are no findings; null where it sent none.
	["review_rounds", "notes", "TEXT"],
	// A posted finding's full text; null where its round sent only titles.
	["review_findings", "body", "TEXT"],
	// What a fix's `## Caused by` line says past its finder: the reviewer a `reviewer` finder names, how far the
	// regression reached, and the closed fix it redoes.
	["breakages", "reviewer", "TEXT"],
	["breakages", "severity", "TEXT"],
	["breakages", "replaces", "INTEGER"],
	// Why the queue would refuse its description's `## Caused by` lines now, empty when it would not, and null for a row
	// not read since the column was added.
	["pulls", "caused_by", "TEXT"],
	// A run's check suite, which an Actions suite's read looks up to tell a known push run from a nightly's rerun.
	["runs", "check_suite_id", "INTEGER"],
	// Whether a closed PR adds to plans. One whose whole path list names no plan adds none, so only one that touched
	// plans, or whose paths are unread, waits for its next full read, sparing a re-read of every closed PR.
	[
		"closed_pulls",
		"plans_added",
		"INTEGER",
		(table) => `UPDATE ${table} SET plans_added = 0 WHERE plans_added IS NULL AND paths IS NOT NULL
			AND NOT EXISTS (SELECT 1 FROM json_each(paths) WHERE substr(value, 1, ${PLANS.length}) = '${PLANS}')`,
	],
];

/**
 * The statements that infer, in table `into`, which `has` the columns of, each column a seed of `table` holding only
 * `seeded` was written before {@link ADDED} gave it, so a rebuild from that seed keeps what the object's fill gave.
 */
export function seedFills(table: string, seeded: string[], has: Set<string>, into: string): string[] {
	return ADDED.flatMap(([on, name, , fill]) =>
		on === table && fill !== undefined && has.has(name) && !seeded.includes(name) ? [fill(into)] : [],
	);
}

/**
 * Notes when the rows were copied from D1, whether those the deploy window left there were caught up since, and the
 * rows the copy took that the catch-up's look back by {@link SKEW} finds again, as JSON keys, so it takes only new ones,
 * with each own pull request's head and each untied quest prompt as copied, {@link HEAD}'s and {@link UNTIED}'s keys;
 * and how many prompts it took, since only a copied
 * prompt can be answered on a decision pull request the catch-up then ties to it.
 */
const MOVED = `CREATE TABLE IF NOT EXISTS index_moved (copied_at INTEGER NOT NULL, caught_up INTEGER NOT NULL,
	recent TEXT NOT NULL DEFAULT '[]', prompts INTEGER NOT NULL DEFAULT 0)`;

/** A row of `table` as D1 holds it, as a key the copy and the catch-up compare. */
const key = (table: string, row: Record<string, unknown>) => `${table} ${JSON.stringify(row)}`;

/** The table name under which `recent` keeps each own pull request's head as copied, as `{ number, head }`. */
const HEAD = "own_pulls head";

/**
 * The table name under which `recent` keeps each quest's prompt the copy took with no decision pull request, as
 * `{ id, answered_at }`, so the catch-up ties only a prompt still as the copy took it.
 */
const UNTIED = "prompts untied";

/**
 * What an object made before the measurements stopped being copied from D1, and before the detectors were removed,
 * may still hold.
 */
const RETIRED = [
	"metrics_moved",
	"metric_judging",
	"metric_verdicts",
	"metric_marks",
	"test_unfiled",
	"test_flakes",
	"filings",
	"bisects",
	"bottleneck_reports",
	"bottleneck_targets",
] as const;

/** The columns of `run_reads` added after it first shipped, and their definitions. */
const RUN_READS_ADDED = [
	["failed_at", "INTEGER"],
	["parked", "INTEGER NOT NULL DEFAULT 0"],
	["known", "TEXT"],
] as const;

/**
 * Rebuilds `decision_records` made before its key held `surfaced`, keeping its rows and their ids, which disputes name
 * them by: SQLite changes no constraint in place. The Worker a deploy back then can no longer write a decision here.
 */
function keySurfaced(storage: DurableObjectStorage): void {
	const declared = storage.sql
		.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'decision_records'")
		.one().sql;
	if (declared.includes("UNIQUE (repository_id, harness, session, surfaced, idx)")) return;
	const columns = storage.sql
		.exec<{ name: string }>("SELECT name FROM pragma_table_info('decision_records')")
		.toArray()
		.map((c) => c.name)
		.join(", ");
	storage.transactionSync(() => {
		storage.sql.exec("ALTER TABLE decision_records RENAME TO decision_records_unkeyed");
		// Its indexes moved with it under their names, which RECORDS would otherwise find taken.
		const indexes = storage.sql
			.exec<{ name: string }>(
				"SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'decision_records_unkeyed' AND sql IS NOT NULL",
			)
			.toArray();
		for (const { name } of indexes) storage.sql.exec(`DROP INDEX ${name}`);
		storage.sql.exec(RECORDS);
		storage.sql.exec(`INSERT INTO decision_records (${columns}) SELECT ${columns} FROM decision_records_unkeyed`);
		storage.sql.exec("DROP TABLE decision_records_unkeyed");
	});
}

/** Creates the object's tables where missing; true when the index still has rows to copy from D1. */
export function open(storage: DurableObjectStorage): boolean {
	storage.sql.exec(SCHEMA);
	storage.sql.exec(MOVED);
	storage.sql.exec(METRICS);
	storage.sql.exec(RECORDS);
	storage.sql.exec(ALERTS);
	storage.sql.exec(coverage.SCHEMA);
	keySurfaced(storage);
	for (const [table, name, type, fill] of ADDED)
		if (storage.sql.exec("SELECT 1 FROM pragma_table_info(?) WHERE name = ?", table, name).toArray().length === 0)
			storage.transactionSync(() => {
				storage.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
				if (fill !== undefined) storage.sql.exec(fill(table));
			});
	// A queue made before these columns were added lacks them, which `CREATE TABLE IF NOT EXISTS` does not add.
	const have = new Set(
		storage.sql
			.exec<{ name: string }>("PRAGMA table_info(run_reads)")
			.toArray()
			.map((c) => c.name),
	);
	for (const [column, type] of RUN_READS_ADDED)
		if (!have.has(column)) storage.sql.exec(`ALTER TABLE run_reads ADD COLUMN ${column} ${type}`);
	if (storage.sql.exec("SELECT 1 FROM pragma_table_info('run_unread') WHERE name = 'event'").toArray().length === 0)
		storage.sql.exec("ALTER TABLE run_unread ADD COLUMN event TEXT");
	if (
		storage.sql.exec("SELECT 1 FROM pragma_table_info('run_unread') WHERE name = 'started_at'").toArray().length === 0
	)
		storage.sql.exec("ALTER TABLE run_unread ADD COLUMN started_at TEXT");
	for (const table of RETIRED) storage.sql.exec(`DROP TABLE IF EXISTS ${table}`);
	return storage.sql.exec("SELECT 1 FROM index_moved").toArray().length === 0;
}

/** The merge queue's tables, as each repository's object creates them; D1 kept them until they moved here. */
const QUEUE_TABLES = ["queues", "queue_entries", "queue_candidates", "queue_drops", "own_stretches"] as const;

/** The merge queue's schema, as D1 held it but for references to D1's own tables. */
const QUEUE_SCHEMA = `
-- A base some pick targets, and whether the queue serves it: only a base whose rules require the \`quest land\` check,
-- so GitHub never merges a pick itself, and let the App bypass them, so it can fast-forward the base.
CREATE TABLE IF NOT EXISTS queues (
	repository_id INTEGER NOT NULL,
	base TEXT NOT NULL,
	-- The base requires the \`quest land\` check, which hands it to a queue.
	gated INTEGER NOT NULL,
	-- Why a gated base is not served, or why the last pass failed: a fault. Null while it runs, or while another app's queue
	-- lands it, which \`refusal\` alone says.
	error TEXT,
	updated_at INTEGER NOT NULL,
	-- Why the base's rules keep the queue from serving it although they require the gate (the same as \`error\`, unless
	-- another app's queue lands it, which sets this alone), and when a pass last read them; null while none has. A failed pass sets neither, so \`gated\` and \`refusal\` never look newer than they are.
	refusal TEXT,
	read_at INTEGER,
	-- Whether the base uses GitHub's own merge queue, which lands its pull requests without a tap; null until a pass reads it.
	native INTEGER,
	PRIMARY KEY (repository_id, base)
);
-- A pull request in a base's queue, or how it last left it.
CREATE TABLE IF NOT EXISTS queue_entries (
	repository_id INTEGER NOT NULL,
	base TEXT NOT NULL,
	number INTEGER NOT NULL,
	title TEXT NOT NULL,
	url TEXT NOT NULL,
	-- The head the pick names, the only one it may land.
	head TEXT NOT NULL,
	-- A person's pick, the auto-merge \`quest merge\` pins to the head; the control plane's own pull request; or a class
	-- of change its base's risk file lets merge on its own.
	source TEXT NOT NULL CHECK (source IN ('pick', 'own', 'class')),
	-- Who picked it; for its own pull request, what kind it is; and for a class of change, its name.
	picked_by TEXT,
	-- When it was picked, which orders the queue.
	picked_at TEXT NOT NULL,
	state TEXT NOT NULL CHECK (state IN ('waiting', 'queued', 'testing', 'landed', 'dropped')),
	-- Quest's reason for a drop, as \`quest status\` reads it from the drop's comment.
	reason TEXT,
	-- What it waits on, or why it dropped.
	detail TEXT,
	-- The candidate it is tested or landed in, and its own commit there.
	candidate INTEGER,
	commit_sha TEXT,
	-- How far a landing or drop has been told on GitHub, in the queue's \`TOLD\` steps.
	told INTEGER NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (repository_id, base, number)
);
-- A set of picks tested together: their heads squashed onto the base in order, on a staging branch.
CREATE TABLE IF NOT EXISTS queue_candidates (
	repository_id INTEGER NOT NULL,
	base TEXT NOT NULL,
	n INTEGER NOT NULL,
	-- The pull request numbers, in landing order, as JSON.
	numbers TEXT NOT NULL,
	state TEXT NOT NULL CHECK (state IN ('pending', 'building', 'testing', 'landed', 'failed', 'abandoned')),
	base_sha TEXT,
	sha TEXT,
	-- The base's required checks on it, as { passed, failing, pending } names.
	checks TEXT,
	-- 1 once the Actions runs of a failed or abandoned candidate are cancelled, so a failed cancel is tried again.
	cancelled INTEGER NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (repository_id, base, n)
);
CREATE INDEX IF NOT EXISTS queue_candidates_sha ON queue_candidates (repository_id, sha);
-- Each time the queue dropped a PR, as Quest names the reason, since its entry keeps only the last.
CREATE TABLE IF NOT EXISTS queue_drops (
	repository_id INTEGER NOT NULL,
	base TEXT NOT NULL,
	number INTEGER NOT NULL,
	head TEXT NOT NULL,
	reason TEXT NOT NULL,
	at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS queue_drops_pull ON queue_drops (repository_id, number);
-- Each stretch a pick no person made sat in a base's queue, from its pick to its landing, drop, or leave, in epoch ms,
-- written as it leaves, since its entry is then deleted or later pruned. It outlives its repository's removal.
CREATE TABLE IF NOT EXISTS own_stretches (
	repository_id INTEGER NOT NULL,
	number INTEGER NOT NULL,
	from_at INTEGER NOT NULL,
	to_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS own_stretches_pull ON own_stretches (repository_id, number);
-- A drop marks its PR's workflow points to derive again, in the record store's \`workflow_marks\` beside it.
CREATE TRIGGER IF NOT EXISTS workflow_drop AFTER INSERT ON queue_drops BEGIN
	INSERT INTO workflow_marks (repository_id, number) VALUES (NEW.repository_id, NEW.number);
END;
`;

/** Creates the repository's queue tables where missing. */
export function openQueue(storage: DurableObjectStorage): void {
	storage.sql.exec(QUEUE_SCHEMA);
	retireIntents(storage);
}

/**
 * Drops the merge intent table an object made before the Merge tap stopped waiting, keeping its finished waits in
 * `merge_waits`, which the closing read of a PR logs. A wait still open has no recorded end and is dropped.
 */
function retireIntents(storage: DurableObjectStorage): void {
	const held = storage.sql
		.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'merge_intents'")
		.toArray();
	if (held.length === 0) return;
	storage.transactionSync(() => {
		storage.sql.exec(
			`INSERT INTO merge_waits (repository_id, number, head, github_id, state, created_at, ended_at)
			SELECT repository_id, number, head, github_id, state, created_at, ended_at FROM merge_intents
			WHERE ended_at IS NOT NULL ORDER BY created_at, id`,
		);
		storage.sql.exec("DROP TABLE merge_intents");
	});
}

/** Inserts `rows` of `table`, skipping any it already holds, by its key or, for a table without one, whole. */
function insert(storage: DurableObjectStorage, table: string, rows: Record<string, unknown>[]): void {
	const keyed = !["taps", "quest_history"].includes(table);
	for (const row of rows) {
		const columns = Object.keys(row);
		const values = columns.map((column) => value(row[column]));
		const list = columns.join(", ");
		const slots = columns.map((_, i) => `?${i + 1}`).join(", ");
		if (keyed) storage.sql.exec(`INSERT OR IGNORE INTO ${table} (${list}) VALUES (${slots})`, ...values);
		else
			storage.sql.exec(
				`INSERT INTO ${table} (${list}) SELECT ${slots} WHERE NOT EXISTS (SELECT 1 FROM ${table} WHERE
				${columns.map((column, i) => `${column} IS ?${i + 1}`).join(" AND ")})`,
				...values,
			);
	}
}

/**
 * The index, queue, and measurement tables whose rows D1 dropped with the repository's row, by its references; the
 * rest, the taps, heads, quest history, queue drops, own stretches, and the artifact completion markers, outlived it there, and outlive it here. `merge_waits` is the retired intents' finished rows, which D1 dropped but are nowhere else once moved, so it outlives it too.
 */
const CASCADED = [
	"quests",
	"pulls",
	"claims",
	"prompt_defers",
	"prompts",
	"card_skips",
	"card_answers",
	"own_pulls",
	"queues",
	"queue_entries",
	"queue_candidates",
] as const;

/**
 * Drops everything the object kept beside its index, queue, measurements' state, its daily workflow snapshots, alarm included. It also drops, when D1 dropped the repository's row, `removed`, the rows that went with it there.
 * An index not yet copied is noted as moved, since the rows D1 kept from before are older than
 * any this drop leaves. The views of the logs go too, with how far they held them, so they derive again from the logs
 * whole once the repository is indexed again; the snapshots are in no log, so they stay.
 */
export async function clear(storage: DurableObjectStorage, removed: boolean, now: number): Promise<void> {
	await storage.deleteAlarm();
	const keys = [...(await storage.list()).keys()];
	// The most keys one call deletes.
	for (let i = 0; i < keys.length; i += 128) await storage.delete(keys.slice(i, i + 128));
	const kept = new Set<string>([
		...TABLES,
		"card_merges",
		"merge_waits",
		"indexed_fixes",
		"index_moved",
		...QUEUE_TABLES,
		// A Worker still serving during rollout uses the marker to skip its D1 copy.
		"queue_moved",
		"judged_runs",
		"workflow_series",
		"workflow_points",
	]);
	const tables = storage.sql
		.exec<{ name: string }>(
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'",
		)
		.toArray();
	storage.transactionSync(() => {
		for (const { name } of tables) if (!kept.has(name)) storage.sql.exec(`DROP TABLE "${name}"`);
		if (open(storage)) storage.sql.exec("INSERT INTO index_moved (copied_at, caught_up) VALUES (?, 1)", now);
		openQueue(storage);
		storage.sql.exec(
			`DELETE FROM workflow_points WHERE pull IS NOT NULL
			OR series_id NOT IN (SELECT id FROM workflow_series WHERE axis = 'ship')`,
		);
		storage.sql.exec("DELETE FROM workflow_series WHERE id NOT IN (SELECT series_id FROM workflow_points)");
		if (removed) for (const table of CASCADED) storage.sql.exec(`DELETE FROM ${table}`);
	});
}

/**
 * Copies repository `id`'s rows of every index table from D1, once. People's answers, skips, and taps, the control
 * plane's own pull requests and histories are nowhere else; the quest tree, pull requests, and claims
 * keep the pages and the queue whole until the read the marker in src/reread/ asks for refreshes them.
 */
export async function copy(env: Env, storage: DurableObjectStorage, id: number, now: number): Promise<void> {
	const read = await env.DB.batch<Record<string, unknown>>(
		TABLES.map((table) =>
			env.DB.prepare(
				// A deferral names its repository only through its prompt, whose id the copy keeps.
				table === "prompt_defers"
					? "SELECT d.* FROM prompt_defers d JOIN prompts p ON p.id = d.prompt WHERE p.repository_id = ?"
					: `SELECT * FROM ${table} WHERE repository_id = ?`,
			).bind(id),
		),
	);
	const recent = TABLES.flatMap((table, i) => {
		const at = OUTSIDE[table as keyof typeof OUTSIDE];
		if (at === undefined) return [];
		return (read[i]?.results ?? [])
			.filter((row) => typeof row[at] === "number" && (row[at] as number) >= now - SKEW)
			.map((row) => key(table, row));
	});
	const own = read[TABLES.indexOf("own_pulls")]?.results ?? [];
	recent.push(...own.map((row) => key(HEAD, { number: row.number, head: row.head })));
	const copiedPrompts = read[TABLES.indexOf("prompts")]?.results ?? [];
	recent.push(
		...copiedPrompts
			.filter((row) => row.pull === null && row.decision === null && row.recorded_at === null && row.returned === null)
			.map((row) => key(UNTIED, { id: row.id, answered_at: row.answered_at })),
	);
	const prompts = copiedPrompts.length;
	storage.transactionSync(() => {
		for (const [i, table] of TABLES.entries()) insert(storage, table, read[i]?.results ?? []);
		storage.sql.exec(
			"INSERT INTO index_moved (copied_at, caught_up, recent, prompts) VALUES (?, 0, ?, ?)",
			now,
			JSON.stringify(recent),
			prompts,
		);
	});
}

/**
 * How long after the copy a Worker from before the move may still write D1, as a request it began finishes: a deploy
 * takes the old version's requests in seconds.
 */
export const WINDOW = 10 * 60 * 1000;

/** How far another machine's clock may trail this object's, so a row it stamped just before the copy is not missed. */
export const SKEW = 60 * 1000;

/**
 * The tables written outside the repository's object before the move, with the column stamping when.
 */
const OUTSIDE = {
	card_skips: "skipped_at",
	taps: "at",
	pull_heads: "seen_at",
	prompts: "answered_at",
	card_answers: "answered_at",
} as const;

/**
 * Once {@link WINDOW} passed since the copy, adds the rows a Worker from before the move wrote to D1 after it, and the
 * answers it recorded: a skip, tap, head, decision pull request, or follow-ups' answer inserted, or an answer to the
 * same item, still unanswered and never returned here, with the decision pull request carrying it; and a decision pull
 * request tied to an answer, or moved to a new head, where the object still holds what the copy took. A skip lifted or
 * a prompt dismissed or deferred then is not, which the person can do again. True once done, or when there is nothing to do.
 */
export async function catchUp(env: Env, storage: DurableObjectStorage, id: number, now: number): Promise<boolean> {
	const moved = storage.sql
		.exec<{ copied_at: number; caught_up: number; recent: string }>("SELECT * FROM index_moved")
		.toArray()[0];
	if (moved === undefined || moved.caught_up === 1) return true;
	if (now < moved.copied_at + WINDOW) return false;
	const tables = Object.entries(OUTSIDE);
	const [heads, linked, ...read] = await env.DB.batch<Record<string, unknown>>([
		env.DB.prepare("SELECT * FROM own_pulls WHERE repository_id = ?").bind(id),
		env.DB.prepare(
			`SELECT id, quest, pull, message, answer, answered_at, answered_by, decision FROM prompts
			WHERE repository_id = ? AND decision IS NOT NULL AND recorded_at IS NULL`,
		).bind(id),
		...tables.map(([table, at]) =>
			env.DB.prepare(`SELECT * FROM ${table} WHERE repository_id = ? AND ${at} >= ?`).bind(id, moved.copied_at - SKEW),
		),
	]);
	// What the copy already took is not taken again, which would undo what the object did with it since.
	const copied = new Set(JSON.parse(moved.recent) as string[]);
	storage.transactionSync(() => {
		for (const [i, [table]] of tables.entries()) {
			const rows = (read[i]?.results ?? []).filter((row) => !copied.has(key(table, row)));
			if (table !== "prompts") {
				insert(storage, table, rows);
				continue;
			}
			// Matched by the id the copy kept and the item, since D1 and the object each allocate ids on their own after the
			// copy, so a prompt the object asked anew is its own; and never one the object answered or returned since. With
			// the decision pull request carrying it, so the answer is not given back as one no pull request carries.
			for (const row of rows)
				storage.sql.exec(
					`UPDATE prompts SET answer = ?, answered_by = ?, answered_at = ?, decision = ?, sending = NULL
					WHERE id = ? AND repository_id = ? AND ifnull(quest, '') = ifnull(?, '') AND ifnull(pull, 0) = ifnull(?, 0)
						AND message = ? AND answered_at IS NULL AND returned IS NULL`,
					...[
						row.answer,
						row.answered_by,
						row.answered_at,
						row.decision,
						row.id,
						id,
						row.quest,
						row.pull,
						row.message,
					].map(value),
				);
		}
		// A quest's answer on a decision pull request, whenever its tap began, on the very prompt the copy took,
		// whose id it kept, while the object still holds it as copied: untied, and unanswered or answered just so. One the
		// object asked anew, answered, or untied itself since is its own.
		for (const row of linked?.results ?? []) {
			const held = storage.sql
				.exec<{ answered_at: number | null }>(
					`SELECT answered_at FROM prompts WHERE id = ? AND repository_id = ? AND ifnull(quest, '') = ifnull(?, '')
					AND pull IS NULL AND message = ? AND decision IS NULL AND recorded_at IS NULL AND returned IS NULL`,
					...[row.id, id, row.quest, row.message].map(value),
				)
				.toArray()[0];
			if (held === undefined || !copied.has(key(UNTIED, { id: row.id, answered_at: held.answered_at }))) continue;
			if (held.answered_at !== null && held.answered_at !== row.answered_at) continue;
			storage.sql.exec(
				"UPDATE prompts SET answer = ?, answered_by = ?, answered_at = ?, decision = ?, sending = NULL WHERE id = ?",
				...[row.answer, row.answered_by, row.answered_at, row.decision, row.id].map(value),
			);
		}
		// Every own pull request, whose time is when its tap began, so one opened after the copy may predate it; nothing
		// but a removal deletes one here. Then a decision pull request a later answer moved in D1, while the object still
		// holds the head the copy took.
		insert(storage, "own_pulls", heads?.results ?? []);
		for (const row of heads?.results ?? []) {
			const was = (number: unknown, head: unknown) => copied.has(key(HEAD, { number, head }));
			const held = storage.sql
				.exec<{ head: string }>(
					"SELECT head FROM own_pulls WHERE repository_id = ? AND number = ?",
					id,
					value(row.number),
				)
				.toArray()[0];
			if (held !== undefined && held.head !== row.head && was(row.number, held.head) && !was(row.number, row.head))
				storage.sql.exec(
					"UPDATE own_pulls SET head = ? WHERE repository_id = ? AND number = ?",
					value(row.head),
					id,
					value(row.number),
				);
		}
		storage.sql.exec("UPDATE index_moved SET caught_up = 1");
	});
	return true;
}

/** A person as D1 holds them, for a row here that names them by id. */
export interface Person {
	login: string;
}

/** The people `ids` name, by id, read from D1 in one query; one no longer there is missing. */
export async function people(env: Env, ids: Iterable<number | null>): Promise<Map<number, Person>> {
	const wanted = [...new Set([...ids].filter((id): id is number => id !== null))];
	if (wanted.length === 0) return new Map();
	const { results } = await env.DB.prepare(
		"SELECT github_id, login FROM people WHERE github_id IN (SELECT value FROM json_each(?))",
	)
		.bind(JSON.stringify(wanted))
		.all<Person & { github_id: number }>();
	return new Map(results.map(({ github_id, login }) => [github_id, { login }]));
}

/**
 * A common table expression that stands in for `table` with rows bound as a JSON array at `?n`, each holding `columns`:
 * a query on D1 that joins rows a repository's database now holds keeps its text, its name taking the table's place.
 */
export function standIn(table: string, columns: readonly string[], n: number): string {
	const values = columns.map((column) => `value ->> '$.${column}' AS ${column}`).join(", ");
	return `${table} AS (SELECT ${values} FROM json_each(?${n}))`;
}

/** A statement on a repository's database, as D1's API runs it. */
class D1Statement implements D1PreparedStatement {
	constructor(readonly statement: Statement) {}

	bind(...values: unknown[]): D1PreparedStatement {
		return new D1Statement(this.statement.bind(...values));
	}

	first<T = unknown>(column: string): Promise<T | null>;
	first<T = Record<string, unknown>>(): Promise<T | null>;
	first<T>(column?: string): Promise<T | null> {
		return column === undefined ? this.statement.first<T>() : this.statement.first<T>(column);
	}

	async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
		return d1Result(await this.statement.run()) as D1Result<T>;
	}

	async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
		return d1Result(await this.statement.all<T>());
	}

	raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>;
	raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>;
	async raw(): Promise<never> {
		throw new Error("a repository's database reads rows as objects, not raw arrays");
	}
}

/** What a statement on a repository's database returned, as D1 answers it. */
function d1Result<T>(result: Result<T>): D1Result<T> {
	return { success: true, results: result.results, meta: { ...result.meta } as D1Result<T>["meta"] };
}

/**
 * Repository database `db` as D1's API, for code that runs alike on D1 and on a repository's database, such as the
 * replay of a log whose views are in the repository's object. A batch runs in one transaction, as D1's does.
 */
export function asD1(db: Db): D1Database {
	return {
		prepare: (sql: string) => new D1Statement(db.prepare(sql)),
		// It takes `db`'s own statements beside these, as a view's derivation may prepare either.
		batch: async <T>(statements: (D1PreparedStatement | Statement)[]) =>
			(
				await db.batch<T>(
					statements.map((s) => {
						if (s instanceof D1Statement) return s.statement;
						if (!("query" in s)) throw new TypeError("a batch takes only its own database's statements");
						return s;
					}),
				)
			).map(d1Result),
		exec: () => Promise.reject(new Error("a repository's database runs statements one by one")),
		withSession: () => {
			throw new Error("a repository's database has no sessions");
		},
		dump: () => Promise.reject(new Error("a repository's database is not dumped")),
	} as D1Database;
}
