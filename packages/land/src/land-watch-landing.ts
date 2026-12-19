// The merge queue watcher's landing checks: each `[land.landing_checks.<name>]` workflow runs on every push to the
// merge branch and uploads a JSON artifact judging the landing it ran on. Each failing landing is filed as one quest
// in the base's first milestone through the watcher's own pull request. Its outcome-bearing path and structured
// evidence keep batch counters able to identify it after the quest is deleted.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type LandingCheck, MANIFEST_FILE, parseQuestManifest } from "@kixel-ai/quest-core/core";
import { Unreadable, unzip } from "@kixel-ai/quest-core/github/artifact";
import { array, type GitHub, link, type ObjectValue, string } from "@kixel-ai/quest-core/github/client";
import { tryGit } from "../../cli/src/land";
import { save } from "./land-daemon";
import { fetched, type Filing, fileCommit, firstMilestone, mergeBranch, type RedContext } from "./land-watch-red";

/** What a landing check's artifact says of the landing it ran on. */
export const LANDING_OUTCOMES = ["pass", "accepted", "regression", "measurement_failure"] as const;
export type LandingOutcome = (typeof LANDING_OUTCOMES)[number];

/** A landing check's JSON report, as its artifact's file holds it. */
export interface LandingReport {
	/** The report contract version. */
	version: 1;
	/** The landing commit the run measured, which must be the run's own head. */
	sha: string;
	/** The pull request that landed it, or null for a direct push. */
	pull: number | null;
	/**
	 * `pass` and `accepted` (a regression a maintainer accepted) file nothing; `regression` files an unaccepted
	 * regression, and `measurement_failure` a landing the check could not measure, which stays eligible for batch
	 * counting.
	 */
	outcome: LandingOutcome;
	/** One line each, such as the controls and functions that moved, listed in the quest. */
	details: string[];
}

/** The most bytes a landing check's artifact may download as, and its report inflate to. */
const ARTIFACT = 1 << 20;
/** The most details a report lists, and characters a detail holds. */
const DETAILS = 100;
const DETAIL = 1000;

/** `text`, a landing check's report, validated; {@link Unreadable} names what is wrong with one that is not. */
export function parseLandingReport(text: string): LandingReport {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch (error) {
		throw new Unreadable(`its report is not JSON: ${(error as Error).message}`);
	}
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new Unreadable("its report is not a JSON object");
	const report = value as Record<string, unknown>;
	const { version, sha, pull, outcome, details } = report;
	if (version !== 1) throw new Unreadable("its report's `version` is not 1");
	if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha))
		throw new Unreadable("its report's `sha` is not a full commit SHA");
	if (pull !== null && !(typeof pull === "number" && Number.isSafeInteger(pull) && pull > 0))
		throw new Unreadable("its report's `pull` is neither a pull request number nor null");
	if (!LANDING_OUTCOMES.includes(outcome as LandingOutcome))
		throw new Unreadable(`its report's \`outcome\` is not one of ${LANDING_OUTCOMES.join(", ")}`);
	if (!Array.isArray(details) || details.some((detail) => typeof detail !== "string"))
		throw new Unreadable("its report's `details` is not a list of strings");
	if (details.length > DETAILS) throw new Unreadable(`its report lists over ${DETAILS} details`);
	const lines = (details as string[]).map((detail) => detail.replace(/\s+/g, " ").trim());
	if (lines.some((line) => line === "" || line.length > DETAIL))
		throw new Unreadable(`its report has an empty detail or one over ${DETAIL} characters`);
	return { version: 1, sha, pull, outcome: outcome as LandingOutcome, details: lines };
}

/** One landing check run attempt, as its filing records it. */
export interface LandingRun {
	id: number;
	attempt: number;
	/** The workflow's name. */
	name: string;
	url: string;
}

/** A failing landing's filing of `quest/<milestone>/landing/<check>-<sha>-<outcome>.md`. */
export interface LandingFiling extends Filing {
	check: string;
	/** The landing commit. */
	sha: string;
	outcome: LandingOutcome;
	run: LandingRun;
}

/** The watcher's landing-check state, in `landing.json`. */
interface LandingState {
	/** Each run attempt read, `<check>:<run id>:<attempt>`, by its run's creation time, so none is read again. */
	handled: Record<string, string>;
	/** At most one open filing per landing, check, and outcome. */
	filings: LandingFiling[];
}

/** How far back push runs are read, and how long a read attempt is remembered after. */
const WINDOW = 7 * 24 * 60 * 60_000;
const REMEMBER = 2 * WINDOW;
/** Run conclusions that never measured the landing, so a later attempt still may. */
const UNFINISHED = ["cancelled", "skipped"];
const GITHUB_URL = /^https:\/\/github\.com\/[\w./-]+$/;

const landingPath = (state: string) => join(state, "landing.json");

export function readLanding(state: string): LandingState {
	const path = landingPath(state);
	return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as LandingState) : { handled: {}, filings: [] };
}

export function saveLanding(state: string, landing: LandingState): void {
	save(landingPath(state), landing);
}

/** The quest's path under a milestone for one outcome of `check`'s landing `sha`. */
export const landingQuestName = (check: string, sha: string, outcome: LandingOutcome) =>
	`landing/${check}-${sha.slice(0, 12)}-${outcome}.md`;

/** The landing epic's README, written when the base keeps none. */
export const LANDING_EPIC = `# Fix failing landings

## Goal

Each landing a push landing check on the merge branch found failing is
fixed, measured, or accepted by deleting its quest. quest-land files each
quest here with the landing's check, pull request, run, and outcome.
`;

const pullLink = (repository: string, pull: number | null) =>
	pull === null ? "none" : `[#${pull}](https://github.com/${repository}/pull/${pull})`;

const runTitle = (run: LandingRun) => `${run.name.replace(/[[\]`]/g, "")} run ${run.id} attempt ${run.attempt}`;

/** A failing landing's quest: a fixed template, sized `[S]` for a coordinator to correct. */
export function landingQuest(
	repository: string,
	ref: string,
	check: string,
	report: LandingReport,
	run: LandingRun,
): string {
	const { sha, pull, outcome } = report;
	const short = sha.slice(0, 12);
	const landed = `landing \`${sha}\`${pull === null ? "" : ` (${pullLink(repository, pull)})`}`;
	const [title, goal] =
		outcome === "regression"
			? [
					`Fix the ${check} regression from ${short} on ${ref}`,
					`The landing check \`${check}\` found that ${landed} regressed \`${ref}\`. Fix the regression, or delete this quest to accept it with the decision recorded in that pull request.`,
				]
			: [
					`Measure the ${check} landing check on ${short} on ${ref}`,
					`The landing check \`${check}\` could not measure ${landed} on \`${ref}\`. Fix what kept it from measuring and delete this quest; until a measurement succeeds, the landing stays eligible for batch counting.`,
				];
	const details = report.details.map((detail) => `- ${detail}`).join("\n");
	const runLink = GITHUB_URL.test(run.url) ? `[${runTitle(run)}](${run.url})` : runTitle(run);
	return `# [S] ${title}

## Goal

${goal} quest-land filed it from the check's push run.

## Plan
${details ? `\n${details}\n` : ""}
Landing evidence:

- Check: \`${check}\`
- Landing: \`${sha}\`
- Pull request: ${pullLink(repository, pull)}
- Run: ${runLink}
- Run ID: \`${run.id}\`
- Attempt: \`${run.attempt}\`
- Outcome: \`${outcome}\`
`;
}

/** The filing commit's message, with evidence stored in the quest file. */
const filingMessage = (quest: string, check: string) =>
	`quest: file ${quest} for the ${check} landing check

quest-land files the quest for a landing its push landing check found failing.
`;

/**
 * Read each completed push run of each landing check the base's `quest.toml` declares on the merge branch, consecutive
 * failures included, and for each attempt not read before, read its artifact's report and file each failing landing
 * that no pending filing and no commit of the base's history already filed, so a rerun of a landing, or one whose
 * quest a maintainer deleted, files nothing again. A green or accepted landing files nothing. An attempt whose
 * artifact is missing, expired, or malformed, or whose report names another commit, is said once and not read again;
 * a fetch that fails leaves it, and that check's later runs, for the next pass. Off the merge branch, it files nothing.
 */
export async function scanLanding(
	github: GitHub,
	repository: string,
	base: { ref: string; sha: string },
	state: string,
	context: RedContext,
	now: number,
	open: (filing: LandingFiling) => Promise<boolean>,
): Promise<string[]> {
	await fetched(context, repository, base.sha);
	const shown = tryGit(context.root, ["show", `${base.sha}:${MANIFEST_FILE}`]);
	if (shown.status !== 0) return [];
	const parsed = parseQuestManifest(shown.stdout);
	// A base manifest that does not parse, which `quest check` reports, declares no check, as for `prune_empty_epics`.
	const checks = parsed.ok ? parsed.manifest.land.landingChecks : [];
	if (checks.length === 0 || mergeBranch(context.root, base.sha) !== base.ref) return [];
	const landing = readLanding(state);
	const kept = new Date(now - REMEMBER).toISOString();
	const forgotten = Object.entries(landing.handled).filter(([, at]) => at < kept);
	for (const [key] of forgotten) delete landing.handled[key];
	if (forgotten.length) saveLanding(state, landing);
	const milestone = firstMilestone(context.root, base.sha);
	const output: string[] = [];
	for (const check of checks) {
		try {
			const runs = await pushRuns(github, repository, base.ref, check, now);
			for (const run of runs) {
				const key = `${check.name}:${Number(run.id)}:${Number(run.run_attempt ?? 1)}`;
				if (key in landing.handled) continue;
				const line = await readRun(
					github,
					repository,
					base,
					context.root,
					landing,
					milestone,
					check,
					run,
					open,
				);
				if (line) output.push(line);
				landing.handled[key] = string(run.created_at);
				saveLanding(state, landing);
			}
		} catch (error) {
			saveLanding(state, landing);
			output.push(`landing unread ${check.name}: ${String(error)}`);
		}
	}
	return output;
}

/** `check`'s completed push runs on `ref` within the window that measured something, oldest first. */
async function pushRuns(
	github: GitHub,
	repository: string,
	ref: string,
	check: LandingCheck,
	now: number,
): Promise<ObjectValue[]> {
	const created = encodeURIComponent(`${new Date(now - WINDOW).toISOString()}..${new Date(now).toISOString()}`);
	const runs: ObjectValue[] = [];
	for (
		let next: string | undefined =
			`/repos/${repository}/actions/workflows/${encodeURIComponent(check.workflow)}/runs?event=push&branch=${encodeURIComponent(ref)}&status=completed&created=${created}&per_page=100`;
		next;
	) {
		const response = await github.request(next);
		runs.push(...array(((await response.json()) as ObjectValue).workflow_runs));
		next = link(response, "next");
	}
	return runs
		.filter((run) => !UNFINISHED.includes(string(run.conclusion)))
		.sort((a, b) => string(a.created_at).localeCompare(string(b.created_at)));
}

/**
 * Read `run`'s report and file its landing when it failed and was not filed before: the line to say, if any. A report
 * that cannot be read is said as unfiled; a failed fetch throws.
 */
async function readRun(
	github: GitHub,
	repository: string,
	base: { ref: string; sha: string },
	root: string,
	landing: LandingState,
	milestone: string | null,
	check: LandingCheck,
	run: ObjectValue,
	open: (filing: LandingFiling) => Promise<boolean>,
): Promise<string | undefined> {
	const attempt: LandingRun = {
		id: Number(run.id),
		attempt: Number(run.run_attempt ?? 1),
		name: string(run.name),
		url: string(run.html_url),
	};
	let report: LandingReport;
	try {
		report = await readReport(github, repository, check, run);
		if (report.sha !== string(run.head_sha))
			throw new Unreadable(`its report names ${report.sha}, not the run's head ${string(run.head_sha)}`);
	} catch (error) {
		if (!(error instanceof Unreadable)) throw error;
		return `landing unfiled ${check.name} ${attempt.url}: ${error.message}`;
	}
	if (report.outcome === "pass" || report.outcome === "accepted") return undefined;
	const pending = landing.filings.find(
		(item) =>
			item.check === check.name &&
			item.sha === report.sha &&
			(report.outcome === "measurement_failure" || item.outcome === report.outcome),
	);
	if (pending !== undefined) {
		if (pending.id === undefined || (await open(pending))) return undefined;
		landing.filings = landing.filings.filter((item) => item !== pending);
	}
	const outcomes: LandingOutcome[] =
		report.outcome === "measurement_failure" ? ["measurement_failure", "regression"] : ["regression"];
	// The quest's path keeps the filing in the base's history after a squash, a move to another milestone, or its deletion.
	const filed = tryGit(root, [
		"log",
		"-1",
		"--format=%H",
		base.sha,
		"--",
		...outcomes.map((outcome) => `:(glob)quest/**/${landingQuestName(check.name, report.sha, outcome)}`),
	]);
	if (filed.status !== 0) throw new Error(`git log failed: ${filed.stderr.trim()}`);
	if (filed.stdout.trim() !== "") return undefined;
	if (milestone === null)
		return `landing unfiled ${check.name} ${attempt.url}: the base keeps no milestone under quest/`;
	const name = landingQuestName(check.name, report.sha, report.outcome);
	const quest = `${milestone}/${name}`;
	const head = fileCommit(
		root,
		base.sha,
		quest,
		landingQuest(repository, base.ref, check.name, report, attempt),
		LANDING_EPIC,
		filingMessage(quest, check.name),
	);
	landing.filings.push({
		check: check.name,
		sha: report.sha,
		outcome: report.outcome,
		run: attempt,
		quest,
		head,
		base,
		branch: `quest-land/landing-${check.name}-${head.slice(0, 12)}`,
		lease: "",
	});
	return `landing file ${check.name} ${report.sha.slice(0, 12)} ${report.outcome} ${head}`;
}

/**
 * The report in the artifact `run`'s attempt uploaded as `check` declares: the newest one by that name created since
 * the attempt started, as artifacts belong to a run rather than an attempt.
 */
async function readReport(
	github: GitHub,
	repository: string,
	check: LandingCheck,
	run: ObjectValue,
): Promise<LandingReport> {
	const started = string(run.run_started_at ?? run.created_at);
	const artifacts: ObjectValue[] = [];
	for (
		let next: string | undefined =
			`/repos/${repository}/actions/runs/${Number(run.id)}/artifacts?name=${encodeURIComponent(check.artifact)}&per_page=100`;
		next;
	) {
		const response = await github.request(next);
		artifacts.push(...array(((await response.json()) as ObjectValue).artifacts));
		next = link(response, "next");
	}
	const [artifact] = artifacts
		.filter((item) => item.name === check.artifact && string(item.created_at) >= started)
		.sort((a, b) => string(b.created_at).localeCompare(string(a.created_at)));
	if (artifact === undefined) throw new Unreadable(`it uploaded no artifact named ${check.artifact}`);
	if (artifact.expired === true) throw new Unreadable(`its artifact ${check.artifact} expired before it was read`);
	const zip = await github.download(`/repos/${repository}/actions/artifacts/${Number(artifact.id)}/zip`, ARTIFACT);
	if (zip === null) throw new Unreadable(`its artifact ${check.artifact} was deleted before it was read`);
	const archive = unzip(zip);
	if (!archive.names.includes(check.file))
		throw new Unreadable(`its artifact ${check.artifact} holds no ${check.file}`);
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(await archive.read(check.file, ARTIFACT));
	} catch (error) {
		if (error instanceof Unreadable) throw error;
		throw new Unreadable(`its ${check.file} is not UTF-8`);
	}
	return parseLandingReport(text);
}
