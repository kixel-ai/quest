// Recover a dropped pick only from deterministic evidence. Persist the chosen head before a leased push.
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { UNREFUSED } from "@kixel-ai/quest-cli/pr/hold";
import { contains, enqueue, type RemoteRead } from "@kixel-ai/quest-cli/pr/land";
import { PREEXISTING, treeCheck } from "@kixel-ai/quest-cli/pr/landed";
import { type LandingReceipt, Refusal } from "@kixel-ai/quest-core/forge";
import { PROMOTION } from "@kixel-ai/quest-core/manifest";
import { evaluatePr } from "@kixel-ai/quest-core/pr-policy";
import { DANGLING, UNSIZED } from "@kixel-ai/quest-core/rules";
import {
	GitHub,
	type GitHubDependencies,
	GitHubGraphQLError,
	type ObjectValue,
	object,
	string,
	WRITE,
} from "@kixel-ai/quest-github/client";
import type { Reason } from "@kixel-ai/quest-github/land";
import { lacksApproval, queueHead } from "@kixel-ai/quest-github/merge";
import { contributorClearance, unreviewedProtected } from "@kixel-ai/quest-github/review-trust";
import { describe, landUnreviewed, readSignals, tookOver } from "@kixel-ai/quest-github/signals";
import { baseRemote, described, type Entry, isHeld, type LandMethod, mergeBase, readPull } from "./land";
import { IDLE_DELAY, interrupted, save, transient } from "./land-daemon";
import type { Dependabot } from "./land-dependabot";
import { headGates, unpicked } from "./land-gates";
import { GenerateRefusal, generatedBy, generation, regenerate } from "./land-generated";
import { type PushToken, pinBase, tryGit } from "./land-git";
import { push, remoteHead } from "./land-head";
import { outputBlock } from "./land-output";
import {
	COLLECTION_ATTEMPTS,
	carriedBy,
	Handback,
	jobsSection,
	post,
	publishHead,
	quoted,
	saveCarry,
} from "./land-publish";
import { queueKernelInitial, queueKernelStep } from "./land-queue-kernel";
import { regeneratedFrom } from "./land-regenerate";
import type { Removal } from "./land-watch";
import { runnerShutdown } from "./land-watch-flaky";
import { type LandingFiling, readLanding, saveLanding, scanLanding } from "./land-watch-landing";
import { type Filing, type RedFiling, readRed, saveRed, scanRed, suiteName } from "./land-watch-red";

class ReviewRefusal extends Handback {}
class SignalRefusal extends Handback {}
/** Its author, or a person's pick, must settle `reason` first. */
class PickRefusal extends Handback {
	constructor(
		readonly reason: Reason,
		message: string,
	) {
		super(message);
	}
}
/** A hold ends the pick: it is said, but asks the author for nothing. */
class HeldRefusal extends Handback {}

interface Running {
	number: number;
	event: string;
	done: Promise<void>;
	result?: { repair: Repair } | { error: unknown };
}

export interface Recovery {
	root: string;
	read: RemoteRead;
	token: PushToken;
	generator?: string;
	/** One host sandbox per watcher. Only a later pass can publish its result. */
	running?: Running;
	/** Requests landing for Dependabot's PRs on each full pass, when the base opts in. */
	dependabot?: Pick<Dependabot, "pass">;
	/** Aborted once the daemon is stopping, which ends `running` without a result. */
	stop?: AbortSignal;
}

export interface Repair {
	head: string;
	kind: "merge" | "generate" | "retry";
	reason: string;
}

interface History {
	pick: string;
	heads: string[];
	retried: boolean;
	paused?: string;
}
const historyPath = (state: string, number: number) => join(state, `retry-${number}.json`);

/** How long two PRs' runner faults on one runner pause recovery, so no dropped PR goes back to a failing runner. */
const RUNNER_PAUSE = 30 * 60_000;

/** The last runner fault on each runner, and the pause they called, if any. */
interface RunnerHealth {
	seen: Record<string, { number: number; event: string; at: string }>;
	/** Faults from before the last pause began never renew it. */
	paused?: { runner: string; since: string; until: string; numbers: number[]; failure: string };
}
const healthPath = (state: string) => join(state, "runner-health.json");
function readHealth(state: string): RunnerHealth {
	const path = healthPath(state);
	return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as RunnerHealth) : { seen: {} };
}

/** Until when the runner pause lasts, if one is in force at `now`. */
function pausedUntil(state: string, now: number): string | undefined {
	const until = readHealth(state).paused?.until;
	return until !== undefined && Date.parse(until) > now ? until : undefined;
}

/**
 * Record `removal`'s runner fault, pausing when the same runner failed a different PR within `RUNNER_PAUSE`: one PR's
 * fault may be its own, two unrelated PRs' are the runner's. Returns the pause it called, if any.
 */
function noteRunner(state: string, removal: Removal, now: number): RunnerHealth["paused"] {
	const name = removal.runner?.runner;
	if (!name) return undefined;
	const health = readHealth(state);
	// Ephemeral runners' names are unique per job, so only recent ones are kept. The
	// same pure transition also powers the queue model's runner-pause checks.
	const at = now / 60_000;
	const previousPause = health.paused === undefined ? null : Date.parse(health.paused.until) / 60_000;
	const seenEntries = Object.entries(health.seen).filter(([, seen]) => now - Date.parse(seen.at) <= RUNNER_PAUSE);
	const seen = Object.fromEntries(seenEntries);
	const faults = seenEntries.map(([runner, fault]) => ({
		runner,
		number: fault.number,
		event: fault.event,
		at: Date.parse(fault.at) / 60_000,
	}));
	const prior = faults.find(
		(fault) =>
			fault.runner === name &&
			fault.number !== removal.number &&
			fault.event !== removal.event &&
			Math.abs(Date.parse(removal.at) / 60_000 - fault.at) <= RUNNER_PAUSE / 60_000 &&
			(previousPause === null || Date.parse(removal.at) / 60_000 > previousPause - RUNNER_PAUSE / 60_000),
	);
	const numbers = [...new Set([...faults.map((fault) => fault.number), removal.number])];
	const kernel = queueKernelStep(
		{
			...queueKernelInitial(numbers.map((number) => ({ number, gate: "pass" as const }))),
			phase: "building",
			active: [removal.number],
			faults,
			pausedUntil: previousPause,
		},
		{
			type: "runner_fault",
			runner: name,
			number: removal.number,
			at,
			event: removal.event,
			eventAt: Date.parse(removal.at) / 60_000,
		},
	);
	if (kernel === null) throw new Error(`runner fault for #${removal.number} was not a valid building transition`);
	const nextSeen = Object.fromEntries(
		kernel.faults.map((fault) => [
			fault.runner,
			{
				number: fault.number,
				event: fault.event ?? seen[fault.runner]?.event ?? removal.event,
				at:
					fault.runner === name && fault.number === removal.number
						? removal.at
						: new Date(fault.at * 60_000).toISOString(),
			},
		]),
	);
	// A late recovery file must not replace a newer fault already recorded for the same runner.
	for (const [runner, seenFault] of Object.entries(seen)) {
		if (runner === name && Date.parse(seenFault.at) > Date.parse(removal.at)) nextSeen[runner] = seenFault;
	}
	health.seen = nextSeen;
	const paused = kernel.pausedUntil !== previousPause && kernel.pausedUntil !== null;
	if (paused) {
		const until = kernel.pausedUntil;
		if (until === null) throw new Error("runner pause transition lost its deadline");
		health.paused = {
			runner: name,
			since: new Date((until - RUNNER_PAUSE / 60_000) * 60_000).toISOString(),
			until: new Date(until * 60_000).toISOString(),
			numbers: prior === undefined ? [removal.number] : [prior.number, removal.number],
			failure: removal.runner!.failure,
		};
	}
	save(healthPath(state), health);
	return paused ? health.paused : undefined;
}
export function requeuedHeads(state: string, number: number): History | undefined {
	const path = historyPath(state, number);
	return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as History) : undefined;
}
type QueueMode = { kind: "github" } | { kind: "own"; method: LandMethod };
async function checkRepair(
	github: GitHub,
	repository: string,
	entry: Pick<Entry, "number" | "head">,
	base: string,
	kind: Repair["kind"],
): Promise<void> {
	const [owner, repo] = repository.split("/") as [string, string];
	const clearance = await contributorClearance(github, { owner, repo, number: entry.number, base }, entry.head);
	if (clearance.trusted) return;
	if (await tookOver(github, { owner, repo }, entry.number)) {
		if (clearance.uncleared !== null)
			throw new ReviewRefusal(`a maintainer took it over, but its head ${clearance.uncleared}`);
		throw new Handback("a maintainer took it over, so make repairs on a writer-owned replacement PR");
	}
	if (kind === "generate")
		throw new Handback(
			`${clearance.login} cannot push to ${repository}, so the watcher cannot regenerate their head. Fix it yourself or use a writer-owned replacement PR`,
		);
}

/** What the watcher says on a held PR, whatever step found the hold and whether a fix was pushed. */
export const HELD =
	"A hold keeps this pull request (another session's hold label, or an unsettled `AFK (unsure)` decision in `## Decisions`, which /quest-back settles), so the watcher stops acting on it: the hold ends the pick, and a maintainer enqueues it again once the hold clears.";
/**
 * Whether the PR is in the merge queue, or armed since `since` to join it once its required checks
 * pass. An older request is not a pick of the head the queue dropped.
 */
export const queued = (pull: ObjectValue, since = "") =>
	pull.mergeQueueEntry != null ||
	(pull.autoMergeRequest != null && string(object(pull.autoMergeRequest).enabledAt) > since);
/** The retired fixer left removal-*.json behind even after handing back a pick. */
export const removalPath = (state: string, number: number) => join(state, `recovery-${number}.json`);

/** The latest removal the watcher recorded for PR `number`, if any. */
export function readRemoval(state: string, number: number): Removal | undefined {
	const path = removalPath(state, number);
	return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Removal) : undefined;
}
export function endPick(state: string, number: number, pick: string): void {
	if (requeuedHeads(state, number)?.pick === pick) rmSync(historyPath(state, number), { force: true });
}
/** The watcher may know rules the repository's pin doesn't. Only unrelated base findings can stay. */
function repaired(root: string, base: string, tree: string): boolean {
	try {
		const known = new Set(treeCheck(root, base, undefined, "follow").map(({ key }) => key));
		return treeCheck(root, tree, undefined, "follow").every(
			({ finding, key }) =>
				finding.message !== UNSIZED && !finding.message.startsWith(`${DANGLING}: `) && known.has(key),
		);
	} catch (error) {
		if (interrupted(error)) throw error;
		return false;
	}
}

const unrepaired = (base: Base) => `merging ${base.ref} at ${base.sha} still leaves quest check findings`;

const MERGER = "quest land watch";
/** A job's status while it waits for a runner, which `failingJobs` reports as its conclusion. */
const NOT_STARTED = ["queued", "waiting", "pending", "requested"];
type Base = { ref: string; sha: string };

async function repair(
	github: GitHub,
	context: Recovery,
	state: string,
	removal: Removal,
	current: Base,
	record: History,
	now: number,
): Promise<Repair | undefined> {
	const { root, read, generator } = context;
	const { head, number, runner } = removal;
	const {
		repository,
		queue: [entry],
		base: built,
	} = removal.failure!.plan;
	const conflict = removal.reason === "merge_conflict";
	const base = conflict ? current : built;
	// Only jobs that never started leave an expired run transient. A job that ran out of time, still running or
	// cancelled at its limit, is a hang as much as a reported failure is, so it is never retried on a guess.
	const timeout =
		removal.reason === "checks_timed_out" &&
		removal.jobs.length > 0 &&
		removal.jobs.every((job) => NOT_STARTED.includes(job.conclusion));
	const fault = runner?.failure ?? runnerShutdown(removal.jobs) ?? removal.transient;
	if (!conflict && (fault || timeout)) {
		if (record.retried) throw new Handback("the unchanged retry also failed");
		// Give an outage a pass's time to clear before spending the one retry on it.
		if (fault && fault === removal.transient && now - Date.parse(removal.at) < IDLE_DELAY) return;
		return { kind: "retry", head, reason: fault ?? "queue checks timed out" };
	}
	if (entry.branch === PROMOTION && entry.repository?.toLowerCase() === repository.toLowerCase())
		throw new Handback(
			`only the promotion refresh job may write to ${PROMOTION}, so resolve this on the merge branch first and let the job refresh it`,
		);
	await read(root, ["fetch", "--quiet", "--no-tags", baseRemote({ repository }), base.sha, head]);
	pinBase(root, base.ref, base.sha);
	const log = conflict ? "" : readFileSync(removal.log, "utf8");
	// Unless the base opts out, the merge removes an epic it empties, which `quest check` reports as unsized, link or not.
	// A finding the base already had failed nothing.
	const relink = log
		.split("\n")
		.some(
			(line) => !line.includes(PREEXISTING) && (line.includes(`: ${DANGLING}: /`) || line.includes(`: ${UNSIZED}`)),
		);
	if ((conflict || relink) && !contains(root, base.sha, head)) {
		const merged = mergeBase(root, head, base.sha);
		const edited = "head" in merged && merged.pruned.length + merged.emptied.length + merged.settledDeleted.length > 0;
		// A generate pass would merge and prune the same tree again, so it must not publish a repair that failed here.
		if (edited && !repaired(root, base.sha, merged.tree)) throw new Handback(unrepaired(base));
		if ("head" in merged && (conflict || edited))
			return {
				kind: "merge",
				head: merged.head,
				reason: `merged ${base.ref} at ${base.sha} with the quest merge driver`,
			};
	}
	// Without a generator, only a conflict is the generator's to blame: failed checks keep their own diagnosis.
	if (
		(conflict || (generator && removal.reason === "failed_checks")) &&
		(!generatedBy(state, number, head) || !contains(root, base.sha, head))
	) {
		const failedUnits = conflict ? undefined : removal.jobs.flatMap(({ units }) => units ?? []);
		const pass = generation(root, head, base.sha, failedUnits);
		if ("merge" in pass) {
			// Settling a generated-file conflict lets the merge prune, which the conflicted merge above never reached.
			const edited = pass.emptied.length + pass.settledDeleted.length > 0;
			if (edited && !repaired(root, base.sha, pass.merge)) throw new Handback(unrepaired(base));
			if (!generator) throw new Handback("[land.generated] needs a configured generator sandbox");
			if (context.running || context.stop?.aborted) return;
			await checkRepair(github, repository, entry, base.ref, "generate");
			const job: Running = {
				number,
				event: removal.event,
				// It never rejects: whatever fails, checking the result included, is the result a later pass reads.
				done: regenerate(root, state, number, pass, generator, conflict, context.stop)
					.then((next) => {
						if (!next) throw new Handback("the generator made no changes");
						if (edited && !repaired(root, base.sha, next)) throw new Handback(unrepaired(base));
						job.result = {
							repair: {
								kind: "generate",
								head: next,
								reason: `regenerated ${pass.generated.paths.join(", ")} with the base's [land.generated] command`,
							},
						};
					})
					.catch((error: unknown) => {
						job.result = { error };
					}),
			};
			context.running = job;
			return;
		}
	}
	throw new Handback(conflict ? "the base merge still conflicts" : "the build failed without a deterministic repair");
}

/** A refused drop notice waits with its removal, never in the queue's shared progress. */
export async function announceDrop(
	github: GitHub,
	repository: string,
	state: string | undefined,
	removal: Removal,
	now: number,
	warn: (text: string) => void,
): Promise<void> {
	const { number, event, pick, notice } = removal;
	if (!notice) return;
	try {
		await post(
			github,
			{ repository },
			{ number, enabledAt: pick.at },
			notice.text,
			`removed ${event}`,
			MERGER,
			undefined,
			(room) => jobsSection(notice.blocks, room),
		);
	} catch (error) {
		const attempts = (removal.failed?.attempts ?? 0) + (transient(error) ? 0 : 1);
		if (state && removal.failure && attempts < COLLECTION_ATTEMPTS) {
			removal.failed = { attempts, at: now };
			save(removalPath(state, number), removal);
			warn(`quest-land: will retry drop comment on PR ${number}: ${String(error)}`);
			return;
		}
		warn(`quest-land: set aside drop comment on PR ${number}: ${String(error)}`);
	}
	delete removal.notice;
	delete removal.failed;
}

/** Process the latest pending removal of each PR. A restart resumes publication at the recorded SHA. */
export async function advanceRemovals(
	repository: string,
	current: Base,
	state: string,
	context: Recovery,
	deps: GitHubDependencies,
	queue: QueueMode,
): Promise<string[]> {
	const github = new GitHub(deps);
	const lines: string[] = [];
	const job = context.running;
	if (job?.result) {
		const latest = readRemoval(state, job.number);
		if (latest?.event !== job.event || latest.taken) context.running = undefined;
	}
	const removals = readdirSync(state)
		.flatMap((file) => {
			const match = /^recovery-(\d+)\.json$/.exec(file);
			if (!match) return [];
			const number = Number(match[1]);
			const removal = readRemoval(state, number);
			return removal === undefined ? [] : [{ file, number, removal }];
		})
		.sort((a, b) => Date.parse(a.removal.at) - Date.parse(b.removal.at));
	for (const { file, number, removal } of removals) {
		if (!removal.failure || (removal.taken && !removal.announcement)) continue;
		const { failed } = removal;
		const elapsed = failed && deps.now() - failed.at;
		if (elapsed !== undefined && elapsed >= 0 && elapsed < IDLE_DELAY) continue;
		const path = join(state, file);
		if (removal.notice) {
			await announceDrop(github, repository, state, removal, deps.now(), (line) => deps.warn(line));
			if (removal.notice) continue;
			save(path, removal);
		}
		const { plan } = removal.failure;
		const [entry] = plan.queue;
		// A runner pause takes no dropped PR, so none goes back to a failing runner. One already requeuing finishes.
		if (!removal.taken && !removal.requeuing && pausedUntil(state, deps.now())) continue;
		try {
			if (!removal.taken) {
				await recover(removal, removal.failure, path);
				if (!removal.taken) continue;
				delete removal.failed;
				save(path, removal);
			}
			if (removal.announcement) {
				const { text, reason } = removal.announcement;
				await post(
					github,
					plan,
					entry,
					text,
					`${removal.taken === "handback" ? "handback" : removal.taken === "ended" ? "held" : "requeued"} ${removal.event}`,
					MERGER,
					reason,
				);
				delete removal.announcement;
				delete removal.failed;
				save(path, removal);
			}
		} catch (error) {
			// An outage is no evidence against this pull request, so only GitHub's refusals run out its attempts.
			const outage = transient(error);
			const attempts = (removal.failed?.attempts ?? 0) + (outage ? 0 : 1);
			removal.failed = { attempts, at: deps.now() };
			const exhausted = attempts >= COLLECTION_ATTEMPTS;
			if (exhausted && !removal.taken) {
				// Recovery itself kept failing: hand back, giving the comment attempts of its own.
				endPick(state, number, entry.enabledAt);
				handBack(
					removal,
					removal.failure,
					`quest-land: handed back to the author after ${attempts} failed recovery attempts. ${quoted(String(error))}. Resolve it with /quest-iterate before requesting another merge.`,
				);
				delete removal.failed;
			} else if (exhausted) delete removal.announcement;
			save(path, removal);
			deps.warn(
				`quest-land: ${exhausted ? "set aside" : "will retry"} recovery for PR ${number} after ${outage ? "an outage" : `attempt ${attempts}`}: ${String(error)}`,
			);
		}
	}
	lines.push(...(await advanceFiled(github, repository, current, state, context, deps, queue)));
	return lines;

	/** Hand `removal` back for `reason`, the drop's own by default. */
	function handBack(
		removal: Removal,
		failure: NonNullable<Removal["failure"]>,
		text: string,
		reason: Reason = failure.reason,
	) {
		removal.taken = "handback";
		removal.announcement = { text, reason };
	}

	async function recover(removal: Removal, failure: NonNullable<Removal["failure"]>, path: string) {
		const { number } = removal;
		const { plan } = failure;
		const [entry] = plan.queue;
		const pick = entry.enabledAt;
		const earlier = requeuedHeads(state, number);
		const record: History = earlier?.pick === pick ? earlier : { pick, heads: [], retried: false };
		try {
			const pull = await readPull(github, entry.id);
			if (
				plan.repository !== repository ||
				plan.base.ref !== current.ref ||
				pull.state !== "OPEN" ||
				pull.baseRefName !== current.ref ||
				(pull.headRefOid !== entry.head && pull.headRefOid !== removal.repair?.head) ||
				(!removal.repair && queued(pull, removal.at))
			) {
				removal.taken = "ended";
				return;
			}
			if (isHeld(pull)) throw new HeldRefusal(HELD);
			if (!removal.repair) {
				const running = context.running;
				if (running?.number === number && running.event === removal.event) {
					if (!running.result) return;
					// The stop ended the sandbox, not the pull request, so the next start runs it again.
					if ("error" in running.result && context.stop?.aborted) return;
					context.running = undefined;
					if ("error" in running.result) throw running.result.error;
					removal.repair = running.result.repair;
				} else {
					const paused = removal.reason !== "merge_conflict" && noteRunner(state, removal, deps.now());
					if (paused) {
						deps.warn(
							`quest-land: runner ${paused.runner} failed the builds of ${paused.numbers.join(" and ")} before their code ran (${paused.failure}); paused taking dropped pull requests until ${paused.until}`,
						);
						lines.push(`paused ${paused.runner} ${paused.until}`);
						return;
					}
					removal.repair = await repair(github, context, state, removal, current, record, deps.now());
					if (!removal.repair) return;
				}
				save(path, removal);
			}
			const { kind, head, reason } = removal.repair;
			const live = await readPull(github, entry.id);
			if (
				live.state !== "OPEN" ||
				live.baseRefName !== current.ref ||
				(live.headRefOid !== entry.head && live.headRefOid !== head) ||
				(!removal.requeuing && queued(live, removal.at))
			) {
				removal.taken = "ended";
				return;
			}
			if (isHeld(live)) throw new HeldRefusal(HELD);
			if (!record.heads.includes(head)) record.heads.push(head);
			if (kind === "retry") record.retried = true;
			save(historyPath(state, number), record);
			if (head !== entry.head) {
				if (live.headRefOid !== head) await checkRepair(github, repository, entry, current.ref, kind);
				const holder = entry.repository;
				if (holder === null) throw new Handback("its fork was deleted, so its head cannot be updated");
				if (holder.toLowerCase() !== repository.toLowerCase() && !entry.maintainerCanModify)
					throw new Handback("fork does not allow maintainer edits");
				saveCarry(state, number, pick, { before: entry.head, after: head });
				const target = { ...entry, repository: holder };
				await publishHead(github, context.root, plan, target, string(live.headRefOid), head, context.token, {
					reason,
					attribution: kind === "generate" ? "quest land generate" : MERGER,
				});
			}
			removal.requeuing = true;
			save(path, removal);
			const result = await requeue(github, entry, head, current.ref, removal.at, queue, state, context.root);
			removal.taken = result;
			if (result !== "merged") {
				removal.announcement = {
					text: `quest-land: ${result === "armed" ? "armed auto-merge" : "re-enqueued"} at ${head}${kind === "retry" ? " unchanged" : ""}. ${quoted(reason)}`,
				};
				lines.push(`requeued ${number} ${head}`);
			}
		} catch (error) {
			if (!(error instanceof Handback || error instanceof GenerateRefusal)) throw error;
			if (error instanceof HeldRefusal) {
				endPick(state, number, pick);
				removal.taken = "ended";
				removal.announcement = { text: `quest-land: ${HELD}` };
				lines.push(`held ${number}`);
				return;
			}
			if (error instanceof ReviewRefusal && removal.repair)
				save(historyPath(state, number), { ...record, paused: removal.repair.head });
			else endPick(state, number, pick);
			const reason =
				error instanceof ReviewRefusal
					? "unreviewed"
					: error instanceof SignalRefusal
						? "unanswered_signal"
						: error instanceof PickRefusal
							? error.reason
							: failure.reason;
			const action = reason === "unreviewed" ? "/quest-review" : "/quest-iterate";
			const output = error instanceof GenerateRefusal ? error.output : "";
			// Each line is marked as quoted, so none can pass for the watcher's own.
			if (error instanceof GenerateRefusal)
				deps.warn(
					[`quest-land: PR ${number}: ${quoted(error.message)}`, ...output.split("\n").filter(Boolean)].join("\n  | "),
				);
			handBack(
				removal,
				failure,
				`quest-land: handed back to the author. ${quoted(error.message)}. Resolve it with ${action} before requesting another merge.${outputBlock(output)}`,
				reason,
			);
			lines.push(`handback ${number}`);
		}
	}
}

/**
 * Why `head` of `pr` lacks review coverage, or null when it may land. An override can carry across a regeneration,
 * but the current diff decides whether any exemption applies, both in the queue and on recovery.
 */
export async function unreviewedHead(
	github: GitHub,
	pr: Parameters<typeof unreviewedProtected>[1],
	head: string,
	state: string,
	root: string,
	routineExempt: boolean,
): Promise<string | null> {
	const exemption = routineExempt || (await landUnreviewed(github, pr, head, carriedBy(state, pr.number, head)?.heads));
	const unreviewed = await unreviewedProtected(github, pr, head, undefined, exemption);
	if (unreviewed === null) return null;
	const replayed = generatedBy(state, pr.number, head) ?? regeneratedFrom(root, state, head);
	return "not" in replayed
		? `${unreviewed}; ${replayed.not}`
		: unreviewedProtected(github, pr, head, replayed, exemption);
}

async function requeue(
	github: GitHub,
	entry: Pick<Entry, "number" | "id" | "manualPick">,
	head: string,
	base: string,
	dropped: string,
	queue: QueueMode,
	state: string,
	root: string,
): Promise<LandingReceipt["outcome"]> {
	const { id } = entry;
	const carried = carriedBy(state, entry.number, head);
	const how = (pull: ObjectValue) => (pull.mergeQueueEntry != null ? "queued" : "armed");
	let pull = await readPull(github, id);
	if (string(pull.baseRefName) !== base) throw new Handback(`retargeted from ${base} before it was re-enqueued`);
	if (string(pull.headRefOid) !== head) throw new Handback("head moved before it was re-enqueued");
	if (pull.state === "MERGED") return "merged";
	if (!queued(pull, dropped) && isHeld(pull)) throw new HeldRefusal(HELD);
	// A finding or decision that arrived while the watcher worked holds the head as it would a writer's pick, even one a
	// workflow already queued. The watcher's own commit, which read neither, answers none on the pick it replaces.
	const [owner, repo] = string(object(pull.repository).nameWithOwner).split("/");
	const number = Number(pull.number);
	const held = (
		await readSignals(github, { owner: owner!, repo: repo! }, [number], carried && new Map([[number, carried]]))
	).get(number)!;
	if (held.head !== head) throw new Handback("head moved before it was re-enqueued");
	const pr = { owner: owner!, repo: repo!, number, base };
	const gates = await headGates(github, pr, head, base, state, root);
	const unreviewed = held.signals.length > 0 ? null : await unreviewedHead(github, pr, head, state, root, gates.exempt);
	// Even a deterministic merge changes a contributor's head and needs a fresh security pass.
	const uncleared = held.signals.length > 0 || unreviewed !== null ? null : gates.uncleared;
	const { body } = described(pull);
	const [blocked] = evaluatePr({ body, signals: held.signals, unreviewed, uncleared }, "queue_tick").blockers;
	const needs = blocked !== undefined ? null : await unpicked(github, pr, pull, gates);
	if (blocked !== undefined || needs !== null) {
		// A workflow may have queued the head while the checks above ran, so act on the PR as it is now.
		pull = await readPull(github, id);
		if (string(pull.headRefOid) !== head) throw new Handback("head moved before it was re-enqueued");
		// A pick on another base since is a maintainer's, judged by that base's rules, so leave it.
		if (pull.state !== "OPEN" || string(pull.baseRefName) !== base)
			throw new Handback(`retargeted from ${base}, or closed, before it was re-enqueued`);
		if (pull.mergeQueueEntry != null) {
			await github.graphql(WRITE.dequeuePullRequest, { id });
			// Dequeuing can disarm auto-merge too, and GitHub refuses to disable a request that is gone.
			pull = await readPull(github, id);
		}
		if (string(pull.headRefOid) === head && queued(pull, dropped) && pull.autoMergeRequest != null)
			await github.graphql(
				"mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }",
				{ id },
			);
		if (needs !== null)
			throw needs.reason === "unreviewed"
				? new ReviewRefusal(needs.detail)
				: new PickRefusal(needs.reason, needs.detail);
		switch (blocked!.code) {
			case "signal":
				throw new SignalRefusal(`its head is held by ${describe(held.signals)}`);
			case "maintainer_wait":
			case "caused_by":
				throw new PickRefusal(blocked!.code, blocked!.detail!);
			default:
				throw new ReviewRefusal(`its head ${blocked!.detail}`);
		}
	}
	if (!queued(pull, dropped)) {
		try {
			if (queue.kind === "own")
				return (await enqueue(github, id, head, queue.method, undefined, entry.manualPick)).outcome;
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
			if (error instanceof Refusal) throw new Handback(error.message);
			if (
				!(error instanceof GitHubGraphQLError) ||
				error.types.some((type) => UNREFUSED.includes(type ?? "")) ||
				transient(error)
			)
				throw error;
			pull = await readPull(github, id);
			if (string(pull.headRefOid) === head) {
				if (pull.state === "MERGED") return "merged";
				if (queued(pull, dropped)) return how(pull);
			}
			throw new Handback(`GitHub refused to re-enqueue ${head}: ${error.message}`);
		}
	}
	return how(pull);
}

/**
 * File the release-gating suites the merge branch's scheduled runs found red ({@link scanRed}) and the landings its
 * push landing checks found failing ({@link scanLanding}), then open and enqueue each filing's pull request. Run
 * history or membership that cannot be read is said, and files nothing.
 */
async function advanceFiled(
	github: GitHub,
	repository: string,
	base: { ref: string; sha: string },
	state: string,
	context: Recovery,
	deps: GitHubDependencies,
	queue: QueueMode,
): Promise<string[]> {
	const output: string[] = [];
	const open = async (filing: Filing) => (await readPull(github, filing.id!)).state === "OPEN";
	try {
		output.push(...(await scanRed(github, repository, base, state, context, deps.now(), open)));
	} catch (error) {
		output.push(`red unread: ${String(error)}`);
	}
	output.push(
		...(await advanceFilings(github, repository, base, state, context, deps, queue, {
			word: "red",
			read: readRed,
			save: saveRed,
			pull: (filing: RedFiling) => {
				const name = suiteName(filing.suite);
				return {
					name,
					title: `quest land: file the red suite ${name}`,
					body: `A scheduled run on \`${filing.base.ref}\` failed the release-gating suite \`${name}\`. See \`${filing.quest}\` for the failing units, tests and runs. quest-land updates this PR when a later run finds a new failure.\n\n(written by quest-land)`,
				};
			},
		})),
	);
	try {
		output.push(...(await scanLanding(github, repository, base, state, context, deps.now(), open)));
	} catch (error) {
		output.push(`landing unread: ${String(error)}`);
	}
	output.push(
		...(await advanceFilings(github, repository, base, state, context, deps, queue, {
			word: "landing",
			read: readLanding,
			save: saveLanding,
			pull: (filing: LandingFiling) => {
				const name = `${filing.check} ${filing.sha.slice(0, 12)}`;
				const outcome = filing.outcome === "regression" ? "regressed" : "could not be measured";
				return {
					name,
					title: `quest land: file the ${filing.check} ${filing.outcome} landing ${filing.sha.slice(0, 12)}`,
					body: `The push landing check \`${filing.check}\` found that landing \`${filing.sha}\` on \`${filing.base.ref}\` ${outcome} in ${filing.run.url}. See \`${filing.quest}\` for its evidence.\n\n(written by quest-land)`,
				};
			},
		})),
	);
	return output;
}

/** How {@link advanceFilings} keeps and describes one kind of filing. */
interface Filed<F extends Filing, S extends { filings: F[] }> {
	/** The kind's word in output lines, such as `red`. */
	word: string;
	read(state: string): S;
	save(state: string, value: S): void;
	/** The filing's name in output lines, and its pull request's title and body. */
	pull(filing: F): { name: string; title: string; body: string };
}

/**
 * Push, open, and enqueue each pending filing's pull request, and forget each filing that ended: its quest landed as
 * filed, or its pull request closed.
 */
async function advanceFilings<F extends Filing, S extends { filings: F[] }>(
	github: GitHub,
	repository: string,
	base: { ref: string; sha: string },
	state: string,
	context: Recovery,
	deps: GitHubDependencies,
	queue: QueueMode,
	kind: Filed<F, S>,
): Promise<string[]> {
	const isOpen = async (filing: F) => (await readPull(github, filing.id!)).state === "OPEN";
	const output: string[] = [];
	const stored = kind.read(state);
	const ended = new Set<F>();
	for (const filing of stored.filings) {
		try {
			if (filing.done !== undefined) {
				const landed = tryGit(context.root, ["show", `${base.sha}:${filing.quest}`]);
				const filed = tryGit(context.root, ["show", `${filing.head}:${filing.quest}`]);
				const merged = landed.status === 0 && landed.stdout === filed.stdout;
				if (merged || !(await isOpen(filing))) ended.add(filing);
				continue;
			}
			const { name, title, body } = kind.pull(filing);
			const { branch, head } = filing;
			const remote = `https://github.com/${repository}.git`;
			const ref = `refs/heads/${branch}`;
			if (filing.lease !== undefined) {
				if ((await remoteHead(context.root, remote, ref, context.read)) !== head) {
					const pushed = await push(github, context.root, {
						remote,
						from: filing.base.sha,
						to: head,
						ref,
						lease: filing.lease,
						token: context.token,
					});
					if (pushed.status !== 0) throw new Error(`push failed: ${pushed.stderr.trim()}`);
				}
				delete filing.lease;
				kind.save(state, stored);
			}
			if (filing.id === undefined) {
				const source = `${repository.split("/")[0]}:${branch}`;
				const [open] = await github.all(`/repos/${repository}/pulls?head=${encodeURIComponent(source)}&state=open`);
				const pull =
					open ??
					object(
						await (
							await github.request(`/repos/${repository}/pulls`, {
								body: {
									head: source,
									base: filing.base.ref,
									title,
									body,
								},
							})
						).json(),
					);
				filing.number = Number(pull.number);
				filing.id = string(pull.node_id);
				kind.save(state, stored);
			}
			const entry = { id: filing.id, number: filing.number!, enabledAt: head };
			try {
				filing.done = await requeue(github, entry, head, filing.base.ref, "", queue, state, context.root);
				output.push(`${kind.word} filed ${name} ${entry.number}`);
			} catch (error) {
				if (!(error instanceof Handback)) throw error;
				const held = error instanceof HeldRefusal;
				await post(github, { repository }, entry, error.message, held ? "held" : "refused", "quest-land");
				filing.done = held ? "held" : error.message;
				output.push(`${kind.word} ${held ? "held" : "refused"} ${name} ${entry.number}`);
			}
			kind.save(state, stored);
		} catch (error) {
			deps.warn(`quest-land: ${kind.word} filing of ${filing.quest} pending: ${String(error)}`);
		}
	}
	if (ended.size) kind.save(state, { ...stored, filings: stored.filings.filter((filing) => !ended.has(filing)) });
	return output;
}
