// The merge queue watcher's red suites: each release-gating `quest.toml` test a scheduled run on the merge branch
// failed, filed as one quest per suite in the base's first milestone through the watcher's own pull request.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { isMilestone } from "@kixel-ai/quest-core/doc";
import { commitReader, loadQuestManifest, type RepoBranches, repoBranches } from "@kixel-ai/quest-core/manifest-parse";
import { MANIFEST_FILE, type Manifest, platformParts } from "@kixel-ai/quest-core/manifest-types";
import { comparePaths } from "@kixel-ai/quest-core/path";
import {
	array,
	type GitHub,
	GitHubHttpError,
	link,
	type ObjectValue,
	object,
	string,
} from "@kixel-ai/quest-github/client";
import { BOT } from "./land";
import { cleanLog } from "./land-checks";
import { save } from "./land-daemon";
import { git, type PushToken, pinBase, tryGit } from "./land-git";
import { push, remoteHead } from "./land-head";

const signature = (failure: string) => failure.replace(/[`'"]/g, "").replace(/\s+/g, " ").trim();

/** A test runner's failure patterns, each capturing the failing test's name. */
const TEST_FAILURES = [
	/^\(fail\)\s+(.+?)(?:\s+\[\d+(?:\.\d+)?m?s\])?$/, // bun
	/^FAIL\s+\[\s*[\d.]+s\]\s+(.+)$/, // nextest
	/^test\s+(\S+)\s+\.\.\.\s+FAILED$/, // cargo
	/^FAILED\s+(\S+)/, // pytest
	/^--- FAIL:\s+(\S+)/, // go
	/^[×✕]\s+(.+?)(?:\s+\d+\s*m?s)?$/, // vitest
];

/** The unit whose output a `quest test` log line is, before its `|`. */
export const UNIT_PREFIX = /^\s*([a-zA-Z0-9._:@/-]+)\s+\|\s+/;

/** The failing test a log line names, by its runner's failure line, with `quest test`'s `<unit> | ` prefix stripped. */
function failedTest(line: string): string | undefined {
	const body = line.replace(UNIT_PREFIX, "").trim();
	for (const pattern of TEST_FAILURES) {
		const match = pattern.exec(body);
		if (match) return signature(match[1]!) || undefined;
	}
	return undefined;
}

/** The first milestone under `quest/` at `commit` in path order, or null when it keeps none. */
export function firstMilestone(root: string, commit: string): string | null {
	const files = git(root, ["ls-tree", "-r", "--name-only", "-z", commit, "--", "quest"]).split("\0");
	const milestones = files.filter(isMilestone).sort(comparePaths);
	return milestones.length > 0 ? posix.dirname(milestones[0]) : null;
}

/** The branches `quest.toml` at `commit` names, as {@link repoBranches} reads them. */
export function branchesAt(root: string, commit: string): RepoBranches | null {
	const shown = tryGit(root, ["show", `${commit}:${MANIFEST_FILE}`]);
	return repoBranches(shown.status === 0 ? shown.stdout : null);
}

/** The branch PRs merge into, as {@link branchesAt} reads it. */
export const mergeBranch = (root: string, commit: string): string | null => branchesAt(root, commit)?.merge ?? null;

/** A quest the watcher files: the bot commit that adds or updates it, and how far its pull request has come. */
export interface Filing {
	quest: string;
	/** The commit adding or updating the quest, whose text lists the failures it files. */
	head: string;
	/** The base the commit was made on. */
	base: { ref: string; sha: string };
	branch: string;
	/** What the branch held before `head` was pushed, empty for a new branch, while `head` is unpushed. */
	lease?: string;
	number?: number;
	id?: string;
	/** How it ended: queued (`queued` or `armed`), or why it could not be. */
	done?: string;
}

/** A suite's filing of `quest/<milestone>/red/<suite>.md`. */
export interface RedFiling extends Filing {
	/** The `quest.toml` test. */
	suite: string;
}

/** The platform of the failed job that ran a suite, forwarded to a native bisect runner. */
interface BisectPlatform {
	os: "linux" | "windows" | "macos";
	arch: "arm64" | "x64";
	runner: string;
}

/** A release-gating suite's one streak of red runs, keyed by the last verified green SHA. */
interface RedAutomation {
	suite: string;
	lastGreenSha: string;
	redSha: string;
	suspects: string[];
	kind: "revert" | "bisect";
	platform: BisectPlatform;
	created: string;
	runUrl: string;
	milestone: string;
	status: "pending" | "open" | "dispatching" | "dispatched" | "skipped";
	/** Earlier endpoints in this streak for which GitHub never answered a dispatch. */
	unanswered?: Pick<RedAutomation, "redSha" | "created" | "runUrl" | "suspects">[];
	branch?: string;
	head?: string;
	number?: number;
	url?: string;
}

/** Last observed state of an in-progress scheduled run attempt, to bound job polling. */
interface InProgressRun {
	/** The run's `updated_at` timestamp when its jobs were last read (empty when absent). */
	updatedAt: string;
	/** When its jobs were last read, in ISO-8601 UTC. */
	polledAt: string;
	/** The run's `created_at` timestamp, used to age out stale entries with {@link REMEMBER}. */
	createdAt: string;
}

/** The watcher's red-suite state, in `red.json`. */
interface RedState {
	/** Each completed scheduled run attempt fully read, `<run id>:<attempt>`, by its run's creation time, so none is read again. */
	handled: Record<string, string>;
	/** Each failed job already processed before its run completed, `<run id>:<attempt>:<job id>`, by its run's creation time. */
	handledJobs?: Record<string, string>;
	/** Polling checkpoints for in-progress scheduled run attempts, keyed by `<run id>:<attempt>`. */
	inProgress?: Record<string, InProgressRun>;
	/** At most one open filing per suite. */
	filings: RedFiling[];
	/** At most one auto-revert or bisect per `(suite, os, arch, lastGreenSha)` streak. */
	automations: RedAutomation[];
}

/** Conclusions of a scheduled run or job that failed. */
const FAILED = ["failure", "timed_out", "startup_failure"];
/** How far back scheduled runs are read, and how long a read attempt is remembered after. */
const WINDOW = 7 * 24 * 60 * 60_000;
const REMEMBER = 2 * WINDOW;
/** Minimum interval between re-reading an in-progress run's jobs when its `updated_at` has not changed. */
const IN_PROGRESS_POLL_INTERVAL = 5 * 60_000;
/** The run attempts a quest lists as evidence, newest kept. */
const SEEN = 10;
/** A failing run's job links a quest takes, GitHub's own only. */
const GITHUB_URL = /^https:\/\/github\.com\/[\w./-]+$/;

const redPath = (state: string) => join(state, "red.json");

export function readRed(state: string): RedState {
	const path = redPath(state);
	if (!existsSync(path)) return { handled: {}, filings: [], automations: [] };
	const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<RedState>;
	return {
		handled: parsed.handled ?? {},
		...(parsed.handledJobs && Object.keys(parsed.handledJobs).length > 0 ? { handledJobs: parsed.handledJobs } : {}),
		...(parsed.inProgress && Object.keys(parsed.inProgress).length > 0 ? { inProgress: parsed.inProgress } : {}),
		filings: parsed.filings ?? [],
		automations: parsed.automations ?? [],
	};
}

export function saveRed(state: string, red: RedState): void {
	const normalized: RedState = {
		handled: red.handled,
		...(red.handledJobs && Object.keys(red.handledJobs).length > 0 ? { handledJobs: red.handledJobs } : {}),
		...(red.inProgress && Object.keys(red.inProgress).length > 0 ? { inProgress: red.inProgress } : {}),
		filings: red.filings,
		automations: red.automations,
	};
	save(redPath(state), normalized);
}

/** The unit a log line reports failed, `quest: <unit> failed`, and what the line says after it. */
function failedUnit(line: string): { unit: string; rest: string } | undefined {
	const match = /^quest:\s+(?:ran\s+)?([a-zA-Z0-9._:@/-]+)\s+(?:failed\b|\([^)]*,\s*failed\)$)(.*)$/.exec(line);
	// `quest: 2 failed, 1 passed` is the run's summary, not a unit.
	return match && !/^\d+$/.test(match[1]!) ? { unit: match[1]!, rest: match[2]! } : undefined;
}

/** Each unit `log`, one job's, reports failed, once each in order. */
export const failedUnits = (log: string): string[] => [
	...new Set(log.split("\n").flatMap((line) => failedUnit(line.trimEnd())?.unit ?? [])),
];

/** Unit names for queue telemetry, including generic CI error annotations that are not Quest task summaries. */
const CI_FAILED_UNIT = /^##\[error\]ci:\s+\S+\s+([a-zA-Z0-9._:@/-]+)\s+failed\b/i;
export const queueFailureUnits = (log: string): string[] => [
	...new Set(
		log.split("\n").flatMap((line) => {
			const clean = line.trimEnd();
			return failedUnit(clean)?.unit ?? CI_FAILED_UNIT.exec(clean)?.[1] ?? [];
		}),
	),
];

/** A run whose failure means it cannot be filed: logged once, and the attempt is not read again. */
class Unfiled extends Error {}

/**
 * The release-gating suites `log`, one failed job's, shows failing, each with its failing units and tests, sorted:
 * the units `quest test` reports failed (`quest: <unit> failed`), and the tests their junit reports or output lines
 * name. An output line's prefix is its unit, or for a workspace task its task, whose units run in one batch. A test that does not gate a release, such as a `weekly` one or one setting
 * `release_gate = false`, is left out. `units` counts the failed units, and `unknown` lists those `manifest` has no
 * test for.
 */
export function redSuites(
	log: string,
	manifest: Manifest,
): { suites: Map<string, string[]>; units: number; unknown: string[] } {
	const taskOf = (unit: string) =>
		manifest.tasks.find((task) => task.name === unit) ??
		(unit.includes(":") ? manifest.tasks.find((task) => task.name === unit.slice(0, unit.indexOf(":"))) : undefined);
	const failed = new Map<string, Set<string>>();
	const tests = new Map<string, Set<string>>();
	const add = (map: Map<string, Set<string>>, unit: string, item: string) => {
		const set = map.get(unit) ?? new Set<string>();
		map.set(unit, set.add(item));
	};
	for (const raw of log.split("\n")) {
		const line = raw.trimEnd();
		const reported = failedUnit(line);
		if (reported) {
			const { unit, rest } = reported;
			add(failed, unit, unit);
			const junit = /records failed testcases:\s*(.+)$/.exec(rest);
			for (const name of junit ? junit[1]!.matchAll(/"((?:[^"\\]|\\.)*)"/g) : [])
				add(tests, unit, signature(JSON.parse(`"${name[1]}"`) as string));
			continue;
		}
		const unit = UNIT_PREFIX.exec(line)?.[1];
		const test = unit === undefined ? undefined : failedTest(line);
		if (unit !== undefined && test !== undefined) add(tests, unit, test);
	}
	const suites = new Map<string, Set<string>>();
	const unknown: string[] = [];
	for (const unit of failed.keys()) {
		const task = taskOf(unit);
		if (task === undefined || task.kind !== "test") {
			unknown.push(unit);
			continue;
		}
		if (!task.releaseGate) continue;
		const set = suites.get(task.name) ?? new Set<string>();
		suites.set(task.name, set);
		set.add(unit);
		for (const test of [...(tests.get(unit) ?? []), ...(tests.get(task.name) ?? [])]) if (test) set.add(test);
	}
	return { suites: sorted(suites), units: failed.size, unknown };
}

const sorted = (suites: Map<string, Set<string>>) =>
	new Map([...suites].map(([suite, set]) => [suite, [...set].sort()] as const));

/** The quest's file name for `suite`, in lowercase kebab-case. */
export const suiteName = (suite: string) =>
	suite
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^[-.]+|-+$/g, "") || "suite";

const FAILING = "Failing units and tests:";
const SEEN_IN = "Failed scheduled runs:";
const SUSPECTS = "Suspect range:";

interface SuspectRange {
	lastGreenSha: string;
	redSha: string;
	commits: { sha: string; subject: string }[];
}

const regex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether a successful job log proves that `suite` actually ran and passed. */
export function verifiedSuitePass(log: string, suite: string): boolean {
	// v1 is emitted by current quest CLIs and is the stable contract. Keep the prose parser below only while
	// scheduled logs can still contain output from an older CLI.
	let sawStructured = false;
	let passed = false;
	for (const line of log.split("\n")) {
		const prefix = "quest: suite-result v1 ";
		if (!line.startsWith(prefix)) continue;
		sawStructured = true;
		try {
			const result = JSON.parse(line.slice(prefix.length)) as { suite?: unknown; status?: unknown };
			if (typeof result.suite !== "string") return false;
			if (result.suite !== suite && !result.suite.startsWith(`${suite}:`)) continue;
			if (result.status !== "passed") return false;
			passed = true;
		} catch {
			return false;
		}
	}
	if (sawStructured) return passed;

	const name = regex(suite);
	const skipped = new RegExp(`(?:quest:\\s+)?(?:skip(?:ped)?|unchanged)\\b.*\\b${name}\\b`, "i");
	if (skipped.test(log)) return false;
	const explicit = new RegExp(
		`(?:^|\\n)\\s*quest:\\s+(?:(?:ran|cached\\s*\\(hit\\))\\s+${name}(?::[a-zA-Z0-9._:@/-]+)?(?=\\s|$)(?!\\s+(?:\\([^)]*\\b(?:failed|cancelled|skipped)\\b\\)|(?:failed|cancelled|skipped)\\b))|${name}\\s+passed\\b)`,
		"im",
	);
	if (explicit.test(log)) return true;
	return new RegExp(`(?:^|\\n)\\s*${name}\\s+\\|\\s+(?:pass|passed)\\b`, "im").test(log);
}

/** The first-parent commits in `(lastGreenSha..redSha]`, with subjects for the red quest. */
function suspectRange(root: string, lastGreenSha: string, redSha: string): SuspectRange | null {
	const listed = tryGit(root, ["rev-list", "--first-parent", "--reverse", `${lastGreenSha}..${redSha}`]);
	if (listed.status !== 0) return null;
	const commits = listed.stdout
		.split("\n")
		.filter(Boolean)
		.map((sha) => ({ sha, subject: git(root, ["show", "-s", "--format=%s", sha]) }));
	return commits.length === 0 ? null : { lastGreenSha, redSha, commits };
}

const rangeLines = (range: SuspectRange, note?: string): string[] => [
	`- Verified \`${range.lastGreenSha}\` passed and \`${range.redSha}\` failed, suspect range \`${range.lastGreenSha}..${range.redSha}\``,
	...range.commits.slice(0, 30).map(({ sha, subject }) => `- \`${sha}\` ${subject.replace(/`/g, "")}`),
	...(range.commits.length > 30 ? [`- ${range.commits.length - 30} more suspect commits`] : []),
	...(note ? [`- ${note}`] : []),
];

function replaceSuspectRange(text: string, range: SuspectRange | undefined, note?: string): string {
	if (range === undefined) return text;
	return replaceSuspectRangeLines(text, [SUSPECTS, ...rangeLines(range, note)]);
}

/** Replace the suspect-range section with already-rendered lines, preserving its surrounding text. */
function replaceSuspectRangeLines(text: string, replacement: string[]): string {
	const lines = text.split("\n");
	const at = lines.indexOf(SUSPECTS);
	if (at >= 0) {
		let end = at + 1;
		while (end < lines.length && lines[end]!.startsWith("- ")) end++;
		lines.splice(at, end - at, ...replacement);
		return lines.join("\n");
	}
	const seen = listSpan(lines, SEEN_IN);
	const end = seen?.end ?? (lines[lines.length - 1] === "" ? lines.length - 1 : lines.length);
	lines.splice(end, 0, "", ...replacement);
	return lines.join("\n");
}

/** Keep each platform's evidence and manual notes together, including when separate workflows file them. */
function mergeRanges(texts: string[], ranges: PlatformRange[]) {
	const byPlatform = new Map<string, string[]>();
	for (const text of texts) {
		const lines = text.split("\n");
		const at = lines.indexOf(SUSPECTS);
		if (at < 0) continue;
		let block: string[] | undefined;
		for (const line of lines.slice(at + 1)) {
			if (!line.startsWith("- ")) break;
			const header = /^- (\w+\/\w+): Verified `[a-f0-9]+` passed/.exec(line);
			if (header) {
				const key = header[1]!;
				// Landed text comes first. Merge additional evidence without replacing a coordinator's edits.
				const earlier = byPlatform.get(key);
				block = earlier?.[0]?.startsWith(header[0]) ? earlier : [line];
				byPlatform.set(key, block);
			} else if (block && !block.includes(line)) block.push(line);
		}
	}
	let changed = false;
	for (const { platform, range, note } of ranges) {
		const key = platformName(platform);
		if (byPlatform.get(key)?.[0]?.includes(`Verified \`${range.lastGreenSha}\` passed`)) continue;
		const [first, ...rest] = rangeLines(range, note);
		byPlatform.set(key, [`- ${key}: ${first!.slice(2)}`, ...rest]);
		changed = true;
	}
	return { changed, lines: [...byPlatform.values()].flat() };
}

/** A red suite's quest: a fixed template, sized `[S]` for a coordinator to correct. */
export function redQuest(
	suite: string,
	ref: string,
	failures: string[],
	seen: string[],
	range?: SuspectRange,
	note?: string,
): string {
	const name = suite.replace(/`/g, "");
	const text = `# [S] Make the release-gating suite ${suiteName(suite)} pass on ${ref}

## Goal

The release-gating \`quest.toml\` test \`${name}\` passes again in \`${ref}\`'s scheduled runs. Fix its cause and delete
this quest, or delete it to accept the failure with the decision recorded in that pull request. quest-land
filed it from a red scheduled run and adds each new failing unit or test here; a later green run deletes nothing.

## Plan

${FAILING}

${failures.map(failureItem).join("\n")}

${SEEN_IN}

${seen.join("\n")}
`;
	return replaceSuspectRange(text, range, note);
}

/** Where `heading`'s list of `- ` items sits in `lines`, as the item lines' start and end, or null without the heading. */
function listSpan(lines: string[], heading: string): { start: number; end: number } | null {
	const at = lines.indexOf(heading);
	if (at < 0) return null;
	let start = at + 1;
	while (start < lines.length && lines[start]!.trim() === "") start++;
	let end = start;
	while (end < lines.length && lines[end]!.startsWith("- ")) end++;
	return { start, end };
}

/** The failures and evidence lines a red suite's quest lists, as {@link redQuest} writes them, or null when it does not. */
export function parseRedQuest(text: string): { failures: string[]; seen: string[] } | null {
	const lines = text.split("\n");
	const failing = listSpan(lines, FAILING);
	const seen = listSpan(lines, SEEN_IN);
	if (failing === null || seen === null) return null;
	return {
		failures: lines.slice(failing.start, failing.end).map((line) => signature(line.slice(2))),
		seen: lines.slice(seen.start, seen.end),
	};
}

/**
 * `text`, a red suite's quest, listing `failures` and `seen` in place of what it lists, keeping everything else a
 * coordinator wrote, such as its size or notes.
 */
export function updateRedQuest(
	text: string,
	failures: string[],
	seen: string[],
	range?: SuspectRange,
	note?: string,
): string {
	const lines = text.split("\n");
	for (const [heading, items] of [
		[SEEN_IN, seen],
		[FAILING, failures.map(failureItem)],
	] as const) {
		const span = listSpan(lines, heading)!;
		lines.splice(span.start, span.end - span.start, ...items);
	}
	return replaceSuspectRange(lines.join("\n"), range, note);
}

const failureItem = (failure: string) => `- \`${failure.replace(/`/g, "")}\``;

/** The red epic's README, written when the base keeps none. */
const RED_EPIC = `# Make red release-gating suites pass

## Goal

Each release-gating suite a scheduled run on the merge branch found red passes
again, or its quest is deleted to accept the failure. quest-land files
each quest here, listing the failing units, tests, and runs.
`;

/** The red-suite context a pass needs from the watcher: its private repository and how it fetches. */
export interface RedContext {
	root: string;
	read: (root: string, args: string[]) => Promise<string>;
	token?: PushToken;
}

const isCompleted = (run: ObjectValue) =>
	run.status === "completed" || (run.status === undefined && typeof run.conclusion === "string");
const isInProgress = (run: ObjectValue) => run.status === "in_progress";
const runUpdatedAt = (run: ObjectValue) => (typeof run.updated_at === "string" ? run.updated_at : "");
const isAncestor = (root: string, ancestor: string, descendant: string) =>
	tryGit(root, ["merge-base", "--is-ancestor", ancestor, descendant]).status === 0;

function shouldPollInProgress(red: RedState, run: ObjectValue, now: number): boolean {
	const prior = red.inProgress?.[attempt(run)];
	if (prior === undefined) return true;
	if (runUpdatedAt(run) !== prior.updatedAt) return true;
	const polled = Date.parse(prior.polledAt);
	return !Number.isFinite(polled) || now < polled || now - polled >= IN_PROGRESS_POLL_INTERVAL;
}

function clearRunTracking(red: RedState, runKey: string): void {
	if (red.inProgress) delete red.inProgress[runKey];
	if (red.handledJobs) {
		const prefix = `${runKey}:`;
		for (const key of Object.keys(red.handledJobs)) if (key.startsWith(prefix)) delete red.handledJobs[key];
	}
}

/**
 * Read the merge branch's newest completed, non-cancelled scheduled run and newest in-progress scheduled run of each
 * workflow, and for each failed completed job not read before, file each release-gating suite it shows failing that
 * its open quest or pending filing does not already list: a new filing adds its quest, an open one is rebuilt with the
 * failures merged, and a quest already on the base is updated by a new filing. Late-completing jobs are suppressed only
 * when a newer completed scheduled run on an ancestor of the base already verified a green pass for the same
 * `(suite, platform)`. Each job/attempt is read once, so a restart, or a rescan after a maintainer deleted the quest,
 * files nothing again, while a later failed attempt files anew. Off the merge branch, it files nothing. Unreadable run
 * or job history or membership fails the pass loudly; a run whose failure cannot be attributed is said once.
 */
export async function scanRed(
	github: GitHub,
	repository: string,
	base: { ref: string; sha: string },
	state: string,
	context: RedContext,
	now: number,
	open: (filing: RedFiling) => Promise<boolean>,
): Promise<string[]> {
	const red = readRed(state);
	const until = Math.floor(now / 1000) * 1000;
	const history = `/repos/${repository}/actions/runs?event=schedule&branch=${encodeURIComponent(base.ref)}`;
	const runs = await workflowRuns(github, history, until - WINDOW, until);
	const completedRuns = runs.filter(isCompleted);
	const inProgressRuns = runs.filter(isInProgress);
	const byCreatedDesc = (a: ObjectValue, b: ObjectValue) =>
		string(b.created_at).localeCompare(string(a.created_at)) || Number(b.id) - Number(a.id);

	const newestCompleted = new Map<number, ObjectValue>();
	for (const run of [...completedRuns].sort(byCreatedDesc)) {
		if (run.conclusion === "cancelled" || run.conclusion === "skipped") continue;
		const workflow = Number(run.workflow_id);
		if (!newestCompleted.has(workflow)) newestCompleted.set(workflow, run);
	}
	const tracked = new Set([
		...Object.keys(red.inProgress ?? {}),
		...Object.keys(red.handledJobs ?? {}).map((key) => key.slice(0, key.lastIndexOf(":"))),
	]);
	const completedToInspect = new Map<string, ObjectValue>();
	for (const run of newestCompleted.values()) {
		if (typeof run.conclusion === "string" && FAILED.includes(run.conclusion) && !(attempt(run) in red.handled))
			completedToInspect.set(attempt(run), run);
	}
	for (const run of completedRuns) {
		const key = attempt(run);
		if (
			tracked.has(key) &&
			typeof run.conclusion === "string" &&
			FAILED.includes(run.conclusion) &&
			!(key in red.handled)
		)
			completedToInspect.set(key, run);
	}

	const newestInProgress = new Map<number, ObjectValue>();
	for (const run of [...inProgressRuns].sort(byCreatedDesc)) {
		const workflow = Number(run.workflow_id);
		if (!newestInProgress.has(workflow)) newestInProgress.set(workflow, run);
	}
	const inProgressToInspect = [...newestInProgress.values()].filter(
		(run) => !(attempt(run) in red.handled) && shouldPollInProgress(red, run, now),
	);

	let dirty = false;
	const kept = new Date(now - REMEMBER).toISOString();
	for (const [key, at] of Object.entries(red.handled)) {
		if (at < kept) {
			delete red.handled[key];
			dirty = true;
		}
	}
	const completedKeys = new Set(completedRuns.map(attempt));
	if (red.handledJobs) {
		for (const [jobKey, at] of Object.entries(red.handledJobs)) {
			const runKey = jobKey.slice(0, jobKey.lastIndexOf(":"));
			if (at < kept || runKey in red.handled || (completedKeys.has(runKey) && !completedToInspect.has(runKey))) {
				delete red.handledJobs[jobKey];
				dirty = true;
			}
		}
	}
	if (red.inProgress) {
		for (const [runKey, entry] of Object.entries(red.inProgress)) {
			if (
				entry.createdAt < kept ||
				runKey in red.handled ||
				(completedKeys.has(runKey) && !completedToInspect.has(runKey))
			) {
				delete red.inProgress[runKey];
				dirty = true;
			}
		}
	}
	const before = red.automations.length;
	red.automations = red.automations.filter((item) => item.created >= kept);
	if (red.automations.length !== before) dirty = true;
	if (dirty) saveRed(state, red);

	const work: { run: ObjectValue; completed: boolean }[] = [
		...[...completedToInspect.values()].map((run) => ({ run, completed: true })),
		...inProgressToInspect.map((run) => ({ run, completed: false })),
	].sort(
		(a, b) => string(a.run.created_at).localeCompare(string(b.run.created_at)) || Number(a.run.id) - Number(b.run.id),
	);

	const active = (item: RedAutomation) => item.status === "pending" || item.status === "dispatching";
	if (!work.length && !red.automations.some(active)) return [];
	await fetched(context, repository, base.sha);
	pinBase(context.root, base.ref, base.sha);
	if (mergeBranch(context.root, base.sha) !== base.ref) return [];
	const milestone = firstMilestone(context.root, base.sha);
	const output: string[] = [];
	for (const { run, completed } of work) {
		github.deps.signal?.throwIfAborted();
		const key = attempt(run);
		const url = string(run.html_url);
		let runUnfiled = false;
		let inspectedJobs: string[] = [];
		try {
			const failing = await failingSuites(github, repository, context, run, {
				completed,
				handledJobs: red.handledJobs ?? {},
				runKey: key,
			});
			inspectedJobs = failing.inspectedJobs;
			if (failing.unknown.length) output.push(`red unattributed ${url}: ${failing.unknown.join(", ")}`);
			const redSha = string(run.head_sha);
			const activeSuites = new Map<string, { failures: string[]; seen: string; platforms: BisectPlatform[] }>();
			for (const [suite, entries] of failing.suites) {
				const keptEntries = [];
				for (const entry of entries) {
					const green =
						entry.verified === null
							? null
							: await supersededByGreen(github, repository, base, run, suite, completedRuns, context, entry.verified);
					if (green !== null) {
						output.push(`red suppressed ${suite} ${platformName(entry.verified!)} ${url}: passed at ${green}`);
						continue;
					}
					keptEntries.push(entry);
				}
				if (keptEntries.length === 0) continue;
				const failures = [...new Set(keptEntries.flatMap((entry) => entry.failures))].sort();
				const links = [...new Set(keptEntries.flatMap((entry) => entry.links))];
				const platforms = new Map<string, BisectPlatform>();
				for (const entry of keptEntries) platforms.set(platformName(entry.platform), entry.platform);
				activeSuites.set(suite, {
					failures,
					seen: `${failing.evidence}${links.length ? `: ${links.join(", ")}` : ""}`,
					platforms: [...platforms.values()],
				});
			}
			if (milestone === null && activeSuites.size > 0) {
				if (completed) throw new Unfiled("the base keeps no milestone under quest/");
				output.push(`red unfiled ${url}: the base keeps no milestone under quest/`);
			} else
				for (const [suite, { failures, seen, platforms }] of activeSuites) {
					try {
						const ranges: PlatformRange[] = [];
						for (const platform of platforms) {
							const green = await lastGreen(github, repository, base.ref, run, suite, completedRuns, context, platform);
							if (!green) continue;
							const range = suspectRange(context.root, green, redSha);
							if (!range) continue;
							const revert = range.commits.length === 1 ? reverse(context.root, base.sha, redSha, green) : undefined;
							ranges.push({ platform, range, note: revert?.note });
						}
						const line = await fileSuite(red, base, context.root, milestone!, suite, failures, seen, open, ranges);
						if (line !== undefined) output.push(line);
						// Save the intent in the same write as handled, before any remote side effect.
						for (const { range, platform, note } of ranges) {
							if (note) continue;
							const previous = red.automations.find(
								(item) =>
									item.suite === suite &&
									item.lastGreenSha === range.lastGreenSha &&
									samePlatform(item.platform, platform),
							);
							// An unanswered dispatch covers only its exact range. A newer failure may advance
							// the endpoint, but never send an earlier request again, even on a rerun.
							if (
								previous &&
								(previous.status !== "dispatching" ||
									previous.redSha === redSha ||
									previous.unanswered?.some((prior) => prior.redSha === redSha) ||
									previous.created >= string(run.created_at))
							)
								continue;
							const intent: RedAutomation = {
								suite,
								platform,
								lastGreenSha: range.lastGreenSha,
								redSha,
								suspects: range.commits.map(({ sha }) => sha),
								kind: range.commits.length === 1 ? "revert" : "bisect",
								status: "pending",
								runUrl: url,
								milestone: milestone!,
								created: string(run.created_at),
							};
							if (previous) {
								const { redSha, created, runUrl, suspects } = previous;
								intent.unanswered = [...(previous.unanswered ?? []), { redSha, created, runUrl, suspects }].filter(
									(prior) => prior.created >= kept,
								);
								Object.assign(previous, intent);
							} else red.automations.push(intent);
						}
					} catch (error) {
						if (!(error instanceof Unfiled)) throw error;
						output.push(`red unfiled ${url}: ${error.message}`);
					}
				}
		} catch (error) {
			if (!(error instanceof Unfiled)) {
				saveRed(state, red);
				throw error;
			}
			runUnfiled = true;
			output.push(`red unfiled ${url}: ${error.message}`);
		}
		if (completed || runUnfiled) {
			red.handled[key] = string(run.created_at);
			clearRunTracking(red, key);
		} else {
			if (inspectedJobs.length > 0) {
				red.handledJobs ??= {};
				for (const jobKey of inspectedJobs) red.handledJobs[jobKey] = string(run.created_at);
			}
			red.inProgress ??= {};
			red.inProgress[key] = {
				updatedAt: runUpdatedAt(run),
				polledAt: new Date(now).toISOString(),
				createdAt: string(run.created_at),
			};
		}
		saveRed(state, red);
	}
	for (const item of red.automations) {
		github.deps.signal?.throwIfAborted();
		if (!active(item)) continue;
		try {
			const branch = red.filings.find((filing) => filing.suite === item.suite)?.branch;
			const line = await automate(github, repository, base, context, item, branch, until, () => saveRed(state, red));
			if (line !== undefined) output.push(line);
			else if (item.status === "pending") item.status = "skipped";
			else continue;
		} catch (error) {
			github.deps.signal?.throwIfAborted();
			output.push(`red automation failed ${item.suite} ${platformName(item.platform)}: ${String(error)}`);
			if (!(error instanceof GitHubHttpError) || ![403, 404, 422].includes(error.status)) continue;
			item.status = "skipped";
		}
		saveRed(state, red);
	}
	return output;
}

type PlatformKey = Pick<BisectPlatform, "os" | "arch">;

const platformName = ({ os, arch }: PlatformKey) => `${os}/${arch}`;
const samePlatform = (a: PlatformKey, b: PlatformKey) => a.os === b.os && a.arch === b.arch;

const normalizeOs = (value: unknown): BisectPlatform["os"] | undefined =>
	value === "linux" || value === "macos" || value === "windows" ? value : undefined;

const normalizeArch = (value: unknown): BisectPlatform["arch"] | undefined =>
	value === "aarch64" || value === "arm64" ? "arm64" : value === "x86_64" || value === "x64" ? "x64" : undefined;

const runnerFor = ({ os, arch }: PlatformKey): string =>
	os === "windows"
		? arch === "arm64"
			? "windows-11-arm"
			: "windows-2022"
		: os === "macos"
			? "macos-15"
			: arch === "arm64"
				? "ubuntu-22.04-arm"
				: "ubuntu-latest";

/** Parse structured `quest: suite-result v1` `(os, arch)` for `suite`: `"absent"` when no line carries them, `null` on conflict/malformed. */
function structuredPlatform(log: string, suite: string): PlatformKey | "absent" | null {
	let found: PlatformKey | undefined;
	let sawPlatformField = false;
	for (const line of log.split("\n")) {
		const prefix = "quest: suite-result v1 ";
		if (!line.startsWith(prefix)) continue;
		try {
			const result = JSON.parse(line.slice(prefix.length)) as {
				suite?: unknown;
				os?: unknown;
				arch?: unknown;
			};
			if (typeof result.suite !== "string") return null;
			if (result.suite !== suite && !result.suite.startsWith(`${suite}:`)) continue;
			if (result.os === undefined && result.arch === undefined) continue;
			sawPlatformField = true;
			const os = normalizeOs(result.os);
			const arch = normalizeArch(result.arch);
			if (os === undefined || arch === undefined) return null;
			if (found !== undefined && !samePlatform(found, { os, arch })) return null;
			found = { os, arch };
		} catch {
			return null;
		}
	}
	return sawPlatformField ? (found ?? null) : "absent";
}

/** Unambiguous `(os, arch)` from job name and manifest constraints alone, with no fallback defaults. */
function exactNamePlatform(jobName: string, suite: string, manifest: Manifest): PlatformKey | null {
	const task = manifest.tasks.find((candidate) => candidate.name === suite);
	const allowed = task?.platforms.map(platformParts) ?? [];
	const named = jobName.toLowerCase();
	const namedOs: BisectPlatform["os"] | undefined = named.includes("windows")
		? "windows"
		: named.includes("mac")
			? "macos"
			: named.includes("linux")
				? "linux"
				: undefined;
	const namedArch: BisectPlatform["arch"] | undefined = /arm|aarch/.test(named)
		? "arm64"
		: /x64|x86_64|amd64/.test(named)
			? "x64"
			: undefined;
	const matching = allowed.filter(
		([os, arch]) =>
			(namedOs === undefined || os === namedOs) && (namedArch === undefined || normalizeArch(arch) === namedArch),
	);
	const uniformOs =
		matching.length > 0 && matching.every(([os]) => os === matching[0]![0]) ? matching[0]![0] : undefined;
	const uniformArch =
		matching.length > 0 && matching.every(([, arch]) => normalizeArch(arch) === normalizeArch(matching[0]![1]))
			? normalizeArch(matching[0]![1])
			: undefined;
	const os = namedOs ?? uniformOs;
	const arch = namedArch ?? uniformArch;
	return os !== undefined && arch !== undefined ? { os, arch } : null;
}

/** Unambiguous platform identity for suppression: structured `suite-result v1` first, else explicit job/manifest. */
function verifiedPlatform(log: string, jobName: string, suite: string, manifest: Manifest): PlatformKey | null {
	const structured = structuredPlatform(log, suite);
	if (structured === null) return null;
	if (structured !== "absent") return structured;
	return exactNamePlatform(jobName, suite, manifest);
}

/** Whether `jobName` could have run on `target`, before reading its log. */
function platformCompatible(jobName: string, target: PlatformKey): boolean {
	const named = jobName.toLowerCase();
	const namedOs: BisectPlatform["os"] | undefined = named.includes("windows")
		? "windows"
		: named.includes("mac")
			? "macos"
			: named.includes("linux")
				? "linux"
				: undefined;
	const namedArch: BisectPlatform["arch"] | undefined = /arm|aarch/.test(named)
		? "arm64"
		: /x64|x86_64|amd64/.test(named)
			? "x64"
			: undefined;
	if (namedOs !== undefined && namedOs !== target.os) return false;
	if (namedArch !== undefined && namedArch !== target.arch) return false;
	return true;
}

interface PlatformRange {
	platform: BisectPlatform;
	range: SuspectRange;
	note?: string;
}

/** GitHub caps filtered searches at 1,000 runs, even when following every Link. Split busy windows by second. */
async function workflowRuns(github: GitHub, history: string, start: number, end: number): Promise<ObjectValue[]> {
	const created = encodeURIComponent(`${new Date(start).toISOString()}..${new Date(end).toISOString()}`);
	const path = `${history}&created=${created}&per_page=100`;
	const runs: ObjectValue[] = [];
	for (let next: string | undefined = path; next; ) {
		const response = await github.request(next);
		const page = (await response.json()) as ObjectValue;
		if (Number(page.total_count) >= 1000) {
			const middle = Math.floor((start + end) / 2000) * 1000;
			if (middle < start || middle >= end) throw new Error("Too many workflow runs in one second");
			return [
				...(await workflowRuns(github, history, start, middle)),
				...(await workflowRuns(github, history, middle + 1000, end)),
			];
		}
		runs.push(...array(page.workflow_runs));
		next = link(response, "next");
	}
	return runs;
}

const attempt = (run: ObjectValue) => `${Number(run.id)}:${Number(run.run_attempt ?? 1)}`;

async function runJobs(github: GitHub, repository: string, run: ObjectValue): Promise<ObjectValue[]> {
	const jobs: ObjectValue[] = [];
	for (
		let next: string | undefined =
			`/repos/${repository}/actions/runs/${Number(run.id)}/jobs?filter=latest&per_page=100`;
		next;
	) {
		const response = await github.request(next);
		jobs.push(...array(((await response.json()) as ObjectValue).jobs));
		next = link(response, "next");
	}
	return jobs;
}

/** Whether a completed scheduled run verified `suite` passed on `platform`, failed it, or was inconclusive. */
async function runSuiteStatus(
	github: GitHub,
	repository: string,
	run: ObjectValue,
	suite: string,
	context: RedContext,
	platform: PlatformKey,
	strictInconclusive: boolean,
): Promise<"passed" | "failed" | "inconclusive"> {
	const sha = string(run.head_sha);
	await fetched(context, repository, sha);
	const shown = tryGit(context.root, ["show", `${sha}:${MANIFEST_FILE}`]);
	if (shown.status !== 0) return "inconclusive";
	const parsed = loadQuestManifest(commitReader((args) => git(context.root, args), sha));
	if (!parsed.ok) return "inconclusive";
	const jobs = await runJobs(github, repository, run);
	let passed = false;
	let inconclusive = false;
	for (const job of jobs) {
		const jobName = string(job.name);
		if (!platformCompatible(jobName, platform)) continue;
		const failed = typeof job.conclusion === "string" && FAILED.includes(job.conclusion);
		if (job.status !== "completed" || (job.conclusion !== "success" && !failed)) {
			if (strictInconclusive && job.conclusion !== "skipped") inconclusive = true;
			continue;
		}
		const response = await github.request(`/repos/${repository}/actions/jobs/${Number(job.id)}/logs`, {
			allow: [404, 410],
		});
		// A passing sibling on the same OS and architecture cannot disprove a failing shard.
		const log = response.ok ? cleanLog(await response.text()) : undefined;
		if (failed) {
			if (log === undefined) return "failed";
			const actual = verifiedPlatform(log, jobName, suite, parsed.manifest);
			if (strictInconclusive) {
				if (actual !== null && !samePlatform(actual, platform)) continue;
			} else if (!samePlatform(actual ?? platformFor(jobName, suite, parsed.manifest), platform)) continue;
			const found = redSuites(log, parsed.manifest);
			if (found.suites.has(suite)) return "failed";
			if (strictInconclusive && (found.units === 0 || found.unknown.length > 0)) inconclusive = true;
			continue;
		}
		if (log !== undefined && verifiedSuitePass(log, suite)) {
			const actual = verifiedPlatform(log, jobName, suite, parsed.manifest);
			const matched = strictInconclusive
				? actual !== null && samePlatform(actual, platform)
				: samePlatform(actual ?? platformFor(jobName, suite, parsed.manifest), platform);
			if (matched) passed = true;
		}
	}
	return inconclusive ? "inconclusive" : passed ? "passed" : "inconclusive";
}

/** Find the newest earlier scheduled run that explicitly ran and passed `suite`. */
async function lastGreen(
	github: GitHub,
	repository: string,
	ref: string,
	red: ObjectValue,
	suite: string,
	runs: ObjectValue[],
	context: RedContext,
	platform: BisectPlatform,
): Promise<string | null> {
	const workflow = Number(red.workflow_id);
	const created = string(red.created_at);
	const candidates = runs
		.filter(
			(run) =>
				run !== red &&
				Number(run.workflow_id) === workflow &&
				string(run.event ?? "schedule") === "schedule" &&
				string(run.head_branch) === ref &&
				string(run.created_at) < created &&
				typeof run.conclusion === "string" &&
				(run.conclusion === "success" || FAILED.includes(run.conclusion)),
		)
		.sort((a, b) => string(b.created_at).localeCompare(string(a.created_at)));
	for (const run of candidates) {
		if ((await runSuiteStatus(github, repository, run, suite, context, platform, false)) === "passed")
			return string(run.head_sha);
	}
	return null;
}

/**
 * Return the `head_sha` of a newer completed scheduled run of the same workflow on `base.ref` that already recorded a
 * verified green pass for `(suite, platform)` on a strict descendant of `red.head_sha` and ancestor of `base.sha`, or
 * null when no newer verified pass supersedes it (fail-closed on inconclusive or later-failing runs).
 */
async function supersededByGreen(
	github: GitHub,
	repository: string,
	base: { ref: string; sha: string },
	red: ObjectValue,
	suite: string,
	completedRuns: ObjectValue[],
	context: RedContext,
	platform: PlatformKey,
): Promise<string | null> {
	const workflow = Number(red.workflow_id);
	const created = string(red.created_at);
	const redSha = string(red.head_sha);
	const candidates = completedRuns
		.filter(
			(run) =>
				run !== red &&
				Number(run.workflow_id) === workflow &&
				string(run.event ?? "schedule") === "schedule" &&
				string(run.head_branch) === base.ref &&
				string(run.created_at) > created &&
				string(run.head_sha) !== redSha &&
				typeof run.conclusion === "string" &&
				(run.conclusion === "success" || FAILED.includes(run.conclusion)),
		)
		.sort((a, b) => string(b.created_at).localeCompare(string(a.created_at)));
	for (const run of candidates) {
		const sha = string(run.head_sha);
		await fetched(context, repository, sha);
		if (!isAncestor(context.root, redSha, sha) || !isAncestor(context.root, sha, base.sha)) continue;
		const status = await runSuiteStatus(github, repository, run, suite, context, platform, true);
		if (status === "passed") return sha;
		if (status === "failed") return null;
	}
	return null;
}

/** First-parent distance one can hide a whole merged branch. Never reverse that as a single culprit. */
function reverse(root: string, base: string, culprit: string, green: string): { tree?: string; note?: string } {
	if (git(root, ["show", "-s", "--format=%P", culprit]) !== green)
		return { note: "auto-revert skipped: suspect is not a single-parent commit directly after green" };
	const merged = tryGit(root, ["merge-tree", "--write-tree", `--merge-base=${culprit}`, base, green]);
	if (merged.status === 1) return { note: "auto-revert skipped: conflict against base" };
	if (merged.status !== 0) throw new Error(`git merge-tree failed: ${merged.stderr.trim()}`);
	const tree = merged.stdout.trim();
	if (!/^[0-9a-f]{40}$/.test(tree)) throw new Error("git merge-tree returned no revert tree");
	return tree === git(root, ["rev-parse", `${base}^{tree}`])
		? { note: "auto-revert skipped: culprit already reverted on base" }
		: { tree };
}

async function automate(
	github: GitHub,
	repository: string,
	base: { ref: string; sha: string },
	context: RedContext,
	item: RedAutomation,
	redQuestBranch: string | undefined,
	until: number,
	checkpoint: () => void,
): Promise<string | undefined> {
	const { suite, platform, runUrl, milestone, lastGreenSha, redSha } = item;
	if (item.kind === "revert") {
		if (context.token === undefined) throw new Error("red automation requires a push token");
		const culprit = redSha;
		const { tree } = reverse(context.root, base.sha, culprit, lastGreenSha);
		if (!tree) return undefined;
		const head = git(context.root, ["commit-tree", tree, "-p", base.sha], {
			input: `quest-land: revert ${culprit.slice(0, 12)} after red ${suite}\n\nRevert the single verified regression in ${culprit}.\n`,
			env: BOT,
		});
		const branch = `quest-land/revert-${culprit.slice(0, 12)}`;
		const source = `${repository.split("/")[0]}:${branch}`;
		const open = (await github.all(`/repos/${repository}/pulls?head=${encodeURIComponent(source)}&state=open`))[0];
		let pull = open;
		if (pull === undefined) {
			const remote = `https://github.com/${repository}.git`;
			const existing = await remoteHead(context.root, remote, `refs/heads/${branch}`, context.read);
			if (existing) await fetched(context, repository, existing);
			const pushed = await push(github, context.root, {
				remote,
				from: base.sha,
				to: head,
				ref: `refs/heads/${branch}`,
				lease: existing ?? "",
				token: context.token,
			});
			if (pushed.status !== 0) throw new Error(`push failed: ${pushed.stderr.trim()}`);
			pull = object(
				await (
					await github.request(`/repos/${repository}/pulls`, {
						body: {
							head: source,
							base: base.ref,
							title: `revert: ${culprit.slice(0, 12)} for ${suite}`,
							body: `A verified nightly run found \`${suite}\` red after \`${culprit}\`. This draft reverts the single suspect commit. See [the red suite quest](https://github.com/${repository}/blob/${base.ref}/${milestone}/red/${suiteName(suite)}.md) and [the failed run](${runUrl}).\n\n(written by quest-land)`,
							draft: true,
						},
					})
				).json(),
			);
		}
		item.head = open ? string(object(pull.head).sha) : head;
		item.number = Number(pull.number);
		item.branch = branch;
		item.status = "open";
		if (typeof pull.html_url === "string") item.url = pull.html_url;
		return `red auto-revert ${suite} ${item.number}`;
	}
	const workflow = tryGit(context.root, ["show", `${base.sha}:.github/workflows/bisect.yml`]);
	if (workflow.status !== 0) return undefined;
	const endpoint = `/repos/${repository}/actions/workflows/bisect.yml`;
	// A dispatch can succeed just before shutdown, leaving no response to save. Match the workflow's
	// run-name before sending again. Older caller workflows don't yet advertise this identity.
	if (/^run-name: quest-bisect /m.test(workflow.stdout)) {
		const history = `${endpoint}/runs?event=workflow_dispatch&branch=${encodeURIComponent(base.ref)}`;
		const since = Date.parse(item.unanswered?.[0]?.created ?? item.created);
		const runs = await workflowRuns(github, history, since, until);
		const titles = new Set(runs.map((run) => run.display_title));
		const confirmed = [item, ...(item.unanswered ?? [])].find((range) =>
			titles.has(`quest-bisect ${suite} ${platformName(platform)} ${lastGreenSha} ${range.redSha}`),
		);
		if (confirmed) {
			Object.assign(item, confirmed);
			delete item.unanswered;
			item.status = "dispatched";
			return `red bisect confirmed ${suite} ${lastGreenSha}..${confirmed.redSha}`;
		}
	}
	// A missing title is not proof that GitHub never received the request.
	if (item.status === "dispatching") return undefined;
	const inputs: Record<string, string> = {
		suite,
		good_sha: lastGreenSha,
		bad_sha: redSha,
		base_ref: base.ref,
		os: platform.os,
		arch: platform.arch,
		runner: platform.runner,
		red_quest: `${milestone}/red/${suiteName(suite)}.md`,
		max_steps: "10",
	};
	if (redQuestBranch !== undefined && /\bred_quest_branch:\s*/.test(workflow.stdout))
		inputs.red_quest_branch = redQuestBranch;
	// Keep transport loss distinct from an HTTP error response. A subsequent pass can
	// retry a 5xx after checking run history, while an unanswered POST stays fenced.
	const response = await github.request(`${endpoint}/dispatches`, {
		body: { ref: base.ref, inputs },
		allow: Array.from({ length: 100 }, (_, index) => 500 + index),
		onAttempt: (attempt) => {
			item.status = attempt === "sending" ? "dispatching" : "pending";
			checkpoint();
		},
	});
	if (!response.ok) {
		item.status = "pending";
		checkpoint();
		throw new Error(`GitHub HTTP ${response.status} for ${endpoint}/dispatches`);
	}
	delete item.unanswered;
	item.status = "dispatched";
	return `red bisect dispatched ${suite} ${lastGreenSha}..${redSha}`;
}

/** @internal Resolve a failed job's native platform for the reusable bisect workflow. */
export function platformFor(jobName: string, suite: string, manifest: Manifest): BisectPlatform {
	const task = manifest.tasks.find((candidate) => candidate.name === suite);
	const named = jobName.toLowerCase();
	const allowed = task?.platforms.map(platformParts) ?? [];
	const namedOs: BisectPlatform["os"] | undefined = named.includes("windows")
		? "windows"
		: named.includes("mac")
			? "macos"
			: named.includes("linux")
				? "linux"
				: undefined;
	const namedArch: BisectPlatform["arch"] | undefined = /arm|aarch/.test(named)
		? "arm64"
		: /x64|x86_64|amd64/.test(named)
			? "x64"
			: undefined;
	const matching = allowed.filter(
		([os, arch]) =>
			(namedOs === undefined || os === namedOs) &&
			(namedArch === undefined || (namedArch === "arm64" ? arch === "aarch64" : arch === "x86_64")),
	);
	const chosen = matching.length === 1 ? matching[0] : undefined;
	const os: BisectPlatform["os"] =
		chosen?.[0] ??
		namedOs ??
		(allowed.length > 0 && allowed.every(([value]) => value === allowed[0]![0]) ? allowed[0]![0] : "linux");
	const arch: BisectPlatform["arch"] =
		chosen?.[1] === "aarch64"
			? "arm64"
			: chosen?.[1] === "x86_64"
				? "x64"
				: (namedArch ??
					(allowed.length > 0 && allowed.every(([, value]) => value === allowed[0]![1])
						? allowed[0]![1] === "aarch64"
							? "arm64"
							: "x64"
						: "x64"));
	const runner =
		os === "windows"
			? arch === "arm64"
				? "windows-11-arm"
				: "windows-2022"
			: os === "macos"
				? "macos-15"
				: arch === "arm64"
					? "ubuntu-22.04-arm"
					: "ubuntu-latest";
	return { os, arch, runner };
}

/** Fetch `sha` into the watcher's repository unless it holds it. */
export async function fetched(context: RedContext, repository: string, sha: string): Promise<void> {
	if (tryGit(context.root, ["cat-file", "-e", `${sha}^{commit}`]).status !== 0)
		await context.read(context.root, ["fetch", "--quiet", "--no-tags", `https://github.com/${repository}.git`, sha]);
}

/**
 * The release-gating suites `run`'s latest attempt failed among completed failed jobs not yet in `handledJobs`, grouped
 * by suite and platform, along with its run evidence prefix, newly inspected job keys, and what failed that no suite
 * names: units no test of that manifest names, and jobs with no unit or log.
 */
async function failingSuites(
	github: GitHub,
	repository: string,
	context: RedContext,
	run: ObjectValue,
	options: { completed: boolean; handledJobs: Record<string, string>; runKey: string },
): Promise<{
	suites: Map<
		string,
		{ platform: BisectPlatform; verified: PlatformKey | null; failures: string[]; links: string[] }[]
	>;
	evidence: string;
	unknown: string[];
	inspectedJobs: string[];
}> {
	const sha = string(run.head_sha);
	const runUrl = string(run.html_url);
	const title = `${string(run.name).replace(/[[\]]/g, "")} run ${Number(run.id)} attempt ${Number(run.run_attempt ?? 1)}`;
	const evidence = `- ${GITHUB_URL.test(runUrl) ? `[${title}](${runUrl})` : title} at \`${sha}\``;
	const jobs = await runJobs(github, repository, run);
	const failed = jobs.filter(
		(job) => job.status === "completed" && typeof job.conclusion === "string" && FAILED.includes(job.conclusion),
	);
	if (options.completed && failed.length === 0) throw new Unfiled("no job failed, so no suite can be named");
	const unhandled = failed.filter((job) => !(`${options.runKey}:${Number(job.id)}` in options.handledJobs));
	if (unhandled.length === 0) return { suites: new Map(), evidence, unknown: [], inspectedJobs: [] };
	await fetched(context, repository, sha);
	const shown = tryGit(context.root, ["show", `${sha}:${MANIFEST_FILE}`]);
	if (shown.status !== 0) throw new Unfiled(`${sha} has no ${MANIFEST_FILE}`);
	const parsed = loadQuestManifest(commitReader((args) => git(context.root, args), sha));
	if (!parsed.ok) throw new Unfiled(`${sha}'s ${MANIFEST_FILE} does not parse: ${parsed.problems.join("; ")}`);
	const suites = new Map<
		string,
		Map<string, { platform: BisectPlatform; verified: PlatformKey | null; failures: Set<string>; links: string[] }>
	>();
	const unknown: string[] = [];
	const inspectedJobs: string[] = [];
	for (const job of unhandled) {
		const jobKey = `${options.runKey}:${Number(job.id)}`;
		const jobName = string(job.name).replace(/[[\]]/g, "");
		const response = await github.request(`/repos/${repository}/actions/jobs/${Number(job.id)}/logs`, {
			allow: [404, 410],
		});
		if (!response.ok) {
			// A 404 while the run is still in progress can be transient log-upload lag; retry on a later pass.
			if (!options.completed && response.status === 404) continue;
			unknown.push(`the job ${jobName}, whose log GitHub no longer keeps (HTTP ${response.status})`);
			inspectedJobs.push(jobKey);
			continue;
		}
		inspectedJobs.push(jobKey);
		const log = cleanLog(await response.text());
		const found = redSuites(log, parsed.manifest);
		// A job that failed before `quest test` reported any unit, such as in its setup, names no suite.
		if (found.units === 0) unknown.push(`the job ${jobName}`);
		unknown.push(...found.unknown);
		const jobUrl = string(job.html_url);
		for (const [suite, failures] of found.suites) {
			const byPlatform =
				suites.get(suite) ??
				new Map<
					string,
					{ platform: BisectPlatform; verified: PlatformKey | null; failures: Set<string>; links: string[] }
				>();
			suites.set(suite, byPlatform);
			const verified = verifiedPlatform(log, jobName, suite, parsed.manifest);
			const platform =
				verified !== null ? { ...verified, runner: runnerFor(verified) } : platformFor(jobName, suite, parsed.manifest);
			const pKey = `${platformName(platform)}:${verified ? platformName(verified) : "ambiguous"}`;
			const entry = byPlatform.get(pKey) ?? { platform, verified, failures: new Set<string>(), links: [] };
			byPlatform.set(pKey, entry);
			for (const failure of failures) entry.failures.add(failure);
			if (GITHUB_URL.test(jobUrl)) entry.links.push(`[${jobName}](${jobUrl})`);
		}
	}
	return {
		suites: new Map(
			[...suites].map(([suite, byPlatform]) => [
				suite,
				[...byPlatform.values()].map(({ platform, verified, failures, links }) => ({
					platform,
					verified,
					failures: [...failures].sort(),
					links,
				})),
			]),
		),
		evidence,
		unknown,
		inspectedJobs,
	};
}

/**
 * Collapse evidence lines sharing a run-attempt prefix, preserving the first line's text (including coordinator notes)
 * while appending only missing job links, and moving the newly seen run to the end before taking the newest {@link SEEN}.
 */
function mergeSeen(earlier: string[], seen: string): string[] {
	const linkPattern = /\[[^\]]+\]\([^)]+\)/g;
	const result: string[] = [];
	const indexByPrefix = new Map<string, number>();
	const add = (line: string, promote: boolean) => {
		const match = /^(.+ at `[0-9a-f]+`)(?:: (.+))?$/.exec(line);
		if (!match) {
			const at = result.indexOf(line);
			if (at >= 0) {
				if (!promote) return;
				result.splice(at, 1);
				for (const [k, idx] of indexByPrefix) if (idx > at) indexByPrefix.set(k, idx - 1);
			}
			result.push(line);
			return;
		}
		const [, prefix, rest] = match;
		const at = indexByPrefix.get(prefix!);
		if (at === undefined) {
			indexByPrefix.set(prefix!, result.length);
			result.push(line);
			return;
		}
		const base = result[at]!;
		const incoming = rest ? (rest.match(linkPattern) ?? []) : [];
		const present = new Set(base.match(linkPattern) ?? []);
		const missing = incoming.filter((item) => !present.has(item));
		const merged =
			missing.length === 0
				? base
				: base.startsWith(`${prefix}: `)
					? `${base}, ${missing.join(", ")}`
					: `${base}: ${missing.join(", ")}`;
		if (!promote) {
			result[at] = merged;
			return;
		}
		result.splice(at, 1);
		for (const [k, idx] of indexByPrefix) if (idx > at) indexByPrefix.set(k, idx - 1);
		indexByPrefix.set(prefix!, result.length);
		result.push(merged);
	};
	for (const line of earlier) add(line, false);
	add(seen, true);
	return result.slice(-SEEN);
}

/**
 * File `suite`'s `failures` from one run attempt, seen as `seen`: nothing when its pending filing, or else its quest on
 * the base, already lists them all; otherwise a commit on the base listing them too, which replaces the pending
 * filing's head or starts a new filing. An existing quest keeps all else a coordinator wrote in it; one that no longer
 * lists its failures as {@link redQuest} does is left alone. `open` says whether a filing's pull request is open.
 */
async function fileSuite(
	red: RedState,
	base: { ref: string; sha: string },
	root: string,
	milestone: string,
	suite: string,
	failures: string[],
	seen: string,
	open: (filing: RedFiling) => Promise<boolean>,
	ranges: PlatformRange[],
): Promise<string | undefined> {
	const name = suiteName(suite);
	let filing = red.filings.find((item) => item.suite === suite);
	if (filing !== undefined && filing.id !== undefined && !(await open(filing))) {
		red.filings = red.filings.filter((item) => item !== filing);
		filing = undefined;
	}
	const quest = filing?.quest ?? `${milestone}/red/${name}.md`;
	// The base's quest, as a coordinator may have edited it since, holds the text; a pending filing adds its lists.
	const read = (commit: string) => {
		const shown = tryGit(root, ["show", `${commit}:${quest}`]);
		if (shown.status !== 0) return null;
		const lists = parseRedQuest(shown.stdout);
		if (lists === null) throw new Unfiled(`${quest} no longer lists its failures and runs as quest-land writes them`);
		return { text: shown.stdout, ...lists };
	};
	const landed = read(base.sha);
	const pending = filing === undefined ? null : read(filing.head);
	const text = landed?.text ?? pending?.text ?? null;
	const listed = [landed, pending].flatMap((each) => (each === null ? [] : [each]));
	const known = new Set(listed.flatMap((each) => each.failures));
	const added = failures.filter((failure) => !known.has(failure));
	const evidence = mergeRanges(
		listed.map((each) => each.text),
		ranges,
	);
	if (added.length === 0 && !evidence.changed) return undefined;
	const merged = [...new Set([...known, ...failures])].sort();
	const earlier = [...new Set(listed.flatMap((each) => each.seen))];
	const lines = mergeSeen(earlier, seen);
	let updated = text === null ? redQuest(suite, base.ref, merged, lines) : updateRedQuest(text, merged, lines);
	if (evidence.lines.length) updated = replaceSuspectRangeLines(updated, [SUSPECTS, ...evidence.lines]);
	const head = fileCommit(
		root,
		base.sha,
		quest,
		updated,
		RED_EPIC,
		`quest: file ${quest} for the red release-gating suite\n\nquest-land files the quest for a release-gating suite a scheduled run found red.\n`,
	);
	if (filing === undefined) {
		red.filings.push({
			suite,
			quest,
			head,
			base,
			branch: `quest-land/red-${name}-${head.slice(0, 12)}`,
			lease: "",
		});
		return `red ${text === null ? "file" : "update"} ${name} ${head}: ${added.join(", ")}`;
	}
	// A filing not yet pushed keeps its lease; a pushed one is replaced from the head it pushed.
	filing.lease ??= filing.head;
	Object.assign(filing, { head, base, done: undefined });
	return `red update ${name} ${head}: ${added.join(", ")}`;
}

/**
 * Commit `quest` as `text` on `base` with `message`, adding its directory's README as `epic` when the base keeps
 * none. Returns the commit.
 */
export function fileCommit(
	root: string,
	base: string,
	quest: string,
	text: string,
	epic: string,
	message: string,
): string {
	const index = resolve(root, git(root, ["rev-parse", "--git-path", `quest-land-file-${process.pid}.index`]));
	const env = { GIT_INDEX_FILE: index };
	try {
		git(root, ["read-tree", base], { env });
		const add = (path: string, body: string) => {
			const blob = git(root, ["hash-object", "-w", "--stdin"], { input: body });
			git(root, ["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`], { env });
		};
		const readme = `${quest.slice(0, quest.lastIndexOf("/"))}/README.md`;
		if (tryGit(root, ["cat-file", "-e", `${base}:${readme}`]).status !== 0) add(readme, epic);
		add(quest, text);
		const tree = git(root, ["write-tree"], { env });
		return git(root, ["commit-tree", tree, "-p", base], { input: message, env: BOT });
	} finally {
		rmSync(index, { force: true });
	}
}
