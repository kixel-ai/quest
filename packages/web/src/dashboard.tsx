import { questBranch } from "@kixel-ai/quest-core/core";
import type { Child } from "hono/jsx";
import { Access } from "./access";
import * as coverage from "./coverage";
import * as fanout from "./fanout";
import { GITHUB } from "./github";
import { QUEUES, type Queue } from "./inbox";
import { QUEST_STATE } from "./milestones";
import {
	type Anomalies,
	healthy,
	type Counts as InboxCounts,
	none as noInbox,
	type Pulse,
	type Tally,
	waiting,
} from "./overview";
import { itemPath, questPath } from "./slugs";
import { Badge, Delta, Failure, Live, Table, Tile, Tiles, type Tone } from "./ui/kit";
import { Markdown, source } from "./ui/markdown";
import { FAILURE, VISIBLE } from "./visible";

// Every count and list reads only the index in D1, and only the repositories the person can read on GitHub.

/** A quest's state, each quest in exactly one: someone holds it, it waits on someone, it can start, or it cannot. */
export const QUEST_STATES = ["claimed", "waiting", "ready", "blocked"] as const;
export type QuestState = (typeof QUEST_STATES)[number];

/** A pull request's state, each in exactly one, furthest along first. */
export const PULL_STATES = ["queued", "dropped", "picked", "reviewed", "review", "waiting", "draft"] as const;
export type PullState = (typeof PULL_STATES)[number];

const QUEST_LABELS: Record<QuestState, string> = {
	claimed: "claimed",
	waiting: "waiting",
	ready: "ready",
	blocked: "blocked",
};

const PULL_LABELS: Record<PullState, string> = {
	queued: "queued",
	dropped: "dropped",
	picked: "picked",
	reviewed: "reviewed",
	review: "in review",
	waiting: "handed back",
	draft: "draft",
};

/** An open pull request's stage, each in exactly one: still a draft, ready, or on its way into the base. */
export const OPEN_STAGES = ["draft", "ready", "merging"] as const;
export type OpenStage = (typeof OPEN_STAGES)[number];

/**
 * The lists the stuck counts open: what the queue dropped, and claims by quiet. What waits on the person is the
 * inbox's, which counts it the one way.
 */
export const STUCK = ["dropped", "quiet"] as const;
export type Stuck = (typeof STUCK)[number];

const STUCK_LABELS: Record<Stuck, string> = {
	dropped: "dropped from the queue",
	quiet: "quiet claims",
};

const STUCK_TITLES: Record<Stuck, string> = {
	dropped: "Dropped from the queue",
	// Quest sets no age at which a claim goes quiet, so every claim its starter holds is listed by its last activity.
	quiet: "Claims, quietest first",
};

// A queue entry supersedes the last drop, which stands until then; a drop outranks the draft its fixer may make it.
const PULL_STATE = `CASE WHEN p.merge_queue IS NOT NULL THEN 'queued' WHEN p.landing_stopped IS NOT NULL THEN 'dropped'
	WHEN p.auto_merge IS NOT NULL THEN 'picked' WHEN p.draft = 1 AND p.handed_back = 1 THEN 'waiting'
	WHEN p.draft = 1 THEN 'draft'
	WHEN json_extract(p.review_record, '$.state') IN ('current', 'diff-identical') THEN 'reviewed' ELSE 'review' END`;

// Merging covers both ways a PR waits to land: in the merge queue, or picked with auto-merge until its checks pass.
const OPEN_STAGE = `CASE WHEN p.merge_queue IS NOT NULL OR p.auto_merge IS NOT NULL THEN 'merging'
	WHEN p.draft = 1 THEN 'draft' ELSE 'ready' END`;

/** A repository the person can read. */
export interface Repo {
	id: number;
	owner: string;
	name: string;
	defaultBranch: string;
	error: string | null;
	indexed: boolean;
}

/** How many quests and pull requests are in each state, open PRs by stage, and open issues no quest tracks. */
export interface Counts {
	quests: Record<QuestState, number>;
	pulls: Record<PullState, number>;
	open: Record<OpenStage, number>;
	issues: number;
}

/** The home page's numbers: every repository's counts and their total, and how many are stuck. */
export interface Summary {
	repos: { repo: Repo; counts: Counts }[];
	total: Counts;
	stuck: Record<Stuck, number>;
}

function empty(): Counts {
	return {
		quests: Object.fromEntries(QUEST_STATES.map((s) => [s, 0])) as Record<QuestState, number>,
		pulls: Object.fromEntries(PULL_STATES.map((s) => [s, 0])) as Record<PullState, number>,
		open: Object.fromEntries(OPEN_STAGES.map((s) => [s, 0])) as Record<OpenStage, number>,
		issues: 0,
	};
}

interface RepoRow {
	id: number;
	owner: string;
	name: string;
	default_branch: string;
	error: string | null;
	indexed_at: number | null;
}

function toRepo(row: RepoRow): Repo {
	return {
		id: row.id,
		owner: row.owner,
		name: row.name,
		defaultBranch: row.default_branch,
		error: row.error,
		indexed: row.indexed_at !== null,
	};
}

/** The repository the person can read by the row its `owner/name` resolves to, or null for one they cannot or none. */
export async function repo(env: Env, person: number, fullName: string): Promise<Repo | null> {
	const [owner, name, ...rest] = fullName.split("/");
	if (!owner || !name || rest.length > 0) return null;
	const row = await env.DB.prepare(
		`SELECT id, owner, name, default_branch, ${FAILURE} AS error, indexed_at FROM repositories r
		WHERE ${VISIBLE} AND owner = ?2 COLLATE NOCASE AND name = ?3 COLLATE NOCASE`,
	)
		.bind(person, owner, name)
		.first<RepoRow>();
	return row && toRepo(row);
}

/** Every count the home page shows, for the person. */
export async function summary(env: Env, person: number): Promise<Summary> {
	const { results: readable } = await env.DB.prepare(
		`SELECT id, owner, name, default_branch, ${FAILURE} AS error, indexed_at FROM repositories r
		WHERE ${VISIBLE} ORDER BY owner COLLATE NOCASE, name COLLATE NOCASE`,
	)
		.bind(person)
		.all<RepoRow>();
	// Each repository's counts from its own index, read in parallel.
	const parts = await fanout.latest(env, { name: "summary", person }, readable, (db) =>
		db.batch([
			db.prepare(`SELECT ${QUEST_STATE} AS state, COUNT(*) AS n FROM quests q WHERE q.kind = 'quest' GROUP BY 1`),
			db.prepare(`SELECT ${PULL_STATE} AS state, COUNT(*) AS n FROM pulls p GROUP BY 1`),
			db.prepare(
				`SELECT (SELECT COUNT(*) FROM quests q WHERE q.claimed = 1 AND q.claim_url IS NULL)
				+ (SELECT COUNT(*) FROM pulls p WHERE ${PULL_STATE} = 'draft') AS n`,
			),
			db.prepare(`SELECT ${OPEN_STAGE} AS state, COUNT(*) AS n FROM pulls p GROUP BY 1`),
			db.prepare("SELECT COUNT(*) AS n FROM issues"),
		]),
	);
	const total = empty();
	let quiet = 0;
	const repos = readable.map((row, i) => {
		const [quests, pulls, stuck, open, issues] = parts[i] ?? [];
		const counts = empty();
		for (const { state, n } of (quests?.results ?? []) as { state: QuestState; n: number }[]) {
			counts.quests[state] = n;
			total.quests[state] += n;
		}
		for (const { state, n } of (pulls?.results ?? []) as { state: PullState; n: number }[]) {
			counts.pulls[state] = n;
			total.pulls[state] += n;
		}
		for (const { state, n } of (open?.results ?? []) as { state: OpenStage; n: number }[]) {
			counts.open[state] = n;
			total.open[state] += n;
		}
		counts.issues = (issues?.results[0] as { n: number } | undefined)?.n ?? 0;
		total.issues += counts.issues;
		quiet += (stuck?.results[0] as { n: number } | undefined)?.n ?? 0;
		return { repo: toRepo(row), counts };
	});
	return { repos, total, stuck: { dropped: total.pulls.dropped, quiet } };
}

/** A `## Waiting` item, as the index keeps it. */
interface Wait {
	party: string;
	text: string;
}

/** One row of a list: a quest or a pull request, and what to say about it. */
export interface Item {
	repo: string;
	title: string;
	url: string;
	/** What it is waiting on, why it was dropped, or how long it has been quiet. */
	notes: string[];
	/** Where its notes' links resolve from: the quest file they came from, or the repository for a PR's. */
	base: string;
}

/**
 * A list behind a number: quests of a state, in one milestone when it names one (empty for those outside any), PRs of a
 * state or open ones of a stage, open issues no quest tracks, or a stuck kind.
 */
export type ListKind =
	| { kind: "quest"; state: QuestState; milestone?: string }
	| { kind: "pull"; state: PullState }
	| { kind: "open"; state: OpenStage }
	| { kind: "issue" }
	| { kind: Stuck };

interface QuestRow {
	owner: string;
	name: string;
	default_branch: string;
	slug: string | null;
	path: string;
	title: string | null;
	waits: string;
	claim_url: string | null;
}

/** Where a row's repository is, which D1 lists beside its index's rows. */
type Located = Pick<QuestRow, "owner" | "name" | "default_branch" | "slug">;

interface PullRow {
	owner: string;
	name: string;
	slug: string | null;
	number: number;
	title: string;
	url: string;
	author: string | null;
	updated_at: string;
	waits: string;
	checks: string;
	landing_stopped: string | null;
}

/**
 * A quest's file at `ref`, its default branch unless named, on its repository's site. The ref is one encoded segment,
 * so a Markdown base cut after it keeps a branch such as `release/v1` whole.
 */
function blob(row: QuestRow, ref = row.default_branch): string {
	const path = row.path.split("/").map(encodeURIComponent).join("/");
	return `${GITHUB}/${row.owner}/${row.name}/blob/${encodeURIComponent(ref)}/${path}`;
}

/** How long ago `at` was, as Quest says it. */
export function ago(now: number, at: number): string {
	const minutes = Math.max(0, Math.floor((now - at) / 60_000));
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 48) return `${hours}h ago`;
	return `${Math.floor(hours / 24)}d ago`;
}

function waitNotes(waits: string): string[] {
	return (JSON.parse(waits) as Wait[]).map((w) => `${w.party}: ${w.text}`);
}

/** A repository's name, linking its GitHub page. */
function RepoName(props: { row: { repo: string }; class?: string }) {
	const { row } = props;
	return (
		<a href={`${GITHUB}/${row.repo}`} class={props.class}>
			{row.repo}
		</a>
	);
}

function questItem(row: QuestRow, notes: string[]): Item {
	return {
		repo: `${row.owner}/${row.name}`,
		title: row.title ?? row.path,
		url: row.slug ? questPath(row.slug, row.path) : blob(row),
		notes,
		base: blob(row),
	};
}

function pullItem(row: PullRow, notes: string[]): Item {
	return {
		repo: `${row.owner}/${row.name}`,
		title: `#${row.number} ${row.title}`,
		url: row.slug ? itemPath(row.slug, row.number) : row.url,
		notes,
		base: source(`${row.owner}/${row.name}`),
	};
}

function dropNotes(row: PullRow): string[] {
	const stopped = row.landing_stopped && (JSON.parse(row.landing_stopped) as { reason: string; actor: string });
	const failing = (JSON.parse(row.checks) as { failing: { name: string }[] }).failing.map((c) => c.name);
	return [
		...(stopped ? [`dropped: ${stopped.reason.replaceAll("_", " ")} (by ${stopped.actor})`] : []),
		...(failing.length > 0 ? [`failing: ${failing.join(", ")}`] : []),
	];
}

interface IssueRow {
	owner: string;
	name: string;
	number: number;
	title: string;
	url: string;
	author: string | null;
	created_at: string;
}

const QUEST_COLUMNS = "q.path, q.title, q.waits, q.claim_url";
const PULL_COLUMNS = "p.number, p.title, p.url, p.author, p.updated_at, p.waits, p.checks, p.landing_stopped";

/** The items behind a number, in one repository or every one the person can read. */
export async function list(env: Env, person: number, which: ListKind, repo: Repo | null, now: number): Promise<Item[]> {
	const repos = await fanout.repositories(env, person, Access.read, repo?.id ?? null);
	// ?1 is the state, for a list of one.
	const state = "state" in which ? which.state : null;
	/** Each repository's rows `select` reads, in the order it lists them, as `owner, name` order and each one's own. */
	const read = async <T,>(select: string, more: unknown[] = []) =>
		(
			await fanout.each(env, repos, async (db, r) =>
				(
					await db
						.prepare(select)
						.bind(...(state === null ? [] : [state]), ...more)
						.all<T>()
				).results.map((row) => ({
					...row,
					owner: r.owner,
					name: r.name,
					default_branch: r.default_branch,
					slug: r.slug,
				})),
			)
		).flat();
	const quests = (where: string, more: unknown[] = []) =>
		read<Omit<QuestRow, keyof Located>>(`SELECT ${QUEST_COLUMNS} FROM quests q WHERE ${where} ORDER BY q.path`, more);
	const pulls = (where: string) =>
		read<Omit<PullRow, keyof Located>>(`SELECT ${PULL_COLUMNS} FROM pulls p WHERE ${where} ORDER BY p.number`);
	const quiet = (row: PullRow) => `last active ${ago(now, Date.parse(row.updated_at))}`;

	switch (which.kind) {
		case "quest":
			// ?2 is the milestone, or null for every one; empty for the quests outside any. It is matched as a literal prefix,
			// since a directory may hold a character GLOB reads as a pattern.
			return (
				await quests(
					`q.kind = 'quest' AND ${QUEST_STATE} = ?1 AND (?2 IS NULL OR CASE WHEN ?2 = '' THEN q.path NOT GLOB 'quest/*/*'
						ELSE substr(q.path, 1, length(?2) + 7) = 'quest/' || ?2 || '/' END)`,
					[which.milestone ?? null],
				)
			).map((row) =>
				questItem(row, [
					...(row.claim_url ? [`claimed by ${row.claim_url}`] : []),
					...(which.state === "waiting" ? waitNotes(row.waits) : []),
				]),
			);
		case "pull":
			return (await pulls(`${PULL_STATE} = ?1`)).map((row) =>
				pullItem(row, [
					...(row.author ? [`by ${row.author}`] : []),
					...(which.state === "dropped" ? dropNotes(row) : []),
					...(which.state === "waiting" ? waitNotes(row.waits) : []),
					...(which.state === "draft" ? [quiet(row)] : []),
				]),
			);
		case "open":
			return (await pulls(`${OPEN_STAGE} = ?1`)).map((row) =>
				pullItem(row, [...(row.author ? [`by ${row.author}`] : []), quiet(row)]),
			);
		case "issue":
			return (
				await read<Omit<IssueRow, "owner" | "name">>(
					"SELECT number, title, url, author, created_at FROM issues ORDER BY number",
				)
			).map((row) => ({
				repo: `${row.owner}/${row.name}`,
				title: `#${row.number} ${row.title}`,
				url: row.url,
				notes: [`opened ${ago(now, Date.parse(row.created_at))}${row.author ? ` by ${row.author}` : ""}`],
				base: source(`${row.owner}/${row.name}`),
			}));
		case "dropped":
			return (await pulls(`${PULL_STATE} = 'dropped'`)).map((row) => pullItem(row, dropNotes(row)));
		case "quiet": {
			// A claim with no open PR shows no activity at all, so it comes first; then drafts by their last activity.
			const [claims, drafts] = await Promise.all([
				quests("q.claimed = 1 AND q.claim_url IS NULL"),
				pulls(`${PULL_STATE} = 'draft'`),
			]);
			return [
				...claims.map((row) => ({
					...questItem(row, ["claimed by its branch, with no open PR"]),
					url: `${GITHUB}/${row.owner}/${row.name}/tree/${questBranch(row.path).split("/").map(encodeURIComponent).join("/")}`,
				})),
				...drafts
					.sort((a, b) => (a.updated_at < b.updated_at ? -1 : a.updated_at > b.updated_at ? 1 : a.number - b.number))
					.map((row) => pullItem(row, [...(row.author ? [`by ${row.author}`] : []), quiet(row)])),
			];
		}
	}
}

/** Parses a list's query, or null when it names no list. */
export function parseList(kind: string | undefined, state: string | undefined, milestone?: string): ListKind | null {
	// A milestone is one directory under `quest/`.
	if (milestone !== undefined && (kind !== "quest" || milestone.includes("/"))) return null;
	if (kind === "quest" && QUEST_STATES.includes(state as QuestState))
		return { kind, state: state as QuestState, ...(milestone === undefined ? {} : { milestone }) };
	if (kind === "pull" && PULL_STATES.includes(state as PullState)) return { kind, state: state as PullState };
	if (kind === "open" && OPEN_STAGES.includes(state as OpenStage)) return { kind, state: state as OpenStage };
	if (kind === "issue" && state === undefined) return { kind };
	if (state === undefined && STUCK.includes(kind as Stuck)) return { kind: kind as Stuck };
	return null;
}

function href(which: ListKind, repo: Repo | null): string {
	return listHref(which, repo && `${repo.owner}/${repo.name}`);
}

/** Where a list is, in the repository `owner/name` or all. */
export function listHref(which: ListKind, repo: string | null): string {
	const query = new URLSearchParams({ kind: which.kind });
	if ("state" in which) query.set("state", which.state);
	if ("milestone" in which && which.milestone !== undefined) query.set("milestone", which.milestone);
	if (repo) query.set("repo", repo);
	return `/list?${query}`;
}

/** What a list is called. */
export function title(which: ListKind, repo: Repo | null): string {
	const where = repo ? ` in ${repo.owner}/${repo.name}` : "";
	if (which.kind === "quest") {
		const milestone =
			which.milestone === undefined ? "" : which.milestone === "" ? " outside any milestone" : ` in ${which.milestone}`;
		return `Quests ${QUEST_LABELS[which.state]}${milestone}${where}`;
	}
	if (which.kind === "pull") return `Pull requests ${PULL_LABELS[which.state]}${where}`;
	if (which.kind === "open") return `Open pull requests ${which.state}${where}`;
	if (which.kind === "issue") return `Open issues without the quest label${where}`;
	return `${STUCK_TITLES[which.kind]}${where}`;
}

function Count(props: { n: number; label: string; href: string }) {
	return (
		<a
			class={`count inline-flex items-baseline gap-1 rounded-md px-1.5 py-0.5 whitespace-nowrap no-underline hover:bg-sunken hover:no-underline ${props.n === 0 ? "text-faint" : "text-fg"}`}
			href={props.href}
		>
			<b class="tabular-nums">{props.n}</b> <span class={props.n === 0 ? "" : "text-muted"}>{props.label}</span>
		</a>
	);
}

/** Every state's count in total, each opening its list: the page's numbers that need no steering live here. */
function States(props: { summary: Summary }) {
	const { total, stuck } = props.summary;
	return (
		<details class="my-4 rounded-xl border border-line bg-surface px-4 py-3 shadow-xs">
			<summary class="text-sm font-medium text-muted">Every state, across repositories</summary>
			<div class="mt-3 flex flex-wrap items-baseline gap-x-1 gap-y-0.5">
				<span class="w-14 shrink-0 text-xs font-medium text-muted uppercase">Quests</span>
				{QUEST_STATES.map((state) => (
					<Count n={total.quests[state]} label={QUEST_LABELS[state]} href={href({ kind: "quest", state }, null)} />
				))}
			</div>
			<div class="mt-1 flex flex-wrap items-baseline gap-x-1 gap-y-0.5">
				<span class="w-14 shrink-0 text-xs font-medium text-muted uppercase">PRs</span>
				{PULL_STATES.map((state) => (
					<Count n={total.pulls[state]} label={PULL_LABELS[state]} href={href({ kind: "pull", state }, null)} />
				))}
			</div>
			<div class="mt-1 flex flex-wrap items-baseline gap-x-1 gap-y-0.5">
				<span class="w-14 shrink-0 text-xs font-medium text-muted uppercase">Claims</span>
				<Count n={stuck.quiet} label={STUCK_LABELS.quiet} href={href({ kind: "quiet" }, null)} />
			</div>
		</details>
	);
}

/** A price, as a lower bound when a session it sums reported its cost incomplete. */
function usd(n: number, complete = true): string {
	return `${complete ? "" : "≥"}$${n.toFixed(2)}`;
}

/** A share as a whole percentage, or none of none. */
function percent(part: number, of: number): string {
	return of === 0 ? "none merged" : `${Math.round((part / of) * 100)}%`;
}

/** The factory's last day against the day before, and its last week, each tile opening `/factory` for that span. */
function Strip(props: { pulse: Pulse; anomalies: Anomalies; maintainer: boolean }) {
	const { day, week } = props.pulse;
	const { queues, running, elsewhere } = props.anomalies;
	return (
		<Tiles>
			<Tile
				value={day.merged}
				label="merged in 24h"
				href="/factory?days=1"
				tone="success"
				detail={
					<>
						<Delta now={day.merged} before={day.history.pulls ? day.mergedBefore : null} better="up" />
						<span>7d {week.merged}</span>
					</>
				}
			/>
			<Tile
				value={day.broke}
				label="breakages found in 24h"
				href="/factory?days=1"
				tone="danger"
				detail={
					<>
						<Delta
							now={day.broke}
							before={coverage.has(day.history, coverage.SOURCES) ? day.brokeBefore : null}
							better="down"
						/>
						<span title="Culprits among the PRs merged in the last 7 days">
							{week.culprits} culprit{week.culprits === 1 ? "" : "s"} in 7d ({percent(week.culprits, week.merged)})
						</span>
					</>
				}
			/>
			<Tile
				value={usd(day.spend, day.complete)}
				label="spent in 24h at API list price"
				href="/factory?days=1"
				detail={
					<>
						{/* Lower bounds cannot be compared, so the move shows only between two whole prices. */}
						{!day.history.posts ? (
							<Delta now={day.spend} before={null} better="neither" />
						) : (
							day.complete && day.completeBefore && <Delta now={day.spend} before={day.spendBefore} better="neither" />
						)}
						<span>7d {usd(week.spend, week.complete)}</span>
					</>
				}
			/>
			{props.maintainer && (
				<Tile
					value={queues.length > 0 ? queues.length : running}
					label={
						queues.length > 0
							? `merge queue${queues.length === 1 ? "" : "s"} broken`
							: `merge queue${running === 1 ? "" : "s"} running`
					}
					href="/queue"
					tone={queues.length > 0 ? "danger" : running > 0 ? "success" : "neutral"}
					detail={
						queues.length > 0 || elsewhere > 0 ? (
							<>
								{queues.length > 0 && <span>{running} running</span>}
								{elsewhere > 0 && (
									<span title="Their bases' queues are another app's, which this one leaves alone">
										{elsewhere} on another app's queue
									</span>
								)}
							</>
						) : undefined
					}
				/>
			)}
		</Tiles>
	);
}

const QUEUE_LABELS: Record<Queue, string> = {
	merge: "ready to merge",
	decisions: "decisions",
	actions: "actions at your PC",
	forks: "asked by forks",
};

const QUEUE_TONES: Record<Queue, Tone> = { merge: "success", decisions: "info", actions: "warning", forks: "neutral" };

/** Where `/inbox` opens a queue's tab, in one repository or all. */
function inboxHref(queue: Queue, repo: string | null): string {
	return `/inbox?${new URLSearchParams(repo === null ? { tab: queue } : { tab: queue, repo })}`;
}

/** What waits on the person, by the inbox's queues, as `/inbox` counts them. */
function Waiting(props: { tally: Tally }) {
	const { total } = props.tally;
	return (
		<section aria-labelledby="waiting">
			<h3 id="waiting" class="mt-6 mb-0 flex items-baseline gap-2">
				<a href="/inbox" class="text-fg">
					Waiting on you
				</a>
				<span class="font-normal text-muted tabular-nums">{waiting(total)}</span>
			</h3>
			<Tiles>
				{QUEUES.map((queue) => (
					<Tile
						value={total[queue]}
						label={QUEUE_LABELS[queue]}
						href={inboxHref(queue, null)}
						tone={QUEUE_TONES[queue]}
					/>
				))}
			</Tiles>
		</section>
	);
}

/** One thing that needs steering: what it is, then its detail and where to act on it. */
function Alert(props: { tone: Tone; title: Child; children?: Child }) {
	return (
		<li class="my-0 flex gap-3 py-3">
			<span
				aria-hidden="true"
				class={`mt-1.5 size-2.5 shrink-0 rounded-full ${props.tone === "danger" ? "bg-danger" : "bg-warning"}`}
			/>
			<div class="min-w-0 flex-1 text-sm">
				<p class="my-0 font-medium text-fg">{props.title}</p>
				{props.children && <div class="mt-0.5 text-muted">{props.children}</div>}
			</div>
		</li>
	);
}

/** Everything that needs attention, left out entirely when nothing is. */
function Attention(props: { anomalies: Anomalies; dropped: number; now: number }) {
	const { anomalies: a, dropped, now } = props;
	if (healthy(a) && dropped === 0) return null;
	return (
		<section aria-labelledby="attention" class="my-4 rounded-xl border border-danger-line bg-surface px-4 shadow-xs">
			<h3 id="attention" class="mt-3 mb-0 text-base text-danger-ink">
				Needs attention
			</h3>
			<ul class="my-0 list-none divide-y divide-line ps-0">
				{a.queues.map((q) => (
					<Alert
						tone="danger"
						title={<a href="/queue">{`${q.repository}'s merge queue into ${q.base} is not running`}</a>}
					>
						<Failure error={q.error} />
						<span class="text-xs">Last tried {ago(now, q.at)}</span>
					</Alert>
				))}
				{a.reads.map((r) => (
					<Alert tone="danger" title={<>Reading {r.repository} fails, so its counts may be stale</>}>
						{r.error !== null && <Failure error={r.error} />}
						{r.since !== null && <span class="text-xs">Failing since {ago(now, r.since)}</span>}
					</Alert>
				))}
				{dropped > 0 && (
					<Alert
						tone="warning"
						title={
							<a href={href({ kind: "dropped" }, null)}>
								{dropped} pull request{dropped === 1 ? "" : "s"} dropped from the queue
							</a>
						}
					/>
				)}
				{a.low.map((c) => (
					<Alert
						tone="warning"
						title={
							<a href={`${factoryOf(c.repository)}#low`}>
								{c.repository}'s low changes under <code>{c.name}</code> {c.first ? "broke" : "break more often"}
							</a>
						}
					>
						Culprits {c.rate} in the last 7 days,{" "}
						{c.first ? "with none merged the week before to compare." : `against ${c.before} the week before.`}
					</Alert>
				))}
			</ul>
		</section>
	);
}

/** One repository's row of the health table: what waits in its inbox, and its PRs and quests that need steering. */
interface Row {
	repo: string;
	repoState: Repo | null;
	inbox: InboxCounts;
	counts: Counts;
}

/** A column of the health table: its heading, its group, how a row's count is read, and where the count opens. */
interface Column {
	label: string;
	short: string;
	group: "Inbox" | "Pull requests" | "Quests";
	of: (row: Pick<Row, "inbox" | "counts">) => number;
	href: (repo: string | null) => string;
	tone: Tone;
}

const COLUMNS: Column[] = [
	...QUEUES.map(
		(queue): Column => ({
			label: QUEUE_LABELS[queue],
			short: { merge: "Merge", decisions: "Decide", actions: "Act", forks: "Forks" }[queue],
			group: "Inbox",
			of: (row) => row.inbox[queue],
			href: (repo) => inboxHref(queue, repo),
			tone: QUEUE_TONES[queue],
		}),
	),
	...(
		[
			["dropped", "Dropped", "danger"],
			["waiting", "Handed back", "warning"],
			["review", "In review", "neutral"],
		] as const
	).map(
		([state, short, tone]): Column => ({
			label: PULL_LABELS[state],
			short,
			group: "Pull requests",
			of: (row) => row.counts.pulls[state],
			href: (repo) => listHref({ kind: "pull", state }, repo),
			tone,
		}),
	),
	...(
		[
			["claimed", "Claimed"],
			["ready", "Ready"],
		] as const
	).map(
		([state, short]): Column => ({
			label: QUEST_LABELS[state],
			short,
			group: "Quests",
			of: (row) => row.counts.quests[state],
			href: (repo) => listHref({ kind: "quest", state }, repo),
			tone: "neutral",
		}),
	),
];

/** One repository's factory page, over the week the home page's flags judge. */
const factoryOf = (repo: string) => `/factory?${new URLSearchParams({ repo })}`;

/** How much a row needs steering, for its place: a failing read first, then what waits on someone, most first. */
function weight(row: Row): number {
	const steer = COLUMNS.filter((c) => c.group !== "Quests" && c.label !== PULL_LABELS.review).reduce(
		(sum, c) => sum + c.of(row),
		0,
	);
	return (row.repoState?.error ? 1e9 : 0) + steer;
}

/** Whether a row has nothing in any column and reads fine, so it folds away. */
function quiet(row: Row): boolean {
	return !row.repoState?.error && row.repoState?.indexed !== false && COLUMNS.every((c) => c.of(row) === 0);
}

/** One count cell: blank at zero, so only what needs steering shows; labelled on a phone, where rows become cards. */
function Cell(props: { column: Column; n: number; repo: string | null; total?: boolean }) {
	const { column, n } = props;
	if (n === 0) return <td class="text-end max-sm:hidden" />;
	const ink = props.total || column.tone === "neutral" ? "text-fg" : TONE_INK[column.tone];
	return (
		<td class="text-end max-sm:border-0 max-sm:p-0">
			<a
				href={column.href(props.repo)}
				title={`${n} ${column.label}`}
				class={`inline-flex items-baseline gap-1 rounded-md px-1.5 py-0.5 font-semibold no-underline hover:bg-sunken hover:no-underline max-sm:border max-sm:border-line max-sm:bg-sunken ${ink}`}
			>
				{n}
				<span class="text-xs font-normal text-muted sm:hidden">{column.label}</span>
			</a>
		</td>
	);
}

const TONE_INK: Record<Tone, string> = {
	neutral: "text-fg",
	success: "text-success-ink",
	warning: "text-warning-ink",
	danger: "text-danger-ink",
	info: "text-info-ink",
	accent: "text-accent-ink",
};

/** Each repository's attention items in one scannable table, zeros blank and quiet repositories folded away. */
function Health(props: { summary: Summary; tally: Tally }) {
	const { summary, tally } = props;
	const byName = new Map<string, Row>();
	for (const { repo, counts } of summary.repos) {
		const name = `${repo.owner}/${repo.name}`;
		byName.set(name, { repo: name, repoState: repo, counts, inbox: tally.repos.get(name) ?? noInbox() });
	}
	// A repository the person maintains that the index shows no counts for still gets its row, so the rows add up to
	// the inbox's total.
	for (const [name, inbox] of tally.repos)
		if (!byName.has(name)) byName.set(name, { repo: name, repoState: null, counts: empty(), inbox });
	const rows = [...byName.values()];
	if (rows.length === 0) return <p class="text-muted">No repositories you can read are indexed yet.</p>;
	const loud = rows.filter((row) => !quiet(row)).sort((a, b) => weight(b) - weight(a));
	const calm = rows.filter(quiet);
	const totals = { inbox: tally.total, counts: summary.total };
	const groups = ["Inbox", "Pull requests", "Quests"] as const;
	return (
		<section aria-labelledby="repositories">
			<h3 id="repositories">Repositories</h3>
			{loud.length === 0 ? (
				<p class="text-muted">Nothing in any repository needs steering.</p>
			) : (
				<Table>
					<thead class="max-sm:hidden">
						<tr>
							<th rowspan={2}>Repository</th>
							{groups.map((group) => (
								<th colspan={COLUMNS.filter((c) => c.group === group).length} class="border-b-0 pb-0 text-center">
									{group}
								</th>
							))}
						</tr>
						<tr>
							{COLUMNS.map((c) => (
								<th class="text-end whitespace-nowrap" title={c.label}>
									{c.short}
								</th>
							))}
						</tr>
					</thead>
					<tbody class="max-sm:block">
						{loud.map((row) => (
							<tr class="max-sm:my-2 max-sm:flex max-sm:flex-wrap max-sm:items-center max-sm:gap-1.5 max-sm:rounded-xl max-sm:border max-sm:border-line max-sm:bg-surface max-sm:p-3">
								<th
									scope="row"
									class="text-start align-top font-medium text-fg max-sm:block max-sm:w-full max-sm:border-0 max-sm:p-0"
								>
									<span class="flex flex-wrap items-center gap-1.5">
										<RepoName row={row} class="text-fg" />
										{row.repoState?.error ? (
											<Badge tone="danger">failing</Badge>
										) : row.repoState?.indexed === false ? (
											<Badge tone="info">indexing</Badge>
										) : null}
										{row.repoState !== null && (
											<a href={factoryOf(row.repo)} class="text-xs font-normal">
												Factory
											</a>
										)}
									</span>
								</th>
								{COLUMNS.map((c) => (
									<Cell column={c} n={c.of(row)} repo={row.repo} />
								))}
							</tr>
						))}
					</tbody>
					<tfoot class="max-sm:hidden">
						<tr>
							<th scope="row" class="text-start">
								All repositories
							</th>
							{COLUMNS.map((c) => (
								<Cell column={c} n={c.of(totals)} repo={null} total />
							))}
						</tr>
					</tfoot>
				</Table>
			)}
			{calm.length > 0 && (
				<details class="my-2 text-sm">
					<summary class="text-muted">
						{calm.length} {calm.length === 1 ? "repository needs" : "repositories need"} nothing
					</summary>
					<ul class="mt-2 flex list-none flex-wrap gap-x-3 gap-y-1 ps-0">
						{calm.map((row) => (
							<li class="my-0">
								<RepoName row={row} />
							</li>
						))}
					</ul>
				</details>
			)}
		</section>
	);
}

/** The backlog table's columns: open issues no quest tracks, then open PRs by stage, each opening its list. */
const BACKLOG: { label: string; title: string; of: (counts: Counts) => number; list: ListKind }[] = [
	{ label: "Untriaged", title: "open issues without the quest label", of: (c) => c.issues, list: { kind: "issue" } },
	...OPEN_STAGES.map((state) => ({
		label: { draft: "Draft", ready: "Ready", merging: "Merging" }[state],
		title: `open pull requests ${state}`,
		of: (c: Counts) => c.open[state],
		list: { kind: "open", state } as const,
	})),
];

/** One backlog count, linking its list, faint at zero. */
function BacklogCell(props: { n: number; title: string; href: string }) {
	return (
		<td class="text-end">
			<a
				href={props.href}
				title={`${props.n} ${props.title}`}
				class={`rounded-md px-1.5 py-0.5 tabular-nums no-underline hover:bg-sunken hover:no-underline ${props.n === 0 ? "text-faint" : "font-semibold text-fg"}`}
			>
				{props.n}
			</a>
		</td>
	);
}

/** Every repository's untriaged issues and open PRs by stage, whether or not anything needs steering. */
function Backlog(props: { summary: Summary }) {
	const { repos, total } = props.summary;
	if (repos.length === 0) return null;
	return (
		<section aria-labelledby="backlog">
			<h3 id="backlog">Backlog</h3>
			<Table>
				<thead>
					<tr>
						<th rowspan={2}>Repository</th>
						<th class="border-b-0 pb-0 text-end" title="Open issues without the quest label">
							Issues
						</th>
						<th colspan={OPEN_STAGES.length} class="border-b-0 pb-0 text-center">
							Open pull requests
						</th>
					</tr>
					<tr>
						{BACKLOG.map((c) => (
							<th class="text-end whitespace-nowrap" title={c.title}>
								{c.label}
							</th>
						))}
					</tr>
				</thead>
				<tbody>
					{repos.map(({ repo, counts }) => {
						const name = `${repo.owner}/${repo.name}`;
						return (
							<tr>
								<th scope="row" class="text-start font-medium">
									<RepoName row={{ repo: name }} class="text-fg" />
								</th>
								{BACKLOG.map((c) => (
									<BacklogCell n={c.of(counts)} title={c.title} href={listHref(c.list, name)} />
								))}
							</tr>
						);
					})}
				</tbody>
				{repos.length > 1 && (
					<tfoot>
						<tr>
							<th scope="row" class="text-start">
								All repositories
							</th>
							{BACKLOG.map((c) => (
								<BacklogCell n={c.of(total)} title={c.title} href={listHref(c.list, null)} />
							))}
						</tr>
					</tfoot>
				)}
			</Table>
		</section>
	);
}

/** Everything the home page shows. */
export interface Home {
	summary: Summary;
	tally: Tally;
	pulse: Pulse;
	anomalies: Anomalies;
	/** Whether they maintain a repository, and so have a queue to open. */
	maintainer: boolean;
	now: number;
}

/**
 * The home page's body, each part its own live region: how the factory did, what waits on the person, what is broken,
 * then each repository's attention items, with every state's count one tap away.
 */
export function Overview(props: { home: Home }) {
	const { summary, tally, pulse, anomalies, maintainer, now } = props.home;
	return (
		<>
			<h2>Overview</h2>
			<Live id="pulse">
				<Strip pulse={pulse} anomalies={anomalies} maintainer={maintainer} />
			</Live>
			<Live id="waiting">
				<Waiting tally={tally} />
			</Live>
			<Live id="attention">
				<Attention anomalies={anomalies} dropped={summary.stuck.dropped} now={now} />
			</Live>
			<Live id="repositories">
				<Health summary={summary} tally={tally} />
				<Backlog summary={summary} />
				<States summary={summary} />
			</Live>
		</>
	);
}

/** How many items a list page shows; the rest are on its later pages. */
export const PAGE = 50;

/** Parses a list's page, the first by default; null for one that is not a positive whole number. */
export function parsePage(page: string | undefined): number | null {
	if (page === undefined) return 1;
	const n = Number(page);
	return Number.isSafeInteger(n) && n >= 1 && String(n) === page ? n : null;
}

/**
 * A list page's body: its title and count, a way back, one page of its items, and the links to the pages beside it.
 * `href` is where the list is, which its page links add their page to.
 */
export function List(props: { title: string; items: Item[]; page: number; href: string; all: string | null }) {
	const { items, page } = props;
	const pages = Math.max(1, Math.ceil(items.length / PAGE));
	const shown = items.slice((page - 1) * PAGE, page * PAGE);
	const at = (n: number) => `${props.href}${props.href.includes("?") ? "&" : "?"}page=${n}`;
	return (
		<>
			<h2 class="flex flex-wrap items-baseline gap-x-2">
				{props.title} <span class="font-normal text-muted tabular-nums">{items.length}</span>
			</h2>
			<p class="text-sm text-muted">
				<a href="/">Overview</a>
				{props.all && (
					<>
						{" "}
						· <a href={props.all}>Every repository</a>
					</>
				)}
			</p>
			{shown.length === 0 ? (
				<p class="text-muted">{page > pages ? "No such page." : "Nothing here."}</p>
			) : (
				<ul class="items">
					{shown.map((item) => (
						<li>
							<div class="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
								<a href={item.url} class="min-w-0 font-medium">
									{item.title}
								</a>
								<span class="text-xs text-muted">{item.repo}</span>
							</div>
							{item.notes.map((note) => (
								<div class="note">
									<Markdown inline text={note} base={item.base} />
								</div>
							))}
						</li>
					))}
				</ul>
			)}
			{pages > 1 && (
				<nav aria-label="Pages" class="mt-4 flex flex-wrap items-center gap-3 text-sm">
					{page > 1 && <a href={at(page - 1)}>Previous</a>}
					<span class="text-muted tabular-nums">
						Page {Math.min(page, pages)} of {pages}
					</span>
					{page < pages && <a href={at(page + 1)}>Next</a>}
				</nav>
			)}
		</>
	);
}
