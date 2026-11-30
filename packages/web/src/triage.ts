import { SIZES, type Size } from "@kixel-ai/quest-core/core";
import type { Card } from "./cards";
import { type Problem, type Prompt, QUEUES, type Queue, queueOf } from "./inbox";
import { RUNS_FAILED } from "./visible";

// How `/inbox` cuts what waits on the person into one screen's worth: a tab per queue and one for history, filters,
// a page of a list or one item of a deck, and its problems grouped into one banner. It reads nothing itself, so a page
// costs the reads its lists already make, however many items they hold.

/** The inbox's tabs: each of its queues, then what already left them. */
export const TABS = [...QUEUES, "history"] as const;
export type Tab = (typeof TABS)[number];

/** How a queue tab shows its items: one at a time, or a page of rows. */
export const VIEWS = ["focus", "list"] as const;
export type View = (typeof VIEWS)[number];

/** The parts of the history tab, each its own list. */
export const PASTS = ["skipped", "deferred", "returned", "answered", "recorded"] as const;
export type Past = (typeof PASTS)[number];

/** The risk tiers a filter picks. */
export const RISKS = ["low", "medium", "high"] as const;
export type Risk = (typeof RISKS)[number];

/** How many rows a page of a list holds. */
export const PER_PAGE = 25;

/** One waiting thing: a merge card or a prompt. */
export type Item = { type: "card"; card: Card } | { type: "prompt"; prompt: Prompt };

/** An item's id on the page, which its card's element carries and a focused deck's `?item=` names. */
export function key(item: Item): string {
	return item.type === "card"
		? `pull-${item.card.repositoryId}-${item.card.number}`
		: `prompt-${item.prompt.repositoryId}-${item.prompt.id}`;
}

/** The queue an item waits in. */
export function queue(item: Item): Queue {
	return item.type === "card" ? "merge" : queueOf(item.prompt);
}

/** The repository an item is of, as `owner/name`. */
export function repository(item: Item): string {
	return item.type === "card" ? item.card.repository : item.prompt.repository;
}

/** An item's risk tier, or null when none is recorded. */
export function risk(item: Item): string | null {
	return item.type === "card" ? (item.card.risk?.tier ?? null) : item.prompt.risk;
}

/** An item's size, or null when none is recorded. */
export function size(item: Item): Size | null {
	return item.type === "card" ? item.card.size : item.prompt.size;
}

/** What a page of the inbox shows, as its query names it. */
export interface Query {
	/** Null opens the first queue holding anything. */
	tab: Tab | null;
	/** One item at a time unless the query asks for the list, which every link of the page then carries. */
	view: View;
	/** The repository, as `owner/name`, or null for all. */
	repo: string | null;
	risk: Risk | null;
	size: Size | null;
	/** The history part shown. */
	past: Past | null;
	/** The page of a list, from 0. */
	page: number;
	/**
	 * The focused item, by {@link key}; the item the deck showed after it, and where it was, from 0, for when it has
	 * left, as after acting on it.
	 */
	item: string | null;
	next: string | null;
	at: number;
	/** Whether the Decisions tab previews taking every recommendation. */
	take: boolean;
}

/** A query parameter no inbox page takes. */
class Refused extends Error {}

/** A page or position as a query spells it: digits counted from 1. */
function ordinal(value: string | undefined, name: string): number {
	if (value === undefined) return 0;
	if (!/^[1-9][0-9]{0,5}$/.test(value)) throw new Refused(`Not a ${name}: ${value}`);
	return Number(value) - 1;
}

/** One of `values`, as a query spells it, or null when absent. */
function oneOf<T extends string>(values: readonly T[], value: string | undefined, name: string): T | null {
	if (value === undefined) return null;
	const found = values.find((v) => v === value);
	if (found === undefined) throw new Refused(`Not a ${name}: ${value}`);
	return found;
}

/** The inbox page a query asks for, or why it names none: an unknown tab, filter, or position is refused, not ignored. */
export function parse(params: Record<string, string | undefined>): Query | string {
	try {
		if (params.take !== undefined && params.take !== "1") throw new Refused(`Not a preview: ${params.take}`);
		return {
			tab: oneOf(TABS, params.tab, "tab"),
			view: oneOf(VIEWS, params.view, "view") ?? "focus",
			repo: params.repo ?? null,
			risk: oneOf(RISKS, params.risk, "risk tier"),
			size: oneOf(SIZES, params.size, "size"),
			past: oneOf(PASTS, params.past, "part of the history"),
			page: ordinal(params.page, "page"),
			item: params.item ?? null,
			next: params.next ?? null,
			at: ordinal(params.at, "position"),
			take: params.take === "1",
		};
	} catch (err) {
		if (err instanceof Refused) return err.message;
		throw err;
	}
}

/** Whether an item passes the query's filters. */
export function matches(item: Item, query: Pick<Query, "repo" | "risk" | "size">): boolean {
	return (
		(query.repo === null || repository(item) === query.repo) &&
		(query.risk === null || risk(item) === query.risk) &&
		(query.size === null || size(item) === query.size)
	);
}

const RISK_ORDER: Record<string, number> = { low: 0, medium: 1, high: 2 };

/**
 * The waiting items by queue, each in the order it is worked: cards lowest risk first, so the quickest merges lead,
 * then as listed (oldest pull request first in each repository); prompts in `quest waiting`'s order.
 */
export function partition(cards: Card[], prompts: Prompt[]): Record<Queue, Item[]> {
	const by = Object.fromEntries(QUEUES.map((q) => [q, [] as Item[]])) as Record<Queue, Item[]>;
	const rank = (card: Card) => RISK_ORDER[card.risk?.tier ?? ""] ?? 3;
	for (const card of cards.toSorted((a, b) => rank(a) - rank(b))) by.merge.push({ type: "card", card });
	for (const prompt of prompts) by[queueOf(prompt)].push({ type: "prompt", prompt });
	return by;
}

/**
 * The tab a page opens on when its query names none: the queue holding the item it names, so a link to one item opens
 * it, else the first queue holding anything, else the first.
 */
export function opening(queues: Record<Queue, Item[]>, item: string | null): Queue {
	const holding = item === null ? undefined : QUEUES.find((q) => queues[q].some((i) => key(i) === item));
	return holding ?? QUEUES.find((q) => queues[q].length > 0) ?? "merge";
}

/** One page of a list: its rows, which page it is once clamped into range, and how many there are. */
export interface Paged<T> {
	rows: T[];
	page: number;
	pages: number;
	/** The first row's place in the whole list, from 0. */
	offset: number;
}

/** Page `page` of `items`, from 0, clamped to the last when the list shrank under it. */
export function paginate<T>(items: T[], page: number, per = PER_PAGE): Paged<T> {
	const pages = Math.max(1, Math.ceil(items.length / per));
	const at = Math.min(Math.max(0, page), pages - 1);
	return { rows: items.slice(at * per, (at + 1) * per), page: at, pages, offset: at * per };
}

/**
 * Where a deck stands: the item the query names while it is still there; once it has left, as after acting on it, the
 * one the deck showed after it, else the one now at its place, clamped to the last; null for an empty deck.
 */
export function focus(items: Item[], query: Pick<Query, "item" | "next" | "at">): number | null {
	if (items.length === 0) return null;
	for (const wanted of [query.item, query.next]) {
		const found = wanted === null ? -1 : items.findIndex((i) => key(i) === wanted);
		if (found >= 0) return found;
	}
	return Math.min(Math.max(0, query.at), items.length - 1);
}

/** Where the deck shows item `at` of `items`: its key, the key of the one after it, and its place. */
export function place(items: Item[], at: number): Pick<Query, "item" | "next" | "at"> {
	const item = items[at];
	const next = items[at + 1];
	return { item: item ? key(item) : null, next: next ? key(next) : null, at };
}

/** One line of a repository's problems: what went wrong, how many times, and its detail where it has one. */
export interface Line {
	tone: "danger" | "warning";
	text: string;
	count: number;
	/** A read's whole error, or `quest check`'s findings. */
	detail: string | null;
}

/** The inbox's problems as one banner holds them: per repository, each message once with how often it came. */
export interface Grouped {
	repositories: { repository: string; lines: Line[] }[];
	/** Every problem counted, a repeated message as many times as it came. */
	total: number;
	/** Whether any is a failed read, which shows the banner as an error rather than a warning. */
	failing: boolean;
}

/** A repository's problems, each message once with how often it came, so 15 runs failing alike read as one line. */
export function group(problems: Problem[]): Grouped {
	const repositories = problems.map((problem) => {
		const lines: Line[] = [];
		if (problem.error)
			lines.push({
				tone: "danger",
				text: problem.error.startsWith(RUNS_FAILED)
					? "Its Actions runs could not be read, so its CI metrics may be behind"
					: "It could not be read, so its prompts may be out of date",
				count: 1,
				detail: problem.error,
			});
		if (problem.findings)
			lines.push({
				tone: "warning",
				text: "Its quest tree fails quest check, so its prompts come last and out of order",
				count: 1,
				detail: problem.findings,
			});
		return { repository: problem.repository, lines };
	});
	return {
		repositories,
		total: repositories.reduce((sum, r) => sum + r.lines.reduce((n, line) => n + line.count, 0), 0),
		failing: problems.some((p) => p.error !== null),
	};
}

/**
 * Where an inbox action returns: the inbox page it was taken from, as the same-origin `Referer` names it, so a deck
 * moves on to the next item and a list keeps its page; else the inbox. A bulk preview's page returns to its tab.
 */
export function back(referer: string | undefined, origin: string): string {
	const url = referer === undefined ? null : URL.parse(referer);
	if (url === null || url.origin !== origin || url.pathname !== "/inbox") return "/inbox";
	url.searchParams.delete("take");
	return `/inbox${url.search}`;
}
