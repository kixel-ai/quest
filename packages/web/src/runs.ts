import { DurableObject } from "cloudflare:workers";
import {
	type Attempt,
	type Discovery,
	type Known,
	type Reader,
	RunUnread,
	readRun,
	reconcileReads,
	type Seen,
	scopedReads,
} from "./forge";
import { cleared, failed, RETRY } from "./repository";
import type { Db } from "./store";

// A repository's Actions runs are read by its `Repository` object, in batches beside its other work, so however many a
// burst of webhooks, a check suite, or the daily pass leaves to read, a read that fails holds only itself, and a long
// batch never holds up a person's tap. The queue is in the object's own SQLite, `run_reads`. The `Runs` object that read
// them before handed what it kept over once, and goes once no object still on an older Worker asks it to.

/** What to read: one run attempt, a scoped discovery, or the last few days' runs the index lacks. */
export type Read = ({ kind: "run"; completion?: true } & Attempt) | Discovery | { kind: "reconcile"; day: string };

/**
 * The most reads one batch tries, so one alarm's GitHub requests, archive downloads, and time stay bounded however
 * many a burst leaves; the next batch is due at once.
 */
export const BATCH = 50;

/**
 * How long a run read may fail before it is given up: GitHub answers some runs the same error however often it is
 * asked, and a read retried forever keeps its repository flagged as failing.
 */
export const GIVE_UP = 24 * 60 * 60 * 1000;

/** The longest a failing run read waits before it is tried again. */
export const BACKOFF = 60 * 60 * 1000;

/**
 * How far out a default-branch attempt's given-up read is parked: it stays in `run_reads`, which a Worker from before
 * the give-up existed holds releases on, and which it reads when due, so that is long after anything it may do.
 */
const PARK = 365 * 24 * 60 * 60 * 1000;

/** What is known of an attempt whose every request failed, and no run named. */
const UNKNOWN: Known = { branch: "", workflow: "", seen: { status: null, conclusion: null, updated: "" } };

/** The longest error a given-up read keeps. */
const ERROR = 500;

/** Where the queue notes the last day whose reconcile was read. */
const RECONCILED = "runs:reconciled";

/** The queue key used to coalesce repeated requests for the same read. */
export const readKey = (read: Read) => {
	switch (read.kind) {
		case "run":
			return `run:${read.id}:${read.attempt}`;
		case "head":
			return read.scope ? `${read.scope.kind}:${read.scope.id}` : `head:${read.sha}`;
		case "reconcile":
			return "reconcile";
	}
};

/** One read waiting, as the queue keeps it. */
interface Row extends Record<string, SqlStorageValue> {
	seq: number;
	key: string;
	read: string;
	/** Bumped each time it is enqueued again, so a read that began before that leaves it for another. */
	version: number;
	due: number;
}

/** A run attempt whose read was given up, and what a page or a release check says of it. */
export interface Unread {
	run: number;
	attempt: number;
	branch: string;
	workflow: string;
	/** Whether it held releases when given up, until it is read or cleared. */
	main: boolean;
	error: string;
	/** When the read was given up, epoch ms. */
	at: number;
}

interface UnreadRow extends Record<string, SqlStorageValue> {
	run_id: number;
	attempt: number;
	branch: string;
	workflow: string;
	main: number;
	error: string;
	given_up_at: number;
}

const UNREAD = "SELECT run_id, attempt, branch, workflow, main, error, given_up_at FROM run_unread WHERE cleared = 0";

const unread = (row: UnreadRow): Unread => ({
	run: row.run_id,
	attempt: row.attempt,
	branch: row.branch,
	workflow: row.workflow,
	main: row.main === 1,
	error: row.error,
	at: row.given_up_at,
});

/**
 * Whether a `run_unread` row holds releases in repository `?1`: given up on the default branch, less any whose run is
 * indexed as other than a default-branch nightly, which a Worker before the trigger was kept gave up as holding for its
 * branch alone.
 */
const HOLDS = `main = 1 AND coalesce((SELECT event = 'schedule' AND on_default = 1 FROM runs
	WHERE repository_id = ?1 AND id = run_unread.run_id ORDER BY attempt LIMIT 1), 1)`;

/** An attempt given up and not cleared, as a page lists it. */
export interface GivenUp extends Unread {
	/** Whether it holds releases, as the release gate judges it. */
	holds: boolean;
}

/** Every attempt whose read was given up and not cleared, in repository `repository`'s `db`, newest first, for a page. */
export async function gaveUp(db: Db, repository: number): Promise<GivenUp[]> {
	const { results } = await db
		.prepare(
			`SELECT run_id, attempt, branch, workflow, main, error, given_up_at, ${HOLDS} AS holds FROM run_unread
			WHERE cleared = 0 ORDER BY given_up_at DESC, run_id DESC, attempt DESC`,
		)
		.bind(repository)
		.all<UnreadRow & { holds: number }>();
	return results.map((row) => ({ ...unread(row), holds: row.holds === 1 }));
}

/** What a batch did: whether it read any, and whether one changed what a page shows. */
export interface Batch {
	read: boolean;
	changed: boolean;
}

/**
 * The reads waiting for one repository, oldest first, each kept once by its key until a read of it that began after
 * its last enqueue succeeds. A failed read waits `RETRY`, longer the longer it fails, and is tried again, while the
 * reads behind it go on; a run attempt's that has failed for `GIVE_UP` is given up and kept in `run_unread` until a
 * read of it succeeds or a maintainer clears it, and on the default branch also parked in `run_reads`, where a Worker
 * from before this existed still sees it. Other reads are tried until they succeed, since a failure of one is no attempt's alone.
 */
export class Reads {
	readonly #storage: DurableObjectStorage;
	#releaseVersion = 0;

	constructor(storage: DurableObjectStorage) {
		this.#storage = storage;
	}

	/**
	 * Keeps `reads` to read soon, behind those already waiting; one already waiting keeps its place. A day's reconcile
	 * already done is dropped. True when it kept any.
	 */
	async enqueue(repository: number, reads: Read[]): Promise<boolean> {
		this.recover();
		const reconciled = await this.#storage.get<string>(RECONCILED);
		const kept = reads.filter((read) => {
			if (read.kind === "reconcile") return reconciled === undefined || read.day > reconciled;
			if (read.kind !== "run" || !read.known?.seen.updated) return true;
			if (this.#alreadyIngested(repository, read)) return false;
			const { status, conclusion, updated } = read.known.seen;
			// A late or duplicate completion must not restart an attempt that was already given up or cleared.
			return (
				this.#storage.sql
					.exec(
						`SELECT 1 FROM run_unread WHERE run_id = ?1 AND attempt = ?2
					AND (updated_at > ?3 OR (updated_at = ?3 AND status IS ?4 AND conclusion IS ?5))`,
						read.id,
						read.attempt,
						updated,
						status,
						conclusion,
					)
					.toArray().length === 0
			);
		});
		this.#keep(kept);
		return kept.length > 0;
	}

	/**
	 * Reads again each parked attempt whose read was enqueued since it was parked, as by a Worker from before the give-up
	 * that took its webhook, which left it parked; true when it did any. A parked row records the version it had, plus one.
	 */
	recover(): boolean {
		return (
			this.#storage.sql
				.exec(
					"UPDATE run_reads SET parked = 0, due = 0, failed_at = NULL WHERE parked > 0 AND parked != version + 1 RETURNING 1",
				)
				.toArray().length > 0
		);
	}

	/** Whether a marked or queued read can change a release check. */
	pendingRelease(repository: number, defaultBranch: string, marked: Read[]): boolean {
		for (const read of marked)
			if (this.#mayHold(repository, defaultBranch, read) && !this.#alreadyIngested(repository, read)) return true;
		const queued = this.#storage.sql
			.exec<{ read: string; known: string | null }>("SELECT read, known FROM run_reads WHERE parked = 0")
			.toArray();
		for (const row of queued) {
			const read = JSON.parse(row.read) as Read;
			const known = row.known === null ? undefined : (JSON.parse(row.known) as Known);
			if (this.#mayHold(repository, defaultBranch, read, known) && !this.#alreadyIngested(repository, read))
				return true;
		}
		return false;
	}

	/**
	 * Whether indexed run `run`, or the run of Actions check suite `suite`, is a default-branch nightly, by its first
	 * indexed attempt's classification as the release verdict keeps it through a rename; undefined when none is indexed.
	 */
	#indexedSchedule(repository: number, run: { id: number } | { suite: number; sha: string }): boolean | undefined {
		const SCHEDULED = "SELECT event = 'schedule' AND on_default = 1 AS scheduled FROM runs WHERE repository_id = ?";
		const [row] = (
			"id" in run
				? this.#storage.sql.exec<{ scheduled: number }>(
						`${SCHEDULED} AND id = ? ORDER BY attempt LIMIT 1`,
						repository,
						run.id,
					)
				: // GitHub keeps one suite across a run's attempts, so a rerun's suite is known from its first read.
					this.#storage.sql.exec<{ scheduled: number }>(
						`${SCHEDULED} AND head_sha = ? AND check_suite_id = ? ORDER BY scheduled DESC LIMIT 1`,
						repository,
						run.sha,
						run.suite,
					)
		).toArray();
		return row === undefined ? undefined : row.scheduled === 1;
	}

	#alreadyIngested(repository: number, read: Read): boolean {
		return (
			read.kind === "run" &&
			read.completion === true &&
			this.#storage.sql
				.exec(
					"SELECT 1 FROM judged_runs WHERE repository_id = ? AND id = ? AND attempt = ?",
					repository,
					read.id,
					read.attempt,
				)
				.toArray().length > 0
		);
	}

	#mayHold(repository: number, defaultBranch: string, read: Read, learned?: Known): boolean {
		if (read.kind === "reconcile") return true;
		if (read.kind === "head") {
			// A rerun job's branch may be a fork's, which its payload cannot tell apart, so only a nightly holds: one indexed,
			// or one the run lookup has identified by its own event and fork-aware branch. Before the lookup answers, its
			// own suite's read holds instead.
			if (read.scope?.kind === "workflow")
				return (
					this.#indexedSchedule(repository, { id: read.scope.id }) ??
					(learned?.event === "schedule" && learned.branch === defaultBranch)
				);
			if (read.scope) {
				const scheduled = this.#indexedSchedule(repository, { suite: read.scope.id, sha: read.sha });
				if (scheduled !== undefined) return scheduled;
			}
			const branch = read.scope?.branch;
			if (branch === undefined || branch === defaultBranch) return true;
			// Fork suites have a null branch. On a former default branch, a suite whose run is not indexed yet can still be
			// a rerun of an indexed nightly on that commit. The suite lookup will then narrow the hold to its own attempts.
			return (
				read.scope?.kind === "suite" &&
				branch !== null &&
				this.#storage.sql
					.exec(
						`SELECT 1 FROM runs WHERE repository_id = ? AND head_sha = ? AND head_branch = ?
						AND event = 'schedule' AND on_default = 1 LIMIT 1`,
						repository,
						read.sha,
						branch,
					)
					.toArray().length > 0
			);
		}
		const event = learned?.event || read.known?.event;
		if (event && event !== "schedule") return false;
		const branch = learned?.branch || read.known?.branch;
		return this.#indexedSchedule(repository, { id: read.id }) ?? (!branch || branch === defaultBranch);
	}

	/** Changes when a concurrent batch may have updated the scheduled results. */
	get releaseVersion(): number {
		return this.#releaseVersion;
	}

	/** Whether an attempt given up on is neither read nor cleared yet, which holds the repository's history open. */
	unresolved(): boolean {
		return this.#storage.sql.exec("SELECT 1 FROM run_unread WHERE cleared = 0 LIMIT 1").toArray().length > 0;
	}

	/** When the next read is due, epoch ms and no earlier than now, or null when none waits. */
	due(): number | null {
		const { due } = this.#storage.sql
			.exec<{ due: number | null }>("SELECT min(due) AS due FROM run_reads WHERE parked = 0")
			.one();
		// A read due at once waits with 0.
		return due === null ? null : Math.max(due, Date.now());
	}

	/** Whether a read waits out a failure, which a repository shows as failing until it succeeds or is given up. */
	waiting(): boolean {
		return this.#storage.sql.exec("SELECT 1 FROM run_reads WHERE due > 0 AND parked = 0 LIMIT 1").toArray().length > 0;
	}

	/**
	 * The attempts given up as holding releases (`HOLDS`), as the parked row a Worker from before this holds them by,
	 * until read or cleared.
	 */
	holding(repository: number): Unread[] {
		return this.#storage.sql
			.exec<UnreadRow>(`${UNREAD} AND ${HOLDS} ORDER BY given_up_at, run_id, attempt`, repository)
			.toArray()
			.map(unread);
	}

	/**
	 * Every attempt given up, cleared ones included, with what GitHub last said of it, by `id:attempt`, for the daily
	 * pass to leave unchanged ones out.
	 */
	given(): Map<string, Seen> {
		const rows = this.#storage.sql
			.exec<{
				run_id: number;
				attempt: number;
				status: string | null;
				conclusion: string | null;
				updated_at: string;
			}>("SELECT run_id, attempt, status, conclusion, updated_at FROM run_unread")
			.toArray();
		return new Map(
			rows.map((row) => [
				`${row.run_id}:${row.attempt}`,
				{ status: row.status, conclusion: row.conclusion, updated: row.updated_at },
			]),
		);
	}

	/**
	 * Queues a listed given-up attempt to be read again, keeping it listed, and holding what it holds, until a read of
	 * it succeeds; one that fails again is given up at once, not after another day.
	 */
	retry(run: number, attempt: number): boolean {
		const listed = this.#storage.sql
			.exec("SELECT 1 FROM run_unread WHERE run_id = ? AND attempt = ? AND cleared = 0", run, attempt)
			.toArray();
		if (listed.length === 0) return false;
		const read: Read = { kind: "run", id: run, attempt };
		this.#keep([read]);
		// What it learnt then, which a retry that fails before learning anything gives up with.
		this.#storage.sql.exec(
			`UPDATE run_reads SET known = (SELECT json_object('branch', branch, 'event', event, 'workflow', workflow,
				'seen', json_object('status', status, 'conclusion', conclusion, 'updated', updated_at, 'started', started_at))
				FROM run_unread WHERE run_id = ?1 AND attempt = ?2) WHERE key = ?3`,
			run,
			attempt,
			readKey(read),
		);
		// Its day of failures has passed, so GitHub failing on it again gives it up at once.
		const passed = Date.now() - GIVE_UP;
		this.#storage.sql.exec(
			"UPDATE run_reads SET failed_at = min(coalesce(failed_at, ?1), ?1) WHERE key = ?2",
			passed,
			readKey(read),
		);
		return true;
	}

	/**
	 * Stops a listed given-up attempt holding anything, and drops a read of it still queued. It is kept, cleared, so the
	 * daily pass leaves it alone until GitHub reports it changed; false when it was not listed.
	 */
	clear(run: number, attempt: number): boolean {
		const done = this.#storage.sql
			.exec(
				"UPDATE run_unread SET cleared = 1 WHERE run_id = ? AND attempt = ? AND cleared = 0 RETURNING 1",
				run,
				attempt,
			)
			.toArray();
		if (done.length === 0) return false;
		this.#storage.sql.exec("DELETE FROM run_reads WHERE key = ?", readKey({ kind: "run", id: run, attempt }));
		return true;
	}

	/**
	 * Keeps each of `reads` due now, unless it waits already: a failed read waits no more than `RETRY` from now, since
	 * what enqueued it again may be GitHub answering it again, and no less, so GitHub is never hurried. Its day of
	 * failures goes on.
	 */
	#keep(reads: Read[]): void {
		for (const read of reads)
			this.#storage.sql.exec(
				`INSERT INTO run_reads (key, read, due) VALUES (?1, ?2, 0)
				ON CONFLICT (key) DO UPDATE SET read = ?2, version = version + 1,
					due = CASE WHEN parked > 0 THEN 0 ELSE min(due, ?3) END,
					failed_at = CASE WHEN parked > 0 THEN NULL ELSE failed_at END,
					parked = 0`,
				readKey(read),
				JSON.stringify(read),
				Date.now() + RETRY,
			);
	}

	/**
	 * Records that `row`, a read that failed with `err`, failed at `at`, and when it is tried again. Its day of failures
	 * starts with GitHub failing on the attempt's own requests and ends when a read of it succeeds. Any other failure, as
	 * a rate limit, says nothing of the attempt: within the day it neither starts nor ends it, and from the day's end it
	 * ends it, so only GitHub failing on the attempt then gives it up, not a server error after a day of other failures.
	 * Within the day it waits as long as it has been failing, from `RETRY` up to `BACKOFF`, and is tried at the day's end,
	 * so GitHub is asked a few dozen times a day, not once a minute. False when it was cleared meanwhile and no row is
	 * left, so its failure is nobody's.
	 */
	#failed(row: Row, err: unknown, at: number): boolean {
		return (
			this.#storage.sql
				.exec(
					// Each SET reads the row as it was, so `failed_at` here is the day's start before this failure.
					`UPDATE run_reads SET failed_at = CASE WHEN ?2 THEN coalesce(failed_at, ?3) WHEN ?3 - failed_at < ?6 THEN failed_at END,
						due = ?3 + max(?4, min(?3 - coalesce(failed_at, ?3), ?5, coalesce(failed_at, ?3) + ?6 - ?3))
					WHERE seq = ?1 RETURNING 1`,
					row.seq,
					err instanceof RunUnread ? 1 : 0,
					at,
					RETRY,
					BACKOFF,
					GIVE_UP,
				)
				.toArray().length > 0
		);
	}

	/**
	 * Gives up `row`, a read of `what` that failed with `err`, and lists the attempt as unread, once its failures span
	 * `GIVE_UP`: dropped from the queue, or, on the default branch `defaultBranch` now, parked in it. False while they do
	 * not, when it was enqueued again since the read began, which GitHub may now answer differently, or unless `err` is
	 * GitHub failing on the attempt's own requests, anything else being no attempt's fault.
	 */
	#giveUp(row: Row, what: Attempt, err: unknown, repository: number, defaultBranch: string, at: number): boolean {
		if (!(err instanceof RunUnread)) return false;
		const now = this.#storage.sql
			.exec<{ version: number; failed_at: number | null; known: string | null }>(
				"SELECT version, failed_at, known FROM run_reads WHERE seq = ?",
				row.seq,
			)
			.toArray()[0];
		if (now === undefined || now.failed_at === null || at - now.failed_at < GIVE_UP || now.version !== row.version)
			return false;
		// The latest of what the failure learnt, what an earlier one did, and what the run that named it said, each as GitHub
		// last reported the attempt; failing all, nothing is known, so it is no default-branch attempt, and is read once
		// GitHub reports anything of it.
		const learned = now.known === null ? undefined : (JSON.parse(now.known) as Known);
		const seen = [learned, what.known].filter((k): k is Known => k != null);
		const known = seen.reduce((a, b) => (b.seen.updated > a.seen.updated ? b : a), seen[0] ?? UNKNOWN);
		const branch = learned?.branch || what.known?.branch || "";
		const event = learned?.event || what.known?.event;
		const main =
			(!event || event === "schedule") &&
			(this.#indexedSchedule(repository, { id: what.id }) ?? branch === defaultBranch);
		this.#storage.sql.exec(
			`INSERT OR REPLACE INTO run_unread (run_id, attempt, branch, workflow, main, error, given_up_at, status, conclusion, updated_at, event, started_at, cleared)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
			what.id,
			what.attempt,
			branch,
			known.workflow,
			main ? 1 : 0,
			err.message.slice(0, ERROR),
			at,
			known.seen.status,
			known.seen.conclusion,
			known.seen.updated,
			event ?? null,
			known.seen.started ?? seen.find((k) => k.seen.started)?.seen.started ?? null,
		);
		if (main)
			this.#storage.sql.exec("UPDATE run_reads SET parked = version + 1, due = ? WHERE seq = ?", at + PARK, row.seq);
		else this.#storage.sql.exec("DELETE FROM run_reads WHERE seq = ?", row.seq);
		return true;
	}

	/**
	 * Reads each read due when it began, oldest first, up to `BATCH`, with `reader`, made once a read needs it, and
	 * records on repository `id`'s row whether a read failed. Whether it read any, and whether one changed what a page
	 * shows.
	 */
	async batch(env: Env, id: number, reader: () => Promise<Reader>): Promise<Batch> {
		this.recover();
		const now = Date.now();
		let made: Reader | undefined;
		let read = false;
		let changed = false;
		let failure: unknown;
		let gaveUp = false;
		// The reads a search adds, and one enqueued again as it was read, wait for the next batch, so each batch ends.
		let after = 0;
		const last = this.#storage.sql.exec<{ seq: number | null }>("SELECT max(seq) AS seq FROM run_reads").one().seq ?? 0;
		for (let tried = 0; tried < BATCH; tried++) {
			const row = this.#storage.sql
				.exec<Row & { known: string | null }>(
					"SELECT * FROM run_reads WHERE seq > ? AND seq <= ? AND due <= ? AND parked = 0 ORDER BY seq LIMIT 1",
					after,
					last,
					now,
				)
				.toArray()[0];
			if (row === undefined) break;
			after = row.seq;
			const what = JSON.parse(row.read) as Read;
			if (this.#alreadyIngested(id, what)) {
				this.#storage.sql.exec("DELETE FROM run_reads WHERE seq = ?", row.seq);
				read = true;
				continue;
			}
			try {
				made ??= await reader();
			} catch (err) {
				// Every read's, so no attempt is blamed.
				console.error(`repository ${id} runs:`, err);
				if (this.#failed(row, err, Date.now())) failure = err;
				continue;
			}
			try {
				if (what.kind === "run") {
					const branch = made.defaultBranch;
					const previous = row.known == null ? undefined : (JSON.parse(row.known) as Known);
					let couldHold = this.#mayHold(id, branch, what, previous);
					if (
						await readRun(made, what.id, what.attempt, (known) => {
							// Later failures, including ones unrelated to GitHub, must remember what the attempt itself said.
							this.#storage.sql.exec("UPDATE run_reads SET known = ? WHERE seq = ?", JSON.stringify(known), row.seq);
							const relevant = this.#mayHold(id, branch, what, known);
							if (couldHold && !relevant) read = true;
							couldHold = relevant;
						})
					)
						changed = true;
					if (couldHold) this.#releaseVersion++;
					// Read at last: what was given up on no longer holds a release.
					const listed = this.#storage.sql.exec(
						"DELETE FROM run_unread WHERE run_id = ? AND attempt = ? RETURNING cleared",
						what.id,
						what.attempt,
					);
					if (listed.toArray().some((u) => u.cleared === 0)) changed = true;
				} else if (what.kind !== "reconcile") {
					const found = await scopedReads(made, what, this.given(), (known) => {
						// A retry that fails before the run answers still holds by what it said.
						this.#storage.sql.exec("UPDATE run_reads SET known = ? WHERE seq = ?", JSON.stringify(known), row.seq);
					});
					this.#keep(found.map(run));
				} else {
					// Enqueued again while that day's search ran, it is already done.
					const reconciled = await this.#storage.get<string>(RECONCILED);
					if (reconciled === undefined || what.day > reconciled) {
						this.#keep((await reconcileReads(made, Date.now(), this.given())).map(run));
						await this.#storage.put(RECONCILED, what.day);
					}
				}
				// One enqueued again since this read began stays, due now, for another.
				this.#storage.sql.exec("DELETE FROM run_reads WHERE seq = ? AND version = ?", row.seq, row.version);
				this.#storage.sql.exec("UPDATE run_reads SET due = 0, failed_at = NULL WHERE seq = ?", row.seq);
				read = true;
			} catch (err) {
				console.error(`repository ${id} runs:`, err);
				// Kept through each enqueue, so the daily pass and webhooks never restart the day.
				if (!this.#failed(row, err, Date.now())) continue;
				if (what.kind === "run" && this.#giveUp(row, what, err, id, made.defaultBranch, Date.now())) {
					gaveUp = true;
					changed = true;
				} else failure = err;
			}
		}
		// Shown on the repository's row until no read waits out a failure; only a failed read waits.
		if (failure !== undefined) {
			if (await failed(env, id, failure, true)) changed = true;
		} else if (read || gaveUp) {
			if (!this.waiting() && (await cleared(env, id, true))) changed = true;
		}
		return { read, changed };
	}
}

const run = (attempt: Attempt): Read => ({ kind: "run", ...attempt });

/** What a `Runs` object hands over: the reads it kept, and the last day whose reconcile it read. */
export interface Handed {
	rows: Row[];
	reconciled: string | null;
}

/**
 * The object that read one repository's runs before its `Repository` object took the queue over. It reads nothing now:
 * it hands what it kept to that object, once, and forgets it. Only an object still on the Worker a deploy back asks,
 * so its class goes a day after a deploy shipped the handover's removal.
 */
export class Runs extends DurableObject<Env> {
	/** The reads it kept, and the last day it reconciled, which it keeps until {@link forget}. */
	async take(): Promise<Handed> {
		const kept = this.ctx.storage.sql
			.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'reads'")
			.toArray();
		const rows =
			kept.length === 0
				? []
				: this.ctx.storage.sql.exec<Row>("SELECT seq, key, read, version, due FROM reads ORDER BY seq").toArray();
		const reconciled = (await this.ctx.storage.get<string>("reconciled")) ?? null;
		return { rows, reconciled };
	}

	/** Forgets everything, once the repository's object keeps what it took. */
	async forget(): Promise<void> {
		await this.ctx.storage.deleteAlarm();
		await this.ctx.storage.deleteAll();
	}

	/** An alarm the object set before it handed its reads over: the repository's object reads them now. */
	override async alarm(): Promise<void> {}
}
