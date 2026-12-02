import {
	check,
	comparePaths,
	type Doc,
	formatFinding,
	MAINTAINER,
	onMaintainer,
	ranking,
	ready,
	type Size,
	type Wait,
	waiting,
	waitLine,
	waits,
} from "@kixel-ai/quest-core/core";
import { Access, holds } from "./access";
import * as fanout from "./fanout";
import type { Db, Statement } from "./store";
import { FAILURE } from "./visible";

/** Whether person `?1` maintains repository `r` on GitHub, which makes its prompts and cards theirs. */
export const MAINTAINED = holds(Access.maintain);

/** What a wait asks, as its prompt and its quest's recorded answer name it: a decision's text with its choices. */
export function messageOf(wait: Wait): string {
	// `waitLine` opens a decision with its party, unqualified, and a colon.
	return wait.kind === "decision" ? waitLine(wait).slice(wait.party.length + 2) : wait.text;
}

/** Whether only the maintainer can take a wait's step, as a `(PC)` item whose malformed choice list reads as prose still is. */
export function isAction(wait: Wait): boolean {
	return wait.kind === "action" || (wait.kind === "prose" && wait.pc === true);
}

/** A choice a prompt offers: one of a decision's choices, or how an action went. */
export interface Option {
	label: string;
	/** What it means, as its choice list describes it. */
	description: string | null;
	/** The one choice a decision's list marks `(Recommended)`; never an action's. */
	recommended: boolean;
}

/** A person's answer: the option they took, their own words, or both. */
export interface Answer {
	choice: string | null;
	text: string | null;
}

/** The longest answer in a person's own words, in characters. */
export const TEXT_LIMIT = 4000;

/**
 * What an action offers: the step is done or no longer needed. Only these fit an answer read later: skipping is the
 * card's deferral, and an agent taking the step, doing it now, or having it explained need a live session, which the
 * person's own words can ask for.
 */
export const ACTION_OPTIONS: Option[] = [
	{ label: "Done", description: null, recommended: false },
	{ label: "Drop", description: null, recommended: false },
];

/** The action option that gives up on a wait, which the inbox confirms before sending. */
export const DROP = "Drop";

/**
 * What a prompt asks of the maintainer: a decision they settle by choosing from its choice list, a step only they can
 * take, which its item opens with `Maintainer (action):` or `Maintainer (PC):`, or prose, an item with neither, which
 * only their own words answer.
 */
export const KINDS = ["decision", "action", "prose"] as const;
/** A prompt's kind, one of {@link KINDS}. */
export type Kind = (typeof KINDS)[number];

/** The kind of prompt a maintainer's wait asks. */
export function kindOf(wait: Wait): Kind {
	if (isAction(wait)) return "action";
	return wait.kind === "decision" ? "decision" : "prose";
}

/** What a maintainer's wait offers: a decision its choices, an action how it went, and prose nothing. */
export function optionsOf(wait: Wait): Option[] {
	if (wait.kind === "decision")
		return wait.choices.map(({ label, description, recommended }) => ({ label, description, recommended }));
	return isAction(wait) ? ACTION_OPTIONS : [];
}

/** The single option every prompt offered before choice lists, whatever its item said. */
const GENERIC = JSON.stringify([{ label: "Take the recommendation", recommended: true }]);

/**
 * What a stored prompt offers: an action today's {@link ACTION_OPTIONS}, whatever labels its row was stored with, and
 * nothing for a row the index wrote before choice lists and has not rewritten, so neither its card nor taking every
 * recommendation offers a choice its item never listed. Its stored kind stays, which the Worker one deploy back and an
 * answer's kind check still read.
 */
function offered(kind: Kind, options: Option[]): Option[] {
	if (kind === "action") return ACTION_OPTIONS;
	return kind === "decision" && JSON.stringify(options) === GENERIC ? [] : options;
}

/** One item of a handed-back draft as the index keeps it, already read as its prompt asks it. */
export interface DraftWait {
	party: string;
	/** Its prompt's message. */
	text: string;
	/** Missing from a row stored before kinds, which keeps `action`, or before that `pc`. */
	kind?: Kind;
	options?: Option[];
	action?: boolean;
	pc?: boolean;
}

/** A handed-back draft's item, as the index keeps it. */
export function draftWait(wait: Wait): DraftWait {
	const kind = kindOf(wait);
	// `action` too, which the Worker one deploy back reads instead of `kind`.
	return { party: wait.party, text: messageOf(wait), kind, options: optionsOf(wait), action: kind === "action" };
}

/** A handed-back draft, as the index keeps it. */
export interface Draft {
	number: number;
	/** The quest its branch claims. */
	quest: string | null;
	waits: DraftWait[];
}

/** What one maintainer's item asks. */
export interface Ask {
	message: string;
	kind: Kind;
	options: Option[];
}

/** What a stored draft item asks; one stored before kinds reads as its flags say, and an action offers what one does today. */
function asked(wait: DraftWait): Ask {
	const kind = wait.kind ?? ((wait.action ?? wait.pc) ? "action" : "prose");
	return { message: wait.text, kind, options: kind === "action" ? ACTION_OPTIONS : (wait.options ?? []) };
}

/**
 * The prompts some items ask, one per wording: an action when any item so worded is one, else the first so worded,
 * since a decision's wording holds its choices.
 */
function promptsOf(asks: Ask[]): Ask[] {
	const by = new Map<string, Ask>();
	for (const ask of asks) {
		const had = by.get(ask.message);
		if (!had || (had.kind !== "action" && ask.kind === "action")) by.set(ask.message, ask);
	}
	return [...by.values()];
}

/** What a quest's or draft's maintainer items ask, one prompt per wording, as {@link wanted} asks them. */
export function asks(waits: Wait[]): Ask[] {
	return promptsOf(waits.filter(onMaintainer).map((wait) => asked(draftWait(wait))));
}

/** A prompt a repository's tree and drafts ask for, and its place in `quest waiting`'s order. */
export interface Wanted {
	quest: string | null;
	pull: number | null;
	message: string;
	kind: Kind;
	options: Option[];
	priority: number | null;
	dependents: number;
	ready: boolean;
	position: number;
}

/** The prompts a repository asks for, and why they are not in `quest waiting`'s order, when they are not. */
export interface Asked {
	prompts: Wanted[];
	/** The findings of `quest check`, which must accept a tree before Quest ranks it. */
	findings: string | null;
}

/**
 * The prompts a repository asks for: each `Maintainer:` item of its quests and of its handed-back drafts, in
 * `quest waiting`'s order. A draft ranks as the quest its branch carries, after that quest's own items, or last
 * when it carries none. A tree `quest check` rejects, as one that still links a quest another PR just finished,
 * keeps its prompts, in tree order after every ranked prompt, and says why.
 */
export function wanted(docs: Doc[], drafts: Draft[], today: string): Asked {
	const found = check(docs, () => true);
	const rank = found.length === 0 ? ranking(docs) : null;
	const startable = new Set(ready(docs, today));
	const paths = new Set(docs.map((doc) => doc.path));
	const place = (path: string | null) => ({
		priority: path === null || rank === null ? Infinity : rank.priority(path),
		dependents: path === null || rank === null ? 0 : rank.impact(path),
		ready: path === null || startable.has(path),
	});
	const quests =
		rank === null
			? docs.map((doc) => ({ path: doc.path, waits: waits(doc) })).sort((a, b) => comparePaths(a.path, b.path))
			: waiting(docs, today).map((entry) => ({ path: entry.path ?? "", waits: entry.waits }));
	const entries = [
		...quests.map((quest) => ({ quest: quest.path, pull: null, ...place(quest.path), asks: asks(quest.waits) })),
		...drafts.map((draft) => ({
			quest: null,
			pull: draft.number,
			...place(draft.quest !== null && paths.has(draft.quest) ? draft.quest : null),
			asks: promptsOf(draft.waits.filter((wait) => wait.party.toLowerCase() === MAINTAINER.toLowerCase()).map(asked)),
		})),
	].filter((entry) => entry.asks.length > 0);
	// Quest's own order, without its first key since every entry here waits on the maintainer. The sort is stable,
	// so ties keep tree order and drafts follow quests in the order given.
	entries.sort((a, b) => a.priority - b.priority || b.dependents - a.dependents || Number(b.ready) - Number(a.ready));
	const prompts = entries
		.flatMap((entry) =>
			entry.asks.map(({ message, kind, options }) => ({
				quest: entry.quest,
				pull: entry.pull,
				message,
				kind,
				options,
				priority: Number.isFinite(entry.priority) ? entry.priority : null,
				dependents: entry.dependents,
				ready: entry.ready,
			})),
		)
		.map((prompt, position) => ({ ...prompt, position }));
	return { prompts, findings: found.length === 0 ? null : found.map(formatFinding).join("\n") };
}

/**
 * Rewrites repository `id`'s prompts from its quest documents and the drafts its index holds handed back: a new item is
 * asked, a moved one keeps its answer and id, and one no longer asked goes, except a quest's answer, kept for its
 * decisions log until its item comes back.
 */
export async function write(env: Env, db: Db, id: number, docs: Doc[], today: string): Promise<void> {
	const { results: drafts } = await db
		.prepare(
			"SELECT number, quest, waits FROM pulls WHERE repository_id = ? AND draft = 1 AND handed_back = 1 ORDER BY number",
		)
		.bind(id)
		.all<{ number: number; quest: string | null; waits: string }>();
	const asked = wanted(
		docs,
		drafts.map((draft) => ({ number: draft.number, quest: draft.quest, waits: JSON.parse(draft.waits) })),
		today,
	);

	const { results: rows } = await db
		.prepare(
			`SELECT id, quest, pull, message, kind, options, priority, dependents, ready, position, present, answered_at
			FROM prompts WHERE repository_id = ?`,
		)
		.bind(id)
		.all<{
			id: number;
			quest: string | null;
			pull: number | null;
			message: string;
			kind: Kind;
			options: string;
			priority: number | null;
			dependents: number;
			ready: number;
			position: number;
			present: number;
			answered_at: number | null;
		}>();
	const key = (prompt: { quest: string | null; pull: number | null; message: string }) =>
		JSON.stringify([prompt.quest, prompt.pull, prompt.message]);
	const left = new Map(rows.map((row) => [key(row), row]));
	const insert = db.prepare(
		`INSERT INTO prompts (repository_id, quest, pull, message, kind, options, priority, dependents, ready, position,
			present)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
	);
	const drop = db.prepare("DELETE FROM prompts WHERE id = ?");
	const gone = db.prepare("UPDATE prompts SET present = 0 WHERE id = ?");
	const undefer = db.prepare("DELETE FROM prompt_defers WHERE prompt = ?");
	const update = db.prepare(
		"UPDATE prompts SET kind = ?, options = ?, priority = ?, dependents = ?, ready = ?, position = ? WHERE id = ?",
	);
	const statements: Statement[] = [];
	for (const prompt of asked.prompts) {
		const row = left.get(key(prompt));
		left.delete(key(prompt));
		const at = [prompt.priority, prompt.dependents, prompt.ready ? 1 : 0, prompt.position] as const;
		// An answered item that left and came back is asked anew, under a fresh id so a page left open on the old
		// question never answers the new one.
		if (row?.present === 0) statements.push(drop.bind(row.id));
		if (!row || row.present === 0) {
			const options = JSON.stringify(prompt.options);
			statements.push(insert.bind(id, prompt.quest, prompt.pull, prompt.message, prompt.kind, options, ...at));
			continue;
		}
		const { kind } = prompt;
		const options = JSON.stringify(prompt.options);
		// A deferral was of what the prompt asked, so one that now asks as another kind shows again.
		if (row.kind !== kind) statements.push(undefer.bind(row.id));
		if (
			row.kind !== kind ||
			row.options !== options ||
			row.priority !== at[0] ||
			row.dependents !== at[1] ||
			row.ready !== at[2] ||
			row.position !== at[3]
		)
			statements.push(update.bind(kind, options, ...at, row.id));
	}
	// Whatever is left is no longer asked. Only a quest's answer outlives its item, for its decisions log.
	for (const row of left.values()) {
		if (row.answered_at === null || row.pull !== null) statements.push(drop.bind(row.id));
		else if (row.present === 1) statements.push(gone.bind(row.id));
	}
	await db.batch(statements);
	await env.DB.prepare("UPDATE repositories SET findings = ? WHERE id = ?").bind(asked.findings, id).run();
}

/** A prompt as the inbox shows it. */
export interface Prompt {
	id: number;
	repositoryId: number;
	repository: string;
	message: string;
	kind: Kind;
	options: Option[];
	/** What it is about, and where that is on its repository's site. */
	title: string;
	url: string;
	/** The quest a draft's branch carries. */
	quest: string | null;
	pull: number | null;
	/** What explains it, as the index cut it short. */
	context: Context;
	/** A fork's draft, whose items are anyone's words, so nothing answers it unread. */
	fork: boolean;
	answer: Answer | null;
	/** The pull request recording a quest's answer, once one is open, and its page. */
	decision: { number: number; url: string } | null;
	/** Why an earlier answer was not recorded. */
	returned: string | null;
	/** Its quest's size, else its draft's `## Models` size, as a merge card's is. */
	size: Size | null;
	/** The risk tier its draft's review record names; null for a quest's item or a draft without one. */
	risk: string | null;
}

/** What the index holds that explains a prompt: its draft's summary, and the Goal and Plan of its quest or its draft's. */
export interface Context {
	summary: string | null;
	/** Where that quest is, which its Goal's and Plan's links resolve from. */
	quest: string | null;
	goal: string | null;
	plan: string | null;
}

/** A prompt's question: its message, less the choices a decision's buttons show. */
export function question(prompt: Pick<Prompt, "message" | "kind" | "options">): string {
	if (prompt.kind !== "decision") return prompt.message;
	const choices = prompt.options.map(({ label, description, recommended }) => ({ label, description, recommended }));
	// `waitLine` opens with the party and `: `, both empty here, then the empty text and its choices.
	const suffix = waitLine({ line: 0, party: "", text: "", kind: "decision", choices }).slice(2);
	return prompt.message.endsWith(suffix) ? prompt.message.slice(0, -suffix.length) : prompt.message;
}

/**
 * The inbox's queues, each waiting card or prompt in exactly one: cards ready to merge, decisions, the maintainer's
 * own actions, and what forks' drafts ask, which are anyone's words and so stay apart from the maintainer's work.
 */
export const QUEUES = ["merge", "decisions", "actions", "forks"] as const;
export type Queue = (typeof QUEUES)[number];

/** The queue a waiting prompt is in. */
export function queueOf(prompt: Pick<Prompt, "fork" | "kind">): Exclude<Queue, "merge"> {
	if (prompt.fork) return "forks";
	return prompt.kind === "action" ? "actions" : "decisions";
}

/** {@link queueOf} as SQL, over prompt `p` and its draft's row `u`, left joined as {@link list} joins it. */
export const QUEUE_OF = `CASE WHEN p.pull IS NOT NULL AND u.fork IS NOT 0 THEN 'forks'
	WHEN p.kind = 'action' THEN 'actions' ELSE 'decisions' END`;

/** How long a recorded answer stays in the inbox. */
export const RECORDED_FOR = 7 * 24 * 60 * 60 * 1000;

/** How long a person may defer a prompt, in days. */
export const DEFER_DAYS = [1, 3, 7] as const;

/**
 * Whether the person, SQL parameter `person`, deferred prompt `p` past `now`, another. A changed item is a new prompt,
 * so its old one's deferral never hides it.
 */
export const deferred = (person: string, now: string) =>
	`EXISTS (SELECT 1 FROM prompt_defers d WHERE d.prompt = p.id AND d.person = ${person} AND d.until > ${now})`;

/**
 * Which of the person's prompts: those still waiting, less those they deferred; those deferred; those answered whose
 * answer is not yet in its quest or draft; quests' answers recorded in the last week; and quests' answers that could
 * not be recorded because the item changed.
 */
/** Every list of prompts, in the order the history shows them. */
export const WHICH = ["waiting", "deferred", "answered", "recorded", "returned"] as const;
export type Which = (typeof WHICH)[number];

/** Which prompts `p`, for person `?1` at `?2`. */
const WHERE: Record<Which, string> = {
	waiting: `p.present = 1 AND p.answered_at IS NULL AND NOT ${deferred("?1", "?2")}`,
	deferred: `p.present = 1 AND p.answered_at IS NULL AND ${deferred("?1", "?2")}`,
	answered: "p.present = 1 AND p.answered_at IS NOT NULL AND p.recorded_at IS NULL AND p.returned IS NULL",
	recorded: `p.recorded_at > ?2 - ${RECORDED_FOR}`,
	returned: "p.present = 0 AND p.answered_at IS NOT NULL AND p.returned IS NOT NULL",
};

interface Row {
	id: number;
	repository_id: number;
	owner: string;
	name: string;
	default_branch: string;
	quest: string | null;
	pull: number | null;
	message: string;
	kind: Kind;
	options: string;
	answer: string | null;
	quest_title: string | null;
	pull_title: string | null;
	pull_url: string | null;
	pull_quest: string | null;
	summary: string | null;
	goal: string | null;
	plan: string | null;
	fork: number | null;
	decision: number | null;
	returned: string | null;
	quest_size: string | null;
	pull_size: string | null;
	pull_risk: string | null;
}

/** A prompt's row as its repository's index holds it, with where `quest waiting`'s order puts it. */
type Ranked = Omit<Row, "owner" | "name" | "default_branch"> & {
	priority: number | null;
	dependents: number;
	ready: number;
	position: number;
};

const promptRows = (
	more = "",
) => `SELECT p.id, p.repository_id, p.quest, p.pull, p.message, p.kind, p.options, p.answer, p.decision, p.returned,
	p.priority, p.dependents, p.ready, p.position, q.title AS quest_title, q.goal, q.plan, u.title AS pull_title,
	u.url AS pull_url, u.quest AS pull_quest, u.summary, u.fork, q.size AS quest_size, u.size AS pull_size, u.risk AS pull_risk${more}
	FROM prompts p
	LEFT JOIN pulls u ON u.repository_id = p.repository_id AND u.number = p.pull
	LEFT JOIN quests q ON q.repository_id = p.repository_id AND q.path = coalesce(p.quest, u.quest)`;

/**
 * The prompts that belong to the person, in `quest waiting`'s order across their repositories, as `which` picks
 * them at `now`: every prompt of each repository they maintain on GitHub, or of repository `only` alone, so acting on
 * one prompt needs no other repository's object.
 */
export async function list(
	env: Env,
	person: number,
	which: Which = "waiting",
	{ now = Date.now(), only = null }: { now?: number; only?: number | null } = {},
): Promise<Prompt[]> {
	return (await lists(env, person, [which], { now, only }))[which] ?? [];
}

/** Each of the lists `whiches` names, as {@link list} reads it, read in one call to each repository's object. */
export async function lists<W extends Which>(
	env: Env,
	person: number,
	whiches: readonly W[],
	{ now, only }: { now: number; only: number | null },
): Promise<Record<W, Prompt[]>> {
	const repos = await fanout.repositories(env, person, Access.maintain, only);
	const parts = await fanout.each(env, repos, async (db, repo) => {
		// A draft's quest is the one its branch claims. `?2` is bound for every `which`, though not all of them read it.
		const read = await db.batch<Ranked>(
			whiches.map((which) =>
				db
					.prepare(`${promptRows()} WHERE p.repository_id = ?3 AND ${WHERE[which]} AND ?2 IS NOT NULL`)
					.bind(person, now, repo.id),
			),
		);
		return read.map(({ results }) =>
			results.map((row) => ({ ...row, owner: repo.owner, name: repo.name, default_branch: repo.default_branch })),
		);
	});
	return Object.fromEntries(whiches.map((which, i) => [which, ordered(parts.map((part) => part[i] ?? []))])) as Record<
		W,
		Prompt[]
	>;
}

/** Each repository's rows of one list, in its order, as prompts in `quest waiting`'s order across repositories. */
function ordered(parts: (Ranked & Pick<Row, "owner" | "name" | "default_branch">)[][]): Prompt[] {
	// `quest waiting`'s order across repositories, then each repository's own, as listed.
	const order = (row: Ranked) => [row.priority === null ? 1 : 0, row.priority ?? 0, -row.dependents, -row.ready];
	const results = parts
		.flatMap((rows, at) => rows.map((row) => ({ ...row, at })))
		.sort((a, b) => {
			const [x, y] = [order(a), order(b)];
			for (const [i, v] of x.entries()) if (v !== y[i]) return v - (y[i] as number);
			return a.at - b.at || a.position - b.position;
		});
	return results.map(toPrompt);
}

/** One prompt's permalink, including a recorded answer while the index keeps it. */
export async function byId(
	env: Env,
	person: number,
	repoId: number,
	id: number,
): Promise<{
	prompt: Prompt;
	waiting: boolean;
} | null> {
	const [repo] = await fanout.repositories(env, person, Access.maintain, repoId);
	if (!repo) return null;
	const row = await fanout
		.index(env, repoId)
		.prepare(`${promptRows(`, (${WHERE.waiting}) AS waiting`)} WHERE p.repository_id = ?3 AND p.id = ?4`)
		.bind(person, Date.now(), repoId, id)
		.first<Ranked & { waiting: number }>();
	return row ? { prompt: toPrompt({ ...repo, ...row }), waiting: row.waiting === 1 } : null;
}

function toPrompt(row: Row): Prompt {
	const repository = `${row.owner}/${row.name}`;
	const web = `https://github.com/${encodeURIComponent(row.owner)}/${encodeURIComponent(row.name)}`;
	const quest = row.pull === null ? row.quest : row.pull_quest;
	const blob = (path: string) =>
		`${web}/blob/${encodeURIComponent(row.default_branch)}/${path.split("/").map(encodeURIComponent).join("/")}`;
	return {
		id: row.id,
		repositoryId: row.repository_id,
		repository,
		message: row.message,
		kind: row.kind,
		options: offered(row.kind, JSON.parse(row.options)),
		title: row.pull === null ? (row.quest_title ?? row.quest ?? "") : (row.pull_title ?? `#${row.pull}`),
		url: row.pull === null ? blob(row.quest ?? "") : (row.pull_url ?? `${web}/pull/${row.pull}`),
		quest,
		pull: row.pull,
		context: {
			summary: row.pull === null ? null : row.summary,
			quest: quest === null ? null : blob(quest),
			goal: row.goal,
			plan: row.plan,
		},
		// A draft whose row is gone, as when it closed and the prompts are not yet rewritten, counts as a fork.
		fork: row.pull !== null && row.fork !== 0,
		answer: row.answer === null ? null : JSON.parse(row.answer),
		decision: row.decision === null ? null : { number: row.decision, url: `${web}/pull/${row.decision}` },
		returned: row.returned,
		// Both are written only from Quest's sizes.
		size: (row.quest_size ?? row.pull_size) as Size | null,
		risk: row.pull_risk === null ? null : (JSON.parse(row.pull_risk) as { tier: string }).tier,
	};
}

/** A repository whose prompts may be out of date or out of order, and why. */
export interface Problem {
	repository: string;
	/** Why its last read failed. */
	error: string | null;
	/** What `quest check` finds wrong with its tree. */
	findings: string | null;
}

/** The repositories the person maintains whose prompts may be out of date or out of order. */
export async function problems(env: Env, person: number): Promise<Problem[]> {
	const { results } = await env.DB.prepare(
		`SELECT r.owner || '/' || r.name AS repository, ${FAILURE} AS error, r.findings FROM repositories r
		WHERE ${MAINTAINED} AND (${FAILURE} IS NOT NULL OR r.findings IS NOT NULL)
		ORDER BY r.owner COLLATE NOCASE, r.name COLLATE NOCASE`,
	)
		.bind(person)
		.all<Problem>();
	return results;
}

/**
 * The installed repository named `owner/name`, any case, by its id and its name as the person's inbox items spell it,
 * or null when there is none or they do not maintain it.
 */
export async function repository(
	env: Env,
	person: number,
	fullName: string,
): Promise<{ id: number; name: string } | null> {
	const [owner, name, ...rest] = fullName.split("/");
	if (!owner || !name || rest.length > 0) return null;
	const row = await env.DB.prepare(
		`SELECT id, owner, name FROM repositories r
		WHERE ${MAINTAINED} AND owner = ?2 COLLATE NOCASE AND name = ?3 COLLATE NOCASE`,
	)
		.bind(person, owner, name)
		.first<{ id: number; owner: string; name: string }>();
	return row && { id: row.id, name: `${row.owner}/${row.name}` };
}

/** The answer a form gives, or why it is not one: the option must be one offered, and something must be given. */
export function parseAnswer(options: Option[], choice: unknown, text: unknown): Answer | string {
	if (choice !== null && (typeof choice !== "string" || !options.some((option) => option.label === choice)))
		return "Not one of the options.";
	if (text !== null && typeof text !== "string") return "Not an answer.";
	const words = text?.trim() || null;
	if (words !== null && words.length > TEXT_LIMIT) return `An answer holds at most ${TEXT_LIMIT} characters.`;
	if (choice === null && words === null) return "Choose an option or write an answer.";
	return { choice, text: words };
}

/**
 * The answer taking every recommendation gives the prompt: the choice a decision's list marks `(Recommended)`, never
 * an action's, prose's, or a fork's.
 */
export function recommended(prompt: Pick<Prompt, "kind" | "fork" | "options">): Answer | null {
	if (prompt.kind !== "decision" || prompt.fork) return null;
	const option = prompt.options.find((o) => o.recommended);
	return option ? { choice: option.label, text: null } : null;
}

/**
 * Defers the person's waiting prompt `id` of repository `repo` until `until`, epoch ms; false when it no longer waits
 * on them as `kind`.
 */
export async function defer(
	env: Env,
	asked: { person: number; repo: number; id: number; kind: Kind; until: number },
): Promise<boolean> {
	const [target] = await fanout.repositories(env, asked.person, Access.maintain, asked.repo);
	if (!target) return false;
	// Only as the kind the page showed, so a page left open never defers what the item has since become.
	const { meta } = await fanout
		.index(env, target.id)
		.prepare(
			`INSERT INTO prompt_defers (prompt, person, until)
			SELECT p.id, ?1, ?3 FROM prompts p
			WHERE p.id = ?2 AND p.repository_id = ?5 AND p.kind = ?4 AND p.present = 1 AND p.answered_at IS NULL
			ON CONFLICT (prompt, person) DO UPDATE SET until = excluded.until`,
		)
		.bind(asked.person, asked.id, asked.until, asked.kind, target.id)
		.run();
	return meta.changes > 0;
}

/** Brings the person's deferred prompt `id` of repository `repo` back into their inbox; false when it was not deferred. */
export async function undefer(env: Env, person: number, repo: number, id: number): Promise<boolean> {
	const [target] = await fanout.repositories(env, person, Access.maintain, repo);
	if (!target) return false;
	const { meta } = await fanout
		.index(env, target.id)
		.prepare("DELETE FROM prompt_defers WHERE prompt = ? AND person = ?")
		.bind(id, person)
		.run();
	return meta.changes > 0;
}

/**
 * The comment that answers a draft's item, in the person's name: the item quoted, then the answer, then a hidden
 * marker naming this send, so a retry can tell whether GitHub took it. The item is someone else's text, so its
 * mentions are broken rather than sent from the person's account.
 */
export function comment(message: string, answer: Answer, send: string): string {
	const quoted = unmention(message).replace(/^/gm, "> ");
	return `${quoted}\n\n${parts(said(answer)).join("\n\n")}\n\n${marker(send)}\n`;
}

/** An answer as posted in the person's name: its choice is the item's author's words, so its mentions are broken. */
export function said(answer: Answer): Answer {
	return { ...answer, choice: answer.choice === null ? null : unmention(answer.choice) };
}

/** Someone else's text with its mentions broken, so posting it from a person's account pings no one. */
export function unmention(text: string): string {
	// A zero-width space after the @ keeps the text and drops the mention.
	return text.replaceAll("@", "@\u200b");
}

/** The hidden line that names one send of an answer's comment. */
export function marker(send: string): string {
	return `<!-- kixel.quest answer ${send} -->`;
}

/** An answer in one line. */
export function describe(answer: Answer | null): string {
	return answer === null ? "" : parts(answer).join(": ");
}

function parts(answer: Answer): string[] {
	return [answer.choice, answer.text].filter((part) => part !== null);
}
