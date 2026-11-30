import { type Class, classesFor, matches, parseRiskFile, RISK_FILE, type RiskFile } from "@kixel-ai/quest-core/core";
import { fromBase64 } from "./crypto";
import type { Api } from "./github";
import { GATE } from "./queue";
import { linked, markdown } from "./review";
import type { HeadReview } from "./rounds";

// The classes of change a repository lets land on its own: its risk file's `## Automatic` list, read from the base so a
// PR cannot widen the rule it is judged by, as `quest/core` parses it, so `quest review` and the queue read it alike.

/** The risk file's section that lists the classes of change. */
export const AUTOMATIC = "Automatic";

/**
 * Paths whose change never lands on its own, whatever a class's scope says: the risk file sets every later change's
 * rule, and `.github/` holds the workflows and settings that run with the repository's secrets and decide what merges.
 */
const NEVER = [RISK_FILE, ".github/"];

/** What the control plane's own pull request returning class `name` to a tap is, as the queue page names it. */
export const returning = (name: string) => `return ${name} to a tap`;

/**
 * The class `name`, which a PR's review record names, when the risk file's `classes` list it and every path the PR
 * changes, a rename at both its old and new path, fits its scope; null when not. An unscoped class takes the record's
 * word alone, but no class covers an empty change, or one that touches a path that never lands on its own.
 */
export function covering(classes: readonly Class[], name: string, paths: readonly string[]): Class | null {
	if (paths.length === 0 || paths.some((path) => NEVER.some((never) => matches(never, path)))) return null;
	const listed = classes.find((c) => c.name === name);
	return listed && classesFor([listed], paths).length > 0 ? listed : null;
}

/**
 * The commit type a PR title opens with, as `fix` in `fix(queue)!: ...`, or null: the author's claim of its class, shown
 * beside the class its review record names as a hint that decides nothing.
 */
export function titleType(title: string): string | null {
	return /^([a-z]+)(?:\([^)]*\))?!?: /.exec(title)?.[1] ?? null;
}

/** The risk file's entry in `commit`'s tree: its blob, or its link when its mode is a symlink's; null without one. */
export async function riskEntry(
	client: Api,
	repo: string,
	commit: string,
): Promise<{ sha: string; mode: string; type: string } | null> {
	const { tree } = await client.get<{ tree: { sha: string } }>(`${repo}/git/commits/${commit}`);
	const root = await client.get<{
		tree: { path: string; mode: string; type: string; sha: string }[];
		truncated?: boolean;
	}>(`${repo}/git/trees/${tree.sha}`);
	const entry = root.tree.find((e) => e.path === RISK_FILE);
	if (!entry && root.truncated)
		throw new Error(`the tree at ${commit} is too large to list, so its ${RISK_FILE} cannot be found`);
	return entry ?? null;
}

/**
 * The risk file in `commit`: its blob and text, or why its text cannot be read; null where the commit has none. One
 * that is a symlink, which would let a change to the file it points at govern later merges, or that is not UTF-8 text,
 * cannot be.
 */
export async function readRisk(
	client: Api,
	repo: string,
	commit: string,
): Promise<{ sha: string; text: string } | { sha: string; problem: string } | null> {
	const entry = await riskEntry(client, repo, commit);
	if (entry === null) return null;
	const unread = (problem: string) => ({ sha: entry.sha, problem });
	if (entry.mode === "120000") return unread(`${RISK_FILE} is a symlink, which classes cannot be read from`);
	if (entry.type !== "blob") return unread(`${RISK_FILE} is not a file`);
	const blob = await client.get<{ content: string; encoding: string }>(`${repo}/git/blobs/${entry.sha}`);
	if (blob.encoding !== "base64") return unread(`${RISK_FILE} came in an unexpected encoding, ${blob.encoding}`);
	try {
		return {
			sha: entry.sha,
			text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(fromBase64(blob.content)),
		};
	} catch {
		return unread(`${RISK_FILE} is not UTF-8 text`);
	}
}

/** What a risk file's classes are: its `## Automatic` list, and each mistake that keeps the file from being read. */
export type Classes = Pick<RiskFile, "classes" | "problems">;

/** The classes a risk file `risk`, as {@link readRisk} read it, lists; one it could not read lists none, with why. */
export function classesOf(risk: { sha: string; text: string } | { sha: string; problem: string }): {
	sha: string;
	read: Classes;
} {
	if (!("text" in risk)) return { sha: risk.sha, read: { classes: [], problems: [risk.problem] } };
	const { classes, problems } = parseRiskFile(risk.text);
	return { sha: risk.sha, read: { classes, problems } };
}

/** The risk file's blob in `commit` and the classes it lists, or null where the commit has none. */
export async function readClasses(
	client: Api,
	repo: string,
	commit: string,
): Promise<{ sha: string; read: Classes } | null> {
	const risk = await readRisk(client, repo, commit);
	return risk === null ? null : classesOf(risk);
}

/**
 * Why a pull request with `body` and `review` cannot merge on its own, whatever its files, or null when it can: a
 * review that counts, a writer's posted run or a body record a maintainer's `quest review` status attests, stands for
 * its head and records it low, it links no follow-ups and is no person's pick, no signal or hold label holds it, and no
 * check on its head fails, required or not, nor is still running unless required, which the candidate runs.
 */
export function unmergeable(body: string, review: HeadReview): string | null {
	const { status } = review;
	if (status.draft) return "it is a draft";
	if (status.author?.access !== "write") return "its author cannot push to the base repository";
	const state = status.reviewRecord?.state;
	if (state !== "current" && state !== "diff-identical") return "its review record does not stand for its head";
	if (status.risk === null || !("tier" in status.risk) || status.risk.tier !== "low")
		return "its review record does not record it low";
	if (linked(body).length > 0) return "it links follow-ups, which a tap answers";
	if (status.autoMerge !== null) return "a person picked it";
	if (status.signals.length > 0 || status.holds.length > 0) return "a signal or a hold holds it";
	// A class lands only through a gated queue, which runs the required checks on the candidate, so a required one its head
	// never reports holds nothing; one that does run on the head, such as an optional workflow, is waited for.
	const { failing, pending } = status.checks;
	if (failing.length > 0 || pending.some((check) => !check.required && check.name !== GATE))
		return "not every check on its head passes";
	return null;
}

/**
 * The risk file `text` with every `## Automatic` item naming class `name` removed, a repeated one included, so that
 * change no longer lands on its own, or null when the section lists no such class.
 */
export function withoutClass(text: string, name: string): string | null {
	const named = automaticItems(text).filter((item) => item.name === name);
	if (named.length === 0) return null;
	// Whole lines, from the last item back so earlier offsets hold, so the list around each keeps its shape. A list's
	// first item right under a paragraph leaves a blank line, as the next item may be one that cannot interrupt a
	// paragraph, such as `2.`, and would otherwise be read as its text.
	let out = text;
	for (const { start, end, opens } of named.reverse()) {
		const from = out.lastIndexOf("\n", start - 1) + 1;
		const to = out.indexOf("\n", end);
		const above = from === 0 ? "" : out.slice(out.lastIndexOf("\n", from - 2) + 1, from - 1);
		out = out.slice(0, from) + (opens && above.trim() !== "" ? "\n" : "") + (to < 0 ? "" : out.slice(to + 1));
	}
	return out;
}

/**
 * Each list item of the risk file `text`'s `## Automatic` section, with its offsets in `text`, the class name its
 * leading code span gives, and whether it opens its list: the section and items `quest/core`'s `parseRiskFile` reads,
 * its first `## Automatic` heading, however indented, up to the next heading of its depth or above.
 */
function automaticItems(text: string): { start: number; end: number; opens: boolean; name: string | null }[] {
	const nodes = markdown(text).children;
	const at = nodes.findIndex(
		(node) =>
			node.type === "heading" &&
			node.depth === 2 &&
			text
				.slice(node.position?.start.offset, node.position?.end.offset)
				.replace(/^#+[ \t]*/, "")
				.trim() === AUTOMATIC,
	);
	if (at < 0) return [];
	const end = nodes.findIndex((node, index) => index > at && node.type === "heading" && node.depth <= 2);
	return nodes.slice(at + 1, end < 0 ? undefined : end).flatMap((node) =>
		node.type !== "list"
			? []
			: node.children.map((item, index) => {
					const [first] = item.children;
					const [code] = first?.type === "paragraph" ? first.children : [];
					return {
						start: item.position?.start.offset ?? 0,
						end: item.position?.end.offset ?? 0,
						opens: index === 0,
						name: code?.type === "inlineCode" ? code.value : null,
					};
				}),
	);
}
