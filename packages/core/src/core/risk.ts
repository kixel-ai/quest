// A pull request's risk tier: what could break, for whom, and how hard it is to undo, set from its diff and never
// from who wrote it. The repository's RISK.md lists the paths whose change is always high and says what else is
// customer-facing there, and a repository without one is classified as one with an empty file; `quest review` sets
// the tier and records it in the PR body's `## Review` section.
import type { List, ListItem, Paragraph, RootContent } from "mdast";

import { markdown } from "./doc";
import { reviewSection } from "./review";

/** The tiers, from least risk to most. */
export const TIERS = ["low", "medium", "high"] as const;
export type Tier = (typeof TIERS)[number];

/** Whether tier `a` is riskier than `b`. */
export const riskier = (a: Tier, b: Tier): boolean => TIERS.indexOf(a) > TIERS.indexOf(b);

/** The repository's risk file, read from the base so a change cannot lower its own tier. */
export const RISK_FILE = "RISK.md";

/** A path pattern whose change is always high, and why. */
export interface HighPath {
	pattern: string;
	reason: string;
}

/**
 * The paths every repository holds high, whatever its risk file says: the risk file itself, and the workflows and
 * actions that run on a PR's own branch with the repository's secrets, which a mistake can leak before any check
 * catches it.
 */
export const ALWAYS_HIGH: readonly HighPath[] = [
	{ pattern: RISK_FILE, reason: "it sets the tier of every later change" },
	{ pattern: ".github/workflows/", reason: "workflows run with the repository's secrets" },
	{ pattern: ".github/actions/", reason: "actions run in workflows with the repository's secrets" },
];

/** The paths a base with risk file `file`, or none, holds high: {@link ALWAYS_HIGH} and its `## High` list. */
export const heldHigh = (file: RiskFile | null): HighPath[] => [...ALWAYS_HIGH, ...(file?.high ?? [])];

/**
 * The quest tree, the same in every quest repository. A change adding or changing a line under it, a new quest or a
 * move included, is at least medium whatever the risk file says, since agents start that work with no person reading it.
 */
export const PLANS = "quest/";

/**
 * The agent-instruction paths every repository holds at least medium, whatever its risk file says: agents load them in
 * every later session with no person reading them, so any change, a deletion or either side of a rename included, steers
 * work no one reviews. Ordinary docs such as `README.md` stay out.
 */
export const INSTRUCTIONS: readonly string[] = [
	"**/AGENTS.md",
	"**/CLAUDE.md",
	"**/REVIEW.md",
	"**/SKILL.md",
	"**/AGENTS.override.md",
	"**/.claude/settings.json",
	"**/.claude/settings.local.json",
	...[".claude", ".agents"].flatMap((dir) =>
		["rules", "repo-rules", "skills", "agents", "commands"].map((kind) => `**/${dir}/${kind}/`),
	),
];

/** Each of `paths`, which must list both sides of a rename, that {@link INSTRUCTIONS} matches, in `paths`' order. */
export const instructionPaths = (paths: readonly string[]): string[] =>
	paths.filter((path) => INSTRUCTIONS.some((pattern) => matches(pattern, path)));

/** A path pattern a low change may touch and still land on its tier alone, and why. */
export interface LowPath {
	pattern: string;
	reason: string;
}

/**
 * The low paths every repository lists, whatever its risk file says: plans under {@link PLANS}, which a low change can
 * only remove, since one adding to them is never low.
 */
export const BUILT_IN_LOW: readonly LowPath[] = [
	{ pattern: PLANS, reason: "a low change only removes or cuts plans, which no user reads" },
];

/** The low paths a base with risk file `file`, or none, lists: {@link BUILT_IN_LOW}, then its `## Low` list, each pattern once. */
export function lowPaths(file: RiskFile | null): LowPath[] {
	const all = [...BUILT_IN_LOW, ...(file?.low ?? [])];
	return all.filter((each, index) => all.findIndex((other) => other.pattern === each.pattern) === index);
}

/**
 * Paths a change never lands on its tier alone through, whatever a `## Low` pattern says: the risk file sets every later
 * change's rule, `.github/` holds the workflows and settings that decide what merges, as `CODEOWNERS` does at any
 * of the places GitHub reads it, and {@link INSTRUCTIONS} are never low.
 */
export const NEVER_LOW: readonly string[] = [RISK_FILE, ".github/", "CODEOWNERS", "docs/CODEOWNERS", ...INSTRUCTIONS];

/**
 * The low paths of `low` that name any of `paths`, in `low`'s order, when each of `paths` is named by one and none is
 * in {@link NEVER_LOW} or matched by a pattern of `high`; null otherwise, or when `paths` is empty. `paths` must list
 * both sides of a rename, so a move out of a low path leaves it.
 */
export function lowCovering(
	low: readonly LowPath[],
	high: readonly HighPath[],
	paths: readonly string[],
): LowPath[] | null {
	if (paths.length === 0) return null;
	if (paths.some((path) => NEVER_LOW.some((never) => matches(never, path)))) return null;
	if (highHits(high, paths).length > 0) return null;
	if (!paths.every((path) => low.some(({ pattern }) => names(pattern, path)))) return null;
	return low.filter(({ pattern }) => paths.some((path) => names(pattern, path)));
}

/** A file a change touches, as GitHub's REST API lists a comparison's or a pull request's files. */
export interface ChangedFile {
	filename: string;
	previous_filename?: string;
	status: string;
	additions: number;
	deletions: number;
}

/** The paths `files` change, both sides of a rename, as {@link lowCovering} takes them. */
export const changedPaths = (files: readonly ChangedFile[]): string[] =>
	files.flatMap((f) => (f.previous_filename ? [f.previous_filename, f.filename] : [f.filename]));

/**
 * Whether `files` add to plans under {@link PLANS}, which no tier lands on its own, whatever tier an override recorded:
 * only a removed plan, or a modified one GitHub counts as cutting lines and adding none, shows no addition, so a new,
 * moved, or copied plan, a mode change, or a binary diff GitHub counts no lines of adds.
 */
export const addsPlans = (files: readonly ChangedFile[]): boolean =>
	files.some(
		(f) =>
			f.filename.startsWith(PLANS) &&
			f.status !== "removed" &&
			!(f.status === "modified" && f.additions === 0 && f.deletions > 0),
	);

/** Each of `paths` a pattern in `held` matches, with the first such pattern, in `paths`' order. */
export function highHits(held: readonly HighPath[], paths: readonly string[]): { path: string; rule: HighPath }[] {
	return paths.flatMap((path) => {
		const rule = held.find((each) => matches(each.pattern, path));
		return rule === undefined ? [] : [{ path, rule }];
	});
}

/**
 * Why changing `paths` is high on a base whose risk file reads `risk` (null where it has none), or null: the file cannot
 * be parsed, or a path matches {@link ALWAYS_HIGH} or its `## High` list. The land gate and the quest bump both ask it.
 */
export function highReason(risk: string | null, paths: readonly string[]): string | null {
	const file = risk === null ? null : parseRiskFile(risk);
	if (file !== null && file.problems.length > 0)
		return `the base's ${RISK_FILE} cannot be read: ${file.problems.join("; ")}`;
	const hit = highHits(heldHigh(file), paths)[0];
	return hit === undefined ? null : `it changes ${hit.path}, which is always high: ${hit.rule.reason}`;
}

/**
 * Why `pattern` is not a path pattern, or null when it is one: a path from the repository root, `/`-separated,
 * where `*` matches within one segment, `?` one character of it, and a whole `**` segment any number of segments.
 */
export function patternError(pattern: string): string | null {
	if (pattern.trim() === "") return "it is empty";
	if (pattern.startsWith("/")) return "it starts with /, but a pattern is a path from the repository root";
	if (/[[\]{}\\!\s]/.test(pattern))
		return "it holds whitespace or one of [ ] { } \\ !, which patterns do not support";
	const segments = (pattern.endsWith("/") ? pattern.slice(0, -1) : pattern).split("/");
	if (segments.some((segment) => segment === "" || segment === "." || segment === ".."))
		return "it has an empty, `.`, or `..` segment";
	if (segments.some((segment) => segment !== "**" && segment.includes("**"))) return "`**` must be a whole segment";
	return null;
}

const escape = (text: string) => text.replace(/[.+^${}()|[\]\\]/g, "\\$&");
const segmentSource = (segment: string) => escape(segment).replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]");

/** Each pattern's compiled expressions, by what it is matched as, since callers match one pattern against many paths. */
const compiled = { matches: new Map<string, RegExp>(), names: new Map<string, RegExp>() };

/** `pattern`'s expression in `cache`, built with `source` once; `s`, so a path holding a line break matches like any other. */
function compile(cache: Map<string, RegExp>, pattern: string, source: () => string): RegExp {
	let regex = cache.get(pattern);
	if (regex === undefined) {
		// Bounded, since a long-lived Worker matches the patterns of every repository it serves.
		if (cache.size >= 1024) cache.clear();
		regex = new RegExp(source(), "s");
		cache.set(pattern, regex);
	}
	return regex;
}

/** Whether `path` matches `pattern`, as {@link patternError} defines one, or lies under a directory it matches. */
export function matches(pattern: string, path: string): boolean {
	return compile(compiled.matches, pattern, () => `^${patternSource(pattern)}(?:/.*)?$`).test(path);
}

/**
 * Whether `pattern` names `path` itself, or, when it ends in `/` or `/**`, a directory strictly holding it: unlike
 * {@link matches}, a file pattern such as `*.md` never covers a directory whose name fits it, and a directory pattern
 * such as `*` + `/**` never a file whose name does.
 */
function names(pattern: string, path: string): boolean {
	return compile(compiled.names, pattern, () => {
		const directory = pattern.endsWith("/**")
			? pattern.slice(0, -3)
			: pattern.endsWith("/")
				? pattern.slice(0, -1)
				: null;
		return `^${directory === null ? patternSource(pattern) : `${patternSource(directory)}/.+`}$`;
	}).test(path);
}

/** A regular expression's source for the paths `pattern` matches, not counting what lies under them. */
function patternSource(pattern: string): string {
	// Adjacent `**` segments match what one does.
	const segments = (pattern.endsWith("/") ? pattern.slice(0, -1) : pattern)
		.split("/")
		.filter((segment, index, all) => segment !== "**" || all[index - 1] !== "**");
	let source = "";
	segments.forEach((segment, index) => {
		const last = index === segments.length - 1;
		if (segment === "**") source += index === 0 ? (last ? ".*" : "(?:[^/]+/)*") : last ? "(?:/.*)?" : "(?:/[^/]+)*";
		else source += (index === 0 || (index === 1 && segments[0] === "**") ? "" : "/") + segmentSource(segment);
	});
	return source;
}

/** What a risk file holds: its always-high and low paths, and what keeps it from being read. */
export interface RiskFile {
	high: HighPath[];
	low: LowPath[];
	problems: string[];
}

/**
 * The risk file `text`, whose sections are each optional and appear at most once:
 *
 * - `## High`: each item a backticked {@link patternError} pattern, ` - `, and why changing what it matches is always
 *   high.
 * - `## Low`: each item a backticked {@link patternError} pattern, ` - `, and why a low change to what it names needs no
 *   pick. A pattern names a whole path, and everything under a directory only when it ends in `/` or `/**`.
 *
 * The rest of the file is prose the classifier reads, such as what is customer-facing.
 */
export function parseRiskFile(text: string): RiskFile {
	const problems: string[] = [];
	const nodes = markdown(text).children;
	const section = (title: string): RootContent[] | null => {
		const headings = nodes.filter(
			(node) => node.type === "heading" && node.depth === 2 && headingText(text, node) === title,
		);
		if (headings.length > 1)
			problems.push(`${RISK_FILE} has ${headings.length} ## ${title} sections; merge them into one`);
		if (headings.length === 0) return null;
		const at = nodes.indexOf(headings[0]!);
		const end = nodes.findIndex((node, index) => index > at && node.type === "heading" && node.depth <= 2);
		return nodes.slice(at + 1, end < 0 ? undefined : end);
	};
	const items = <T>(title: string, parse: (item: ListItem) => T | string): T[] =>
		(section(title) ?? []).flatMap((node) => {
			if (node.type !== "list") return [];
			return (node as List).children.flatMap((item) => {
				const entry = parse(item);
				if (typeof entry !== "string") return [entry];
				problems.push(`${RISK_FILE}:${item.position!.start.line}: ${entry}`);
				return [];
			});
		});
	const high = items("High", (item) => pathItem(text, item, "High", "why its change is high"));
	const low = items("Low", (item) => pathItem(text, item, "Low", "why a low change there needs no pick"));
	return { high, low, problems };
}

function headingText(text: string, node: RootContent): string {
	return text
		.slice(node.position!.start.offset!, node.position!.end.offset!)
		.replace(/^#+[ \t]*/, "")
		.trim();
}

/** A list item's leading backticked code and its source after that, or null when it has not that shape. */
function codeItem(text: string, item: ListItem): { code: string; after: string } | null {
	const [first, ...rest] = item.children;
	if (first?.type !== "paragraph" || rest.length > 0) return null;
	const [code] = (first as Paragraph).children;
	if (code?.type !== "inlineCode") return null;
	return { code: code.value, after: text.slice(code.position!.end.offset!, first.position!.end.offset!) };
}

/** The text after the ` - ` that opens `after`, on one line, or null when `after` does not open with one. */
function dashed(after: string): string | null {
	return /^\s+-\s+(\S[\s\S]*)$/.exec(after)?.[1]?.replace(/\s+/g, " ").trim() ?? null;
}

/** One `## High` or `## Low` item, or why it is not one. */
function pathItem(text: string, item: ListItem, title: string, why: string): HighPath | string {
	const parsed = codeItem(text, item);
	const reason = parsed && dashed(parsed.after);
	if (!parsed || !reason) return `a \`## ${title}\` item is a backticked pattern, \` - \`, and ${why}`;
	const problem = patternError(parsed.code);
	if (problem !== null) return `\`${parsed.code}\` is no pattern: ${problem}`;
	return { pattern: parsed.code, reason };
}

/** The risk the PR body's `## Review` record names for its head. */
export interface RecordedRisk {
	tier: Tier;
	reason: string;
	/** The classifier's own tier, lower than `tier` when a reviewer raised it. */
	classified: Tier;
	/** How the classifier set it: a model, or a path held high. */
	by: "model" | "paths";
	/** The classifier's session, when a model set the tier. */
	session: string | null;
	/** The head the record names: in full, or its first 12 characters while a finding is open. */
	head: string;
	/** The tier before the maintainer overrode it to `tier`, or null when they did not. */
	overridden: Tier | null;
	/**
	 * The base's risk file the classifier read, as {@link riskFileId} names it; `none` when the record does not say,
	 * since a record from before the line names none and counts wherever the base has none.
	 */
	riskFile: string;
}

/** How a record names the base's risk file: its blob's first 12 characters, or `none` where the base has none. */
export const riskFileId = (blob: string | null): string => (blob === null ? "none" : blob.slice(0, 12));

/** A `## Review` record whose risk lines `quest review` did not write, and what is wrong with them. */
export interface MalformedRisk {
	malformed: string;
}

/**
 * The risk `body`'s `## Review` record names, or null when it names none, as a record `quest review` wrote before
 * tiers, or a section with no risk line. It reads risk lines whether or not `quest review` wrote them. A body is its
 * author's text, so a risk line that does not parse is returned as {@link MalformedRisk} for the reader to refuse,
 * rather than thrown to stop a read of many PRs.
 */
export function recordedRisk(body: string): RecordedRisk | MalformedRisk | null {
	const section = reviewSection(body);
	if (section === null) return null;
	const text = body.slice(section.start, section.end);
	// Any risk line makes a record, so a line that misses its pattern, such as `- Risk:dire`, is malformed, not absent.
	if (!/^- (?:Risk|Classified|Overridden|Risk file):/m.test(text)) return null;
	const line = /^- Risk:(.*?)\r?$/m.exec(text);
	if (line === null) return { malformed: "the ## Review record's risk is malformed: it has no - Risk: line" };
	// Model text is an inline code span, as long a run of backticks as it needs, padded when it starts or ends with one.
	const risk = /^ (low|medium|high), (`+) ?(.*?) ?\2$/.exec(line[1]!);
	const classified = /^- Classified: (low|medium|high) by (.*?)\r?$/m.exec(text);
	const head = /^- Head: ([0-9a-f]{12,40})\b/m.exec(text);
	if (risk === null || classified === null || head === null)
		return { malformed: `the ## Review record's risk is malformed: ${line[1]!.trim()}` };
	const by = classified[2]!;
	const session = /, session (`+) ?(.*?) ?\1$/.exec(by);
	const overridden = /^- Overridden: from (low|medium|high) by the maintainer\r?$/m.exec(text);
	const file = /^- Risk file: ([0-9a-f]{12}|none)\r?$/m.exec(text);
	if (/^- Overridden:/m.test(text) !== (overridden !== null) || /^- Risk file:/m.test(text) !== (file !== null))
		return { malformed: "the ## Review record's override or risk file is malformed" };
	return {
		tier: risk[1] as Tier,
		reason: risk[3]!,
		classified: classified[1] as Tier,
		by: by === PATHS ? "paths" : "model",
		session: session ? session[2]! : null,
		head: head[1]!,
		overridden: overridden ? (overridden[1] as Tier) : null,
		riskFile: file ? file[1]! : riskFileId(null),
	};
}

/** How the record names a tier the paths set. */
export const PATHS = "the always-high paths";
