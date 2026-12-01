import {
	type HighPath,
	heldHigh,
	type LowPath,
	lowCovering,
	lowPaths,
	parseRiskFile,
	RISK_FILE,
} from "@kixel-ai/quest-core/core";
import { fromBase64 } from "./crypto";
import type { Api } from "./github";
import { GATE } from "./queue";
import { linked, markdown } from "./review";
import type { HeadReview } from "./rounds";

// The paths a low change may touch and still land on its own: the risk file's `## Low` list and the built-in low paths,
// read from the base so a PR cannot widen the rule it is judged by, as `quest/core` parses it, so `quest review` and the
// queue read it alike.

/** The risk file's section that lists the low paths. */
export const LOW = "Low";

/** What the control plane's own pull request returning low path `pattern` to a tap is, as the queue page names it. */
export const returning = (pattern: string) => `return \`${pattern}\` to a tap`;

/**
 * What a base's risk file says of landing on its own: its held-high and low paths, and each mistake that keeps it from
 * being read. A retired `## Automatic` section grants nothing and is no mistake here, so the change converting a
 * repository's file can still land; `quest check` reports it.
 */
export interface Rules {
	high: HighPath[];
	low: LowPath[];
	problems: string[];
}

/**
 * The low paths of `rules`, or of a base with no risk file when null, that cover every path a change touches, a rename
 * at both its old and new path, in list order; null when one is uncovered, never lands on its own, or is held high, or
 * when no path changed.
 */
export function covering(rules: Rules | null, paths: readonly string[]): LowPath[] | null {
	// A file that cannot be read lets nothing land on its own, so nothing counts as covered by it either.
	if (rules !== null && rules.problems.length > 0) return null;
	const file = rules && { ...rules, retired: [] };
	return lowCovering(lowPaths(file), heldHigh(file), paths);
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
	if (entry.mode === "120000") return unread(`${RISK_FILE} is a symlink, which its rules cannot be read from`);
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

/** The rules a risk file `risk`, as {@link readRisk} read it, sets; one it could not read lists no low path, with why. */
export function rulesOf(risk: { sha: string; text: string } | { sha: string; problem: string }): {
	sha: string;
	read: Rules;
} {
	if (!("text" in risk)) return { sha: risk.sha, read: { high: [], low: [], problems: [risk.problem] } };
	const { high, low, problems } = parseRiskFile(risk.text);
	return { sha: risk.sha, read: { high, low, problems } };
}

/** The risk file's blob in `commit` and the rules it sets, or null where the commit has none. */
export async function readRules(
	client: Api,
	repo: string,
	commit: string,
): Promise<{ sha: string; read: Rules } | null> {
	const risk = await readRisk(client, repo, commit);
	return risk === null ? null : rulesOf(risk);
}

/**
 * Why a pull request with `body` and `review` cannot merge on its own, whatever its files, or null when it can: a
 * review that counts, a writer's posted run or a body record a maintainer's `quest review` status attests, stands for
 * its head, a local reviewer passed it, and it records it low, it links no follow-ups and is no person's pick, no signal or hold label holds it, and no
 * check on its head fails, required or not, nor is still running unless required, which the candidate runs.
 */
export function unmergeable(body: string, review: HeadReview): string | null {
	const { status } = review;
	if (status.draft) return "it is a draft";
	if (status.author?.access !== "write") return "its author cannot push to the base repository";
	const state = status.reviewRecord?.state;
	if (state !== "current" && state !== "diff-identical") return "its review record does not stand for its head";
	if (!status.reviewRecord?.localReview) return "no local reviewer passed its head";
	if (status.risk === null || !("tier" in status.risk) || status.risk.tier !== "low")
		return "its review record does not record it low";
	if (linked(body).length > 0) return "it links follow-ups, which a tap answers";
	if (status.autoMerge !== null) return "a person picked it";
	if (status.signals.length > 0 || status.holds.length > 0) return "a signal or a hold holds it";
	// A low change lands on its own only through a gated queue, which runs the required checks on the candidate, so a required one its head
	// never reports holds nothing; one that does run on the head, such as an optional workflow, is waited for.
	const { failing, pending } = status.checks;
	if (failing.length > 0 || pending.some((check) => !check.required && check.name !== GATE))
		return "not every check on its head passes";
	return null;
}

/**
 * The risk file `text` with every `## Low` item whose pattern is `pattern` removed, a repeated one included, so a change
 * there no longer lands on its own, or null when the section lists no such item.
 */
export function withoutLow(text: string, pattern: string): string | null {
	const named = lowItems(text).filter((item) => item.pattern === pattern);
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
 * Each list item of the risk file `text`'s `## Low` section, with its offsets in `text`, the pattern its leading code
 * span gives, and whether it opens its list: the section and items `quest/core`'s `parseRiskFile` reads, its first
 * `## Low` heading, however indented, up to the next heading of its depth or above.
 */
function lowItems(text: string): { start: number; end: number; opens: boolean; pattern: string | null }[] {
	const nodes = markdown(text).children;
	const at = nodes.findIndex(
		(node) =>
			node.type === "heading" &&
			node.depth === 2 &&
			text
				.slice(node.position?.start.offset, node.position?.end.offset)
				.replace(/^#+[ \t]*/, "")
				.trim() === LOW,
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
						pattern: code?.type === "inlineCode" ? code.value : null,
					};
				}),
	);
}

/**
 * The branch the control plane's pull request returning low path `pattern` of risk file blob `sha` to a tap is on: the
 * pattern as a ref allows, with a hash of it so two patterns that read alike never share one.
 */
export async function returnBranch(pattern: string, sha: string): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(pattern)));
	const hash = [...digest.slice(0, 4)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
	const slug = pattern
		.replace(/[^A-Za-z0-9._-]+/g, "-")
		.replace(/\.+/g, ".")
		.replace(/^[-.]+|[-.]+$/g, "")
		.slice(0, 40);
	return `risk/return-${slug === "" ? "" : `${slug}-`}${hash}-${sha.slice(0, 12)}`;
}
