// Parsing one quest document into the facts every rule reads, from a real
// Markdown AST rather than line matching, so long fences, wrapped bullets, and
// reference-style links read as GitHub renders them.

import type { ListItem, Nodes, Root } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmStrikethroughFromMarkdown } from "mdast-util-gfm-strikethrough";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmStrikethrough } from "micromark-extension-gfm-strikethrough";
import { gfmTable } from "micromark-extension-gfm-table";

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
}

/** One parsed quest document: the structure the rules read, nothing else. */
export interface Doc {
	/** Repository-relative, e.g. `quest/m0/one.md`. */
	path: string;
	/** The document's `# ` title, used for a quest's t-shirt size. */
	title: Heading | null;
	/** `## ` headings only. Deeper levels are free-form prose structure. */
	headings: Heading[];
	/**
	 * Every heading at another level, `# ` included, in source order. Free-form
	 * prose structure, except that a section name written here is a mistake the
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
	blocks: { line: number; section: string | null; text: string }[];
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

import { SIZES, type Size } from "@kixel-ai/quest-protocol/constants";
import { s } from "@kixel-ai/quest-protocol/schema";

/** The t-shirt sizes a quest's title gives it, smallest first. */
export { SIZES, type Size, storedSize } from "@kixel-ai/quest-protocol/constants";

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

/** The operating systems a `## Hosts` item may name. */
export const HOST = ["linux", "macos", "windows"] as const;
export type Host = (typeof HOST)[number];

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
	const index = indexed(docs);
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
	const index = indexed(docs);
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
	readonly reverseGates: ReadonlyMap<string, readonly string[]>;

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
		const reverseGates = new Map<string, string[]>();
		for (const doc of docs) {
			const targets = [doc, ...(ancestorsByPath.get(doc.path) ?? [])].flatMap((each) =>
				entries(each, "Required")
					.map((entry) => (entry.target === null ? null : rooted(entry.target)))
					.filter((target): target is string => target !== null && (each === doc || !holds(each.path, target))),
			);
			gatesByPath.set(doc.path, targets);
			for (const target of targets) {
				const reverse = reverseGates.get(target) ?? [];
				reverse.push(doc.path);
				reverseGates.set(target, reverse);
			}
		}
		this.gatesByPath = gatesByPath;
		this.reverseGates = reverseGates;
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

function indexed(docs: readonly Doc[] | TreeIndex): TreeIndex {
	return docs instanceof TreeIndex ? docs : new TreeIndex(docs);
}

/**
 * An epic's children: the quests directly in its directory and the READMEs of
 * the epics one level down, in path order. A quest that is not a README has
 * none.
 */
export function children(docs: readonly Doc[] | TreeIndex, doc: Doc): string[] {
	return [...indexed(docs).children(doc)].map(({ path }) => path);
}

/**
 * An epic is a `README.md` whose directory still holds another quest. Any
 * other README is what an epic becomes when its last child merges: the epic's
 * own remaining work, executed like any other quest. The root and the
 * milestones are the exception.
 */
export function isEpic(docs: readonly Doc[] | TreeIndex, doc: Doc): boolean {
	return indexed(docs).isEpic(doc);
}

/**
 * The epic READMEs above `path`, nearest first, milestones and the root
 * included. Their `Required` sections gate everything under them.
 */
export function ancestors(docs: readonly Doc[] | TreeIndex, path: string): Doc[] {
	return [...indexed(docs).ancestors(path)];
}

/**
 * The `Required` targets of `doc` and of every epic above it: what gates its
 * start. An epic's entry for a quest it holds is skipped above that epic, as
 * `quest check` already reports it and it would otherwise read as a cycle.
 */
export function gates(docs: readonly Doc[] | TreeIndex, doc: Doc): string[] {
	return [...indexed(docs).gates(doc)];
}

/** What must finish before `doc`: its `Required` quests, then, for an epic, its children. */
export function requires(docs: readonly Doc[] | TreeIndex, doc: Doc): string[] {
	const required = entries(doc, "Required")
		.map((entry) => (entry.target === null ? null : rooted(entry.target)))
		.filter((target): target is string => target !== null);
	return [...required, ...children(docs, doc)];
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

/** Nodes whose children are blocks, so an `html` child is block HTML rather than inline. */
const CONTAINERS = new Set(["root", "blockquote", "listItem"]);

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

/** Markdown's tree as GitHub renders it, for quests and PR bodies alike. */
export function markdown(text: string): Root {
	return fromMarkdown(text, {
		extensions: [gfmStrikethrough(), gfmTable()],
		mdastExtensions: [gfmStrikethroughFromMarkdown(), gfmTableFromMarkdown()],
	});
}

/** Parse already-loaded Markdown. `path` stays repository-relative. */
export function parse(path: string, text: string): Doc {
	const tree = markdown(text);
	// Lines as grep sees them: a bare `\r` does not end one, so a CR-only file is
	// one line and none of its headings are literal, which is what grep finds.
	const lines = text.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
	const definitions = collectDefinitions(tree, text);

	let title: Heading | null = null;
	const headings: Heading[] = [];
	const offLevel: Heading[] = [];
	const links: Link[] = [];
	const found: Entry[] = [];
	const blocks: { line: number; section: string | null; text: string }[] = [];
	let entry: Entry | null = null;
	let section: string | null = null;

	// Depth of nesting, so a sub-list inside an entry does not read as a
	// second entry, and so `fresh` tracks the innermost item.
	let itemDepth = 0;
	// Entries are the flat, top-level list. A bullet nested under a prose
	// lead-in, or one inside a block quote, is illustration - counting it
	// would let `- evidence:` + an indented link become a real blocker.
	let quoteDepth = 0;
	// Nothing but emphasis has been seen since the current item opened, so a
	// link here is the item's opening link. `**[Blocker](/quest/b.md)**` is
	// still an opener; `A customer who justifies [b](/quest/b.md)` is not.
	let fresh = false;
	let heading: { depth: number; line: number; text: string } | null = null;

	const lineOf = (node: Nodes) => node.position?.start.line ?? 1;
	const offsetOf = (node: Nodes) => node.position?.start.offset ?? 0;
	const endOf = (node: Nodes) => node.position?.end.offset ?? text.length;
	const labelOf = (node: Nodes): [number, number] => {
		const children = "children" in node ? node.children : [];
		const first = children.at(0);
		const last = children.at(-1);
		return first && last ? [offsetOf(first), endOf(last)] : [offsetOf(node) + 1, offsetOf(node) + 1];
	};

	const addText = (value: string) => {
		if (heading) {
			// A setext heading's line endings add nothing, so a wrapped title
			// stays on one line in a finding.
			heading.text += value.replace(/\r\n|\r|\n/g, "");
		} else if (entry) {
			entry.text += value;
		}
		if (value.trim() !== "") fresh = false;
	};

	// Anything that is not a list item, an emphasis wrapper, or text ends the
	// run of content an opening link may follow.
	const other = () => {
		if (itemDepth > 0) fresh = false;
	};

	const link = (node: Nodes, target: string, span: [number, number]) => {
		// Reference-style links resolve to their definition, so they carry an
		// edge like any other link. Only a top-level, unquoted item can hold an
		// entry.
		const position: Position =
			itemDepth === 0 ? "prose" : fresh && itemDepth === 1 && quoteDepth === 0 ? "entry" : "inside";
		fresh = false;
		if (position === "entry" && entry) entry.target = target;
		links.push({
			line: lineOf(node),
			section,
			target,
			position,
			span,
			range: [offsetOf(node), endOf(node)],
			label: labelOf(node),
			heading: heading !== null,
			text: collapse(rendered(node)),
		});
	};

	const enter = (node: Nodes) => {
		switch (node.type) {
			case "heading":
				heading = { depth: node.depth, line: lineOf(node), text: "" };
				if (node.depth > 2) other();
				break;
			case "blockquote":
				quoteDepth++;
				fresh = false;
				break;
			case "listItem":
				if (itemDepth === 0 && quoteDepth === 0) {
					entry = {
						line: lineOf(node),
						end: node.position?.end.line ?? lineOf(node),
						section,
						text: "",
						target: null,
						parts: itemParts(node),
					};
				}
				itemDepth++;
				fresh = true;
				break;
			case "link": {
				// The destination follows the text, which may mention it too.
				const last = node.children.at(-1);
				link(node, node.url, [last ? endOf(last) : offsetOf(node), endOf(node)]);
				break;
			}
			case "linkReference": {
				const definition = definitions.get(node.identifier);
				if (definition === undefined) {
					other();
				} else {
					link(node, definition.url, definition.span);
				}
				break;
			}
			case "text":
			case "inlineCode":
				addText(node.value);
				break;
			case "break":
				if (entry) entry.text += " ";
				break;
			// Emphasis wraps an opening link without displacing it, and so does
			// the paragraph a LOOSE list puts around every item: clearing on its
			// START would classify every entry in a blank-line-separated list as
			// mid-sentence prose. Its END does clear, so a link that opens a
			// SECOND paragraph is inside the item, not opening it.
			case "emphasis":
			case "strong":
			case "paragraph":
				break;
			case "code":
				other();
				addText(node.value);
				break;
			case "image":
			case "imageReference":
				other();
				addText(node.alt ?? "");
				break;
			default:
				other();
		}
	};

	const exit = (node: Nodes) => {
		switch (node.type) {
			// Text is one leaf that `addText` already judged on entry: only
			// non-blank text ends the run an opening link may follow.
			case "text":
			case "inlineCode":
			case "break":
				break;
			case "heading":
				if (heading) {
					const done = heading;
					heading = null;
					const text = done.text.trim();
					// Exact, not trimmed: `rg '^## Required$'` does not match a line
					// with trailing spaces either, and this rule exists precisely so
					// the two can never disagree.
					const parsed: Heading = {
						line: done.line,
						depth: done.depth,
						text,
						literal: lines[done.line - 1] === `${"#".repeat(done.depth)} ${text}`,
					};
					if (done.depth === 1) title = parsed;
					if (done.depth !== 2) offLevel.push(parsed);
					if (done.depth === 2) {
						section = text;
						headings.push(parsed);
					}
					if (done.depth <= 2) {
						itemDepth = 0;
						entry = null;
						fresh = false;
					} else {
						other();
					}
				} else {
					other();
				}
				break;
			case "blockquote":
				quoteDepth = Math.max(0, quoteDepth - 1);
				fresh = false;
				break;
			case "listItem":
				if (itemDepth === 1 && entry) {
					entry.text = collapse(entry.text);
					found.push(entry);
					entry = null;
				}
				itemDepth = Math.max(0, itemDepth - 1);
				fresh = false;
				break;
			case "emphasis":
			case "strong":
				break;
			case "paragraph":
				fresh = false;
				break;
			default:
				other();
		}
	};

	const walk = (node: Nodes, inline: boolean) => {
		// Definitions render as nothing; the links that use them carry their target.
		if (node.type === "definition") return;
		const block = BLOCKS.has(node.type) || (node.type === "html" && !inline);
		if (block && entry && !heading) entry.text += " ";
		enter(node);
		if ("children" in node) {
			const contains = CONTAINERS.has(node.type);
			for (const child of node.children) walk(child, !contains);
		}
		exit(node);
		if (block && entry && !heading) entry.text += " ";
	};

	for (const child of tree.children) {
		walk(child, false);
		if (child.type === "definition" || (child.type === "heading" && child.depth <= 2)) continue;
		if (child.type === "list") {
			for (const item of child.children) {
				blocks.push({ line: lineOf(item), section, text: collapse(rendered(item)) });
			}
		} else {
			blocks.push({ line: lineOf(child), section, text: collapse(rendered(child)) });
		}
	}

	return { path, title, headings, offLevel, links, entries: found, blocks };
}

/**
 * The first definition of each reference label, which is the one CommonMark
 * uses, with the span its destination is written in: after the label's `]:`.
 */
export function collectDefinitions(tree: Root, text: string): Map<string, { url: string; span: [number, number] }> {
	const definitions = new Map<string, { url: string; span: [number, number] }>();
	const visit = (node: Nodes) => {
		if (node.type === "definition" && !definitions.has(node.identifier)) {
			const start = node.position?.start.offset ?? 0;
			const end = node.position?.end.offset ?? text.length;
			definitions.set(node.identifier, { url: node.url, span: [text.indexOf("]:", start) + 2, end] });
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
