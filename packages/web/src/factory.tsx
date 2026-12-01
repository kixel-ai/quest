import { BUILT_IN_LOW, type LowPath, lowCovering, TIERS } from "@kixel-ai/quest-core/core";
import type { Child } from "hono/jsx";
import { Access } from "./access";
import * as coverage from "./coverage";
import * as fanout from "./fanout";
import { GITHUB } from "./github";
import { type Glance, RECENT } from "./metrics";
import * as online from "./online";
import {
	type Breakage,
	breakages,
	type Closed,
	type ClosedRead,
	CULPRIT,
	CULPRITS,
	closedOnce,
	closedWithin,
	type Rollup,
	rollups,
	type Totals,
	type Writer,
} from "./records";
import { covering, type Rules, returning } from "./risk";
import { type GivenUp, gaveUp } from "./runs";
import { WAIT_KINDS } from "./schema";
import { itemPath } from "./slugs";
import * as timing from "./timing";
import type { Trends } from "./trends";
import {
	Badge,
	Bar,
	type Better,
	Callout,
	Card,
	Delta,
	Menu,
	Pager,
	Pills,
	RiskBadge,
	riskTone,
	SIZES,
	type Size,
	SizeBadge,
	sizeTone,
	Table,
	Tile,
	Tiles,
	type Tone,
} from "./ui/kit";
import { Markdown, source } from "./ui/markdown";
import { LocalReviewers } from "./ui/merge-card";
import type { Ctx } from "./ui/page";
import { VISIBLE } from "./visible";

// The factory page: how the work that finished went, read from the record store and the index alone. Each number is
// a sum over PRs, and opens them. Axes stay separate, and nothing here judges a number: a low path is flagged
// when its culprit rate rose against the period before, and only a person moves it.

/** The spans the page compares, in days. */
export const SPANS = [1, 7, 30] as const;
export type Span = (typeof SPANS)[number];

/** Parses the page's span, the week by default; null for one it does not offer. */
export function parseSpan(days: string | undefined): Span | null {
	if (days === undefined) return 7;
	const n = Number(days);
	return SPANS.includes(n as Span) ? (n as Span) : null;
}

/** What a report covers: a span, and one repository or every one the person can read. */
export interface Scope {
	days: Span;
	repository: { id: number; name: string } | null;
}

/** A span of time, epoch ms, `until` exclusive. */
interface Period {
	since: number;
	until: number;
}

/** One PR behind a number, or the part of a total no PR holds. */
export interface Line {
	repository: string | null;
	number: number | null;
	title: string;
	url: string | null;
	/** Its value on the number's axis, as shown, and as a number: a part of the number's sum, or 1 of a count. */
	value: string;
	amount: number;
	/** The PR as the index recorded it closing; null for one still open, or the part no PR holds. */
	pull: Closed | null;
	/** The breakage it lists, with the low paths covering its culprit, for a line of breakages; else null. */
	broke: { b: Breakage; low: string | null } | null;
}

/** The PRs behind one number, which its link opens. */
export interface PullSet {
	title: string;
	lines: Line[];
}

/** A number on the page and the set of PRs behind it. */
interface Count {
	value: string;
	/** What it shows: the sum of its lines' amounts, or how many lines it has. */
	amount: number;
	set: string;
}

/** One axis of cost, in both periods. */
interface AxisRow {
	id: string;
	label: string;
	now: Count;
	before: Count;
	/** Whether both periods' totals are exact, so their change means something; a price can be a lower bound. */
	exact: boolean;
	/** Whether the index read the period before whole, so it compares at all. */
	history: boolean;
}

/** A guardrail's cost beside what it caught and what still broke, over the PRs it checked. */
interface GuardrailRow {
	label: string;
	pulls: Count;
	cost: Count;
	caught: Count;
	/** Whether it caught nothing, which the page sets apart. */
	none: boolean;
	culprits: Count;
	/** Its culprit rate the period before. */
	before: string;
	tone: Tone;
}

/** A low path in one repository: how much of the work it covers merged, and how often that broke something. */
export interface LowRow {
	repositoryId: number;
	repository: string;
	pattern: string;
	/** Why a low change there needs no pick, as its risk file, or quest for a built-in one, says. */
	reason: string;
	/** Quest lists it in every repository, so no change to the risk file returns it to a tap. */
	builtIn: boolean;
	merged: Count;
	own: Count;
	culprits: Count;
	rate: string;
	before: string;
	/** Its culprit rate rose against the period before, or it has culprits with nothing merged then. */
	flagged: boolean;
	/** Nothing it covers merged the period before, so a rise is its first culprits rather than a higher rate. */
	first: boolean;
	/** The other low paths that also cover the PRs it counts, which still land them once it is returned to a tap. */
	also: string[];
	/** The line a pull request returning it to a tap says why with. */
	why: string;
	/** The open pull request returning it to a tap, when one is open. */
	returning: string | null;
	/** The risk file blob it was read from, which a return names so a later edit refuses it; null when built in. */
	sha: string | null;
	tone: Tone;
}

/** The id a low path's row has on the page, which a return's redirect and a flag link to. */
export const lowAnchor = (row: { repositoryId: number; pattern: string }) =>
	`low-${row.repositoryId}-${encodeURIComponent(row.pattern)}`;

/** A tier: what merged at it, its cost, and how often it broke something. */
interface TierRow {
	tier: string | null;
	label: string;
	merged: Count;
	cost: Count;
	culprits: Count;
	rate: string;
	before: string;
	tone: Tone;
}

/** How a merged PR landed, as `landed` says it. */
export const LANDINGS = [
	{ id: "low", label: "On its own as low" },
	{ id: "own", label: "Opened by the control plane" },
	{ id: "tap", label: "By a tap" },
	{ id: "outside", label: "By a pick outside the inbox" },
] as const;

/** What merged in the period, by how it splits, each part opening its PRs. */
interface Shipped {
	count: Count;
	before: Count;
	/** The merged PRs a breakage, revert, or red run names the culprit, as a rate of those merged, in both periods. */
	culprits: Count;
	culpritsBefore: Count;
	/** Whether the index read the period before whole: its merges, and everything that names a culprit. */
	history: boolean;
	culpritHistory: boolean;
	sizes: { size: Size | null; count: Count }[];
	landings: { label: string; count: Count }[];
}

/** Everything the page shows, and the PRs behind each number. */
export interface Report {
	days: Span;
	period: Period;
	/** The repository it is narrowed to, or null for every one the person can read. */
	repository: string | null;
	shipped: Shipped;
	cost: AxisRow[];
	/** Advising sessions' price and count, empty when neither period had any. */
	advising: AxisRow[];
	time: AxisRow[];
	/** Each repository's price in the period, most first; only when the report spans every repository. */
	spend: { repository: string; amount: number; value: string }[];
	broke: { rows: Breakage[]; count: Count; before: Count; history: boolean; low: Map<Breakage, string | null> };
	guardrails: GuardrailRow[];
	low: LowRow[];
	/** Each repository whose risk file cannot be read, with why. */
	problems: { repository: string; problems: string[] }[];
	tiers: TierRow[];
	/** Merged low PRs whose paths, or whether they add to plans, the index has not read, so no low path can be judged to cover them. */
	unread: Count;
	sets: Map<string, PullSet>;
}

/** The rules a repository's default branch sets, as the index read them; `sha` is null where it has no risk file. */
interface Listed extends Rules {
	repositoryId: number;
	repository: string;
	sha: string | null;
}

/**
 * The low paths `list` covers a closed PR's `paths` with, or null when it covers them not, as the land gate judges a
 * head: never one that adds to plans, nor one whose paths or plan additions are unread.
 */
const coveringOf = (
	list: Listed | undefined,
	{ paths, plansAdded }: { paths: readonly string[] | null; plansAdded: boolean | null },
): LowPath[] | null => (list === undefined || paths === null || plansAdded !== false ? null : covering(list, paths));

/** Every low path of `list`, the built-in ones first, each pattern once. */
function lowOf(list: Listed): LowPath[] {
	const all = [...BUILT_IN_LOW, ...list.low];
	return all.filter((each, index) => all.findIndex((other) => other.pattern === each.pattern) === index);
}

const usd = (n: number) => `$${n.toFixed(2)}`;
/** A price, as a lower bound when a session it sums reported its cost incomplete. */
const price = (n: number, complete: boolean) => `${complete ? "" : "at least "}${usd(n)}`;
const count = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));

/** A token count, rounded to what a person reads. */
function tokens(n: number): string {
	if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
	if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
	if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
	return String(Math.round(n));
}

/** Milliseconds as the two largest units. */
export function duration(ms: number): string {
	const minutes = Math.round(ms / 60_000);
	if (minutes < 1) return `${Math.round(ms / 1000)}s`;
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 48) return `${hours}h ${minutes % 60}m`;
	return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** A rate with its sample, as `2 of 9 (22%)`; a sample of none has no rate. */
function rate(part: number, of: number): string {
	return of === 0 ? "none merged" : `${part} of ${of} (${Math.round((part / of) * 100)}%)`;
}

/**
 * A culprit rate's tone: gray with no sample, green with no culprit, red when it rose against before or has culprits
 * with no sample before, else amber, as with no history before (null) to compare.
 */
function rateTone(now: Rate, before: Rate | null): Tone {
	if (now.of === 0) return "neutral";
	if (now.part === 0) return "success";
	return rose(now, before) ? "danger" : "warning";
}

/** The key the rollup groups a PR by. */
const keyOf = (pull: { repository: string; number: number }) => `${pull.repository}#${pull.number}`;

/** Which of `LANDINGS` a merged PR landed by. */
function landing(pull: Closed): (typeof LANDINGS)[number]["id"] {
	if (pull.mergedLow !== null) return "low";
	if (pull.own !== null) return "own";
	if (pull.tapped !== null) return "tap";
	return "outside";
}

/** How a merged PR landed: on its own as low, as the control plane's own, by a tap, or by a pick elsewhere. */
export function landed(pull: Closed): string {
	if (pull.mergedLow !== null) return `landed on its own as low under ${pull.mergedLow}`;
	if (pull.own !== null) return `landed on its own: ${pull.own}`;
	if (pull.tapped !== null) return pull.tapped === "" ? "landed by a tap" : `landed by ${pull.tapped}'s tap`;
	return "landed by a pick outside the inbox";
}

/** The local reviewers that gate a PR, without the shadow; null when its record was never read. */
function gating(pull: Closed): string[] | null {
	if (pull.tallies === null) return null;
	return [...new Set(pull.tallies.filter((r) => !r.shadow).map((r) => r.seat))];
}

/** How deep a PR's review went: by its gating local reviewers. */
const DEPTHS = ["online reviewer only", "one local review", "two or more local reviews", "review record unread"];
const UNREAD = "Review record unread";

function depth(pull: Closed): string {
	const seats = gating(pull);
	if (seats === null) return DEPTHS[3] as string;
	return DEPTHS[Math.min(seats.length, 2)] as string;
}

/** The findings a PR's gating local reviewers had fixed before it merged. */
const fixed = (pull: Closed) => (pull.tallies ?? []).filter((r) => !r.shadow).reduce((sum, r) => sum + r.fixed, 0);

/** Each axis of cost, by its value in a group's totals. */
/** An axis: what it sums of a group's totals, how it reads, and the source the index reads it from. */
interface Axis {
	id: string;
	label: string;
	of: (t: Totals) => number;
	show: (n: number) => string;
	source: coverage.Source;
}

/** Each axis of cost. */
const AXES: Axis[] = [
	{ id: "price", label: "Price at API list rates", of: (t) => t.cost, show: usd, source: "posts" },
	{ id: "sessions", label: "Agent sessions", of: (t) => t.sessions, show: count, source: "posts" },
	{ id: "input", label: "Input tokens", of: (t) => t.tokens.input, show: tokens, source: "posts" },
	{ id: "output", label: "Output tokens", of: (t) => t.tokens.output, show: tokens, source: "posts" },
	{ id: "cache-read", label: "Cache read tokens", of: (t) => t.tokens.cacheRead, show: tokens, source: "posts" },
	{ id: "cache-write", label: "Cache write tokens", of: (t) => t.tokens.cacheWrite, show: tokens, source: "posts" },
	{ id: "runner", label: "CI runner time", of: (t) => t.forge?.runnerMs ?? 0, show: duration, source: "runs" },
	{ id: "runs", label: "CI run attempts", of: (t) => t.forge?.runs ?? 0, show: count, source: "runs" },
	{ id: "wall", label: "Session wall time", of: (t) => t.time?.wallMs ?? 0, show: duration, source: "posts" },
];

const WAIT_LABELS: Record<(typeof WAIT_KINDS)[number], string> = {
	"gate-queue": "Waiting for a turn to build",
	"gate-run": "Building and testing",
	pull: "Waiting on CI and reviewers",
	"merge-queue": "Waiting on the merge queue",
	person: "Waiting on a person",
};

/** Where time goes: each timed wait and the time a PR sat picked or queued. */
const TIMES: Axis[] = [
	...WAIT_KINDS.map(
		(kind): Axis => ({
			id: `wait-${kind}`,
			label: WAIT_LABELS[kind],
			of: (t: Totals) => t.time?.waits[kind] ?? 0,
			show: duration,
			source: "posts",
		}),
	),
	{
		id: "queued",
		label: "PRs picked or queued before landing",
		of: (t) => t.forge?.queuedMs ?? 0,
		show: duration,
		source: "pulls",
	},
];

/** What one period's numbers are made of. */
interface Facts {
	period: Period;
	/** Every axis by repository, and by PR, of what happened in the period. */
	repositories: Totals[];
	pulls: Totals[];
	/** Each PR that closed in the period, its whole cost, and its reviewers' cost. */
	closed: Closed[];
	lifetime: Map<string, Totals>;
	reviewing: Map<string, Totals>;
	broke: Breakage[];
	/** Each online reviewer's work on each PR that closed in the period. */
	online: online.Work[];
}

/** The rollups of one period's facts, of one repository when `repository` names its id, in {@link facts}' order. */
function rollupsOf(period: Period, repository: number | null): Rollup[] {
	const only = repository === null ? {} : { repository };
	return [
		{ by: "repository", filter: { ...period, ...only } },
		{ by: "pull", filter: { ...period, ...only } },
		{ by: "pull", filter: { closed: period, ...only } },
		{ by: "pull", filter: { closed: period, role: "reviewing", ...only } },
	];
}

/**
 * One period's facts, of one repository when `repository` names its id, taking its {@link rollupsOf} from `totals`, and
 * its closed PRs and breakages from `closed` and `found`, each read over a span holding the period.
 */
async function facts(
	env: Env,
	person: number,
	period: Period,
	repository: number | null,
	{ closed: read, found, totals }: { closed: ClosedRead; found: Promise<Breakage[]>; totals: Promise<Totals[][]> },
): Promise<Facts> {
	const [[repositories = [], pulls = [], lifetime = [], reviewing = []], closed, broke, work] = await Promise.all([
		totals,
		closedWithin(read, period.since, period.until),
		found.then((all) => all.filter((b) => b.at >= period.since && b.at < period.until)),
		fanout
			.repositories(env, person, Access.read, repository)
			.then((repos) => fanout.each(env, repos, (db) => online.work(db, period.since, period.until)))
			.then((parts) => parts.flat()),
	]);
	const byKey = (totals: Totals[]) => new Map(totals.map((t) => [t.key ?? "", t]));
	return {
		period,
		repositories,
		pulls,
		closed,
		lifetime: byKey(lifetime),
		reviewing: byKey(reviewing),
		broke,
		online: work,
	};
}

/** Every repository the person can read, by name, which the page's filter offers. */
export async function repositories(env: Env, person: number): Promise<string[]> {
	const { results } = await env.DB.prepare(
		`SELECT r.owner || '/' || r.name AS name FROM repositories r WHERE ${VISIBLE}
		ORDER BY r.owner COLLATE NOCASE, r.name COLLATE NOCASE`,
	)
		.bind(person)
		.all<{ name: string }>();
	return results.map((row) => row.name);
}

/** The rules each repository in scope sets, as D1 records them. */
async function rules(env: Env, person: number, repository: number | null): Promise<Listed[]> {
	const { results } = await env.DB.prepare(
		`SELECT r.id, r.owner || '/' || r.name AS repository, r.risk FROM repositories r
		WHERE ${VISIBLE} AND r.risk IS NOT NULL AND (?2 IS NULL OR r.id = ?2)
		ORDER BY r.owner COLLATE NOCASE, r.name COLLATE NOCASE`,
	)
		.bind(person, repository)
		.all<{ id: number; repository: string; risk: string }>();
	return results.map((row) => {
		// A row an older Worker wrote lists no paths until its tree is read again, which the new flag forces.
		const risk = JSON.parse(row.risk) as { sha: string | null } & Partial<Rules>;
		return {
			repositoryId: row.id,
			repository: row.repository,
			sha: risk.sha,
			high: risk.high ?? [],
			low: risk.low ?? [],
			problems: risk.problems ?? [],
		};
	});
}

/** The rules each repository in scope sets, and the open PR returning each low path to a tap. */
async function listed(
	env: Env,
	person: number,
	repository: number | null,
): Promise<{ lists: Listed[]; returning: Map<string, string> }> {
	const lists = await rules(env, person, repository);
	// The pull requests returning a low path, from the index of each repository listed.
	const reads = await Promise.all(
		lists.map((row) =>
			timing.measured(
				async () =>
					(
						await fanout
							.index(env, row.repositoryId)
							.prepare(
								`SELECT o.repository_id, o.kind, p.url FROM own_pulls o
							JOIN pulls p ON p.repository_id = o.repository_id AND p.number = o.number
							WHERE o.kind LIKE 'return % to a tap'`,
							)
							.all<{ repository_id: number; kind: string; url: string }>()
					).results,
			),
		),
	);
	for (const [i, row] of lists.entries()) timing.repository(row.repository, reads[i]?.ms ?? 0);
	const open = reads.map((read) => read.value);
	return { lists, returning: new Map(open.flat().map((row) => [`${row.repository_id} ${row.kind}`, row.url])) };
}

/** Builds the sets the page's numbers open, each under an id the page links to. */
class Sets {
	readonly all = new Map<string, PullSet>();

	/** Whether to keep each set's lines, which only a drill-down opens; a page showing the numbers keeps none. */
	constructor(readonly keep: boolean) {}

	/** Registers `lines` under `id`, and the number that opens them: `amount`, their count unless given, as `show` says it. */
	add(id: string, title: string, lines: Line[], amount = lines.length, show: (n: number) => string = count): Count {
		if (this.keep) this.all.set(id, { title, lines });
		return { value: show(amount), amount, set: id };
	}
}

/** A closed PR as a line, valued at `amount`, shown as `value`. */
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

/** Culprits among merged PRs. */
interface Rate {
	part: number;
	of: number;
}

/**
 * Whether a culprit rate rose against the period before: some culprits now, at a higher rate than then or with none
 * merged then; never against a period with no history (null).
 */
function rose(now: Rate, before: Rate | null): boolean {
	return before !== null && now.part > 0 && now.part / now.of > (before.of === 0 ? 0 : before.part / before.of);
}

/** A low path whose culprit rate rose, as the page flags it. */
export interface Flagged {
	repository: string;
	/** Its pattern. */
	name: string;
	rate: string;
	before: string;
	/** Nothing it covers merged the period before, so it has no rate to compare against. */
	first: boolean;
}

/** How a flagged low path's breakage moved, opening a sentence: a rise, or culprits with nothing before to compare. */
const brokeHow = (first: boolean) =>
	first ? "It broke with nothing it covers merged the period before" : "Its breakage rose";

/**
 * The low paths whose culprit rate rose over the last `days` against the `days` before, as the page
 * flags them, read from only the columns that judge it so a live page can afford it.
 */
export async function flagged(env: Env, person: number, days: Span, now: number): Promise<Flagged[]> {
	const span = days * 24 * 60 * 60 * 1000;
	const prior = { since: now - 2 * span, until: now - span };
	const [lists, read] = await Promise.all([
		rules(env, person, null),
		(async () => {
			// Only a repository whose rules the index read, as D1 records them.
			const [repos, { results: risked }] = await Promise.all([
				fanout.repositories(env, person, Access.read),
				env.DB.prepare("SELECT id FROM repositories WHERE risk IS NOT NULL").all<{ id: number }>(),
			]);
			const listing = new Set(risked.map((row) => row.id));
			const parts = await fanout.latest(env, { name: `flagged:${days}`, person }, repos, async (db, repo) => {
				if (!listing.has(repo.id)) return null;
				const [{ results: rows }, spans] = await Promise.all([
					db
						.prepare(
							`WITH ${CULPRITS} SELECT ?3 AS repository, c.closed_at, c.paths, c.plans_added,
							${CULPRIT} AS culprit
						FROM closed_pulls c WHERE c.merged_at IS NOT NULL AND c.tier = 'low' AND c.closed_at >= ?1 AND c.closed_at < ?2`,
						)
						.bind(now - 2 * span, now, `${repo.owner}/${repo.name}`)
						.all<{
							repository: string;
							closed_at: number;
							paths: string | null;
							plans_added: number | null;
							culprit: number;
						}>(),
					coverage.spans(env, repo.id),
				]);
				// Judged here, against the period this read counts, since a kept part may stand in for a later read.
				const covered = coverage.has(coverage.history([spans], prior), coverage.SOURCES);
				return { repository: `${repo.owner}/${repo.name}`, rows, covered };
			});
			// A kept part may predate its repository's rules being cleared, and hold rows since aged out of the window.
			return parts.flatMap((part, i) =>
				part === null || !listing.has(repos[i]?.id ?? 0)
					? []
					: [{ ...part, rows: part.rows.filter((row) => row.closed_at >= now - 2 * span && row.closed_at < now) }],
			);
		})(),
	]);
	const results = read.flatMap((part) => part.rows);
	// A low path compares only where its repository's period before has the history every culprit is named from.
	const compared = new Set(read.filter((part) => part.covered).map((part) => part.repository));
	const listOf = new Map(lists.map((list) => [list.repository, list]));
	const rates = new Map<string, { now: Rate; before: Rate }>();
	const keyOfLow = (repository: string, pattern: string) => JSON.stringify([repository, pattern]);
	for (const row of results) {
		const paths = row.paths === null ? null : (JSON.parse(row.paths) as string[]);
		const plansAdded = row.plans_added === null ? null : row.plans_added === 1;
		for (const { pattern } of coveringOf(listOf.get(row.repository), { paths, plansAdded }) ?? []) {
			const key = keyOfLow(row.repository, pattern);
			const found = rates.get(key) ?? { now: { part: 0, of: 0 }, before: { part: 0, of: 0 } };
			rates.set(key, found);
			const period = row.closed_at >= now - span ? found.now : found.before;
			period.of += 1;
			period.part += row.culprit ? 1 : 0;
		}
	}
	return lists.flatMap((list) =>
		lowOf(list).flatMap(({ pattern: name }) => {
			if (!compared.has(list.repository)) return [];
			const found = rates.get(keyOfLow(list.repository, name));
			if (!found || !rose(found.now, found.before)) return [];
			const r = { repository: list.repository, name };
			return [
				{
					...r,
					rate: rate(found.now.part, found.now.of),
					before: rate(found.before.part, found.before.of),
					first: found.before.of === 0,
				},
			];
		}),
	);
}

/** Everything a report reads from D1, from which it builds every number without reading again. */
interface Read {
	mine: Facts;
	before: Facts;
	lists: Listed[];
	open: Map<string, string>;
	/** Each repository in scope, and the spans its index read each source over. */
	coverage: { repositoryId: number; spans: coverage.Span[] }[];
}

/** Whether the person can still read every repository in the report. */
async function stillReadable(env: Env, person: number, read: Read): Promise<boolean> {
	const { results } = await env.DB.prepare(
		`SELECT r.id, r.owner || '/' || r.name AS name FROM repositories r WHERE ${VISIBLE}`,
	)
		.bind(person)
		.all<{ id: number; name: string }>();
	const ids = new Set(results.map((row) => row.id));
	const names = new Set(results.map((row) => row.name));
	const repository = (key: string | null) => (key ?? "").split("#")[0] ?? "";
	return [read.mine, read.before].every(
		(f) =>
			[...f.repositories, ...f.pulls].every((t) => t.key === null || names.has(repository(t.key))) &&
			[...f.lifetime.keys(), ...f.reviewing.keys()].every((key) => key === "" || names.has(repository(key))) &&
			f.closed.every((p) => ids.has(p.repositoryId)) &&
			f.broke.every((b) => names.has(b.repository)) &&
			f.online.every((w) => ids.has(w.repositoryId)) &&
			read.lists.every((l) => ids.has(l.repositoryId)) &&
			read.coverage.every((c) => ids.has(c.repositoryId)) &&
			[...read.open.keys()].every((key) => ids.has(Number(key.split(" ")[0]))),
	);
}

/**
 * Reads what the person's report of `scope` at `now` is made of, the closed PRs from `closed` when given, which must
 * span both periods. Each of the periods' closed PRs and breakages are read once for both.
 */
async function read(env: Env, person: number, scope: Scope, now: number, closed?: ClosedRead): Promise<Read> {
	const only = scope.repository?.id ?? null;
	const span = scope.days * 24 * 60 * 60 * 1000;
	const periods = { mine: { since: now - span, until: now }, before: { since: now - 2 * span, until: now - span } };
	// Both periods' rollups in one call to each repository's object.
	const totals = rollups(env, person, [...rollupsOf(periods.mine, only), ...rollupsOf(periods.before, only)]);
	const shared = {
		closed: closed ?? closedOnce(env, person, { since: now - 2 * span, until: now, repository: only }),
		found: breakages(env, person, {
			since: now - 2 * span,
			until: now,
			...(only === null ? {} : { repository: only }),
		}),
	};
	const [mine, before, { lists, returning: open }, spans] = await Promise.all([
		facts(env, person, periods.mine, only, { ...shared, totals: totals.then((t) => t.slice(0, 4)) }),
		facts(env, person, periods.before, only, { ...shared, totals: totals.then((t) => t.slice(4)) }),
		listed(env, person, only),
		fanout.repositories(env, person, Access.read, only).then((repos) =>
			fanout.each(env, repos, async (_, repo) => ({
				repositoryId: repo.id,
				spans: await coverage.spans(env, repo.id),
			})),
		),
	]);
	return { mine, before, lists, open, coverage: spans };
}

/** Every number of the page for the person over the last `days` of its scope, each against the `days` before. */
export async function report(env: Env, person: number, scope: Scope, now: number): Promise<Report> {
	return build(await read(env, person, scope, now), scope, now, true);
}

/**
 * How long a report's reads serve again. A report runs over a dozen aggregate queries, and D1 refuses every query of
 * the site for a while once a few run within its 10-second window, so each drill-down a page links to, which names
 * the page's `until`, rebuilds from the page's reads instead of reading them again.
 */
const KEEP_SECONDS = 60 * 60;

/** The shape of what a report reads, raised with each change to it, so no Worker builds reads another version kept. */
const KEPT_SHAPE = 8;

/**
 * Where a report's reads, or its trends' sets, are kept: one entry per shape, person, scope, and end, under a path no
 * route serves.
 */
function keptAt(at: { origin: string; person: number; scope: Scope; now: number }, what: "report" | "trends"): string {
	const { origin, person, scope, now } = at;
	const where = `${person}/${scope.days}/${scope.repository?.id ?? "all"}/${now}`;
	return `${origin}/.kept/factory/v${KEPT_SHAPE}/${what}/${where}`;
}

// Maps survive the round trip through JSON tagged, since nothing a report reads is otherwise shaped like one.
const tagMaps = (_: string, v: unknown) => (v instanceof Map ? { kept: "Map", entries: [...v] } : v);
const untagMaps = (_: string, v: unknown) =>
	typeof v === "object" && v !== null && (v as { kept?: unknown }).kept === "Map"
		? new Map((v as { entries: [unknown, unknown][] }).entries)
		: v;

/** How far apart the ends of the page's reports are, so its loads within one share the report kept at its start. */
const STEP = 60 * 1000;

/** The end of the page's report at `now`: the start of its minute, which its drill-downs name as their `until`. */
export function end(now: number): number {
	return now - (now % STEP);
}

/** What one request keeps of a person's report and trends of a scope ending at an instant, for each to read once. */
export interface Keeper {
	/**
	 * `report`, from the reads a request in the last hour kept for the same person, scope, and end when the data center
	 * still holds them and the person can still read every repository they hold, keeping its own otherwise; its sets only
	 * when given no `closed`, which the page passes as the closed PRs it shares with its trends.
	 */
	report(closed?: ClosedRead): Promise<Report>;
	/** Keeps the trends' sets under the same end, for their drill-downs to open, and returns the trends. */
	trends(trends: Trends): Trends;
	/**
	 * Set `id` of the trends kept under the same end when they hold it and the person can still read every repository
	 * they read, else of `read`'s, so a chart a load drew after the kept one still opens its sets.
	 */
	trendSet(id: string, read: () => Promise<Trends>): Promise<PullSet | undefined>;
	/** Drops the kept report, so the next load reads what an action on the page just changed. */
	forget(): Promise<void>;
}

/** The {@link Keeper} of person `person`'s page of `scope` ending at `now`, which keeps what it reads after answering. */
export function keeper(c: Ctx, person: number, scope: Scope, now: number): Keeper {
	const { env } = c;
	const at = { origin: new URL(c.req.url).origin, person, scope, now };
	const keep = (what: "report" | "trends", value: unknown) =>
		c.executionCtx.waitUntil(
			caches.default.put(
				keptAt(at, what),
				new Response(JSON.stringify(value, tagMaps), {
					headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${KEEP_SECONDS}` },
				}),
			),
		);
	const found = async <T,>(what: "report" | "trends"): Promise<T | null> => {
		const hit = await caches.default.match(keptAt(at, what));
		return hit ? (JSON.parse(await hit.text(), untagMaps) as T) : null;
	};
	return {
		async report(closed) {
			const sets = closed === undefined;
			const kept = await found<Read>("report");
			// A repository the person can no longer read takes its rows out of every report, kept or not.
			if (kept && (await stillReadable(env, person, kept))) return build(kept, scope, now, sets);
			const fresh = await read(env, person, scope, now, closed);
			keep("report", fresh);
			return build(fresh, scope, now, sets);
		},
		trends(trends) {
			keep("trends", { sets: trends.sets, repositories: trends.repositories });
			return trends;
		},
		async trendSet(id, read) {
			const kept = await found<Pick<Trends, "sets" | "repositories">>("trends");
			const set = kept?.sets.get(id);
			// Every repository it read, since a line with no repository, as sessions no PR claims, sums over all of them.
			if (kept && set) {
				const readable = await fanout.repositories(env, person, Access.read, scope.repository?.id ?? null);
				const ids = new Set(readable.map((r) => r.id));
				if (kept.repositories.every((r) => ids.has(r))) return set;
			}
			return (await read()).sets.get(id);
		},
		async forget() {
			await caches.default.delete(keptAt(at, "report"));
		},
	};
}

/** The report of `scope` at `now` from what it read. */
function build(
	{ mine, before, lists, open, coverage: covered }: Read,
	scope: Scope,
	now: number,
	keep: boolean,
): Report {
	const { days } = scope;
	// What the index read whole of the period before, over every repository in scope, and over each one.
	const history = coverage.history(
		covered.map((c) => c.spans),
		before.period,
	);
	const historyOf = (repositoryId: number) =>
		coverage.history([covered.find((c) => c.repositoryId === repositoryId)?.spans ?? []], before.period);
	const culpritHistory = coverage.has(history, coverage.SOURCES);
	const span = days * 24 * 60 * 60 * 1000;
	const current = { since: now - span, until: now };
	const sets = new Sets(keep);
	const both = [
		{ prefix: "", facts: mine, when: `in the last ${days === 1 ? "day" : `${days} days`}` },
		{ prefix: "before:", facts: before, when: `in the ${days === 1 ? "day" : `${days} days`} before` },
	] as const;
	const merged = (f: Facts) => f.closed.filter((pull) => pull.merged !== null);
	const costOf = (f: Facts, pull: Closed) => f.lifetime.get(keyOf(pull))?.cost ?? 0;
	const completeOf = (f: Facts, pull: Closed) => f.lifetime.get(keyOf(pull))?.complete ?? true;
	const priced = (f: Facts) => (pull: Closed) =>
		line(pull, price(costOf(f, pull), completeOf(f, pull)), costOf(f, pull));

	// What shipped, and how it splits.
	const [shippedNow, shippedBefore] = both.map(({ prefix, facts: f, when }) =>
		sets.add(`${prefix}shipped`, `Merged ${when}`, merged(f).map(priced(f))),
	) as [Count, Count];
	const [culpritsNow, culpritsBefore] = both.map(({ prefix, facts: f, when }) => {
		const culprits = merged(f).filter((p) => p.culprit);
		return sets.add(`${prefix}culprits`, `Culprits merged ${when}`, culprits.map(priced(f)), culprits.length, (n) =>
			rate(n, merged(f).length),
		);
	}) as [Count, Count];
	const sizeOf = (pull: Closed) => SIZES.find((s) => s === pull.size) ?? null;
	const shipped: Shipped = {
		count: shippedNow,
		before: shippedBefore,
		culprits: culpritsNow,
		culpritsBefore,
		history: history.pulls,
		culpritHistory,
		sizes: [...SIZES, null].map((size) => ({
			size,
			count: sets.add(
				`size:${size ?? "none"}`,
				`${size === null ? "Unsized PRs" : `Size ${size} PRs`} merged ${both[0].when}`,
				merged(mine)
					.filter((p) => sizeOf(p) === size)
					.map(priced(mine)),
			),
		})),
		landings: LANDINGS.map(({ id, label }) => ({
			label,
			count: sets.add(
				`landed:${id}`,
				`Merged ${both[0].when}, landed ${label[0]?.toLowerCase()}${label.slice(1)}`,
				merged(mine)
					.filter((p) => landing(p) === id)
					.map(priced(mine)),
			),
		})),
	};
	const closedByKey = new Map([...before.closed, ...mine.closed].map((pull) => [keyOf(pull), pull]));

	// Where the cost goes: each axis of what happened in the period, the PRs behind it, and what no PR holds.
	// `only` narrows it to some sessions, such as advising's, under a name of its own.
	const axis = (
		row: Axis,
		only?: { id: string; label: string; of: (f: Facts) => Pick<Facts, "repositories" | "pulls"> },
	): AxisRow => {
		const id = only?.id ?? row.id;
		const label = only?.label ?? row.label;
		const [nowCount, beforeCount] = both.map(({ prefix, facts: whole, when }) => {
			const f = only ? only.of(whole) : whole;
			const total = f.repositories.reduce((sum, t) => sum + row.of(t), 0);
			// A price summing a session whose cost is incomplete is a lower bound.
			const show = (complete: boolean) => (n: number) => (row.id === "price" ? price(n, complete) : row.show(n));
			const lines: Line[] = f.pulls
				.map((t) => ({ t, n: row.of(t) }))
				.filter(({ n }) => n > 0)
				.sort((a, b) => b.n - a.n)
				.map(({ t, n }) => {
					const [repository = "", number = "0"] = (t.key ?? "").split("#");
					const pull = closedByKey.get(t.key ?? "") ?? null;
					return {
						repository,
						number: Number(number),
						title: pull === null ? `${repository}#${number}` : `${repository}#${number} ${pull.title}`,
						url: pull?.url ?? `${GITHUB}/${repository}/pull/${number}`,
						value: show(t.complete)(n),
						amount: n,
						pull,
						broke: null,
					};
				});
			const rest = total - f.pulls.reduce((sum, t) => sum + row.of(t), 0);
			// Which sessions no PR holds is not kept apart, so the remainder is a lower bound whenever the total is.
			const complete = f.repositories.every((t) => t.complete);
			// Sums of shares carry floating-point error, a remainder that small is none.
			if (Math.abs(rest) > 1e-9 * Math.max(1, Math.abs(total)))
				lines.push({
					repository: null,
					number: null,
					title: "Not tied to a PR",
					url: null,
					value: show(complete)(rest),
					amount: rest,
					pull: null,
					broke: null,
				});
			return sets.add(`${prefix}axis:${id}`, `${label} ${when}`, lines, total, show(complete));
		});
		const exact =
			row.id !== "price" ||
			[mine, before].every((whole) => (only ? only.of(whole) : whole).repositories.every((t) => t.complete));
		return { id, label, now: nowCount as Count, before: beforeCount as Count, exact, history: history[row.source] };
	};
	const cost = AXES.map((row) => axis(row));
	// `quest advise` is a rare, costly escalation, so its spend shows apart, and only once there is some.
	// Each group as its advising sessions alone, read in the same rollups as the rest.
	const asAdvising = (t: Totals): Totals => ({ ...t, ...(t.advising ?? { sessions: 0, cost: 0, complete: true }) });
	const advisingOf = (f: Facts) => ({ repositories: f.repositories.map(asAdvising), pulls: f.pulls.map(asAdvising) });
	const advised = (f: Facts) => f.repositories.some((t) => (t.advising?.sessions ?? 0) > 0);
	const advising = [mine, before].some(advised)
		? AXES.filter((row) => row.id === "price" || row.id === "sessions").map((row) =>
				axis(row, {
					id: `advising-${row.id}`,
					label: row.id === "price" ? "Advising price" : "Advising sessions",
					of: advisingOf,
				}),
			)
		: [];
	// The categories that lose the most time first; a category with no time in either period is left out.
	const time = TIMES.map((row) => axis(row))
		.filter((row) => row.now.amount > 0 || row.before.amount > 0)
		.sort((a, b) => b.now.amount - a.now.amount);

	// What broke.
	const listOf = new Map(lists.map((list) => [list.repository, list]));
	const lowOfPull = (pull: Closed | null): LowPath[] | null => pull && coveringOf(listOf.get(pull.repository), pull);
	const lowText = (pull: Closed | null) =>
		lowOfPull(pull)
			?.map((each) => each.pattern)
			.join(", ") ?? null;
	const brokeLine = (b: Breakage): Line => ({
		...(b.pull
			? line(b.pull, b.found ?? b.source)
			: {
					repository: b.repository,
					number: b.culprit,
					title: b.culprit === null ? `${b.repository}: culprit not known yet` : `${b.repository}#${b.culprit}`,
					url: b.culprit === null ? null : `${GITHUB}/${b.repository}/pull/${b.culprit}`,
					value: b.found ?? b.source,
					amount: 1,
					pull: null,
				}),
		broke: { b, low: lowText(b.pull) },
	});
	const [brokeNow, brokeBefore] = both.map(({ prefix, facts: f, when }) =>
		sets.add(`${prefix}broke`, `Breakages found ${when}`, f.broke.map(brokeLine)),
	) as [Count, Count];
	const broke = {
		rows: mine.broke,
		count: brokeNow,
		before: brokeBefore,
		history: culpritHistory,
		low: new Map(mine.broke.map((b) => [b, lowText(b.pull)])),
	};

	// What each guardrail buys, over the PRs that merged in the period.
	const culpritLines = (pulls: Closed[], f: Facts) => pulls.filter((p) => p.culprit).map(priced(f));
	const guardrail = (
		id: string,
		label: string,
		of: (f: Facts) => {
			pulls: Closed[];
			cost: number;
			showCost: (n: number) => string;
			costLines: Line[];
			caught: Line[];
			caughtCount: number;
			/** How its catches read, their count unless given. */
			showCaught?: (n: number) => string;
			checked: Closed[];
		},
	): GuardrailRow => {
		const [row, earlier] = both.map(({ prefix, facts: f, when }) => {
			const got = of(f);
			const culprits = culpritLines(got.checked, f);
			return {
				pulls: sets.add(`${prefix}${id}`, `${label}: PRs ${when}`, got.pulls.map(priced(f))),
				cost: sets.add(`${prefix}${id}:cost`, `${label}: cost ${when}`, got.costLines, got.cost, got.showCost),
				caught: sets.add(
					`${prefix}${id}:caught`,
					`${label}: caught ${when}`,
					got.caught,
					got.caughtCount,
					got.showCaught,
				),
				culprits: sets.add(`${prefix}${id}:culprits`, `${label}: culprits ${when}`, culprits, culprits.length, (n) =>
					rate(n, got.checked.length),
				),
				sample: { part: culprits.length, of: got.checked.length },
			};
		}) as [
			{ pulls: Count; cost: Count; caught: Count; culprits: Count; sample: { part: number; of: number } },
			{ culprits: Count; sample: { part: number; of: number } },
		];
		return {
			label,
			pulls: row.pulls,
			cost: row.cost,
			caught: row.caught,
			// A PR whose record is unread may have caught anything.
			none: row.caught.amount === 0 && label !== UNREAD,
			culprits: row.culprits,
			before: culpritHistory ? earlier.culprits.value : coverage.NO_HISTORY,
			tone: rateTone(row.sample, culpritHistory ? earlier.sample : null),
		};
	};
	const guardrails = [
		...DEPTHS.map((name, i) =>
			guardrail(`depth:${i}`, name[0]?.toUpperCase() + name.slice(1), (f) => {
				const pulls = merged(f).filter((p) => depth(p) === name);
				const reviewCost = (p: Closed) => f.reviewing.get(keyOf(p))?.cost ?? 0;
				const reviewComplete = (p: Closed) => f.reviewing.get(keyOf(p))?.complete ?? true;
				return {
					pulls,
					cost: pulls.reduce((sum, p) => sum + reviewCost(p), 0),
					showCost: (n: number) => price(n, pulls.every(reviewComplete)),
					costLines: pulls
						.filter((p) => reviewCost(p) > 0)
						.map((p) => line(p, price(reviewCost(p), reviewComplete(p)), reviewCost(p))),
					caught: pulls.filter((p) => fixed(p) > 0).map((p) => line(p, `${fixed(p)} fixed`, fixed(p))),
					caughtCount: pulls.reduce((sum, p) => sum + fixed(p), 0),
					checked: pulls,
				};
			}),
		).filter((row) => row.label !== UNREAD || row.pulls.amount > 0),
		...[...new Set([...mine.online, ...before.online].map((w) => w.reviewer))].sort().map((reviewer) =>
			guardrail(`online:${reviewer}`, `Online: ${reviewer}`, (f) => {
				const works = new Map(
					f.online.filter((w) => w.reviewer === reviewer).map((w) => [`${w.repositoryId}#${w.number}`, w]),
				);
				const workOf = (p: Closed) => works.get(`${p.repositoryId}#${p.number}`);
				const pulls = merged(f).filter((p) => workOf(p) !== undefined);
				const done = pulls.map((p) => ({ p, w: workOf(p) as online.Work }));
				const costed = done.filter(({ w }) => w.cost !== null);
				const raised = (w: online.Work) => Object.values(w.findings).reduce((sum, n) => sum + n, 0);
				const findings = done.reduce((sum, { w }) => sum + raised(w), 0);
				const complete = done.every(({ w }) => w.complete);
				return {
					pulls,
					cost: costed.reduce((sum, { w }) => sum + (w.cost as number), 0),
					// A reviewer that reports no cost, as on a flat plan, costs an unknown amount, never nothing.
					showCost: (n: number) => (costed.length === 0 ? "unknown" : price(n, complete)),
					costLines: costed.map(({ p, w }) => line(p, price(w.cost as number, w.complete), w.cost as number)),
					caught: done
						.filter(({ w }) => raised(w) > 0)
						.map(({ p, w }) =>
							line(
								p,
								(["fixed", "deferred", "refuted", "uncertain"] as const)
									.filter((outcome) => w.findings[outcome] > 0)
									.map((outcome) => `${w.findings[outcome]} ${outcome}`)
									.join(", "),
								w.findings.fixed,
							),
						),
					caughtCount: done.reduce((sum, { w }) => sum + w.findings.fixed, 0),
					showCaught: (n: number) => `${n} of ${findings} fixed`,
					// A run that submitted no review checked nothing, so only its cost counts.
					checked: done.filter(({ w }) => w.rounds > 0).map(({ p }) => p),
				};
			}),
		),
		guardrail("ci", "CI", (f) => {
			const pulls = merged(f);
			const runner = (p: Closed) => f.lifetime.get(keyOf(p))?.forge?.runnerMs ?? 0;
			return {
				pulls,
				cost: pulls.reduce((sum, p) => sum + runner(p), 0),
				showCost: duration,
				costLines: pulls.filter((p) => runner(p) > 0).map((p) => line(p, duration(runner(p)), runner(p))),
				caught: pulls.filter((p) => p.failed).map((p) => line(p, "a run failed")),
				caughtCount: pulls.filter((p) => p.failed).length,
				checked: pulls,
			};
		}),
		guardrail("tap", "Tap", (f) => {
			const tapped = merged(f).filter((p) => p.tapped !== null);
			const deleted = f.closed.filter((p) => p.deleted !== null);
			// Every tap on a PR closed in the period counts, one whose pick a push undid included.
			const taken = f.closed.filter((p) => p.taps > 0);
			return {
				pulls: [...tapped, ...deleted],
				cost: taken.reduce((sum, p) => sum + p.taps, 0),
				showCost: (n) => `${n} tap${n === 1 ? "" : "s"}`,
				costLines: taken.map((p) => line(p, `${p.taps} tap${p.taps === 1 ? "" : "s"}`, p.taps)),
				caught: deleted.map((p) => line(p, p.deleted ? `deleted by ${p.deleted}` : "deleted")),
				caughtCount: deleted.length,
				checked: tapped,
			};
		}),
	];

	// Each low path, judged over the merged low PRs whose every path the repository's low paths cover now and it names
	// one of: what landed, or would have, on its own through it.
	const low: LowRow[] = [];
	for (const list of lists)
		for (const item of lowOf(list)) {
			const { repository, repositoryId } = list;
			const name = item.pattern;
			const members = (f: Facts) =>
				merged(f).filter(
					(p) =>
						p.repository === repository &&
						p.tier === "low" &&
						(lowOfPull(p)?.some((each) => each.pattern === name) ?? false),
				);
			// The other low paths that would still land a PR it counts once it is returned: those naming a path it names.
			const without = { ...list, low: list.low.filter((each) => each.pattern !== name) };
			const still = (p: Closed): string[] => {
				const { paths } = p;
				const kept = paths && covering(without, paths);
				if (!paths || !kept) return [];
				const names = (low: LowPath, path: string) => lowCovering([low], [], [path]) !== null;
				const mine = paths.filter((path) => names(item, path));
				return kept.filter((each) => mine.some((path) => names(each, path))).map((each) => each.pattern);
			};
			const id = (prefix: string) => `${prefix}low:${repository}:${name}`;
			const [n, b] = both.map(({ prefix, facts: f, when }) => {
				const pulls = members(f);
				const culprits = pulls.filter((p) => p.culprit);
				const own = pulls.filter((p) => p.mergedLow !== null);
				return {
					merged: sets.add(id(prefix), `${repository} ${name}: merged ${when}`, pulls.map(priced(f))),
					own: sets.add(`${id(prefix)}:own`, `${repository} ${name}: landed on its own ${when}`, own.map(priced(f))),
					culprits: sets.add(
						`${id(prefix)}:culprits`,
						`${repository} ${name}: culprits ${when}`,
						culprits.map(priced(f)),
						culprits.length,
						(k) => rate(k, pulls.length),
					),
					part: culprits.length,
					of: pulls.length,
					also: pulls.flatMap(still),
				};
			}) as [
				{ merged: Count; own: Count; culprits: Count; part: number; of: number; also: string[] },
				{ part: number; of: number },
			];
			const when = days === 1 ? "day" : `${days} days`;
			const compared = coverage.has(historyOf(repositoryId), coverage.SOURCES);
			const prior = compared ? b : null;
			const builtIn = BUILT_IN_LOW.some((each) => each.pattern === name);
			low.push({
				repositoryId,
				repository,
				pattern: name,
				reason: item.reason,
				builtIn,
				merged: n.merged,
				own: n.own,
				culprits: n.culprits,
				rate: rate(n.part, n.of),
				before: compared ? rate(b.part, b.of) : coverage.NO_HISTORY,
				flagged: rose(n, prior),
				first: compared && b.of === 0,
				also: [...new Set(n.also)].filter((pattern) => pattern !== name),
				why: `Of the merged PRs it covers, ${rate(n.part, n.of)} were culprits in the last ${when}, ${!compared ? `with ${coverage.NO_HISTORY} for` : b.of === 0 ? "with none merged" : `against ${rate(b.part, b.of)}`} the ${when} before.`,
				returning: open.get(`${repositoryId} ${returning(name)}`) ?? null,
				sha: builtIn ? null : list.sha,
				tone: rateTone(n, prior),
			});
		}
	low.sort((a, b) => Number(b.flagged) - Number(a.flagged));
	const unreadPulls = merged(mine).filter((p) => (p.paths === null || p.plansAdded === null) && p.tier === "low");
	const unread = sets.add("unread", "Merged low PRs whose paths are unread", unreadPulls.map(priced(mine)));

	// Each tier, over the PRs that merged in the period.
	const tiers = [...TIERS, null].map((tier) => {
		const label = tier === null ? "No tier recorded" : `${tier[0]?.toUpperCase()}${tier.slice(1)} risk`;
		const id = (prefix: string) => `${prefix}tier:${tier ?? "none"}`;
		const [n, b] = both.map(({ prefix, facts: f, when }) => {
			const pulls = merged(f).filter((p) => p.tier === tier);
			const culprits = pulls.filter((p) => p.culprit);
			return {
				merged: sets.add(id(prefix), `${label}: merged ${when}`, pulls.map(priced(f))),
				cost: sets.add(
					`${id(prefix)}:cost`,
					`${label}: cost ${when}`,
					pulls.map(priced(f)),
					pulls.reduce((sum, p) => sum + costOf(f, p), 0),
					(n) =>
						price(
							n,
							pulls.every((p) => completeOf(f, p)),
						),
				),
				culprits: sets.add(
					`${id(prefix)}:culprits`,
					`${label}: culprits ${when}`,
					culprits.map(priced(f)),
					culprits.length,
					(n) => rate(n, pulls.length),
				),
				rate: rate(culprits.length, pulls.length),
				sample: { part: culprits.length, of: pulls.length },
			};
		}) as [
			{ merged: Count; cost: Count; culprits: Count; rate: string; sample: { part: number; of: number } },
			{ rate: string; sample: { part: number; of: number } },
		];
		return {
			tier,
			label,
			merged: n.merged,
			cost: n.cost,
			culprits: n.culprits,
			rate: n.rate,
			before: culpritHistory ? b.rate : coverage.NO_HISTORY,
			tone: rateTone(n.sample, culpritHistory ? b.sample : null),
		};
	});

	// Each repository's price, so the largest sink shows; one repository's report has only itself.
	const spend =
		scope.repository === null
			? mine.repositories
					.filter((t) => t.key !== null && t.cost > 0)
					.map((t) => ({ repository: t.key ?? "", amount: t.cost, value: price(t.cost, t.complete) }))
					.sort((a, b) => b.amount - a.amount)
			: [];

	return {
		days,
		period: current,
		repository: scope.repository?.name ?? null,
		shipped,
		cost,
		advising,
		time,
		spend,
		broke,
		guardrails,
		low,
		problems: lists
			.filter((l) => l.problems.length > 0)
			.map((l) => ({ repository: l.repository, problems: l.problems })),
		tiers,
		unread,
		sets: sets.all,
	};
}

/** Where a report's numbers open: its span, its end, so a PR near a boundary is still behind a number a minute later, and its repository. */
export interface At {
	days: Span;
	until: number;
	repository: string | null;
}

const atOf = (r: Report): At => ({ days: r.days, until: r.period.until, repository: r.repository });

/** The query keeping a link in a report's span and repository. */
export const scopeQuery = (at: { days: Span; repository: string | null }): Record<string, string> => ({
	days: String(at.days),
	...(at.repository === null ? {} : { repo: at.repository }),
});

/** The factory page for a span and repository. */
export const factoryHref = (at: { days: Span; repository: string | null }) =>
	`/factory?${new URLSearchParams(scopeQuery(at))}`;

/** A number's drill-down. */
const href = (at: At, set: string) =>
	`/factory/pulls?${new URLSearchParams({ ...scopeQuery(at), until: String(at.until), set })}`;

function Num(props: { at: At; count: Count }) {
	return <a href={href(props.at, props.count.set)}>{props.count.value}</a>;
}

const DOT: Record<Tone, string> = {
	neutral: "bg-line-strong",
	success: "bg-success",
	warning: "bg-warning",
	danger: "bg-danger",
	info: "bg-info",
	accent: "bg-accent",
};

/** A small round mark in a tone, which colors a row or a legend's entry. */
function Dot(props: { tone: Tone }) {
	return <span aria-hidden="true" class={`inline-block size-2.5 shrink-0 rounded-full ${DOT[props.tone]}`} />;
}

const INK: Record<Tone, string> = {
	neutral: "",
	success: "text-success-ink",
	warning: "text-warning-ink",
	danger: "text-danger-ink",
	info: "text-info-ink",
	accent: "text-accent-ink",
};

/** A culprit rate in its tone, opening its culprits, with the period before's under it. */
function RateCell(props: { at: At; count: Count; before: string; tone: Tone }) {
	return (
		<>
			<span class={`inline-flex items-center gap-1.5 font-medium ${INK[props.tone]}`}>
				<Dot tone={props.tone} />
				<Num at={props.at} count={props.count} />
			</span>
			<div class="text-xs text-muted">before: {props.before}</div>
		</>
	);
}

const FOUND: Record<string, string> = {
	check: "a check",
	reviewer: "a reviewer",
	queue: "the queue",
	canary: "a canary",
	person: "a person",
	customer: "a customer",
};

/** How a breakage was found, as a phrase, naming the reviewer when its line does. */
function foundBy(b: Breakage): string {
	if (b.found === "reviewer" && b.reviewer !== null) return `found by reviewer ${b.reviewer}`;
	if (b.found !== null) return `found by ${FOUND[b.found] ?? b.found}`;
	return b.source === "revert" ? "reverted, finder not said" : "finder not said";
}

/** A finder's tone: red when it reached a person or a customer, amber when a check or reviewer caught it after merging. */
const finderTone = (b: Breakage): Tone => (b.found === "customer" || b.found === "person" ? "danger" : "warning");

/** A culprit's guardrails, as the index read them. */
function guards(pull: Closed): string {
	const seats = gating(pull);
	const review =
		seats === null
			? "review record unread"
			: seats.length === 0
				? "no local review"
				: `reviewed by ${seats.join(" and ")}`;
	return `${review}; ${pull.failed ? "a check failed before it merged" : "no check failed before it merged"}; ${landed(pull)}`;
}

/** One breakage as a list item, its tier, finder, and covering low paths first; with `reviewers`, as a drill-down lists it, its culprit's local reviewers last. */
function Broke(props: {
	b: Breakage;
	low: string | null;
	reviewers?: boolean;
	attributed?: Closed | null;
	slug?: string;
}) {
	const { b } = props;
	const repo = (n: number, original = `${GITHUB}/${b.repository}/pull/${n}`) =>
		props.slug ? itemPath(props.slug, n) : original;
	return (
		<li>
			<div class="mb-1 flex flex-wrap items-center gap-1.5">
				<RiskBadge tier={b.tier} />
				<Badge tone={finderTone(b)}>{foundBy(b)}</Badge>
				{props.low !== null && <Badge tone="accent">low {props.low}</Badge>}
			</div>
			{b.pull ? (
				<a href={repo(b.pull.number, b.pull.url)}>
					{b.repository}#{b.pull.number} {b.pull.title}
				</a>
			) : b.culprit === null ? (
				`${b.repository}: culprit not known yet`
			) : (
				<a href={repo(b.culprit)}>
					{b.repository}#{b.culprit}
				</a>
			)}
			<div class="meta">
				{b.merged === null ? "merge time unknown" : `${duration(b.at - b.merged)} after it merged`}
				{b.fix !== null && (
					<>
						{" · "}
						{b.source === "revert" ? "reverted in " : "fixed in "}
						<a href={repo(b.fix)}>#{b.fix}</a>
					</>
				)}
				{b.severity !== null && ` · severity ${b.severity}`}
				{b.run !== null && (
					<>
						{" · "}
						<a href={`${GITHUB}/${b.repository}/actions/runs/${b.run}`}>red run on the default branch</a>
					</>
				)}
				{b.incident !== null && ` · incident ${b.incident}`}
			</div>
			{b.pull && <div class="note">{guards(b.pull)}</div>}
			{/* The drill-down attributes its line's own copy of the PR, which a kept report parses apart from `b.pull`. */}
			{props.attributed && <Writers pull={props.attributed} />}
			{props.reviewers && b.pull && (
				<div class="text-sm">
					<LocalReviewers reviews={b.pull.reviewers ?? []} rounds={b.pull.rounds} />
				</div>
			)}
		</li>
	);
}

/** How many breakages the page lists before linking the rest. */
const BROKE = 8;

/** Which way each cost axis moving is good news: none, since spend can buy more work. */
const COST_BETTER: Better = "neither";

/** How an axis moved against the period before, where both its totals are exact or the period before has no history. */
function AxisDelta(props: { row: AxisRow }) {
	const { row } = props;
	if (!row.history) return <Delta now={row.now.amount} before={null} better={COST_BETTER} />;
	return row.exact ? <Delta now={row.now.amount} before={row.before.amount} better={COST_BETTER} /> : null;
}

/** Each cost axis against the period before, three columns so a phone fits them. */
function Axes(props: { at: At; rows: AxisRow[] }) {
	return (
		<Table>
			<thead>
				<tr>
					<th>Axis</th>
					<th>This period</th>
					<th>The one before</th>
				</tr>
			</thead>
			<tbody>
				{props.rows.map((row) => (
					<tr>
						<td>{row.label}</td>
						<td>
							<span class="inline-flex flex-wrap items-center gap-1.5">
								<Num at={props.at} count={row.now} />
								<AxisDelta row={row} />
							</span>
						</td>
						<td class="text-muted">{row.history ? <Num at={props.at} count={row.before} /> : coverage.NO_HISTORY}</td>
					</tr>
				))}
			</tbody>
		</Table>
	);
}

/** One row of a bar list: what it is, its number, and how much it is against the list's largest. */
interface BarRow {
	label: Child;
	value: Child;
	amount: number;
	/** Said beside the number, such as how it moved. */
	detail?: Child;
}

/** Rows each with a bar scaled to the largest, so the biggest sinks stand out without reading every number. */
function BarList(props: { rows: BarRow[]; name: string }) {
	const max = props.rows.reduce((m, row) => Math.max(m, row.amount), 0);
	return (
		<ul class="my-2 list-none space-y-2.5 ps-0">
			{props.rows.map((row) => (
				<li class="my-0">
					<div class="flex items-baseline justify-between gap-3 text-sm">
						<span class="min-w-0 wrap-anywhere">{row.label}</span>
						<span class="flex shrink-0 items-center gap-1.5 tabular-nums">
							{row.value}
							{row.detail}
						</span>
					</div>
					<Bar segments={[{ value: row.amount, tone: "info", label: props.name }]} max={max} label={props.name} />
				</li>
			))}
		</ul>
	);
}

/** A legend's entries, each a dot, a label, and its count opening its PRs, those at zero left out. */
function Legend(props: { at: At; parts: { tone: Tone; label: string; count: Count }[] }) {
	return (
		<ul class="my-2 flex list-none flex-wrap gap-x-4 gap-y-1 ps-0 text-sm">
			{props.parts
				.filter((p) => p.count.amount > 0)
				.map((p) => (
					<li class="my-0 inline-flex items-center gap-1.5">
						<Dot tone={p.tone} />
						{p.label}
						<Num at={props.at} count={p.count} />
					</li>
				))}
		</ul>
	);
}

/** The prompt a flagged low path puts to the person who may move it. */
function ReturnPrompt(props: { at: At; row: LowRow; maintains: boolean }) {
	const { row } = props;
	const also = row.also.length > 0 && (
		<p>
			{row.also.map((pattern, i) => (
				<>
					{i > 0 && ", "}
					<code>{pattern}</code>
				</>
			))}{" "}
			also {row.also.length === 1 ? "covers" : "cover"} some of what it counts, which still{" "}
			{row.also.length === 1 ? "lands" : "land"} on {row.also.length === 1 ? "its" : "their"} own until returned too.
		</p>
	);
	if (row.returning !== null)
		return (
			<>
				<p>
					Returning it to a tap in <a href={row.returning}>its pull request</a>, which lands once its checks pass.
				</p>
				{also}
			</>
		);
	if (row.builtIn)
		return <p>{brokeHow(row.first)}; quest lists it in every repository, so no change here returns it.</p>;
	if (!props.maintains || row.sha === null) return <p>{brokeHow(row.first)}; a maintainer can return it to a tap.</p>;
	return (
		<form method="post" action="/factory/low">
			<p>
				{brokeHow(row.first)}. Return it to a tap? Recommended while you read the culprits: it then needs your tap
				again, and nothing else changes. Or leave it: it keeps merging on its own, flagged while its rate stays above
				the period before.
			</p>
			{also}
			<input type="hidden" name="repo" value={String(row.repositoryId)} />
			<input type="hidden" name="pattern" value={row.pattern} />
			<input type="hidden" name="sha" value={row.sha} />
			<input type="hidden" name="days" value={String(props.at.days)} />
			{props.at.repository !== null && <input type="hidden" name="scope" value={props.at.repository} />}
			<button type="submit">Return {row.pattern} to a tap (recommended)</button>
		</form>
	);
}

/** A run attempt whose read was given up, in a repository the person can read. */
export interface StuckRun extends GivenUp {
	repositoryId: number;
	repository: string;
}

/**
 * Every run attempt given up reading and not cleared, in the repositories the person can read (`only` alone when
 * given), newest first. Read live rather than kept with the report, so a Retry or Clear shows at once.
 */
export async function givenUp(env: Env, person: number, only: number | null): Promise<StuckRun[]> {
	const repos = await fanout.repositories(env, person, Access.read, only);
	const parts = await fanout.each(env, repos, async (db, repo) =>
		(await gaveUp(db, repo.id)).map((u) => ({ ...u, repositoryId: repo.id, repository: `${repo.owner}/${repo.name}` })),
	);
	return parts.flat().sort((a, b) => b.at - a.at || b.run - a.run || b.attempt - a.attempt);
}

/** The given-up run attempts, each with its error and what it holds, and Retry and Clear for a maintainer. */
function Unreads(props: { unread: StuckRun[]; maintains: ReadonlySet<number>; at: At }) {
	if (props.unread.length === 0) return null;
	const held = props.unread.filter((u) => u.holds).length;
	const back = (
		<>
			<input type="hidden" name="days" value={String(props.at.days)} />
			{props.at.repository !== null && <input type="hidden" name="scope" value={props.at.repository} />}
		</>
	);
	return (
		<details id="unread" open={held > 0} class="mt-8">
			<summary class="cursor-pointer">
				<h3 class="my-0 inline">
					Unread runs{" "}
					<span class="font-normal text-muted">
						{props.unread.length} given up{held > 0 && `, ${held} holding releases`}
					</span>
				</h3>
			</summary>
			<p class="meta">
				GitHub failed to answer for these run attempts for a day. One on the default branch holds release heads until a
				read of it succeeds. Retry reads it again, holding what it held meanwhile. Clear dismisses it as GitHub last
				reported it: a later change GitHub reports reads it again, and another day of failures lists it again.
			</p>
			<ul class="items">
				{props.unread.map((u) => {
					const attempt = `run ${u.run} attempt ${u.attempt}`;
					const fields = (
						<>
							<input type="hidden" name="repo" value={String(u.repositoryId)} />
							<input type="hidden" name="run" value={String(u.run)} />
							<input type="hidden" name="attempt" value={String(u.attempt)} />
							{back}
						</>
					);
					return (
						<li>
							<div class="mb-1 flex flex-wrap items-center gap-1.5">
								{u.holds ? <Badge tone="danger">holds releases</Badge> : <Badge tone="neutral">holds nothing</Badge>}
								<span>
									{u.repository} · {u.workflow || "a workflow"} on {u.branch || "an unknown branch"} ·{" "}
									<a href={`${GITHUB}/${u.repository}/actions/runs/${u.run}/attempts/${u.attempt}`}>{attempt}</a>
								</span>
							</div>
							<div class="meta truncate" title={u.error}>
								{u.error}
							</div>
							{props.maintains.has(u.repositoryId) && (
								<div class="mt-1 flex flex-wrap gap-2">
									<form method="post" action="/factory/runs/retry">
										{fields}
										<button type="submit">Retry</button>
									</form>
									<form
										method="post"
										action="/factory/runs/clear"
										data-confirm={`Clear ${u.repository}'s ${attempt}? ${u.holds ? "It stops holding releases. " : ""}A later change GitHub reports reads it again, and only another day of failures lists it again.`}
									>
										{fields}
										<button type="submit">Clear {attempt}</button>
									</form>
								</div>
							)}
						</li>
					);
				})}
			</ul>
		</details>
	);
}

/** What the page flags above its tables, each linking where it is shown; nothing when all is quiet. */
function Anomalies(props: { report: Report; metrics: Glance[]; unread: StuckRun[] }) {
	const r = props.report;
	const flagged = r.low.filter((c) => c.flagged);
	const culprits = { now: r.shipped.culprits, before: r.shipped.culpritsBefore };
	const merged = { now: r.shipped.count.amount, before: r.shipped.before.amount };
	const rose =
		r.shipped.culpritHistory &&
		culprits.now.amount > 0 &&
		culprits.now.amount / merged.now > (merged.before === 0 ? 0 : culprits.before.amount / merged.before);
	const unread = props.metrics.reduce((n, g) => n + g.unread, 0);
	const holding = props.unread.filter((u) => u.holds).length;
	const items: Child[] = [
		...flagged.map((c) => (
			<li>
				{c.first ? "First culprits" : "Breakage rose"} for low path{" "}
				<a href={`#${lowAnchor(c)}`}>
					<code>{c.pattern}</code>
				</a>{" "}
				in {c.repository}:{" "}
				{c.first ? `${c.rate}, with none merged the period before.` : `${c.rate} now, ${c.before} before.`}
			</li>
		)),
		...r.problems.map((p) => (
			<li>
				{p.repository}'s risk file cannot be read: see <a href="#low">low paths</a>.
			</li>
		)),
		rose && (
			<li>
				{merged.before === 0 ? (
					<>
						Culprits: <Num at={atOf(r)} count={culprits.now} /> merged, with no merges the period before to compare.
					</>
				) : (
					<>
						The culprit rate rose: <Num at={atOf(r)} count={culprits.now} /> merged, against {culprits.before.value}.
					</>
				)}
			</li>
		),
		unread > 0 && (
			<li>
				{unread} metrics workflow{unread === 1 ? "'s" : "s'"} latest run on the default branch went unread:{" "}
				<a href={metricsHref({ repository: r.repository })}>see the metrics</a>.
			</li>
		),
		holding > 0 && (
			<li>
				{holding} run attempt{holding === 1 ? "" : "s"} on the default branch went unread for a day and{" "}
				{holding === 1 ? "holds" : "hold"} releases: <a href="#unread">retry or clear them</a>.
			</li>
		),
	].filter((item) => item !== false);
	if (items.length === 0) return null;
	return (
		<Callout tone={flagged.length > 0 || rose ? "danger" : "warning"} title="Needs a look" id="anomalies">
			<ul class="my-0">{items}</ul>
		</Callout>
	);
}

/** The metrics listing, of one repository or every one. */
export const metricsHref = (where: { repository: string | null }) =>
	where.repository === null
		? "/factory/metrics"
		: `/factory/metrics?${new URLSearchParams({ repo: where.repository })}`;

/** A section's heading row: its title, and a link to where its whole list is. */
function Head(props: { title: Child; href?: string; link?: Child }) {
	return (
		<div class="mt-8 mb-3 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
			<h3 class="my-0">{props.title}</h3>
			{props.href !== undefined && (
				<a href={props.href} class="text-sm">
					{props.link}
				</a>
			)}
		</div>
	);
}

/**
 * The factory page's body, metrics first: the headline numbers, what needs a look, the trends, what broke and what the guardrails
 * bought, where cost and time go, then what shipped and what CI measured as summaries opening their
 * lists, so the page stays the same size however much merged.
 */
export function Factory(props: {
	report: Report;
	maintains: ReadonlySet<number>;
	repositories: string[];
	metrics: Glance[];
	/** The run attempts given up reading, in the page's scope. */
	unread: StuckRun[];
	/** The trends section, drawn between what needs a look and what broke. */
	trends: Child;
	/** The GitHub quota section, drawn after them; absent for anyone it is not for. */
	quota: Child;
}) {
	const { report: r, maintains } = props;
	const at = atOf(r);
	const days = r.days;
	const when = days === 1 ? "day" : `${days} days`;
	const axis = (id: string) => r.cost.find((row) => row.id === id) as AxisRow;
	const metrics = props.metrics.filter((g) => r.repository === null || g.repository === r.repository);
	const kpi = (row: AxisRow, label: string) => (
		<Tile
			value={row.now.value}
			label={label}
			href={href(at, row.now.set)}
			detail={
				<>
					<AxisDelta row={row} />
					{row.history && <span>before {row.before.value}</span>}
				</>
			}
		/>
	);
	return (
		<>
			<h2>Factory</h2>
			<div class="flex flex-wrap items-center gap-x-3">
				<Pills
					label="Span"
					pills={SPANS.map((span) => ({
						href: factoryHref({ days: span, repository: r.repository }),
						label: `${span}d`,
						current: span === days,
					}))}
				/>
				<Menu
					label="Repository"
					current={r.repository ?? "All"}
					choices={[
						{
							href: factoryHref({ days, repository: null }),
							label: "All repositories",
							current: r.repository === null,
						},
						...props.repositories.map((name) => ({
							href: factoryHref({ days, repository: name }),
							label: name,
							current: name === r.repository,
						})),
					]}
				/>
			</div>
			<p class="my-0 text-sm text-muted">
				The last {when}, against the {when} before{r.repository === null ? "" : `, in ${r.repository}`}.
			</p>

			<Tiles>
				<Tile
					value={r.shipped.count.amount}
					label="Merged PRs"
					href={href(at, r.shipped.count.set)}
					tone="success"
					detail={
						<>
							<Delta now={r.shipped.count.amount} before={beforeOf(r.shipped)} better="up" />
							{r.shipped.history && <span>before {r.shipped.before.value}</span>}
						</>
					}
				/>
				<Tile
					value={r.broke.count.amount}
					label="Breakages found"
					href={href(at, r.broke.count.set)}
					tone="danger"
					detail={
						<>
							<Delta now={r.broke.count.amount} before={r.broke.history ? r.broke.before.amount : null} better="down" />
							<span>culprits {r.shipped.culprits.value}</span>
						</>
					}
				/>
				{kpi(axis("price"), "Spend at API list rates")}
				{kpi(axis("runner"), "CI runner time")}
				{kpi(axis("wall"), "Session wall time")}
			</Tiles>

			<Anomalies report={r} metrics={metrics} unread={props.unread} />
			<Unreads unread={props.unread} maintains={maintains} at={at} />

			{props.trends}
			{props.quota}

			<section id="broke">
				<Head
					title={
						<>
							What broke{" "}
							<span class="font-normal text-muted">
								<Num at={at} count={r.broke.count} /> found, the {when} before{" "}
								{r.broke.history ? <Num at={at} count={r.broke.before} /> : coverage.NO_HISTORY}
							</span>
						</>
					}
					href={r.broke.rows.length > BROKE ? href(at, r.broke.count.set) : undefined}
					link={`View all ${r.broke.rows.length} →`}
				/>
				{r.broke.rows.length === 0 ? (
					<p class="text-muted">Nothing found broken.</p>
				) : (
					<ul class="items">
						{r.broke.rows.slice(0, BROKE).map((b) => (
							<Broke b={b} low={r.broke.low.get(b) ?? null} />
						))}
					</ul>
				)}
			</section>

			<section id="guardrails">
				<Head title="What each guardrail buys" />
				<p class="meta">
					Over the PRs merged in the period, and for a tap, those it deleted. A review's catches are the findings fixed
					before merging. A local review's cost is its reviewers' sessions; an online reviewer's is what its runs
					reported, unknown for one that reports none. CI's catches are the PRs a run failed on first; a tap's, the PRs
					deleted from their card. A culprit rate is gray with nothing merged, green at none, red when it rose against
					the period before or has culprits with nothing merged then to compare, and amber otherwise, as when Kixel
					Quest did not read the period before whole.
				</p>
				<Table>
					<thead>
						<tr>
							<th>Guardrail</th>
							<th>PRs</th>
							<th>Cost</th>
							<th>Caught</th>
							<th>Culprits after</th>
						</tr>
					</thead>
					<tbody>
						{r.guardrails.map((row) => (
							<tr>
								<td>{row.label}</td>
								<td>
									<Num at={at} count={row.pulls} />
								</td>
								<td>
									<Num at={at} count={row.cost} />
								</td>
								<td class={row.none ? "text-warning-ink" : ""}>
									<Num at={at} count={row.caught} />
									{row.none && <div class="text-xs">caught nothing</div>}
								</td>
								<td>
									<RateCell at={at} count={row.culprits} before={row.before} tone={row.tone} />
								</td>
							</tr>
						))}
					</tbody>
				</Table>

				<h4>Risk tiers</h4>
				<Table>
					<thead>
						<tr>
							<th>Tier</th>
							<th>Merged</th>
							<th>Cost</th>
							<th>Culprits</th>
						</tr>
					</thead>
					<tbody>
						{r.tiers.map((row) => (
							<tr>
								<td>
									<Badge tone={riskTone(row.tier)}>{row.label}</Badge>
								</td>
								<td>
									<Num at={at} count={row.merged} />
								</td>
								<td>
									<Num at={at} count={row.cost} />
								</td>
								<td>
									<RateCell at={at} count={row.culprits} before={row.before} tone={row.tone} />
								</td>
							</tr>
						))}
					</tbody>
				</Table>

				<h4 id="low">Low paths</h4>
				{r.problems.map((p) => (
					<Callout tone="danger">
						{p.repository}'s risk file cannot be read: {p.problems.join("; ")}
					</Callout>
				))}
				{r.low.length === 0 ? (
					<p class="text-muted">No repository you can read has its low paths indexed yet.</p>
				) : (
					<ul class="items">
						{r.low.map((row) => (
							<li id={lowAnchor(row)}>
								<div class="flex items-center gap-2">
									<Dot tone={row.tone} />
									<b class="min-w-0 wrap-anywhere">
										{row.repository} <code>{row.pattern}</code>
									</b>
									{row.builtIn && <Badge tone="neutral">built in</Badge>}
								</div>
								<div class="meta">{row.reason}</div>
								<div>
									<Num at={at} count={row.merged} /> merged, <Num at={at} count={row.own} /> on its own, culprits{" "}
									<span class={INK[row.tone]}>
										<Num at={at} count={row.culprits} />
									</span>
									; the {when} before: {row.before}
								</div>
								{row.flagged && (
									<Callout tone="danger">
										<ReturnPrompt at={at} row={row} maintains={maintains.has(row.repositoryId)} />
									</Callout>
								)}
							</li>
						))}
					</ul>
				)}
				{r.unread.amount > 0 && (
					<p class="meta">
						Merged low PRs counted under no low path, as their paths are unread: <Num at={at} count={r.unread} />.
					</p>
				)}
			</section>

			<section id="cost">
				<Head title="Where cost and time go" />
				<Axes at={at} rows={r.cost} />
				{r.advising.length > 0 && (
					<>
						<h4>Advising stuck agents</h4>
						<Axes at={at} rows={r.advising} />
					</>
				)}
				{r.spend.length > 1 && (
					<>
						<h4>Recorded spend by repository, most first</h4>
						<BarList
							name="Share of the largest repository's spend"
							rows={r.spend.map((s) => ({
								label: <a href={factoryHref({ days, repository: s.repository })}>{s.repository}</a>,
								value: s.value,
								amount: s.amount,
							}))}
						/>
					</>
				)}
				<h4>Where the time goes, most first</h4>
				{r.time.length === 0 ? (
					<p class="text-muted">No time recorded.</p>
				) : (
					<BarList
						name="Share of the largest kind of time"
						rows={r.time.map((row) => ({
							label: row.label,
							value: <Num at={at} count={row.now} />,
							amount: row.now.amount,
							detail: (
								<>
									<Delta now={row.now.amount} before={row.history ? row.before.amount : null} better={COST_BETTER} />
									{row.history && (
										<span class="text-xs text-muted">
											before <Num at={at} count={row.before} />
										</span>
									)}
								</>
							),
						}))}
					/>
				)}
			</section>

			<Card id="shipped">
				<Head
					title="What shipped"
					href={r.shipped.count.amount > 0 ? href(at, r.shipped.count.set) : undefined}
					link={`Browse all ${r.shipped.count.amount} →`}
				/>
				<p class="flex flex-wrap items-center gap-x-2 gap-y-1">
					<span class="text-3xl font-semibold tracking-tight tabular-nums">
						<Num at={at} count={r.shipped.count} />
					</span>
					<span class="text-muted">merged</span>
					<Delta now={r.shipped.count.amount} before={beforeOf(r.shipped)} better="up" />
					<span class="text-sm text-muted">
						culprits <Num at={at} count={r.shipped.culprits} />
					</span>
				</p>
				{r.shipped.count.amount === 0 ? (
					<p class="text-muted">Nothing merged.</p>
				) : (
					<div class="grid gap-x-8 sm:grid-cols-3">
						<div>
							<h4>By risk tier</h4>
							<Bar
								label="Merged PRs by risk tier"
								segments={r.tiers.map((t) => ({ value: t.merged.amount, tone: riskTone(t.tier), label: t.label }))}
							/>
							<Legend
								at={at}
								parts={r.tiers.map((t) => ({ tone: riskTone(t.tier), label: t.label, count: t.merged }))}
							/>
						</div>
						<div>
							<h4>By size</h4>
							<Bar
								label="Merged PRs by size"
								segments={r.shipped.sizes.map((s) => ({
									value: s.count.amount,
									tone: s.size === null ? "neutral" : sizeTone(s.size),
									label: s.size ?? "Unsized",
								}))}
							/>
							<Legend
								at={at}
								parts={r.shipped.sizes.map((s) => ({
									tone: s.size === null ? "neutral" : sizeTone(s.size),
									label: s.size ?? "Unsized",
									count: s.count,
								}))}
							/>
						</div>
						<div>
							<h4>How it landed</h4>
							<Bar
								label="Merged PRs by how they landed"
								segments={r.shipped.landings.map((l, i) => ({
									value: l.count.amount,
									tone: LANDING_TONES[i] ?? "neutral",
									label: l.label,
								}))}
							/>
							<Legend
								at={at}
								parts={r.shipped.landings.map((l, i) => ({
									tone: LANDING_TONES[i] ?? "neutral",
									label: l.label,
									count: l.count,
								}))}
							/>
						</div>
					</div>
				)}
			</Card>

			<Card id="metrics">
				<Head title="CI metrics" href={metricsHref({ repository: r.repository })} link="Browse every series →" />
				<p class="meta">
					Read from each repository's <code>kixel-metrics</code> artifacts as its CI runs finish, over the last{" "}
					{RECENT_DAYS} days.
				</p>
				{metrics.length === 0 ? (
					<p class="text-muted">No repository you can read uploaded metrics in the last {RECENT_DAYS} days.</p>
				) : (
					<Table>
						<thead>
							<tr>
								<th>Repository</th>
								<th>Series</th>
								<th>Flagged</th>
							</tr>
						</thead>
						<tbody>
							{metrics.map((g) => (
								<tr>
									<td class="min-w-32 wrap-anywhere">
										<a href={metricsHref({ repository: g.repository })}>{g.repository}</a>
									</td>
									<td>
										{g.main.toLocaleString("en-US")}
										{g.others > 0 && (
											<div class="text-xs text-muted">+{g.others.toLocaleString("en-US")} on branches</div>
										)}
									</td>
									<td>
										{g.unread + g.unreadOthers === 0 ? (
											<span class="text-faint">Nothing</span>
										) : (
											<div class="flex flex-wrap gap-1.5">
												{g.unread > 0 && <Badge tone="danger">{g.unread} unread on default</Badge>}
												{g.unreadOthers > 0 && <Badge tone="warning">{g.unreadOthers} unread on branches</Badge>}
											</div>
										)}
									</td>
								</tr>
							))}
						</tbody>
					</Table>
				)}
			</Card>
		</>
	);
}

/** What merged the period before, as a comparison takes it: null when it has no history. */
const beforeOf = (shipped: Shipped) => (shipped.history ? shipped.before.amount : null);

/** Each landing's tone, in `LANDINGS` order: low blue, the control plane violet, a tap green, a pick elsewhere gray. */
const LANDING_TONES: Tone[] = ["info", "accent", "success", "neutral"];

/** The days the metrics pages look back. */
const RECENT_DAYS = RECENT / (24 * 60 * 60 * 1000);

/** How many PRs one page of a number's drill-down lists. */
export const PULLS = 50;

/** One PR behind a number, its size, tier, and whether it was a culprit first, then its summary; a breakage as the page lists it. */
function PullLine(props: { line: Line; slugs: Map<string, string> }) {
	const { line: l } = props;
	if (l.broke !== null)
		return (
			<Broke
				b={l.broke.b}
				low={l.broke.low}
				reviewers
				attributed={l.pull}
				slug={props.slugs.get(l.broke.b.repository.toLowerCase())}
			/>
		);
	const slug = l.repository === null ? undefined : props.slugs.get(l.repository.toLowerCase());
	const url = slug && l.number !== null ? itemPath(slug, l.number) : l.url;
	const pull = l.pull;
	const size = pull === null ? undefined : SIZES.find((s) => s === pull.size);
	return (
		<li>
			{pull !== null && (
				<div class="mb-1 flex flex-wrap items-center gap-1.5">
					{size !== undefined && <SizeBadge size={size} />}
					<RiskBadge tier={pull.tier} />
					{pull.culprit && <Badge tone="danger">Culprit</Badge>}
					{pull.merged === null && <Badge tone="neutral">Closed unmerged</Badge>}
				</div>
			)}
			{url === null ? l.title : <a href={url}>{l.title}</a>}
			<div class="meta">
				{l.value}
				{pull !== null && pull.merged !== null && ` · ${landed(pull)}`}
			</div>
			{pull && <Writers pull={pull} />}
			{pull && (
				<div class="text-sm">
					<LocalReviewers reviews={pull.reviewers ?? []} rounds={pull.rounds} />
				</div>
			)}
			{pull?.summary && <Markdown text={pull.summary} base={source(pull.repository)} class="text-sm" />}
		</li>
	);
}

/** One writer as its harness, model, effort, and arm, or an unknown model for spend no model carries. */
function writerName(w: Writer): string {
	const model = w.model === null ? `${w.harness}, model unknown` : [w.model, w.effort ?? "effort unknown"].join(" ");
	return w.arm === null ? model : `${model}, arm ${w.arm}`;
}

/**
 * Who wrote a closed PR, as its sessions record it, each model's share of their spend when several did, and what the
 * PRs that fixed it cost.
 */
function Writers(props: { pull: Closed }) {
	const { writers, rework } = props.pull;
	const total = writers.reduce((sum, w) => sum + w.cost, 0);
	const complete = writers.every((w) => w.complete);
	return (
		<div class="text-sm">
			{writers.length === 0 ? (
				<span class="text-muted">No writing session recorded</span>
			) : writers.length === 1 ? (
				<>Written by {writerName(writers[0] as Writer)}</>
			) : (
				<>
					Mixed writers:{" "}
					{writers.map((w) => `${writerName(w)} ${total > 0 ? Math.round((w.cost / total) * 100) : 0}%`).join(" · ")}
				</>
			)}
			{writers.length > 0 && <span class="text-muted"> · {`${complete ? "" : "at least "}${usd(total)}`}</span>}
			{rework !== null && (
				<span class="text-danger-ink"> · {`${rework.complete ? "" : "at least "}${usd(rework.cost)}`} to fix</span>
			)}
		</div>
	);
}

/** The page listing the PRs behind one number, `PULLS` a page. */
export function Pulls(props: { set: PullSet; at: At; id: string; page: number; slugs: Map<string, string> }) {
	const { set, at } = props;
	const pages = Math.ceil(set.lines.length / PULLS);
	return (
		<>
			<h2>
				{set.title} <span class="font-normal text-muted tabular-nums">{set.lines.length}</span>
			</h2>
			<p>
				<a href={factoryHref(at)}>← Back to the factory</a>
				{at.repository !== null && <span class="text-muted"> · {at.repository}</span>}
			</p>
			{set.lines.length === 0 ? (
				<p class="text-muted">None.</p>
			) : (
				<ul class="items">
					{set.lines.slice(props.page * PULLS, (props.page + 1) * PULLS).map((l) => (
						<PullLine line={l} slugs={props.slugs} />
					))}
				</ul>
			)}
			<Pager
				path="/factory/pulls"
				query={{ ...scopeQuery(at), until: String(at.until), set: props.id }}
				page={props.page}
				pages={pages}
			/>
		</>
	);
}
