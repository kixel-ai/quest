// One coordinator round. The planner still decides what can run. Only the operations below may change state.
import { Refusal } from "@kixel-ai/quest-core/errors";
import type { LandingReceipt } from "@kixel-ai/quest-core/forge";
import { PLANNING } from "@kixel-ai/quest-core/pr-policy";
import { type Infer, s } from "@kixel-ai/quest-protocol/schema";
import { git } from "../../sys/git";
import type { Target } from "../claims";
import { fleet, type Pools, type ProbedHost, placements } from "../fleet";
import { NotOpen } from "../hold";
import { loopGuard, spillWaits } from "../loop";
import { dispatchAction, type NextAction, nextAction, reason } from "./action";
import { type Exclude, InvalidExclude } from "./exclude";

export const applyOutput = s.object({
	applied: s.array(
		s.union(
			s.object({ stage: s.literal("ff_pull"), from: s.string(), to: s.string() }),
			s.object({
				stage: s.literal("land"),
				pr: s.string(),
				head: s.string(),
				outcome: s.enum(["queued", "armed", "merged", "already_merged"]),
			}),
			s.object({ stage: s.literal("park"), pr: s.string(), lines: s.array(s.string()) }),
			s.object({ stage: s.literal("admit"), target: s.string(), host: s.string() }),
		),
	),
	dispatches: s.array(
		s.object({
			item: dispatchAction,
			host: s.string(),
			entry: s.whole,
			routeCommand: s.string(),
			/** This review may only run `quest review` there: no edit, build, or repository check. */
			readOnly: s.optional(s.literal(true)),
			env: s.optional(s.object({ QUEST_GATE_ADMIT_LEASE: s.string() })),
		}),
	),
	deferred: s.array(
		s.object({
			target: s.string(),
			reason: s.enum(["already_in_flight_in_loop", "busy", "no_eligible_host", "spillover_wait", "excluded"]),
			fleet: s.optional(fleet),
		}),
	),
	remaining: s.array(nextAction),
	errors: s.array(
		s.object({
			stage: s.enum(["loop", "ff_pull", "plan", "probe", "land", "park", "admit"]),
			code: s.string(),
			target: s.optional(s.string()),
			host: s.optional(s.string()),
			message: s.string(),
		}),
	),
});

type Report = Infer<typeof applyOutput>;

interface Operations {
	land(pr: string, head: string): Promise<LandingReceipt>;
	park(pr: string): Promise<string[]>;
	admit(at: ProbedHost): Promise<string | null | false>;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function clean(root: string): boolean {
	return git(root, ["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"]) === "";
}

/** Use the exact upstream tip the planner reads. An ahead or diverged checkout cannot stand in for that tip. */
function fastForward(root: string, at: Target, report: Report): void {
	const branch = at.up.github?.defaultBranch;
	if (!branch || git(root, ["branch", "--show-current"]) !== branch)
		throw new Error("run on the default branch or use --no-ff");
	const from = git(root, ["rev-parse", "HEAD"]);
	if (from === at.base) return;
	git(root, ["merge-base", "--is-ancestor", from, at.base]);
	git(root, ["merge", "--ff-only", "--quiet", at.base]);
	report.applied.push({ stage: "ff_pull", from, to: at.base });
}

/** Check ownership before even fetching, and again after the live reads before acting on the plan. */
export async function applyNext(
	root: string,
	{ ff, afk, exclude }: { ff: boolean; afk?: boolean; exclude?: Exclude },
	ops: Operations & {
		now?(): number;
		target(): Promise<Target>;
		read(at: Target): Promise<{
			actions: NextAction[];
			probes: ProbedHost[];
			pools: Pools | null;
			/** Each open PR's head branch, by the PR's URL. */
			branches: ReadonlyMap<string, string>;
		}>;
	},
): Promise<Report> {
	const guard = loopGuard(root);
	guard();
	const report: Report = { applied: [], dispatches: [], deferred: [], remaining: [], errors: [] };
	let stage: "ff_pull" | "plan" = ff ? "ff_pull" : "plan";
	const dirty = () => {
		report.errors.push({ stage: "ff_pull", code: "dirty", message: "fast-forward needs a clean checkout" });
		return report;
	};
	try {
		if (ff && !clean(root)) return dirty();
		const at = await ops.target();
		if (at.up.github) exclude?.within(at.up.github.repository);
		if (ff) {
			guard();
			if (!clean(root)) return dirty();
			fastForward(root, at, report);
		}
		stage = "plan";
		const { actions, probes, pools, branches } = await ops.read(at);
		const spill = (targets: ReadonlySet<string>) => spillWaits(root, targets, ops.now);
		await applyActions(report, actions, probes, guard, ops, { pools, afk, branches, exclude, spill });
	} catch (error) {
		if (error instanceof Refusal || error instanceof InvalidExclude) throw error;
		report.errors.push({ stage, code: "failed", message: message(error) });
	}
	return report;
}

/** A park that still needs a pick or was refused is a question. Keep its explanation with the draft. */
function askAboutPark(
	item: Extract<NextAction, { action: "dispatch_iterate" }>,
	why: string,
	afk: boolean,
): NextAction {
	const { size, arm, cohort, models, fleet, twoSeats, ...common } = item;
	return {
		...common,
		action: "ask_human",
		gates: null,
		afk: afk ? "hold" : null,
		reasons: [reason("stale_blocked_draft", why)],
	};
}

/**
 * Apply independent items in order. A failed operation never hides an earlier success or stops the next item.
 * Excluded PRs are set aside first, so nothing below can act on, count, wait for, or return one.
 */
export async function applyActions(
	report: Report,
	planned: readonly NextAction[],
	probes: readonly ProbedHost[],
	guard: () => ReadonlySet<string>,
	ops: Operations,
	{
		pools = null,
		afk = false,
		branches,
		exclude,
		spill,
	}: {
		afk?: boolean;
		pools?: Pools | null;
		branches?: ReadonlyMap<string, string>;
		exclude?: Exclude;
		/** Open the spillover clocks of these targets, retiring every other. */
		spill?: (targets: ReadonlySet<string>) => ReturnType<typeof spillWaits>;
	} = {},
): Promise<void> {
	const actions: NextAction[] = [];
	for (const action of planned) {
		if (action.pr !== null && exclude?.matches(action.pr, branches?.get(action.pr)))
			report.deferred.push({ target: action.pr, reason: "excluded" });
		else actions.push(action);
	}
	const targets = new Set(actions.flatMap((item) => ("models" in item ? [item.pr ?? item.quest!] : [])));
	let waits: Awaited<ReturnType<typeof spillWaits>> | undefined;
	try {
		waits = await spill?.(targets);
	} catch (error) {
		report.errors.push({
			stage: "loop",
			code: error instanceof Refusal ? "refused" : "failed",
			message: message(error),
		});
		report.remaining.push(...actions);
		return;
	}
	const { rank, count } = placements(probes, pools);
	const hosts = new Map(probes.map((at) => [at.host, at]));
	for (const { host, error } of probes)
		if (error !== null) report.errors.push({ stage: "probe", host, code: "failed", message: error });

	next: for (const [index, action] of actions.entries()) {
		const target = action.pr ?? action.quest!;
		let item: NextAction;
		try {
			item = rank(action, waits?.waitedMs(target));
		} catch (error) {
			report.errors.push({ stage: "plan", target, code: "failed", message: message(error) });
			report.remaining.push(action);
			continue;
		}
		if (
			item.judge.length ||
			(item.action === "dispatch_iterate" &&
				item.reasons.some(
					({ code }) => code === "caused_by" || code === "conventional_title" || code === "landing_stopped",
				))
		) {
			report.remaining.push(item);
			continue;
		}
		let stage: "loop" | "land" | "park" | "admit" = "loop";
		let host: string | undefined;
		let admitted = false;
		try {
			const inFlight = guard();
			if ((item.pr && inFlight.has(item.pr)) || (item.quest && inFlight.has(item.quest))) {
				await waits?.finish(target);
				report.deferred.push({ target, reason: "already_in_flight_in_loop" });
				continue;
			}
			if (item.action === "merge_candidate" && PLANNING.test(branches?.get(item.pr!) ?? "")) {
				// Its own loop lands a planning PR. This round cannot tell whether that is this one.
				report.remaining.push(item);
			} else if (item.action === "merge_candidate") {
				stage = "land";
				const landed = await ops.land(item.pr!, item.head!);
				report.applied.push({ stage, pr: target, ...landed });
			} else if (
				item.action === "dispatch_iterate" &&
				item.reasons.some(({ code }) => code === "stale_blocked_draft")
			) {
				stage = "park";
				const lines = await ops.park(item.pr!);
				if (lines.some((line) => line.startsWith("not landed:")))
					report.remaining.push(askAboutPark(item, lines.join("\n"), afk));
				else report.applied.push({ stage, pr: target, lines });
			} else if ("models" in item) {
				// Journal before trying the primary. A ready snapshot followed by a busy admission
				// is not recovery, and must not restart the clock.
				const held = item.fleet!.retryAfterMs !== undefined;
				if (held && waits) {
					await waits.begin(target);
					guard();
				}
				const { ranked } = item.fleet!;
				for (const placement of ranked) {
					const at = hosts.get(placement.host)!;
					if (at.probe === null) continue;
					if (host !== undefined) guard();
					host = placement.host;
					stage = "admit";
					const lease = await ops.admit(at);
					if (lease === false) {
						stage = "loop";
						continue;
					}
					const { entry, routeCommand, readOnly } = placement;
					count(host);
					report.applied.push({ stage, target, host });
					report.dispatches.push({
						item,
						host,
						entry,
						routeCommand,
						...(readOnly && { readOnly }),
						...(lease !== null && { env: { QUEST_GATE_ADMIT_LEASE: lease } }),
					});
					admitted = true;
					stage = "loop";
					await waits?.finish(target);
					continue next;
				}
				if (held) report.deferred.push({ target, reason: "spillover_wait", fleet: item.fleet! });
				else if (host === undefined && ranked.length) report.remaining.push(item);
				else report.deferred.push({ target, reason: host === undefined ? "no_eligible_host" : "busy" });
			} else report.remaining.push(item);
		} catch (error) {
			if (
				stage === "land" &&
				error instanceof NotOpen &&
				error.state === "MERGED" &&
				error.head === item.head &&
				error.url === item.pr
			) {
				report.applied.push({ stage, pr: target, head: error.head, outcome: "already_merged" });
			} else if (stage === "park" && item.action === "dispatch_iterate" && error instanceof Refusal) {
				report.remaining.push(askAboutPark(item, error.message, afk));
			} else {
				report.errors.push({
					stage,
					target,
					...(stage === "admit" && { host }),
					code: error instanceof Refusal ? "refused" : "failed",
					message: message(error),
				});
				if (stage === "loop") {
					report.remaining.push(...actions.slice(admitted ? index + 1 : index));
					return;
				}
				report.remaining.push(item);
			}
		}
	}
}
