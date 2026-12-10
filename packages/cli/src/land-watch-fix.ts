// The merge queue watcher's fixer rounds: each PR the queue dropped for a failure or a conflict is fixed in
// the background and re-enqueued at the back of the queue, or handed back to a person.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { check, DANGLING, type LandingReceipt, parse, Refusal } from "@kixel-ai/quest-core/core";
import {
	GitHub,
	type GitHubDependencies,
	GitHubGraphQLError,
	object,
	type ObjectValue,
	string,
} from "@kixel-ai/quest-core/github/client";
import { lacksApproval, queueHead } from "@kixel-ai/quest-core/github/merge";
import { UNREFUSED } from "./hold";
import { contributorClearance, unreviewedHigh } from "@kixel-ai/quest-core/github/review-trust";
import { REGENERATIONS, regeneratedFrom } from "./land-regenerate";
import { type Carried, describe, readSignals, tookOver } from "@kixel-ai/quest-core/github/signals";
import {
	baseRemote,
	enqueue,
	type Entry,
	isHeld,
	type LandMethod,
	mergeBase,
	readPull,
	type RemoteRead,
	tryGit,
} from "./land";
import { checksSection } from "./land-checks";
import { type Cause, EFFORT_VARIABLE, type FixResult, knownFlaky, parseFixResult, readFixResult } from "./land-fix";
import {
	author,
	COLLECTION_ATTEMPTS,
	conflictFailure,
	FixerRefusal,
	ReviewRefusal,
	SignalRefusal,
	handbackLog,
	fixerMarkdown,
	fixerText,
	history,
	type History,
	carriedBy,
	historyPath,
	identity,
	importFix,
	launch,
	outputSection,
	type Outcome,
	post,
	redactTokens,
	prepare,
	type Process,
	publishHead,
	review,
	type Round,
	saveRound,
	settle,
	stopReason,
	stopRule,
} from "./land-fixer";
import { push, remoteHead } from "./land-head";
import { committedSources } from "./tree";
import { excerpt, save } from "./land-daemon";
import type { Removal } from "./land-watch";
import {
	type Disable,
	disableStage,
	type FlakyTest,
	questName,
	readFlaky,
	RECENT,
	recordFlaky,
	saveFlaky,
	writeKnownFlaky,
} from "./land-watch-flaky";
import {
	confirmBaseFailure,
	type DropSignature,
	extractDropSignature,
	findBrokenBase,
	findCulpritRange,
	hasComparableEvidence,
	noteRecentDrop,
	type ParkedBase,
	parkingComment,
	pruneBaseParking,
	recordBrokenBase,
} from "./land-watch-base";

/** What the watcher needs to run the fixer on the PRs the queue drops. */
export interface FixContext {
	/** The daemon's private repository, which no PR's checkout controls. */
	root: string;
	/** The credential-free fixer wrapper, called with the failure log and the PR's number. */
	fixer: string;
	/** The most fixer jobs that run at once; other dropped PRs wait for a slot, oldest first. */
	jobs: number;
	/** The fixer's effort, passed to its wrapper in `QUEST_LAND_FIXER_EFFORT`. */
	effort: string;
	/** Minutes a fixer may run from its admission. */
	timeout: number;
	/** Patterns of tags, such as `deploy-*`, fetched from GitHub into each fixer checkout so its checks can read them. */
	tags: string[];
	/** Patterns of branches fetched from GitHub into each fixer checkout as `origin/<branch>`, for checks that diff against them. */
	branches: string[];
	token: (workflows: boolean) => Promise<string>;
	read: RemoteRead;
}

/** One round of the fixer on one dropped PR, in `watch-job-<name>.json`, from its start until it is collected. */
interface WatchJob extends Process {
	repository: string;
	/** The base the round works on: the `merge_group` build's, or the current one for a conflict. */
	base: { ref: string; sha: string };
	/** The PR at the head the queue dropped; `enabledAt` is its pick's enqueue. */
	entry: Entry;
	/** When the queue dropped it. */
	dropped: string;
	reason: "failed_checks" | "merge_conflict";
	/** The fixer's input, which a handback's comment quotes: the failure log, then the PR's own checks. */
	log: string;
	/** The failure's signature when the fixer names none: the failing job and step, or the conflict's base. */
	failure: string;
	/** A failed build's failing `merge_group` jobs, by URL, which a flaky verdict records. */
	runs?: string[];
	/** Comparable failure signature captured from the removal's failing jobs and log at launch. */
	dropSignature?: DropSignature;
	/** A clean merge of the base with the quest merge driver, which needs no fixer; `result` holds its head. */
	merged?: boolean;
	result?: FixResult;
	/** The head this round validated to publish on the PR: once the PR is at it, a restart neither validates nor pushes it again. */
	published?: string;
	/** The head being put back in the queue, recorded before asking GitHub, so a restart finds its own request. */
	requeuing?: string;
	/** How GitHub took the head back, once it did: the round succeeded, and only its comments may remain. */
	requeued?: LandingReceipt["outcome"];
	/** The broken base SHA this round parked the PR on, recorded before posting the parking comment. */
	parked?: string;
	/** Why the round ended in a handback, recorded before posting it, so a restart keeps the reason. */
	handback?: string;
	/** A finding or decision on the head handed it back, so its marker says `unanswered_signal`. */
	signaled?: boolean;
	/** The head is high and no `quest review` status covers it, so its marker says `unreviewed` and the handback asks for a review round. */
	unreviewed?: boolean;
	/** The fix's parent, whose quest review covers the fix because the watcher replayed it there, byte for byte. */
	regenerated?: string;
	/** Passes that failed to collect it, so one that keeps failing is set aside rather than holding a fixer slot. */
	failures?: number;
}

/**
 * The queue a pass puts PRs back in: GitHub's merge queue, or the watcher's own, whose picks are
 * auto-merge requests pinned to their heads, as `quest merge --land` arms them, with `method`.
 */
export type QueueMode = { kind: "github" } | { kind: "own"; method: LandMethod };

const JOB = /^watch-job-.*\.json$/;
const REMOVAL = /^removal-\d+\.json$/;
/** How the watcher signs the base merges it makes itself, with no model. */
export const MERGER = "quest land watch";
/** How a requeue comment says the fixer found the failure was not the PR's, by its cause. */
const JUDGED: Record<Cause, string> = {
	flaky: "judged the failure flaky",
	base: "found the failure on the base too",
	environment: "traced the failure to the runner's environment",
};

/**
 * Refuse to run the fixer on a contributor's head unless a writer picked a takeover and a security pass clears the head
 * and the PR body GitHub holds now: the author cannot push to the base, and the fixer's checks run their code. A bot's
 * head in the base repository, such as Dependabot's or a flaky test's disable, is its installer's, so it is repaired
 * like any other. The watcher's own base merge adds no repair, so it runs nothing, but its new head is requeued only
 * once a pass clears it, as {@link requeue} checks.
 */
export async function refuseContributor(
	github: GitHub,
	repository: string,
	entry: Pick<Entry, "number" | "head">,
	base: string,
): Promise<void> {
	const [owner, repo] = repository.split("/") as [string, string];
	const clearance = await contributorClearance(github, { owner, repo, number: entry.number, base }, entry.head);
	if (clearance.trusted) return;
	if (!(await tookOver(github, { owner, repo }, entry.number)))
		throw new FixerRefusal(
			`${clearance.login} cannot push to ${repository}, so the fixer runs nothing of their head and pushes nothing to it, since no security pass has read it: ` +
				"fix it yourself, or a maintainer can take it over with a comment opening `Maintainer decision: takeover`.",
		);
	// A takeover trusts no commit metadata, which a fork forges, so the head itself must have passed.
	if (clearance.uncleared !== null)
		throw new ReviewRefusal(`a maintainer took it over, but its head ${clearance.uncleared}`);
}

/** What the watcher says on a held PR, whatever step found the hold and whether a fix was pushed. */
export const HELD =
	"Another session holds this pull request, so the watcher stops acting on it and leaves it to that session: the hold ends the pick, and a maintainer enqueues it again once that session is done.";

/**
 * Say once, best-effort, that the watcher left a held PR to its session. The caller has already ended
 * the pick in its state, so a comment GitHub refuses is only warned about and never retried.
 */
async function sayHeld(
	github: GitHub,
	repository: string,
	entry: Pick<Entry, "number" | "enabledAt">,
	warn: (text: string) => void,
): Promise<void> {
	try {
		await post(github, { repository }, entry, `quest land watch: ${HELD}`, "held", MERGER);
	} catch (error) {
		warn(`quest land watch: hold comment on ${entry.number} not posted: ${String(error)}`);
	}
}

/** A hold found right before a push or a re-enqueue. */
class Held extends Error {
	constructor() {
		super("held by another session");
	}
}

/**
 * Whether the PR is in the merge queue, or armed since `since` to join it once its required checks
 * pass. An older request is not a pick of the head the queue dropped.
 */
const queued = (pull: ObjectValue, since = "") =>
	pull.mergeQueueEntry != null ||
	(pull.autoMergeRequest != null && string(object(pull.autoMergeRequest).enabledAt) > since);

/** `text` within `max` characters, cut at a word and ending in `…` when it was cut, or in `end` when it was not. */
export function clip(text: string, max: number, end = ""): string {
	if (text.length <= max) return end && !text.endsWith(end) ? text + end : text;
	const cut = text.slice(0, max - 1);
	const space = cut.lastIndexOf(" ");
	return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

const removalPath = (state: string, number: number) => join(state, `removal-${number}.json`);

/** The latest removal the watcher recorded for PR `number`, if any. */
export function readRemoval(state: string, number: number): Removal | undefined {
	const path = removalPath(state, number);
	return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Removal) : undefined;
}

/** Every removal currently parked waiting for its broken base SHA to advance, oldest first. */
export function parkedRemovals(state: string): Removal[] {
	return readdirSync(state)
		.filter((name) => REMOVAL.test(name))
		.map((name) => JSON.parse(readFileSync(join(state, name), "utf8")) as Removal)
		.filter((removal) => removal.failure !== undefined && removal.parked !== undefined)
		.sort((a, b) => a.at.localeCompare(b.at) || a.number - b.number);
}

/**
 * The heads the watcher put back in the queue for the pick `history` keeps, while that pick lasts: a
 * handback ends it. An enqueue of one of them by the App continues the pick, whether the watcher made
 * it, GitHub's auto-merge did, or a workflow that picks every push to its PRs, as moq's Dependabot one does.
 * An `unreviewed` handback only pauses the pick at `paused`: from then on anyone's enqueue of one of them continues it.
 */
export function requeuedHeads(
	state: string,
	number: number,
): { pick: string; heads: string[]; paused?: string } | undefined {
	const record = history(state, number);
	if (!record || record.rounds.at(-1)?.outcome === "handback") return undefined;
	return {
		pick: record.pick,
		heads: record.rounds.flatMap((round) => (round.after ? [round.after] : [])),
		...(record.paused ? { paused: record.paused } : {}),
	};
}

/**
 * End the pick `pick` of PR `number`, as a writer's push or a person's removal does: its history goes,
 * so no later App enqueue continues it, and a round still running for it is not applied.
 */
export function endPick(state: string, number: number, pick: string): void {
	if (history(state, number)?.pick === pick) rmSync(historyPath(state, number), { force: true });
}

/** The failing job and step the watcher found, as a failure's signature when the fixer names none. */
function jobFailure(removal: Removal): string {
	const job = removal.jobs[0];
	if (!job) return removal.reason;
	return `${job.workflow} / ${job.name}${job.step ? `: ${job.step}` : ""}`;
}

/** A failure a job's runner reported before any of the workflow's steps ran, so no pull request's code caused it. */
export interface RunnerFailure {
	/** The runner's name from the job's setup, when it printed one. */
	runner?: string;
	/** The failing job and the runner's line that names the failure. */
	failure: string;
}

/** The lines the runner prints right before a self-hosted runner's job-started and job-completed hooks run. */
const STARTED = "A job started hook has been configured by the self-hosted runner administrator";
const COMPLETED = "A job completed hook has been configured by the self-hosted runner administrator";
/** A broken runner disk or mount, in the runner's own setup or job-started hook. */
const BROKEN = /No space left on device|\bENOSPC\b|Read-only file system|\bEROFS\b/;
/**
 * A warning or error the runner administrator's job-started hook printed, such as a health check's. The
 * runner's own `##[error]` lines are left out: past the hook they may be a PR's, such as its container's pull.
 */
const WARNED = /^(?:\[(?:WARN|ERROR)|##\[warning\]|(?:warning|error):)/i;

/**
 * The runner failure behind `jobs`, if every one failed before any workflow step ran, with its runner's setup
 * or job-started hook reporting a broken disk or mount, or the hook a warning or error. A job that reached a
 * workflow step is the fixer's to judge, whatever the runner said first: a hook may warn on every job. An
 * empty or missing log, or a workflow-caused setup failure such as an unresolvable action, names no cause.
 * The job-started hook's output ends at the runner's next group, such as its container setup, whose errors a
 * PR's workflow may cause; the job-completed hook runs after the failure, so neither counts as evidence.
 */
export function runnerFailure(jobs: { workflow: string; name: string; log: string }[]): RunnerFailure | undefined {
	const failures = jobs.map((job): RunnerFailure | undefined => {
		const lines = job.log.split("\n").map((line) => line.trimEnd());
		const setup: string[] = [];
		const hook: string[] = [];
		let region: "setup" | "started" | "after" | "completed" = "setup";
		for (const [index, line] of lines.entries()) {
			if (line.startsWith("##[group]Run ")) {
				// A hook's own group follows the runner's line naming it; any other group is a workflow step.
				const before = lines[index - 1]?.trim();
				if (before === STARTED && region === "setup") region = "started";
				else if (before === COMPLETED && region !== "completed") region = "completed";
				else return undefined;
			} else if (line.startsWith("##[group]") && region === "started") region = "after";
			if (region === "setup") setup.push(line);
			else if (region === "started") hook.push(line);
		}
		const runner = setup.map((line) => /^Runner name: '([^']+)'$/.exec(line)?.[1]).find(Boolean);
		const named =
			[...setup, ...hook].find((line) => BROKEN.test(line)) ?? hook.find((line) => WARNED.test(line.trim()));
		return named
			? { ...(runner ? { runner } : {}), failure: `${job.workflow} / ${job.name}: ${clip(named.trim(), 200)}` }
			: undefined;
	});
	return failures.length > 0 && failures.every(Boolean) ? failures[0] : undefined;
}

/** How long two runner failures on different PRs may be apart to pause the watcher, and how long it pauses. */
export const RUNNER_PAUSE = 30 * 60_000;

/** The watcher's record of runner failures: the last on each runner, and the pause they called, if any. */
interface RunnerHealth {
	seen: Record<string, { number: number; event: string; at: string }>;
	/** The last pause: failures from before it began, still waiting for it to end, never renew it. */
	paused?: { runner: string; since: string; until: string; numbers: number[]; failure: string };
}
const healthPath = (state: string) => join(state, "runner-health.json");
function readHealth(state: string): RunnerHealth {
	const path = healthPath(state);
	return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as RunnerHealth) : { seen: {} };
}

/** Until when the watcher's runner pause lasts, if one is in force at `now`. */
export function pausedUntil(state: string, now: number): string | undefined {
	const until = readHealth(state).paused?.until;
	return until !== undefined && Date.parse(until) > now ? until : undefined;
}

/**
 * Record `removal`'s runner failure, pausing the watcher when the same runner failed a different PR's
 * build within `RUNNER_PAUSE`: one PR's failure alone may be its own, two unrelated PRs' are the runner's.
 * Returns the pause it called, if any.
 */
function noteRunner(state: string, removal: Removal, now: number): RunnerHealth["paused"] {
	const name = removal.runner?.runner;
	if (!name) return undefined;
	const health = readHealth(state);
	// Runner names may be unique per job, as ephemeral runners' are, so only recent ones are kept.
	for (const [runner, seen] of Object.entries(health.seen))
		if (now - Date.parse(seen.at) > RUNNER_PAUSE) delete health.seen[runner];
	const seen = health.seen[name];
	const repeated =
		seen !== undefined &&
		seen.number !== removal.number &&
		seen.event !== removal.event &&
		removal.at > (health.paused?.since ?? "") &&
		Math.abs(Date.parse(removal.at) - Date.parse(seen.at)) <= RUNNER_PAUSE;
	health.seen[name] = { number: removal.number, event: removal.event, at: removal.at };
	if (repeated)
		health.paused = {
			runner: name,
			since: new Date(now).toISOString(),
			until: new Date(now + RUNNER_PAUSE).toISOString(),
			numbers: [seen.number, removal.number],
			failure: removal.runner!.failure,
		};
	save(healthPath(state), health);
	return repeated ? health.paused : undefined;
}

/** The running jobs, by file name. */
function jobs(state: string): Map<string, WatchJob> {
	return new Map(
		readdirSync(state)
			.filter((name) => JOB.test(name))
			.map((name) => [name, JSON.parse(readFileSync(join(state, name), "utf8")) as WatchJob]),
	);
}

/**
 * Start the fixer on the dropped PRs waiting for it, oldest removal first, then collect the jobs that
 * finished. A conflict, or a failed build whose dangling links all go to quests its base finished, is first merged
 * with the quest merge driver, which needs no fixer slot.
 */
export async function advanceFixes(
	repository: string,
	base: { ref: string; sha: string },
	state: string,
	context: FixContext,
	deps: GitHubDependencies,
	queue: QueueMode,
): Promise<string[]> {
	const github = new GitHub(deps);
	// Reset first, so a reset test's flakes this pass count from zero.
	const output = await resetDisables(github, repository, base.ref, state, context, deps);
	pruneBaseParking(state, base.sha);
	// Resume or prune parked PRs before collecting new rounds so a moved base unblocks them first.
	output.push(...(await advanceParked(github, repository, base, state, deps, queue)));
	// Collect first, so a finished job's slot is free, and a clean merge once it is made.
	output.push(...(await collectAll(github, base, state, context, deps, queue)));
	const waiting = readdirSync(state)
		.filter((name) => REMOVAL.test(name))
		.map((name) => JSON.parse(readFileSync(join(state, name), "utf8")) as Removal)
		.filter((removal) => removal.failure && removal.taken === undefined)
		.sort((a, b) => a.at.localeCompare(b.at) || a.number - b.number);
	// Track consecutive unrelated `failed_checks` drops at `base.sha` and confirm suspected base breaks on `base.sha`.
	for (const removal of waiting) {
		const failure = removal.failure!;
		if (failure.reason === "merge_conflict" || removal.runner) continue;
		if (failure.plan.base.sha !== base.sha) continue;
		const dropSig = extractDropSignature(removal.jobs, { path: removal.log });
		const target = noteRecentDrop(state, {
			number: removal.number,
			event: removal.event,
			at: removal.at,
			head: removal.head,
			baseSha: base.sha,
			signature: dropSig,
		});
		if (target && !findBrokenBase(state, base.sha, target)) {
			if (await confirmBaseFailure(github, repository, base.sha, target, deps.warn)) {
				const culprit = await findCulpritRange(
					github,
					context.root,
					repository,
					base.ref,
					base.sha,
					state,
					deps.warn,
				);
				recordBrokenBase(state, {
					baseSha: base.sha,
					signature: target,
					failure: target.label,
					confirmedBy: "base_check",
					culprit,
				});
			}
		}
	}
	let running = [...jobs(state).values()].filter((job) => job.checkout !== "").length;
	// A runner pause takes no dropped PR until it ends, so none goes back to a runner known to be failing.
	for (const removal of waiting) {
		if (pausedUntil(state, deps.now())) break;
		const line = await take(github, repository, base, state, context, deps, removal, running < context.jobs);
		if (line?.startsWith("fixing ")) running++;
		if (line) output.push(line);
	}
	output.push(...(await collectAll(github, base, state, context, deps, queue, true)));
	output.push(...(await advanceDisables(github, repository, state, context, deps, queue)));
	return output;
}

/**
 * Advance every parked PR: drop those whose pick ended, finish interrupted parking comments while `base`
 * stays on the broken SHA, and automatically requeue parked PRs once `base` advances past it.
 */
async function advanceParked(
	github: GitHub,
	repository: string,
	base: { ref: string; sha: string },
	state: string,
	deps: GitHubDependencies,
	queue: QueueMode,
): Promise<string[]> {
	const output: string[] = [];
	const plan = { repository };
	for (const removal of parkedRemovals(state)) {
		const parked = removal.parked!;
		if (parked.baseRef !== base.ref) continue;
		const entry = removal.failure!.plan.queue[0];
		const number = removal.number;
		const marked = { number, enabledAt: entry.enabledAt };
		const clearPark = (taken: string) => {
			const { parked: _, ...rest } = removal;
			save(removalPath(state, number), { ...rest, taken } satisfies Removal);
		};
		const announceResume = async (outcome: LandingReceipt["outcome"]): Promise<string[]> => {
			if (outcome === "merged") {
				clearPark("closed");
				return [`dropped ${number} closed`];
			}
			const how =
				outcome === "armed"
					? `armed auto-merge on this pull request at ${removal.head}, so it joins the back of the merge queue once its required checks pass`
					: `re-enqueued this pull request at ${removal.head}, at the back of the merge queue`;
			await post(
				github,
				plan,
				marked,
				`quest land watch: ${fixerText(parked.baseRef)} advanced past ${parked.baseSha.slice(0, 12)} to ${base.sha.slice(0, 12)}, so ${how}.`,
				`resumed ${parked.marker}`,
				MERGER,
			);
			clearPark("resumed");
			return [`requeued ${number} ${removal.head}`];
		};
		try {
			if (parked.requeued !== undefined) {
				output.push(...(await announceResume(parked.requeued)));
				continue;
			}
			const pull = await readPull(github, entry.id);
			const why =
				pull.state !== "OPEN"
					? "closed"
					: string(pull.baseRefName) !== parked.baseRef
						? "retargeted"
						: string(pull.headRefOid) !== removal.head
							? "pushed"
							: queued(pull, removal.at) && parked.requeuing === undefined
								? "picked"
								: undefined;
			if (why) {
				clearPark(why);
				if (why !== "picked") endPick(state, number, entry.enabledAt);
				output.push(`dropped ${number} ${why}`);
				continue;
			}
			if (isHeld(pull) && !(parked.requeuing !== undefined && queued(pull, removal.at))) {
				clearPark("held");
				endPick(state, number, entry.enabledAt);
				await sayHeld(github, repository, marked, deps.warn);
				output.push(`dropped ${number} held`);
				continue;
			}
			if (base.sha === parked.baseSha) {
				if (!parked.commented) {
					await post(github, plan, marked, parkingComment(repository, parked), parked.marker, MERGER);
					parked.commented = true;
					save(removalPath(state, number), removal);
				}
				continue;
			}
			// Base advanced past `parked.baseSha`: hold only while a runner pause is in force before asking GitHub.
			if (parked.requeuing === undefined && pausedUntil(state, deps.now())) continue;
			const record =
				history(state, number)?.pick === entry.enabledAt
					? history(state, number)!
					: { pick: entry.enabledAt, rounds: [] };
			if (!record.rounds.some((item) => item.after === removal.head))
				saveRound(state, number, record, {
					job: parked.marker,
					outcome: "base",
					before: removal.head,
					after: removal.head,
					failure: parked.failure,
				});
			try {
				if (parked.requeuing === undefined) {
					parked.requeuing = removal.head;
					save(removalPath(state, number), removal);
				}
				parked.requeued = await requeue(github, entry.id, removal.head, parked.baseRef, removal.at, queue, {
					carried: carriedBy(state, number, removal.head),
				});
				save(removalPath(state, number), removal);
				output.push(...(await announceResume(parked.requeued)));
			} catch (failure) {
				if (failure instanceof Held) {
					clearPark("held");
					endPick(state, number, entry.enabledAt);
					await sayHeld(github, repository, marked, deps.warn);
					output.push(`dropped ${number} held`);
				} else if (failure instanceof FixerRefusal) {
					const unreviewed = failure instanceof ReviewRefusal;
					const signaled = failure instanceof SignalRefusal;
					const currentRecord = history(state, number) ?? { pick: entry.enabledAt, rounds: [] };
					if (unreviewed)
						save(historyPath(state, number), { ...currentRecord, paused: removal.head } satisfies History);
					else
						saveRound(state, number, currentRecord, {
							job: `resume-${parked.marker}`,
							outcome: "handback",
							before: removal.head,
							failure: parked.failure,
						});
					const text = `${clip(failure.message, unreviewed ? 1000 : 300, ".")} Recommendation: ${
						unreviewed
							? "run /quest-review on its head before picking it again."
							: "run /quest-iterate before picking it again."
					}`;
					await post(
						github,
						plan,
						marked,
						`${MERGER}: ${fixerText(text, Number.POSITIVE_INFINITY)}`,
						`handback ${parked.marker}`,
						MERGER,
						signaled ? "unanswered_signal" : unreviewed ? "unreviewed" : "failed_checks",
					);
					clearPark("handback");
					output.push(`handback ${number}`);
				} else {
					throw failure;
				}
			}
		} catch (error) {
			parked.failures = (parked.failures ?? 0) + 1;
			if (parked.failures >= COLLECTION_ATTEMPTS) {
				deps.warn(
					`quest land watch: set aside parked ${number} after ${COLLECTION_ATTEMPTS} failed attempts: ${String(error)}`,
				);
				clearPark("set aside");
				output.push(`set aside ${number}`);
			} else {
				save(removalPath(state, number), removal);
				deps.warn(`quest land watch: parked ${number} pending: ${String(error)}`);
			}
		}
	}
	return output;
}

/**
 * Collect every finished job, or with `decided` only those no fixer ran, such as clean merges and runner
 * requeues. One that fails to collect is handed back, or retried on the next pass.
 */
async function collectAll(
	github: GitHub,
	base: { ref: string; sha: string },
	state: string,
	context: FixContext,
	deps: GitHubDependencies,
	queue: QueueMode,
	decided = false,
): Promise<string[]> {
	const output: string[] = [];
	for (const [name, job] of jobs(state)) {
		if (decided && job.checkout !== "") continue;
		const path = join(state, name);
		try {
			output.push(...(await collect(github, base, state, path, job, context, deps, queue)));
		} catch (error) {
			// A round that keeps failing, as when GitHub refuses its handback, is set aside, so it frees its
			// fixer slot for the other dropped PRs. Only the pass's full collection counts, once.
			if (!decided) job.failures = (job.failures ?? 0) + 1;
			if ((job.failures ?? 0) >= COLLECTION_ATTEMPTS) {
				deps.warn(
					`quest land watch: set aside ${job.entry.number} from ${name} after ${COLLECTION_ATTEMPTS} failed collections: ${String(error)}`,
				);
				finish(path, job);
				output.push(`set aside ${job.entry.number}`);
				continue;
			}
			// Once a round has asked GitHub to take its head back, or parked it on a broken base, it never
			// becomes a handback on an error, and the next pass retries it idempotently.
			if (job.requeuing !== undefined || job.parked !== undefined) {
				save(path, job);
				deps.warn(`quest land watch: fixer round ${name} pending: ${String(error)}`);
				continue;
			}
			// Keep the first reason: a GitHub error while handing back a crash must not replace the crash.
			job.handback ??= job.error ?? `fixer collection failed: ${String(error)}`;
			try {
				save(path, job);
				output.push(...(await collect(github, base, state, path, job, context, deps, queue)));
			} catch (failure) {
				deps.warn(`quest land watch: handback pending for ${name}: ${String(failure)}`);
			}
		}
	}
	return output;
}

/**
 * Take a removal waiting for the fixer, if its PR still waits as the queue dropped it, unheld: merge the base of a
 * conflict, or of a failed build's dangling link, with the quest merge driver, or start the fixer when `slot` allows. Returns what it
 * did, if anything.
 */
async function take(
	github: GitHub,
	repository: string,
	current: { ref: string; sha: string },
	state: string,
	context: FixContext,
	deps: GitHubDependencies,
	removal: Removal,
	slot: boolean,
): Promise<string | undefined> {
	const failure = removal.failure!;
	const entry = failure.plan.queue[0];
	const number = removal.number;
	const mark = (taken: string) => save(removalPath(state, number), { ...removal, taken } satisfies Removal);
	const pull = await readPull(github, entry.id);
	// The pick ended while the PR waited: closed, retargeted, a writer's push, or a writer's new enqueue.
	const why =
		pull.state !== "OPEN"
			? "closed"
			: string(pull.baseRefName) !== failure.plan.base.ref
				? "retargeted"
				: string(pull.headRefOid) !== removal.head
					? "pushed"
					: queued(pull, removal.at)
						? "picked"
						: undefined;
	if (why) {
		mark(why);
		return `dropped ${number} ${why}`;
	}
	// A job already started on it, as before a crash that lost this record, takes it.
	const started = [...jobs(state).entries()].find(
		([, job]) => job.entry.number === number && job.dropped === removal.at,
	);
	if (started) {
		mark(`${started[1].merged ? "merged" : "fixer"} ${started[0]}`);
		return undefined;
	}
	if (isHeld(pull)) {
		mark("held");
		endPick(state, number, entry.enabledAt);
		await sayHeld(github, repository, entry, deps.warn);
		return `dropped ${number} held`;
	}
	const conflict = removal.reason === "merge_conflict";
	// A conflict is merged with the current base; a failed build is fixed on the base it was built on.
	const base = conflict ? current : failure.plan.base;
	// A runner that failed before any of the PR's code ran needs no fixer: the PR goes back unchanged.
	if (removal.runner && !conflict) {
		const paused = noteRunner(state, removal, deps.now());
		if (paused) {
			deps.warn(
				`quest land watch: runner ${paused.runner} failed the builds of ${paused.numbers.join(" and ")} before their code ran (${paused.failure}); paused taking dropped pull requests until ${paused.until}`,
			);
			return `paused ${paused.runner} ${paused.until}`;
		}
		if (history(state, number)?.pick !== entry.enabledAt)
			save(historyPath(state, number), { pick: entry.enabledAt, rounds: [] } satisfies History);
		const name = `job-${deps.now().toString(36)}-${number}`;
		save(join(state, `watch-${name}.json`), {
			checkout: "",
			started: deps.now(),
			repository,
			base,
			entry,
			dropped: removal.at,
			reason: "failed_checks",
			log: removal.log,
			failure: removal.runner.failure,
			runs: removal.jobs.map((item) => item.url),
			result: {
				number,
				action: "requeue",
				cause: "environment",
				reason: removal.runner.failure,
				failure: removal.runner.failure,
				agent: MERGER,
			},
		} satisfies WatchJob);
		mark(`runner watch-${name}.json`);
		return `runner ${number}`;
	}
	// A build `quest check` failed on a dangling link may only lack the merge of its base, which drops the links
	// to quests that base finished, as the quest merge driver's merge does, needing no fixer.
	const relink =
		!conflict && removal.unmerged !== base.sha && readFileSync(removal.log, "utf8").includes(`: ${DANGLING}: /`);
	const dropSig = conflict ? undefined : extractDropSignature(removal.jobs, { path: removal.log });
	// A failed build matching a confirmed broken base SHA parks immediately with no fixer spawn or fixer slot.
	if (!conflict && !relink && current.sha === base.sha) {
		const broken = findBrokenBase(state, base.sha, dropSig);
		if (broken) {
			const record =
				history(state, number)?.pick === entry.enabledAt
					? history(state, number)!
					: { pick: entry.enabledAt, rounds: [] };
			const marker = `parked ${removal.event}`;
			saveRound(state, number, record, {
				job: marker,
				outcome: "base",
				before: removal.head,
				after: removal.head,
				failure: broken.failure,
			});
			const parked: ParkedBase = {
				baseSha: base.sha,
				baseRef: base.ref,
				failure: broken.failure,
				attribution: MERGER,
				marker,
				...(broken.culprit ? { culprit: broken.culprit } : {}),
			};
			const saved: Removal = { ...removal, taken: "parked", parked };
			save(removalPath(state, number), saved);
			try {
				await post(github, { repository }, entry, parkingComment(repository, parked), marker, MERGER);
				parked.commented = true;
				save(removalPath(state, number), saved);
			} catch (error) {
				deps.warn(`quest land watch: parking comment on ${number} pending: ${String(error)}`);
			}
			return `parked ${number} ${base.sha}`;
		}
	}
	// Without a fixer slot, only a base merge not yet tried on that base can go ahead.
	const merging = (conflict || relink) && removal.unmerged !== base.sha;
	if (!slot && !merging) return undefined;
	// The round begins its pick's history, unless it continues that pick.
	if (history(state, number)?.pick !== entry.enabledAt)
		save(historyPath(state, number), { pick: entry.enabledAt, rounds: [] } satisfies History);
	const tags = context.tags.map((pattern) => `+refs/tags/${pattern}:refs/tags/${pattern}`);
	// Pruning drops a tag GitHub no longer has, so a check never reads one deleted there.
	await context.read(context.root, [
		"fetch",
		"--quiet",
		"--no-tags",
		"--prune",
		baseRemote({ repository }),
		base.sha,
		removal.head,
		...tags,
	]);
	let log = removal.log;
	const path = join(state, `conflict-${number}-${base.sha.slice(0, 12)}.log`);
	if (merging) {
		const name = `job-${Date.now().toString(36)}-${number}`;
		const merged = mergeBase(context.root, removal.head, base.sha);
		// The failed build's links stay for the fixer unless a clean merge drops one and leaves none dangling.
		if ("head" in merged && (conflict || (merged.pruned.length > 0 && resolves(context.root, merged.tree)))) {
			const job: WatchJob = {
				checkout: "",
				started: deps.now(),
				repository,
				base,
				entry,
				dropped: removal.at,
				reason: conflict ? "merge_conflict" : "failed_checks",
				log: removal.log,
				failure: conflict ? conflictFailure(base.sha) : `dangling links to quests ${base.sha} finished`,
				merged: true,
				result: {
					number,
					action: "fixed",
					head: merged.head,
					reason: conflict
						? `merged ${base.ref} at ${base.sha} with the quest merge driver`
						: `merged ${base.ref} at ${base.sha} with the quest merge driver, dropping links to quests it finished from ${merged.pruned.join(", ")}`,
					agent: MERGER,
				},
			};
			save(join(state, `watch-${name}.json`), job);
			mark(`merged watch-${name}.json`);
			return `merged ${number} ${merged.head}`;
		}
		if (conflict && !("head" in merged))
			writeFileSync(
				path,
				`The merge queue removed ${removal.url} at ${removal.head}: it conflicts with ${base.ref} at ${base.sha}, even with the quest merge driver.\n\n${merged.detail}\n`,
				{ mode: 0o600 },
			);
		// The merge's outcome stands until the base moves: retry it only then.
		removal = { ...removal, unmerged: base.sha };
		save(removalPath(state, number), removal);
	}
	if (conflict && existsSync(path)) log = path;
	if (!slot) return undefined;
	// The fixer runs the head's checks, so a contributor's head is handed back before anything of it runs.
	try {
		await refuseContributor(github, repository, entry, base.ref);
	} catch (error) {
		if (!(error instanceof FixerRefusal)) throw error;
		const name = `watch-job-contributor-${number}-${Date.now().toString(36)}.json`;
		save(join(state, name), {
			checkout: "",
			started: deps.now(),
			repository,
			base,
			entry,
			dropped: removal.at,
			reason: conflict ? "merge_conflict" : "failed_checks",
			log,
			failure: conflict ? conflictFailure(base.sha) : jobFailure(removal),
			handback: error.message,
			...(error instanceof ReviewRefusal && { unreviewed: true }),
		} satisfies WatchJob);
		mark(`fixer ${name}`);
		return `refused ${number} contributor`;
	}
	// The fixer reads the PR's own checks on the dropped head after the queue's log, as a signal only.
	const input = join(state, `fixer-input-${number}-${deps.now().toString(36)}.log`);
	writeFileSync(
		input,
		`${readFileSync(log, "utf8").trimEnd()}\n\n${await checksSection(github, repository, entry.id, removal.head)}`,
		{ mode: 0o600 },
	);
	log = input;

	const branches = await fixerBranches(context, repository, base.ref);
	if (branches.length)
		await context.read(context.root, [
			"fetch",
			"--quiet",
			"--no-tags",
			baseRemote({ repository }),
			...branches.map((branch) => branch.sha),
		]);

	const checkout = mkdtempSync(join(state, "fix-"));
	try {
		const packs = prepare(
			context.root,
			checkout,
			[
				`${removal.head}:refs/heads/batch`,
				`${removal.head}:refs/heads/pr-${number}`,
				...tags,
				...branches.map((branch) => `${branch.sha}:refs/remotes/origin/${branch.name}`),
			],
			// Start at the base: the agent loads its instructions and tooling only from code already landed.
			base,
		);
		if (!conflict) writeKnownFlaky(state, checkout, context.root, base.sha);
		const job: WatchJob = {
			checkout,
			started: deps.now(),
			daemon: identity(process.pid),
			packs,
			repository,
			base,
			entry,
			dropped: removal.at,
			reason: conflict ? "merge_conflict" : "failed_checks",
			log,
			failure: conflict ? conflictFailure(base.sha) : jobFailure(removal),
			...(conflict ? {} : { runs: removal.jobs.map((item) => item.url) }),
			...(dropSig ? { dropSignature: dropSig } : {}),
		};
		const name = `job-${basename(checkout)}`;
		await launch(
			join(state, `watch-${name}.json`),
			job,
			"the fixer wrapper",
			[context.fixer, log, String(number)],
			{
				env: { [EFFORT_VARIABLE]: context.effort },
			},
		);
		mark(`fixer watch-${name}.json`);
		return `fixing ${number}`;
	} catch (error) {
		rmSync(checkout, { recursive: true, force: true });
		throw error;
	}
}

/** Whether every quest link in `tree` resolves, as `quest check` reads it. */
function resolves(root: string, tree: string): boolean {
	let read: ReturnType<typeof committedSources>;
	try {
		read = committedSources(root, tree, null);
	} catch {
		return false;
	}
	const docs = read.sources.map((source) => parse(source.path, source.text));
	return !check(docs, read.exists).some((finding) => finding.message.startsWith(`${DANGLING}:`));
}

/**
 * GitHub's branches that a `--fixer-branch` pattern matches, other than the base, which the round pins itself.
 * Matched here rather than by a fetch refspec, so a pattern naming a branch GitHub no longer has matches nothing.
 */
async function fixerBranches(
	context: FixContext,
	repository: string,
	base: string,
): Promise<{ name: string; sha: string }[]> {
	if (!context.branches.length) return [];
	const glob = (pattern: string) =>
		pattern
			.split("*")
			.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
			.join(".*");
	const match = new RegExp(`^(?:${context.branches.map(glob).join("|")})$`);
	const listed = await context.read(context.root, ["ls-remote", "--heads", baseRemote({ repository })]);
	return listed
		.split("\n")
		.map((line) => /^([0-9a-f]{40}|[0-9a-f]{64})\trefs\/heads\/(.+)$/.exec(line))
		.filter((found) => found !== null && found[2] !== base && match.test(found[2]))
		.map((found) => ({ name: found![2], sha: found![1] }));
}

/** End a job: its checkout and its records go, and its output log and the wrapper's error stay for diagnosis on the host. */
function finish(path: string, job: WatchJob): void {
	if (job.checkout) rmSync(job.checkout, { recursive: true, force: true });
	rmSync(`${path}.exit`, { force: true });
	rmSync(path);
}

/**
 * Collect a finished round: record it in its pick's history, and either put the PR back in the queue,
 * at a fixed head or unchanged, or hand it back, as a stop rule, the fixer, or a refusal says. A
 * round whose pick ended while it ran, or whose PR another session holds, is dropped, and the PR says
 * so. Returns what it did.
 */
async function collect(
	github: GitHub,
	currentBase: { ref: string; sha: string },
	state: string,
	path: string,
	job: WatchJob,
	context: FixContext,
	deps: GitHubDependencies,
	queue: QueueMode,
): Promise<string[]> {
	const { entry } = job;
	const number = entry.number;
	if (
		!job.result &&
		!job.error &&
		!job.handback &&
		!settle(path, job, deps, context.timeout, () => {
			job.result = parseFixResult(readFixResult(job.checkout), [number], knownFlaky(job.checkout))[0];
		})
	)
		return [];
	const name = basename(path);
	const result = job.result;
	const head = result?.action === "fixed" ? result.head : entry.head;
	const attribution = author(result);
	const plan = { repository: job.repository };
	const marked = { number, enabledAt: entry.enabledAt };
	// The fixer's own note goes first, so the watcher's outcome comment follows it.
	const note = async () => {
		if (result?.comment)
			await post(
				github,
				plan,
				marked,
				`${attribution} land fixer note:\n\n${fixerMarkdown(result.comment)}`,
				`note ${name}`,
				attribution,
			);
	};
	// Say how the round went back to the queue, once GitHub took it.
	const announce = async (requeued: LandingReceipt["outcome"], result: FixResult): Promise<string[]> => {
		await note();
		if (requeued === "merged") {
			finish(path, job);
			return [`dropped ${number} closed`];
		}
		const what = job.merged
			? `with ${job.base.ref} at ${job.base.sha} merged in by the quest merge driver`
			: result.action === "fixed"
				? `with the land fixer's fix (${fixerText(attribution)}): ${fixerText(result.reason)}`
				: result.agent === MERGER
					? `unchanged, since its runner failed before any of its code ran: ${fixerText(result.failure ?? "")}`
					: `unchanged, since the land fixer ${JUDGED[("cause" in result && result.cause) || "flaky"]}: ${fixerText(result.failure ?? ("reason" in result ? result.reason : ""))}`;
		const carried =
			job.regenerated === undefined
				? ""
				: `; ${head} replays ${REGENERATIONS} on ${job.regenerated} byte for byte, so that commit's quest review covers it`;
		const how =
			requeued === "armed"
				? `armed auto-merge on this pull request at ${head}, so it joins the back of the merge queue once its required checks pass`
				: `re-enqueued this pull request at ${head}, at the back of the merge queue`;
		await post(github, plan, marked, `quest land watch: ${how}, ${what}${carried}.`, `requeued ${name}`, MERGER);
		finish(path, job);
		return [`requeued ${number} ${head}`];
	};
	if (job.requeued && result) return announce(job.requeued, result);
	if (job.parked !== undefined) {
		const parked = readRemoval(state, number)?.parked;
		await note();
		if (parked && !parked.commented) {
			await post(github, plan, marked, parkingComment(job.repository, parked), parked.marker, MERGER);
			const existing = readRemoval(state, number);
			if (existing?.parked) {
				existing.parked.commented = true;
				save(removalPath(state, number), existing);
			}
		}
		finish(path, job);
		return [`parked ${number} ${job.parked}`];
	}
	const pull = await readPull(github, entry.id);
	const current = string(pull.headRefOid);
	const record = history(state, number);

	if (pull.state !== "OPEN") {
		finish(path, job);
		return [`dropped ${number} closed`];
	}
	// The queue dropped the PR again since. A round that already asked GitHub to re-enqueue its head is
	// done, as before a restart: that removal is handled on its own, never undone by enqueuing it again.
	const latest = readRemoval(state, number);
	const newer = latest !== undefined && latest.at > job.dropped;
	if (newer && job.requeuing !== undefined) {
		finish(path, job);
		return [`requeued ${number} ${job.requeuing}`];
	}
	// The pick ended while the round ran: a writer's push, a writer's new enqueue, or the queue dropping a
	// newer enqueue of it. Its result is not applied; a head or request this round made is still its own.
	const ours = job.published !== undefined && current === job.published;
	const retargeted = string(pull.baseRefName) !== job.base.ref;
	const ended = retargeted
		? `it was retargeted to ${fixerText(string(pull.baseRefName))} while the fixer ran, so it no longer lands on ${fixerText(job.base.ref)}`
		: current !== entry.head && !ours
			? `its head moved to ${current} while the fixer ran, and a push by anyone but the land fixer ends the pick`
			: record?.pick !== entry.enabledAt || newer
				? "the pick it was fixing ended: the pull request was enqueued, or removed, again while the fixer ran"
				: queued(pull, job.dropped) && !ours && job.requeuing === undefined
					? "a maintainer enqueued it again while the fixer ran, and that pick stands"
					: undefined;
	// Leave a held PR to its session: the pick and the round end first, and the hold's comment replaces
	// the fixer's note.
	const leave = async (): Promise<string[]> => {
		endPick(state, number, entry.enabledAt);
		finish(path, job);
		await sayHeld(github, job.repository, marked, deps.warn);
		return [`dropped ${number} held`];
	};
	// A head this round already asked GitHub to queue, and GitHub took, stays: the hold came after it.
	if (isHeld(pull) && !(job.requeuing !== undefined && queued(pull, job.dropped))) return leave();
	if (ended) {
		await note();
		await post(
			github,
			plan,
			marked,
			`quest land watch: the land fixer's result for ${entry.head} was not applied: ${ended}.`,
			`ended ${name}`,
			MERGER,
		);
		finish(path, job);
		return [`dropped ${number} ended`];
	}
	// A runner pause holds a round that would go back to the queue, so none lands on a runner known to be
	// failing; a later pass collects it once the pause ends. One that already asked GitHub to re-enqueue finishes.
	if (
		!job.handback &&
		!job.error &&
		result !== undefined &&
		result.action !== "handback" &&
		job.requeuing === undefined &&
		pausedUntil(state, deps.now())
	)
		return [];

	let handback = job.handback ?? job.error;
	let round: Round | undefined;
	let baseOutcome = false;
	const said: string[] = [];
	const conflict = job.reason === "merge_conflict";
	const failure = conflict || !result ? job.failure : (result.failure ?? job.failure);
	if (!handback && result) {
		// Requeued unchanged, a failed build fails for the cause the fixer named; one it named no cause
		// outside the PR for, like a conflict that still conflicts, gets no new commit and goes back.
		const outcome: Outcome = job.merged
			? "merged"
			: result.action === "fixed"
				? "fixed"
				: result.action === "requeue"
					? conflict
						? "unchanged"
						: (result.cause ?? "unchanged")
					: "handback";
		baseOutcome = outcome === "base";
		// Only a flaky verdict counts for its test across every PR, whatever becomes of this pick.
		if (outcome === "flaky" && result.action === "requeue")
			said.push(
				...recordFlaky(context.root, state, {
					job: name,
					number,
					dropped: job.dropped,
					jobs: job.runs ?? [],
					base: job.base,
					checkout: job.checkout,
					packs: job.packs,
					failure,
					result,
					attribution,
				}),
			);
		const rule = stopRule(
			record!.rounds.filter((item) => item.job !== name),
			{ outcome, failure },
		);
		if (rule) handback = stopReason(rule, { outcome, failure });
		round = rule
			? { job: name, outcome: "handback", before: entry.head, failure, rule }
			: { job: name, outcome, before: entry.head, failure, ...(outcome === "handback" ? {} : { after: head }) };
		saveRound(state, number, record!, round);
	}

	// A `cause: "base"` verdict while the base has not advanced parks the PR and suppresses duplicate fixers.
	if (!handback && baseOutcome && result && result.action === "requeue" && currentBase.sha === job.base.sha) {
		const culprit = await findCulpritRange(
			github,
			context.root,
			job.repository,
			job.base.ref,
			job.base.sha,
			state,
			deps.warn,
		);
		if (hasComparableEvidence(job.dropSignature))
			recordBrokenBase(state, {
				baseSha: job.base.sha,
				signature: job.dropSignature,
				failure,
				confirmedBy: "fixer",
				culprit,
			});
		const marker = `parked ${name}`;
		const parked: ParkedBase = {
			baseSha: job.base.sha,
			baseRef: job.base.ref,
			failure,
			attribution,
			marker,
			...(culprit ? { culprit } : {}),
		};
		const existing = readRemoval(state, number);
		const recordRemoval: Removal = existing
			? { ...existing, taken: "parked", parked }
			: {
					event: `fixer ${name}`,
					at: job.dropped,
					number,
					url: entry.url,
					reason: job.reason,
					actor: MERGER,
					head: entry.head,
					current: entry.head,
					pick: { by: "", at: entry.enabledAt },
					verdict: "fix",
					jobs: [],
					log: job.log,
					failure: {
						plan: { repository: job.repository, base: job.base, queue: [entry], eject: [] },
						reason: job.reason,
					},
					taken: "parked",
					parked,
				};
		save(removalPath(state, number), recordRemoval);
		job.parked = job.base.sha;
		save(path, job);
		await note();
		await post(github, plan, marked, parkingComment(job.repository, parked), marker, MERGER);
		recordRemoval.parked!.commented = true;
		save(removalPath(state, number), recordRemoval);
		finish(path, job);
		return [...said, `parked ${number} ${job.base.sha}`];
	}

	if (!handback && result && result.action !== "handback") {
		try {
			if (result.action === "fixed") {
				if (job.published === undefined) {
					if (job.merged) {
						if (entry.repository !== job.repository && !entry.maintainerCanModify)
							throw new FixerRefusal("fork does not allow maintainer edits");
					} else
						await importFix(context.root, state, job, entry, job.checkout, job.packs, head, context.read);
					job.published = head;
					save(path, job);
				}
				// Validating the fix takes a while, and a session may have taken the PR since. A head already
				// pushed needs no push, and `requeue` checks the hold before any enqueue.
				if (!ours && isHeld(await readPull(github, entry.id))) throw new Held();
				// The launch-time check may be stale by now, such as a takeover comment since deleted, and a restart
				// resumes here with the push still owed, so any push of a model's fix is checked just before.
				if (!job.merged && current !== head)
					await refuseContributor(github, job.repository, entry, job.base.ref);
				await publishHead(github, context.root, job, entry, entry.head, current, head, context.token, {
					reason: result.reason,
					attribution,
				});
			}
			if (job.requeuing === undefined) {
				job.requeuing = head;
				save(path, job);
			}
			// Replayed only when the gate refuses the head, so an ordinary requeue checks nothing out; a head an earlier
			// round regenerated is replayed again, since no status records it.
			delete job.regenerated;
			job.requeued = await requeue(github, entry.id, head, job.base.ref, job.dropped, queue, {
				carried: carriedBy(state, number, head),
				regenerate: () => regeneratedFrom(context.root, head),
				covered: (parent) => {
					job.regenerated = parent;
					save(path, job);
				},
			});
			save(path, job);
		} catch (failure) {
			if (failure instanceof Held) return [...said, ...(await leave())];
			if (!(failure instanceof FixerRefusal)) throw failure;
			handback = failure.message;
			if (failure instanceof SignalRefusal) job.signaled = true;
			if (failure instanceof ReviewRefusal) job.unreviewed = true;
		}
	}

	if (job.requeued && result) return [...said, ...(await announce(job.requeued, result))];
	// Anything else is a handback.
	await note();
	// A retry of the handback's comment keeps the round, and the stop rule, its first attempt saved.
	round ??= history(state, number)?.rounds.find((item) => item.job === name);
	// Every handback ends the pick with a round of its own, a crash's or a timeout's too, so the App's
	// next enqueue of a head this pick put back starts a new pick. One that only waits for a review of
	// the head the round put back pauses the pick instead, keeping its rounds for the stop rules.
	// `unreviewed` is saved with the handback, so a retry of its comment pauses rather than ends the pick too.
	if (job.unreviewed) {
		save(historyPath(state, number), { ...history(state, number)!, paused: head } satisfies History);
	} else if (round?.outcome !== "handback") {
		saveRound(state, number, history(state, number)!, {
			...(round ?? { job: name, before: entry.head, failure }),
			outcome: "handback",
		});
	}
	if (handback) {
		job.handback = handback;
		save(path, job);
	}
	const text = handback
		? // An unreviewed head's handback names each status the gate rejected and why, which takes more room.
			`${clip(handback, job.unreviewed ? 1000 : 300, ".")} Recommendation: ${
				// A wrapper that names its own failure fails every pick until repaired, whatever the PR needs.
				// "Repair", since `fixerText` breaks up "fix" as a closing keyword.
				handback === job.error && job.wrapperError
					? "repair the land fixer's wrapper on the watcher's host, then pick it again."
					: job.unreviewed
						? "run /quest-review on its head before picking it again."
						: round?.rule === "environment"
							? "check the runner's health, such as its free disk and writable caches, then pick it again."
							: "run /quest-iterate before picking it again."
			}`
		: result?.action === "handback"
			? `${clip(result.diagnosis, 200, ".")} Recommendation: ${clip(result.recommendation, 200)}`
			: "missing result; run /quest-iterate";
	const log = handbackLog(job.log, !handback && result?.action === "handback" ? result.log : undefined);
	// The marker `quest status` reads for why the PR stopped landing.
	await post(
		github,
		plan,
		marked,
		// A failed fixer's own output names its failure, so it comes before the queue's log, which gets the room left.
		`${attribution === MERGER ? MERGER : `${attribution} land fixer`}: ${fixerText(text, Number.POSITIVE_INFINITY)}${job.output !== undefined ? outputSection(job.output) : ""}`,
		`handback ${name}`,
		attribution,
		job.signaled ? "unanswered_signal" : job.unreviewed ? "unreviewed" : job.reason,
		(room) => {
			const section = log ? `\n\nThe failure log ends with:\n\n<pre>${excerpt(redactTokens(log))}</pre>` : "";
			return section.length <= room ? section : "";
		},
	);
	finish(path, job);
	return [...said, `handback ${number}`];
}

/**
 * Put `head` back in `base`'s queue, at the back: GitHub's merge queue, or the watcher's own, by arming
 * auto-merge pinned to it. A PR queued or armed at it since the queue dropped it, at `dropped`, needs
 * no enqueue: a restart finds its own request, and a workflow may pick the fixer's push first. A
 * refusal, or a PR retargeted from `base`, hands the PR back; a hold leaves it to the session that holds it. A signal
 * on `head` or on the `carried` pick it replaces, or a high head no `quest review` status covers, queued or not, takes
 * it out of the queue and hands it back, unless `regenerate` replays the head deterministically on its only parent,
 * whose review then covers it.
 */
async function requeue(
	github: GitHub,
	id: string,
	head: string,
	base: string,
	dropped: string,
	queue: QueueMode,
	{
		carried,
		regenerate,
		covered,
	}: {
		carried?: Carried;
		regenerate?: () => ReturnType<typeof regeneratedFrom>;
		/** Called with the replayed parent once its review covers the head. */
		covered?: (parent: string) => void;
	} = {},
): Promise<LandingReceipt["outcome"]> {
	const how = (pull: ObjectValue) => (pull.mergeQueueEntry != null ? "queued" : "armed");
	let pull = await readPull(github, id);
	if (string(pull.baseRefName) !== base) throw new FixerRefusal(`retargeted from ${base} before it was re-enqueued`);
	if (string(pull.headRefOid) !== head) throw new FixerRefusal("head moved before it was re-enqueued");
	if (pull.state === "MERGED") return "merged";
	if (!queued(pull, dropped) && isHeld(pull)) throw new Held();
	// A finding or decision that arrived while the fixer ran holds the head as it would a writer's pick, even one a
	// workflow already queued. The fixer's own commit, which read neither, answers none on the pick it replaces.
	const [owner, repo] = string(object(pull.repository).nameWithOwner).split("/");
	const number = Number(pull.number);
	const held = (
		await readSignals(github, { owner: owner!, repo: repo! }, [number], carried && new Map([[number, carried]]))
	).get(number)!;
	if (held.head !== head) throw new FixerRefusal("head moved before it was re-enqueued");
	const pr = { owner: owner!, repo: repo!, number, base };
	let unreviewed = held.signals.length > 0 ? null : await unreviewedHigh(github, pr, head);
	if (unreviewed !== null && regenerate !== undefined) {
		const replayed = regenerate();
		if (!("parent" in replayed)) unreviewed = `${unreviewed}; ${replayed.not}`;
		else {
			unreviewed = await unreviewedHigh(github, pr, head, replayed.parent);
			if (unreviewed === null) covered?.(replayed.parent);
		}
	}
	// A contributor's new head, as the fixer's repair or the watcher's base merge makes it, goes back for a security pass
	// of it before the queue builds it.
	const clearance =
		held.signals.length > 0 || unreviewed !== null ? null : await contributorClearance(github, pr, head);
	const uncleared = clearance === null || clearance.trusted ? null : clearance.uncleared;
	if (held.signals.length > 0 || unreviewed !== null || uncleared !== null) {
		// A workflow may have queued the head while the checks above ran, so act on the PR as it is now.
		pull = await readPull(github, id);
		if (string(pull.headRefOid) !== head) throw new FixerRefusal("head moved before it was re-enqueued");
		// A pick on another base since is a maintainer's, judged by that base's rules, so leave it.
		if (pull.state !== "OPEN" || string(pull.baseRefName) !== base)
			throw new FixerRefusal(`retargeted from ${base}, or closed, before it was re-enqueued`);
		if (pull.mergeQueueEntry != null) {
			await github.graphql("mutation($id: ID!) { dequeuePullRequest(input: { id: $id }) { clientMutationId } }", {
				id,
			});
			// Dequeuing can disarm auto-merge too, and GitHub refuses to disable a request that is gone.
			pull = await readPull(github, id);
		}
		if (string(pull.headRefOid) === head && queued(pull, dropped) && pull.autoMergeRequest != null)
			await github.graphql(
				"mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }",
				{ id },
			);
		if (unreviewed !== null) throw new ReviewRefusal(`its head ${unreviewed}`);
		if (uncleared !== null) throw new ReviewRefusal(`its head ${uncleared}`);
		throw new SignalRefusal(`its head is held by ${describe(held.signals)}`);
	}
	if (!queued(pull, dropped)) {
		try {
			if (queue.kind === "own") return (await enqueue(github, id, head, queue.method)).outcome;
			return (
				await queueHead(github, {
					id,
					head,
					mergeState: string(pull.mergeStateStatus),
					unapproved: lacksApproval(pull.reviewDecision),
					method: "merge",
				})
			).outcome;
		} catch (error) {
			if (error instanceof Refusal) throw new FixerRefusal(error.message);
			if (!(error instanceof GitHubGraphQLError) || error.types.some((type) => UNREFUSED.includes(type ?? "")))
				throw error;
			pull = await readPull(github, id);
			if (string(pull.headRefOid) === head) {
				if (pull.state === "MERGED") return "merged";
				if (queued(pull, dropped)) return how(pull);
			}
			throw new FixerRefusal(`GitHub refused to re-enqueue ${head}: ${error.message}`);
		}
	}
	return how(pull);
}

/**
 * Forget each disabled test of the watched base whose disable cycle ended, so a later flake counts from zero and can
 * disable it again: its PR is no longer open and either its follow-up quest landed and a fix since deleted it, or it
 * closed unmerged. Both read the base's live tip, since the own queue lands a disable by closing its PR mid-pass. A
 * disable still open or queued is kept, so no second one opens. A failed read leaves the record for the next pass.
 */
async function resetDisables(
	github: GitHub,
	repository: string,
	ref: string,
	state: string,
	context: FixContext,
	deps: GitHubDependencies,
): Promise<string[]> {
	const tests = readFlaky(state);
	const advanced = tests.filter((test) => test.disable?.done !== undefined && test.disable.base.ref === ref);
	if (advanced.length === 0) return [];
	const remote = baseRemote({ repository });
	const fetched = async (sha: string) => {
		if (tryGit(context.root, ["cat-file", "-e", `${sha}^{commit}`]).status !== 0)
			await context.read(context.root, ["fetch", "--quiet", "--no-tags", remote, sha]);
	};
	let base: string;
	try {
		const tip = await remoteHead(context.root, remote, `refs/heads/${ref}`, context.read);
		if (tip === null) throw new Error(`${repository} has no branch ${ref}`);
		await fetched(tip);
		base = tip;
	} catch (error) {
		deps.warn(`quest land watch: disable resets pending: ${String(error)}`);
		return [];
	}
	const output: string[] = [];
	const ended = new Set<FlakyTest>();
	for (const test of advanced) {
		const disable = test.disable!;
		try {
			await fetched(disable.base.sha);
			const stage = disableStage(context.root, base, disable);
			if (stage === "landed" || disable.id === undefined) continue;
			const pull = (await readPull(github, disable.id)).state;
			const why =
				pull === "OPEN"
					? undefined
					: stage === "fixed"
						? `${disable.quest} left ${ref}`
						: pull === "CLOSED"
							? `${disable.number} closed unmerged`
							: undefined;
			if (why === undefined) continue;
			output.push(`reset ${questName(disable.quest)}: ${why}`);
			ended.add(test);
		} catch (error) {
			deps.warn(`quest land watch: reset of ${disable.quest} pending: ${String(error)}`);
		}
	}
	if (ended.size)
		saveFlaky(
			state,
			tests.filter((test) => !ended.has(test)),
		);
	return output;
}

/**
 * Open each validated disable as a PR of its own and enqueue it like any other, with no maintainer's
 * pick: its Review records the fixer's change. A disable that fails to advance is retried on the next
 * pass; one GitHub refuses, or another session holds, is left for a maintainer.
 */
async function advanceDisables(
	github: GitHub,
	repository: string,
	state: string,
	context: FixContext,
	deps: GitHubDependencies,
	queue: QueueMode,
): Promise<string[]> {
	const output: string[] = [];
	const tests = readFlaky(state);
	for (const test of tests) {
		if (!test.disable || test.disable.done !== undefined) continue;
		try {
			output.push(
				await openDisable(
					github,
					repository,
					context,
					test,
					test.disable,
					() => saveFlaky(state, tests),
					deps.warn,
					queue,
				),
			);
		} catch (error) {
			deps.warn(`quest land watch: disable of ${test.disable.quest} pending: ${String(error)}`);
		}
	}
	return output;
}

/** A failing job's link, for a disable's PR body; only GitHub's own URLs. */
const jobLinks = (jobs: string[]) =>
	jobs
		.filter((url) => /^https:\/\/github\.com\/[\w./-]+$/.test(url))
		.map((url, index) => `[job ${index + 1}](${url})`)
		.join(", ") || "no failing job found";

/**
 * Push `disable` to its own `quest-land/flaky-<sha>` branch, open it on the base it was committed on,
 * and put it in the merge queue, recording each step with `record`, so a restart repeats none.
 * Returns what it did.
 */
async function openDisable(
	github: GitHub,
	repository: string,
	context: FixContext,
	test: FlakyTest,
	disable: Disable,
	record: () => void,
	warn: (text: string) => void,
	queue: QueueMode,
): Promise<string> {
	const name = questName(disable.quest);
	if (disable.id === undefined) {
		const branch = `quest-land/flaky-${disable.head.slice(0, 12)}`;
		const ref = `refs/heads/${branch}`;
		const remote = `https://github.com/${repository}.git`;
		// A retry after a restart finds its own push already there.
		if ((await remoteHead(context.root, remote, ref, context.read)) !== disable.head) {
			const pushed = await push(github, context.root, {
				remote,
				from: disable.base.sha,
				to: disable.head,
				ref,
				lease: "",
				token: context.token,
			});
			// Retried on the next pass: a push fails as often for an outage as for a rule.
			if (pushed.status !== 0) throw new Error(`push failed: ${pushed.stderr.trim()}`);
		}
		const head = `${repository.split("/")[0]}:${branch}`;
		const [open] = await github.all(`/repos/${repository}/pulls?head=${encodeURIComponent(head)}&state=open`);
		const seen = test.verdicts
			.slice(-RECENT)
			.map((verdict) => `#${verdict.number} (${jobLinks(verdict.jobs)})`)
			.join(", ");
		const reason = `skip the flaky ${test.failure}, and add ${disable.quest} to fix or delete it`;
		const pull =
			open ??
			object(
				await (
					await github.request(`/repos/${repository}/pulls`, {
						body: {
							title: `quest land: disable the flaky test ${name}`,
							head,
							base: disable.base.ref,
							body: `The land fixer judged ${fixerText(test.failure)} flaky ${test.verdicts.length} times, most recently in the \`merge_group\` builds of ${seen}. This pull request skips it and adds its follow-up quest, \`${disable.quest}\`, to fix or delete it. quest land watch enqueues it like any other pull request, and fixes it if the queue drops it.${review("", disable.head, reason, disable.attribution)}\n\n(written by ${disable.attribution})`,
						},
					})
				).json(),
			);
		disable.number = Number(pull.number);
		disable.id = string(pull.node_id);
		record();
	}
	const entry = { number: disable.number!, enabledAt: disable.head };
	try {
		disable.done = await requeue(github, disable.id, disable.head, disable.base.ref, "", queue);
	} catch (error) {
		if (error instanceof Held) {
			// Left for a maintainer, as a refused one is, once recorded.
			disable.done = "held";
			record();
			await sayHeld(github, repository, entry, warn);
			return `disable held ${name} ${disable.number}`;
		}
		if (!(error instanceof FixerRefusal)) throw error;
		await post(
			github,
			{ repository },
			entry,
			`quest land watch: ${fixerText(error.message)}, so this pull request waits for a maintainer to enqueue it.`,
			"refused",
			MERGER,
		);
		disable.done = error.message;
		record();
		return `disable refused ${name}: ${error.message}`;
	}
	record();
	return `disabled ${name} ${disable.number}`;
}
