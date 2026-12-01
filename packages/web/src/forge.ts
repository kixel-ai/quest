import { branchQuest, recordedRisk, SIZES, type Size } from "@kixel-ai/quest-core/core";
import { brief } from "./cards";
import { type Api, GitHubError } from "./github";
import { failedOnItsOwn, unfinished } from "./jobs";
import * as metrics from "./metrics";
import * as milestones from "./milestones";
import * as online from "./online";
import type * as raw from "./raw";
import { type LocalReview, localReviews } from "./review";
import { asD1, type Db } from "./store";

// What the record store adds from GitHub alone: each PR's facts once it closes, and each Actions run with its runner
// time, the PRs it tested, and the metrics it uploaded, all read by the
// repository's object. Each read of a closed PR or a run is appended to the repository's log in the raw store, as
// GitHub answered, and so is each run attempt's metrics artifacts, and their rows derive from the log alone, in its
// order, into the repository's own database. What the object then does with a read, such as queueing a run to be
// judged or removing a PR's open row, follows in a batch of its own, which a read that fails before it leaves to the
// next.

/** A closed pull request as the REST API returns it. */
export interface ClosedPull {
	number: number;
	title: string;
	html_url: string;
	body: string | null;
	user: { id: number; login: string } | null;
	head: { ref: string; sha: string };
	base: { ref: string };
	created_at: string;
	updated_at: string;
	closed_at: string | null;
	merged_at: string | null;
	merge_commit_sha: string | null;
}

/** The repository a reader writes for. */
export interface Target {
	id: number;
	owner: string;
	name: string;
}

/** A repository as its object reads it: its client at GitHub, and its log in the raw store, which takes each read. */
export interface Reader {
	repo: Target;
	client: Api;
	log: raw.Writer;
	/** The repository's own database, which holds the views of its log and which attempts finished ingestion. */
	db: Db;
	/** The repository's default branch as its object knows it. */
	defaultBranch: string;
}

/** What a closed PR's entry holds: GitHub's answers, and what the queue knew of how it landed. */
interface ClosedEntry extends raw.Entry {
	kind: "closed-pull";
	context: {
		repository: { owner: string; name: string };
		/** Each stretch it sat in the control plane's queue, one it is still in naming only its pick. */
		own: { from_at: number | null; to_at: number | null; picked_at: string | null }[];
		/** The queue entry that landed it, and whose tap picked it. */
		landed: { source: string; picked_by: string | null; tapped_by: number | null } | null;
		/** The direct merge confirmed for this head, when a tap landed it. */
		direct?: { github_id: number; at: number };
		/** Historical stretches from when Merge taps could wait. */
		intents?: { head: string; github_id: number; state: string; created_at: number; ended_at: number | null }[];
		/**
		 * The tier, reason, and class of the writer's posted run its open row counted as it closed, null when that row
		 * counted none, and absent when no open row was left to read, as on a later read, which keeps what the first
		 * recorded. `class` is absent from entries logged before it was kept, which take the body's.
		 */
		posted?: { tier: string; reason: string; class?: string | null } | null;
	};
	/** `threads` are its review threads, which a read from before online reviewers were recorded lacks. */
	body: {
		pull: ClosedPull;
		reviews: online.Review[];
		events: IssueEvent[];
		/** Null in older entries that did not list files. */
		files: RestFile[] | null;
		threads?: online.Thread[];
	};
}

/**
 * The scores a closed PR's body, read again, gave the reviewers its row recorded before scores. Its other facts stay
 * as its closing read recorded them, since the body is its author's to edit after it closes.
 */
interface ScoresEntry extends raw.Entry {
	kind: "pull-scores";
	body: {
		number: number;
		reviewers: { seat: string; shadow: boolean; score: number | null; rationale: string | null }[];
	};
}

/** What a run attempt's entry holds: GitHub's answers, the PRs it tested, and the default branch then. */
interface RunEntry extends raw.Entry {
	kind: "run";
	context: { linked: number[]; defaultBranch: string | null };
	/**
	 * `logs` holds each job's log, null where GitHub no longer serves it, for an online reviewer's finished run.
	 * `annotations` holds each job's annotation messages, by job, null for one that did not fail, for a failed or
	 * cancelled push run on the default branch, absent from any other run's and from entries logged before they were read.
	 */
	body: { run: RestRun; jobs: RestJob[]; logs?: (string | null)[]; annotations?: (string[] | null)[] };
}

/** A run, or one attempt of it, that GitHub answered it no longer has. */
interface GoneEntry extends raw.Entry {
	kind: "run-gone";
	/**
	 * Whether its replay forgets the run's metric and test rows too. One the Worker wrote before metrics joined the log
	 * has none: the rows seeded ahead of it are what D1 kept after it, including any a later read stored.
	 */
	context: { metrics: true } | null;
	body: { id: number; attempt: number | null };
}

/** A PR the index had seen close that GitHub answered is open again. */
interface ReopenedEntry extends raw.Entry {
	kind: "pull-reopened";
	body: { pull: { number: number } };
}

/** The tables of a repository's log from its closed PRs, runs, review rounds, and quest days. */
function recorded(repositoryId: number): raw.Table[] {
	const where = { sql: "repository_id = ?", bind: [repositoryId] };
	return [
		...["closed_pulls", "runs", "run_pulls", "review_runs", "quest_days"].map((name) => ({
			name,
			where,
			gone: true as const,
		})),
		// Shared with the rounds `quest review` posts, so only the rows of GitHub's reads are this stream's.
		...["review_rounds", "review_findings"].map((name) => ({
			name,
			where: { sql: `repository_id = ? AND origin = '${FORGE}'`, bind: [repositoryId] },
			gone: true as const,
		})),
	];
}

/**
 * The tables of a repository's log from what its runs measured. D1 no longer holds them, so a log begun now seeds none;
 * an older log's seeds of them, from when it did, still derive.
 */
function measurements(repositoryId: number): raw.Table[] {
	const where = { sql: "repository_id = ?", bind: [repositoryId] };
	return [
		// Points before their series, so a rebuild's swap finds the points to replace by the series it replaces.
		{
			name: "metric_points",
			where: { sql: "series_id IN (SELECT id FROM metric_series WHERE repository_id = ?)", bind: [repositoryId] },
			fresh: true as const,
		},
		...["metric_series", "metric_runs", "test_results", "test_passes"].map((name) => ({
			name,
			where,
			fresh: true as const,
		})),
	];
}

/**
 * A repository's GitHub reads, in the order read, with its quest tree once a day, and the rows they write in `db`, its
 * object's database: its closed PRs, runs, review rounds, and quest days, and what its runs measured.
 */
export function stream(repositoryId: number, db: Db): raw.Stream {
	return {
		name: `repository/${repositoryId}`,
		tables: [...recorded(repositoryId), ...measurements(repositoryId)],
		db: asD1(db),
		async derive(env, entry, shadow) {
			switch (entry.kind) {
				case "closed-pull":
					return {
						statements: [
							closedStatement(env, shadow, repositoryId, entry as ClosedEntry),
							...roundStatements(env, shadow, repositoryId, entry as ClosedEntry),
						],
					};
				// Retired forge entries remain in the immutable log.
				case "hosted-closed-pull":
					return null;
				case "pull-scores":
					return { statements: [scoresStatement(env, shadow, repositoryId, entry as ScoresEntry)] };
				case "pull-reopened":
					return {
						statements: reopenedStatements(env, shadow, repositoryId, (entry as ReopenedEntry).body.pull.number),
					};
				case "run":
					return { statements: runStatements(env, shadow, repositoryId, entry as RunEntry) };
				case "run-gone": {
					const gone = entry as GoneEntry;
					return {
						statements: [
							...goneStatements(env, shadow, repositoryId, gone),
							// One the Worker wrote before metrics joined the log forgets none: the rows seeded ahead of it are what D1
							// kept after it, including any a later read stored.
							...(gone.context?.metrics ? metrics.gone(db, shadow, repositoryId, gone.body) : []),
						],
					};
				}
				case "metrics":
					return metrics.derive(db, shadow, repositoryId, entry as metrics.Logged);
				case "quests":
					return { statements: milestones.statements(env, shadow, repositoryId, entry as milestones.QuestsEntry) };
				default:
					throw new Error(`a repository's log holds no ${entry.kind}`);
			}
		},
	};
}

/** What `origin` says of the review rows a repository's GitHub reads derive. */
const FORGE = "forge";

const path = (repo: Target) => `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;

/** The size a PR body's `## Models` section records, as `Size: M`, or null when it records no size Quest knows. */
export function recordedSize(body: string): Size | null {
	const heading = /^## Models[ \t]*\r?$/m.exec(body);
	if (!heading) return null;
	const rest = body.slice(heading.index + heading[0].length);
	for (const line of rest.slice(0, /^## /m.exec(rest)?.index ?? rest.length).split(/\r?\n/)) {
		const item = line.replace(/^\s*[-*]\s+/, "").trim();
		if (!item.startsWith("Size:")) continue;
		const size = item.slice("Size:".length).trim();
		if ((SIZES as readonly string[]).includes(size)) return size as Size;
	}
	return null;
}

/** What a PR body says it reverts: PRs as GitHub's revert button names them, and commits as `git revert` does. */
export function reverted(body: string, repo: Target): { pulls: number[]; commits: string[] } {
	const name = `${repo.owner}/${repo.name}`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const pulls = [...body.matchAll(new RegExp(`^Reverts ${name}#(\\d+)\\s*$`, "gim"))].map((m) => Number(m[1]));
	const commits = [...body.matchAll(/This reverts commit ([0-9a-f]{40})\b/g)].map((m) => m[1] as string);
	return { pulls: [...new Set(pulls)], commits: [...new Set(commits)] };
}

/** The longest summary line a closed PR keeps, in characters. */
const LINE_LIMIT = 300;

/** A body's own summary as one line: the first paragraph of what a card shows, cut short; null where it has none. */
export function summaryLine(body: string): string | null {
	const paragraph =
		brief(body)
			.summary?.split(/\r?\n\s*\r?\n/)[0]
			?.replace(/\s+/g, " ")
			.trim() ?? "";
	if (paragraph === "") return null;
	const chars = [...paragraph];
	return chars.length <= LINE_LIMIT ? paragraph : `${chars.slice(0, LINE_LIMIT - 1).join("")}…`;
}

/** GitHub lists at most this many of a pull request's files. */
const PULL_FILES = 3000;

/** A pull request's file as the REST API lists it. */
interface RestFile {
	filename: string;
	previous_filename?: string;
}

/** A pull request's timeline event, as the issue events API lists it. */
export interface IssueEvent {
	event: string;
	created_at: string;
}

/**
 * Not GitHub's: the stretches a PR sat in the control plane's queue with no person's pick, as its own PR or one
 * merging on its own.
 */
const OWN_ENTERED = "own_queue_entered";
const OWN_LEFT = "own_queue_left";

/** Not GitHub's either: the stretches a Merge tap's merge intent waited for GitHub to allow its merge. */
const INTENT_ENTERED = "merge_intent_entered";
const INTENT_LEFT = "merge_intent_left";

/**
 * How long a PR sat picked (auto-merge enabled, as `quest merge` and a tap pick), in GitHub's merge queue, in the
 * control plane's with no person's pick, or waiting on a tap's merge intent, before it merged or left, in ms: each
 * stretch from a pick or an entry to a disable, a removal, or the close, overlaps counted once.
 */
export function queuedMs(events: IssueEvent[], closedAt: number): number {
	let auto = false;
	let queue = false;
	let own = false;
	let intent = false;
	let since = 0;
	let total = 0;
	for (const event of [...events].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))) {
		// Nothing after the close counts: the control plane's own stretches can end after a close it noticed late, or
		// start at its instant.
		const at = Math.min(Date.parse(event.created_at), closedAt);
		const was = auto || queue || own || intent;
		// GitHub names a squash or rebase pick by its method.
		if (/^auto_(merge|squash|rebase)_enabled$/.test(event.event)) auto = true;
		else if (/^auto_(merge|squash|rebase)_disabled$/.test(event.event)) auto = false;
		else if (event.event === "added_to_merge_queue") queue = true;
		else if (event.event === "removed_from_merge_queue") queue = false;
		else if (event.event === OWN_ENTERED) own = true;
		else if (event.event === OWN_LEFT) own = false;
		else if (event.event === INTENT_ENTERED) intent = true;
		else if (event.event === INTENT_LEFT) intent = false;
		else if (event.event === "merged" || event.event === "closed") auto = queue = own = intent = false;
		else continue;
		if (!was && (auto || queue || own || intent)) since = at;
		else if (was && !(auto || queue || own || intent)) total += at - since;
	}
	if (auto || queue || own || intent) total += Math.max(0, closedAt - since);
	return total;
}

/**
 * When a PR was last marked ready for review, its opening when it never was a draft, and when it was first picked or
 * entered a queue, null when nothing picked it, from its timeline's events, the queue's own included.
 */
function landing(events: IssueEvent[], createdAt: number): { ready: number; picked: number | null } {
	const times = (match: (event: string) => boolean) =>
		events.filter((e) => match(e.event)).map((e) => Date.parse(e.created_at));
	const ready = times((e) => e === "ready_for_review");
	const picks = times(
		(e) =>
			/^auto_(merge|squash|rebase)_enabled$/.test(e) ||
			e === "added_to_merge_queue" ||
			e === OWN_ENTERED ||
			e === INTENT_ENTERED,
	);
	return {
		ready: ready.length === 0 ? createdAt : Math.max(...ready),
		picked: picks.length === 0 ? null : Math.min(...picks),
	};
}

/**
 * The statement that records `pull`, just closed: its tier, reason, and class from the writer's posted run its open row
 * counted, else from its body; its size, summary, and local reviewers from its body; the paths it changed, its
 * submitted reviews, its time picked or queued, the class of change it merged on its own under or the person whose
 * Merge tap made the pick the queue landed or merged it, and what it reverts. The control plane's own PRs, and those
 * merging on their own, are queued without a pick, so their time is the stretches the queue kept as they left it, and
 * the one they are still in. A direct tap records its pick time without adding queue time. A later read never lowers the
 * time first recorded, nor forgets the class, the tap, or a posted run's tier and class, as a queue entry a prune or a repository's removal deleted can
 * no longer be read. It also keeps when it was marked ready for review and first picked, which time its phases. What it
 * read is appended to the repository's log, and its row is derived by the time this resolves.
 */
export async function closed(db: Db, { repo, client, log }: Reader, pull: ClosedPull): Promise<void> {
	const [reviews, events, files, threads, own, queued, direct, intents, open] = await Promise.all([
		client.all<online.Review>(`${path(repo)}/pulls/${pull.number}/reviews?per_page=100`),
		client.all<IssueEvent>(`${path(repo)}/issues/${pull.number}/events?per_page=100`),
		client.all<RestFile>(`${path(repo)}/pulls/${pull.number}/files?per_page=100`),
		online.threads(client, repo, pull.number),
		// One statement, so a leave that turns an entry into a stretch meanwhile is seen as one or the other.
		db
			.prepare(
				`SELECT from_at, to_at, NULL AS picked_at FROM own_stretches WHERE repository_id = ?1 AND number = ?2
				UNION ALL SELECT NULL, NULL, picked_at FROM queue_entries WHERE repository_id = ?1 AND number = ?2
					AND source != 'pick' AND state IN ('waiting', 'queued', 'testing')`,
			)
			.bind(repo.id, pull.number)
			.all<{ from_at: number | null; to_at: number | null; picked_at: string | null }>(),
		db
			.prepare(
				`SELECT q.source, q.picked_by, q.head, q.picked_at
				FROM queue_entries q WHERE q.repository_id = ? AND q.number = ? AND q.base = ? AND q.state = 'landed'
					AND q.commit_sha IN (?, ?)`,
			)
			.bind(repo.id, pull.number, pull.base.ref, pull.head.sha, pull.merge_commit_sha)
			.first<{ source: string; picked_by: string | null; head: string; picked_at: string }>(),
		pull.merged_at === null
			? null
			: db
					.prepare("SELECT github_id, at FROM card_merges WHERE repository_id = ? AND number = ? AND head = ?")
					.bind(repo.id, pull.number, pull.head.sha)
					.first<{ github_id: number; at: number }>(),
		// Keep completed stretches even when the old Worker never logged this close. A retired waiting row has
		// no recorded end, and its PR may close long after the Worker stopped acting on it.
		db
			.prepare(
				`SELECT head, github_id, state, created_at, ended_at FROM merge_intents
				WHERE repository_id = ? AND number = ? AND ended_at IS NOT NULL ORDER BY created_at, id`,
			)
			.bind(repo.id, pull.number)
			.all<NonNullable<ClosedEntry["context"]["intents"]>[number]>(),
		// The review its open row counted, which its closed row keeps when a writer's posted run was it.
		db
			.prepare(
				`SELECT json_extract(risk, '$.tier') AS tier, json_extract(risk, '$.reason') AS reason,
					json_extract(risk, '$.class') AS class, json_extract(review_record, '$.source') = 'post' AS posted
				FROM pulls WHERE repository_id = ? AND number = ?`,
			)
			.bind(repo.id, pull.number)
			.first<{ tier: string | null; reason: string | null; class: string | null; posted: number | null }>(),
	]);
	// A tap landed it only when the pick the queue landed is the one the tap made: one at an older head, or one dropped
	// and made again, did not.
	const landed =
		queued &&
		({
			source: queued.source,
			picked_by: queued.picked_by,
			tapped_by: await db
				.prepare(
					`SELECT github_id FROM taps WHERE repository_id = ? AND number = ? AND action = 'merge' AND head = ?
					AND picked_at = ? ORDER BY at DESC LIMIT 1`,
				)
				.bind(repo.id, pull.number, queued.head, queued.picked_at)
				.first<number>("github_id"),
		} satisfies { source: string; picked_by: string | null; tapped_by: number | null });
	const entry: ClosedEntry = {
		kind: "closed-pull",
		at: Date.now(),
		context: {
			repository: { owner: repo.owner, name: repo.name },
			own: own.results,
			landed,
			...(direct === null ? {} : { direct }),
			...(intents.results.length === 0 ? {} : { intents: intents.results }),
			...(open === null
				? {}
				: {
						posted:
							open.posted === 1 && open.tier !== null && open.reason !== null
								? { tier: open.tier, reason: open.reason, class: open.class }
								: null,
					}),
		},
		body: { pull, reviews: reviews.items, events: events.items, files: files.items, threads },
	};
	await log.write(entry);
}

/** The statement that records a closed PR from its entry. */
function closedStatement(env: Env, shadow: string, repositoryId: number, entry: ClosedEntry): D1PreparedStatement {
	const { pull, reviews, events, files } = entry.body;
	const { own, landed, direct, intents = [], posted } = entry.context;
	const repo: Target = { id: repositoryId, ...entry.context.repository };
	const body = pull.body ?? "";
	// A tap merged it itself only when GitHub took its merge of the head that merged, which only that head can.
	const merged = intents.findLast((i) => i.state === "merged" && i.head === pull.head.sha);
	const closedAt = Date.parse(pull.closed_at ?? pull.updated_at);
	// Each stretch it left, and one it is still in, which starts no earlier than the last it left.
	const iso = (ms: number) => new Date(ms).toISOString();
	const left = Math.max(0, ...own.map((s) => s.to_at ?? 0));
	const picks: IssueEvent[] = [
		...own.flatMap((s) =>
			s.picked_at === null
				? [
						{ event: OWN_ENTERED, created_at: iso(s.from_at ?? 0) },
						{ event: OWN_LEFT, created_at: iso(s.to_at ?? 0) },
					]
				: [{ event: OWN_ENTERED, created_at: iso(Math.max(Date.parse(s.picked_at), left)) }],
		),
		...intents.flatMap((i) => [
			{ event: INTENT_ENTERED, created_at: iso(i.created_at) },
			...(i.ended_at === null ? [] : [{ event: INTENT_LEFT, created_at: iso(i.ended_at) }]),
		]),
	];
	// Its author's text, counted as written for metrics: a malformed record leaves the tier unknown.
	const recorded = recordedRisk(body);
	const risk = recorded !== null && "tier" in recorded ? recorded : null;
	const named = reverted(body, repo);
	const createdAt = Date.parse(pull.created_at);
	const phases = landing([...events, ...picks], createdAt);
	// GitHub cuts a longer list short, which no class can be judged on.
	const paths =
		files === null || files.length >= PULL_FILES
			? null
			: files.flatMap((f) => (f.previous_filename ? [f.previous_filename, f.filename] : [f.filename]));
	return env.DB.prepare(
		`INSERT INTO ${shadow}closed_pulls (repository_id, number, title, url, author, base, head_ref, quest, created_at,
			closed_at, merged_at, merge_sha, tier, reason, size, reviews, queued_ms, reverts, reverted_commits, head_sha,
			merged_class, summary, paths, reviewers, tapped_by, ready_at, picked_at, recorded_class, author_id, posted_risk)
		VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23,
			?24, ?25, ?26, ?27, ?28, ?29, coalesce(?30, 0))
		ON CONFLICT (repository_id, number) DO UPDATE SET title = ?3, url = ?4, author = ?5, author_id = ?29, base = ?6,
			head_ref = ?7, quest = ?8, created_at = ?9, closed_at = ?10, merged_at = ?11, merge_sha = ?12,
			tier = CASE WHEN ?30 IS NULL AND posted_risk = 1 THEN tier ELSE ?13 END,
			reason = CASE WHEN ?30 IS NULL AND posted_risk = 1 THEN reason ELSE ?14 END,
			posted_risk = coalesce(?30, posted_risk),
			size = ?15, reviews = ?16, queued_ms = max(queued_ms, ?17), reverts = ?18, reverted_commits = ?19,
			head_sha = ?20, merged_class = coalesce(?21, merged_class), summary = ?22, paths = ?23, reviewers = ?24,
			tapped_by = coalesce(?25, tapped_by), ready_at = ?26,
			picked_at = CASE WHEN picked_at IS NULL THEN ?27 WHEN ?27 IS NULL THEN picked_at ELSE min(picked_at, ?27) END,
			recorded_class = CASE WHEN ?30 IS NULL AND posted_risk = 1 THEN recorded_class ELSE ?28 END`,
	).bind(
		repo.id,
		pull.number,
		pull.title,
		pull.html_url,
		pull.user?.login ?? null,
		pull.base.ref,
		pull.head.ref,
		pull.head.ref.startsWith("quest/") ? branchQuest(pull.head.ref) : null,
		createdAt,
		closedAt,
		pull.merged_at === null ? null : Date.parse(pull.merged_at),
		pull.merged_at === null ? null : pull.merge_commit_sha,
		posted?.tier ?? risk?.tier ?? null,
		posted?.reason ?? risk?.reason ?? null,
		recordedSize(body),
		JSON.stringify(
			reviews
				.filter((r) => r.submitted_at !== null && r.state !== "PENDING")
				.map((r) => ({ reviewer: r.user?.login ?? null, state: r.state, at: r.submitted_at, commit: r.commit_id })),
		),
		queuedMs([...events, ...picks], closedAt),
		JSON.stringify(named.pulls.filter((n) => n !== pull.number)),
		JSON.stringify(named.commits),
		pull.head.sha,
		pull.merged_at === null || landed?.source !== "class" ? null : landed.picked_by,
		summaryLine(body),
		paths && JSON.stringify(paths),
		JSON.stringify(localReviews(body)),
		pull.merged_at === null
			? null
			: landed?.source === "pick"
				? landed.tapped_by
				: (direct?.github_id ?? merged?.github_id ?? null),
		phases.ready,
		direct === undefined ? phases.picked : Math.min(phases.picked ?? direct.at, direct.at),
		posted?.class === undefined ? (risk?.class ?? null) : posted.class,
		pull.user?.id ?? null,
		posted === undefined ? null : posted === null ? 0 : 1,
	);
}

/**
 * Records the scores `pull`'s body, read again after it closed, gives the reviewers of its row that have no `score`
 * key, by appending them to the repository's log: null for both when the body names no reviewer of that seat and role,
 * so the row is read only once. Nothing when none lacks one. The entry holds what it chose, so a rebuild, whose closing
 * read may parse an older score from the body as it was, derives the same row.
 */
export async function scores({ repo, log, db }: Reader, pull: { number: number; body: string | null }): Promise<void> {
	const [row] = await log.read<{ reviewers: string }>([
		db.prepare("SELECT reviewers FROM closed_pulls WHERE repository_id = ? AND number = ?").bind(repo.id, pull.number),
	]);
	const recorded = JSON.parse(row?.[0]?.reviewers ?? "[]") as LocalReview[];
	const named = localReviews(pull.body ?? "");
	const reviewers = recorded
		.filter((r) => !("score" in r))
		.map(({ seat, shadow }) => {
			const found = named.find((n) => n.seat === seat && n.shadow === shadow);
			return { seat, shadow, score: found?.score ?? null, rationale: found?.rationale ?? null };
		});
	if (reviewers.length === 0) return;
	const entry: ScoresEntry = {
		kind: "pull-scores",
		at: Date.now(),
		context: null,
		body: { number: pull.number, reviewers },
	};
	await log.write(entry);
}

/** The statement that sets the score and rationale of each reviewer of a closed row that `entry` names. */
function scoresStatement(env: Env, shadow: string, repositoryId: number, entry: ScoresEntry): D1PreparedStatement {
	// SQLite reads JSON booleans as 1 and 0 on both sides; both keys move last, wherever the row held them.
	const named = `FROM json_each(?3) s WHERE json_extract(s.value, '$.seat') = json_extract(r.value, '$.seat')
		AND json_extract(s.value, '$.shadow') = json_extract(r.value, '$.shadow')`;
	const field = (name: string) => `(SELECT json_extract(s.value, '$.${name}') ${named})`;
	return env.DB.prepare(
		`UPDATE ${shadow}closed_pulls SET reviewers = (SELECT json_group_array(CASE
				WHEN EXISTS (SELECT 1 ${named}) THEN json_set(json_remove(r.value, '$.score', '$.rationale'),
					'$.score', ${field("score")}, '$.rationale', ${field("rationale")})
				ELSE json(r.value) END)
			FROM (SELECT value FROM json_each(reviewers) ORDER BY key) r)
		WHERE repository_id = ?1 AND number = ?2`,
	).bind(repositoryId, entry.body.number, JSON.stringify(entry.body.reviewers));
}

/** The statements that forget a closed PR's online review rounds and their findings. */
const forgetRounds = (env: Env, shadow: string, repositoryId: number, number: number) =>
	["review_rounds", "review_findings"].map((table) =>
		env.DB.prepare(`DELETE FROM ${shadow}${table} WHERE repository_id = ? AND number = ? AND origin = '${FORGE}'`).bind(
			repositoryId,
			number,
		),
	);

/**
 * The statements that record a closed PR's online review rounds and their findings from its entry, replacing what an
 * earlier read of it recorded. An entry read before threads were kept records none, so it never shows a reviewer as
 * finding nothing.
 */
function roundStatements(env: Env, shadow: string, repositoryId: number, entry: ClosedEntry): D1PreparedStatement[] {
	const { pull, reviews, threads } = entry.body;
	if (threads === undefined) return [];
	const rounds = online.rounds(reviews, threads);
	const findings = rounds.flatMap((round) => round.findings.map((finding) => ({ round: round.id, ...finding })));
	return [
		...forgetRounds(env, shadow, repositoryId, pull.number),
		...rounds.map((r) =>
			env.DB.prepare(
				`INSERT INTO ${shadow}review_rounds (repository_id, number, id, origin, reviewer, head, round, at)
				VALUES (?, ?, ?, '${FORGE}', ?, ?, ?, ?)`,
			).bind(repositoryId, pull.number, r.id, r.reviewer, r.head, r.round, r.at),
		),
		...findings.map((f) =>
			env.DB.prepare(
				`INSERT INTO ${shadow}review_findings (repository_id, number, id, origin, round_id, path, start_line, end_line,
					severity, title, outcome, reason)
				VALUES (?, ?, ?, '${FORGE}', ?, ?, ?, ?, ?, ?, ?, ?)`,
			).bind(
				repositoryId,
				pull.number,
				f.id,
				f.round,
				f.path,
				f.start,
				f.end,
				f.severity,
				f.title,
				f.outcome,
				f.reason,
			),
		),
	];
}

/** The statements that forget a closed PR, as when it is open again, and its online review rounds. */
const reopenedStatements = (env: Env, shadow: string, repositoryId: number, number: number) => [
	env.DB.prepare(`DELETE FROM ${shadow}closed_pulls WHERE repository_id = ? AND number = ?`).bind(repositoryId, number),
	...forgetRounds(env, shadow, repositoryId, number),
];

/**
 * Forgets `pull`'s closed row now that GitHub answered it is open, by appending that read to the repository's log:
 * nothing when the log never saw it close.
 */
export async function reopened({ repo, log, db }: Reader, pull: { number: number }): Promise<void> {
	const [was] = await log.read([
		db.prepare("SELECT 1 FROM closed_pulls WHERE repository_id = ? AND number = ?").bind(repo.id, pull.number),
	]);
	if (!was?.length) return;
	const entry: ReopenedEntry = { kind: "pull-reopened", at: Date.now(), context: null, body: { pull } };
	await log.write(entry);
}

/** One attempt of an Actions run as the REST API returns it. */
interface RestRun {
	id: number;
	name: string | null;
	/** Its run's title, which a workflow's `run-name` sets, such as Pullfrog's naming the PR it reviews. */
	display_title?: string;
	workflow_id: number;
	/** The run's check suite, which GitHub keeps across its attempts; absent from entries a test fixture logged. */
	check_suite_id?: number;
	event: string;
	status: string | null;
	conclusion: string | null;
	head_branch: string | null;
	head_sha: string;
	run_attempt: number;
	run_started_at: string | null;
	created_at: string;
	updated_at: string;
	pull_requests: { number: number; base: { repo: { id: number } } }[];
	head_repository: { id: number; owner: { login: string } } | null;
	/** Who started its first attempt: an online reviewer that runs in Actions starts its own runs. */
	actor?: { login: string } | null;
}

/** One job of a run attempt as the REST API lists it. */
interface RestJob {
	id: number;
	name: string;
	status: string;
	conclusion: string | null;
	started_at: string | null;
	completed_at: string | null;
	runner_name: string | null;
	labels: string[];
}

/**
 * The milliseconds `jobs` held a runner: each from its start to its completion, while it ran on one. A job cancelled
 * before a runner took it names none, as null or an empty name, though GitHub still gives it times.
 */
export function runnerMs(jobs: RestJob[]): number {
	let total = 0;
	for (const job of jobs) {
		if (job.started_at === null || job.completed_at === null || !job.runner_name) continue;
		total += Math.max(0, Date.parse(job.completed_at) - Date.parse(job.started_at));
	}
	return total;
}

/**
 * The branch a run's metrics series are kept under: its own, a fork's as `owner:branch`, which no branch of the
 * repository can be named, or null when GitHub names no branch or no longer knows the repository it was in, as once a
 * fork is deleted.
 */
function branchOf(repo: Target, run: RestRun): string | null {
	if (run.head_branch === null || run.head_repository === null) return null;
	return run.head_repository.id === repo.id ? run.head_branch : `${run.head_repository.owner.login}:${run.head_branch}`;
}

/**
 * The PRs a run names itself as testing: the one a GitHub merge queue branch names, every PR of the control plane's
 * queue candidate at its commit, or the PRs GitHub links it to. A fork's pull request run, which GitHub links to none,
 * is matched to the PRs at its head as the rollups are queried, so a PR the index reads there later still finds it.
 */
async function linked(db: Db, repo: Target, run: RestRun): Promise<number[]> {
	const queue = /^gh-readonly-queue\/.+\/pr-(\d+)-[0-9a-f]+$/.exec(run.head_branch ?? "");
	if (queue) return [Number(queue[1])];
	const candidate = await db
		.prepare("SELECT numbers FROM queue_candidates WHERE repository_id = ? AND sha = ? ORDER BY n DESC LIMIT 1")
		.bind(repo.id, run.head_sha)
		.first<{ numbers: string }>();
	if (candidate) return JSON.parse(candidate.numbers) as number[];
	return run.pull_requests.filter((p) => p.base.repo.id === repo.id).map((p) => p.number);
}

/** The rows of `judged_runs` for run ?2's attempt ?3, or for each of its attempts when that is null. */
const JUDGED = "repository_id = ?1 AND id = ?2 AND (?3 IS NULL OR attempt = ?3)";

/**
 * Reads one attempt of a run, appends the read to the repository's log, and derives
 * its row, which replaces the attempt's jobs and their runner time. The PRs it links are added to the run's, never
 * replaced: GitHub stops linking a run to its PR once the PR closes, and a queue candidate is pruned, so a later read
 * knows less. A finished attempt is then taken up, once: its metrics artifacts are appended to the log, which derives
 * their rows, and successful ingestion is noted in `judged_runs`, so
 * a read that fails before it leaves the attempt not taken up for the next read. A run GitHub no longer has, as when it
 * was deleted, loses its rows.
 * True when it wrote or forgot a push to the default branch, whose failure is a breakage.
 */
export async function readRun(
	reader: Reader,
	id: number,
	attempt: number,
	learn: (known: Known) => void,
): Promise<boolean> {
	const { repo, client, log, db } = reader;
	let run: RestRun;
	try {
		run = await client.get<RestRun>(`${path(repo)}/actions/runs/${id}/attempts/${attempt}`);
	} catch (err) {
		if (!(err instanceof GitHubError)) throw err;
		// GitHub failing on this attempt's own request is the attempt's, as no failure of ours or of anything else is.
		if (err.status >= 500) throw new RunUnread(err);
		if (err.status !== 404) throw err;
		// Gone only while the repository is still reached at its path: a token that lost it, as mid-transfer, or another
		// repository that took its old name, fails the read instead.
		const reached = await client.get<{ id: number }>(path(repo));
		if (reached.id !== repo.id) throw new Error(`${path(repo)} is now repository ${reached.id}, not ${repo.id}`);
		await db.prepare(`DELETE FROM judged_runs WHERE ${JUDGED}`).bind(repo.id, id, attempt).run();
		// Only what the log holds is forgotten, so a run or an attempt it never read adds nothing to it.
		const [held] = await log.read<{ pushed: number }>([
			db
				.prepare(
					`SELECT event = 'push' AND on_default = 1 AS pushed FROM runs
					WHERE repository_id = ?1 AND id = ?2 AND (?3 IS NULL OR attempt = ?3)
					UNION ALL SELECT 0 FROM run_pulls WHERE repository_id = ?1 AND id = ?2
						AND NOT EXISTS (SELECT 1 FROM runs WHERE repository_id = ?1 AND id = ?2) LIMIT 1`,
				)
				.bind(repo.id, id, attempt),
		]);
		if (!held?.length) return false;
		const gone: GoneEntry = {
			kind: "run-gone",
			at: Date.now(),
			context: { metrics: true },
			body: { id, attempt },
		};
		await log.write(gone);
		return held.some((row) => row.pushed === 1);
	}
	learn(knownOf(repo, run, run.run_attempt));
	try {
		return await readAttempt(reader, run);
	} catch (err) {
		// Only GitHub failing on the attempt's own requests, its jobs, artifacts, and logs: a failure of the log, the
		// database, or our own code, or GitHub refusing for a rate limit or a credential, is no attempt's to be given up on. So
		// is a failure of the next attempt's request or of storage, which are plain errors.
		if (!(err instanceof GitHubError) || err.status < 500) throw err;
		throw new RunUnread(err);
	}
}

/** What GitHub said of an attempt, enough to tell later that it changed. */
export interface Seen {
	status: string | null;
	conclusion: string | null;
	updated: string;
	/** When the attempt started, which a period missing it is judged by; absent where GitHub did not say. */
	started?: string | null;
}

const seenOf = (run: RestRun): Seen => ({
	status: run.status,
	conclusion: run.conclusion,
	updated: run.updated_at,
	started: run.run_started_at,
});

/** What `run` says of its attempt `attempt`: its branch and workflow, and its state only when it is the latest. */
const knownOf = (repo: Target, run: RestRun, attempt: number): Known => ({
	branch: branchOf(repo, run) ?? "",
	event: run.event,
	workflow: run.name ?? "",
	seen: attempt === run.run_attempt ? seenOf(run) : { status: null, conclusion: null, updated: "" },
});

/** What a failed read had learned of its attempt before it failed, for a page to list it when given up. */
export interface Known {
	branch: string;
	event?: string;
	workflow: string;
	seen: Seen;
}

/** GitHub failing on a run attempt's own requests, without the response body, which may be a page. */
export class RunUnread extends Error {
	constructor(cause: GitHubError) {
		super(cause.message.replace(/(: \d{3})\b[\s\S]*$/, "$1"), { cause });
	}
}

/** Takes up `run`, an attempt GitHub named, reading its jobs and what they and its artifacts hold. */
async function readAttempt(reader: Reader, run: RestRun): Promise<boolean> {
	const { repo, client, log, db } = reader;
	const id = run.id;
	const n = run.run_attempt;
	const { items } = await client.all<RestJob>(
		`${path(repo)}/actions/runs/${id}/attempts/${n}/jobs?per_page=100`,
		"jobs",
	);
	const entry: RunEntry = {
		kind: "run",
		at: Date.now(),
		context: { linked: await linked(db, repo, run), defaultBranch: reader.defaultBranch },
		body: {
			run,
			jobs: items,
			...(await reviewerLogs(reader, run, items)),
			...(await failureAnnotations(reader, run, items)),
		},
	};
	await log.write(entry);
	const written = await db
		.prepare(
			"SELECT 1 FROM runs WHERE repository_id = ? AND id = ? AND attempt = ? AND event = 'push' AND on_default = 1",
		)
		.bind(repo.id, id, n)
		.first();
	const pushed = written !== null;
	if (!ended(run)) return pushed;
	const ingested = await db.prepare(`SELECT 1 FROM judged_runs WHERE ${JUDGED}`).bind(repo.id, id, n).first();
	if (ingested !== null) return pushed;
	const finished = {
		id,
		attempt: n,
		workflow: { id: run.workflow_id, name: run.name ?? "" },
		sha: run.head_sha,
		at: started(run),
		own: run.head_repository?.id === repo.id,
		branch: branchOf(repo, run),
	};
	const defaultBranch = entry.context.defaultBranch;
	await metrics.read(reader, finished, defaultBranch);
	await db
		.prepare("INSERT OR IGNORE INTO judged_runs (repository_id, id, attempt) VALUES (?, ?, ?)")
		.bind(repo.id, id, n)
		.run();
	return pushed;
}

/** The most bytes of one job's log a read keeps: an online reviewer's prints its cost last, well within it. */
const LOG_LIMIT = 4 * 1024 * 1024;

/**
 * Each job's log of a finished run of an online reviewer that runs in Actions, which says what it spent: none for any
 * other run, nor for a job no runner took. A log GitHub no longer serves, as after its retention, or one too large to keep, is null.
 */
async function reviewerLogs(
	{ repo, client }: Reader,
	run: RestRun,
	jobs: RestJob[],
): Promise<{ logs?: (string | null)[] }> {
	if (run.status !== "completed" || online.runnerOf(run) === null) return {};
	// A job no runner took, as one cancelled while it waited, ran nothing and has no log.
	const logs = await Promise.all(
		jobs
			.filter((job) => job.runner_name)
			.map(async (job) => {
				try {
					const bytes = await metrics.download(
						client,
						`${path(repo)}/actions/jobs/${job.id}/logs`,
						LOG_LIMIT,
						`job ${job.id}'s log`,
					);
					return new TextDecoder().decode(bytes);
				} catch (err) {
					if (err instanceof metrics.Unreadable) return null;
					throw err;
				}
			}),
	);
	return { logs };
}

/** The most characters of one annotation's message a read keeps, enough to say why its job failed. */
const ANNOTATION_LIMIT = 1000;

/**
 * Whether `run` is on the default branch as its row keeps it, which its first attempt read decided, so a rerun after
 * the branch was renamed still counts as on it; for a run not yet read, whether it is on the default branch now.
 */
async function onDefault({ repo, db, defaultBranch }: Reader, run: RestRun): Promise<boolean> {
	const row = await db
		.prepare("SELECT on_default FROM runs WHERE repository_id = ? AND id = ? ORDER BY attempt LIMIT 1")
		.bind(repo.id, run.id)
		.first<{ on_default: number }>();
	return row === null ? run.head_branch === defaultBranch : row.on_default === 1;
}

/**
 * Each job's annotation messages for a failed or cancelled push run on the default branch, which say whether its runner
 * was killed or it timed out, null for a job that did not fail; none for any other run. GitHub concludes a run whose
 * only unfinished job hit its `timeout-minutes` as cancelled, like the job. A job's check run shares its id, and GitHub keeps
 * at most 50 annotations a job, so one page holds them all.
 */
async function failureAnnotations(
	reader: Reader,
	run: RestRun,
	jobs: RestJob[],
): Promise<{ annotations?: (string[] | null)[] }> {
	const { repo, client } = reader;
	if (run.status !== "completed" || run.event !== "push") return {};
	if (run.conclusion !== "failure" && run.conclusion !== "cancelled") return {};
	if (run.head_repository?.id !== repo.id || !(await onDefault(reader, run))) return {};
	const annotations = await Promise.all(
		jobs.map(async (job) => {
			if (!unfinished(job.conclusion)) return null;
			const page = await client.get<{ message: string }[]>(
				`${path(repo)}/check-runs/${job.id}/annotations?per_page=50`,
			);
			return page.map((a) => a.message.slice(0, ANNOTATION_LIMIT));
		}),
	);
	return { annotations };
}

/** The statements that record what an online reviewer's run spent, from its jobs' logs. */
function spentStatements(env: Env, shadow: string, repositoryId: number, entry: RunEntry): D1PreparedStatement[] {
	const { run, logs } = entry.body;
	const runner = online.runnerOf(run);
	if (runner === null || logs === undefined) return [];
	// A log GitHub no longer serves may have spent anything, so it leaves the run's cost unknown; one that reports
	// nothing, as when the run failed before its model started, spent nothing.
	const unknown: online.Spent = {
		harness: null,
		model: null,
		effort: null,
		input: null,
		cacheRead: null,
		cacheWrite: null,
		output: null,
		cost: null,
	};
	const spent = logs.flatMap((text) => {
		const found = text === null ? unknown : runner.spent(text);
		return found === null ? [] : [found];
	});
	if (spent.length === 0) return [];
	const first = (key: "harness" | "model" | "effort") => spent.find((s) => s[key] !== null)?.[key] ?? null;
	// A job whose log reports no cost makes the run's unknown, never a smaller sum.
	const sum = (key: "input" | "cacheRead" | "cacheWrite" | "output" | "cost") =>
		spent.some((s) => s[key] === null) ? null : spent.reduce((total, s) => total + (s[key] as number), 0);
	return [
		env.DB.prepare(
			// A later read, as once its log expired, never forgets what an earlier one read.
			`INSERT INTO ${shadow}review_runs (repository_id, id, attempt, number, reviewer, harness, model, effort,
				input, cache_read, cache_write, output, cost, at)
			VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
			ON CONFLICT (repository_id, id, attempt) DO UPDATE SET number = coalesce(?4, number),
				harness = coalesce(?6, harness), model = coalesce(?7, model), effort = coalesce(?8, effort),
				input = coalesce(?9, input), cache_read = coalesce(?10, cache_read), cache_write = coalesce(?11, cache_write),
				output = coalesce(?12, output), cost = coalesce(?13, cost), at = ?14`,
		).bind(
			repositoryId,
			run.id,
			run.run_attempt,
			runner.pull(run.display_title ?? run.name ?? ""),
			runner.reviewer,
			first("harness"),
			first("model"),
			first("effort"),
			sum("input"),
			sum("cacheRead"),
			sum("cacheWrite"),
			sum("output"),
			sum("cost"),
			started(run),
		),
	];
}

/** The statements that forget a run GitHub no longer has, or one attempt of it, and what its artifacts held. */
function goneStatements(
	env: Env,
	shadow: string,
	repositoryId: number,
	{ body: gone }: GoneEntry,
): D1PreparedStatement[] {
	return [
		env.DB.prepare(
			`DELETE FROM ${shadow}runs WHERE repository_id = ?1 AND id = ?2 AND (?3 IS NULL OR attempt = ?3)`,
		).bind(repositoryId, gone.id, gone.attempt),
		env.DB.prepare(
			`DELETE FROM ${shadow}run_pulls WHERE repository_id = ?1 AND id = ?2
			AND NOT EXISTS (SELECT 1 FROM ${shadow}runs WHERE repository_id = ?1 AND id = ?2)`,
		).bind(repositoryId, gone.id),
	];
}

/** The statements that record a run attempt, and add the PRs it tested, from its entry. */
function runStatements(env: Env, shadow: string, repositoryId: number, entry: RunEntry): D1PreparedStatement[] {
	const { run, jobs, annotations } = entry.body;
	const insert = env.DB.prepare(
		`INSERT OR IGNORE INTO ${shadow}run_pulls (repository_id, id, number) VALUES (?, ?, ?)`,
	);
	return [
		env.DB.prepare(
			// Whether it ran on the default branch is kept as its first attempt read was, so renaming that branch rewrites
			// no history, even for a later rerun.
			`INSERT INTO ${shadow}runs (repository_id, id, attempt, workflow, event, head_branch, head_sha, conclusion,
				started_at, runner_ms, jobs, workflow_id, on_default, check_suite_id)
			VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, coalesce(
				(SELECT on_default FROM ${shadow}runs WHERE repository_id = ?1 AND id = ?2 ORDER BY attempt LIMIT 1), ?6 = ?13, 0), ?14)
			ON CONFLICT (repository_id, id, attempt) DO UPDATE SET workflow = ?4, event = ?5, head_branch = ?6,
				head_sha = ?7, conclusion = ?8, started_at = ?9, runner_ms = ?10, jobs = ?11, workflow_id = ?12,
				check_suite_id = ?14
			RETURNING event = 'push' AND on_default = 1 AS pushed`,
		).bind(
			repositoryId,
			run.id,
			run.run_attempt,
			run.name ?? "",
			run.event,
			run.head_branch,
			run.head_sha,
			run.status === "completed" ? run.conclusion : null,
			started(run),
			runnerMs(jobs),
			JSON.stringify(
				jobs.map((job, i) => ({
					name: job.name,
					runner: job.runner_name,
					labels: job.labels,
					started: job.started_at,
					completed: job.completed_at,
					conclusion: job.conclusion,
					failed: failedOnItsOwn(job.conclusion, annotations?.[i] ?? []),
				})),
			),
			run.workflow_id,
			entry.context.defaultBranch,
			run.check_suite_id ?? null,
		),
		...entry.context.linked.map((number) => insert.bind(repositoryId, run.id, number)),
		...spentStatements(env, shadow, repositoryId, entry),
	];
}

/** How far back the daily pass looks for runs whose webhooks never came: past the longest a run lasts on GitHub's own runners. */
const RECONCILE = 3 * 24 * 60 * 60 * 1000;

/** GitHub lists at most this many runs for a search by commit or creation time, however it is paged. */
const SEARCH_CAP = 1000;

/** The runs a search lists, or null when it reached GitHub's cap and may have left some out. */
async function search(repo: Target, client: Api, query: string): Promise<RestRun[] | null> {
	const { items } = await client.all<RestRun>(`${path(repo)}/actions/runs?${query}&per_page=100`, "workflow_runs");
	return items.length >= SEARCH_CAP ? null : items;
}

/** Every run created from `from` to `to`, whole seconds both included, halving the span wherever it reaches the cap. */
async function created(repo: Target, client: Api, from: number, to: number): Promise<RestRun[]> {
	const iso = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");
	const runs = await search(repo, client, `created=${encodeURIComponent(`${iso(from)}..${iso(to)}`)}`);
	if (runs !== null) return runs;
	if (to === from) throw new Error(`${repo.owner}/${repo.name} created over ${SEARCH_CAP} runs at ${iso(from)}`);
	const mid = from + Math.floor((to - from) / 2000) * 1000;
	return [...(await created(repo, client, from, mid)), ...(await created(repo, client, mid + 1000, to))];
}

/** When an attempt started, as its measurements are timed. */
const started = (run: RestRun) => Date.parse(run.run_started_at ?? run.created_at);

/** Whether an attempt has finished for good: one awaiting a maintainer's approval reports completed, then runs once approved. */
const ended = (run: RestRun) => run.status === "completed" && run.conclusion !== "action_required";

/** An attempt to read, and when it started, null until looked up. */
interface Read {
	id: number;
	attempt: number;
	at: number | null;
	known?: Known;
}

/** A run attempt to read with `readRun`. */
export interface Attempt {
	id: number;
	attempt: number;
	/** What the run that named it said, for a read that fails before learning anything to be given up with. */
	known?: Known;
}

/**
 * The attempts of `runs` the index lacks or has yet to ingest: each attempt before the latest, which a rerun means
 * completed, as when a run was rerun before its first attempt was read, and the latest once completed. A latest
 * attempt still running is read once, so the daily pass rereads it until it completes, however long it waits.
 */
async function unsettled({ repo, db }: Reader, runs: RestRun[]): Promise<Map<string, Read>> {
	const { results } = await db
		.prepare(
			`SELECT u.id, u.attempt, EXISTS (SELECT 1 FROM judged_runs j WHERE j.repository_id = u.repository_id
				AND j.id = u.id AND j.attempt = u.attempt) AS done
			FROM runs u WHERE u.repository_id = ? AND u.id IN (SELECT value FROM json_each(?))`,
		)
		.bind(repo.id, JSON.stringify(runs.map((run) => run.id)))
		.all<{ id: number; attempt: number; done: number }>();
	const stored = new Map(results.map((row) => [`${row.id}:${row.attempt}`, row.done === 1]));
	const reads = new Map<string, Read>();
	for (const run of runs)
		for (let attempt = 1; attempt <= run.run_attempt; attempt++) {
			const key = `${run.id}:${attempt}`;
			const latest = attempt === run.run_attempt;
			const running = latest && !ended(run);
			if (running ? !stored.has(key) : stored.get(key) !== true)
				reads.set(key, { id: run.id, attempt, at: latest ? started(run) : null, known: knownOf(repo, run, attempt) });
		}
	return reads;
}

/**
 * `reads` by when each attempt started, which the list of runs gives only for each run's latest.
 */
async function oldestFirst(repo: Target, client: Api, reads: Map<string, Read>): Promise<Attempt[]> {
	for (const read of reads.values()) {
		if (read.at !== null) continue;
		try {
			read.at = started(await client.get<RestRun>(`${path(repo)}/actions/runs/${read.id}/attempts/${read.attempt}`));
		} catch (err) {
			if (!(err instanceof GitHubError) || err.status !== 404) throw err;
			// Gone, which its read forgets.
			read.at = Number.NEGATIVE_INFINITY;
		}
	}
	return [...reads.values()]
		.sort((a, b) => (a.at as number) - (b.at as number) || a.id - b.id || a.attempt - b.attempt)
		.map(({ id, attempt, known }) => ({ id, attempt, known }));
}

/** A discovery read's scope. Its SHA is also usable by an older Worker that does not know the narrower scope. */
export interface Discovery {
	kind: "head";
	sha: string;
	/** A check suite's ID, or a rerun's workflow run ID; `branch` is the suite's head branch, null for a fork's. */
	scope?: { kind: "suite" | "workflow"; id: number; branch?: string | null };
}

/**
 * Missing or unfinished attempts in a discovery read's scope, except unchanged given-up attempts. A rerun's scope tells
 * `learn` what its run says of itself first.
 */
export async function scopedReads(
	reader: Reader,
	{ sha, scope }: Discovery,
	given: Map<string, Seen>,
	learn: (known: Known) => void,
): Promise<Attempt[]> {
	const { repo, client } = reader;
	let runs: RestRun[] | null;
	if (scope?.kind === "workflow") {
		try {
			runs = [await client.get<RestRun>(`${path(repo)}/actions/runs/${scope.id}`)];
		} catch (err) {
			if (!(err instanceof GitHubError)) throw err;
			if (err.status === 404) return [];
			if (err.status < 500) throw err;
			// A broken single-run endpoint must not strand the discovery while the list still answers.
			const listed = await search(repo, client, `head_sha=${encodeURIComponent(sha)}`);
			if (listed === null) throw err;
			runs = listed.filter((run) => run.id === scope.id);
		}
		// What the run says of itself, before its attempts are read, which may fail.
		for (const run of runs) learn(knownOf(repo, run, run.run_attempt));
	} else {
		const query = scope?.kind === "suite" ? `check_suite_id=${scope.id}` : `head_sha=${encodeURIComponent(sha)}`;
		runs = await search(repo, client, query);
		if (runs === null) throw new Error(`${repo.owner}/${repo.name} has over ${SEARCH_CAP} runs matching ${query}`);
	}
	const reads = await unsettled(reader, runs);
	await leaveGiven(reader, runs, reads, given, false);
	return oldestFirst(repo, client, reads);
}

/** The events whose runs are of a branch in the repository itself, never a fork's. */
const OWN_BRANCH = new Set(["push", "schedule", "workflow_dispatch", "repository_dispatch"]);

/**
 * The attempts of the runs created in the last few days that the index lacks, and every attempt it holds from before
 * it completed, however old, since GitHub does not promise each check suite's webhook arrives, oldest first. A rerun of an
 * older run is found by its own suite or job delivery, or a scheduled completion. An attempt it holds finished but not ingested, as when the
 * read that found it finished failed after its row was derived, is read again too, unless it is older than anything a page would show. An attempt in `given`, a read given up on, as `id:attempt` by what
 * GitHub last said of it, is left out until GitHub reports that changed, so the daily pass does not restart its
 * retries: by the listing for a run it lists, and by asking for one it had not finished when last seen that has left the
 * listing; an earlier attempt of a rerun run, which the listing says nothing of, once it was last seen finished.
 */
export async function reconcileReads(reader: Reader, now: number, given: Map<string, Seen>): Promise<Attempt[]> {
	const { repo, client, db } = reader;
	const to = Math.floor(now / 1000) * 1000;
	const listed = await created(repo, client, to - RECONCILE, to);
	const reads = await unsettled(reader, listed);
	const { results: unfinished } = await db
		.prepare(
			`SELECT u.id, u.attempt, u.started_at, u.head_branch, u.event, u.workflow, u.conclusion FROM runs u WHERE u.repository_id = ?1 AND (u.conclusion IS NULL
				OR (u.started_at >= ?2 AND NOT EXISTS (SELECT 1 FROM judged_runs j WHERE j.repository_id = u.repository_id
					AND j.id = u.id AND j.attempt = u.attempt)))`,
		)
		.bind(repo.id, now - metrics.RECENT)
		.all<{
			id: number;
			attempt: number;
			started_at: number;
			head_branch: string | null;
			event: string;
			workflow: string;
			conclusion: string | null;
		}>();
	for (const row of unfinished)
		if (!reads.has(`${row.id}:${row.attempt}`))
			reads.set(`${row.id}:${row.attempt}`, {
				id: row.id,
				attempt: row.attempt,
				at: row.started_at,
				// As indexed, which says nothing of when GitHub last changed it, nor of which repository the branch is in: the row
				// keeps the bare name, so only an event that runs on this repository's own branches vouches for it.
				known: {
					branch: OWN_BRANCH.has(row.event) ? (row.head_branch ?? "") : "",
					event: row.event,
					workflow: row.workflow,
					seen: {
						status: row.conclusion === null ? "in_progress" : "completed",
						conclusion: row.conclusion,
						updated: "",
					},
				},
			});
	await leaveGiven(reader, listed, reads, given, true);
	return oldestFirst(repo, client, reads);
}

/**
 * Takes from `reads` each attempt in `given`, a read given up on as `id:attempt` by what GitHub last said of it, that
 * GitHub does not report changed, so a pass that lists it again does not restart its day of retries, and adds one it
 * does. `listed` are the runs the pass found; with `all`, an attempt of a run not among them that was not finished when
 * last seen is asked for, since its completion's webhook may have been missed. A failed request for one leaves only that
 * attempt for a later pass.
 */
async function leaveGiven(
	{ repo, client }: Reader,
	listed: RestRun[],
	reads: Map<string, Read>,
	given: Map<string, Seen>,
	all: boolean,
): Promise<void> {
	const latest = new Map(listed.map((run) => [run.id, run]));
	for (const [key, seen] of given) {
		if (!all && !reads.has(key)) continue;
		const [id, attempt] = key.split(":").map(Number) as [number, number];
		let run = latest.get(id);
		const finished = seen.status === "completed" && seen.conclusion !== "action_required";
		// One the listing says only that a later attempt exists of, whose own state was never learnt, is asked for too.
		if (!finished && (run === undefined || (seen.updated === "" && run.run_attempt > attempt))) {
			try {
				run = await client.get<RestRun>(`${path(repo)}/actions/runs/${id}/attempts/${attempt}`);
			} catch (err) {
				if (err instanceof GitHubError && err.status === 404) {
					// Gone, which its read forgets.
					reads.set(key, { id, attempt, at: Number.NEGATIVE_INFINITY });
				} else {
					console.error(`${repo.owner}/${repo.name} run ${id} attempt ${attempt}:`, err);
					reads.delete(key);
				}
				continue;
			}
		}
		const changed =
			run !== undefined &&
			(run.run_attempt === attempt
				? run.status !== seen.status || run.conclusion !== seen.conclusion || run.updated_at !== seen.updated
				: run.run_attempt > attempt && !finished);
		if (!changed) reads.delete(key);
		else if (!reads.has(key))
			reads.set(key, {
				id,
				attempt,
				at: run?.run_attempt === attempt ? started(run) : null,
				known: run && knownOf(repo, run, attempt),
			});
	}
}
