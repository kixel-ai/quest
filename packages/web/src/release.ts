import { matches, patternError } from "@kixel-ai/quest-core/core";
import { parse } from "yaml";
import { fromBase64 } from "./crypto";
import { type Api, GITHUB, GitHubError } from "./github";
import { markdown, section } from "./review";
import { RISK_FILE } from "./risk-file";
import type { Db } from "./store";

/** The check's name, which a repository's ruleset requires. */
export const RELEASE = "kixel.quest release";

/** The risk file's section that lists the head branches release pull requests come from. */
export const RELEASES = "Releases";

/** What the risk file's releases section holds: the branch patterns, and each mistake that keeps an item from being read. */
export interface Releases {
	patterns: string[];
	problems: string[];
}

const ITEM = /^`([^`]+)` - \S/;

/**
 * The head branches the risk file `text` lists under `## Releases`: each item is one backticked pattern, as the risk
 * file's other patterns are written but matched against a branch's name, then ` - ` and why, as in
 * ``- `release-plz-*` - release-plz opens each release from one``. The rest of the section is prose. A file without
 * the section lists none, so its repository gets no check.
 */
export function parseReleases(text: string): Releases {
	const found = section(text, RELEASES);
	if (found === null) return { patterns: [], problems: [] };
	const body = text.slice(0, found.end);
	const line = (offset: number) => text.slice(0, offset).split("\n").length;
	const patterns: string[] = [];
	const problems: string[] = [];
	for (const node of markdown(body).children) {
		if (node.type !== "list" || (node.position?.start.offset ?? 0) < found.start) continue;
		for (const item of node.children) {
			const at = `${RISK_FILE}:${line(item.position?.start.offset ?? 0)}`;
			const [first, ...rest] = item.children;
			const source =
				first?.type === "paragraph" && rest.length === 0
					? body.slice(first.position?.start.offset, first.position?.end.offset).replace(/\s+/g, " ")
					: "";
			const pattern = ITEM.exec(source)?.[1];
			if (pattern === undefined) {
				problems.push(`${at}: an item is one backticked branch pattern, \` - \`, and why`);
				continue;
			}
			const problem = patternError(pattern);
			if (problem !== null) problems.push(`${at}: \`${pattern}\` is no pattern: ${problem}`);
			else patterns.push(pattern);
		}
	}
	return { patterns, problems };
}

/** Whether a pull request from head branch `branch` is a release, as `releases` lists them. */
export function isRelease(releases: Releases, branch: string): boolean {
	return releases.patterns.some((pattern) => matches(pattern, branch));
}

/** A check run's result, as GitHub shows it. */
export interface Check {
	conclusion: "success" | "failure";
	title: string;
	summary: string;
}

/** The check on a head once its repository lists no release branches: nothing is held. */
export function unlisted(): Check {
	return {
		conclusion: "success",
		title: "No releases listed",
		summary: `${RISK_FILE} lists no ${RELEASES} section, so Kixel Quest holds no pull request here.`,
	};
}

/** GitHub's limit on a check's summary, in characters. */
const LIMIT = 65_535;

/** The characters a summary's fixed text may take, leaving the rest to its lists. */
const FIXED = 2_000;

/** What a list's `and N more` line may take, with its bullet and newline. */
const MORE = 40;

/**
 * As many of `items` as fit in `room` characters, each taking its length and the most any list renders around one (a
 * `- ` bullet and a newline), then how many were left out; and the room left.
 */
function cut(items: string[], room: number): { shown: string[]; room: number } {
	const shown: string[] = [];
	let left = room - MORE;
	for (const item of items) {
		const size = [...item].length + 3;
		if (size > left) break;
		left -= size;
		shown.push(item);
	}
	if (shown.length < items.length) {
		shown.push(`and ${items.length - shown.length} more`);
		return { shown, room: left };
	}
	return { shown, room: left + MORE };
}

/** A risk file problem shown alongside the check result. */
function problems(releases: Releases, room: number): string {
	if (releases.problems.length === 0) return "";
	return `

${RISK_FILE} could not read these release branch patterns: ${cut(releases.problems, room).shown.join("; ")}.`;
}

/** A head outside the configured release branches passes. */
export function other(releases: Releases): Check {
	const listed = cut(
		releases.patterns.map((branch) => `\`${branch}\``),
		LIMIT - FIXED,
	);
	return {
		conclusion: "success",
		title: "Not a release",
		summary: `The scheduled CI check applies to release branches listed in ${RISK_FILE}: ${listed.shown.join(", ") || "none"}.${problems(releases, listed.room)}`,
	};
}

/** Whether a failing workflow still has a schedule on the repository's default branch. */
async function stillScheduled(api: Api, repo: string, id: number): Promise<boolean> {
	try {
		const { path, state } = await api.get<{ path: string; state: string }>(`${repo}/actions/workflows/${id}`);
		if (state === "deleted" || state.startsWith("disabled_")) return false;
		if (state !== "active" || !path.startsWith(".github/workflows/"))
			throw new Error(`unexpected metadata for workflow ${id}`);
		const file = path.split("/").map(encodeURIComponent).join("/");
		const blob = await api.get<{ content: string; encoding: string; type: string }>(`${repo}/contents/${file}`);
		if (blob.type !== "file" || blob.encoding !== "base64") throw new Error(`cannot read workflow ${path}`);
		const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(fromBase64(blob.content));
		const config = parse(text) as {
			on?: { schedule?: unknown };
		} | null;
		return Array.isArray(config?.on?.schedule) && config.on.schedule.length > 0;
	} catch (err) {
		// GitHub may keep the workflow record after its file is removed.
		if (err instanceof GitHubError && err.status === 404) return false;
		throw err;
	}
}

/** The newest scheduled run that reached a verdict, taking its latest attempt that did. */
export async function scheduled(
	db: Db,
	repo: { id: number; owner: string; name: string },
	releases: Releases,
	client: () => Promise<Api>,
): Promise<Check> {
	const { results } = await db
		.prepare(
			`WITH latest AS (
				SELECT id, attempt, workflow_id, workflow, conclusion,
					row_number() OVER (
						PARTITION BY workflow_id
						ORDER BY id DESC, attempt DESC
					) AS newest
				FROM runs WHERE repository_id = ? AND on_default = 1 AND event = 'schedule'
				AND workflow_id IS NOT NULL AND conclusion IN ('success', 'failure', 'timed_out', 'startup_failure')
			)
			SELECT id, attempt, workflow_id, workflow, conclusion FROM latest
			WHERE newest = 1 AND conclusion <> 'success' ORDER BY id DESC`,
		)
		.bind(repo.id)
		.all<{ id: number; attempt: number; workflow_id: number; workflow: string; conclusion: string }>();
	const path = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
	let failures = results;
	let unverified = "";
	if (results.length > 0) {
		try {
			const api = await client();
			const active: typeof results = [];
			for (const run of results) if (await stillScheduled(api, path, run.workflow_id)) active.push(run);
			failures = active;
		} catch (err) {
			// A failed metadata read cannot turn known CI failures into a passing release check.
			console.error(`${repo.owner}/${repo.name} scheduled workflows:`, err);
			unverified = "\n\nCould not verify which failing workflows are still scheduled.";
		}
	}
	const total = failures.length;
	if (total === 0)
		return {
			conclusion: "success",
			title: "No failing scheduled workflows",
			summary: `No active workflow's latest scheduled CI result on the default branch failed.${problems(releases, LIMIT - FIXED)}`,
		};
	const lines = failures.slice(0, 10).map(({ id, attempt, workflow, conclusion }) => {
		const name = workflow.replaceAll(/[`\r\n]+/g, " ");
		const url = `${GITHUB}/${repo.owner}/${repo.name}/actions/runs/${id}/attempts/${attempt}`;
		return `[${id} attempt ${attempt}](${url}): \`${name}\` (${conclusion.replaceAll("_", " ")})`;
	});
	if (total > lines.length) lines.push(`and ${total - lines.length} more`);
	const listed = cut(lines, LIMIT - FIXED);
	return {
		conclusion: "failure",
		title: total === 1 ? "A scheduled workflow failed" : `${total} scheduled workflows failed`,
		summary: `Latest failed scheduled runs on the default branch:

${listed.shown.map((line) => `- ${line}`).join("\n")}${unverified}${problems(releases, listed.room)}`,
	};
}
