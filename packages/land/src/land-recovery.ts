// Recover a dropped pick only from deterministic evidence. Persist the chosen head before a leased push.
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { check, DANGLING, type LandingReceipt, parse, Refusal, UNSIZED } from "@kixel-ai/quest-core/core";
import {
	GitHub,
	type GitHubDependencies,
	GitHubGraphQLError,
	object,
	type ObjectValue,
	string,
} from "@kixel-ai/quest-core/github/client";
import { lacksApproval, queueHead } from "@kixel-ai/quest-core/github/merge";
import { contributorClearance, unreviewedProtected } from "@kixel-ai/quest-core/github/review-trust";
import { describe, readSignals, tookOver } from "@kixel-ai/quest-core/github/signals";
import { UNREFUSED } from "../../cli/src/hold";
import { committedRoot } from "../../cli/src/landed";
import { manifestProblems } from "../../cli/src/test";
import { committedSources } from "../../cli/src/tree";
import { push, remoteHead } from "./land-head";
import { readRed, type RedFiling, saveRed, scanRed, suiteName } from "./land-watch-red";
import { tryGit, contains, enqueue, type RemoteRead } from "../../cli/src/land";
import { baseRemote, type Entry, isHeld, type LandMethod, mergeBase, readPull } from "./land";
import { generatedBy, generation, regenerate, GenerateRefusal } from "./land-generated";
import { regeneratedFrom } from "./land-regenerate";
import { IDLE_DELAY, save } from "./land-daemon";
import {
	carriedBy,
	saveCarry,
	post,
	publishHead,
	Handback,
	COLLECTION_ATTEMPTS,
	jobsSection,
	quoted,
} from "./land-publish";
import type { Removal } from "./land-watch";

class ReviewRefusal extends Handback {}
class SignalRefusal extends Handback {}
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
	token: (workflows: boolean) => Promise<string>;
	generator?: string;
	/** One host sandbox per watcher. Only a later pass can publish its result. */
	running?: Running;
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
export const RUNNER_PAUSE = 30 * 60_000;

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
export function pausedUntil(state: string, now: number): string | undefined {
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
	// Ephemeral runners' names are unique per job, so only recent ones are kept.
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
export function requeuedHeads(state: string, number: number): History | undefined {
	const path = historyPath(state, number);
	return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as History) : undefined;
}
type QueueMode = { kind: "github" } | { kind: "own"; method: LandMethod };
async function refuseContributor(
	github: GitHub,
	repository: string,
	entry: Pick<Entry, "number" | "head">,
	base: string,
): Promise<void> {
	const [owner, repo] = repository.split("/") as [string, string];
	const clearance = await contributorClearance(github, { owner, repo, number: entry.number, base }, entry.head);
	if (clearance.trusted) return;
	if (!(await tookOver(github, { owner, repo }, entry.number)))
		throw new Handback(
			`${clearance.login} cannot push to ${repository}, so the watcher runs nothing of their head and pushes nothing to it, since no security pass has read it: ` +
				"fix it yourself, or a maintainer can take it over with a comment opening `Maintainer decision: takeover`.",
		);
	// A takeover trusts no commit metadata, which a fork forges, so the head itself must have passed.
	if (clearance.uncleared !== null)
		throw new ReviewRefusal(`a maintainer took it over, but its head ${clearance.uncleared}`);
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
/**
 * Whether `quest check` finds nothing in `tree`, its quests or its quest.toml: a repair that fixed one finding but left
 * another would only drop again. Skill stubs are left out, since they follow the repository's pinned Quest, not the
 * watcher's.
 */
function repaired(root: string, tree: string): boolean {
	try {
		const read = committedSources(root, tree, null);
		const docs = read.sources.map((source) => parse(source.path, source.text));
		return check(docs, read.exists).length === 0 && manifestProblems(committedRoot(root, tree)).length === 0;
	} catch {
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
	if (!conflict && (runner || timeout)) {
		if (record.retried) throw new Handback("the unchanged retry also failed");
		return { kind: "retry", head, reason: runner?.failure ?? "queue checks timed out" };
	}
	await read(root, ["fetch", "--quiet", "--no-tags", baseRemote({ repository }), base.sha, head]);
	const log = conflict ? "" : readFileSync(removal.log, "utf8");
	// A base that opts in removes an epic the merge empties, which `quest check` reports as unsized, link or not.
	const relink = log.includes(`: ${DANGLING}: /`) || log.includes(`: ${UNSIZED}`);
	if ((conflict || relink) && !contains(root, base.sha, head)) {
		const merged = mergeBase(root, head, base.sha);
		const edited = "head" in merged && merged.pruned.length + merged.emptied.length > 0;
		// A generate pass would merge and prune the same tree again, so it must not publish a repair that failed here.
		if (edited && !repaired(root, merged.tree)) throw new Handback(unrepaired(base));
		if ("head" in merged && (conflict || edited))
			return {
				kind: "merge",
				head: merged.head,
				reason: `merged ${base.ref} at ${base.sha} with the quest merge driver`,
			};
	}
	if (!generatedBy(state, number, head) || !contains(root, base.sha, head)) {
		const pass = generation(root, head, base.sha);
		if ("merge" in pass) {
			// Settling a generated-file conflict lets the merge prune, which the conflicted merge above never reached.
			if (pass.emptied.length > 0 && !repaired(root, pass.merge)) throw new Handback(unrepaired(base));
			if (!generator) throw new Handback("[land.generated] needs a configured generator sandbox");
			if (context.running) return;
			await refuseContributor(github, repository, entry, base.ref);
			const job: Running = {
				number,
				event: removal.event,
				done: regenerate(root, state, number, pass, generator, conflict).then(
					(next) => {
						job.result = next
							? {
									repair: {
										kind: "generate",
										head: next,
										reason: `regenerated ${pass.generated.paths.join(", ")} with the base's [land.generated] command`,
									},
								}
							: { error: new Handback("the generator made no changes") };
					},
					(error: unknown) => {
						job.result = { error };
					},
				),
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
		const attempts = (removal.failed?.attempts ?? 0) + 1;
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
	for (const file of readdirSync(state)) {
		const match = /^recovery-(\d+)\.json$/.exec(file);
		if (!match) continue;
		const number = Number(match[1]);
		const removal = readRemoval(state, number)!;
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
			const attempts = (removal.failed?.attempts ?? 0) + 1;
			removal.failed = { attempts, at: deps.now() };
			const exhausted = attempts >= COLLECTION_ATTEMPTS;
			if (exhausted && !removal.taken) {
				// Recovery itself kept failing: hand back, giving the comment attempts of its own.
				endPick(state, number, entry.enabledAt);
				removal.taken = "handback";
				removal.announcement = {
					text: `quest-land: handed back to the author after ${attempts} failed recovery attempts. ${quoted(String(error))}. Resolve it with /quest-iterate before requesting another merge.`,
					reason: removal.failure.reason,
				};
				delete removal.failed;
			} else if (exhausted) delete removal.announcement;
			save(path, removal);
			deps.warn(
				`quest-land: ${exhausted ? "set aside" : "will retry"} recovery for PR ${number} after attempt ${attempts}: ${String(error)}`,
			);
		}
	}
	lines.push(...(await advanceRed(github, repository, current, state, context, deps, queue)));
	return lines;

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
					removal.repair = await repair(github, context, state, removal, current, record);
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
				if (entry.repository !== repository && !entry.maintainerCanModify)
					throw new Handback("fork does not allow maintainer edits");
				if (kind === "generate" && live.headRefOid !== head)
					await refuseContributor(github, repository, entry, current.ref);
				saveCarry(state, number, pick, { before: entry.head, after: head });
				await publishHead(github, context.root, plan, entry, string(live.headRefOid), head, context.token, {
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
						: failure.reason;
			const action = reason === "unreviewed" ? "/quest-review" : "/quest-iterate";
			removal.taken = "handback";
			removal.announcement = {
				text: `quest-land: handed back to the author. ${quoted(error.message)}. Resolve it with ${action} before requesting another merge.`,
				reason,
			};
			lines.push(`handback ${number}`);
		}
	}
}

async function requeue(
	github: GitHub,
	entry: Pick<Entry, "number" | "id">,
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
	let unreviewed = held.signals.length > 0 ? null : await unreviewedProtected(github, pr, head);
	if (unreviewed !== null) {
		const replayed = generatedBy(state, number, head) ?? regeneratedFrom(root, head);
		unreviewed =
			"not" in replayed
				? `${unreviewed}; ${replayed.not}`
				: await unreviewedProtected(github, pr, head, replayed);
	}
	// Even a deterministic merge changes a contributor's head and needs a fresh security pass.
	const clearance =
		held.signals.length > 0 || unreviewed !== null ? null : await contributorClearance(github, pr, head);
	const uncleared = clearance === null || clearance.trusted ? null : clearance.uncleared;
	if (held.signals.length > 0 || unreviewed !== null || uncleared !== null) {
		// A workflow may have queued the head while the checks above ran, so act on the PR as it is now.
		pull = await readPull(github, id);
		if (string(pull.headRefOid) !== head) throw new Handback("head moved before it was re-enqueued");
		// A pick on another base since is a maintainer's, judged by that base's rules, so leave it.
		if (pull.state !== "OPEN" || string(pull.baseRefName) !== base)
			throw new Handback(`retargeted from ${base}, or closed, before it was re-enqueued`);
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
			if (error instanceof Refusal) throw new Handback(error.message);
			if (!(error instanceof GitHubGraphQLError) || error.types.some((type) => UNREFUSED.includes(type ?? "")))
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
 * File the release-gating suites the merge branch's scheduled runs found red ({@link scanRed}), then open and enqueue
 * each filing's pull request, and forget each filing that ended: its quest landed as filed, or its pull request closed.
 * Run history or membership that cannot be read is said, and files nothing.
 */
async function advanceRed(
	github: GitHub,
	repository: string,
	base: { ref: string; sha: string },
	state: string,
	context: Recovery,
	deps: GitHubDependencies,
	queue: QueueMode,
): Promise<string[]> {
	const isOpen = async (filing: RedFiling) => (await readPull(github, filing.id!)).state === "OPEN";
	let output: string[];
	try {
		output = await scanRed(github, repository, base, state, context, deps.now(), isOpen);
	} catch (error) {
		output = [`red unread: ${String(error)}`];
	}
	const red = readRed(state);
	const ended = new Set<RedFiling>();
	for (const filing of red.filings) {
		try {
			if (filing.done !== undefined) {
				const landed = tryGit(context.root, ["show", `${base.sha}:${filing.quest}`]);
				const filed = tryGit(context.root, ["show", `${filing.head}:${filing.quest}`]);
				if ((landed.status === 0 && landed.stdout === filed.stdout) || !(await isOpen(filing)))
					ended.add(filing);
				continue;
			}
			const name = suiteName(filing.suite);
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
				saveRed(state, red);
			}
			if (filing.id === undefined) {
				const source = `${repository.split("/")[0]}:${branch}`;
				const [open] = await github.all(
					`/repos/${repository}/pulls?head=${encodeURIComponent(source)}&state=open`,
				);
				const pull =
					open ??
					object(
						await (
							await github.request(`/repos/${repository}/pulls`, {
								body: {
									head: source,
									base: filing.base.ref,
									title: `quest land: file the red suite ${name}`,
									body: `A scheduled run on \`${filing.base.ref}\` failed the release-gating suite \`${name}\`. See \`${filing.quest}\` for the failing units, tests and runs. quest-land updates this PR when a later run finds a new failure.\n\n(written by quest-land)`,
								},
							})
						).json(),
					);
				filing.number = Number(pull.number);
				filing.id = string(pull.node_id);
				saveRed(state, red);
			}
			const entry = { id: filing.id, number: filing.number!, enabledAt: head };
			try {
				filing.done = await requeue(github, entry, head, filing.base.ref, "", queue, state, context.root);
				output.push(`red filed ${name} ${entry.number}`);
			} catch (error) {
				if (!(error instanceof Handback)) throw error;
				const held = error instanceof HeldRefusal;
				await post(github, { repository }, entry, error.message, held ? "held" : "refused", "quest-land");
				filing.done = held ? "held" : error.message;
				output.push(`red ${held ? "held" : "refused"} ${name} ${entry.number}`);
			}
			saveRed(state, red);
		} catch (error) {
			deps.warn(`quest-land: red filing of ${filing.quest} pending: ${String(error)}`);
		}
	}
	if (ended.size) saveRed(state, { ...red, filings: red.filings.filter((filing) => !ended.has(filing)) });
	return output;
}
