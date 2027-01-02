// The planning PRs that land without a pick of their own: an add-only plan whose every quest is picked or waits on the
// maintainer, and one parking a claimed quest. `quest next` and `quest pr ready` both classify them here.

import { branchQuest, isQuest, markdown, parse, size, TooComplex } from "@kixel-ai/quest-core/doc";
import type { FileChange, PullRequest } from "@kixel-ai/quest-core/forge";
import { isParkedLine, parkedAt, parkedBranch } from "@kixel-ai/quest-core/parked";
import { decisions } from "@kixel-ai/quest-core/pr-body";
import { PLANNING } from "@kixel-ai/quest-core/pr-policy";
import { isPhysicalWait, onMaintainer, waits } from "@kixel-ai/quest-core/waiting";
import {
	type GitHubReader,
	type ObjectValue,
	object,
	type Requirements,
	repositoryPath,
	string,
} from "@kixel-ai/quest-github/client";
import { fileTexts } from "@kixel-ai/quest-github/files";

/** `plan` for a settled add-only `quest-plan/*` or `quest-import/*` PR, `park` for a `quest-park/*` one. */
export type Routine = "plan" | "park";

/** The branch a parked quest's PR comes from. */
export const PARKING = /^quest-park\//;

const PLAN = "## Plan";

/**
 * How a parked draft's claim is retired once its parking PR lands on a base with these `needs`: by the `quest-land`
 * watching its queue, or by `quest pr park` right after a merge nothing holds up. Null when GitHub's auto-merge would
 * land it later with nobody watching, which leaks the claim.
 */
export function parkedLanding(needs: Requirements): "watched" | "immediate" | null {
	// GitHub does not say who watches its own merge queue, so one counts; `quest pr park` run again cleans up without one.
	if (needs.landApps.length > 0 || needs.mergeQueue) return "watched";
	return needs.requiredApprovals > 0 || needs.classic || needs.checks.length > 0 || needs.workflows.length > 0
		? null
		: "immediate";
}

/** A same-repository PR as {@link routine} reads it. */
export interface RoutinePull {
	branch: string;
	body: string;
	/** What it does to each path, by its path in the repository. */
	changes: Readonly<Record<string, FileChange>>;
	/** The folder the quest tree sits in, such as `app/`, or `""` at the top level. */
	prefix: string;
}

/** What {@link routine} reads beyond the PR itself, only for a PR whose branch and paths qualify. */
interface RoutineSource {
	/** Each path's text at the PR's head, or at its base's tip, null where it has none. */
	texts(at: "head" | "base", paths: string[]): Promise<Map<string, string | null>>;
	/** An open same-repository draft's branch and head, or null when `number` names none. */
	draft(number: number): Promise<{ branch: string; sha: string } | null>;
}

/** Which kind of PR that needs no pick `pull` is, or null when it is neither. */
export async function routine(
	pull: RoutinePull,
	source: RoutineSource,
	orchestratorDecisions = false,
): Promise<Routine | null> {
	const paths = Object.keys(pull.changes);
	const local = (path: string) => path.slice(pull.prefix.length);
	const quests = paths.every((path) => path.startsWith(`${pull.prefix}quest/`) && isQuest(path));
	if (paths.length === 0 || !quests) return null;
	if (PLANNING.test(pull.branch)) {
		if (paths.some((path) => pull.changes[path] !== "added")) return null;
		const imported = pull.branch.startsWith("quest-import/");
		const texts = await source.texts("head", paths);
		const settled = readable(() =>
			paths.every((path) => {
				const text = texts.get(path);
				return text != null && settledQuest(local(path), text, pull.body, orchestratorDecisions, imported);
			}),
		);
		return settled ? "plan" : null;
	}
	if (!PARKING.test(pull.branch) || paths.length !== 1 || pull.changes[paths[0]!] !== "modified") return null;
	const path = paths[0]!;
	const parks = supersededDraft(pull.body);
	if (parks === null) return null;
	const draft = await source.draft(parks.number);
	if (draft === null || branchQuest(draft.branch) !== local(path) || draft.sha.toLowerCase() !== parks.head)
		return null;
	const [head, base] = await Promise.all([source.texts("head", [path]), source.texts("base", [path])]);
	return readable(() => parked(local(path), base.get(path) ?? null, head.get(path) ?? null, parks.head))
		? "park"
		: null;
}

/** Only readable quest files can establish a review exemption. */
function readable(check: () => boolean): boolean {
	try {
		return check();
	} catch (error) {
		if (error instanceof TooComplex) return false;
		throw error;
	}
}

/** {@link routine} of `pr` read live, given GitHub's own `pull` object and the files its head changes; null for a fork's. */
export async function readRoutine(
	github: GitHubReader,
	pr: PullRequest,
	pull: ObjectValue,
	files: readonly { path: string; change: FileChange }[],
	prefix: string,
	orchestratorDecisions = false,
): Promise<Routine | null> {
	const [base, head] = [object(pull.base), object(pull.head)];
	const inBase = (from: ObjectValue) => from.repo != null && object(from.repo).id === object(base.repo).id;
	if (!inBase(head)) return null;
	const changes = Object.fromEntries(files.map(({ path, change }) => [path, change]));
	const body = typeof pull.body === "string" ? pull.body : "";
	return routine(
		{ branch: string(head.ref), body, prefix, changes },
		{
			texts: (at, paths) => fileTexts(github, pr, string(at === "head" ? head.sha : base.ref), paths),
			draft: async (number) => {
				const response = await github.request(`${repositoryPath(pr)}/pulls/${number}`, { allow: [404] });
				if (!response.ok) return null;
				const other = object(await response.json());
				const from = object(other.head);
				return inBase(from) && other.state === "open" && other.draft === true
					? { branch: string(from.ref), sha: string(from.sha) }
					: null;
			},
		},
		orchestratorDecisions,
	);
}

/**
 * Whether the quest a plan adds at `path` was picked in the PR's `body`, or (on `quest-plan/*` only) waits on the
 * maintainer's decision. `quest-import/*` forbids non-physical `Maintainer:` waits altogether.
 */
function settledQuest(
	path: string,
	text: string,
	body: string,
	orchestratorDecisions = false,
	imported = false,
): boolean {
	const doc = parse(path, text);
	if (imported && waits(doc).some((wait) => onMaintainer(wait) && !isPhysicalWait(wait))) return false;
	// An unsized epic only groups quests, so nothing starts from it.
	if (size(doc) === null) return path.endsWith("/README.md");
	if (!imported && waits(doc).some((wait) => onMaintainer(wait) && wait.kind === "decision")) return true;
	// By its path, since a pick of another quest settles nothing here.
	const escaped = path.replace(/(?:\/README)?\.md$/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const named = new RegExp(`(?<![\\w.-])${escaped}(?:/README)?(?:\\.md)?(?![\\w/-]|\\.\\w)`);
	return decisions(body).some(
		({ by, text: picked }) =>
			(by === "maintainer" || by === "triage" || (orchestratorDecisions && by === "orchestrator")) &&
			named.test(picked),
	);
}

/** The one draft a parking PR's `body` replaces, and the head it was parked at. */
export function supersededDraft(body: string): { number: number; head: string } | null {
	const found = [...body.matchAll(/^(?:[-*] )?Supersedes: #([1-9]\d*) \(head ([\da-f]{40})\)[ \t]*\r?$/gim)];
	return found.length === 1 ? { number: Number(found[0]![1]), head: found[0]![2]!.toLowerCase() } : null;
}

/**
 * Whether `head` only parks the quest `base` holds: it waits, or is scheduled, names the `parked/` ref keeping the
 * work, keeps each wait on the maintainer, pins `sha` in any `Parked:` line, and changes nothing else.
 */
function parked(path: string, base: string | null, head: string | null, sha: string): boolean {
	if (base === null || head === null || base === head) return false;
	const ref = parkedBranch(path);
	const [was, now] = [base, head].map((text) => parkedAt(parse(path, text)));
	if ((was || now) && (now?.branch !== ref || now.sha !== sha)) return false;
	const asks = (text: string) =>
		waits(parse(path, text))
			.filter(onMaintainer)
			.map(({ line: _, ...wait }) => JSON.stringify(wait));
	const kept = asks(head);
	if (!asks(base).every((ask) => kept.includes(ask))) return false;
	// Parking again renames where the work is kept, and the first time may add the `## Plan` that says so.
	const unparked = (text: string) =>
		text
			.split(/\r?\n/)
			.filter((line) => !isParkedLine(line))
			.join("\n");
	const [before, after] = [holding(unparked(base)), holding(unparked(head))];
	const plans = before.rest.some((line) => line.trimEnd() === PLAN);
	const text = (lines: string[]) =>
		lines
			.map((line) => line.trimEnd())
			.filter((line) => line !== "")
			.join("\n");
	// Only a line the head adds may name the ref, so no line the base has changes unseen.
	const rest = after.rest.filter(
		(line) => (!line.includes(ref) || before.rest.includes(line)) && (plans || line.trimEnd() !== PLAN),
	);
	return text(after.holds) !== "" && head.includes(ref) && text(before.rest) === text(rest);
}

/** A quest's lines under its `## Waiting` and `## Scheduled` headings, and all its others but those headings. */
function holding(text: string): { holds: string[]; rest: string[] } {
	const lines = text.split(/\r?\n/);
	const holds: string[] = [];
	const rest: string[] = [];
	let into = rest;
	let from = 0;
	for (const node of markdown(text).children) {
		if (node.type !== "heading" || node.depth > 2) continue;
		// Parsed from text, so every node has its position.
		const at = node.position!.start.line - 1;
		into.push(...lines.slice(from, at));
		const held = /^## +(?:Waiting|Scheduled)\s*$/.test(lines[at]!);
		into = held ? holds : rest;
		from = held ? at + 1 : at;
	}
	into.push(...lines.slice(from));
	return { holds, rest };
}
