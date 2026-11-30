import { DurableObject } from "cloudflare:workers";
import {
	type Attempt,
	headReads,
	type Known,
	type Reader,
	RunUnread,
	readRun,
	reconcileReads,
	type Seen,
} from "./forge";
import { cleared, failed, RETRY } from "./repository";
import type { Db } from "./store";

// A repository's Actions runs are read by its `Repository` object, in batches beside its other work, so however many a
// burst of webhooks, a check suite, or the daily pass leaves to read, a read that fails holds only itself, and a long
// batch never holds up a person's tap. The queue is in the object's own SQLite, `run_reads`. The `Runs` object that read
// them before hands what it kept over once.

/** What to read: one run attempt, the runs on one commit, or the last few days' runs the index lacks. */
export type Read = ({ kind: "run" } & Attempt) | { kind: "head"; sha: string } | { kind: "reconcile"; day: string };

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

/** What the queue keeps under `read`'s key, so a read is kept once however often it is enqueued. */
const key = (read: Read) => {
	switch (read.kind) {
		case "run":
			return `run:${read.id}:${read.attempt}`;
		case "head":
			return `head:${read.sha}`;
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
	/** Whether it was on the default branch, which holds a release until it is read or cleared. */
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

/** Every attempt whose read was given up and not cleared, in `db`'s repository, newest first, for a page. */
export async function gaveUp(db: Db): Promise<Unread[]> {
	const { results } = await db
		.prepare(`${UNREAD} ORDER BY given_up_at DESC, run_id DESC, attempt DESC`)
		.all<UnreadRow>();
	return results.map(unread);
}

/** What a batch did: whether it read any, and whether one changed what a page shows. */
export interface Batch {
	read: boolean;
	changed: boolean;
}

/**
 * The reads waiting for one repository, oldest first, each kept once by its key until a read of it that began after
 * its last enqueue succeeds. A failed read waits `RETRY` and is tried again, while the reads behind it go on; a run
 * attempt's that has failed for `GIVE_UP` is given up and kept in `run_unread` until a read of it succeeds or a
 * maintainer clears it, and on the default branch also parked in `run_reads`, where a Worker from before this existed
 * still sees it. Other reads are tried until they succeed, since a failure of one is no attempt's alone.
 */
export class Reads {
	readonly #storage: DurableObjectStorage;

	constructor(storage: DurableObjectStorage) {
		this.#storage = storage;
	}

	/**
	 * Keeps `reads` to read soon, behind those already waiting; one already waiting keeps its place. A day's reconcile
	 * already done is dropped. True when it kept any.
	 */
	async enqueue(reads: Read[]): Promise<boolean> {
		this.recover();
		const reconciled = await this.#storage.get<string>(RECONCILED);
		const kept = reads.filter((read) => read.kind !== "reconcile" || reconciled === undefined || read.day > reconciled);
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

	/** Whether any read waits, one waiting out a failure and a default-branch attempt's given up on included. */
	pending(): boolean {
		return this.#storage.sql.exec("SELECT 1 FROM run_reads LIMIT 1").toArray().length > 0;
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
	 * The attempts whose read was given up on the default branch as of then, which hold a release until read or cleared,
	 * as the parked row a Worker from before this holds it by does, so one rule decides both.
	 */
	holding(): Unread[] {
		return this.#storage.sql
			.exec<UnreadRow>(`${UNREAD} AND main = 1 ORDER BY given_up_at, run_id, attempt`)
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
			`UPDATE run_reads SET known = (SELECT json_object('branch', branch, 'workflow', workflow,
				'seen', json_object('status', status, 'conclusion', conclusion, 'updated', updated_at))
				FROM run_unread WHERE run_id = ?1 AND attempt = ?2) WHERE key = ?3`,
			run,
			attempt,
			key(read),
		);
		// Its day of failures has passed, so GitHub failing on it again gives it up at once.
		const passed = Date.now() - GIVE_UP;
		this.#storage.sql.exec(
			"UPDATE run_reads SET failed_at = min(coalesce(failed_at, ?1), ?1) WHERE key = ?2",
			passed,
			key(read),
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
		this.#storage.sql.exec("DELETE FROM run_reads WHERE key = ?", key({ kind: "run", id: run, attempt }));
		return true;
	}

	/** Keeps what `Runs` handed over: each read as it waited there, unless it waits here already, and its last reconcile. */
	async adopt({ rows, reconciled }: Handed): Promise<void> {
		for (const row of rows)
			this.#storage.sql.exec(
				"INSERT INTO run_reads (key, read, version, due) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO NOTHING",
				row.key,
				row.read,
				row.version,
				row.due,
			);
		const ours = await this.#storage.get<string>(RECONCILED);
		if (reconciled !== null && (ours === undefined || reconciled > ours))
			await this.#storage.put(RECONCILED, reconciled);
	}

	/** Keeps each of `reads` due now, unless it waits already: a failed read's wait is kept, so GitHub is never hurried. */
	#keep(reads: Read[]): void {
		for (const read of reads)
			this.#storage.sql.exec(
				`INSERT INTO run_reads (key, read, due) VALUES (?1, ?2, 0)
				ON CONFLICT (key) DO UPDATE SET read = ?2, version = version + 1,
					due = CASE WHEN parked > 0 THEN 0 ELSE due END,
					failed_at = CASE WHEN parked > 0 THEN NULL ELSE failed_at END,
					parked = 0`,
				key(read),
				JSON.stringify(read),
			);
	}

	/**
	 * Records that `row`, a read that failed with `err`, failed at `at`. Its day of failures starts with GitHub failing on
	 * the attempt's own requests and ends with any other failure, which says nothing of the attempt, so only failures
	 * of that kind in a row give it up; false when it was cleared meanwhile and no row is left, so its failure is nobody's.
	 */
	#failed(row: Row, err: unknown, at: number): boolean {
		// What the failure learnt of the attempt is kept across retries, since a later one may learn nothing.
		const known = err instanceof RunUnread && err.known !== null ? JSON.stringify(err.known) : null;
		return (
			this.#storage.sql
				.exec(
					"UPDATE run_reads SET due = ?1, failed_at = CASE WHEN ?2 THEN coalesce(failed_at, ?3) END, known = coalesce(?4, known) WHERE seq = ?5 RETURNING 1",
					at + RETRY,
					err instanceof RunUnread ? 1 : 0,
					at,
					known,
					row.seq,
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
	#giveUp(row: Row, what: Attempt, err: unknown, defaultBranch: string, at: number): boolean {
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
		const seen = [err.known, now.known === null ? null : (JSON.parse(now.known) as Known), what.known].filter(
			(k): k is Known => k != null,
		);
		const known = seen.reduce((a, b) => (b.seen.updated > a.seen.updated ? b : a), seen[0] ?? UNKNOWN);
		const main = known.branch !== "" && known.branch === defaultBranch;
		this.#storage.sql.exec(
			`INSERT OR REPLACE INTO run_unread (run_id, attempt, branch, workflow, main, error, given_up_at, status, conclusion, updated_at, cleared)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
			what.id,
			what.attempt,
			known.branch,
			known.workflow,
			main ? 1 : 0,
			err.message.slice(0, ERROR),
			at,
			known.seen.status,
			known.seen.conclusion,
			known.seen.updated,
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
				.exec<Row>(
					"SELECT * FROM run_reads WHERE seq > ? AND seq <= ? AND due <= ? AND parked = 0 ORDER BY seq LIMIT 1",
					after,
					last,
					now,
				)
				.toArray()[0];
			if (row === undefined) break;
			after = row.seq;
			const what = JSON.parse(row.read) as Read;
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
					if (await readRun(made, what.id, what.attempt)) changed = true;
					// Read at last: what was given up on no longer holds a release.
					const listed = this.#storage.sql.exec(
						"DELETE FROM run_unread WHERE run_id = ? AND attempt = ? RETURNING cleared",
						what.id,
						what.attempt,
					);
					if (listed.toArray().some((u) => u.cleared === 0)) changed = true;
				} else if (what.kind === "head") this.#keep((await headReads(made, what.sha, this.given())).map(run));
				else {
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
				if (what.kind === "run" && this.#giveUp(row, what, err, made.defaultBranch, Date.now())) {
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

/** Repository `id`'s `Runs` object, which read its runs before its `Repository` object did. */
export function runs(env: Env, id: number) {
	return env.RUNS.get(env.RUNS.idFromName(String(id)));
}

/** What a `Runs` object hands over: the reads it kept, and the last day whose reconcile it read. */
export interface Handed {
	rows: Row[];
	reconciled: string | null;
}

/**
 * The object that read one repository's runs before its `Repository` object took the queue over. It reads nothing now:
 * it hands what it kept to that object, once, and forgets it. Its class goes once a deploy shipped that.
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
