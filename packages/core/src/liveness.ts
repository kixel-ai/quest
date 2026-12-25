// What a `## Waiting` item references that can be checked without reading its prose: GitHub PRs and issues, quest
// paths, and the dates its conditions name. `quest waiting --check` looks them up and reports what it finds as
// evidence, never as proof that the item's whole condition cleared.

import { type Infer, s } from "@kixel-ai/quest-protocol/schema";
import { rooted } from "./doc";
import type { Repository } from "./forge";
import type { ItemLink } from "./waiting";

/** A GitHub PR or issue, as the item names it; which one it is comes from GitHub. */
export interface GitHubRef {
	kind: "github";
	repository: Repository;
	number: number;
}

/** A quest path, `quest/...` relative to the quest root. */
export interface QuestRef {
	kind: "quest";
	path: string;
}

/** A date or timestamp a condition such as `until` or `after` names. */
export interface DateRef {
	kind: "date";
	/** The condition's keyword, lowercase: `until`, `after`, `no earlier than`, or `before`. */
	condition: string;
	/** As written: `YYYY-MM-DD`, or an RFC 3339 timestamp. */
	value: string;
}

/** One thing a wait references. */
export type Ref = GitHubRef | QuestRef | DateRef;

/** What a lookup found about a GitHub PR or issue, or why it could not read it. */
export type GitHubFact =
	| { type: "pull"; state: "open" | "closed" | "merged"; at: string | null }
	| { type: "issue"; state: "open" | "closed"; reason: string | null; at: string | null }
	| { type: "unreadable"; reason: string };

/** What `evidence` judges references against. */
export interface Facts {
	/** The local calendar date, `YYYY-MM-DD`. */
	today: string;
	/** Epoch milliseconds, for timestamps. */
	now: number;
	/** Each looked-up PR or issue, by `refLabel`. */
	github: ReadonlyMap<string, GitHubFact>;
	/** The quest paths the upstream default branch deleted and holds no longer; a path it never held is not done. */
	finished: ReadonlySet<string>;
}

export const evidenceFound = s.object({
	kind: s.enum(["pr-merged", "pr-closed", "issue-closed", "quest-done", "date-passed"]),
	ref: s.string(),
	detail: s.string(),
});

/** One reference found stale: what it is, the reference as `refLabel` writes it, and what was seen. */
export type Evidence = Infer<typeof evidenceFound>;

const OWNER = "[A-Za-z0-9](?:[\\w-]*[A-Za-z0-9])?";
// A repository name may open with a dot, as `.github` does.
const REPO = "[\\w.-]+";
const GITHUB_URL = new RegExp(`https?://github\\.com/(${OWNER})/(${REPO})/(?:pull|issues)/(\\d+)`, "g");
const ANY_URL = /https?:\/\/\S+/g;
const SHORTHAND = new RegExp(`(?<![\\w./-])(${OWNER})/(${REPO})#(\\d+)\\b`, "g");
const BARE = /(?<![\w/&#-])#(\d+)\b/g;
// A decoded control character, such as NUL, names no file git can be asked about.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matches control characters to refuse or strip them
const QUEST_FILE = /^quest\/[^\x00-\x1f]+\.md$/;
const QUEST_PATH = /(?<![\w/.-])\/?(quest\/(?:[\w.-]+\/)*[\w.-]+\.md)(?![\w/-])/g;
// Only a date a condition names is one the wait waits for; `Decided 2026-12-01` or `as of 2026-12-04` is history.
const DATE =
	/\b(until|after|no earlier than|before)\s+(\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?)(?![\w:-])/gi;

/** `ref` as one short string: `owner/repo#12`, `/quest/m0/a.md`, or the date as written. */
export function refLabel(ref: Ref): string {
	if (ref.kind === "github") return `${ref.repository.owner}/${ref.repository.repo}#${ref.number}`.toLowerCase();
	if (ref.kind === "quest") return `/${ref.path}`;
	return ref.value;
}

/** What `references` reads from an item beyond its text. */
export interface ReferenceContext {
	/** The repository a bare `#12` names: the outside party's, when it names one, else the upstream; null leaves bare numbers unread. */
	repository: Repository | null;
	/** Whether quest paths count, as they do in a draft's hand-back, which `quest check` never sees. */
	quests: boolean;
}

/**
 * What a wait item references, deduplicated in the order found: GitHub PR and issue URLs in `text` or among `links`'
 * destinations, which the rendered text drops; `owner/repo#12` and bare `#12` in `text`, less each bare number a
 * link to it shows as its text; quest paths in either when `context.quests`; and dates its conditions name in `text`.
 */
export function references(text: string, links: readonly ItemLink[], context: ReferenceContext): Ref[] {
	const found = new Map<string, Ref>();
	const add = (ref: Ref) => {
		const key = `${ref.kind}:${refLabel(ref)}`;
		if (!found.has(key)) found.set(key, ref);
	};
	const github = (owner: string, repo: string, number: string) =>
		add({ kind: "github", repository: { owner, repo }, number: Number(number) });
	// A URL's path or fragment is no shorthand, bare number, or quest path.
	const prose = text.replace(ANY_URL, " ");
	for (const source of [text, ...links.map((link) => link.url)])
		for (const match of source.matchAll(GITHUB_URL)) github(match[1], match[2], match[3]);
	for (const match of prose.matchAll(SHORTHAND)) github(match[1], match[2], match[3]);
	if (context.repository !== null) {
		// A bare number is often a link's text, as in `[#12](https://github.com/moq-dev/moq/pull/12)`: each time a
		// link to that number shows it is that link, and only a bare number written beyond those is the repository's.
		const labels = new Map<number, number>();
		for (const link of links) {
			const named = new Set([...link.url.matchAll(GITHUB_URL)].map((match) => Number(match[3])));
			for (const match of link.text.matchAll(BARE)) {
				const number = Number(match[1]);
				if (named.has(number)) labels.set(number, (labels.get(number) ?? 0) + 1);
			}
		}
		for (const match of prose.matchAll(BARE)) {
			const number = Number(match[1]);
			const shown = labels.get(number) ?? 0;
			if (shown > 0) labels.set(number, shown - 1);
			else github(context.repository.owner, context.repository.repo, match[1]);
		}
	}
	if (context.quests) {
		// Prose paths normalize like link destinations, so `quest/../x.md` names nothing outside the quest tree.
		const quest = (target: string) => {
			const path = rooted(target);
			if (path !== null && QUEST_FILE.test(path)) add({ kind: "quest", path });
		};
		for (const match of prose.matchAll(QUEST_PATH)) quest(`/${match[1]}`);
		for (const link of links) quest(link.url);
	}
	for (const match of text.matchAll(DATE)) {
		const value = match[2];
		if (instant(value) !== null) add({ kind: "date", condition: match[1].toLowerCase().replace(/\s+/g, " "), value });
	}
	return [...found.values()];
}

// A date-only value's calendar date, or a timestamp's epoch milliseconds; null when it names no real moment. A
// timestamp without an offset is local time, as the local calendar date is.
function instant(value: string): { date: string } | { at: number } | null {
	const [y, m, d] = value.slice(0, 10).split("-").map(Number);
	const day = new Date(Date.UTC(y, m - 1, d));
	if (day.getUTCFullYear() !== y || day.getUTCMonth() !== m - 1 || day.getUTCDate() !== d) return null;
	if (value.length === 10) return { date: value };
	const at = Date.parse(value.replace(" ", "T"));
	return Number.isNaN(at) ? null : { at };
}

/**
 * The evidence `facts` give against `refs`: a merged or closed PR, a closed issue, a quest path the upstream default
 * branch deleted, or a date passed (on or past it, strictly past it for `after`). An open or unreadable PR
 * or issue, a quest still there, or a date still ahead gives none.
 */
export function evidence(refs: readonly Ref[], facts: Facts): Evidence[] {
	const found: Evidence[] = [];
	for (const ref of refs) {
		const label = refLabel(ref);
		if (ref.kind === "github") {
			const fact = facts.github.get(label);
			const at = fact !== undefined && "at" in fact && fact.at !== null ? ` ${fact.at}` : "";
			if (fact?.type === "pull" && fact.state === "merged")
				found.push({ kind: "pr-merged", ref: label, detail: `merged${at}` });
			else if (fact?.type === "pull" && fact.state === "closed")
				found.push({ kind: "pr-closed", ref: label, detail: `closed unmerged${at}` });
			else if (fact?.type === "issue" && fact.state === "closed") {
				const reason = fact.reason === null ? "" : ` as ${fact.reason.toLowerCase().replace(/_/g, " ")}`;
				found.push({ kind: "issue-closed", ref: label, detail: `closed${reason}${at}` });
			}
		} else if (ref.kind === "quest") {
			if (facts.finished.has(ref.path))
				found.push({ kind: "quest-done", ref: label, detail: "deleted from the upstream default branch" });
		} else {
			const moment = instant(ref.value)!;
			const strict = ref.condition === "after";
			const passed =
				"date" in moment
					? strict
						? facts.today > moment.date
						: facts.today >= moment.date
					: strict
						? facts.now > moment.at
						: facts.now >= moment.at;
			if (passed) found.push({ kind: "date-passed", ref: label, detail: `${ref.condition} ${ref.value}` });
		}
	}
	return found;
}
