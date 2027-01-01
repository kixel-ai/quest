// A PR body: every section `quest` reads or writes in one, parsed from the Markdown AST so an example inside a code
// fence, a quote, or raw HTML is text, and edited so all prose outside the targeted section stays byte for byte.

import { createHash } from "node:crypto";
import type { ListItem, Nodes, Paragraph, Root, RootContent } from "mdast";

import { FINDERS, type Finder } from "./breakage";
import { collectDefinitions, itemParts, markdown, rendered, SIZES, type Size, TooComplex } from "./doc";
import { InputError, Refusal } from "./forge";
import { SEVERITIES, type Severity } from "./reviews";
import { supersededReferences } from "./supersedes";
import {
	type ItemLink,
	isPhysicalWait,
	MAINTAINER,
	onMaintainer,
	question,
	readDraftWait,
	readWait,
	WAITING,
	type Wait,
	type WaitItem,
} from "./waiting";

/** A level-2 section of a PR body that `quest` reads or writes. */
type PrSection = "Summary" | "Waiting" | "Scheduled" | "Decisions" | "Caused by" | "Models" | "Review" | "Validation";
export type EditableSection = "Summary" | "Validation" | "Review" | "Models";

/** One section of a PR body, as source offsets. */
interface Section {
	/** The start of its heading's line. */
	heading: number;
	/** The end of its heading's line, where its content starts. */
	start: number;
	/** The next level-1 or level-2 heading's line, or the body's end. */
	end: number;
	/** The top-level nodes after its heading. */
	nodes: RootContent[];
}

/** Where a node parsed from text starts and ends. */
const span = (node: Nodes): [number, number] => [node.position?.start.offset ?? 0, node.position?.end.offset ?? 0];

let last: { body: string; tree: Root | TooComplex } | undefined;
/** The body's tree, read only. The gates of one PR each read the same body, so the last one is kept. */
function parsed(body: string): Root {
	if (last?.body !== body) last = { body, tree: attempt(body) };
	if (last.tree instanceof TooComplex) throw last.tree;
	return last.tree;
}

function attempt(body: string): Root | TooComplex {
	try {
		return markdown(body, "the PR description");
	} catch (error) {
		if (error instanceof TooComplex) return error;
		throw error;
	}
}

/** Why `body` is too complex to read, or null. Its readers take {@link STAND_IN} for it, which keeps the PR from landing. */
export function unreadable(body: string): string | null {
	try {
		parsed(body);
		return null;
	} catch (error) {
		if (error instanceof TooComplex) return error.message;
		throw error;
	}
}

/** What an unreadable body says: a step only a person can take, and a decision nobody settled. */
const STAND_IN = `## Waiting

- Maintainer (action): the PR description nests or marks up too much Markdown to read, so simplify it

## Decisions

- AFK (unsure): the PR description is too complex to read
`;

/** The body to read for `body`, so that one too complex to read holds its PR instead of saying nothing. */
const readable = (body: string): string => (unreadable(body) === null ? body : STAND_IN);

/**
 * Each section titled `title`, whatever its case or markup. Only top-level headings count, as Markdown parses them, so
 * one inside a code fence, a list, or a quote is text.
 */
function sections(body: string, title: PrSection, tree: Root = parsed(body)): Section[] {
	const found: Section[] = [];
	let open: Omit<Section, "end"> | undefined;
	for (const node of tree.children) {
		if (node.type !== "heading" || node.depth > 2) {
			open?.nodes.push(node);
			continue;
		}
		const [from, to] = span(node);
		const heading = body.lastIndexOf("\n", from - 1) + 1;
		if (open !== undefined) found.push({ ...open, end: heading });
		const named = node.depth === 2 && rendered(node).trim().toLowerCase() === title.toLowerCase();
		open = named ? { heading, start: to, nodes: [] } : undefined;
	}
	if (open !== undefined) found.push({ ...open, end: body.length });
	return found;
}

/** The source under `body`'s `## <title>` headings, or null without one. */
export function sectionText(written: string, title: PrSection): string | null {
	const body = readable(written);
	const found = sections(body, title);
	return found.length === 0 ? null : found.map(({ start, end }) => body.slice(start, end)).join("\n");
}

/** One list item, nested ones included. */
interface Item {
	/** Its 1-based source line. */
	line: number;
	/** Its own source, without its marker, nested lists, or code blocks, on one line. */
	text: string;
	node: ListItem;
}

/** Every list item in `body`'s `## <title>` sections, in source order. */
function items(written: string, title: PrSection): Item[] {
	const body = readable(written);
	return sections(body, title).flatMap(({ nodes }) => listItems(body, nodes));
}

function listItems(body: string, nodes: readonly Nodes[]): Item[] {
	const found: Item[] = [];
	const visit = (nodes: readonly Nodes[]) => {
		for (const list of nodes) {
			if (list.type !== "list") continue;
			for (const node of list.children) {
				const own = node.children.filter((child) => child.type !== "list" && child.type !== "code");
				const text = own.map((child) => oneLine(body.slice(...span(child)))).join(" ");
				found.push({ line: node.position?.start.line ?? 1, text, node });
				visit(node.children);
			}
		}
	};
	visit(nodes);
	return found;
}

/** `text` with each line break and the indentation around it as one space. */
const oneLine = (text: string) =>
	text
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.join(" ");

// The checkbox GitHub renders at the start of a task-list item.
const TASK = /^\[[ xX]\] /;

/** Whether an item is checked off as `- [x]`, which settles it. */
const settled = (body: string, item: ListItem) => /^\S+[ \t]+\[[xX]\] /.test(body.slice(...span(item)));

/** Whether a PR body hands its draft back to the maintainer; only the `## Waiting` heading's presence matters. */
export function handedBack(body: string): boolean {
	return sections(readable(body), WAITING).length > 0;
}

/**
 * Each item a PR body hands back and has not checked off, as `handBackWaits` reads it, with its rendered text, the destinations of the links
 * it holds, and any choice list problem that made it prose.
 */
export function handBackItems(written: string): WaitItem[] {
	const body = readable(written);
	const found: WaitItem[] = [];
	const collapse = (value: string) => value.replace(/\s+/g, " ").trim();
	const tree = parsed(body);
	const definitions = collectDefinitions(tree, body);
	const links = (nodes: Nodes[]): ItemLink[] =>
		nodes.flatMap((node) => {
			const url =
				node.type === "link"
					? node.url
					: node.type === "linkReference"
						? definitions.get(node.identifier)?.url
						: undefined;
			const own = url === undefined ? [] : [{ url, text: collapse(rendered(node)) }];
			return [...own, ...("children" in node ? links(node.children) : [])];
		});
	for (const { heading, nodes } of sections(body, WAITING, tree)) {
		const listed = nodes.filter((node) => node.type === "list").flatMap((list) => list.children);
		const items = listed
			.filter((item) => !settled(body, item))
			.map((item): WaitItem => {
				// GitHub renders a leading `[ ]` or `[x]` as a task-list checkbox, so the item's text follows it.
				const parts = itemParts(item);
				if (typeof parts[0] === "string") parts[0] = parts[0].replace(TASK, "");
				const { wait, problems } = readDraftWait({ line: item.position?.start.line ?? 1, parts });
				return question(wait, collapse(rendered(item)), links([item]), problems);
			});
		if (listed.length === 0) {
			const source = collapse(nodes.map(rendered).join(" "));
			items.push({
				wait: {
					line: body.slice(0, heading).split("\n").length,
					party: MAINTAINER,
					kind: "prose",
					text: source || "the draft hands back without saying what it waits on",
				},
				problems: [],
				source,
				links: links(nodes),
			});
		}
		found.push(...items);
	}
	return found;
}

/**
 * What a PR body hands back: one wait per item of each hand-back section's
 * top-level lists, with lines counted in `body`. A draft hands back to the
 * maintainer, so an item that names no party is theirs. A section without
 * items still hands the draft back, so it reads as one maintainer item
 * holding its prose. An item with a malformed choice list reads as prose,
 * since nothing checks a PR body; `handBackItems` names what broke it.
 */
export function handBackWaits(body: string): Wait[] {
	return handBackItems(body).map((item) => item.wait);
}

/**
 * The items of `body`'s `## <title>` sections as a quest's section of that name takes them: their source, less any
 * checkbox and any wait checked off, with `Maintainer:` before one that names no party. `problems` says what no quest could hold as written.
 */
export function questItems(body: string, title: "Waiting" | "Scheduled"): { items: string[]; problems: string[] } {
	const items: string[] = [];
	const problems: string[] = [];
	for (const { nodes } of sections(body, title)) {
		const found = nodes.filter((node) => node.type === "list").flatMap((list) => list.children);
		if (found.length === 0) {
			const text = nodes.map(rendered).join(" ").replace(/\s+/g, " ").trim();
			if (text === "") problems.push(`## ${title} has no items`);
			else items.push(title === "Waiting" ? `- ${MAINTAINER}: ${text}` : `- ${text}`);
		}
		for (const item of found) {
			if (title === "Waiting" && settled(body, item)) continue;
			const [, marker, source] =
				/^([-*+]|\d+[.)])[ \t]+(?:\[[ xX]\] )?([\s\S]*)$/.exec(body.slice(...span(item)))! ?? [];
			if (marker === undefined || source === undefined) {
				problems.push(`## ${title} has an item with no text`);
				continue;
			}
			const parts = itemParts(item);
			if (typeof parts[0] === "string") parts[0] = parts[0].replace(TASK, "");
			const entry = { line: item.position?.start.line ?? 1, parts };
			let party = "";
			if (title === "Waiting") {
				const parsed = readWait(entry);
				const draft = readDraftWait(entry);
				const issues = draft.problems.length ? draft.problems : parsed.problems;
				problems.push(...issues.map(({ message }) => message));
				if (parsed.wait === null && issues.length === 0) party = `${MAINTAINER}: `;
			}
			items.push(`${marker} ${party}${source}`);
		}
	}
	return { items, problems };
}

/** What `## Waiting` still asks of the maintainer: each item that names no other party. A bare heading asks nothing. */
export function openMaintainerWaits(body: string): string[] {
	return handBackItems(body).flatMap(({ wait, source }) =>
		onMaintainer(wait) && source !== "" ? [source.replace(TASK, "")] : [],
	);
}

/**
 * Whether any item in `body`'s `## Waiting` section — checked off or still open — is a human-only physical action
 * (`Maintainer (action):` or `Maintainer (PC):`). Used when `[repo] decisions = "orchestrator"` drops `## Waiting` so
 * physical steps still require a human merge pick.
 */
export function hasActionWait(body: string): boolean {
	for (const { nodes } of sections(readable(body), WAITING)) {
		const listed = nodes.filter((node) => node.type === "list").flatMap((list) => list.children);
		for (const item of listed) {
			const parts = itemParts(item);
			if (typeof parts[0] === "string") parts[0] = parts[0].replace(TASK, "");
			const { wait } = readDraftWait({ line: item.position?.start.line ?? 1, parts });
			if (isPhysicalWait(wait)) return true;
		}
	}
	return false;
}

/** `body` without its hand-back sections, which `quest pr ready` drops as it marks a draft ready. */
export function withoutHandBack(body: string): string {
	return patchPrBody(body, [{ op: "drop", section: WAITING }]).trimEnd();
}

/**
 * Who made a decision, by the label its `## Decisions` item opens with. `afk-unsure` is one `/quest-afk` flagged for
 * `/quest-back`, which holds its PR until settled. Nothing writes `advisor` now, but older PRs hold it.
 */
export const DECIDERS = {
	maintainer: "Maintainer",
	orchestrator: "Orchestrator",
	advisor: "Advisor",
	afk: "AFK",
	"afk-unsure": "AFK (unsure)",
	agent: "Agent",
	triage: "Triage",
} as const;
export type Decider = keyof typeof DECIDERS;

/** One `## Decisions` item. */
export interface DecisionItem {
	/** Its place among the body's decisions, from 1, which settling one never shifts. */
	index: number;
	/** Null for an item that names nobody known, or opens struck through. */
	by: Decider | null;
	/** What was decided, as written after the label. */
	text: string;
	/** What a `[settles <id>]` citation names it by: a hash of who decided and everything it says. */
	id: string;
	/** The entries it explicitly settles, by ID. Only a plain `Maintainer:` or `Orchestrator:` entry holds any. */
	settles: ReadonlySet<string>;
}

const LABEL = /^[*_`\s]*(?:(AFK\s*\(unsure\))|(Maintainer|Orchestrator|Advisor|AFK|Agent|Triage)\b)/i;
/** A label as written, with any markup around it, up to what was decided. */
const WRITTEN = /^(?:\[[ xX]\] )?([*_`]*)(?:AFK[\s*_`]*\([*_`]*unsure[*_`]*\)|[a-z]+)[*_`]*\s*:?\1?\s*/i;

/** Every `## Decisions` item. Case, spacing, and markup are loose, so a near-miss `AFK (unsure)` still holds its PR. */
export function decisions(written: string): DecisionItem[] {
	const body = readable(written);
	const found = items(body, "Decisions");
	if (found.length === 0) return [];
	const references = referenced(body);
	const copies = new Map<string, number>();
	return found.map(({ text: source, node }, at) => {
		const by = decider(node);
		const text = by === null ? source : source.replace(WRITTEN, "");
		// Code blocks, nested items, and link targets are part of the decision, though `text` leaves them out.
		const rest = node.children.filter(({ type }) => type === "list" || type === "code");
		const parts = [text, ...rest.map((child) => body.slice(...span(child))), ...references(node)];
		// Long enough that no author can write a second decision with the ID of a settled one.
		const hash = digest([by ?? "", ...parts]).slice(0, 32);
		const copy = (copies.get(hash) ?? 0) + 1;
		copies.set(hash, copy);
		return { index: at + 1, by, text, id: copy === 1 ? hash : `${hash}-${copy}`, settles: settlements(node) };
	});
}

/** A hash of `parts`, ignoring how each is wrapped and indented. */
const digest = (parts: readonly string[]): string =>
	createHash("sha256")
		.update(parts.map((part) => part.trim().replace(/\s+/g, " ")).join("\0"))
		.digest("hex");

/**
 * Reads a digest of each link, image, and footnote definition a node uses, since an edit there changes what it says. Each
 * is hashed once and read once per node, so a body repeating references to a long one costs no more than its length. The
 * node's own source, which its reader hashes too, says which reference uses which.
 */
function referenced(body: string): (node: Nodes) => Iterable<string> {
	const definitions = new Map<string, string>();
	const collect = (node: Nodes) => {
		if (node.type === "definition" || node.type === "footnoteDefinition") {
			const key = `${node.type === "definition" ? "" : "^"}${node.identifier}`;
			if (!definitions.has(key)) definitions.set(key, digest([body.slice(...span(node))]));
		}
		if ("children" in node) for (const child of node.children) collect(child);
	};
	collect(parsed(body));
	return (node) => {
		const used = new Set<string>();
		const read = (node: Nodes) => {
			const key =
				node.type === "linkReference" || node.type === "imageReference"
					? node.identifier
					: node.type === "footnoteReference"
						? `^${node.identifier}`
						: undefined;
			const own = key === undefined ? undefined : definitions.get(key);
			if (own !== undefined) used.add(own);
			if ("children" in node) for (const child of node.children) read(child);
		};
		read(node);
		return used;
	};
}

const DECISION_ID = "[0-9a-f]{32}(?:-[1-9]\\d*)?";
/** Whether `value` is written as a decision's ID, whatever the body holds. */
export const isDecisionId = (value: string): boolean => new RegExp(`^${DECISION_ID}$`).test(value);
/** One whole citation. A bracket holding anything else settles nothing. */
const SETTLES = new RegExp(`\\[settles:?\\s+(${DECISION_ID}(?:(?:\\s*,\\s*|\\s+)${DECISION_ID})*)\\s*\\]`, "gi");
/** The label a settling entry opens with. {@link LABEL} is loose so that it blocks more; this settles, so it is exact. */
const SETTLER = /^(?:Maintainer|Orchestrator):/i;

/**
 * The IDs an entry cites as `[settles <id>]` in the plain text of its first paragraph. Code, links, struck-through text,
 * and a paragraph with raw HTML, which can hide text, cite nothing.
 */
function settlements({ children: [lead] }: ListItem): ReadonlySet<string> {
	if (lead?.type !== "paragraph") return new Set();
	let html = false;
	const visible = (node: Nodes): string => {
		if (node.type === "html") html = true;
		if (node.type === "text") return node.value;
		if (node.type === "break") return " ";
		return node.type === "paragraph" || node.type === "strong" || node.type === "emphasis"
			? node.children.map(visible).join("")
			: "\0";
	};
	const text = visible(lead);
	// The label may be a code span, as `quest pr decide` also reads it.
	if (html || !SETTLER.test(rendered(lead))) return new Set();
	return new Set([...text.matchAll(SETTLES)].flatMap(([, ids]) => ids!.toLowerCase().split(/[\s,]+/)));
}

function decider(item: ListItem): Decider | null {
	const [lead] = item.children;
	if (lead === undefined || (lead.type === "paragraph" && lead.children[0]?.type === "delete")) return null;
	const label = LABEL.exec(rendered(lead).trim().replace(TASK, ""));
	if (label === null) return null;
	return label[1] !== undefined ? "afk-unsure" : (label[2]!.toLowerCase() as Decider);
}

/** Who a base lets settle decisions, and whether the PR's author may write for them. */
interface Settling {
	/** Whether the base sets `[repo] decisions = "orchestrator"`. */
	orchestrator?: boolean;
	/** False when the PR's author cannot push, since they wrote whatever its body says settled it. */
	trusted?: boolean;
}

/** Whether a `settler` entry may settle one `by` wrote. Only the maintainer settles `AFK (unsure):` or `Orchestrator:`. */
function maySettle(settler: Decider | null, by: Decider | null, orchestrator: boolean): boolean {
	if (by === "agent" || by === "afk") return settler === "maintainer" || (orchestrator && settler === "orchestrator");
	return settler === "maintainer" && (by === "afk-unsure" || by === "orchestrator");
}

/**
 * The entry among `all` that settles `entry`: one allowed to that cites its exact ID. Nothing settles by proximity, by
 * index, or through another entry.
 */
export function settledBy<Entry extends Pick<DecisionItem, "by" | "id" | "settles">>(
	entry: Pick<DecisionItem, "by" | "id">,
	all: readonly Entry[],
	{ orchestrator = false, trusted = true }: Settling = {},
): Entry | undefined {
	if (!trusted) return undefined;
	return all.find(({ by, settles }) => settles.has(entry.id) && maySettle(by, entry.by, orchestrator));
}

/** How many unsettled `AFK (unsure):` items `body`'s `## Decisions` holds; any keeps its PR from landing. */
export function afkUnsure(body: string, { trusted }: Pick<Settling, "trusted"> = {}): number {
	const all = decisions(body);
	return all.filter((entry) => entry.by === "afk-unsure" && !settledBy(entry, all, { trusted })).length;
}

interface Citation {
	value: string;
	explicit: boolean;
}

// Read visible text across emphasis, keeping code spans and link labels intact even when they contain spaces.
function citationTokens(item: ListItem): Citation[] {
	const found: Citation[] = [];
	let text = "";
	const flush = () => {
		const previous = found.at(-1);
		const suffix = previous?.explicit && /^:\d+(?:-\d+)?/.exec(text);
		if (suffix) {
			previous.value += suffix[0];
			text = text.slice(suffix[0].length);
		}
		const words = text.matchAll(/(?:^|\s)\(?(?:"([^"]+)"|'([^']+)'|([^\s"']+?))\)?[.,:;]?(?=\s|$)/g);
		for (const word of words) found.push({ value: (word[1] ?? word[2] ?? word[3])!, explicit: false });
		text = "";
	};
	const visit = (node: Nodes): void => {
		if (node.type === "link" || node.type === "linkReference" || node.type === "inlineCode") {
			flush();
			const value = oneLine(rendered(node));
			if (value !== "") found.push({ value, explicit: true });
		} else if (node.type === "text") text += node.value;
		else if (node.type === "break") text += " ";
		else if ("children" in node) for (const child of node.children) visit(child);
	};
	for (const child of item.children) {
		if (child.type === "list" || child.type === "code") continue;
		text += " ";
		visit(child);
	}
	flush();
	return found;
}

const REVIEW_SEATS = /^`?(?:pick|second|third)(?:,(?:pick|second|third))*`?\s+/;
const LINE = /:\d+(?:-\d+)?$/;

/** Prefer the report's seat and location, including a whole file. Prose must cite a line explicitly. */
function reviewPlace({ text, node }: Item): string | undefined {
	const tokens = citationTokens(node);
	if (REVIEW_SEATS.test(text)) {
		const [, first, next] = tokens;
		if (!first) return undefined;
		if (first.explicit || LINE.test(first.value)) return first.value;
		// An unquoted path with spaces could otherwise settle on its suffix alone.
		if (next && /[./]/.test(first.value) && /[./]/.test(next.value)) return undefined;
	}
	return tokens.find(({ value }) => LINE.test(value))?.value;
}

const mechanicalFix = (line: string) => /^mechanical fix by .+: `.*` \(head [a-f0-9]{40}\)$/.test(line);

/** Preserve even uncited leaves for write protection. Only standalone quest-land records are exempt. */
function readReview(written: string) {
	const body = readable(written);
	const places: string[] = [];
	const questions: string[] = [];
	const definitions = collectDefinitions(parsed(body), body);
	const targets = (node: Nodes): string[] => {
		const own =
			node.type === "linkReference" || node.type === "imageReference" ? definitions.get(node.identifier) : undefined;
		const nested = "children" in node ? node.children.flatMap(targets) : [];
		return own ? [own.url, ...nested] : nested;
	};
	const invalid: string[] = [];
	let count = 0;
	const lines = (node: Nodes) =>
		body
			.slice(...span(node))
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter(Boolean);
	for (const { nodes } of sections(body, "Review")) {
		for (const node of nodes) {
			if (node.type !== "list") {
				for (const line of lines(node)) if (node.type !== "paragraph" || !mechanicalFix(line)) invalid.push(line);
				continue;
			}
			for (const item of listItems(body, [node])) {
				if (item.node.children.some(({ type }) => type === "list")) continue;
				count++;
				const place = reviewPlace(item);
				if (!place || /^:\d+(?:-\d+)?$/.test(place)) invalid.push(...lines(item.node));
				else {
					places.push(place);
					// Seats can change between rounds. Protect both the source (including link targets)
					// and the displayed question, which a definition elsewhere can change.
					const source = oneLine(body.slice(...span(item.node)))
						.replace(/^\S+\s+/, "")
						.replace(REVIEW_SEATS, "");
					const visible = oneLine(rendered(item.node)).replace(REVIEW_SEATS, "");
					questions.push(JSON.stringify([place, source, visible, targets(item.node)]));
				}
			}
		}
	}
	return { places, questions, count, invalid };
}

/** Earlier rounds can leave decisions in the body that the latest passing review never saw. */
export function listsReview(body: string): boolean {
	const { count, invalid } = readReview(body);
	return count > 0 || invalid.length > 0;
}

/** The exact nonblank lines that cannot be settled as review decisions. */
export const invalidReviewLines = (body: string): string[] => readReview(body).invalid;

/** Explain how to repair the section without telling agents to delete protected list items. */
export function reviewRefused(body: string): string | null {
	const { count, invalid } = readReview(body);
	if (!invalid.length) return null;
	const repair = count
		? 'Cite each item and settle it in ## Decisions. Only a maintainer can clear obsolete bullets with QUEST_USER_ASKED=1 quest pr edit --section Review --body "" <pr>.'
		: 'After moving the text, clear it with quest pr edit --section Review --body "" <pr>.';
	return `Unrecognized ## Review content: ${invalid.map((line) => JSON.stringify(line)).join(", ")} — move summaries and history to ## Validation. Keep only flagged decision bullets citing path:line or a seat followed by a code span or link naming the path. ${repair}`;
}

/** No subset of a malformed section can settle the whole review. */
export function reviewPlaces(body: string): string[] {
	const { places, invalid } = readReview(body);
	return invalid.length ? [] : places;
}

/** Count each location once per decision. A whole file needs a code span or link on both sides. */
export function decisionCitations(body: string) {
	const all = decisions(body);
	return items(body, "Decisions").map(({ node }, at) => ({
		...all[at]!,
		places: new Set(
			citationTokens(node)
				.filter(({ value, explicit }) => explicit || LINE.test(value))
				.map(({ value }) => value),
		),
	}));
}

/** Each flagged location needs at least as many settling entries as there are items citing it. */
export function settlesReview(body: string, { orchestrator = false }: { orchestrator?: boolean } = {}): boolean {
	const cited = new Map<string, number>();
	for (const place of reviewPlaces(body)) cited.set(place, (cited.get(place) ?? 0) + 1);
	if (!cited.size) return false;
	const settled = decisionCitations(body).filter(
		({ by }) => by === "maintainer" || (orchestrator && by === "orchestrator"),
	);
	return [...cited].every(([place, count]) => settled.filter(({ places }) => places.has(place)).length >= count);
}

/** What `body`'s `## Models` records: each `Size:` line's value, even a blank one, and each `Implementer:` line whole. */
export function models(written: string): { sizes: string[]; implementers: string[] } {
	const body = readable(written);
	const lines: string[] = [];
	const visit = (nodes: readonly Nodes[]) => {
		for (const node of nodes) {
			if (node.type === "paragraph") lines.push(...body.slice(...span(node)).split("\n"));
			else if (node.type === "list" || node.type === "listItem") visit(node.children);
		}
	};
	for (const { nodes } of sections(body, "Models")) visit(nodes);
	const named = (label: string) => lines.map((line) => line.trim()).filter((line) => line.startsWith(label));
	return {
		sizes: named("Size:").map((line) => line.slice("Size:".length).trim()),
		implementers: named("Implementer:"),
	};
}

/** The first size `body`'s `## Models` records that Quest knows, or null. */
export const recordedSize = (body: string): Size | null =>
	(models(body).sizes.find((size) => (SIZES as readonly string[]).includes(size)) as Size | undefined) ?? null;

/** Why a body's `## Caused by` lines cannot be written, or null when they all pass. */
export function causedByRefused(body: string): string | null {
	const missing: number[] = [];
	const unnamed: number[] = [];
	const unrated: number[] = [];
	for (const line of causedBy(body)) {
		if (line.found === null) missing.push(line.at);
		else if (line.found === "reviewer" && line.reviewer === null) unnamed.push(line.at);
		else if (line.severity === null) unrated.push(line.at);
	}
	const subject = (lines: number[]) =>
		`its \`## Caused by\` ${lines.length === 1 ? "line" : "lines"} ${lines.join(", ")} of its description ${lines.length === 1 ? "names" : "name"}`;
	const problems = [];
	if (missing.length > 0)
		problems.push(
			`${subject(missing)} a culprit with no finder from ${FINDERS.join(", ")}. Use (found by <finder>; severity <low|medium|high>), such as "(found by check; severity medium)"`,
		);
	if (unnamed.length > 0)
		problems.push(
			`${subject(unnamed)} a reviewer without giving a name. Add the name of the reviewer who found the bug after "found by reviewer"`,
		);
	if (unrated.length > 0)
		problems.push(
			`${subject(unrated)} a culprit with no severity. Add "severity <${SEVERITIES.join("|")}>" to its parenthesized fields, such as "(found by check; severity medium)"`,
		);
	return problems.length === 0
		? null
		: `${problems.join(". ")} and pick it again, since editing the description is enough`;
}

const sizeRank = (size: Size): number => SIZES.indexOf(size);
const decisionKey = ({ by, text }: DecisionItem): string => `${by ?? ""}\u0000${text}`;
const causedKey = ({ repository, culprit, incident }: Caused): string =>
	`${repository}#${culprit}\u0000${incident ?? ""}`;
const counts = (values: readonly string[]) => {
	const found = new Map<string, number>();
	for (const value of values) found.set(value, (found.get(value) ?? 0) + 1);
	return found;
};
const missingFrom = (before: readonly string[], after: readonly string[]): string[] => {
	const remaining = counts(after);
	return before.flatMap((value) => {
		const count = remaining.get(value) ?? 0;
		if (count > 0) {
			remaining.set(value, count - 1);
			return [];
		}
		return [value];
	});
};

/** Every parsed `Supersedes:` reference, so a full-body edit cannot hide one from landing. */
const supersedesKeys = (body: string): string[] =>
	supersededReferences(body).map(({ repository, number, head }) => `${repository ?? ""}#${number}\u0000${head ?? ""}`);

/** The question's own text stays the same when a malformed nested choice list is repaired. */
const waitingItems = (body: string) => {
	const open: string[] = [];
	const checked: string[] = [];
	for (const { nodes } of sections(body, WAITING)) {
		const listed = nodes.filter((node) => node.type === "list").flatMap((list) => list.children);
		if (listed.length === 0) {
			const prose = oneLine(nodes.map(rendered).join(" ")).replace(TASK, "").trim();
			if (prose) open.push(prose);
			continue;
		}
		for (const item of listed) {
			const own = item.children.filter((child) => child.type !== "list" && child.type !== "code");
			const text = oneLine(own.map(rendered).join(" ")).replace(TASK, "").trim();
			if (text) (settled(body, item) ? checked : open).push(text);
		}
	}
	return { open, checked };
};

const modelWriteProblems = (body: string): string[] => {
	const sizes = models(body).sizes;
	if (sizes.length > 1) return [`the PR's ## Models record names ${sizes.length} sizes`];
	const size = sizes[0];
	if (size === undefined || (SIZES as readonly string[]).includes(size)) return [];
	if (size === "") return ["the PR's ## Models record has a Size: line that names no size"];
	return [`the PR's ## Models record names size ${size}, not one of ${SIZES.join(", ")}`];
};

const bodyWriteProblems = (body: string, before?: string, section?: EditableSection): string[] => {
	const problems: string[] = [];
	// A neighboring edit (including a link definition) may change how a section parses.
	const content = (source: string, title: PrSection) =>
		JSON.stringify(
			sections(source, title).map(({ nodes }) => nodes),
			(key, value) => (key === "position" ? undefined : value),
		);
	const changed = (title: PrSection) =>
		section === undefined ||
		section === title ||
		before === undefined ||
		content(before, title) !== content(body, title);
	const review = changed("Review") && reviewRefused(body);
	if (review) problems.push(review);
	const caused = causedByRefused(body);
	if (caused !== null) problems.push(caused);
	if (changed("Waiting"))
		for (const item of handBackItems(body))
			if (item.problems.length > 0) problems.push(...item.problems.map(({ message }) => message));
	if (changed("Models")) {
		if (models(body).implementers.length > 0)
			problems.push("## Models cannot contain Implementer: lines; record the model size without naming an implementer");
		problems.push(...modelWriteProblems(body));
	}
	return problems;
};
/**
 * Reasons a PR-body write must be refused. The governance checks are intentionally pure so create, full replacement,
 * and section-scoped edits all make the same decision before a forge write.
 */
export function validatePrBodyWrite(
	after: string,
	options: { before?: string; section?: EditableSection; allowGovernanceBypass: boolean },
): string[] {
	const before = options.before;
	const complex = unreadable(after);
	if (complex !== null) return [complex];
	const reasons = bodyWriteProblems(after, before, options.section);
	if (options.allowGovernanceBypass) return reasons;
	if (before !== undefined && unreadable(before) !== null)
		return [
			...reasons,
			"the current PR description is too complex to check this edit against, so only a maintainer can replace it, with QUEST_USER_ASKED=1 or on GitHub",
		];

	const afterDecisions = decisions(after);
	if (before === undefined) {
		if (afterDecisions.some(({ by }) => by === "maintainer"))
			reasons.push("adding a Maintainer: decision requires quest pr decide --by maintainer with QUEST_USER_ASKED=1");
		return reasons;
	}

	if (handedBack(before) && !handedBack(after))
		reasons.push("removing ## Waiting belongs to quest pr ready, which records the hand-back before dropping it");
	else if (hasActionWait(before) && !hasActionWait(after))
		reasons.push("keep the physical action in ## Waiting so quest pr ready can require a human pick");
	const previous = waitingItems(before);
	const current = waitingItems(after);
	// A retained checkmark cannot settle a second copy of the same question.
	const newlyChecked = missingFrom(current.checked, previous.checked);
	const removedWait = missingFrom(previous.open, [...current.open, ...newlyChecked]);
	if (removedWait.length > 0) reasons.push(`deleting an unchecked ## Waiting item is forbidden: ${removedWait[0]}`);

	const beforeDecisions = decisions(before);
	const beforeMaintainer = beforeDecisions.filter(({ by }) => by === "maintainer").map(decisionKey);
	const afterMaintainer = afterDecisions.filter(({ by }) => by === "maintainer").map(decisionKey);
	if (
		missingFrom(beforeMaintainer, afterMaintainer).length > 0 ||
		missingFrom(afterMaintainer, beforeMaintainer).length > 0
	)
		reasons.push("adding, removing, or changing a Maintainer: decision belongs to quest pr decide --by maintainer");
	const protectedDecisions = beforeDecisions.map(decisionKey);
	const remainingDecisions = afterDecisions.map(decisionKey);
	if (missingFrom(protectedDecisions, remainingDecisions).length > 0)
		reasons.push("removing or relabeling an existing ## Decisions entry is forbidden");
	if (missingFrom(causedBy(before).map(causedKey), causedBy(after).map(causedKey)).length > 0)
		reasons.push("removing an existing ## Caused by culprit entry is forbidden; use quest pr caused-by to update it");

	const previousReview = readReview(before);
	const currentReview = readReview(after);
	if (missingFrom(previousReview.places, currentReview.places).length > 0)
		reasons.push("removing an already-cited ## Review location is forbidden");
	else if (missingFrom(previousReview.questions, currentReview.questions).length > 0)
		reasons.push("changing an already-cited ## Review question is forbidden; answer it in ## Decisions");
	if (missingFrom(supersedesKeys(before), supersedesKeys(after)).length > 0)
		reasons.push("removing a Supersedes: line is forbidden because it protects takeover and parked drafts");
	if (currentReview.count < previousReview.count)
		reasons.push(
			"removing an existing ## Review decision is forbidden. Cite its path:line and settle it in ## Decisions, or ask a maintainer to remove obsolete bullets",
		);

	const sizeBefore = recordedSize(before);
	if (sizeBefore !== null) {
		const sizeAfter = recordedSize(after);
		if (sizeAfter === null || sizeRank(sizeAfter) < sizeRank(sizeBefore))
			reasons.push(`## Models must keep Size: ${sizeBefore} or a larger recorded size`);
	}
	return reasons;
}

// `## Caused by` lines, as the guide writes them:
// `- [owner/repo#N](url) - what it got wrong (found by check|reviewer <name>|queue|canary|person|customer; severity
// low|medium|high; replaces <PR URL>; incident <id>)`.
// A line that does not start with its culprit explains why no single PR caused the fix, and needs no finder.

/** One `## Caused by` line that names a culprit. */
interface Caused {
	/** The culprit's repository as lowercase `owner/repo`. */
	repository: string;
	culprit: number;
	/** Null when the line names none, or one outside {@link FINDERS}. */
	found: Finder | null;
	/** The reviewer a `reviewer` finder names, or null. */
	reviewer: string | null;
	/** The incident ID the line names, if any. */
	incident: string | null;
	/** How far the regression reached, when the line says. */
	severity: Severity | null;
	/** The earlier fix, closed unmerged, that this line's fix redoes, as its URL or a link to it names it. */
	replaces: { repository: string; number: number } | null;
	/** The line's number in the body, from 1. */
	at: number;
}

/** The culprit a line starts with, as the guide's link or a bare reference, with the ` - ` that opens what it got wrong. */
const CULPRIT = /^\[?([\w.-]+\/[\w.-]+)#(\d+)\]?(?:\([^)]*\))?(\s+[-\u2013\u2014:]\s)?/;
/** The parenthesized group that ends a line, where a Markdown link's parentheses may stand. */
const GROUP = /\(((?:[^()]|\([^()]*\))*)\)(?:\s*\.)?$/;
/** A group's first field naming its finder, `found by [a|an|the] <finder> …`, and what follows the finder. */
const FOUND = /^\s*found by\s+(?:(?:an?|the)\s+)?([A-Za-z]+)(?![\w-])([^()]*)$/i;
/** An incident runs to the next valid field, with spaces and semicolons allowed in its ID. */
const INCIDENT = /^\s*incident\s+(.*)$/i;
const SEVERITY = new RegExp(`^\\s*severity\\s+(${SEVERITIES.join("|")})\\s*$`, "i");
const REPLACES = /^\s*replaces\s+(\S+)\s*$/i;
/** A pull request as its URL or a Markdown link to it names it. */
const PULL_URL = /^(?:\[[^\]]*\]\()?https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)\)?$/i;
/** The longest reviewer name a line keeps; anything longer is prose, not a name. */
const NAME_LIMIT = 100;

function replacedFix(field: string): Caused["replaces"] {
	const match = PULL_URL.exec(REPLACES.exec(field)?.[1] ?? "");
	const number = Number(match?.[2]);
	if (match === null || !Number.isSafeInteger(number) || number < 1) return null;
	return { repository: (match[1] as string).toLowerCase(), number };
}

/** Every line of `body`'s `## Caused by` that starts with a culprit. */
export function causedBy(body: string): Caused[] {
	return items(body, "Caused by").flatMap(({ line, text }) => {
		const culprit = CULPRIT.exec(text);
		const fields = GROUP.exec(text)?.[1]?.split(";") ?? [];
		const said = FOUND.exec(fields[0] ?? "");
		// A reference opening the line with neither the dash nor a finder after it is context, not the culprit.
		if (culprit === null || (culprit[3] === undefined && said === null)) return [];
		const number = Number(culprit[2]);
		// No pull request is numbered 0 or past what a record holds.
		if (!Number.isSafeInteger(number) || number < 1) return [];
		const word = said?.[1]?.toLowerCase();
		const found = (FINDERS as readonly string[]).includes(word ?? "") ? (word as Finder) : null;
		const name = found === "reviewer" ? (said?.[2]?.trim() ?? "") : "";
		const metadata = fields.map((field) => ({
			severity: (SEVERITY.exec(field)?.[1]?.toLowerCase() as Severity | undefined) ?? null,
			replaces: replacedFix(field),
		}));
		const start = fields.findIndex((field) => INCIDENT.test(field));
		const end = metadata.findIndex(({ severity, replaces }, index) => index > start && (severity || replaces));
		const incident =
			start < 0 ? null : INCIDENT.exec(fields.slice(start, end < 0 ? undefined : end).join(";"))?.[1]?.trim();
		return [
			{
				repository: (culprit[1] as string).toLowerCase(),
				culprit: number,
				found,
				reviewer: name.length <= NAME_LIMIT && /[\p{L}\p{N}]/u.test(name) ? name : null,
				incident: incident || null,
				severity: metadata.find(({ severity }) => severity !== null)?.severity ?? null,
				replaces: metadata.find(({ replaces }) => replaces !== null)?.replaces ?? null,
				at: line,
			},
		];
	});
}

/** What a `## Caused by` line says beside its culprit's URL. */
export type NewCaused = Omit<Caused, "at" | "found" | "severity"> & { found: Finder; severity: Severity; why: string };

/** Whether a line reads back as `caused`. */
const readsAs = (read: Caused | undefined, caused: Omit<NewCaused, "why">): boolean =>
	read !== undefined &&
	(["repository", "culprit", "found", "reviewer", "severity", "replaces", "incident"] as const).every(
		(key) => JSON.stringify(read[key]) === JSON.stringify(caused[key]),
	);

/** The `## Caused by` item for `caused`, refusing one `causedBy` would not read back as given. */
export function causedByItem({ why, ...caused }: NewCaused): string {
	const { repository, culprit, found, reviewer, severity, replaces, incident } = caused;
	if ((found === "reviewer") !== (reviewer !== null))
		throw new InputError("a culprit names a reviewer exactly when a reviewer found it");
	const fields = [
		`found by ${found}${reviewer === null ? "" : ` ${reviewer}`}`,
		`severity ${severity}`,
		...(replaces === null ? [] : [`replaces https://github.com/${replaces.repository}/pull/${replaces.number}`]),
		...(incident === null ? [] : [`incident ${incident}`]),
	];
	const item = `[${repository}#${culprit}](https://github.com/${repository}/pull/${culprit}) - ${why.trim()} (${fields.join("; ")})`;
	const [read, ...rest] = causedBy(`## Caused by\n\n- ${item}\n`);
	if (why.trim() === "" || rest.length > 0 || !readsAs(read, caused))
		throw new InputError(`the ## Caused by line would not read back as given: ${item}`);
	return item;
}

/**
 * The body of the PR that retires the quest at `path`, naming the PR at `url` that must first merge into `base` and
 * closing `issues`, each `owner/repo#N`, that the quest owned: GitHub closes none for a PR into another base.
 */
export const retirementBody = (link: string, path: string, url: string, base: string, issues: readonly string[] = []) =>
	[
		`Retires [${path}](${link}) once ${url} merges into \`${base}\`; until then this PR holds the quest's claim.`,
		...issues.map((issue) => `Closes ${issue}`),
	].join("\n\n");

/** The PR in `owner/repo` a retirement PR's body names, and the base it must merge into, or null. */
export function retires(
	body: string,
	{ owner, repo }: { owner: string; repo: string },
): { number: number; base: string } | null {
	for (const node of parsed(readable(body)).children) {
		if (node.type !== "paragraph") continue;
		const named =
			/^Retires \S+ once https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+) merges into ([^\s;]+);/.exec(
				rendered(node),
			);
		if (named !== null && named[1]!.toLowerCase() === `${owner}/${repo}`.toLowerCase())
			return { number: Number(named[2]), base: named[3]! };
	}
	return null;
}

/** Who may settle another's decision. */
export type Settler = "maintainer" | "orchestrator";

/** One edit of a PR body. */
export type PrBodyOp =
	/** Add a list item, one line without its marker, with `choices` nested below it, unless the section already holds it. */
	| { op: "append"; section: PrSection; item: string; choices?: readonly string[] }
	/** Record a culprit, replacing the line that already names it for the same incident. */
	| { op: "cause"; caused: NewCaused }
	/** Add a paragraph at the section's start. */
	| { op: "prepend"; section: PrSection; text: string }
	/** Relabel the `AFK (unsure)` decision at `index` as the maintainer's, saying `text` instead when given. */
	| { op: "settle"; index: number; text: string | null }
	/** Add the `by` entry that settles decision `id`, or refuse listing the unsettled ones when it is null. */
	| { op: "settleDecision"; id: string | null; by: Settler; text: string | null; orchestrator: boolean }
	/** Replace the prose under a safe, non-governance section, preserving every other byte. */
	| { op: "replaceSection"; section: EditableSection; text: string }
	/** Remove every section of that title, heading included. */
	| { op: "drop"; section: PrSection };

/** `body` with each of `ops` applied in order, adding a missing section at the end and leaving all other bytes alone. */
export const patchPrBody = (body: string, ops: readonly PrBodyOp[]): string => ops.reduce(patch, body);

function patch(body: string, op: PrBodyOp): string {
	// Its readers see a stand-in, whose offsets would edit the wrong text.
	parsed(body);
	switch (op.op) {
		case "append":
			return append(body, op.section, op.item.trim(), op.choices);
		case "cause":
			return cause(body, op.caused);
		case "prepend":
			return insert(body, op.section, op.text, ({ start }) => start);
		case "settle":
			return settle(body, op.index, op.text?.trim() ?? null);
		case "settleDecision":
			return settleDecision(body, op);
		case "replaceSection":
			return replaceSection(body, op.section, op.text);
		case "drop":
			return sections(body, op.section).reduceRight(
				(kept, { heading, end }) => kept.slice(0, heading) + kept.slice(end),
				body,
			);
	}
}

function replaceSection(body: string, title: "Summary" | "Validation" | "Review" | "Models", text: string): string {
	const eol = body.includes("\r\n") ? "\r\n" : "\n";
	const found = sections(body, title);
	const heading = new RegExp(`^\\s*##\\s+${title}\\s*(?:\\r?\\n|$)`, "i");
	const content = text.replace(heading, "");
	if (markdown(content).children.some((node) => node.type === "heading" && node.depth <= 2))
		throw new Refusal(`## ${title} replacement cannot contain level-1 or level-2 headings`);
	const block = (trailing: string) => {
		if (content === "") return trailing;
		const withTrailing = content.endsWith(trailing)
			? content
			: content.endsWith(eol)
				? content + trailing.slice(eol.length)
				: content + trailing;
		return `${eol}${eol}${withTrailing}`;
	};
	if (found.length > 0) {
		let withoutDuplicates = "";
		let at = 0;
		for (const section of found.slice(1)) {
			withoutDuplicates += body.slice(at, section.heading);
			at = section.end;
		}
		withoutDuplicates += body.slice(at);
		const first = sections(withoutDuplicates, title)[0]!;
		return (
			withoutDuplicates.slice(0, first.start) +
			block(first.end === withoutDuplicates.length ? eol : eol + eol) +
			withoutDuplicates.slice(first.end)
		);
	}
	if (title === "Summary") {
		const firstHeading = parsed(body).children.find((node) => node.type === "heading" && node.depth === 2);
		const at = firstHeading === undefined ? body.length : body.lastIndexOf("\n", span(firstHeading)[0] - 1) + 1;
		const prefix = body.slice(0, at);
		const tree = markdown(prefix);
		const directive = (node: Nodes) =>
			/^(?:Claims\b|Supersedes:|Retires\b|(?:Close(?:s|d)?|Fix(?:es|ed)?|Resolve(?:s|d)?):?\s+(?:(?:[\w.-]+\/[\w.-]+)?#\d+|https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/(?:issues|pull)\/\d+))/i.test(
				rendered(node).trim(),
			);
		const nodes = tree.children.filter((node) => span(node)[1] <= prefix.length);
		const summary = nodes.filter((node) => !directive(node));
		if (summary.length > 0) {
			const summaryContent = content.replace(/\r?\n+$/, "");
			const [first] = summary;
			const leading = body.slice(0, span(nodes[0]!)[0]);
			const trailing = body.slice(span(summary.at(-1)!)[1], at);
			const lastSummaryEnd = span(summary.at(-1)!)[1];
			const blocks = nodes.flatMap((node) => {
				if (span(node)[0] >= lastSummaryEnd) return [];
				if (directive(node)) return [body.slice(...span(node))];
				return node === first ? [summaryContent] : [];
			});
			const kept = blocks.filter(Boolean).join(eol + eol);
			const after = kept === "" ? trailing.replace(/^(?:[ \t]*\r?\n)+/, "") : trailing;
			return `${leading}${kept}${after}${body.slice(at)}`;
		}
		const gap = prefix === "" || /\n\r?\n$/.test(prefix) ? "" : prefix.endsWith("\n") ? eol : eol + eol;
		return `${body.slice(0, at)}${gap}## Summary${block(eol + eol)}${body.slice(at)}`;
	}
	return insert(body, title, content, ({ start }) => start);
}

/** `body` with `block` after a blank line where `at` says in its first `title` section, or in a new one at the end. */
function insert(body: string, title: PrSection, block: string, at: (section: Section) => number): string {
	const eol = body.includes("\r\n") ? "\r\n" : "\n";
	const [section] = sections(body, title);
	if (section !== undefined) {
		const offset = at(section);
		return `${body.slice(0, offset)}${eol}${eol}${block}${body.slice(offset)}`;
	}
	const gap = body === "" || /\n\r?\n$/.test(body) ? "" : body.endsWith("\n") ? eol : eol + eol;
	const inserted = block === "" ? eol : `${eol}${eol}${block}${block.endsWith(eol) ? "" : eol}`;
	return `${body}${gap}## ${title}${inserted}`;
}

function append(body: string, title: PrSection, item: string, choices: readonly string[] = []): string {
	if ([item, ...choices].some((line) => line === "" || /[\r\n]/.test(line)))
		throw new InputError(`a ## ${title} item must be one nonempty line`);
	const before = items(body, title);
	if (before.some(({ text }) => text === item)) return body;
	const list = sections(body, title)[0]
		?.nodes.filter((node) => node.type === "list")
		.at(-1);
	const eol = body.includes("\r\n") ? "\r\n" : "\n";
	const block = (marker: string, indent = "") =>
		[`${marker} ${item}`, ...choices.map((choice) => `${indent}  - ${choice}`)].join(eol);
	let patched: string;
	if (list === undefined)
		patched = insert(body, title, block("-"), ({ start, nodes }) =>
			nodes.length === 0 ? start : span(nodes.at(-1)!)[1],
		);
	else {
		const [, end] = span(list);
		// The list's own marker and indentation, since another would start a new list.
		const marker = /[-*+]/.exec(body[span(list.children[0]!)[0]]!)?.[0] ?? "-";
		const indent = " ".repeat((list.position?.start.column ?? 1) - 1);
		patched = `${body.slice(0, end)}${eol}${indent}${block(marker, indent)}${body.slice(end)}`;
	}
	// An unclosed fence or comment above would swallow the item.
	const after = items(patched, title);
	if (after.length !== before.length + 1 + choices.length || !after.some(({ text }) => text === item))
		throw new Refusal(`cannot add an item to ## ${title}: the Markdown around it hides it, so fix the PR body first`);
	return patched;
}

function cause(body: string, caused: NewCaused): string {
	const item = causedByItem(caused);
	const { repository, culprit, incident } = caused;
	// Records keep the first line per culprit and incident, so a correction beside it would count for nothing.
	const named = causedBy(body).find(
		(each) => each.repository === repository && each.culprit === culprit && each.incident === incident,
	);
	if (named === undefined) return append(body, "Caused by", item);
	const [from, to] = span(items(body, "Caused by").find(({ line }) => line === named.at)!.node.children[0]!);
	const patched = body.slice(0, from) + item + body.slice(to);
	// A further paragraph in the item still counts as its text.
	if (
		!readsAs(
			causedBy(patched).find(({ at }) => at === named.at),
			caused,
		)
	)
		throw new Refusal(
			`cannot correct the ## Caused by line for ${repository}#${culprit}: other paragraphs in its item change how it reads, so remove them from the PR body first`,
		);
	return patched;
}

function settle(body: string, index: number, text: string | null): string {
	const before = decisions(body);
	// One a citation already settled stays open to this, since no citation counts where the author cannot push.
	const unsure = before.filter(({ by }) => by === "afk-unsure");
	if (!unsure.some((decision) => decision.index === index))
		throw new Refusal(
			unsure.length === 0
				? "the PR has no AFK (unsure) decision left to settle"
				: `decision ${index} is not an unsettled AFK (unsure) one; pick the --index of one of these:\n${unsure.map((each) => `${each.index}: ${each.text}`).join("\n")}`,
		);
	if (text !== null && (text === "" || /[\r\n]/.test(text)))
		throw new InputError("a decision must be one nonempty line");
	const lead = items(body, "Decisions")[index - 1]!.node.children[0] as Paragraph;
	const [from, to] = span(lead);
	const source = body.slice(from, to);
	const written =
		text !== null
			? `${DECIDERS.maintainer}: ${text}`
			: source.replace(
					/^((?:\[[ xX]\] )?[*_`]*)AFK([*_`]*)\s*(?:\(unsure\))/i,
					(_, open: string, close: string) => `${open}${DECIDERS.maintainer}${close}`,
				);
	const patched = body.slice(0, from) + written + body.slice(to);
	const after = decisions(patched);
	const settled = after[index - 1];
	if (
		after.length !== before.length ||
		settled?.by !== "maintainer" ||
		after.some((each, i) => i !== index - 1 && each.by !== before[i]!.by)
	)
		throw new Refusal(`cannot relabel decision ${index} as written; settle it with --text`);
	// Its author wrote the citation, so relabeling would settle a decision the maintainer never saw.
	if (text === null && settled.settles.size > 0)
		throw new Refusal(`decision ${index} cites others as settled; settle it with --text`);
	return patched;
}

/** The entry that lets `by` leave decision `id` alone: the maintainer's own, or for the orchestrator either's. */
export function settlement(
	body: string,
	{ id, by, orchestrator }: { id: string; by: Settler; orchestrator: boolean },
): DecisionItem | undefined {
	const all = decisions(body);
	const entry = all.find((each) => each.id === id);
	return entry && settledBy(entry, by === "maintainer" ? all.filter((each) => each.by === by) : all, { orchestrator });
}

function settleDecision(
	body: string,
	{ id, by, text, orchestrator }: Extract<PrBodyOp, { op: "settleDecision" }>,
): string {
	const all = decisions(body);
	const open = all.filter(
		(entry) =>
			(entry.by === "agent" ||
				entry.by === "afk" ||
				entry.by === "afk-unsure" ||
				(entry.by === "orchestrator" && !orchestrator)) &&
			!settledBy(entry, all, { orchestrator }),
	);
	const listed = open.map((entry) => `${entry.id}: ${DECIDERS[entry.by!]}: ${entry.text}`).join("\n");
	const entry = id === null ? undefined : all.find((each) => each.id === id);
	if (id === null || entry === undefined)
		throw new Refusal(
			open.length === 0
				? "the PR has no decision left to settle"
				: `${id === null ? "name one decision to settle" : `no decision has the ID ${id}`}:\n${listed}`,
		);
	if (settlement(body, { id, by, orchestrator })) return body;
	if (!maySettle(by, entry.by, orchestrator)) {
		const label = entry.by === null ? "unlabeled" : `${DECIDERS[entry.by]}:`;
		if (!maySettle("maintainer", entry.by, orchestrator)) throw new Refusal(`a ${label} decision needs no settling`);
		throw new Refusal(
			orchestrator || entry.by === "afk-unsure" || entry.by === "orchestrator"
				? `only the maintainer may settle ${label} decision ${id}`
				: `only the maintainer may settle ${label} decision ${id}, since the base does not set [repo] decisions = "orchestrator"`,
		);
	}
	const patched = append(body, "Decisions", `${DECIDERS[by]}: [settles ${id}] ${text?.trim() || "confirmed"}`);
	const after = decisions(patched);
	const added = settlement(patched, { id, by, orchestrator });
	// A reason citing another ID would settle it without naming it to --settle.
	if (added === undefined || added.settles.size !== 1 || after.length !== all.length + 1)
		throw new Refusal(`cannot settle decision ${id} as written; use a --text with no [settles] citation or markup`);
	return patched;
}
