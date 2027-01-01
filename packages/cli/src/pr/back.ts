// `quest next --back`: what `/quest-back` goes over once the user returns from `/quest-afk`.
import type { Repository } from "@kixel-ai/quest-core/forge";
import { decisions } from "@kixel-ai/quest-core/pr-body";
import { array, type GitHubReader, object, string } from "@kixel-ai/quest-github/client";
import { type Infer, s } from "@kixel-ai/quest-protocol/schema";
import { type NextAction, nextAction } from "./next/action";

const mergedPull = s.object({
	pr: s.string(),
	title: s.string(),
	/** Its `AFK:` decisions, as written after the label. */
	decisions: s.array(s.string()),
});

/** A merged PR that records decisions `/quest-afk` made. */
type MergedPull = Infer<typeof mergedPull>;

/** What `quest next --back --json` prints. */
export const backOutput = s.object({
	/** PRs an `AFK (unsure)` decision holds. */
	afkUnsure: s.array(nextAction),
	/** Reviewed PRs that wait only for a merge pick. */
	heldReady: s.array(nextAction),
	/** Every other question for the user. */
	blockers: s.array(nextAction),
	mergedAfk: s.array(mergedPull),
});

type Reason = NextAction["reasons"][number]["code"];

/**
 * Sort `actions` into what the user goes over, leaving out work that needs no answer. `undecided` holds the URLs of the
 * PRs with an `AFK (unsure)` decision, since an action names only what blocks its PR first, such as a conflict.
 */
export function back(
	actions: readonly NextAction[],
	undecided: ReadonlySet<string>,
	mergedAfk: MergedPull[],
): Infer<typeof backOutput> {
	const has = (item: NextAction, ...codes: Reason[]) => item.reasons.some(({ code }) => codes.includes(code));
	const unsure = (item: NextAction) => item.pr !== null && undecided.has(item.pr);
	const ready = (item: NextAction) =>
		item.action === "merge_candidate" ||
		(item.action === "ask_human" &&
			has(
				item,
				"manual_dequeue",
				"ask_first",
				"breaking",
				"auto_merge_off",
				"awaiting_pick",
				"agent_rules",
				"protected_path",
				"quest_drop",
				"destructive_migration",
				"repo_decisions",
			));
	return {
		afkUnsure: actions.filter(unsure),
		heldReady: actions.filter((item) => ready(item) && !unsure(item)),
		blockers: actions.filter((item) => item.action === "ask_human" && !ready(item) && !unsure(item)),
		mergedAfk,
	};
}

/** How many results GitHub's search returns a page, and at most. */
const [PAGE, LIMIT] = [100, 1000];

/**
 * The PRs merged into `repository` that record an `AFK:` decision, latest first: those merged from `since`, epoch ms,
 * or without it the 100 last updated. Fails rather than leave out one GitHub's search did not return.
 */
export async function mergedAfk(
	github: GitHubReader,
	{ owner, repo }: Repository,
	since: number | null,
): Promise<MergedPull[]> {
	const from = since === null ? "" : ` merged:>=${new Date(since).toISOString()}`;
	const query = encodeURIComponent(`repo:${owner}/${repo} is:pr is:merged AFK in:body${from}`);
	const found: MergedPull[] = [];
	for (let page = 1; ; page++) {
		const path = `/search/issues?q=${query}&sort=updated&order=desc&per_page=${PAGE}&page=${page}`;
		const result = object(await (await github.request(path)).json());
		if (result.incomplete_results === true || (since !== null && Number(result.total_count) > LIMIT))
			throw new Error("GitHub's search left out merged PRs; try again, or give a later --since");
		const rows = array(result.items);
		for (const row of rows) {
			const afk = decisions(typeof row.body === "string" ? row.body : "").filter(({ by }) => by === "afk");
			if (afk.length > 0)
				found.push({ pr: string(row.html_url), title: string(row.title), decisions: afk.map(({ text }) => text) });
		}
		if (since === null || rows.length < PAGE || page * PAGE >= LIMIT) return found;
	}
}
