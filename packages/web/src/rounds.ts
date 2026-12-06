import {
	BaseMerges,
	type FindingOutcome,
	type History,
	parseWorkerReviews,
	type ReviewRun,
	type ReviewsPage,
	RISK_FILE,
	riskFileId,
	SETTLED,
	type SeatRole,
	type Status,
} from "@kixel-ai/quest-core/core";
import { countedReview, GitHubDeadline, type GitHubReader, history, reviewStatuses } from "@kixel-ai/quest-core/github";
import { chunks } from "./chunks";
import type * as raw from "./raw";
import type { LocalReview } from "./review";
import type { Db } from "./store";

// Local review rounds as `quest review` posts them: each run's classification of a PR's head and each seat's round on
// it, in place of the PR body's `## Review` record, and each finding's outcome as it settles. A post is appended to
// the `posts` stream as sent and its rows derive from it alone, beside the online reviewers' rounds a repository's
// reads derive, marked `origin = 'post'`. Only a run with recorded GitHub push verification can gate anything.
// Earlier runs remain telemetry. A head's review is the newest verified run that applies to its diff.

/** The rows of `review_rounds` and `review_findings` this stream writes. */
export const POST = "post";

/** The kind of entry a review post is. */
export const KIND = "reviews";

/** What a review post's entry keeps of what the Worker knew when it accepted it. */
export interface Context {
	sender: number;
	/** Each repository it names, as lowercase `owner/repo`, by id. */
	repositories: Record<string, number>;
	/** The ids of those the Worker considered writable when the sender posted. */
	writers: number[];
	/** Whether GitHub confirmed each push grant, absent from older posts. */
	pushVerified?: true;
}

/** A posted round's id: unique within its PR, since a session's rounds are numbered. */
export const roundId = (harness: string, session: string, round: number) => `${POST}:${harness}:${session}:${round}`;

/** A posted finding's id: its round's, and its place in the round from 1. */
export const findingId = (round: string, finding: number) => `${round}:${finding}`;

/** The id of the round whose finding an outcome settles. */
export const outcomeRound = (o: FindingOutcome) => roundId(o.harness, o.session, o.round);

/** Whether a resent finding names what the one stored in its place did: the same lines and title. */
const NAMED = `f.path IS excluded.path AND f.start_line IS excluded.start_line AND f.end_line IS excluded.end_line
	AND f.title IS excluded.title`;

/**
 * Whether a resent finding is the one stored in its place, so its outcome still holds: it is {@link NAMED} alike, with
 * no other body where both name one, so a body added later keeps it but a corrected one does not.
 */
const SAME = `${NAMED} AND (f.body IS NULL OR excluded.body IS NULL OR f.body = excluded.body)`;

/**
 * The statements that write a review post's runs, rounds, findings, and outcomes in repository `repositoryId` into
 * tables named after `shadow`, in its database: a few per table, each binding its rows as JSON, so a post costs a
 * handful of statements however much it holds.
 */
export function derive(env: Env, entry: raw.Entry, shadow: string, repositoryId: number): D1PreparedStatement[] {
	const { sender, repositories, writers, pushVerified } = entry.context as Context;
	const writer = writers.includes(repositoryId);
	const upload = parseWorkerReviews(JSON.parse(entry.body as string));
	const id = (name: string) => {
		const found = repositories[name];
		if (found === undefined) throw new Error(`the review post names ${name}, which its entry never resolved`);
		return found;
	};
	const records: unknown[] = [];
	const rounds: unknown[] = [];
	const findings: unknown[] = [];
	for (const [i, run] of upload.runs.entries()) {
		if (id(run.repository) !== repositoryId) continue;
		// Unique by its post's time and sender and its place in it, padded so a later run of one post sorts after an
		// earlier one; a 1 MB post holds far fewer than a million runs.
		const record = `${entry.at}:${sender}:${String(i).padStart(6, "0")}`;
		const c = run.risk.classifier;
		// The rest of the run, which the columns beside it do not hold, so the row holds each of its fields once.
		const rest: Partial<ReviewRun> = { ...run };
		for (const field of COLUMNED) delete rest[field];
		records.push([
			repositoryId,
			run.number,
			record,
			run.head,
			run.base.ref,
			run.base.sha,
			run.risk.tier,
			run.risk.reason,
			run.risk.classified,
			// The column outlived the classes the `## Low` list replaced; nothing reads it.
			null,
			c?.harness ?? null,
			c?.model ?? null,
			c?.effort ?? null,
			c?.session ?? null,
			run.outcome,
			writer ? 1 : 0,
			run.risk.riskFile,
			// Nested, so the row's JSON escapes it once; SQL reads it back as JSON text with `->`.
			rest,
			writer && pushVerified === true ? 1 : 0,
		]);
		for (const r of run.rounds) {
			const round = roundId(r.harness, r.session, r.round);
			rounds.push([
				repositoryId,
				run.number,
				round,
				r.harness,
				r.model,
				r.effort,
				run.head,
				r.round,
				r.seat,
				r.session,
				r.score,
				r.rationale,
				record,
				r.findings.length,
				r.notes ?? null,
			]);
			for (const [n, f] of r.findings.entries())
				findings.push([
					repositoryId,
					run.number,
					findingId(round, n + 1),
					round,
					f.path,
					f.start,
					f.end,
					f.severity,
					f.title,
					f.body ?? null,
				]);
		}
	}
	const outcomes = upload.outcomes
		.filter((o) => id(o.repository) === repositoryId)
		.map((o) => [repositoryId, o.number, findingId(outcomeRound(o), o.finding), o.outcome, o.reason]);
	const each = (rows: unknown[], sql: (rows: string) => D1PreparedStatement) => chunks(rows).map(sql);
	const v = (i: number) => `j.value ->> '$[${i}]'`;
	return [
		...each(records, (part) =>
			env.DB.prepare(
				`INSERT OR REPLACE INTO ${shadow}review_records (repository_id, number, id, head, base_ref, base, tier, reason,
					classified, class, classifier_harness, classifier_model, classifier_effort, classifier_session, outcome,
					writer, risk_file, run, push_verified, sender, at)
				SELECT ${Array.from({ length: 17 }, (_, i) => v(i)).join(", ")}, j.value -> '$[17]', ${v(18)}, ?2, ?3
				FROM json_each(?1) j`,
			).bind(part, sender, entry.at),
		),
		// A round sent again drops the findings it no longer holds; one it holds keeps its outcome while it is the same
		// finding, so a host resending a round loses nothing that settled, nor the bodies and notes an older release leaves
		// out.
		...each(rounds, (part) =>
			env.DB.prepare(
				// Qualified, since json_each has an `id` of its own.
				`DELETE FROM ${shadow}review_findings AS f WHERE f.origin = '${POST}' AND EXISTS (SELECT 1 FROM json_each(?1) j
					WHERE f.repository_id = ${v(0)} AND f.number = ${v(1)} AND f.round_id = ${v(2)}
					AND CAST(substr(f.id, length(f.round_id) + 2) AS INTEGER) > ${v(13)})`,
			).bind(part),
		),
		// A resent round keeps when it was first posted, so a resend after the pick moves no workflow phase.
		...each(rounds, (part) =>
			env.DB.prepare(
				`INSERT INTO ${shadow}review_rounds (repository_id, number, id, origin, reviewer, harness, model, effort, head,
					round, seat, session, score, rationale, record, notes, at)
				SELECT ${v(0)}, ${v(1)}, ${v(2)}, '${POST}', ${v(3)}, ${v(3)}, ${v(4)}, ${v(5)}, ${v(6)}, ${v(7)}, ${v(8)},
					${v(9)}, ${v(10)}, ${v(11)}, ${v(12)}, ${v(14)}, ?2 FROM json_each(?1) j WHERE true
				ON CONFLICT (repository_id, number, id) DO UPDATE SET origin = excluded.origin, reviewer = excluded.reviewer,
					harness = excluded.harness, model = excluded.model, effort = excluded.effort, head = excluded.head,
					round = excluded.round, seat = excluded.seat, session = excluded.session, score = excluded.score,
					rationale = excluded.rationale, record = excluded.record, notes = coalesce(excluded.notes, notes)`,
			).bind(part, entry.at),
		),
		...each(findings, (part) =>
			env.DB.prepare(
				`INSERT INTO ${shadow}review_findings AS f (repository_id, number, id, origin, round_id, path, start_line,
					end_line, severity, title, body, outcome, reason)
				SELECT ${v(0)}, ${v(1)}, ${v(2)}, '${POST}', ${v(3)}, ${v(4)}, ${v(5)}, ${v(6)}, ${v(7)}, ${v(8)}, ${v(9)},
					'uncertain', NULL FROM json_each(?1) j WHERE true
				ON CONFLICT (repository_id, number, id) DO UPDATE SET path = excluded.path, start_line = excluded.start_line,
					end_line = excluded.end_line, severity = excluded.severity, title = excluded.title,
					body = CASE WHEN excluded.body IS NULL AND ${NAMED} THEN f.body ELSE excluded.body END,
					outcome = CASE WHEN ${SAME} THEN f.outcome ELSE 'uncertain' END,
					reason = CASE WHEN ${SAME} THEN f.reason END`,
			).bind(part),
		),
		...each(outcomes, (part) =>
			env.DB.prepare(
				// A supersession settles only an open finding, so an explicit verdict outranks it whichever the log holds first.
				`UPDATE ${shadow}review_findings AS f SET outcome = ${v(3)}, reason = ${v(4)} FROM json_each(?1) j
				WHERE f.repository_id = ${v(0)} AND f.number = ${v(1)} AND f.id = ${v(2)} AND f.origin = '${POST}'
				AND NOT (${v(3)} = 'superseded' AND f.outcome != 'uncertain')`,
			).bind(part),
		),
	];
}

/** The PRs of repository `repositoryId` whose review post `entry` holds a run that can gate them. */
export function governed(entry: raw.Entry, repositoryId: number): number[] {
	const { repositories, writers, pushVerified } = entry.context as Context;
	if (!writers.includes(repositoryId) || pushVerified !== true) return [];
	const { runs } = parseWorkerReviews(JSON.parse(entry.body as string));
	return runs.filter((run) => repositories[run.repository] === repositoryId).map((run) => run.number);
}

/** A window holding a run derived by a Worker from before runs were kept whole, which a rebuild of the posts log fills. */
export class Unkept extends Error {}

/** Throws {@link Unkept} naming PRs `numbers`, which hold runs not kept whole, if any. */
function refuseUnkept(numbers: number[]): void {
	if (numbers.length > 0)
		throw new Unkept(
			`runs not yet kept whole by a rebuild of the posts log, on ${[...new Set(numbers)].map((n) => `#${n}`).join(", ")}`,
		);
}

/** The columns of `review_records` that {@link kept} reads a run back from. */
const KEPT = `number, head, base_ref, base, tier, reason, classified, classifier_harness, classifier_model,
	classifier_effort, classifier_session, risk_file, outcome, run`;

/** The rows of PRs `numbers` that {@link kept} reads, by number, in the order the Worker received their posts. */
const keptRows = (db: Db, repositoryId: number, numbers: number[]) =>
	db
		.prepare(
			`SELECT ${KEPT} FROM review_records
			WHERE repository_id = ?1 AND number IN (SELECT value FROM json_each(?2)) ORDER BY number, at, id`,
		)
		.bind(repositoryId, JSON.stringify(numbers));

/**
 * The runs `rows` hold, each as the deployed quest's `parseWorkerReviews` read its posted entry. Throws {@link Unkept} for a
 * run derived by a Worker from before runs were kept whole, rather than read back part of one.
 */
function kept(rows: KeptRun[]): ReviewRun[] {
	refuseUnkept(rows.filter((row) => row.run === null).map((row) => row.number));
	return rows.map((d) => {
		const { repository, rounds, ...calibration } = JSON.parse(d.run as string) as Omit<ReviewRun, Columned>;
		return {
			repository,
			number: d.number,
			head: d.head,
			base: { ref: d.base_ref, sha: d.base },
			risk: {
				tier: d.tier,
				reason: d.reason,
				classified: d.classified,
				classifier:
					d.classifier_harness === null
						? null
						: {
								harness: d.classifier_harness,
								model: d.classifier_model as string,
								effort: d.classifier_effort as string,
								session: d.classifier_session as string,
							},
				riskFile: d.risk_file,
			},
			outcome: d.outcome,
			rounds,
			...calibration,
		};
	});
}

/**
 * The runs posted on pulls `numbers` of repository `repositoryId`, whose index `db` is, each as the deployed quest's
 * `parseWorkerReviews` reads its posted entry, by number, then in the order the Worker received their posts (each entry's
 * `at`, then its sender and the run's place in its post), as the merge gate orders review records. A later run that
 * sends one of its rounds again, corrected or not, changes only the current rows. Throws {@link Unkept} for a run
 * derived by a Worker from before runs were kept whole.
 */
export async function postedRuns(db: Db, repositoryId: number, numbers: number[]): Promise<ReviewRun[]> {
	return kept((await keptRows(db, repositoryId, numbers).all<KeptRun>()).results);
}

/**
 * `status` of PR `number` in repository `repositoryId`, whose index `db` is, saying whether a writer's push-verified
 * posted run names its unrecorded `quest review` status, so `quest status` tells a run awaiting its post from one
 * awaiting only its success. Only such a post records a review, and anyone who reads the PR can name the status.
 */
export async function storedStatus(db: Db, repositoryId: number, number: number, status: Status): Promise<Status> {
	if (status.unrecorded === null) return status;
	const found = await db
		.prepare(
			`SELECT 1 AS found FROM review_records WHERE repository_id = ?1 AND number = ?2 AND writer = 1
			AND push_verified = 1 AND run ->> '$.status' = ?3 LIMIT 1`,
		)
		.bind(repositoryId, number, status.unrecorded.status)
		.first<number>("found");
	return { ...status, unrecorded: { ...status.unrecorded, stored: found !== null } };
}

/**
 * The most characters of runs and outcomes one page of {@link postedPage} holds, past its first PR, which it
 * holds whatever its size, since a page never splits a PR: about one post's worth, as a post holds at most a megabyte.
 */
export const PAGE = 1024 * 1024;

/**
 * What an outcome's row costs a page past its reason, `review_findings` aliased `f`: its round's id twice over, for the
 * harness and session it repeats, and room for the repository's name, its numbers, and its keys.
 */
const OUTCOME = "2 * length(f.round_id) + 256";

/** The settled outcomes of posted findings, as `review_findings` aliased `f` holds them. */
const SETTLED_POSTED = `f.origin = '${POST}' AND f.outcome IN (${SETTLED.map((outcome) => `'${outcome}'`).join(", ")})`;

/**
 * The page of posted reviews of those of PRs `numbers` after `after` that have any, in repository `repositoryId`,
 * whose index `db` is: each PR's runs, as {@link postedRuns} reads them, and the outcomes its posted findings now hold,
 * each naming the repository as the run that last sent its round did. Throws {@link Unkept} while any run of the
 * window from `after` on is one a rebuild has not kept whole, so no page serves part of the window's history.
 */
export async function postedPage(db: Db, repositoryId: number, numbers: number[], after: number): Promise<ReviewsPage> {
	const { results: sizes } = await db
		.prepare(
			`SELECT number, sum(length(reason) + coalesce(length(run), 0)) + coalesce((SELECT sum(length(f.reason) + ${OUTCOME})
					FROM review_findings f WHERE f.repository_id = ?1 AND f.number = d.number AND ${SETTLED_POSTED}), 0) AS size,
				max(run IS NULL) AS unkept
			FROM review_records d
			WHERE repository_id = ?1 AND number IN (SELECT value FROM json_each(?2)) AND number > ?3
			GROUP BY number ORDER BY number`,
		)
		.bind(repositoryId, JSON.stringify(numbers), after)
		.all<{ number: number; size: number; unkept: number }>();
	refuseUnkept(sizes.filter((row) => row.unkept === 1).map((row) => row.number));
	const page: number[] = [];
	let size = 0;
	for (const row of sizes) {
		if (page.length > 0 && size + row.size > PAGE) break;
		page.push(row.number);
		size += row.size;
	}
	if (page.length === 0) return { pulls: [], next: null };
	const [runs, outcomes] = await db.batch([
		keptRows(db, repositoryId, page),
		// Only a posted finding's current row holds its outcome, which a later post may have settled or reopened.
		db
			.prepare(
				`SELECT d.run ->> '$.repository' AS repository, f.number, r.harness, r.session, r.round,
					CAST(substr(f.id, length(f.round_id) + 2) AS INTEGER) AS finding, f.outcome, f.reason
				FROM review_findings f
				JOIN review_rounds r ON r.repository_id = f.repository_id AND r.number = f.number AND r.id = f.round_id
				JOIN review_records d ON d.repository_id = r.repository_id AND d.number = r.number AND d.id = r.record
				WHERE f.repository_id = ?1 AND f.number IN (SELECT value FROM json_each(?2)) AND ${SETTLED_POSTED}
				ORDER BY f.number, r.harness, r.session, r.round, finding`,
			)
			.bind(repositoryId, JSON.stringify(page)),
	]);
	const read = kept((runs?.results ?? []) as unknown as KeptRun[]);
	const settled = (outcomes?.results ?? []) as unknown as FindingOutcome[];
	const last = page[page.length - 1] as number;
	return {
		pulls: page.map((number) => ({
			number,
			runs: read.filter((run) => run.number === number),
			outcomes: settled.filter((o) => o.number === number),
		})),
		next: sizes.length > page.length ? String(last) : null,
	};
}

/** The fields of a posted run that `review_records` keeps in columns of their own, not in its `run`. */
const COLUMNED = ["number", "head", "base", "risk", "outcome"] as const;
type Columned = (typeof COLUMNED)[number];

/** A `review_records` row as {@link kept} reads it. */
interface KeptRun {
	number: number;
	head: string;
	base_ref: string;
	base: string;
	tier: ReviewRun["risk"]["tier"];
	reason: string;
	classified: ReviewRun["risk"]["classified"];
	classifier_harness: string | null;
	classifier_model: string | null;
	classifier_effort: string | null;
	classifier_session: string | null;
	risk_file: string | null;
	outcome: ReviewRun["outcome"];
	run: string | null;
}

/** A PR's gating run: one its sender posted while they could push to the repository. */
export interface Posted {
	head: string;
	baseRef: string;
	base: string;
	tier: "low" | "medium" | "high";
	reason: string;
	classified: "low" | "medium" | "high";
	/** The base's risk file its classifier read, as quest's `riskFileId` names it, or null when the run did not say. */
	riskFile: string | null;
	outcome: ReviewRun["outcome"];
	at: number;
	/** Its record's id, which orders the runs of one post as sent. */
	id: string;
}

/**
 * The PR's gating runs that may decide its review at `head`, the latest for each head, base ref, and merge base it
 * reviewed: those on `head` first, then the rest by when the PR first had their heads, newest first, and a head it never
 * had last. So a later run replaces an earlier one only where it read the same diff, and a retarget that returns finds
 * the original base's review again.
 */
async function candidates(db: Db, repositoryId: number, number: number, head: string): Promise<Posted[]> {
	// When the PR first had each head, which the index keeps beside them.
	const { results } = await db
		.prepare(
			`SELECT id, head, base_ref, base, tier, reason, classified, risk_file, outcome, at, (SELECT h.seen_at FROM pull_heads h
			WHERE h.repository_id = d.repository_id AND h.number = d.number AND h.head_sha = d.head) AS seen
		FROM review_records d WHERE repository_id = ?1 AND number = ?2 AND writer = 1 AND push_verified = 1
		ORDER BY head = ?3 DESC, seen IS NULL, seen DESC, at DESC, id DESC`,
		)
		.bind(repositoryId, number, head)
		.all<{
			id: string;
			head: string;
			base_ref: string;
			base: string;
			tier: Posted["tier"];
			reason: string;
			classified: Posted["classified"];
			risk_file: string | null;
			outcome: Posted["outcome"];
			at: number;
			seen: number | null;
		}>();
	const read = new Set<string>();
	return results.flatMap(({ base_ref: baseRef, risk_file: riskFile, seen: _, ...row }) => {
		const key = `${row.head}\0${baseRef}\0${row.base}`;
		if (read.has(key)) return [];
		read.add(key);
		return [{ ...row, baseRef, riskFile }];
	});
}

/** What the review lookup reads and rewrites of Quest's status. */
export type Reviewed = Pick<Status, "state" | "head" | "reviewRecord" | "risk">;

/** A head's review as every reader counts it. */
export interface HeadReview<S extends Reviewed = Status> {
	/** Quest's status, with the review record and risk of the posted run that counts, none without one. */
	status: S;
	/** Where they came from: a writer's posted run, or none. */
	source: "post" | null;
	/** When the review that counts was posted; else null. */
	at: number | null;
	/** The head of the posted run that applies to the live head, a withdrawn one included; else null. */
	reviewed: string | null;
	/**
	 * Whether what counts is a writer's posted run with findings open that applies to the head, on it or on one with the
	 * same diff, which takes its review away; a stale run's findings judged other code.
	 */
	withdrawn: boolean;
	/** Whether what counts is a run on an earlier head that the live head only cleanly merged the base into since. */
	carried: boolean;
	/**
	 * Whether the tier of what counts binds to the base's risk file as it is now: a run on the head itself, or one
	 * carried across clean merges of the base that names that file, as quest's land gate counts it.
	 */
	bound: boolean;
	/**
	 * Which read a carry needs failed and why, of the head's merges of the base or of the forge's `quest review` status,
	 * which leaves a run counting only as its diff says; else null. A failed status read wins over a failed walk.
	 */
	unread: Unread | null;
}

/** A read the review lookup could not make. */
interface Unread {
	read: "history" | "status";
	why: string;
}

/**
 * The one lookup of a PR's review, from posted runs alone: nothing here reads the PR body. Of the gating posted runs
 * {@link candidates} lists, the newest that applies to the live head counts: one for the base and merge base it read, on
 * that head or on one whose diff from the base is the same. With none that applies, a run whose diff GitHub would not
 * serve, newest head first; else a stale review: on a commit of a card's answers, the newest run on the diff the tap
 * saw; else the newest head's run. A run with findings open counts for none wherever it falls, and one that applies is
 * reported withdrawn. A head that only cleanly merged the base since a run's head has that run's diff, as quest's
 * `BaseMerges` judges it; such a carried pass yields to a newer failing `quest review` status the forge counts for the
 * head, which withdraws it, and a newer passing one dates it. `base` is the PR's base branch, asked for only when a
 * writer posted; `db` is its repository's index.
 */
export async function counted<S extends Reviewed>(
	db: Db,
	forge: Comparing,
	repo: { id: number },
	pr: { number: number; base: string | (() => Promise<string>) },
	status: S,
): Promise<HeadReview<S>> {
	let unread: Unread | null = null;
	const none = (): HeadReview<S> => ({
		status: { ...status, reviewRecord: null, risk: null },
		source: null,
		at: null,
		reviewed: null,
		withdrawn: false,
		carried: false,
		bound: false,
		unread,
	});
	const posts = await candidates(db, repo.id, pr.number, status.head);
	if (posts.length === 0) return none();
	const base = typeof pr.base === "string" ? pr.base : await pr.base();
	const reads = forge.compare(base);
	// Each failed read is logged; the first is kept, unless a status read failed after it, since the queue waits only on
	// that one. A deadline is the caller's.
	const failed = (error: unknown, read: Unread["read"], what: string) => {
		if (error instanceof GitHubDeadline || !(error instanceof Error)) throw error;
		const why = `${what}: ${error.message}`;
		console.warn(`#${pr.number}'s review: ${why}`);
		if (unread === null || read === "status") unread = { read, why };
	};
	// Whether `head`, which `merges` walks, only merged the base since `sha`. A read that fails carries nothing, so the
	// run counts only as its diff says.
	const carries = async (head: string, merges: BaseMerges, sha: string): Promise<boolean> => {
		try {
			return await merges.reaches(sha);
		} catch (error) {
			failed(error, "history", `cannot check whether ${head} only merged the base since ${sha}`);
			return false;
		}
	};
	// One walk per head, so its chain is read once.
	const merges = new BaseMerges(reads.history, status.head);
	const relate = (then: string) => relation(status.head, then, reads, () => carries(status.head, merges, then));
	// A run carried to a card's answers stands for their commit as one on its head would, so with findings open it too
	// takes back the review the tap carried.
	const review = ({ posted, state, carried = false }: Weighed, tapped = false): HeadReview<S> => ({
		status:
			posted.outcome === "findings open"
				? { ...status, reviewRecord: null, risk: null }
				: {
						...status,
						reviewRecord: { state, head: posted.head, localReview: posted.outcome !== "passed with no local reviewer" },
						risk: {
							tier: posted.tier,
							reason: posted.reason,
							classified: posted.classified,
							state,
						},
					},
		source: "post",
		at: posted.at,
		reviewed: tapped || state === "current" || state === "diff-identical" ? posted.head : null,
		withdrawn: posted.outcome === "findings open" && (tapped || state === "current" || state === "diff-identical"),
		carried,
		// `standing` already found any risk file it names to be the base's.
		bound: state === "current" || (carried && posted.riskFile !== null),
		unread,
	});
	// A carried pass answers to the `quest review` status the forge's land gate counts for the head: one that failed
	// withdraws it, as a posted run with findings open would, since the gate refuses the head whenever the post came,
	// and a newer pass dates it, so a card hidden by a drop for that failure comes back, unless it was classified against
	// a risk file an open PR's base no longer has, as `standing` refuses a run. A status read that fails leaves the run
	// counting only as its diff says, `alone`.
	const gated = async (posted: Posted, alone: Weighed): Promise<HeadReview<S>> => {
		const found = review({ posted, state: "diff-identical", carried: true });
		if (found.status.reviewRecord === null || reads.reviewStatus === undefined) return found;
		let gate: Awaited<ReturnType<NonNullable<Reads["reviewStatus"]>>>;
		try {
			gate = await reads.reviewStatus(pr.number, status.head, status.state === "merged");
		} catch (error) {
			failed(error, "status", `cannot read the quest review status that counts for ${status.head}`);
			return review(alone);
		}
		if (gate === null) return found;
		if (!gate.passed)
			return {
				...found,
				status: { ...status, reviewRecord: null, risk: null },
				at: Math.max(posted.at, gate.at),
				withdrawn: true,
			};
		if (gate.at <= posted.at) return found;
		if (status.state === "open" && gate.riskFile !== (await reads.riskFile())) return found;
		return { ...found, at: gate.at };
	};
	// Newest first, the later of one post's runs first, so the first that applies is the verdict; those that do not keep
	// their head order for the fallbacks.
	const newest = posts
		.map((posted, order) => ({ posted, order }))
		.filter(({ posted }) => posted.baseRef === base)
		.sort((a, b) => b.posted.at - a.posted.at || (a.posted.id < b.posted.id ? 1 : a.posted.id > b.posted.id ? -1 : 0));
	const fallbacks: (Weighed & { order: number })[] = [];
	// Once a newer run read a risk file the base no longer has, an older run that names none may have read it too, so
	// only one naming the base's own still stands for the head.
	let moved = false;
	for (const { posted, order } of newest) {
		if (moved && posted.riskFile === null) continue;
		const state = await standing(status, posted, reads, relate);
		if (state === null) continue;
		if (state === "moved") {
			fallbacks.push({ posted, state: "stale", moved: true, order });
			// Findings stand whichever risk file set the tier, so open ones on this code, or on code whose diff is unknown,
			// still withdraw every older run's review; those on another diff do not.
			if (posted.outcome === "findings open" && (await relate(posted.head)) !== "other") break;
			moved = true;
			continue;
		}
		if (state === "carried" || state === "kept")
			return gated(posted, { posted, state: state === "kept" ? "diff-identical" : "stale" });
		if (state === "current" || state === "diff-identical") return review({ posted, state });
		fallbacks.push({ posted, state, order });
	}
	fallbacks.sort((a, b) => a.order - b.order);
	const unknown = fallbacks.find((f) => f.state === "unknown");
	if (unknown !== undefined) return review(unknown);
	// A card's answers carry the review of the diff their tap saw, so only the runs on that diff stand for a commit of
	// them, the newest counting; otherwise the newest head's.
	const tapped = await db
		.prepare("SELECT card_head FROM card_answers WHERE repository_id = ? AND number = ? AND head = ?")
		.bind(repo.id, pr.number, status.head)
		.first<string>("card_head");
	let stale: Weighed | undefined;
	if (tapped !== null) {
		const seen = await reads.diff(tapped);
		const fromTap = new BaseMerges(reads.history, tapped);
		for (const f of fallbacks)
			if (
				f.state === "stale" &&
				// The answers changed the diff, not the risk file the run's tier came from.
				!f.moved &&
				(stale === undefined ||
					f.posted.at > stale.posted.at ||
					(f.posted.at === stale.posted.at && f.posted.id > stale.posted.id)) &&
				(f.posted.head === tapped ||
					(seen !== null && (await reads.diff(f.posted.head)) === seen) ||
					(await carries(tapped, fromTap, f.posted.head)))
			)
				stale = f;
	} else stale = fallbacks.find((f) => f.state === "stale");
	return stale === undefined ? none() : review(stale, tapped !== null);
}

/** A posted run and how it stands for the live head. */
interface Weighed {
	posted: Posted;
	state: NonNullable<Status["reviewRecord"]>["state"];
	/** Whether it is stale for naming a risk file other than the base's. */
	moved?: boolean;
	/** Whether it counts because the head only cleanly merged the base since its head. */
	carried?: boolean;
}

/**
 * What one lookup reads of a forge's comparisons with the base, each asked once: a head's merge base, its diff's digest, and the
 * risk file at the base's tip as quest's `riskFileId` names it.
 */
export interface Reads {
	mergeBase(sha: string): Promise<string | null>;
	/** A digest of the head's diff, equal only for the same diff, so a diff of any size holds constant memory. */
	diff(sha: string): Promise<string | null>;
	riskFile(): Promise<string>;
	/** The repository's history with this base branch, which `BaseMerges` walks. */
	history: History;
	/**
	 * The `quest review` status the forge's land gate counts for pull `number` at `head`, on it or on a commit whose diff
	 * it keeps: whether it passed, when it was set, and the risk file it names, or null for none. Absent on a forge that
	 * sets no such statuses.
	 */
	reviewStatus?(
		number: number,
		head: string,
		merged: boolean,
	): Promise<{ passed: boolean; at: number; riskFile: string } | null>;
}

/** What the review lookup reads of a repository's forge. */
export interface Comparing {
	/** Its comparisons with base branch `base`. */
	compare(base: string): Reads;
}

/** The review lookup's reads of a GitHub repository. */
export function onGitHub(github: GitHubReader, repo: { owner: string; name: string }): Comparing {
	return {
		compare: (base) => comparisons(github, repo, base),
	};
}

/**
 * Reads of `repo`'s comparisons with `base`, null where GitHub won't answer, as for a diff too large to serve or a head
 * gone. A merge base GitHub fails to read throws, since taking it for a moved base would pass over a newer run.
 */
function comparisons(github: GitHubReader, repo: { owner: string; name: string }, base: string): Reads {
	const path = `/repos/${repo.owner}/${repo.name}/compare/${encodeURIComponent(base)}`;
	const allow = [404, 406, 422];
	const answered = (response: Response) => (response.ok ? response : null);
	const once = (ask: (sha: string) => Promise<string | null>) => {
		const known = new Map<string, Promise<string | null>>();
		return (sha: string) => {
			let found = known.get(sha);
			if (found === undefined) {
				found = ask(sha);
				known.set(sha, found);
			}
			return found;
		};
	};
	let riskFile: Promise<string> | undefined;
	const pull = (number: number) => ({ owner: repo.owner, repo: repo.name, number, base });
	return {
		history: history(github, { owner: repo.owner, repo: repo.name, base }),
		reviewStatus: async (number, head, merged) => {
			const statuses = await reviewStatuses(github, pull(number));
			const { counted } = await countedReview(github, pull(number), head, statuses, { report: true, merged });
			if (counted === null || (counted.state !== "current" && counted.state !== "diff-identical")) return null;
			const set = statuses.find((each) => each.oid === counted.oid)?.status.createdAt;
			if (typeof set !== "string") throw new Error(`the quest review status on ${counted.oid} names no time`);
			return { passed: counted.passed, at: Date.parse(set), riskFile: counted.attested.riskFile };
		},
		mergeBase: once(async (sha) => {
			const compared = answered(await github.request(`${path}...${sha}?per_page=1`, { allow }));
			if (compared === null) return null;
			return (await compared.json<{ merge_base_commit?: { sha?: string } }>()).merge_base_commit?.sha ?? null;
		}),
		riskFile: () => {
			riskFile ??= baseRiskFile(github, repo, base);
			return riskFile;
		},
		diff: once(async (sha) => {
			try {
				return await github.digest(`${path}...${sha}`, { accept: "application/vnd.github.diff", allow });
			} catch (error) {
				// A diff GitHub fails to serve leaves the run unknown.
				if (error instanceof GitHubDeadline || !(error instanceof Error)) throw error;
				return null;
			}
		}),
	};
}

/**
 * The risk file at the tip of `repo`'s branch `base`, as quest's `riskFileId` names it: the root tree's entry, a
 * symlink's own blob as Git reads it.
 */
async function baseRiskFile(
	github: GitHubReader,
	repo: { owner: string; name: string },
	base: string,
): Promise<string> {
	// GitHub takes a ref in place of a tree's SHA, so one request reads the tip's root tree.
	const ref = `refs/heads/${base.split("/").map(encodeURIComponent).join("/")}`;
	const response = await github.request(`/repos/${repo.owner}/${repo.name}/git/trees/${ref}`);
	const root = await response.json<{ tree: { path: string; sha: string }[]; truncated?: boolean }>();
	const entry = root.tree.find((e) => e.path === RISK_FILE);
	if (entry === undefined && root.truncated)
		throw new Error(`the tree at ${base}'s tip is too large to list, so its ${RISK_FILE} cannot be found`);
	return riskFileId(entry?.sha ?? null);
}

/**
 * Whether the posted run stands for the PR's head: null when the base's merge base with the reviewed head is no longer
 * the one it read, as after a retarget or a reset base; `moved` on an open PR when it names a risk file other than the
 * base's; and otherwise by whether its head's diff is the live head's, or the live head only merged the base since.
 */
async function standing(
	{ state, head }: Reviewed,
	posted: Posted,
	reads: Reads,
	relate: (then: string) => Promise<Relation>,
): Promise<"current" | "diff-identical" | "carried" | "kept" | "stale" | "unknown" | "moved" | null> {
	if ((await reads.mergeBase(posted.head)) !== posted.base) return null;
	// Its tier set how much review the head got, so a run classified against a risk file the base has since changed,
	// which may no longer hold that tier, covers it no longer. Only an open PR can still land, and a
	// closed one's base may be gone.
	if (state === "open" && posted.riskFile !== null && posted.riskFile !== (await reads.riskFile())) return "moved";
	if (posted.head === head) return "current";
	const related = await relate(posted.head);
	return related === null ? "unknown" : related === "same" ? "diff-identical" : related === "other" ? "stale" : related;
}

/**
 * How a head relates to an earlier one: the `same` diff, `kept` when it also only cleanly merged the base since,
 * `carried` when it did so with a diff whose text differs or is unknown, `other` code, or null when a diff is unknown
 * and nothing carries it.
 */
type Relation = "same" | "kept" | "carried" | "other" | null;

/** How `head` relates to `then`, where `carries` says whether `head` only merged the base since. */
async function relation(head: string, then: string, reads: Reads, carries: () => Promise<boolean>): Promise<Relation> {
	if (then === head) return "same";
	const [now, was] = [await reads.diff(head), await reads.diff(then)];
	const same = now !== null && now === was;
	// Walked even for the same diff, since only a carry across clean merges of the base binds a run's tier to the
	// head, and a merge of the base changes the diff's text wherever the base touched the PR's files.
	if (await carries()) return same ? "kept" : "carried";
	if (same) return "same";
	return now === null || was === null ? null : "other";
}

/** A posted round as a merge card or a closed PR's row shows it, with how its findings settled. */
export interface ShownRound {
	harness: string;
	model: string;
	effort: string;
	seat: SeatRole;
	session: string;
	round: number;
	head: string;
	score: number | null;
	rationale: string | null;
	at: number;
	/** Its findings in the order it raised them, each with how it settled, `uncertain` while it has not. */
	findings: ShownFinding[];
}

/** A posted finding as a merge card lists it. */
export interface ShownFinding {
	path: string;
	/** Its first line, null where none fits. */
	start: number | null;
	severity: string;
	title: string;
	outcome: string;
}

/**
 * The SQL for the PR's posted rounds used in historical metrics and merge cards, including earlier writers' rounds.
 */
export const shownRounds = (alias: string) => `(SELECT json_group_array(json_object('harness', o.harness,
	'model', o.model, 'effort', o.effort, 'seat', o.seat, 'session', o.session, 'round', o.round, 'head', o.head,
	'score', o.score, 'rationale', o.rationale, 'at', o.at,
	'findings', json((SELECT json_group_array(json_object('path', f.path, 'start', f.start_line,
		'severity', f.severity, 'title', f.title, 'outcome', f.outcome)) FROM (SELECT f.* FROM review_findings f
		WHERE f.repository_id = o.repository_id AND f.number = o.number AND f.round_id = o.id
		ORDER BY CAST(substr(f.id, length(f.round_id) + 2) AS INTEGER)) f))))
	FROM (SELECT o.* FROM review_rounds o
		JOIN review_records d ON d.repository_id = o.repository_id AND d.number = o.number AND d.id = o.record
		WHERE o.repository_id = ${alias}.repository_id AND o.number = ${alias}.number AND o.origin = '${POST}'
			AND d.writer = 1
		ORDER BY o.at, o.id) o)`;

/** How many of a round's findings settled each way. */
export function tallied(
	round: Pick<ShownRound, "findings">,
): Record<"fixed" | "refuted" | "deferred" | "superseded" | "open", number> {
	const count = (outcome: string) => round.findings.filter((f) => f.outcome === outcome).length;
	return {
		fixed: count("fixed"),
		refuted: count("refuted"),
		deferred: count("deferred"),
		superseded: count("superseded"),
		open: count("uncertain"),
	};
}

/** The names a PR body's review record gives each reviewer's CLI, as `quest review` writes them. */
const HARNESSES: Record<string, string> = { claude: "Claude Code", codex: "Codex", agy: "Antigravity" };

/** A posted round's seat as a body's review record names it. */
export const seatName = (r: Pick<ShownRound, "harness" | "model" | "effort" | "seat">) =>
	`${HARNESSES[r.harness] ?? r.harness}, ${r.model}, ${r.effort} effort${r.seat === "second" || r.seat === "third" ? `, ${r.seat}` : ""}`;

/**
 * The body record's reviewers as shown beside the posted rounds: a reviewer whose latest round, the one the record
 * scores, was also posted with a score keeps its tally but gives up its score, which its posted round shows.
 */
export function besidePosted(reviews: LocalReview[], posted: ShownRound[]): LocalReview[] {
	return reviews.map((review) => {
		const same = posted.some(
			(r) =>
				review.round !== undefined &&
				review.head !== undefined &&
				r.score !== null &&
				r.session === review.session &&
				r.round === review.round &&
				r.head.startsWith(review.head) &&
				(r.seat === "shadow") === review.shadow &&
				seatName(r) === review.seat,
		);
		return same ? { ...review, score: null, rationale: null } : review;
	});
}

/**
 * The body record's reviewers with the posted rounds it does not cover added, as metrics count a PR's reviewers: a
 * seat only posts name gets a tally of its own, and a seat the record names gains the rounds it posted after the
 * record's latest round of that seat, or in another session. A record that names no round covers its seat's posts.
 */
export function withPosted(reviews: LocalReview[], posted: ShownRound[]): LocalReview[] {
	const key = (shadow: boolean, seat: string) => `${shadow}\0${seat}`;
	const tallies = new Map<string, LocalReview>(reviews.map((r) => [key(r.shadow, r.seat), { ...r }]));
	const named = new Map(reviews.map((r) => [key(r.shadow, r.seat), r]));
	// The round each seat's score is from, so a lower round of its session posted later, as a backfill's, keeps it.
	const scorer = new Map<string, { session: string; round: number }>();
	for (const r of reviews)
		if (r.session !== undefined && r.round !== undefined)
			scorer.set(key(r.shadow, r.seat), { session: r.session, round: r.round });
	for (const r of posted) {
		const [shadow, seat] = [r.seat === "shadow", seatName(r)];
		const record = named.get(key(shadow, seat));
		if (record !== undefined) {
			if (record.round === undefined || record.session === undefined) continue;
			if (record.session === r.session && r.round <= record.round) continue;
		}
		const t = tallied(r);
		const was = tallies.get(key(shadow, seat));
		// Another session's round adds its counts but not its score: the record's latest round is the newest it knows, so
		// only a later round of its session, or a seat it never named, scores the seat.
		const held = scorer.get(key(shadow, seat));
		const scores =
			r.score !== null &&
			(record === undefined || record.session === r.session) &&
			(held === undefined || held.session !== r.session || r.round > held.round);
		if (scores) scorer.set(key(shadow, seat), { session: r.session, round: r.round });
		tallies.set(key(shadow, seat), {
			...was,
			seat,
			shadow,
			rounds: (was?.rounds ?? 0) + 1,
			findings: (was?.findings ?? 0) + r.findings.length - t.superseded,
			fixed: (was?.fixed ?? 0) + t.fixed,
			refuted: (was?.refuted ?? 0) + t.refuted,
			score: scores ? r.score : (was?.score ?? null),
			rationale: scores ? r.rationale : (was?.rationale ?? null),
		});
	}
	return [...tallies.values()];
}

/**
 * How far apart two findings' lines may be and still name the same place: moq-dev/quest's 2026-11-22 readout checked
 * 15 of 15 sampled location matches by hand at this distance.
 */
export const NEAR = 10;

/** Whether two seats' findings on the same head are one defect both found, two, or a pair the rule can't decide. */
export type Match = "both" | "separate" | "uncertain";

/** A finding as the seat comparison reads it. */
export interface Located {
	path: string;
	start: number | null;
	end: number | null;
	title: string;
}

// Words too common in findings to say which defect one names.
const COMMON = new Set(
	"a an and are as at be but by can for from has have if in into is it its of on or so than that the then this to was when which while with without".split(
		" ",
	),
);

/** A title's words that can name a defect: lowercased, a trailing plural `s` dropped, common words left out. */
function words(title: string): Set<string> {
	return new Set(
		(title.toLowerCase().match(/[a-z0-9_./-]+/g) ?? [])
			.map((word) => word.replace(/[./-]+$/, "").replace(/(?<=[a-z]{3})s$/, ""))
			.filter((word) => word.length >= 3 && !COMMON.has(word)),
	);
}

/**
 * Whether two findings name one defect: none unless they are in the same file and their lines within {@link NEAR} of
 * each other, or both name no line; then by the share of their titles' words they have in common. Sharing 40% is one
 * defect, as is sharing 15% within two lines, since two seats name one defect in their own words, though not for a
 * pair that names no line, whose nearness nothing shows; 10% or less is two,
 * since nearby findings often name different defects; and the rest is left uncertain. Checked on 2026-11-25 against
 * every pair of seats' findings within ten lines on one head that two hosts' saved rounds held: five pairs, the three
 * different defects separate and the two same ones both.
 */
export function match(a: Located, b: Located): Match {
	if (a.path !== b.path) return "separate";
	if ((a.start === null) !== (b.start === null)) return "separate";
	// Lines apart: none when the ranges overlap.
	let gap = 0;
	if (a.start !== null && b.start !== null)
		gap = Math.max(0, Math.max(a.start, b.start) - Math.min(a.end ?? a.start, b.end ?? b.start));
	if (gap > NEAR) return "separate";
	const x = words(a.title);
	const y = words(b.title);
	const shared = [...x].filter((word) => y.has(word)).length;
	const union = x.size + y.size - shared;
	const overlap = union === 0 ? 0 : shared / union;
	if (overlap >= 0.4 || (overlap >= 0.15 && a.start !== null && gap <= 2)) return "both";
	return overlap <= 0.1 ? "separate" : "uncertain";
}

/** One seat's finding on a head. */
export interface SeatFinding extends Located {
	seat: string;
}

/** A defect the seats on one head raised: who found it, and whether a pairing in it is one the rule can't decide. */
export interface Defect {
	findings: SeatFinding[];
	seats: string[];
	uncertain: boolean;
}

/**
 * The defects the seats' findings on one head name: a finding joins the first defect holding another seat's finding it
 * matches, so a defect found by two seats counts once with both, and one seat's own findings never merge. A defect is
 * uncertain when any of its findings has an undecided pairing with another seat's.
 */
export function defects(findings: SeatFinding[]): Defect[] {
	const found: Defect[] = [];
	for (const finding of findings) {
		const other = (d: Defect) => d.findings.filter((f) => f.seat !== finding.seat);
		const joined = found.find(
			(d) => !d.seats.includes(finding.seat) && other(d).some((f) => match(f, finding) === "both"),
		);
		const undecided = found.filter((d) => other(d).some((f) => match(f, finding) === "uncertain"));
		for (const d of undecided) d.uncertain = true;
		if (joined) {
			joined.findings.push(finding);
			joined.seats.push(finding.seat);
			joined.uncertain ||= undecided.length > 0;
		} else found.push({ findings: [finding], seats: [finding.seat], uncertain: undecided.length > 0 });
	}
	return found;
}
