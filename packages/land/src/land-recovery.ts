// Recover a dropped pick only from deterministic evidence. Persist the chosen head before a leased push.
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { contains, type RemoteRead } from "@kixel-ai/quest-cli/pr/land";
import { UNREFUSED } from "@kixel-ai/quest-cli/pr/land-flow";
import { PREEXISTING, treeCheck } from "@kixel-ai/quest-cli/pr/landed";
import { type LandingReceipt, Refusal } from "@kixel-ai/quest-core/forge";
import { PROMOTION } from "@kixel-ai/quest-core/manifest-parse";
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
import { pin, pinned, type Reason } from "@kixel-ai/quest-github/land";
import { lacksApproval, queueHead } from "@kixel-ai/quest-github/merge";
import { contributorClearance, unreviewedProtected } from "@kixel-ai/quest-github/review-trust";
import { describe, landUnreviewed, readSignals, tookOver } from "@kixel-ai/quest-github/signals";
import {
	ACTIVITY_GRACE_MS,
	baseRemote,
	type Entry,
	isHeld,
	type LandMethod,
	liveFacts,
	mergeBase,
	readPull,
} from "./land";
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
import {
	awaitsRunner,
	noteFault,
	type RunnerHealth,
	removalRecoveryDecision,
	timedOutBeforeStart,
	transitionQueue,
} from "./land-queue-kernel";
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
class FilePickRefusal extends PickRefusal {
	constructor(
		reason: Reason,
		message: string,
		readonly head: string,
	) {
		super(reason, message);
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

const healthPath = (state: string) => join(state, "runner-health.json");
function readHealth(state: string): RunnerHealth {
	const path = healthPath(state);
	return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as RunnerHealth) : { seen: {} };
}

/** Record `removal`'s runner fault, if it is one. Returns the pause it called, if any. */
function noteRunner(state: string, removal: Removal, now: number): RunnerHealth["paused"] {
	if (!removal.runner?.runner) return undefined;
	const { number, event, at } = removal;
	const { runner, failure } = removal.runner;
	const { health, called } = noteFault(readHealth(state), { runner, failure, number, event, at }, now);
	save(healthPath(state), health);
	return called;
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
const queued = (pull: ObjectValue, since = "") =>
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
	const timeout = removal.reason === "checks_timed_out" && timedOutBeforeStart(removal.jobs);
	const fault = runner?.failure ?? runnerShutdown(removal.jobs) ?? removal.transient;
	const decision = removalRecoveryDecision(
		conflict,
		timeout,
		fault !== undefined,
		fault !== undefined && fault === removal.transient,
		now - Date.parse(removal.at) >= IDLE_DELAY,
		record.retried,
	);
	if (decision === "handback") throw new Handback("the unchanged retry also failed");
	if (decision === "wait") return;
	if (decision === "retry") return { kind: "retry", head, reason: fault ?? "queue checks timed out" };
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

/** Record a failed publication and report whether the watcher has run out of attempts. */
function recoveryExhausted(removal: Removal, outage: boolean, now: number): boolean {
	const { state, effects } = transitionQueue(
		{ suspects: [], recovery: removal.failed },
		{ type: "recovery_failure", outage, now, maxAttempts: COLLECTION_ATTEMPTS },
	);
	removal.failed = state.recovery;
	return effects.some((effect) => effect.type === "recovery_handback");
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
		github.deps.signal?.throwIfAborted();
		const exhausted = recoveryExhausted(removal, transient(error), now);
		if (state && removal.failure && !exhausted) {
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
	for (const file of readdirSync(state)) {
		github.deps.signal?.throwIfAborted();
		const match = /^recovery-(\d+)\.json$/.exec(file);
		if (!match) continue;
		const number = Number(match[1]);
		const removal = readRemoval(state, number)!;
		if (!removal.failure || (removal.taken && !removal.announcement)) continue;
		const { failed } = removal;
		const cooldown = transitionQueue(
			{ suspects: [], recovery: failed },
			{ type: "recovery_wait", now: deps.now(), cooldown: IDLE_DELAY },
		).effects[0];
		if (cooldown?.type === "recovery_wait") continue;
		const path = join(state, file);
		if (removal.notice) {
			await announceDrop(github, repository, state, removal, deps.now(), (line) => deps.warn(line));
			if (removal.notice) continue;
			save(path, removal);
		}
		const { plan } = removal.failure;
		const [entry] = plan.queue;
		// A runner pause takes no dropped PR, so none goes back to a failing runner. One already requeuing finishes.
		if (!removal.taken && awaitsRunner(readHealth(state), removal.requeuing === true, deps.now())) continue;
		try {
			if (!removal.taken) {
				await recover(removal, removal.failure, path);
				if (!removal.taken) continue;
				removal.failed = transitionQueue(
					{ suspects: [], recovery: removal.failed },
					{ type: "recovery_clear" },
				).state.recovery;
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
			github.deps.signal?.throwIfAborted();
			// An outage is no evidence against this pull request, so only GitHub's refusals run out its attempts.
			const outage = transient(error);
			const exhausted = recoveryExhausted(removal, outage, deps.now());
			const attempts = removal.failed?.attempts ?? 0;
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
	github.deps.signal?.throwIfAborted();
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
				(pull.headRefOid !== entry.head && pull.headRefOid !== removal.repair?.head)
			) {
				removal.taken = "ended";
				return;
			}
			await refuseHeld(github, entry.id, pull, current.ref, removal.at);
			if (!removal.repair && queued(pull, removal.at)) {
				removal.taken = "ended";
				return;
			}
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
				(live.headRefOid !== entry.head && live.headRefOid !== head)
			) {
				removal.taken = "ended";
				return;
			}
			await refuseHeld(github, entry.id, live, current.ref, removal.at);
			// A workflow can queue our published repair while validation is unavailable. Still validate it.
			const published =
				head !== entry.head && live.headRefOid === head && carriedBy(state, number, head)?.heads.at(-1) === entry.head;
			if (!published && !removal.requeuing && queued(live, removal.at)) {
				removal.taken = "ended";
				return;
			}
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
			const result = await requeue(
				github,
				entry,
				head,
				current.ref,
				removal.at,
				queue,
				state,
				context.root,
				deps.now(),
				current.sha,
				{ removal, path },
			);
			if (result === undefined) return;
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
			const next =
				error instanceof FilePickRefusal
					? `A writer must review the file changes and run \`quest pr land ${number} ${error.head} --pick\` to requeue this head. A landing comment alone cannot approve files.`
					: `Resolve it with ${action} before requesting another merge.`;
			const output = error instanceof GenerateRefusal ? error.output : "";
			// Each line is marked as quoted, so none can pass for the watcher's own.
			if (error instanceof GenerateRefusal)
				deps.warn(
					[`quest-land: PR ${number}: ${quoted(error.message)}`, ...output.split("\n").filter(Boolean)].join("\n  | "),
				);
			handBack(
				removal,
				failure,
				`quest-land: handed back to the author. ${quoted(error.message)}. ${next}${outputBlock(output)}`,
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
	entry: Pick<Entry, "number" | "id" | "enabledAt">,
	head: string,
	base: string,
	dropped: string,
	queue: QueueMode,
	state: string,
	root: string,
	now: number,
	judgedBase: string,
	recovery?: { removal: Removal; path: string },
): Promise<LandingReceipt["outcome"] | undefined> {
	const { id } = entry;
	const carried = carriedBy(state, entry.number, head);
	const how = (pull: ObjectValue) => (pull.mergeQueueEntry != null ? "queued" : "armed");
	let pull = await readPull(github, id);
	if (string(pull.baseRefName) !== base) throw new Handback(`retargeted from ${base} before it was re-enqueued`);
	if (string(pull.headRefOid) !== head) throw new Handback("head moved before it was re-enqueued");
	if (pull.state === "MERGED") return "merged";
	if (pull.state !== "OPEN") throw new Handback("closed before it was re-enqueued");
	await refuseHeld(github, id, pull, base, dropped);
	// A finding or decision that arrived while the watcher worked holds the head as it would a writer's pick, even one a
	// workflow already queued. The watcher's own commit, which read neither, answers none on the pick it replaces.
	const [owner, repo] = string(object(pull.repository).nameWithOwner).split("/");
	const number = Number(pull.number);
	const held = (
		await readSignals(github, { owner: owner!, repo: repo! }, [number], carried && new Map([[number, carried]]))
	).get(number)!;
	if (held.head !== head) throw new Handback("head moved before it was re-enqueued");
	const pr = { owner: owner!, repo: repo!, number, base };
	const gates = await headGates(github, pr, head, judgedBase, state, root, string(pull.headRefName));
	const unreviewed = held.signals.length > 0 ? null : await unreviewedHead(github, pr, head, state, root, gates.exempt);
	// Even a deterministic merge changes a contributor's head and needs a fresh security pass.
	const uncleared = gates.uncleared;
	const original = recovery?.removal.failure?.plan.queue[0];
	// A landing comment covers only the review and title gates. File gates require the
	// writer's pinned manual marker, verified when this exact queue entry was recorded.
	const manualPick =
		original?.manualPicker !== undefined &&
		(original.head === head ? recovery?.removal.repair?.kind === "retry" : carried?.heads.at(-1) === original.head);
	const needs = await unpicked(github, pr, pull, gates);
	const { blockers } = evaluatePr(
		{
			...liveFacts(pull),
			...gates,
			head,
			picked: head,
			manualPick,
			landPick: gates.landPick === true,
			signals: held.signals,
			unreviewed,
			uncleared,
		},
		"queue_tick",
	);
	const [blocked] = blockers;
	const activityUnlisted =
		gates.exemption === "unlisted" &&
		(blocked?.code === "quest_drop" ||
			blocked?.code === "unreviewed" ||
			(blocked?.code === "ask_first" && needs?.unattested === true));
	let activityLagExpired = false;
	if (activityUnlisted) {
		const enabledAt = Date.parse(entry.enabledAt);
		if (Number.isFinite(enabledAt) && now - enabledAt < ACTIVITY_GRACE_MS) return undefined;
		activityLagExpired = true;
	}
	if (blocked !== undefined) {
		await disarm(github, id, head, base, dropped);
		if (activityLagExpired)
			throw new ReviewRefusal(
				`GitHub push activity did not list this bot head within ${ACTIVITY_GRACE_MS / 60_000} minutes of auto-merge being enabled`,
			);
		if (
			needs !== null &&
			(blocked.code === "ask_first" || blocked.code === "breaking" || blocked.code === "decisions_pending")
		)
			throw needs.reason === "unreviewed"
				? new ReviewRefusal(needs.detail)
				: new PickRefusal(needs.reason, needs.detail);
		switch (blocked.code) {
			case "signal":
				throw new SignalRefusal(`its head is held by ${describe(held.signals)}`);
			case "held":
			case "afk_unsure":
				throw new HeldRefusal(HELD);
			case "changes_requested":
				throw new PickRefusal("changes_requested", "a reviewer requested changes");
			case "agent_rules":
			case "protected_path":
			case "quest_drop":
			case "repo_decisions":
			case "destructive_migration":
				// File gates come last. Keep the instruction outside the bounded, quoted file details.
				throw new FilePickRefusal(blocked.code, blockers.map(({ detail }) => detail).join("; "), head);
			case "maintainer_wait":
			case "caused_by":
				throw new PickRefusal(blocked.code, blocked.detail!);
			default:
				throw new ReviewRefusal(`its head ${blocked.detail}`);
		}
	}
	const armedForHead = (live: ObjectValue) => {
		if (queue.kind !== "own") return queued(live, dropped);
		if (live.autoMergeRequest == null) return false;
		const { enabledAt, commitBody } = object(live.autoMergeRequest);
		return string(enabledAt) > dropped && typeof commitBody === "string" && pinned(commitBody) === head;
	};
	if (!armedForHead(pull)) {
		// Updating a watcher filing pushes a new head while GitHub keeps the old auto-merge request armed; clear the
		// stale pin first so the own queue does not eject it as head_moved.
		if (recovery === undefined && queue.kind === "own" && pull.autoMergeRequest != null)
			await disarm(github, id, head, base, dropped);
		const beforeMutation = () => {
			if (!recovery) return;
			recovery.removal.requeuing = true;
			if (queue.kind === "own" && manualPick) recovery.removal.rearmedAt = "pending";
			save(recovery.path, recovery.removal);
		};
		try {
			if (queue.kind === "own")
				return (
					await github.land({
						action: "arm",
						id,
						head,
						method: queue.method,
						body: pin(head, manualPick),
						beforeMutation,
					})
				).outcome;
			return (
				await queueHead(github, {
					beforeMutation,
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
				if (armedForHead(pull)) return how(pull);
			}
			throw new Handback(`GitHub refused to re-enqueue ${head}: ${error.message}`);
		}
	}
	return how(pull);
}

async function refuseHeld(github: GitHub, id: string, pull: ObjectValue, base: string, dropped: string) {
	if (!isHeld(pull)) return;
	if (queued(pull, dropped)) await disarm(github, id, string(pull.headRefOid), base, dropped);
	throw new HeldRefusal(HELD);
}

async function disarm(github: GitHub, id: string, head: string, base: string, dropped: string) {
	// A workflow may have queued the head while the checks above ran, so act on the PR as it is now.
	let pull = await readPull(github, id);
	if (string(pull.headRefOid) !== head) throw new Handback("head moved before it was re-enqueued");
	// A pick on another base since is a maintainer's, judged by that base's rules, so leave it.
	if (pull.state !== "OPEN" || string(pull.baseRefName) !== base)
		throw new Handback(`retargeted from ${base}, or closed, before it was re-enqueued`);
	if (pull.mergeQueueEntry != null) {
		await github.graphql(WRITE.dequeuePullRequest, { id });
		// Dequeuing can disarm auto-merge too, and GitHub refuses to disable a request that is gone.
		pull = await readPull(github, id);
	}
	if (
		pull.state === "OPEN" &&
		pull.baseRefName === base &&
		string(pull.headRefOid) === head &&
		queued(pull, dropped) &&
		pull.autoMergeRequest != null
	)
		await github.graphql(
			"mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }",
			{ id },
		);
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
		github.deps.signal?.throwIfAborted();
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
					title: `chore(land): file the red suite ${name}`,
					body: `A scheduled run on \`${filing.base.ref}\` failed the release-gating suite \`${name}\`. See \`${filing.quest}\` for the failing units, tests and runs. quest-land updates this PR when a later run finds a new failure.\n\n(written by quest-land)`,
				};
			},
		})),
	);
	try {
		output.push(...(await scanLanding(github, repository, base, state, context, deps.now(), open)));
	} catch (error) {
		github.deps.signal?.throwIfAborted();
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
					title: `chore(land): file the ${filing.check} ${filing.outcome} landing ${filing.sha.slice(0, 12)}`,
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
		github.deps.signal?.throwIfAborted();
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
				filing.done = await requeue(
					github,
					entry,
					head,
					filing.base.ref,
					"",
					queue,
					state,
					context.root,
					deps.now(),
					filing.base.sha,
				);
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
			github.deps.signal?.throwIfAborted();
			deps.warn(`quest-land: ${kind.word} filing of ${filing.quest} pending: ${String(error)}`);
		}
	}
	if (ended.size) kind.save(state, { ...stored, filings: stored.filings.filter((filing) => !ended.has(filing)) });
	return output;
}
