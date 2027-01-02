// Parsing one quest document into the facts every rule reads, from a real
// Markdown AST rather than line matching, so long fences, wrapped bullets, and
// reference-style links read as GitHub renders them.

import type { ListItem, Nodes, Root } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmStrikethroughFromMarkdown } from "mdast-util-gfm-strikethrough";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmStrikethrough } from "micromark-extension-gfm-strikethrough";
import { gfmTable } from "micromark-extension-gfm-table";

import { Refusal } from "./errors";
import { comparePaths, depth, escapes, fileName, join, normalize, parent } from "./path";

/**
 * Where a link sits inside its `## Section`, which is what separates a
 * dependency edge from prose that merely mentions one.
 *
 * - `entry`: the link opens a list item, ignoring any emphasis around it. This
 *   is the shape every `Required` entry must have.
 * - `inside`: somewhere else inside a list item: a sentence that happens to link.
 * - `prose`: outside any list item.
 */
type Position = "entry" | "inside" | "prose";

/** One Markdown link, located precisely enough to be a graph edge. */
export interface Link {
	/** 1-based source line, for findings. */
	line: number;
	/** The enclosing `## Heading`, or `null` above the first one. */
	section: string | null;
	/** The destination exactly as written, fragment included. */
	target: string;
	/** Where the link sits in its section. */
	position: Position;
	/**
	 * Source offsets bounding where the destination is written: after the
	 * link's text to the end of the link, or after the label of the
	 * definition a reference-style link uses. An edit searches it for `target`.
	 */
	span: [number, number];
	/** Source offsets of the whole link, from its opening `[` to past its end. */
	range: [number, number];
	/** Source offsets of the link's text as written, between its brackets. */
	label: [number, number];
	/** Whether it sits in a heading's text. */
	heading: boolean;
	/** Its rendered text, whitespace collapsed. */
	text: string;
}

/** One top-level list entry: the shape a `Required` blocker has. */
export interface Entry {
	/** 1-based source line, for findings. */
	line: number;
	/** 1-based last source line of the item, so an edit can remove it. */
	end: number;
	/** The enclosing `## Heading`, or `null` above the first one. */
	section: string | null;
	/**
	 * The rendered text with whitespace collapsed, so a bullet that wrapped
	 * onto a second line reads as the one line it renders as.
	 */
	text: string;
	/**
	 * The destination of the link that opens the entry, if one does. This is
	 * the `entry` link, so it is a dependency rather than a sentence that
	 * happens to mention one.
	 */
	target: string | null;
	/** The item's blocks in source order: each a paragraph's rendered text, or a list nested directly in it. */
	parts: Part[];
}

/** One block of a list item: its rendered text, or a list nested directly in it. */
export type Part = string | NestedList;

/** A list nested directly in a top-level item, such as a `## Waiting` decision's choices. */
export interface NestedList {
	/** 1-based source line of its first bullet. */
	line: number;
	bullets: Bullet[];
}

/** One bullet of a nested list. */
export interface Bullet {
	/** 1-based source line, for findings. */
	line: number;
	/** The rendered text with whitespace collapsed, any list nested in it included. */
	text: string;
	/** Its own opening paragraph's text, collapsed the same way: `text` without the detail nested under it. */
	lead: string;
}

/** One heading as the rules need to see it. */
export interface Heading {
	/** 1-based source line, for findings. */
	line: number;
	/** The number of `#` marks, 1 through 6. */
	depth: number;
	/** The rendered heading text, trimmed. */
	text: string;
	/**
	 * The source really is `# Text` or `## Text` on its own line. Setext and
	 * decorated headings render the same, but literal syntax is the contract.
	 */
	literal: boolean;
	/** Whether it sits in a block quote or list item, where it is illustration and opens no section. */
	nested: boolean;
}

/** One parsed quest document: the structure the rules read, nothing else. */
export interface Doc {
	/** Repository-relative, e.g. `quest/m0/one.md`. */
	path: string;
	/** The document's first top-level `# ` heading, used for a quest's t-shirt size. */
	title: Heading | null;
	/** Top-level `## ` headings only, each opening a section. Deeper levels are free-form prose structure. */
	headings: Heading[];
	/**
	 * Every other heading, in source order: those at another level, `# `
	 * included, and nested ones at any level. Free-form prose structure, except that a section name written here is a mistake the
	 * rules report: readiness and `quest waiting` read only `## ` sections.
	 */
	offLevel: Heading[];
	/** Every link in the document, in source order. */
	links: Link[];
	/**
	 * Every top-level list item, in source order. A heading left behind by its
	 * last entry has none, and a `Required` blocker is one of these whether or
	 * not it carries a link.
	 */
	entries: Entry[];
	/**
	 * Every top-level block (or top-level list item) and its rendered text,
	 * with its enclosing `## ` section, for rules that inspect section prose.
	 */
	blocks: { line: number; section: string | null; text: string; list: boolean }[];
}

/**
 * Agent instructions are not quests, including the quest/AGENTS.md older
 * versions installed and CLAUDE.md files in adopting repositories. Neither
 * filename is indexed or validated.
 */
const NOT_QUESTS = ["AGENTS.md", "CLAUDE.md"];

/** Whether a file under `quest/` is a quest document: Markdown other than agent instructions. */
export function isQuest(path: string): boolean {
	const name = fileName(path);
	return name.endsWith(".md") && !NOT_QUESTS.includes(name);
}

/**
 * A quest's branch: its path without `.md`, so an epic's is
 * `quest/<path>/README`. The directory form would collide with its children's
 * branches, since git cannot hold `quest/m0/foo` beside `quest/m0/foo/bar`.
 */
export function questBranch(path: string): string {
	return path.replace(/\.md$/, "");
}

import { HOST, type Host, SIZES, type Size } from "@kixel-ai/quest-protocol/constants";
import { s } from "@kixel-ai/quest-protocol/schema";

/** The t-shirt sizes a quest's title gives it, smallest first. */
export { HOST, type Host, SIZES, type Size, storedSize } from "@kixel-ai/quest-protocol/constants";

/**
 * A quest's size from its literal title, `# [XS|S|M|L|XL] Title`, or null when
 * it has none, as in a grouping-only README.
 */
export function size(doc: Doc): Size | null {
	const title = doc.title;
	const match = title?.literal ? /^\[([^\]]*?)\] ./s.exec(title.text) : null;
	return match && (SIZES as readonly string[]).includes(match[1]) ? (match[1] as Size) : null;
}

/** The quest file a branch names, whether or not it exists: the branch plus `.md`. */
export function branchQuest(branch: string): string {
	return `${branch}.md`;
}

const RETIRE = "retire/";

/**
 * The branch of the deletion-only PR into the default branch that retires the quest claimed on `branch` once that
 * claim's PR merges into another base, such as a release; its open PR holds the claim after the branch is deleted.
 */
export function retireBranch(branch: string): string {
	return RETIRE + branch;
}

/** The quest branch whose claim a PR from `ref` holds: a `quest/*` branch itself or the one it retires, else `null`. */
export function claimBranch(ref: string): string | null {
	const branch = ref.startsWith(RETIRE) ? ref.slice(RETIRE.length) : ref;
	return branch.startsWith("quest/") ? branch : null;
}

/** What landing a PR from `branch` into `base` needs first. */
type Retirement =
	/** Nothing: a PR into the default branch, or one from no quest branch. */
	| { kind: "none" }
	/** A claim's PR into another base: its quest's retirement PR must be open first. */
	| { kind: "backport"; branch: string }
	/** A retirement PR: its claim's PR must have merged first. */
	| { kind: "retirement"; branch: string };

/**
 * What landing a PR from `branch` into `base` needs first, on a repository whose default branch is `trunk`; a `null`
 * (unknown) trunk takes every quest branch's PR for a backport, so nothing lands it unchecked.
 */
export function retirement(branch: string, base: string, trunk: string | null): Retirement {
	const claimed = claimBranch(branch);
	if (claimed === null) return { kind: "none" };
	if (claimed !== branch) return { kind: "retirement", branch: claimed };
	return base === trunk ? { kind: "none" } : { kind: "backport", branch };
}

/** Whether the document has this exact `## ` heading. */
export function has(doc: Doc, heading: string): boolean {
	return doc.headings.some((h) => h.text === heading);
}

/** The top-level entries under a `## ` section, in source order. */
export function entries(doc: Doc, section: string): Entry[] {
	return doc.entries.filter((e) => e.section === section);
}

/** The section naming the operating systems a quest must run on. */
export const HOSTS = "Hosts";

/** Architectures recognized in `## Hosts`. */
export const ARCH = ["x86_64", "aarch64"] as const;
export type Arch = (typeof ARCH)[number];

/** All valid tokens in a host constraint. */
export const HOST_TOKENS = [...HOST, ...ARCH, "nix"] as const;

/** The schema of what {@link hosts} reads. */
export const hostsNamed = s.object({ os: s.array(s.enum(HOST)), arch: s.array(s.enum(ARCH)), nix: s.boolean });

/** The constraint named by one bullet, optionally followed by a reason. */
export function hostOf(entry: Entry) {
	const token = /^(\S+)(?: - .+)?$/.exec(entry.text)?.[1];
	return HOST_TOKENS.find((h) => h === token) ?? null;
}

/** Hosts must match every dimension. Empty lists allow any value. */
export function hosts(doc: Doc): { os: Host[]; arch: Arch[]; nix: boolean } {
	const named = new Set(entries(doc, HOSTS).map(hostOf));
	return { os: HOST.filter((h) => named.has(h)), arch: ARCH.filter((a) => named.has(a)), nix: named.has("nix") };
}

/** What a host is, as `## Hosts` constrains it. */
export interface HostFacts {
	os: Host;
	/** One of {@link ARCH}, or Node's name for another. */
	arch: string;
	nix: boolean;
}

/** Why `host` does not meet `needs`, as {@link hosts} reads them, or null when it does. */
export function unmetHosts(needs: ReturnType<typeof hosts>, host: HostFacts): string | null {
	const { os, arch, nix } = needs;
	if (os.length > 0 && !os.includes(host.os)) return `runs ${host.os}, not ${os.join(" or ")}`;
	if (arch.length > 0 && !(arch as string[]).includes(host.arch)) return `is ${host.arch}, not ${arch.join(" or ")}`;
	return nix && !host.nix ? "has no nix" : null;
}

/** Why `host` cannot take `doc`, by its own `## Hosts` or that of an epic above it, or null when it can. */
export function hostMismatch(docs: readonly Doc[] | TreeIndex, doc: Doc, host: HostFacts): string | null {
	const index = docs instanceof TreeIndex ? docs : treeIndex(docs);
	for (const each of [doc, ...index.ancestors(doc.path)]) {
		const why = unmetHosts(hosts(each), host);
		if (why !== null) return `${why}, as ## Hosts of ${each.path} requires`;
	}
	return null;
}

/**
 * The hosts `doc` and every epic above it allow. `quest check` refuses a quest and an epic that share none, which narrow
 * nothing here since an empty list allows any.
 */
export function standingHosts(docs: readonly Doc[] | TreeIndex, doc: Doc): ReturnType<typeof hosts> {
	const index = docs instanceof TreeIndex ? docs : treeIndex(docs);
	const both = <T>(a: T[], b: T[]) => {
		const shared = a.length === 0 ? b : a.filter((each) => b.includes(each));
		return b.length === 0 || shared.length === 0 ? a : shared;
	};
	return index
		.ancestors(doc.path)
		.map(hosts)
		.reduce((a, b) => ({ os: both(a.os, b.os), arch: both(a.arch, b.arch), nix: a.nix || b.nix }), hosts(doc));
}

/** The section naming the model role a quest uses. */
export const ROLE = "Role";

/** The model roles a quest's `## Role` section may name (`code` is default). */
export const QUEST_ROLES = ["code", "advice"] as const;
export type QuestRole = (typeof QUEST_ROLES)[number];

/** The role a `## Role` item names, as `advice` or `advice - why`, or `null` if it names none. */
export function roleOf(entry: Entry): QuestRole | null {
	const match = /^(\S+)(?: - .+)?$/.exec(entry.text);
	const role = match?.[1];
	return QUEST_ROLES.find((r) => r === role) ?? null;
}

/** The model role a quest uses: its explicit `## Role` entry, else `code`. */
export function questRole(doc: Doc): QuestRole {
	const explicit = entries(doc, ROLE)
		.map(roleOf)
		.find((r): r is QuestRole => r !== null);
	return explicit ?? "code";
}

/** The section holding the date a quest waits for before it can start. */
export const SCHEDULED = "Scheduled";

/** The calendar date a `## Scheduled` item names, as `2027-01-15` or `2027-01-15 - why`, or `null` if it names none. */
export function dateOf(entry: Entry): string | null {
	const match = /^(\d{4})-(\d{2})-(\d{2})(?: - .+)?$/.exec(entry.text);
	if (!match) return null;
	const [year, month, day] = match.slice(1, 4).map(Number);
	// `Date.UTC` rolls 2027-02-30 over into March; only a real day survives the round trip.
	const date = new Date(Date.UTC(year, month - 1, day));
	const real = date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
	return real ? match[0].slice(0, 10) : null;
}

/**
 * Whether a `## Scheduled` item still holds its quest back on `today`, a
 * `YYYY-MM-DD` date: its date is later, or it names none, which nothing but
 * an edit can clear.
 */
export function pending(entry: Entry, today: string): boolean {
	const date = dateOf(entry);
	return date === null || date > today;
}

function isReadme(path: string): boolean {
	return fileName(path) === "README.md";
}

/**
 * The root and the milestones outlive their quests, so an empty one is not a
 * leaf. `quest/README.md` has two components and `quest/m0/README.md` has
 * three; anything nested further is an ordinary epic.
 */
export function permanent(path: string): boolean {
	return isReadme(path) && depth(path) <= 3;
}

/** Whether `path` is a milestone's README, a README directly in a directory under `quest/`, as `quest/m0/README.md`. */
export function isMilestone(path: string): boolean {
	return isReadme(path) && depth(path) === 3;
}

/**
 * The epic directory this document belongs to. An epic is a
 * DIRECTORY, so its own entry sits one level further out than a quest's:
 * `quest/m2/drain/README.md` belongs to `quest/m2`, not to `quest/m2/drain`.
 */
export function owner(path: string): string {
	return isReadme(path) ? parent(parent(path)) : parent(path);
}

/**
 * Whether the epic README `readme` holds `path`: it sits anywhere under the
 * epic's directory, so the epic already waits for it.
 */
export function holds(readme: string, path: string): boolean {
	return isReadme(readme) && path !== readme && path.startsWith(`${parent(readme)}/`);
}

/**
 * The immutable indexes shared by tree rules and readiness calculations.
 * Building this once turns the repeated path scans used by the public helpers
 * into lookups over the tree's documents and dependency edges.
 */
export class TreeIndex {
	readonly docs: readonly Doc[];
	readonly byPath: ReadonlyMap<string, Doc>;
	readonly childrenByParent: ReadonlyMap<string, readonly Doc[]>;
	readonly epics: ReadonlySet<string>;
	readonly ancestorsByPath: ReadonlyMap<string, readonly Doc[]>;
	readonly gatesByPath: ReadonlyMap<string, readonly string[]>;

	constructor(docs: readonly Doc[]) {
		this.docs = docs;
		const byPath = new Map(docs.map((doc) => [doc.path, doc]));
		this.byPath = byPath;
		const children = new Map<string, Doc[]>();
		for (const doc of docs) {
			const list = children.get(owner(doc.path)) ?? [];
			list.push(doc);
			children.set(owner(doc.path), list);
		}
		for (const list of children.values()) list.sort((a, b) => comparePaths(a.path, b.path));
		this.childrenByParent = children;

		const descendantDirs = new Set<string>();
		for (const doc of docs) {
			for (
				let directory = isReadme(doc.path) ? parent(parent(doc.path)) : parent(doc.path);
				directory !== "." && directory !== "";
				directory = parent(directory)
			)
				descendantDirs.add(directory);
		}
		const epics = new Set<string>();
		for (const doc of docs) {
			if (permanent(doc.path) || (isReadme(doc.path) && descendantDirs.has(parent(doc.path)))) epics.add(doc.path);
		}
		this.epics = epics;

		const ancestorsByPath = new Map<string, readonly Doc[]>();
		for (const doc of docs) {
			const found: Doc[] = [];
			let directory = isReadme(doc.path) ? parent(parent(doc.path)) : parent(doc.path);
			while (directory !== "." && directory !== "") {
				const ancestor = byPath.get(`${directory}/README.md`);
				if (ancestor !== undefined) found.push(ancestor);
				directory = parent(directory);
			}
			ancestorsByPath.set(doc.path, found);
		}
		this.ancestorsByPath = ancestorsByPath;

		const gatesByPath = new Map<string, readonly string[]>();
		for (const doc of docs) {
			const targets = [doc, ...(ancestorsByPath.get(doc.path) ?? [])].flatMap((each) =>
				entries(each, "Required")
					.map((entry) => (entry.target === null ? null : rooted(entry.target)))
					.filter((target): target is string => target !== null && (each === doc || !holds(each.path, target))),
			);
			gatesByPath.set(doc.path, targets);
		}
		this.gatesByPath = gatesByPath;
	}

	children(doc: Doc): readonly Doc[] {
		return isReadme(doc.path) ? (this.childrenByParent.get(parent(doc.path)) ?? []) : [];
	}
	ancestors(path: string): readonly Doc[] {
		return this.ancestorsByPath.get(path) ?? [];
	}
	isEpic(doc: Doc): boolean {
		return this.epics.has(doc.path);
	}
	gates(doc: Doc): readonly string[] {
		return this.gatesByPath.get(doc.path) ?? [];
	}
}

/** Build the shared tree index explicitly for callers that invoke several rules. */
export function treeIndex(docs: readonly Doc[]): TreeIndex {
	return new TreeIndex(docs);
}

/**
 * Strip a `#fragment`, which addresses a place inside a file rather than a
 * different file. Leaving it on made a phantom graph node that no quest could
 * ever match, so a cycle through an anchored link went unreported.
 */
export function withoutFragment(target: string): string {
	const index = target.indexOf("#");
	return index < 0 ? target : target.slice(0, index);
}

/**
 * A Markdown link's repository-relative path, or `null` when its escapes are
 * malformed or it leaves the repository. Strip the fragment before decoding:
 * `%23` is part of the filename, while a literal `#` starts the fragment.
 */
export function resolve(docPath: string, target: string): string | null {
	let decoded: string;
	try {
		decoded = decodeURIComponent(withoutFragment(target));
	} catch {
		return null;
	}
	const path = target.startsWith("/") ? normalize(decoded.slice(1)) : join(parent(docPath), decoded);
	return escapes(path) ? null : path;
}

/**
 * A root-absolute target as a repository-relative path, or `null` if it is not
 * root-absolute or cannot resolve safely. The rules and cycle walk use the same
 * decoded, normalized path as link validation.
 */
export function rooted(target: string): string | null {
	return target.startsWith("/") ? resolve("", target) : null;
}

/** Block-level nodes, which separate the words of an entry that spans more than one. */
const BLOCKS = new Set([
	"blockquote",
	"code",
	"heading",
	"list",
	"listItem",
	"paragraph",
	"table",
	"tableCell",
	"tableRow",
	"thematicBreak",
]);

/** A node's rendered text, as a reader sees it, before whitespace is collapsed. */
export function rendered(node: Nodes): string {
	const gap = BLOCKS.has(node.type) ? " " : "";
	if (node.type === "break") return " ";
	// Raw HTML renders as nothing, so `<strong>Maintainer</strong>:` names the maintainer
	// and a section written only in block HTML reads as one that says nothing.
	if (node.type === "html") return "";
	if (node.type === "image" || node.type === "imageReference") return node.alt ?? "";
	if ("value" in node) return node.value + gap;
	return "children" in node ? node.children.map(rendered).join("") + gap : "";
}

/** A list item's blocks, as `Entry.parts` holds them; a block that renders as nothing is left out. */
export function itemParts(item: ListItem): Part[] {
	const line = (node: Nodes) => node.position?.start.line ?? 1;
	return item.children
		.map(
			(child): Part =>
				child.type === "list"
					? {
							line: line(child),
							bullets: child.children.map((bullet) => ({
								line: line(bullet),
								text: collapse(rendered(bullet)),
								lead: bullet.children[0]?.type === "paragraph" ? collapse(rendered(bullet.children[0])) : "",
							})),
						}
					: collapse(rendered(child)),
		)
		.filter((part) => part !== "");
}

/** Opens a line's containers: quote markers, list markers, and the indentation that continues a list. */
const CONTAINERS = /^(?:[ \t>]|[-+*](?=[ \t]|$)|\d{1,9}[.)](?=[ \t]|$))*/;

/** An item that always ends the block above it, since nothing indents it enough to be that block's text. */
const BULLET = /^ {0,3}[-+*][ \t]+[^ \t]/;

const LETTER = /[A-Za-z0-9]/;

/** Only spaces and tabs end a paragraph; any other space is its text. */
const BLANK = /^[ \t]*$/;

/** Makes the paragraph above it a heading. */
const UNDERLINE = /^[ \t>]*(?:=+|-+)[ \t]*$/;

/** A top-level tab reaches at least the fourth column, too far for a fence. */
const FENCE = /^( {0,3})(`{3,}|~{3,})/;

/** The lines micromark must read as top-level fenced code. Everything else pays full cost. */
function codeLines() {
	// A known HTML block has a terminator. A possible one lasts until a blank, unless we
	// lose track of the flow entirely (a possible opener might make a later fence a closer).
	let flow: "plain" | "maybe-html" | "unknown" | RegExp = "plain";
	let fence: { marker: string; listIndent: string | null } | undefined;
	return (line: string, open: number, wasBlank: boolean): boolean => {
		if (flow === "unknown") return false;
		if (flow instanceof RegExp) {
			if (flow.test(line)) flow = "plain";
			return false;
		}
		if (BLANK.test(line)) {
			flow = "plain";
			return fence?.listIndent === null;
		}
		const match = FENCE.exec(line);
		if (fence) {
			const { marker, listIndent } = fence;
			// If the opener belonged to a list, at least the same indentation keeps that item
			// open. A matched pair then leaves no top-level fence open in either interpretation.
			if (listIndent !== null && !line.startsWith(listIndent)) flow = "unknown";
			if (match?.[2]?.startsWith(marker) && BLANK.test(line.slice(match[0].length))) fence = undefined;
			return listIndent === null;
		}
		// After a blank, fewer than two spaces cannot continue a list. Neither a quote
		// nor a list can lazily extend a paragraph across that boundary.
		const top = flow === "plain" && (open === 0 || (wasBlank && !line.startsWith("  ")));
		if (match && (match[2]![0] === "~" || !line.includes("`", match[0].length))) {
			if (top || (flow === "plain" && line.startsWith("  "))) {
				fence = { marker: match[2]!, listIndent: top ? null : match[1]! };
			} else flow = "unknown";
			return top;
		}
		if (/^ {0,3}</.test(line)) {
			if (/^ {0,3}<!--/.test(line)) {
				// A complete comment leaves the surrounding flow unchanged, even in a list or HTML.
				if (!line.includes("-->")) flow = top ? /-->/ : "unknown";
			} else if (top && /^ {0,3}<(?:pre|script|style|textarea)(?=[ \t>]|$)/i.test(line)) {
				// Any raw end tag closes any of these four blocks.
				const end = /<\/(?:pre|script|style|textarea)>/i;
				flow = end.test(line) ? "plain" : end;
			} else if (/^ {0,3}<(?:[!?]|pre|script|style|textarea)/i.test(line)) flow = "unknown";
			else if (top && wasBlank && /^ {0,3}<\/?[a-z][a-z\d-]*>[ \t]*$/i.test(line)) flow = BLANK;
			else flow = "maybe-html";
		}
		return false;
	};
}

/**
 * A high estimate of how much structure `text` holds: the lists and quotes around each line and closing before it, the
 * markers sharing each block, and its underlined headings. Plain prose holds none.
 */
export function parseCost(text: string): number {
	let cost = 0;
	let open = 0;
	let blank = true;
	const literal = codeLines();
	let block = { lines: 0, length: 0, loose: 0, marks: 0, raw: 0, links: 0, titles: 0 };
	const close = () => {
		// Only a link that opens a title reads on past its destination.
		const reads = block.raw + Math.min(block.links, block.titles);
		cost += block.marks ** 2 + (reads * block.length) / 4 + block.loose * block.lines;
		block = { lines: 0, length: 0, loose: 0, marks: 0, raw: 0, links: 0, titles: 0 };
	};
	for (const [at, line] of text
		.replace(/^\uFEFF/, "")
		.split(/\r\n|\r|\n/)
		.entries()) {
		if (literal(line, open, blank)) {
			if (!blank) close();
			if (open > 0) cost += at;
			open = 0;
			blank = true;
			cost += line.length + 1;
			continue;
		}
		const wasBlank = blank;
		blank = BLANK.test(line);
		if (blank) {
			close();
			cost += 32 * open;
			continue;
		}
		if (BULLET.test(line)) close();
		const prefix = CONTAINERS.exec(line)![0];
		let columns = 0;
		for (const char of prefix) columns += char === "\t" ? 4 : char === " " ? 1 : 0;
		const markers = prefix.match(/[>*+-]|\d+/g)?.length ?? 0;
		// A list continues at two columns or more, and only inside one already open.
		const depth = markers + Math.min(open, columns >> 1);
		cost += 8 * depth * (line.length + 1);
		// The next item of a list with nothing nested in it closes none.
		if (markers > 0 ? open > (wasBlank ? 0 : 1) : wasBlank && depth < open) cost += at;
		if (!wasBlank && depth < open) block.loose++;
		if (UNDERLINE.test(line)) cost += at;
		// A line past its quote or list can still continue the paragraph inside, which keeps them all open.
		open = wasBlank ? depth : Math.max(open, depth);
		block.lines++;
		block.length += line.length + 1;
		block.marks += line.match(/`+|[[\]<]/g)?.length ?? 0;
		for (const { 0: run, index } of line.matchAll(/\*+|_+|~+/g)) {
			// Underscores inside a word mark nothing up.
			if (run[0] === "_" && LETTER.test(line[index - 1] ?? "") && LETTER.test(line[index + run.length] ?? "")) continue;
			block.marks += 2 * Math.ceil(run.length / 2);
		}
		// An image holds its text and its alternative, so it counts as several.
		block.marks += 3 * (line.match(/!\[/g)?.length ?? 0);
		block.raw += line.match(/<[!?]/g)?.length ?? 0;
		block.links += line.match(/\]\(/g)?.length ?? 0;
		block.titles += line.match(/(?:^|[ \t])["'(]/g)?.length ?? 0;
	}
	close();
	return cost;
}

/** Over three times what the most complex of 20,000 real PR bodies and issues holds, so only generated text passes it. */
export const PARSE_BUDGET = 2 ** 24;

/** Markdown too deeply nested or marked up to read, so nothing may be concluded from it. */
export class TooComplex extends Refusal {}

/** Markdown's tree as GitHub renders it, for quests and PR bodies alike. `name` says what it is when it is too complex. */
export function markdown(text: string, name = "the text"): Root {
	if (parseCost(text) > PARSE_BUDGET)
		throw new TooComplex(`${name} nests or marks up too much Markdown to read, so simplify it`);
	return fromMarkdown(text, {
		extensions: [gfmStrikethrough(), gfmTable()],
		mdastExtensions: [gfmStrikethroughFromMarkdown(), gfmTableFromMarkdown()],
	});
}

const lineOf = (node: Nodes) => node.position?.start.line ?? 1;
const offsetOf = (node: Nodes) => node.position?.start.offset ?? 0;
const endOf = (node: Nodes) => node.position?.end.offset ?? offsetOf(node);

/**
 * The link that opens `node`, a list item or what wraps its opening content,
 * `null` when something else does, or `undefined` while nothing has rendered.
 * `**[Blocker](/quest/b.md)**` is an opener, and so is a link in the paragraph
 * a loose list puts around every item;
 * `A customer who justifies [b](/quest/b.md)` is not.
 */
function opener(node: Nodes): Nodes | null | undefined {
	switch (node.type) {
		case "link":
		case "linkReference":
			return node;
		case "definition":
		case "break":
			return undefined;
		case "text":
		case "inlineCode":
			return node.value.trim() === "" ? undefined : null;
		case "listItem":
		case "emphasis":
		case "strong":
		case "paragraph": {
			for (const child of node.children) {
				const found = opener(child);
				if (found !== undefined) return found;
			}
			// A link in an item's second paragraph is inside the item, not opening it.
			return node.type === "paragraph" ? null : undefined;
		}
		default:
			return null;
	}
}

/**
 * Parse already-loaded Markdown. `path` stays repository-relative. Structure
 * comes only from the document's top-level blocks: a heading or list nested in
 * a block quote or list item is illustration, so counting one would let
 * `- evidence:` and an indented link become a real blocker. Only links are
 * collected at every depth.
 */
export function parse(path: string, text: string): Doc {
	const tree = markdown(text, path);
	const definitions = collectDefinitions(tree, text);

	let title: Heading | null = null;
	const headings: Heading[] = [];
	const offLevel: Heading[] = [];
	const links: Link[] = [];
	const found: Entry[] = [];
	const blocks: Doc["blocks"] = [];
	let section: string | null = null;

	const headingOf = (node: Extract<Nodes, { type: "heading" }>, nested: boolean): Heading => {
		// A setext heading's line endings add nothing, so a wrapped title stays on one line in a finding.
		const shown = rendered(node)
			.replace(/\r\n|\r|\n/g, "")
			.trim();
		// The line as grep sees it: a bare `\r` does not end one. Exact, not
		// trimmed: `rg '^## Required$'` does not match a line with trailing
		// spaces either, and this rule exists precisely so the two never disagree.
		const from = text.lastIndexOf("\n", offsetOf(node)) + 1;
		const to = text.indexOf("\n", from);
		const source = text.slice(from, to < 0 ? text.length : to).replace(/\r$/, "");
		return {
			line: lineOf(node),
			depth: node.depth,
			text: shown,
			literal: source === `${"#".repeat(node.depth)} ${shown}`,
			nested,
		};
	};

	const addLink = (node: Nodes, at: { opening: Nodes | null; item: boolean; heading: boolean }) => {
		if (node.type !== "link" && node.type !== "linkReference") return;
		const first = node.children.at(0);
		const last = node.children.at(-1);
		// Reference-style links resolve to their definition, so they carry an edge like any other link. An inline
		// destination follows the text, which may mention it too.
		const destination =
			node.type === "link"
				? { url: node.url, span: [last ? endOf(last) : offsetOf(node), endOf(node)] as [number, number] }
				: definitions.get(node.identifier);
		if (destination === undefined) return;
		links.push({
			line: lineOf(node),
			section,
			target: destination.url,
			position: node === at.opening ? "entry" : at.item ? "inside" : "prose",
			span: destination.span,
			range: [offsetOf(node), endOf(node)],
			label: first && last ? [offsetOf(first), endOf(last)] : [offsetOf(node) + 1, offsetOf(node) + 1],
			heading: at.heading,
			text: collapse(rendered(node)),
		});
	};

	/** Collect the links and nested headings under `node`, which change no structure. */
	const collect = (node: Nodes, at: { opening: Nodes | null; item: boolean; heading: boolean }) => {
		addLink(node, at);
		if (!("children" in node)) return;
		for (const child of node.children) {
			if (child.type === "heading") offLevel.push(headingOf(child, true));
			collect(child, {
				...at,
				item: at.item || child.type === "listItem",
				heading: at.heading || child.type === "heading",
			});
		}
	};

	for (const node of tree.children) {
		// Definitions render as nothing; the links that use them carry their target.
		if (node.type === "definition") continue;
		if (node.type === "list") {
			for (const item of node.children) {
				const opening = opener(item) ?? null;
				const before = links.length;
				collect(item, { opening, item: true, heading: false });
				const line = lineOf(item);
				const shown = collapse(rendered(item));
				found.push({
					line,
					end: item.position?.end.line ?? line,
					section,
					text: shown,
					target: links.slice(before).find((link) => link.position === "entry")?.target ?? null,
					parts: itemParts(item),
				});
				blocks.push({ line, section, text: shown, list: true });
			}
			continue;
		}
		collect(node, { opening: null, item: false, heading: node.type === "heading" });
		if (node.type === "heading") {
			const heading = headingOf(node, false);
			if (heading.depth === 1) title ??= heading;
			if (heading.depth === 2) {
				section = heading.text;
				headings.push(heading);
			} else {
				offLevel.push(heading);
			}
			if (heading.depth <= 2) continue;
		}
		blocks.push({ line: lineOf(node), section, text: collapse(rendered(node)), list: false });
	}

	return { path, title, headings, offLevel, links, entries: found, blocks };
}

/**
 * The first definition of each reference label, which is the one CommonMark
 * uses, with the span its destination is written in: after the `]:` that ends the
 * label, which an escaped `\]` inside it does not.
 */
export function collectDefinitions(tree: Root, text: string): Map<string, { url: string; span: [number, number] }> {
	const definitions = new Map<string, { url: string; span: [number, number] }>();
	const visit = (node: Nodes) => {
		if (node.type === "definition" && !definitions.has(node.identifier)) {
			const end = endOf(node);
			let close = offsetOf(node);
			while (close < end && text[close] !== "]") close += text[close] === "\\" ? 2 : 1;
			definitions.set(node.identifier, { url: node.url, span: [close + 2, end] });
		}
		if ("children" in node) for (const child of node.children) visit(child);
	};
	visit(tree);
	return definitions;
}

/**
 * One line of whitespace-separated words, so a wrapped or loosely indented
 * bullet prints the way it renders.
 */
function collapse(text: string): string {
	return text.split(/\s+/).filter(Boolean).join(" ");
}
