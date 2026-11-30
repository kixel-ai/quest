import { chunks, RED, REPORTED_REVERT, REVERTS } from "./records";
import type { LocalReview } from "./review";
import * as rounds from "./rounds";
import type { GatedRun, ShellGroup, ToolRequests } from "./schema";
import { asD1, type Db } from "./store";

// Each repository's workflow series, beside its CI metrics series so the ranking reads every axis from one place: time
// to ship, conflicts, rework, reviews, escaped bugs, cost, host time, and friction. All are derived from rows the index, the
// queue, and session records already hold, with no model call and no collector of their own. Triggers mark each PR a
// fact of changed (0020_workflow.sql), and the repository's object derives that PR's points again from scratch, so a
// session uploaded or a fix merged long after a PR landed still lands in its points.

/**
 * The phases a merged PR's time to ship splits into, each running to the next's start: its quest ready until the PR
 * opens, as `quest start` claims it; until its first push of work after the empty claim commit; until it is marked
 * ready for review; until its last review before the pick; until it is first picked or queued; until it lands.
 */
export const PHASES = ["pickup", "first-push", "draft", "review", "pick", "queue"] as const;
export type Phase = (typeof PHASES)[number];

/** One point of one series, as derived. */
export interface Point {
	axis: "ship" | "conflicts" | "rework" | "reviews" | "bugs" | "cost" | "host" | "friction";
	measure: string;
	unit: "ms" | "count" | "tokens" | "usd";
	/** The part of its measure it is, such as `size:M`; its measure's groups together make the whole. Empty for none. */
	group: string;
	/** What it measures: `#12` for a merged PR, `#12 review 0` for one of its reviews, a breakage, or a UTC day. */
	subject: string;
	/** The PR it belongs to; null for a snapshot, and for an escaped bug whose culprit is not known. */
	pull: number | null;
	at: number;
	value: number;
}

/** One session's part in a PR, as its record holds it. */
export interface SessionFacts {
	role: string;
	/** Its first and last request, epoch ms. */
	start: number;
	end: number;
	/** Its part of the PR: one over the PRs it worked on. */
	share: number;
	/** When it ran each `git merge`, as a base merge does, oldest first. */
	merges: number[];
	models: { model: string | null; tokens: number; cost: number }[];
	/** Its outermost gated runs; null for a session on another host. */
	gated: GatedRun[] | null;
	/** Whether it or a session it spawned directly ran `git push`; null when its shell calls are not known. */
	pushed: boolean | null;
	/**
	 * Its shell calls by start, epoch ms, each with its exit status; null when they are not known, or carry no exit
	 * status.
	 */
	calls: { command: string; start: number; end: number; exit: number | null }[] | null;
	/** Each tool it asked to run; null from a sender that counts none. */
	tools: ToolRequests[] | null;
}

/** What a merged PR's points are derived from. Instants are epoch ms. */
export interface PullFacts {
	number: number;
	created: number;
	merged: number;
	/** Whether its branch claims a quest, and so opened on `quest start`'s empty claim commit. */
	claims: boolean;
	/** When its quest became ready, as the history saw it before the PR opened; null when that is not known. */
	questReady: number | null;
	/** When the index first read it at each head it saw; null for a head read before that was kept. */
	heads: (number | null)[];
	/** When it was last marked ready for review; null when the index has not read it since that was kept. */
	ready: number | null;
	/** When it was first picked or queued; null when nothing picked it. */
	picked: number | null;
	/** When each review was submitted. */
	reviews: number[];
	/** Its local reviewers, as its `## Review` record names them. */
	reviewers: LocalReview[];
	size: string | null;
	/** Each time the control plane's queue dropped it. */
	drops: { reason: string; at: number }[];
	sessions: SessionFacts[];
	/** Each merged PR that fixed or reverted it, with its tokens and cost split equally among the PRs it fixed. */
	fixes: { revert: boolean; tokens: number; cost: number }[];
}

/**
 * When each phase of a merged PR starts, then its landing: each boundary no earlier than the last known one and no
 * later than the landing, so the phases sum to its time to ship; null for one the index does not know.
 */
export function boundaries(f: PullFacts): (number | null)[] {
	const seen = f.heads.every((h) => h !== null) ? (f.heads as number[]).toSorted((a, b) => a - b) : null;
	// A claim's second head is its first push; one seen at fewer heads was pushed and landed between reads.
	const pushed = !f.claims ? f.created : (seen?.[1] ?? null);
	const until = f.picked ?? f.merged;
	const reviewed = Math.max(...f.reviews.filter((at) => at <= until), f.ready ?? Number.NEGATIVE_INFINITY);
	const raw = [
		f.questReady === null ? null : Math.min(f.questReady, f.created),
		f.created,
		pushed,
		f.ready,
		f.ready === null ? null : reviewed,
		f.ready === null ? null : until,
		f.merged,
	];
	let last = f.created;
	return raw.map((at, i) => {
		if (at === null || i === 0) return at;
		last = Math.min(Math.max(at, last), f.merged);
		return last;
	});
}

/**
 * The phase an instant falls in: `after` once the PR landed, `unknown` between known boundaries more than one phase
 * spans, and the first known phase before it began.
 */
export function phaseAt(bounds: (number | null)[], at: number): Phase | "after" | "unknown" {
	const known = bounds.flatMap((b, i) => (b === null ? [] : [i]));
	if (at > (bounds[PHASES.length] as number)) return "after";
	let from = known[0] ?? 1;
	for (const i of known) if (i < PHASES.length && (bounds[i] as number) <= at) from = i;
	return known.find((i) => i > from) === from + 1 ? (PHASES[from] as Phase) : "unknown";
}

/** The sum of `of` over `items`. */
const sum = <T>(items: T[], of: (item: T) => number) => items.reduce((total, item) => total + of(item), 0);

/** Adds `value` under `key` of `sums`. */
function add(sums: Map<string, number>, key: string, value: number): void {
	sums.set(key, (sums.get(key) ?? 0) + value);
}

/** Every point of one merged PR. */
export function pullPoints(f: PullFacts): Point[] {
	const points: Point[] = [];
	const subject = `#${f.number}`;
	const point = (axis: Point["axis"], measure: string, unit: Point["unit"], value: number, group = "", of = subject) =>
		points.push({ axis, measure, unit, group, subject: of, pull: f.number, at: f.merged, value });

	// Time to ship.
	const bounds = boundaries(f);
	PHASES.forEach((phase, i) => {
		const [from, to] = [bounds[i], bounds[i + 1]];
		if (from != null && to != null) point("ship", phase, "ms", to - from);
	});
	point("ship", "cycle", "ms", f.merged - f.created);
	if (bounds[0] != null) point("ship", "lead", "ms", f.merged - bounds[0]);

	// Conflicts: a drop for a conflict and the first base merge after it, before the next such drop, are one conflict;
	// a session that merged the base with no such drop answered is one of its own.
	const drops = f.drops
		.filter((d) => d.reason === "merge_conflict")
		.map((d) => d.at)
		.sort((a, b) => a - b);
	const merging = f.sessions.filter((s) => s.merges.length > 0);
	const calls = merging.flatMap((s) => s.merges.map((at) => ({ s, at }))).sort((a, b) => a.at - b.at);
	const answered = new Set<(typeof calls)[number]>();
	drops.forEach((at, i) => {
		const next = drops[i + 1] ?? Number.POSITIVE_INFINITY;
		const call = calls.find((c) => !answered.has(c) && c.at >= at && c.at < next);
		if (call) answered.add(call);
	});
	const paired = new Set([...answered].map((c) => c.s));
	const unpaired = sum(
		merging.filter((s) => !paired.has(s)),
		(s) => s.share,
	);
	point("conflicts", "events", "count", drops.length + unpaired);
	point("conflicts", "drops", "count", drops.length);
	point(
		"conflicts",
		"merges",
		"count",
		sum(merging, (s) => s.share),
	);
	if (merging.length > 0) {
		point(
			"conflicts",
			"rebase",
			"ms",
			sum(merging, (s) => s.share * (s.end - s.start)),
		);
		point(
			"conflicts",
			"rebase",
			"tokens",
			sum(merging, (s) => s.share * sum(s.models, (m) => m.tokens)),
		);
		point(
			"conflicts",
			"rebase",
			"usd",
			sum(merging, (s) => s.share * sum(s.models, (m) => m.cost)),
		);
	}

	// Rework: the PRs that fixed or reverted it, their spend charged here.
	point("rework", "fixes", "count", f.fixes.filter((x) => !x.revert).length);
	point("rework", "reverts", "count", f.fixes.filter((x) => x.revert).length);
	if (f.fixes.length > 0) {
		point(
			"rework",
			"spend",
			"tokens",
			sum(f.fixes, (x) => x.tokens),
		);
		point(
			"rework",
			"spend",
			"usd",
			sum(f.fixes, (x) => x.cost),
		);
	}

	// Reviews: each local reviewer's findings.
	f.reviewers.forEach((r, i) => {
		const group = `${r.shadow ? "shadow" : "reviewer"}:${r.seat}`;
		const of = `${subject} review ${i}`;
		point("reviews", "findings", "count", r.findings, group, of);
		point("reviews", "fixed", "count", r.fixed, group, of);
		if (r.refuted !== undefined) point("reviews", "refuted", "count", r.refuted, group, of);
		point("reviews", "empty", "count", r.findings === 0 ? 1 : 0, group, of);
	});

	// Cost, partitioned four ways, each its own measure summing to the PR's whole. A session is charged to the phase
	// it started in, since a record does not say when within it its tokens were spent.
	const tokens = new Map<string, number>();
	const cost = new Map<string, number>();
	for (const s of f.sessions)
		for (const m of s.models)
			for (const group of [
				`size:${f.size ?? "none"}`,
				`role:${s.role}`,
				`model:${m.model ?? "unknown"}`,
				`phase:${phaseAt(bounds, s.start)}`,
			]) {
				add(tokens, group, s.share * m.tokens);
				add(cost, group, s.share * m.cost);
			}
	const by = (group: string) => `by-${group.slice(0, group.indexOf(":"))}`;
	for (const [group, value] of tokens) point("cost", by(group), "tokens", value, group);
	for (const [group, value] of cost) point("cost", by(group), "usd", value, group);

	// Host time: each gated command's wait to be admitted, its run, and the CPU it used where that was counted.
	const wait = new Map<string, number>();
	const wall = new Map<string, number>();
	const cpu = new Map<string, number>();
	for (const s of f.sessions)
		for (const run of s.gated ?? []) {
			const group = `command:${run.command}`;
			const [start, end] = [Date.parse(run.start), Date.parse(run.end)];
			const admitted = run.admitted === null ? end : Date.parse(run.admitted);
			add(wait, group, s.share * (admitted - start));
			add(wall, group, s.share * (end - admitted));
			if (run.cpu !== null) add(cpu, group, s.share * run.cpu);
		}
	for (const [group, value] of wait) point("host", "gate-wait", "ms", value, group);
	for (const [group, value] of wall) point("host", "gate-run", "ms", value, group);
	for (const [group, value] of cpu) point("host", "gate-cpu", "ms", value, group);

	const iterates = f.sessions.filter((s) => s.role === "iterating" && s.pushed !== null);
	if (iterates.length > 0) {
		const idle = sum(
			iterates.filter((s) => !s.pushed),
			(s) => s.share,
		);
		point("friction", "iterates", "count", idle, "iterate:idle");
		point("friction", "iterates", "count", sum(iterates, (s) => s.share) - idle, "rest");
	}
	const failed = (call: { exit: number | null } | undefined) =>
		call !== undefined && call.exit !== null && call.exit !== 0;
	const shelled = f.sessions.filter((s) => s.calls !== null);
	if (shelled.length > 0) {
		const repeats = new Map<string, number>();
		let rest = 0;
		for (const s of shelled)
			(s.calls ?? []).forEach((call, i, calls) => {
				const before = calls[i - 1];
				// A call started before the one before it ended ran beside it, so it retried nothing.
				if (failed(call) && failed(before) && before?.command === call.command && (before?.end ?? 0) <= call.start)
					add(repeats, `command:${call.command}`, s.share);
				else rest += s.share;
			});
		for (const [group, value] of repeats) point("friction", "repeated-failures", "count", value, group);
		point("friction", "repeated-failures", "count", rest, "rest");
	}
	const asked = f.sessions.filter((s) => s.tools !== null);
	if (asked.length > 0) {
		const refused = new Map<string, number>();
		let rest = 0;
		for (const s of asked)
			for (const t of s.tools ?? []) {
				if (t.refused > 0) add(refused, `tool:${t.tool}`, s.share * t.refused);
				rest += s.share * (t.requests - t.refused);
			}
		for (const [group, value] of refused) point("friction", "refusals", "count", value, group);
		point("friction", "refusals", "count", rest, "rest");
	}
	return points;
}

/** One escaped bug, as the factory page lists them: reported, a revert, or a red run on the default branch. */
export interface Bug {
	source: "reported" | "revert" | "red";
	/** What tells it apart from the source's others. */
	key: string;
	culprit: number | null;
	/** Who or what found it, when known. */
	found: string | null;
	at: number;
}

/** Each escaped bug as one point, grouped by how it was found. */
export function bugPoints(bugs: Bug[]): Point[] {
	return bugs.map((b) => ({
		axis: "bugs",
		measure: "escaped",
		unit: "count",
		group: `found:${b.found ?? "unknown"}`,
		subject: `${b.source} ${b.key}`,
		pull: b.culprit,
		at: b.at,
		value: 1,
	}));
}

/** The middle of `values`, or null for none. */
export function median(values: number[]): number | null {
	if (values.length === 0) return null;
	const sorted = values.toSorted((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1
		? (sorted[mid] as number)
		: ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

/**
 * Today's snapshot of what is still open: its open PRs and its m0's quests, how many and how old, each age from when
 * it opened or was first seen, where that is known. A later snapshot the same UTC day replaces it.
 */
export function snapshotPoints(open: (number | null)[], quests: (number | null)[], now: number): Point[] {
	const points: Point[] = [];
	const subject = new Date(now).toISOString().slice(0, 10);
	const counted = (name: string, each: string, since: (number | null)[]) => {
		points.push({
			axis: "ship",
			measure: name,
			unit: "count",
			group: "",
			subject,
			pull: null,
			at: now,
			value: since.length,
		});
		const ages = since.flatMap((at) => (at === null ? [] : [now - at]));
		const middle = median(ages);
		if (middle === null) return;
		for (const [measure, value] of [
			[`${each}-age-median`, middle],
			[`${each}-age-max`, Math.max(...ages)],
		] as const)
			points.push({ axis: "ship", measure, unit: "ms", group: "", subject, pull: null, at: now, value });
	};
	counted("open-pulls", "open-pull", open);
	counted("m0-quests", "m0-quest", quests);
	return points;
}

/**
 * What the derivation reads, bumped when it reads more, so what is stored is derived again: 1 added friction, 2 its
 * repeated failures and refusals, 3 red runs only once they start a break, 4 child sessions only of their parent's
 * sender, 5 no culprit for a red run whose PR shares its merge second with another, 6 a revert its own
 * `## Caused by` reports counted once.
 */
const VERSION = 6;

/** The most merged PRs one derivation's batch writes, which bounds its statements and bound JSON. */
const PAGE = 50;

/**
 * Each merged fix and the culprit it fixed or reverted, in repository `?1`. A fix in another repository is left out:
 * its sessions' spend is that repository's.
 */
const FIXES = `SELECT culprit, fix, max(revert) AS revert FROM (
	SELECT b.culprit, b.fix, 0 AS revert FROM breakages b JOIN closed_pulls x
		ON x.repository_id = b.repository_id AND x.number = b.fix AND x.merged_at IS NOT NULL
	WHERE b.repository_id = ?1 AND b.culprit IS NOT NULL AND b.fix_repository IS NULL
	UNION ALL SELECT culprit, fix, 1 FROM (${REVERTS}) WHERE repository_id = ?1)
WHERE culprit <> fix GROUP BY culprit, fix`;

/** The numbers in `?2`, a JSON array. */
const PAGE_NUMBERS = "(SELECT value FROM json_each(?2))";

/**
 * Copies repository `id`'s daily snapshots from D1 into `storage`, the repository's object, where its series derive
 * now: no log holds them, while the rest of the series derive again from the views. A day's snapshot it took already
 * stays. The copy goes with D1's tables.
 */
export async function copySnapshots(env: Env, storage: DurableObjectStorage, id: number): Promise<void> {
	const { results } = await env.DB.prepare(
		`SELECT s.axis, s.measure, s.unit, s.grouping, p.subject, p.at, p.value FROM workflow_points p
		JOIN workflow_series s ON s.id = p.series_id WHERE p.repository_id = ? AND s.axis = 'ship' AND p.pull IS NULL`,
	)
		.bind(id)
		.all();
	if (results.length === 0) return;
	const rows = JSON.stringify(results);
	const field = (name: string) => `json_extract(j.value, '$.${name}')`;
	storage.transactionSync(() => {
		storage.sql.exec(
			`INSERT INTO workflow_series (repository_id, axis, measure, unit, grouping)
			SELECT DISTINCT ?1, ${field("axis")}, ${field("measure")}, ${field("unit")}, ${field("grouping")}
			FROM json_each(?2) j WHERE true ON CONFLICT DO NOTHING`,
			id,
			rows,
		);
		storage.sql.exec(
			`INSERT INTO workflow_points (series_id, repository_id, subject, pull, at, value)
			SELECT s.id, ?1, ${field("subject")}, NULL, ${field("at")}, ${field("value")} FROM json_each(?2) j
			JOIN workflow_series s ON s.repository_id = ?1 AND s.axis = ${field("axis")} AND s.measure = ${field("measure")}
				AND s.unit = ${field("unit")} AND s.grouping = ${field("grouping")}
			WHERE true ON CONFLICT DO NOTHING`,
			id,
			rows,
		);
	});
}

/**
 * Derives the repository's series again where its marks say something changed, and takes today's snapshot. Each PR's
 * points are replaced whole; a PR that is no longer merged loses them. A failure leaves the marks for the next sweep.
 * True when marks changed what it derived, beyond the snapshot.
 */
export async function derive(original: Env, db: Db, repositoryId: number, now: number): Promise<boolean> {
	// The series derive in the repository's own database, beside the closed PRs, runs, and sessions they derive from.
	const env = Object.create(original, { DB: { value: asD1(db) } }) as Env;
	// A derivation that reads more than the one before derives every merged PR and the escaped bugs again, once.
	await env.DB.batch([
		env.DB.prepare(
			`INSERT INTO workflow_marks (repository_id, number) SELECT ?1, number FROM (
				SELECT number FROM closed_pulls WHERE repository_id = ?1 AND merged_at IS NOT NULL UNION ALL SELECT 0)
			WHERE coalesce((SELECT version FROM workflow_versions WHERE repository_id = ?1), 0) < ?2`,
		).bind(repositoryId, VERSION),
		env.DB.prepare(
			`INSERT INTO workflow_versions (repository_id, version) VALUES (?1, ?2)
			ON CONFLICT (repository_id) DO UPDATE SET version = excluded.version WHERE version < excluded.version`,
		).bind(repositoryId, VERSION),
	]);
	const [last, marked] = await env.DB.batch<{ id: number | null; number: number }>([
		env.DB.prepare("SELECT max(id) AS id FROM workflow_marks WHERE repository_id = ?").bind(repositoryId),
		env.DB.prepare("SELECT DISTINCT number FROM workflow_marks WHERE repository_id = ? AND number <> 0").bind(
			repositoryId,
		),
	]);
	const through = last?.results[0]?.id ?? null;
	const touched = (marked?.results ?? []).map((row) => row.number);
	// A fix's spend is charged to what it fixed, so a fix that changed changes its culprits too. A reported fix that
	// is no longer merged has left `FIXES`, so its culprits come from the reports themselves.
	const culprits = new Set<number>();
	for (const part of chunks(touched)) {
		const { results } = await env.DB.prepare(
			`SELECT culprit FROM (${FIXES}) WHERE fix IN ${PAGE_NUMBERS}
			UNION SELECT culprit FROM breakages WHERE repository_id = ?1 AND culprit IS NOT NULL AND fix IN ${PAGE_NUMBERS}
				AND fix_repository IS NULL`,
		)
			.bind(repositoryId, part)
			.all<{ culprit: number }>();
		for (const row of results) culprits.add(row.culprit);
	}
	const numbers = [...new Set([...touched, ...culprits])].sort((a, b) => a - b);
	for (let i = 0; i < numbers.length; i += PAGE) {
		const page = numbers.slice(i, i + PAGE);
		const facts = await load(db, repositoryId, page);
		await write(env, repositoryId, page, facts.flatMap(pullPoints));
	}
	const statements: D1PreparedStatement[] = [];
	if (through !== null) {
		const bugs = await escaped(env, repositoryId);
		statements.push(...replacing(env, repositoryId, bugPoints(bugs), "bugs"));
	}
	// A snapshot replaces the day's whole, so a measure it no longer has, as an age once nothing is open, goes.
	statements.push(
		env.DB.prepare("DELETE FROM workflow_points WHERE repository_id = ? AND subject = ? AND pull IS NULL").bind(
			repositoryId,
			new Date(now).toISOString().slice(0, 10),
		),
		...upserting(env, repositoryId, await snapshot(db, repositoryId, now)),
	);
	statements.push(
		env.DB.prepare(
			`DELETE FROM workflow_series WHERE repository_id = ?
			AND NOT EXISTS (SELECT 1 FROM workflow_points p WHERE p.series_id = workflow_series.id)`,
		).bind(repositoryId),
	);
	if (through !== null)
		statements.push(
			env.DB.prepare("DELETE FROM workflow_marks WHERE repository_id = ? AND id <= ?").bind(repositoryId, through),
		);
	await env.DB.batch(statements);
	return through !== null;
}

/** The facts of each merged PR among `numbers`. */
async function load(db: Db, repositoryId: number, numbers: number[]): Promise<PullFacts[]> {
	const json = JSON.stringify(numbers);
	const [closed, quests, sessions, models, fixes] = await db.batch([
		db
			.prepare(
				`SELECT number, quest, created_at, merged_at, ready_at, picked_at, reviews, reviewers,
				${rounds.shownRounds("c")} AS rounds, size FROM closed_pulls c
			WHERE repository_id = ?1 AND number IN ${PAGE_NUMBERS} AND merged_at IS NOT NULL`,
			)
			.bind(repositoryId, json),
		db
			.prepare(
				`SELECT DISTINCT quest FROM closed_pulls WHERE repository_id = ?1 AND number IN ${PAGE_NUMBERS}
			AND quest IS NOT NULL`,
			)
			.bind(repositoryId, json),
		db
			.prepare(
				`SELECT p.number, s.harness, s.session, s.role, s.started_at, s.ended_at, s.pulls, s.record -> '$.gated' AS gated,
				s.record -> '$.shell' AS shell, s.record -> '$.tools' AS tools,
				(SELECT json_group_array(c.value ->> 'start') FROM json_each(s.record, '$.shell') g, json_each(g.value, '$.calls') c
					WHERE '; ' || (c.value ->> 'command') || ';' LIKE '%; git merge;%') AS merges,
				CASE WHEN s.record ->> '$.shell' IS NOT NULL THEN EXISTS (SELECT 1 FROM session_records k,
					json_each(k.record, '$.shell') g, json_each(g.value, '$.calls') c
					WHERE k.harness = s.harness AND k.sender = s.sender AND (k.session = s.session OR k.parent = s.session)
					AND '; ' || (c.value ->> 'command') || ';' LIKE '%; git push;%') END AS pushed
			FROM session_pulls p JOIN session_records s USING (harness, session)
			WHERE p.repository_id = ?1 AND p.number IN ${PAGE_NUMBERS}`,
			)
			.bind(repositoryId, json),
		db
			.prepare(
				`SELECT harness, session, model, input + cache_write + cache_read + output AS tokens, cost FROM session_models
			WHERE (harness, session) IN (SELECT harness, session FROM session_pulls
				WHERE repository_id = ?1 AND number IN ${PAGE_NUMBERS})`,
			)
			.bind(repositoryId, json),
		db
			.prepare(
				`WITH f AS (${FIXES}), k AS (SELECT fix, count(*) AS culprits FROM f GROUP BY fix),
			spend AS (SELECT p.number AS fix, sum(1.0 * (m.input + m.cache_write + m.cache_read + m.output) / s.pulls) AS tokens,
				sum(m.cost / s.pulls) AS cost
				FROM session_pulls p JOIN session_records s USING (harness, session) JOIN session_models m USING (harness, session)
				WHERE p.repository_id = ?1 AND p.number IN (SELECT fix FROM f WHERE culprit IN ${PAGE_NUMBERS})
				GROUP BY p.number)
			SELECT f.culprit, f.revert, coalesce(spend.tokens, 0) / k.culprits AS tokens,
				coalesce(spend.cost, 0) / k.culprits AS cost
			FROM f JOIN k USING (fix) LEFT JOIN spend USING (fix) WHERE f.culprit IN ${PAGE_NUMBERS}`,
			)
			.bind(repositoryId, json),
	]);
	// The history of their quests and heads, which the index keeps, and their queue drops.
	const [history, heads, drops] = await db.batch([
		db
			.prepare(
				`SELECT path, seen_at, ready_at, gone_at, observed FROM quest_history WHERE repository_id = ?1
				AND path IN (SELECT value FROM json_each(?2))`,
			)
			.bind(repositoryId, JSON.stringify(((quests?.results ?? []) as { quest: string }[]).map((row) => row.quest))),
		db
			.prepare(`SELECT number, seen_at FROM pull_heads WHERE repository_id = ?1 AND number IN ${PAGE_NUMBERS}`)
			.bind(repositoryId, json),
		db
			.prepare(`SELECT number, reason, at FROM queue_drops WHERE repository_id = ?1 AND number IN ${PAGE_NUMBERS}`)
			.bind(repositoryId, json),
	]);
	type Closed = {
		number: number;
		quest: string | null;
		created_at: number;
		merged_at: number;
		ready_at: number | null;
		picked_at: number | null;
		reviews: string;
		reviewers: string | null;
		rounds: string;
		size: string | null;
	};
	type History = { path: string; seen_at: number; ready_at: number | null; gone_at: number | null; observed: number };
	type Session = {
		number: number;
		harness: string;
		session: string;
		role: string;
		started_at: number;
		ended_at: number;
		pulls: number;
		gated: string | null;
		shell: string | null;
		tools: string | null;
		merges: string;
		pushed: number | null;
	};
	type Model = { harness: string; session: string; model: string | null; tokens: number; cost: number };
	const group = <T, K>(rows: T[], key: (row: T) => K): Map<K, T[]> => {
		const out = new Map<K, T[]>();
		for (const row of rows) out.set(key(row), [...(out.get(key(row)) ?? []), row]);
		return out;
	};
	const rows = <T>(result: { results: unknown[] } | undefined) => (result?.results ?? []) as T[];
	const histories = group(rows<History>(history), (h) => h.path);
	const headsOf = group(rows<{ number: number; seen_at: number | null }>(heads), (h) => h.number);
	const dropsOf = group(rows<{ number: number; reason: string; at: number }>(drops), (d) => d.number);
	const sessionsOf = group(rows<Session>(sessions), (s) => s.number);
	const modelsOf = group(rows<Model>(models), (m) => `${m.harness}\0${m.session}`);
	const fixesOf = group(
		rows<{ culprit: number; revert: number; tokens: number; cost: number }>(fixes),
		(x) => x.culprit,
	);
	return rows<Closed>(closed).map((c) => {
		const posted = JSON.parse(c.rounds) as rounds.ShownRound[];
		// The quest's history as the PR opened: the stretch it was in the tree then.
		const stretch = (c.quest === null ? [] : (histories.get(c.quest) ?? []))
			.filter((h) => h.seen_at <= c.created_at && (h.gone_at === null || h.gone_at >= c.created_at))
			.sort((a, b) => b.seen_at - a.seen_at)[0];
		return {
			number: c.number,
			created: c.created_at,
			merged: c.merged_at,
			claims: c.quest !== null,
			// A quest never seen ready before the PR opened was started blocked, so it waited for no one. One already in
			// the tree as its history began has a ready time only if it became ready later.
			questReady:
				stretch === undefined ||
				(stretch.observed === 0 && stretch.ready_at !== null && stretch.ready_at <= stretch.seen_at)
					? null
					: Math.min(stretch.ready_at ?? c.created_at, c.created_at),
			heads: (headsOf.get(c.number) ?? []).map((h) => h.seen_at),
			ready: c.ready_at,
			picked: c.picked_at,
			// The online reviewers' reviews and the writers' posted rounds alike.
			reviews: [
				...(JSON.parse(c.reviews) as { at: string | null }[]).flatMap((r) => (r.at === null ? [] : [Date.parse(r.at)])),
				...posted.map((r) => r.at),
			],
			reviewers: rounds.withPosted(c.reviewers === null ? [] : JSON.parse(c.reviewers), posted),
			size: c.size,
			drops: dropsOf.get(c.number) ?? [],
			sessions: (sessionsOf.get(c.number) ?? []).map((s) => ({
				role: s.role,
				start: s.started_at,
				end: s.ended_at,
				share: 1 / s.pulls,
				merges: (JSON.parse(s.merges) as string[]).map(Date.parse).sort((a, b) => a - b),
				models: (modelsOf.get(`${s.harness}\0${s.session}`) ?? []).map((m) => ({
					model: m.model,
					tokens: m.tokens,
					cost: m.cost,
				})),
				gated: s.gated === null ? null : (JSON.parse(s.gated) as GatedRun[] | null),
				pushed: s.pushed === null ? null : s.pushed === 1,
				calls: s.shell === null ? null : exits(JSON.parse(s.shell) as ShellGroup[] | null),
				tools: s.tools === null ? null : (JSON.parse(s.tools) as ToolRequests[]),
			})),
			fixes: (fixesOf.get(c.number) ?? []).map((x) => ({ revert: x.revert === 1, tokens: x.tokens, cost: x.cost })),
		};
	});
}

/** A session's shell calls by start with their exit statuses, or null when its sender is older than them. */
function exits(shell: ShellGroup[] | null): SessionFacts["calls"] {
	if (shell === null) return null;
	const calls = shell.flatMap((g) => g.calls);
	// A record carries the field on every call or on none, and one with no calls has no failure to count either way.
	if (calls.length === 0 || calls.some((c) => c.exit === undefined)) return null;
	return calls
		.map((c) => ({ command: c.command, start: Date.parse(c.start), end: Date.parse(c.end), exit: c.exit ?? null }))
		.sort((a, b) => a.start - b.start);
}

/** Every escaped bug of the repository. */
async function escaped(env: Env, repositoryId: number): Promise<Bug[]> {
	const { results } = await env.DB.prepare(
		`SELECT 'reported' AS source, b.key, b.culprit, b.found, b.at FROM breakages b WHERE b.repository_id = ?1
		UNION ALL SELECT 'revert', '#' || v.fix || ' #' || v.culprit, v.culprit, NULL, v.merged_at FROM (${REVERTS}) v
			WHERE v.repository_id = ?1 AND NOT ${REPORTED_REVERT}
		UNION ALL SELECT 'red', CAST(u.id AS TEXT), CASE WHEN u.adjacent THEN (SELECT c.number FROM closed_pulls c
			WHERE c.repository_id = u.repository_id AND c.merge_sha = u.head_sha) END, 'check', u.started_at FROM (${RED}) u
			WHERE u.repository_id = ?1`,
	)
		.bind(repositoryId)
		.all<Bug>();
	return results;
}

/**
 * Today's snapshot of the repository's open PRs and m0's quests as of `now`: the sweep's reads may store one opened or
 * first seen after it, which is left out rather than given a negative age.
 */
async function snapshot(db: Db, repositoryId: number, now: number): Promise<Point[]> {
	const [open, quests] = await db.batch<{ at: number | null }>([
		db
			.prepare(
				`SELECT open_pull ->> '$.created' AS at FROM pulls WHERE repository_id = ?1
			AND coalesce(open_pull ->> '$.created' <= ?2, true)`,
			)
			.bind(repositoryId, now),
		db
			.prepare(
				`SELECT CASE WHEN h.observed = 1 THEN h.seen_at END AS at FROM quests q
			LEFT JOIN quest_history h ON h.repository_id = q.repository_id AND h.path = q.path AND h.gone_at IS NULL
			WHERE q.repository_id = ?1 AND q.kind = 'quest' AND q.path GLOB 'quest/m0/*' AND coalesce(h.seen_at <= ?2, true)`,
			)
			.bind(repositoryId, now),
	]);
	return snapshotPoints(
		(open?.results ?? []).map((r) => r.at),
		(quests?.results ?? []).map((r) => r.at),
		now,
	);
}

/** The statements that make each series `points` name. */
function series(env: Env, repositoryId: number, points: Point[]): D1PreparedStatement[] {
	const keys = [...new Map(points.map((p) => [JSON.stringify([p.axis, p.measure, p.unit, p.group]), p])).values()];
	return chunks(keys.map((p) => [p.axis, p.measure, p.unit, p.group])).map((part) =>
		env.DB.prepare(
			`INSERT INTO workflow_series (repository_id, axis, measure, unit, grouping)
			SELECT ?1, value ->> 0, value ->> 1, value ->> 2, value ->> 3 FROM json_each(?2) WHERE true ON CONFLICT DO NOTHING`,
		).bind(repositoryId, part),
	);
}

/** The statements that write `points` into their series, replacing a point of the same subject. */
function upserting(env: Env, repositoryId: number, points: Point[]): D1PreparedStatement[] {
	return [
		...series(env, repositoryId, points),
		...chunks(points.map((p) => [p.axis, p.measure, p.unit, p.group, p.subject, p.pull, p.at, p.value])).map((part) =>
			env.DB.prepare(
				`INSERT INTO workflow_points (series_id, repository_id, subject, pull, at, value)
				SELECT s.id, ?1, p.value ->> 4, p.value ->> 5, p.value ->> 6, p.value ->> 7 FROM json_each(?2) p
				JOIN workflow_series s ON s.repository_id = ?1 AND s.axis = p.value ->> 0 AND s.measure = p.value ->> 1
					AND s.unit = p.value ->> 2 AND s.grouping = p.value ->> 3
				WHERE true ON CONFLICT (series_id, subject) DO UPDATE SET pull = excluded.pull, at = excluded.at,
					value = excluded.value`,
			).bind(repositoryId, part),
		),
	];
}

/** The statements that replace every point of the axis `axis` with `points`. */
function replacing(env: Env, repositoryId: number, points: Point[], axis: Point["axis"]): D1PreparedStatement[] {
	return [
		env.DB.prepare(
			`DELETE FROM workflow_points WHERE series_id IN (SELECT id FROM workflow_series WHERE repository_id = ? AND axis = ?)`,
		).bind(repositoryId, axis),
		...upserting(env, repositoryId, points),
	];
}

/** Replaces the points of the merged PRs among `numbers`, in one transaction, so none is ever read in part. */
async function write(env: Env, repositoryId: number, numbers: number[], points: Point[]): Promise<void> {
	await env.DB.batch([
		env.DB.prepare(
			`DELETE FROM workflow_points WHERE repository_id = ?1 AND pull IN ${PAGE_NUMBERS}
			AND series_id IN (SELECT id FROM workflow_series WHERE repository_id = ?1 AND axis <> 'bugs')`,
		).bind(repositoryId, JSON.stringify(numbers)),
		...upserting(env, repositoryId, points),
	]);
}
