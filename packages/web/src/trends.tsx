import { holds } from "@kixel-ai/quest-core/core";
import { Access } from "./access";
import { listHref } from "./dashboard";
import { type At, duration, type Line, type PullSet, type Scope, scopeQuery } from "./factory";
import * as fanout from "./fanout";
import {
	dayOf,
	isMilestone,
	milestoneOf,
	type Projection,
	project,
	QUEST_STATE,
	RATE_DAYS,
	STATES,
	type State,
} from "./milestones";
import { type Closed, type ClosedRead, closedPulls, closedWithin, FIXES } from "./records";
import { people } from "./store";
import { Badge, Pills, SIZES, Table } from "./ui/kit";
import { PHASES } from "./workflow";

// The factory page's trends: the factory as a whole over time, a column a UTC day, each column opening the PRs behind
// it. Server-side SVG of a fixed size, so the page stays the same size however much merged, with each chart's numbers
// in a table under it. Time to ship and cost are the workflow series' (src/workflow.ts), not computed again here.

// Keep each established role's color when the protocol adds a role.
const ROLES: readonly string[] = [
	"planning",
	"implementing",
	"iterating",
	"reviewing",
	"classifying",
	"merging",
	"coordinating",
	"advising",
	"auditing",
];

const DAY = 24 * 60 * 60 * 1000;

// One 15-minute records pass plus slack for building and uploading the records.
const RECORD_GRACE = 20 * 60 * 1000;

/** The fewest days a chart spans, so the one-day span still shows a trend. */
export const FEWEST = 7;

/** What the agents charts split sessions and spend by. */
export const AGENT_SPLITS = ["role", "harness", "model", "host"] as const;
export type AgentSplit = (typeof AGENT_SPLITS)[number];

/** What the milestone charts split open quests by. */
export const QUEST_SPLITS = ["state", "size"] as const;
export type QuestSplit = (typeof QUEST_SPLITS)[number];

/** How the trends are split, from the page's `?agents=` and `?quests=`. */
export interface View {
	agents: AgentSplit;
	quests: QuestSplit;
}

/** The splits the page shows unless asked for others. */
export const DEFAULT_VIEW: View = { agents: AGENT_SPLITS[0], quests: QUEST_SPLITS[0] };

/** Parses the page's splits, each its first by default; null for one it does not offer. */
export function parseView(agents: string | undefined, quests: string | undefined): View | null {
	const a = agents ?? DEFAULT_VIEW.agents;
	const q = quests ?? DEFAULT_VIEW.quests;
	if (!(AGENT_SPLITS as readonly string[]).includes(a) || !(QUEST_SPLITS as readonly string[]).includes(q)) return null;
	return { agents: a as AgentSplit, quests: q as QuestSplit };
}

/** How a series is drawn: the classes that fill and stroke its marks, written whole so Tailwind finds them. */
interface Ink {
	fill: string;
	stroke: string;
}

/** One series of a chart: what it is, and how it is drawn. */
interface Series extends Ink {
	label: string;
}

/** One day of a chart: each series' value, null where it has no sample, and the PRs it opens. */
interface Column {
	day: string;
	values: (number | null)[];
	/** The sample behind each value, said beside it. */
	samples: number[];
	/** The set of PRs behind the day, or null for a day with none to open. */
	set: string | null;
	/** Which of its values are lower bounds, as spend summing a session that reported its cost incomplete. */
	lower?: boolean[];
}

/** A chart: its series, its days, and how a value is said. */
export interface Chart {
	title: string;
	/** What a column's number counts, as `merged PRs`. */
	of: string;
	series: Series[];
	columns: Column[];
	show: (n: number) => string;
	/** Stacked columns, or a line a series. */
	stacked: boolean;
	/** Whether each value is a mean or rate, so its sample is said beside it. */
	sampled: boolean;
	/** How many it is drawn from in all. */
	n: number;
}

/** One milestone of one repository: its open quests each day, the split of today's, and when it is projected to finish. */
export interface Milestone {
	repository: string;
	milestone: string;
	chart: Chart;
	/** Each day's open quests, oldest first, today's live; null for a day before its log began. */
	open: (number | null)[];
	/** Today's open quests by state, each opening its list. */
	states: { state: State; count: number }[];
	projection: Projection | null;
	/** Its README still has a `## Required` of its own, so it is not done with nothing open, as Quest decides. */
	required: boolean;
}

/** Everything the trends show, and the PRs behind each column. */
export interface Trends {
	days: number;
	view: View;
	/** Whether the charts span one repository, which draws each milestone whole rather than as a line. */
	narrowed: boolean;
	merged: Chart;
	ship: Chart;
	spend: Chart;
	sessions: Chart;
	/** Each host's spend over the span and what its records leave unknown, most spend first. */
	hosts: HostCoverage[];
	/** Spend and sessions no PR claims, against the whole, over the span. */
	unclaimed: {
		cost: number;
		total: number;
		sessions: number;
		all: number;
		/** False when a session in the span reported its cost incomplete, so the total is a lower bound. */
		complete: boolean;
		/** The same for the sessions no PR claims, whose spend `cost` sums. */
		unclaimedComplete: boolean;
	};
	cost: Chart;
	rounds: Chart;
	culprits: Chart;
	milestones: Milestone[];
	sets: Map<string, PullSet>;
	/** The ids of the repositories whose rows it read, which its sets' lines with no repository sum over too. */
	repositories: number[];
}

/**
 * One host's sessions over the span: their spend, the parts of it no PR claims, whose effort is unknown, and that
 * `quest` did not route, and whether its heartbeat flags it.
 */
export interface HostCoverage {
	/** Its token's label; null for sessions sent before uploads kept it. */
	host: string | null;
	/** Who sent from it. */
	login: string;
	sessions: number;
	cost: number;
	complete: boolean;
	unclaimed: number;
	noEffort: number;
	unrouted: number;
	/** When its latest heartbeat was accepted, epoch ms; null when it never sent one. */
	beat: number | null;
	/** Whether its token stands and it sent heartbeats, then none for {@link QUIET}: a retired host is never quiet. */
	quiet: boolean;
	/** Sessions its heartbeats in the span named that still have no record after the upload grace. */
	missing: number;
}

/**
 * How long a host that sends a heartbeat each hour may go without one before it is flagged: two missed in a row, with
 * a few minutes for one sent late.
 */
export const QUIET = 2 * 60 * 60 * 1000 + 5 * 60 * 1000;

/** The categorical hues, in their fixed order. */
const SERIES: Ink[] = [
	{ fill: "fill-series-1", stroke: "stroke-series-1" },
	{ fill: "fill-series-2", stroke: "stroke-series-2" },
	{ fill: "fill-series-3", stroke: "stroke-series-3" },
	{ fill: "fill-series-4", stroke: "stroke-series-4" },
	{ fill: "fill-series-5", stroke: "stroke-series-5" },
	{ fill: "fill-series-6", stroke: "stroke-series-6" },
	{ fill: "fill-series-7", stroke: "stroke-series-7" },
	{ fill: "fill-series-8", stroke: "stroke-series-8" },
];

/** The sizes' ordered ramp, XS first. */
const SIZE_INKS: Ink[] = [
	{ fill: "fill-size-1", stroke: "stroke-size-1" },
	{ fill: "fill-size-2", stroke: "stroke-size-2" },
	{ fill: "fill-size-3", stroke: "stroke-size-3" },
	{ fill: "fill-size-4", stroke: "stroke-size-4" },
	{ fill: "fill-size-5", stroke: "stroke-size-5" },
];

/** The series a chart folds the rest into, past its eighth, and unsized PRs. */
const OTHER: Ink = { fill: "fill-line-strong", stroke: "stroke-line-strong" };

const SIZE_SERIES: Series[] = [
	...SIZES.map((size, i) => ({ label: size, ...(SIZE_INKS[i] as Ink) })),
	{ label: "Unsized", ...OTHER },
];

/** Which of `SIZE_SERIES` a size is. */
const sizeIndex = (size: string | null) => {
	const i = (SIZES as readonly (string | null)[]).indexOf(size);
	return i < 0 ? SIZES.length : i;
};

const usd = (n: number) => `$${n.toFixed(2)}`;
/** A price, as a lower bound when a session it sums reported its cost incomplete. */
const price = (n: number, complete: boolean) => `${complete ? "" : "at least "}${usd(n)}`;
const count = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));
const percent = (n: number) => `${Math.round(n * 100)}%`;

const PHASE_LABELS: Record<(typeof PHASES)[number], string> = {
	pickup: "Ready to opened",
	"first-push": "Opened to first push",
	draft: "Draft",
	review: "In review",
	pick: "Reviewed to picked",
	queue: "Picked to landed",
};

const STATE_LABELS: Record<State, string> = {
	claimed: "Claimed",
	waiting: "Waiting",
	ready: "Ready",
	blocked: "Blocked",
};

/** The set of every PR's agent spend over the span, and the part no PR claims. */
const UNCLAIMED = "trend:agents";

/** The harnesses in a fixed order, so each keeps its color whatever else ran. */
const HARNESSES = ["claude", "codex", "gemini"];

/** A merged PR as a line of a column's set, valued at `amount`, shown as `value`. */
function line(pull: Closed, value: string, amount = 1): Line {
	return {
		repository: pull.repository,
		number: pull.number,
		title: `${pull.repository}#${pull.number} ${pull.title}`,
		url: pull.url,
		value,
		amount,
		pull,
		broke: null,
	};
}

/** A day's spend and sessions on one PR, each session its equal part per PR, as the factory's records split them. */
interface SpendRow {
	i: number;
	repository: string;
	number: number;
	cost: number;
	sessions: number;
	/** 0 when a session it sums reported its cost incomplete. */
	complete: number;
}

/** A host's row of the coverage table, as {@link hostCoverage} reads it. */
interface HostRow {
	host: string | null;
	login: string;
	sessions: number;
	cost: number;
	complete: number;
	unclaimed: number;
	no_effort: number;
	unrouted: number;
	missing: number;
	beat: number | null;
	/** Whether its token stands. */
	token: boolean;
}

/**
 * Each host's spend in `repos`, by what its records leave unknown: a model's spend without an effort, scaled as the
 * model split scales it, and the rest no model carries, count as no effort. Then the sessions its heartbeats in the
 * span named that no record matches, and its latest heartbeat. A host shows for its sessions or the sessions it named
 * and no record matches in the span; and, while its token stands, for ever having sent or named a session here, so one
 * that went quiet shows however long ago it did, until its token is revoked. Its owner sees it across every repository
 * as soon as it beats, sessions or not. The records are each repository's, the heartbeats and tokens D1's.
 */
async function hostCoverage(
	env: Env,
	person: number,
	repos: fanout.Repository[],
	repo: number | null,
	{ from, now }: { from: number; now: number },
): Promise<{ results: HostRow[] }> {
	const ids = JSON.stringify(repos.map((r) => r.id));
	// Only the span's sessions, and of the rest only who named any, so a long history costs the Worker nothing.
	const [named, namers, beats] = await env.DB.batch<Record<string, unknown>>([
		env.DB.prepare(
			`SELECT harness, session, repository_id, sender, host, at FROM heartbeat_sessions
			WHERE repository_id IN (SELECT value FROM json_each(?1)) AND at >= ?2 AND at <= ?3`,
		).bind(ids, from, now - RECORD_GRACE),
		env.DB.prepare(
			`SELECT DISTINCT sender, host FROM heartbeat_sessions WHERE repository_id IN (SELECT value FROM json_each(?1))`,
		).bind(ids),
		env.DB.prepare(
			`SELECT b.sender, b.host, b.last_at,
				EXISTS (SELECT 1 FROM record_tokens t WHERE t.github_id = b.sender AND t.label = b.host) AS token
			FROM heartbeats b`,
		),
	]);
	type Named = { harness: string; session: string; repository_id: number; sender: number; host: string; at: number };
	const naming = (named?.results ?? []) as Named[];
	type Spent = {
		sender: number;
		host: string | null;
		sessions: number;
		cost: number;
		complete: number;
		unclaimed: number;
		no_effort: number;
		unrouted: number;
	};
	const parts = await fanout.each(env, repos, async (db, r) => {
		// The sessions its heartbeats named in the span, of which the records here match those found.
		const recent = naming.filter((n) => n.repository_id === r.id);
		const [spent, senders, found] = await db.batch<Record<string, unknown>>([
			db
				.prepare(
					`WITH y AS (SELECT s.sender, s.host, s.cost, s.complete, s.record ->> '$.routing' IS NULL AS unrouted,
						EXISTS (SELECT 1 FROM session_pulls p WHERE p.harness = s.harness AND p.session = s.session) AS claimed,
						coalesce((SELECT sum(m.cost) FROM session_models m WHERE m.harness = s.harness AND m.session = s.session), 0)
							AS models,
						coalesce((SELECT sum(m.cost) FROM session_models m WHERE m.harness = s.harness AND m.session = s.session
							AND m.effort IS NULL), 0) AS effortless
						FROM session_records s WHERE s.started_at >= ?1 AND s.started_at < ?2)
					SELECT sender, host, count(*) AS sessions, sum(cost) AS cost, min(complete) AS complete,
						sum(CASE WHEN claimed THEN 0 ELSE cost END) AS unclaimed,
						sum(effortless * CASE WHEN models > cost THEN cost / models ELSE 1 END + max(0, cost - models)) AS no_effort,
						sum(CASE WHEN unrouted THEN cost ELSE 0 END) AS unrouted FROM y GROUP BY 1, 2`,
				)
				.bind(from, now),
			db.prepare("SELECT DISTINCT sender, host FROM session_records WHERE host IS NOT NULL"),
			db
				.prepare(
					`SELECT s.harness, s.session, s.sender FROM session_records s JOIN json_each(?1) j
						ON s.harness = j.value ->> '$[0]' AND s.session = j.value ->> '$[1]' AND s.sender = j.value ->> '$[2]'`,
				)
				.bind(JSON.stringify(recent.map((n) => [n.harness, n.session, n.sender]))),
		]);
		const matched = new Set(
			((found?.results ?? []) as { harness: string; session: string; sender: number }[]).map((row) =>
				JSON.stringify([row.harness, row.session, row.sender]),
			),
		);
		return {
			spent: (spent?.results ?? []) as Spent[],
			senders: (senders?.results ?? []) as { sender: number; host: string }[],
			lost: recent.filter((n) => !matched.has(JSON.stringify([n.harness, n.session, n.sender]))),
		};
	});
	const key = (sender: number, host: string | null) => JSON.stringify([sender, host]);
	const rows = new Map<string, Omit<HostRow, "login" | "beat" | "token"> & { sender: number }>();
	const row = (sender: number, host: string | null) => {
		const id = key(sender, host);
		let found = rows.get(id);
		if (!found) {
			found = {
				sender,
				host,
				sessions: 0,
				cost: 0,
				complete: 1,
				unclaimed: 0,
				no_effort: 0,
				unrouted: 0,
				missing: 0,
			};
			rows.set(id, found);
		}
		return found;
	};
	for (const part of parts) {
		for (const s of part.spent) {
			const r = row(s.sender, s.host);
			r.sessions += s.sessions;
			r.cost += s.cost;
			r.complete = Math.min(r.complete, s.complete);
			r.unclaimed += s.unclaimed;
			r.no_effort += s.no_effort;
			r.unrouted += s.unrouted;
		}
		for (const n of part.lost) row(n.sender, n.host).missing++;
	}
	// A host whose token stands that ever sent or named a session here, or the person's own.
	const sent = new Set(parts.flatMap((part) => part.senders.map((s) => key(s.sender, s.host))));
	const heard = new Set(
		((namers?.results ?? []) as { sender: number; host: string }[]).map((n) => key(n.sender, n.host)),
	);
	type Beat = { sender: number; host: string; last_at: number; token: number };
	const lastBeat = new Map<string, Beat>();
	for (const b of (beats?.results ?? []) as Beat[]) {
		const id = key(b.sender, b.host);
		lastBeat.set(id, b);
		if (b.token === 1 && (heard.has(id) || sent.has(id) || (b.sender === person && repo === null)))
			row(b.sender, b.host);
	}
	const logins = await people(
		env,
		[...rows.values()].map((r) => r.sender),
	);
	const results = [...rows.entries()].map(
		([id, { sender, ...r }]): HostRow => ({
			...r,
			login: logins.get(sender)?.login ?? "",
			beat: lastBeat.get(id)?.last_at ?? null,
			token: lastBeat.get(id)?.token === 1,
		}),
	);
	// As SQLite orders them: by spend, most first, then host, null first, then login.
	results.sort(
		(a, b) =>
			b.cost - a.cost ||
			(a.host === b.host ? 0 : a.host === null ? -1 : b.host === null ? 1 : a.host < b.host ? -1 : 1) ||
			(a.login < b.login ? -1 : a.login > b.login ? 1 : 0),
	);
	return { results };
}

/**
 * Every chart of the trends for the person over the scope's span, at least `FEWEST` days, ending `now`, its closed PRs
 * taken from `closed` when given, which must span them.
 */
export async function trends(
	env: Env,
	person: number,
	scope: Scope,
	view: View,
	now: number,
	closed?: ClosedRead,
): Promise<Trends> {
	const days = Math.max(scope.days, FEWEST);
	// From the report's own lower bound, so the charts hold what its totals do, through today: a column a UTC day, the
	// first partial unless the span starts at midnight.
	const from = now - days * DAY;
	const since = Math.floor(from / DAY) * DAY;
	const labels = Array.from({ length: Math.floor(now / DAY) - since / DAY + 1 }, (_, i) => dayOf(since + i * DAY));
	const index = (at: number) => Math.floor((at - since) / DAY);
	const repo = scope.repository?.id ?? null;
	// The projection reads its last weeks of counts even when the charts span fewer.
	const history = Math.min(since, now - RATE_DAYS * DAY);
	// A session's host as its sender and the host's name, whose sender's login D1 holds, so the Worker names it.
	const sessions = `x AS (SELECT s.harness, s.session, s.role, s.cost, s.complete,
		CASE WHEN s.host IS NOT NULL THEN json_array(s.sender, s.host) END AS host,
		CAST(s.started_at / ${DAY} AS INTEGER) - ${since / DAY} AS i,
		EXISTS (SELECT 1 FROM session_pulls p WHERE p.harness = s.harness AND p.session = s.session) AS claimed
		FROM session_records s WHERE s.started_at >= ?1 AND s.started_at < ?2)`;
	const repos = await fanout.repositories(env, person, Access.read, repo);
	const [pulls, parts, hostRows, live] = await Promise.all([
		closed ? closedWithin(closed, from, now) : closedPulls(env, person, { since: from, until: now, repository: repo }),
		// Each repository's part of every chart, bound as its own: its span at ?1 and ?2, and its name at ?3.
		fanout.each(env, repos, (db, r) => {
			const name = `${r.owner}/${r.name}`;
			return db.batch<Record<string, unknown>>([
				db
					.prepare(
						`SELECT ?3 AS repository, p.pull, s.axis, s.measure, p.value
						FROM workflow_points p JOIN workflow_series s ON s.id = p.series_id
						WHERE p.pull IS NOT NULL AND p.at >= ?1 AND p.at < ?2
						AND s.axis = 'ship' AND s.unit = 'ms' AND s.measure IN (SELECT value FROM json_each(?4))`,
					)
					.bind(from, now, name, JSON.stringify([...PHASES, "lead", "cycle"])),
				// Spend by the split, each session's whole as recorded. By model, its models' parts scaled down when they
				// sum past the session's total, and any rest they leave as unknown, so every part is positive and they sum to
				// it. Unknown is a lower bound only when no model already carries the session's incompleteness.
				db
					.prepare(
						view.agents === "model"
							? `WITH ${sessions}, y AS (SELECT x.*, coalesce((SELECT sum(m.cost) FROM session_models m
								WHERE m.harness = x.harness AND m.session = x.session), 0) AS models,
								coalesce((SELECT min(m.complete) FROM session_models m
								WHERE m.harness = x.harness AND m.session = x.session), 1) AS attributed FROM x),
							spent AS (
								SELECT y.i, y.claimed, m.complete, coalesce(m.model, 'unknown') AS key,
									m.cost * CASE WHEN y.models > y.cost THEN y.cost / y.models ELSE 1 END AS cost
								FROM y JOIN session_models m USING (harness, session)
								UNION ALL SELECT y.i, y.claimed, max(y.complete, 1 - y.attributed), 'unknown', max(0, y.cost - y.models) FROM y)
							SELECT i, key, claimed, sum(cost) AS cost, min(complete) AS complete FROM spent GROUP BY 1, 2, 3`
							: `WITH ${sessions} SELECT x.i, x.${view.agents} AS key, x.claimed, sum(x.cost) AS cost,
								min(x.complete) AS complete FROM x GROUP BY 1, 2, 3`,
					)
					.bind(from, now),
				// Sessions by the split, each once: by model, one that ran several is mixed.
				db
					.prepare(
						`WITH ${sessions} SELECT x.i, ${
							view.agents === "model"
								? `(SELECT CASE WHEN count(DISTINCT coalesce(m.model, 'unknown')) > 1 THEN 'mixed'
									ELSE coalesce(max(m.model), 'unknown') END FROM session_models m
									WHERE m.harness = x.harness AND m.session = x.session)`
								: `x.${view.agents}`
						} AS key, x.claimed, count(*) AS sessions FROM x GROUP BY 1, 2, 3`,
					)
					.bind(from, now),
				db
					.prepare(
						`SELECT CAST(s.started_at / ${DAY} AS INTEGER) - ${since / DAY} AS i, ?3 AS repository,
							p.number, sum(s.cost / s.pulls) AS cost, sum(1.0 / s.pulls) AS sessions, min(s.complete) AS complete
						FROM session_pulls p JOIN session_records s USING (harness, session)
						WHERE s.started_at >= ?1 AND s.started_at < ?2 GROUP BY 1, 2, 3`,
					)
					.bind(from, now, name),
				db
					.prepare(
						`SELECT ?3 AS repository, q.day, q.milestone, q.state, q.size, q.quests
						FROM quest_days q WHERE q.day >= ?1 AND q.day < ?2`,
					)
					.bind(dayOf(history), dayOf(now), name),
				// Each merged PR's cost: its sessions' recorded totals, each its equal part per PR, and its share of the PRs
				// that fixed or reverted it, a fix's spend split equally among its culprits, as the workflow series charges
				// rework. Totals, not the models' parts, so it agrees with the agent spend, and with them whether a session it
				// sums reported its cost incomplete.
				db
					.prepare(
						`WITH m AS (SELECT c.repository_id, c.number FROM closed_pulls c
							WHERE c.merged_at IS NOT NULL AND c.closed_at >= ?1 AND c.closed_at < ?2),
						fixes AS (${FIXES}),
						k AS (SELECT repository_id, fix, count(*) AS culprits FROM fixes GROUP BY 1, 2),
						charged AS (SELECT repository_id, number, number AS pull, 1.0 AS part FROM m
							UNION ALL SELECT f.repository_id, f.culprit, f.fix, 1.0 / k.culprits FROM fixes f JOIN k USING (repository_id, fix)
							JOIN m ON m.repository_id = f.repository_id AND m.number = f.culprit)
						SELECT ?3 AS repository, c.number, sum(c.part * s.cost / s.pulls) AS cost, min(s.complete) AS complete
						FROM charged c JOIN session_pulls p ON p.repository_id = c.repository_id AND p.number = c.pull
						JOIN session_records s USING (harness, session)
						GROUP BY 1, 2`,
					)
					.bind(from, now, name),
			]);
		}),
		hostCoverage(env, person, repos, repo, { from, now }),
		// Today's quests, from each repository's index.
		(async () => ({
			results: (
				await fanout.each(env, repos, async (db, r) =>
					(
						await db
							.prepare(
								`SELECT q.path, q.kind, coalesce(q.size, '') AS size, ${QUEST_STATE} AS state, q.requires FROM quests q`,
							)
							.all()
					).results.map((row) => ({ repository: `${r.owner}/${r.name}`, ...row })),
				)
			).flat(),
		}))(),
	]);
	const rows = <T,>(result: { results: unknown[] } | undefined) => (result?.results ?? []) as T[];
	const all = <T,>(i: number) => parts.flatMap((part) => rows<T>(part[i]));
	const points = { results: all(0) };
	// A host is named by its sender's login, which D1 holds.
	type Split = { i: number; key: string | null; claimed: number };
	const logins = await people(
		env,
		view.agents === "host"
			? [1, 2]
					.flatMap((i) => all<Split>(i))
					.map((row) => (row.key === null ? null : (JSON.parse(row.key)[0] as number)))
			: [],
	);
	const named = (key: string | null) => {
		if (view.agents !== "host") return key;
		if (key === null) return "not recorded";
		const [sender, host] = JSON.parse(key) as [number, string];
		return `${logins.get(sender)?.login ?? ""}/${host}`;
	};
	/** The rows of statement `i` of every repository, one per day, key, and claim, with `add` folding a later one in. */
	const summed = <T extends Split>(i: number, add: (into: T, row: T) => void): T[] => {
		const out = new Map<string, T>();
		for (const row of all<T>(i)) {
			const key = named(row.key);
			const id = JSON.stringify([row.i, key, row.claimed]);
			const had = out.get(id);
			if (had) add(had, row);
			else out.set(id, { ...row, key });
		}
		return [...out.values()];
	};
	type Spent = Split & { cost: number; complete: number };
	const agents = {
		results: summed<Spent>(1, (into, row) => {
			into.cost += row.cost;
			into.complete = Math.min(into.complete, row.complete);
		}).filter((row) => view.agents !== "model" || row.cost > 1e-9 || row.complete === 0),
	};
	const sessionCounts = {
		results: summed<Split & { sessions: number }>(2, (into, row) => {
			into.sessions += row.sessions;
		}),
	};
	const spend = { results: all<SpendRow>(3).sort((a, b) => b.cost - a.cost) };
	const snapshots = { results: all(4) };
	const costs = { results: all(5) };
	const sets = new Map<string, PullSet>();
	const name = (i: number) =>
		new Date(since + i * DAY).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
	const merged = pulls.filter((p) => p.merged !== null);
	const byDay = labels.map(() => [] as Closed[]);
	for (const p of merged) byDay[index(p.merged as number)]?.push(p);
	/** Registers a day's set when it has lines, naming it by its day. */
	const daySet = (id: string, i: number, title: string, lines: Line[]): string | null => {
		if (lines.length === 0) return null;
		sets.set(`trend:${id}:${labels[i]}`, { title: `${title} on ${name(i)}`, lines });
		return `trend:${id}:${labels[i]}`;
	};
	const pullKey = (p: { repository: string; number: number }) => `${p.repository}#${p.number}`;

	// Throughput: merged PRs a day by size.
	const mergedChart: Chart = {
		title: "Merged PRs a day, by size",
		of: "merged",
		series: SIZE_SERIES,
		stacked: true,
		sampled: false,
		n: merged.length,
		show: count,
		columns: byDay.map((day, i) => {
			const values = SIZE_SERIES.map(() => 0);
			for (const p of day) values[sizeIndex(p.size)] = (values[sizeIndex(p.size)] ?? 0) + 1;
			return {
				day: labels[i] as string,
				values,
				samples: values,
				set: daySet(
					"merged",
					i,
					"Merged",
					day.map((p) => line(p, p.size ?? "unsized")),
				),
			};
		}),
	};

	// Time to ship, from the workflow series, and each PR's cost.
	const phasesBy = new Map<string, Map<string, number>>();
	for (const row of rows<{ repository: string; pull: number; measure: string; value: number }>(points)) {
		const k = pullKey({ repository: row.repository, number: row.pull });
		phasesBy.set(k, (phasesBy.get(k) ?? new Map()).set(row.measure, row.value));
	}
	const costBy = new Map(
		rows<{ repository: string; number: number; cost: number; complete: number }>(costs).map((r) => [pullKey(r), r]),
	);
	const timedOf = (day: Closed[]) =>
		day.flatMap((p) => {
			const phases = phasesBy.get(pullKey(p));
			const total = phases?.get("lead") ?? phases?.get("cycle");
			return phases && total !== undefined ? [{ p, phases, total }] : [];
		});
	// Every phase is averaged over the day's same PRs, a phase a PR lacks counting none, and the time no known phase
	// holds stacks on top as its own, so a column is the day's mean time to ship.
	const shipChart: Chart = {
		title: "Time to ship, mean by phase",
		of: "merged with a time to ship",
		series: [
			...PHASES.map((phase, i) => ({ label: PHASE_LABELS[phase], ...(SERIES[i] as Ink) })),
			{ label: "Unknown phase", ...OTHER },
		],
		stacked: true,
		sampled: true,
		n: byDay.reduce((sum, day) => sum + timedOf(day).length, 0),
		show: duration,
		columns: byDay.map((day, i) => {
			const timed = timedOf(day);
			const mean = (of: (t: (typeof timed)[number]) => number) =>
				timed.length === 0 ? null : timed.reduce((sum, t) => sum + of(t), 0) / timed.length;
			const known = (t: (typeof timed)[number]) => PHASES.reduce((sum, phase) => sum + (t.phases.get(phase) ?? 0), 0);
			return {
				day: labels[i] as string,
				values: [
					...PHASES.map((phase) => mean((t) => t.phases.get(phase) ?? 0)),
					mean((t) => Math.max(0, t.total - known(t))),
				],
				samples: [...PHASES, "unknown"].map(() => timed.length),
				set: daySet(
					"ship",
					i,
					"Time to ship of the PRs merged",
					timed.sort((a, b) => b.total - a.total).map(({ p, total }) => line(p, duration(total), total)),
				),
			};
		}),
	};

	// Agents: sessions and spend a day by the chosen split, and the part no PR claims.
	const agentRows = rows<{ i: number; key: string; claimed: number; cost: number; complete: number }>(agents);
	const countRows = rows<{ i: number; key: string; claimed: number; sessions: number }>(sessionCounts);
	const totals = new Map<string, number>();
	for (const row of agentRows) totals.set(row.key, (totals.get(row.key) ?? 0) + row.cost);
	// A key only sessions have, as `mixed`, spends nothing of its own.
	for (const row of countRows) if (!totals.has(row.key)) totals.set(row.key, 0);
	const order =
		view.agents === "role"
			? [...ROLES, ...[...totals.keys()].filter((k) => !ROLES.includes(k)).sort()]
			: view.agents === "harness"
				? [...HARNESSES, ...[...totals.keys()].filter((k) => !HARNESSES.includes(k)).sort()]
				: [...totals.keys()].sort((a, b) => (totals.get(b) ?? 0) - (totals.get(a) ?? 0) || a.localeCompare(b));
	// Eight series at most: those past the seventh fold into the rest.
	const shown = order.filter((k) => totals.has(k));
	const kept = shown.length <= SERIES.length ? shown : shown.slice(0, SERIES.length - 1);
	// A role or harness keeps its place's color whatever else ran; a model's follows its spend.
	const agentSeries: Series[] = [
		...kept.map((k) => ({ label: k, ...(SERIES[order.indexOf(k)] ?? OTHER) })),
		...(kept.length < shown.length ? [{ label: "Other", ...OTHER }] : []),
	];
	const seriesOf = (k: string) => {
		const i = kept.indexOf(k);
		return i < 0 ? kept.length : i;
	};
	const spendRows = rows<SpendRow>(spend);
	/** Each PR's spend or sessions on day `i`, or over the span, and the rest no PR claims. */
	const claimedLines = (i: number | null, measure: "cost" | "sessions") => {
		const lines: Line[] = [];
		// A session on several PRs is a share of one on each, so a day's rows sum to its column.
		const show = (n: number, complete: boolean) =>
			measure === "cost"
				? price(n, complete)
				: Number.isInteger(n)
					? `${n} session${n === 1 ? "" : "s"}`
					: `≈${n.toFixed(2)} sessions`;
		const byPull = new Map<string, SpendRow & { amount: number }>();
		for (const row of spendRows)
			if (i === null || row.i === i) {
				const k = pullKey(row);
				const had = byPull.get(k);
				if (had) {
					had.amount += row[measure];
					had.complete = Math.min(had.complete, row.complete);
				} else byPull.set(k, { ...row, amount: row[measure] });
			}
		const closedOf = new Map(pulls.map((p) => [pullKey(p), p]));
		for (const row of [...byPull.values()].sort((a, b) => b.amount - a.amount)) {
			const pull = closedOf.get(pullKey(row)) ?? null;
			lines.push({
				repository: row.repository,
				number: row.number,
				title: `${row.repository}#${row.number}${pull ? ` ${pull.title}` : ""}`,
				url: pull?.url ?? `https://github.com/${row.repository}/pull/${row.number}`,
				value: show(row.amount, row.complete !== 0),
				amount: row.amount,
				pull,
				broke: null,
			});
		}
		const day = <T extends { i: number; claimed: number }>(r: T) => i === null || r.i === i;
		// A session belongs to each of its PRs, so the rest is the sessions with none, and only theirs makes it a lower
		// bound. Summed from those sessions rather than left over from the PRs' shares, which carry rounding error.
		const unlinked = agentRows.filter((r) => day(r) && r.claimed === 0);
		const complete = unlinked.every((r) => r.complete !== 0);
		const rest =
			measure === "cost"
				? unlinked.reduce((s, r) => s + r.cost, 0)
				: countRows.filter((r) => day(r) && r.claimed === 0).reduce((s, r) => s + r.sessions, 0);
		if (rest > 0 || (measure === "cost" && !complete))
			lines.push({
				repository: null,
				number: null,
				title: "Not tied to a PR",
				url: null,
				value: show(rest, complete),
				amount: rest,
				pull: null,
				broke: null,
			});
		return lines;
	};
	const sessionsIn = countRows.reduce((s, r) => s + r.sessions, 0);
	const agentChart = (measure: "cost" | "sessions"): Chart => ({
		title: measure === "cost" ? `Agent spend a day, by ${view.agents}` : `Agent sessions a day, by ${view.agents}`,
		of: measure === "cost" ? "spent" : "sessions",
		series: agentSeries,
		stacked: true,
		sampled: false,
		n: sessionsIn,
		show: measure === "cost" ? usd : count,
		columns: labels.map((day, i) => {
			const values = agentSeries.map(() => 0);
			const lower = agentSeries.map(() => false);
			for (const row of measure === "cost" ? agentRows : countRows)
				if (row.i === i) {
					const s = seriesOf(row.key);
					values[s] = (values[s] ?? 0) + ("cost" in row ? row.cost : row.sessions);
					if ("complete" in row && row.complete === 0) lower[s] = true;
				}
			const ran = countRows.some((r) => r.i === i);
			const lines = ran ? claimedLines(i, measure) : [];
			const id = measure === "cost" ? "agents" : "sessions";
			const title = measure === "cost" ? "Agent spend by PR" : "Agent sessions by PR";
			return { day, values, samples: values, set: daySet(id, i, title, lines), lower };
		}),
	});
	sets.set(UNCLAIMED, { title: `Agent spend by PR over ${days} days`, lines: claimedLines(null, "cost") });
	const unclaimed = {
		cost: agentRows.filter((r) => r.claimed === 0).reduce((s, r) => s + r.cost, 0),
		total: agentRows.reduce((s, r) => s + r.cost, 0),
		sessions: countRows.filter((r) => r.claimed === 0).reduce((s, r) => s + r.sessions, 0),
		all: sessionsIn,
		complete: agentRows.every((r) => r.complete !== 0),
		unclaimedComplete: agentRows.every((r) => r.claimed !== 0 || r.complete !== 0),
	};

	// Efficiency: cost and review rounds per merged PR by size, and the culprit rate.
	const perSize = (
		id: string,
		title: string,
		set: string,
		show: (n: number) => string,
		value: (p: Closed) => number | null,
		/** Whether a PR's value is a lower bound. */
		lower: (p: Closed) => boolean = () => false,
	): Chart => {
		const valuedOf = (day: Closed[]) =>
			day.flatMap((p) => {
				const v = value(p);
				return v === null ? [] : [{ p, v }];
			});
		return {
			title,
			of: "merged",
			series: SIZE_SERIES,
			stacked: false,
			sampled: true,
			n: byDay.reduce((sum, day) => sum + valuedOf(day).length, 0),
			show,
			columns: byDay.map((day, i) => {
				const valued = valuedOf(day);
				const values: (number | null)[] = SIZE_SERIES.map(() => null);
				const samples = SIZE_SERIES.map(() => 0);
				const lowers = SIZE_SERIES.map(() => false);
				for (const { p, v } of valued) {
					const s = sizeIndex(p.size);
					values[s] = (values[s] ?? 0) + v;
					samples[s] = (samples[s] ?? 0) + 1;
					if (lower(p)) lowers[s] = true;
				}
				return {
					day: labels[i] as string,
					values: values.map((v, s) => (v === null ? null : v / (samples[s] as number))),
					samples,
					set: daySet(
						id,
						i,
						set,
						valued.sort((a, b) => b.v - a.v).map(({ p, v }) => line(p, `${lower(p) ? "at least " : ""}${show(v)}`, v)),
					),
					lower: lowers,
				};
			}),
		};
	};
	// Its sessions' cost and its share of the PRs that later fixed it.
	const costChart = perSize(
		"cost",
		"Cost per merged PR, by size",
		"Cost of the PRs merged",
		usd,
		(p) => costBy.get(pullKey(p))?.cost ?? null,
		(p) => costBy.get(pullKey(p))?.complete === 0,
	);
	// Its gating reviewers ran their rounds side by side, so its rounds are the most any of them ran.
	const roundsChart = perSize(
		"rounds",
		"Review rounds per merged PR, by size",
		"Review rounds of the PRs merged",
		count,
		(p) => {
			const rounds = (p.tallies ?? [])
				.filter((r) => !r.shadow && r.rounds !== undefined)
				.map((r) => r.rounds as number);
			return rounds.length === 0 ? null : Math.max(...rounds);
		},
	);
	const culpritsChart: Chart = {
		title: "Later-culprit rate of merged PRs",
		of: "merged",
		series: [{ label: "Culprits", ...(SERIES[7] as Ink) }],
		stacked: true,
		sampled: true,
		n: merged.length,
		show: percent,
		columns: byDay.map((day, i) => {
			const culprits = day.filter((p) => p.culprit);
			return {
				day: labels[i] as string,
				values: [day.length === 0 ? null : culprits.length / day.length],
				samples: [day.length],
				set: daySet(
					"culprits",
					i,
					"Culprits merged",
					culprits.map((p) => line(p, "culprit")),
				),
			};
		}),
	};

	// Milestones: each one's open quests a day, today's live, and its projection.
	// A row of no quests, its state empty, says only that its milestone was in the tree that day.
	type Count = { repository: string; milestone: string; state: State | ""; size: string; quests: number };
	const counted = new Map<string, Map<string, Count[]>>();
	const add = (dayKey: string, c: Count) => {
		const k = JSON.stringify([c.repository, c.milestone]);
		const m = counted.get(k) ?? new Map<string, Count[]>();
		counted.set(k, m);
		const cs = m.get(dayKey);
		if (cs === undefined) m.set(dayKey, [c]);
		else cs.push(c);
	};
	for (const row of rows<Count & { day: string }>(snapshots)) add(row.day, row);
	const today = dayOf(now);
	// A milestone with no open quests is finished once its README has no `## Required`, as Quest decides; a future
	// `## Scheduled` or a claim on the README doesn't change that. Its `requires` also lists its children, such as the
	// root's milestones, which its `## Required` can never name, as `quest check` refuses one it holds.
	const requiredMilestones = new Set<string>();
	for (const row of rows<{
		repository: string;
		path: string;
		kind: string;
		size: string;
		state: State;
		requires: string;
	}>(live)) {
		const milestone = milestoneOf(row.path);
		if (row.kind === "quest")
			add(today, { repository: row.repository, milestone, state: row.state, size: row.size, quests: 1 });
		else if (isMilestone(row.path) || row.path === "quest/README.md") {
			add(today, { repository: row.repository, milestone, state: "", size: "", quests: 0 });
			if ((JSON.parse(row.requires) as string[]).some((path) => !holds(row.path, path)))
				requiredMilestones.add(JSON.stringify([row.repository, milestone]));
		}
	}
	const splitSeries: Series[] =
		view.quests === "state" ? STATES.map((s, i) => ({ label: STATE_LABELS[s], ...(SERIES[i] as Ink) })) : SIZE_SERIES;
	const splitOf = (c: Count) =>
		view.quests === "state" ? STATES.indexOf(c.state as State) : sizeIndex(c.size === "" ? null : c.size);
	const milestones: Milestone[] = [...counted.entries()]
		.map(([k, byDayKey]) => {
			const [repository, milestone] = JSON.parse(k) as [string, string];
			const columns = labels.map((day) => {
				const values = splitSeries.map(() => 0);
				for (const c of byDayKey.get(day) ?? [])
					if (c.quests > 0) values[splitOf(c)] = (values[splitOf(c)] ?? 0) + c.quests;
				return { day, values: byDayKey.has(day) ? values : values.map(() => null), samples: values, set: null };
			});
			const sum = (cs: Count[]) => cs.reduce((s, c) => s + c.quests, 0);
			const fit = [...byDayKey.entries()].map(([day, cs]) => ({
				at: day === today ? now : Date.parse(day),
				open: sum(cs),
			}));
			const now_ = byDayKey.get(today) ?? [];
			return {
				repository,
				milestone,
				chart: {
					title: `${repository} ${milestone || "quest/"}`,
					of: "open",
					series: splitSeries,
					columns,
					show: count,
					stacked: true,
					sampled: false,
					n: sum(now_),
				},
				open: labels.map((day) => {
					const cs = byDayKey.get(day);
					return cs === undefined ? null : sum(cs);
				}),
				states: STATES.map((state) => ({ state, count: sum(now_.filter((c) => c.state === state)) })),
				projection: project(fit, now),
				required: requiredMilestones.has(k),
			};
		})
		// A milestone with nothing open in the span, as an empty `quest/` root, is left out, unless its README still has
		// a `## Required`, which holds it open.
		.filter((m) => m.required || m.open.some((n) => n !== null && n > 0))
		// By repository, then milestone, the quests outside any milestone last.
		.sort(
			(a, b) =>
				a.repository.localeCompare(b.repository) ||
				Number(a.milestone === "") - Number(b.milestone === "") ||
				a.milestone.localeCompare(b.milestone, "en", { numeric: true }),
		);

	const hosts = hostRows.results.map(
		(h): HostCoverage => ({
			host: h.host,
			login: h.login,
			sessions: h.sessions,
			cost: h.cost,
			complete: h.complete !== 0,
			unclaimed: h.unclaimed,
			noEffort: h.no_effort,
			unrouted: h.unrouted,
			beat: h.beat,
			quiet: h.token && h.beat !== null && now - h.beat > QUIET,
			missing: h.missing,
		}),
	);

	return {
		days,
		view,
		narrowed: scope.repository !== null,
		hosts,
		merged: mergedChart,
		ship: shipChart,
		spend: agentChart("cost"),
		sessions: agentChart("sessions"),
		unclaimed,
		cost: costChart,
		rounds: roundsChart,
		culprits: culpritsChart,
		milestones,
		sets,
		repositories: repos.map((r) => r.id),
	};
}

// The charts' drawing, in viewBox units: a fixed size that scales to its column, so text stays legible on a phone.
const W = 440;
const H = 150;
const LEFT = 48;
const TOP = 8;
const BOTTOM = 18;

/** A round number at least `n`, so the axis reads 0, half, and it. */
function nice(n: number): number {
	if (!(n > 0)) return 1;
	const step = 10 ** Math.floor(Math.log10(n));
	return ([1, 2, 2.5, 5, 10].find((m) => m * step >= n) ?? 10) * step;
}

const shortDay = (day: string) =>
	new Date(Date.parse(day)).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/** A column's value as said, its series' `i` or null for its total, `at least` before a lower bound. */
const say = (chart: Chart, c: Column, i: number | null, n: number) =>
	`${(i === null ? c.lower?.some(Boolean) : c.lower?.[i]) ? "at least " : ""}${chart.show(n)}`;

/** A column's hover text: its day, each series with its sample, and what tapping it opens. */
function tip(chart: Chart, c: Column): string {
	const parts = chart.series.flatMap((s, i) => {
		const v = c.values[i];
		// A mean or rate of zero is measured, so it shows; a count of zero is nothing to say, unless it is a lower bound.
		if (v === null || v === undefined || (!chart.sampled && v === 0 && !c.lower?.[i])) return [];
		const n = c.samples[i] ?? 0;
		return [`${s.label}: ${say(chart, c, i, v)}${chart.sampled ? ` (n=${n})` : ""}`];
	});
	// A day with no value at all was never measured, as a milestone's before its log began; a count of none was.
	const measured = c.values.some((v) => v !== null && v !== undefined);
	const total = c.values.reduce<number>((sum, v) => sum + (v ?? 0), 0);
	const head = !measured ? ["no sample"] : !chart.sampled ? [`${say(chart, c, null, total)} ${chart.of}`] : [];
	return [shortDay(c.day), ...head, ...parts].join("\n");
}

/** Where a column's PRs open. */
const pullsHref = (at: At, set: string) =>
	`/factory/pulls?${new URLSearchParams({ ...scopeQuery(at), until: String(at.until), set })}`;

/** One chart as SVG: stacked columns or a line a series, a column a day, each hovering its numbers and opening its PRs. */
function Plot(props: { chart: Chart; at: At; height?: number }) {
	const { chart } = props;
	const h = props.height ?? H;
	const n = chart.columns.length;
	const totals = chart.columns.map((c) =>
		chart.stacked ? c.values.reduce<number>((s, v) => s + (v ?? 0), 0) : Math.max(0, ...c.values.map((v) => v ?? 0)),
	);
	const max = nice(Math.max(0, ...totals));
	const plotH = h - TOP - BOTTOM;
	const width = (W - LEFT) / n;
	const y = (v: number) => TOP + plotH - (v / max) * plotH;
	const x = (i: number) => LEFT + i * width;
	// One decimal at most, the shortest that still draws crisply.
	const fixed = (v: number) => String(Math.round(v * 10) / 10);
	const bar = Math.max(1, width * 0.72);
	// Each series is one path, a rectangle or a run of points a day, so a chart's size grows with its days alone.
	const paths = chart.series.map((s, si) => {
		if (chart.stacked) {
			const d = chart.columns
				.map((c, i) => {
					const v = c.values[si];
					if (v === null || v === undefined || v <= 0) return "";
					const below = c.values.slice(0, si).reduce<number>((sum, u) => sum + Math.max(0, u ?? 0), 0);
					const height = (v / max) * plotH;
					return `M${fixed(x(i) + (width - bar) / 2)} ${fixed(y(below) - height)}h${fixed(bar)}v${fixed(height)}h-${fixed(bar)}z`;
				})
				.join("");
			return d === "" ? null : <path d={d} class={`${s.fill} stroke-surface`} />;
		}
		// A line through each run of days with a value, and a dot for a day alone between days without one.
		const at = (i: number) => {
			const v = chart.columns[i]?.values[si];
			return v === null || v === undefined ? null : `${fixed(x(i) + width / 2)} ${fixed(y(v))}`;
		};
		let line = "";
		let dots = "";
		chart.columns.forEach((_, i) => {
			const here = at(i);
			if (here === null) return;
			const before = i > 0 && at(i - 1) !== null;
			const after = i + 1 < chart.columns.length && at(i + 1) !== null;
			if (!before && !after) dots += `M${here}h0`;
			else line += `${before ? "L" : "M"}${here}`;
		});
		return (
			<>
				{line !== "" && <path d={line} fill="none" stroke-width="2" stroke-linejoin="round" class={s.stroke} />}
				{dots !== "" && <path d={dots} stroke-width="6" stroke-linecap="round" class={s.stroke} />}
			</>
		);
	});
	return (
		<svg viewBox={`0 0 ${W} ${h}`} class="block h-auto w-full" role="img" aria-label={chart.title}>
			<g class="fill-muted text-[10px]">
				{/* With nothing to draw, only the baseline: a scale of nothing says nothing. */}
				{(totals.some((t) => t > 0) ? [0, max / 2, max] : [0]).map((t) => (
					<>
						<path d={`M${LEFT} ${fixed(y(t))}H${W}`} class={t === 0 ? "stroke-line-strong" : "stroke-line"} />
						<text x={LEFT - 4} y={fixed(y(t) + 3.5)} text-anchor="end">
							{chart.show(t)}
						</text>
					</>
				))}
				{/* The last day's label ends at the chart's edge, so it is never cut off. */}
				{[0, Math.floor((n - 1) / 2), n - 1].map((i, k) => (
					<text x={k === 2 ? W : fixed(x(i) + width / 2)} y={h - 4} text-anchor={k === 2 ? "end" : "middle"}>
						{shortDay(chart.columns[i]?.day ?? "")}
					</text>
				))}
			</g>
			{paths}
			<g class="fill-fg">
				{chart.columns.map((c, i) => {
					const hit = (
						<path
							d={`M${fixed(x(i))} ${TOP}h${fixed(width)}v${plotH}h-${fixed(width)}z`}
							class="opacity-0 hover:opacity-10"
						>
							<title>{tip(chart, c)}</title>
						</path>
					);
					return c.set === null ? hit : <a href={pullsHref(props.at, c.set)}>{hit}</a>;
				})}
			</g>
		</svg>
	);
}

const DOT = "inline-block size-2.5 shrink-0 rounded-full";

/** A chart's legend, a swatch and a label each; none for a single series, which its title names. */
function Legend(props: { series: Series[] }) {
	if (props.series.length < 2) return null;
	return (
		<ul class="my-1 flex list-none flex-wrap gap-x-3 gap-y-0.5 ps-0 text-xs text-muted">
			{props.series.map((s) => (
				<li class="my-0 inline-flex items-center gap-1">
					<svg viewBox="0 0 10 10" class={DOT} aria-hidden="true">
						<circle cx="5" cy="5" r="5" class={s.fill} />
					</svg>
					{s.label}
				</li>
			))}
		</ul>
	);
}

/** A chart's numbers as a table, folded away, for a reader who can't tell its colors apart or wants exact values. */
function Numbers(props: { chart: Chart; at: At }) {
	const { chart } = props;
	const shown = chart.series.map((_, i) =>
		chart.columns.some((c) => {
			const v = c.values[i];
			return v !== null && v !== undefined && (chart.sampled || v !== 0 || c.lower?.[i] === true);
		}),
	);
	return (
		<details class="text-sm">
			<summary class="cursor-pointer text-xs text-muted">Table</summary>
			<Table>
				<thead>
					<tr>
						<th>Day</th>
						{chart.series.map((s, i) => shown[i] && <th>{s.label}</th>)}
						{!chart.sampled && <th>Total</th>}
					</tr>
				</thead>
				<tbody class="tabular-nums">
					{chart.columns
						.filter((c) => c.values.some((v) => v !== null && v !== undefined))
						.map((c) => (
							<tr>
								<td class="whitespace-nowrap">
									{c.set === null ? shortDay(c.day) : <a href={pullsHref(props.at, c.set)}>{shortDay(c.day)}</a>}
								</td>
								{chart.series.map((_, i) => {
									if (!shown[i]) return null;
									const v = c.values[i];
									return (
										<td>
											{v === null || v === undefined ? "–" : say(chart, c, i, v)}
											{chart.sampled && v !== null && v !== undefined && ` n=${c.samples[i]}`}
										</td>
									);
								})}
								{!chart.sampled && (
									<td>
										{say(
											chart,
											c,
											null,
											c.values.reduce<number>((sum, v) => sum + (v ?? 0), 0),
										)}
									</td>
								)}
							</tr>
						))}
				</tbody>
			</Table>
		</details>
	);
}

/** One chart with its title, sample, legend, and table. */
function Figure(props: { chart: Chart; at: At }) {
	const { chart } = props;
	return (
		<figure class="m-0 min-w-0">
			<figcaption class="text-sm font-medium">
				{chart.title}{" "}
				<span class="font-normal text-muted">
					n={chart.n} {chart.of}
				</span>
			</figcaption>
			<Plot chart={chart} at={props.at} />
			{chart.n === 0 && <p class="my-0 text-xs text-muted">Nothing recorded in the span.</p>}
			<Legend series={chart.series} />
			<Numbers chart={chart} at={props.at} />
		</figure>
	);
}

/** A line through a milestone's open quests a day, scaled to its own largest. */
function Sparkline(props: { values: (number | null)[]; label: string }) {
	const [w, h] = [120, 24];
	const max = Math.max(1, ...props.values.map((v) => v ?? 0));
	const n = props.values.length;
	// A day before the log began has no count, so the line starts at the first that has one; a lone day is a dot.
	const d = props.values
		.map((v, i) => {
			if (v === null) return "";
			const at = `${((i / Math.max(1, n - 1)) * w).toFixed(1)} ${(h - 3 - (v / max) * (h - 6)).toFixed(1)}`;
			return `${props.values[i - 1] == null ? "M" : "L"}${at}${props.values[i + 1] == null ? "h0" : ""}`;
		})
		.join("");
	return (
		<svg viewBox={`0 0 ${w} ${h}`} width={w} height={h} class="max-w-full" role="img" aria-label={props.label}>
			<path d={d} fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="stroke-series-1" />
		</svg>
	);
}

/** When a milestone finishes at its rate, or why that can't be said, with the sample behind it. */
function Finish(props: { m: Milestone }) {
	const p = props.m.projection;
	if (props.m.open.at(-1) === 0)
		return props.m.required ? (
			<span class="text-warning-ink">nothing open, its README still has a Required</span>
		) : (
			<span class="text-success-ink">finished</span>
		);
	if (p === null) return <span class="text-muted">too few days to project</span>;
	const rate = `${Math.abs(p.perDay).toFixed(1)} a day over ${p.days} day${p.days === 1 ? "" : "s"}`;
	if (p.done === null)
		return <span class="text-warning-ink">not shrinking ({p.perDay === 0 ? "flat" : `+${rate}`})</span>;
	return (
		<span>
			{new Date(p.done).toLocaleDateString("en-US", {
				month: "short",
				day: "numeric",
				year: "numeric",
				timeZone: "UTC",
			})}{" "}
			<span class="text-xs text-muted">at −{rate}</span>
		</span>
	);
}

/** A part of a host's spend, as its share. */
function Share(props: { part: number; of: number }) {
	const { part, of } = props;
	return <td class="tabular-nums">{of > 0 ? percent(part / of) : "—"}</td>;
}

/**
 * Each host's spend and what its records leave unknown: no PR, no effort, no routing decision. A host whose heartbeat
 * went quiet, or named sessions no record matches, is flagged, since a host that stops sending sends no spend either.
 */
function HostTable(props: { hosts: HostCoverage[]; now: number }) {
	const { hosts, now } = props;
	if (hosts.length === 0) return null;
	return (
		<Table>
			<thead>
				<tr>
					<th>Host</th>
					<th>Spend</th>
					<th>No PR</th>
					<th>No effort</th>
					<th>Not routed</th>
					<th>Heartbeat</th>
				</tr>
			</thead>
			<tbody>
				{hosts.map((h) => (
					<tr>
						<td>
							{h.host ?? <span class="text-muted">Not recorded</span>} <span class="text-xs text-muted">{h.login}</span>
						</td>
						<td class="tabular-nums">
							{price(h.cost, h.complete)} <span class="text-xs text-muted">{h.sessions} sessions</span>
						</td>
						<Share part={h.unclaimed} of={h.cost} />
						<Share part={h.noEffort} of={h.cost} />
						<Share part={h.unrouted} of={h.cost} />
						<td>
							{h.beat === null ? (
								<span class="text-muted">Never sent</span>
							) : (
								<span class="tabular-nums">{duration(Math.max(0, now - h.beat))} ago</span>
							)}{" "}
							{h.quiet && <Badge tone="danger">Quiet</Badge>}{" "}
							{h.missing > 0 && (
								<Badge
									tone="danger"
									title="Sessions its heartbeats named at least 20 minutes ago that still have no record"
								>
									{`${h.missing} not received`}
								</Badge>
							)}
						</td>
					</tr>
				))}
			</tbody>
		</Table>
	);
}

/** Where the page's split pills point: the page with the split changed, kept in its span and repository. */
function viewHref(at: At, view: View, anchor: string): string {
	const query = new URLSearchParams(scopeQuery(at));
	if (view.agents !== DEFAULT_VIEW.agents) query.set("agents", view.agents);
	if (view.quests !== DEFAULT_VIEW.quests) query.set("quests", view.quests);
	return `/factory?${query}#${anchor}`;
}

/** The trends section: throughput and lead time, agents, efficiency, then each milestone. */
export function TrendsSection(props: { trends: Trends; at: At }) {
	const { trends: t, at } = props;
	const share = t.unclaimed.total === 0 ? null : t.unclaimed.cost / t.unclaimed.total;
	return (
		<section id="trends">
			<h3>Trends</h3>
			<p class="meta">
				A column a UTC day, from this time {t.days} days ago through today
				{at.days < t.days ? `, as a ${at.days}-day span is too short to trend` : ""}. Hover a column for its numbers and
				samples; tap it for the PRs behind it.
			</p>

			<h4>Throughput and time to ship</h4>
			<div class="grid gap-6 lg:grid-cols-2">
				<Figure chart={t.merged} at={at} />
				<Figure chart={t.ship} at={at} />
			</div>

			<h4 id="trends-agents">Agents</h4>
			<Pills
				label="Split agents by"
				pills={AGENT_SPLITS.map((split) => ({
					href: viewHref(at, { ...t.view, agents: split }, "trends-agents"),
					label: split,
					current: split === t.view.agents,
				}))}
			/>
			<div class="grid gap-6 lg:grid-cols-2">
				<Figure chart={t.spend} at={at} />
				<Figure chart={t.sessions} at={at} />
			</div>
			<p class="text-sm">
				No PR claims{" "}
				<a href={pullsHref(at, UNCLAIMED)}>
					{price(t.unclaimed.cost, t.unclaimed.unclaimedComplete)} of {price(t.unclaimed.total, t.unclaimed.complete)}
				</a>
				{share !== null && ` (${percent(share)}${t.unclaimed.complete ? "" : " of recorded spend"})`}, in{" "}
				{t.unclaimed.sessions} of {t.unclaimed.all} session
				{t.unclaimed.all === 1 ? "" : "s"}.
			</p>
			<HostTable hosts={t.hosts} now={at.until} />

			<h4>Efficiency</h4>
			<div class="grid gap-6 lg:grid-cols-2">
				<Figure chart={t.cost} at={at} />
				<Figure chart={t.rounds} at={at} />
				<Figure chart={t.culprits} at={at} />
			</div>

			<h4 id="trends-milestones">Milestones</h4>
			{/* Only one repository's milestones are drawn whole, so only there does a split change anything. */}
			{t.narrowed && (
				<Pills
					label="Split quests by"
					pills={QUEST_SPLITS.map((split) => ({
						href: viewHref(at, { ...t.view, quests: split }, "trends-milestones"),
						label: split,
						current: split === t.view.quests,
					}))}
				/>
			)}
			{t.milestones.length === 0 ? (
				<p class="text-muted">No open quests in the span.</p>
			) : t.narrowed ? (
				<div class="grid gap-6 lg:grid-cols-2">
					{t.milestones.map((m) => (
						<MilestoneFigure m={m} at={at} />
					))}
				</div>
			) : (
				<Table>
					<thead>
						<tr>
							<th>Milestone</th>
							<th>Open</th>
							<th>Over the span</th>
							<th>Projected to finish</th>
						</tr>
					</thead>
					<tbody>
						{t.milestones.map((m) => (
							<tr>
								<td class="min-w-32 wrap-anywhere">
									{/* The sparkline only sketches the days; the repository's own view charts and tables them. */}
									<a href={viewHref({ ...at, repository: m.repository }, t.view, "trends-milestones")}>
										{m.repository} <b>{m.milestone || "quest/"}</b>
									</a>
								</td>
								<td>
									<States m={m} />
								</td>
								<td>
									<Sparkline values={m.open} label={`${m.repository} ${m.milestone} open quests a day`} />
								</td>
								<td>
									<Finish m={m} />
								</td>
							</tr>
						))}
					</tbody>
				</Table>
			)}
		</section>
	);
}

/** Today's open quests of a milestone by state, each opening the repository's list of that state. */
function States(props: { m: Milestone }) {
	const { m } = props;
	// A milestone gone from today's tree, its history still in the span, has no count today rather than none open.
	if (m.open.at(-1) === null) return <span class="text-sm text-muted">not in today's tree</span>;
	const total = m.states.reduce((s, x) => s + x.count, 0);
	return (
		<span class="text-sm">
			<b class="tabular-nums">{total}</b>
			{m.states
				.filter((s) => s.count > 0)
				.map((s) => (
					<>
						{" · "}
						<a href={listHref({ kind: "quest", state: s.state, milestone: m.milestone }, m.repository)}>
							{s.count} {s.state}
						</a>
					</>
				))}
		</span>
	);
}

/** One milestone drawn whole: its open quests a day split as chosen, today's by state, and its projection. */
function MilestoneFigure(props: { m: Milestone; at: At }) {
	const { m } = props;
	return (
		<figure class="m-0 min-w-0">
			<figcaption class="text-sm font-medium">
				{m.milestone || "quest/"} <span class="font-normal text-muted">projected to finish </span>
				<Finish m={m} />
			</figcaption>
			<Plot chart={m.chart} at={props.at} height={110} />
			<Legend series={m.chart.series} />
			<div>
				<States m={m} />
			</div>
			<Numbers chart={m.chart} at={props.at} />
		</figure>
	);
}
