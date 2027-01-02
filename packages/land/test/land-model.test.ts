// Exhaustive model check of the own queue's lifecycle, over the same decisions the queue and its recovery run.
import { expect, test } from "bun:test";
import { type EnqueueFacts, evaluatePr } from "@kixel-ai/quest-core/pr-policy";
import * as fc from "fast-check";
import { IDLE_DELAY } from "../src/land-daemon";
import { LOST_PUSH_GRACE, LOST_PUSH_RETRIES } from "../src/land-queue";
import {
	awaitsRunner,
	emptiedSplits,
	lostPushDecision,
	nextPicks,
	noteFault,
	type PickKey,
	promotionDecision,
	type QueueActiveState,
	type QueueMachineEvent,
	type RecoveryEvent,
	type RecoveryProgress,
	RUNNER_PAUSE,
	type RunnerFault,
	type RunnerHealth,
	removalRecoveryDecision,
	singletons,
	timedOutBeforeStart,
	transitionQueue,
	transitionRecovery,
	unexpectedEffect,
	unlistedProgress,
	unsaidProgress,
} from "../src/land-queue-kernel";

/** What a PR's code does to a build that runs it: `conflict` never merges onto the base. */
type Truth = "pass" | "fail" | "conflict";
type Cause = "conflict" | "checks" | "timeout_before_start" | "transient" | { runner: string };

interface Promotion {
	versioned: boolean;
	body: string;
	main: string;
	stable: string;
	release: string;
}

interface Pr {
	truth: Truth;
	/** `waiting` is the maintainer's or author's to act on, which `why` told them. */
	at: "armed" | "dropped" | "waiting" | "landed" | "quarantined";
	why?: "handed_back" | "dequeued" | "pushed" | "restore_refused" | "promotion_stale";
	/** The current pick, and how many a person has made. */
	enabledAt: string;
	arms: number;
	/** Whether the branch is stuck on the queue's unlanded commit. */
	unlanded: boolean;
	/** Whether this pick spent its one unchanged retry. */
	retried: boolean;
	removal?: { cause: Cause; at: number; requeuing: boolean };
	/** Per-PR recovery publication retries and cooldown, matching `Removal.failed` in production. */
	recovery?: RecoveryProgress;
	/** Promotion preview inputs when this PR is a release promotion. */
	promotion?: Promotion;
}

interface ModelActive extends QueueActiveState<number> {
	/** The base push has not happened, happened, or the landing began restoring after it was refused. */
	outcome: "pending" | "succeeded" | "failed";
}

interface State {
	prs: Pr[];
	active?: ModelActive;
	suspects: PickKey[];
	ended: PickKey[];
	health: RunnerHealth;
	now: number;
	/** How much more the world may interfere: faults, flakes, pushes, dequeues, refusals, and re-arms. */
	budget: number;
	/** A daemon restart snapshot, which must preserve every reducer-held landing field. */
	restarted: boolean;
}

interface Step {
	name: string;
	/** Whether the queue takes this step on its own, with every build truthful and no one interfering. */
	own: boolean;
	to: State;
}

const BATCH = 2;
/** Far above any scenario's bounded graph, so a pause or retry without end fails rather than hangs. */
const MAX_STATES = 50_000;
/** Fine enough for two faults to fall inside, on, and outside the breaker's window. */
const TICK = RUNNER_PAUSE / 2;
/** Bounded recovery publication attempts for the model (same contract as `COLLECTION_ATTEMPTS`). */
const MODEL_RECOVERY_ATTEMPTS = 2;
const iso = (at: number) => new Date(at).toISOString();

const PROMO_HEADING = "Verified main `A` against stable `S` with latest release `none`";
const PROMO_BODY = `<!-- quest-preview -->\n${PROMO_HEADING}\n\n- lib → 1.0.0\n<!-- /quest-preview -->`;

const promotionAllowed = (pr: Pr): boolean => {
	if (!pr.promotion) return true;
	const { versioned, body, main, stable, release } = pr.promotion;
	const first = promotionDecision(versioned, body, main, stable);
	if (first !== "read-release") return first === "allow";
	return promotionDecision(versioned, body, main, stable, release) === "allow";
};

/** Whether `quest pr ready` queues a PR the queue ejected as `restore_refused`, by the shared policy. */
const rearms = (unlanded: boolean): boolean => {
	const head = unlanded ? "a".repeat(40) : "b".repeat(40);
	const facts: EnqueueFacts = {
		state: "open",
		draft: false,
		head,
		branch: "quest/m0/work",
		author: { login: "writer", access: "write" },
		body: "",
		title: "fix: x",
		files: [{ path: "src/a.ts", previous: null, change: "modified", added: "" }],
		routine: null,
		tracked: true,
		inBase: true,
		queued: true,
		gated: true,
		ambiguousMethod: false,
		optOut: null,
		mergeQueue: null,
		autoMerge: null,
		mergeable: "mergeable",
		holds: [],
		starterHold: null,
		abandoned: false,
		waits: [],
		locked: false,
		afkUnsure: 0,
		checks: { state: "success", passed: 2, failing: [], pending: [], expected: [] },
		landingStopped: { reason: "restore_refused", actor: "quest-land", at: iso(0), head: "a".repeat(40), rerun: false },
		reviewRecord: { state: "current", head, localReview: true, askFirst: [] },
		reviewDecision: null,
		decisions: "clear",
		signals: [],
		threads: [],
		resolvesThreads: false,
	} as unknown as EnqueueFacts;
	return evaluatePr(facts, "cli_auto_enqueue").action === "land";
};
const REARMS = { stuck: rearms(true), moved: rearms(false) };

const initial = (truths: Truth[], budget: number, promotions?: (Promotion | undefined)[]): State => ({
	prs: truths.map((truth, index) => ({
		truth,
		at: "armed",
		enabledAt: "pick 0",
		arms: 0,
		unlanded: false,
		retried: false,
		...(promotions?.[index] ? { promotion: promotions[index] } : {}),
	})),
	suspects: [],
	ended: [],
	health: { seen: {} },
	now: 0,
	budget,
	restarted: false,
});

const recoveryWaiting = (recovery: RecoveryProgress | undefined, now: number): boolean =>
	recovery !== undefined &&
	transitionRecovery(recovery, { type: "wait", now, cooldown: IDLE_DELAY }).effect?.type === "wait";

function steps(state: State): Step[] {
	const found: Step[] = [];
	const reduce = (next: State, event: QueueMachineEvent<ModelActive>) => {
		const result = transitionQueue(
			{
				active: next.active,
				suspects: next.suspects,
				ended: next.ended,
			},
			event,
			(number) => ({ number, enabledAt: next.prs[number]!.enabledAt }),
		);
		next.suspects = result.state.suspects;
		next.active = result.state.active;
		next.ended = result.state.ended ?? [];
		return result.effects;
	};
	const reduceRecovery = (pr: Pr, event: RecoveryEvent) => {
		const result = transitionRecovery(pr.recovery, event);
		pr.recovery = result.state;
		return result.effect;
	};
	const step = (name: string, own: boolean, change: (next: State) => void) => {
		if (!own && state.budget === 0) return;
		// Changes replace `suspects`, `health`, and a removal whole, so only these need a copy.
		const to: State = {
			...state,
			prs: state.prs.map((pr) => ({
				...pr,
				recovery: pr.recovery && { ...pr.recovery },
				promotion: pr.promotion && { ...pr.promotion },
			})),
			active: state.active && { ...state.active },
			ended: [...state.ended],
			budget: own ? state.budget : state.budget - 1,
		};
		change(to);
		found.push({ name, own, to });
	};
	const drop = (next: State, number: number, cause: Cause) => {
		const pr = next.prs[number]!;
		pr.at = "dropped";
		pr.removal = { cause, at: next.now, requeuing: false };
	};
	const wait = (next: State, number: number, why: Pr["why"]) => {
		const pr = next.prs[number]!;
		pr.at = "waiting";
		pr.why = why;
		pr.removal = undefined;
		pr.recovery = undefined;
		// `ownPass` abandons a candidate one of whose picks ended, and `giveUp` one it cannot land.
		if (next.active?.members.includes(number)) {
			for (const member of next.active.members)
				if (next.prs[member]!.at === "quarantined") next.prs[member]!.at = "waiting";
			next.active = undefined;
		}
	};
	const { active, now } = state;

	if (!active) {
		for (const [number, pr] of state.prs.entries()) {
			if (pr.at === "armed" && !promotionAllowed(pr))
				step(`promotion refused ${number}`, true, (next) => wait(next, number, "promotion_stale"));
		}
		const eligible = state.prs.flatMap((pr, number) =>
			pr.at === "armed" && promotionAllowed(pr) ? [{ number, enabledAt: pr.enabledAt }] : [],
		);
		if (eligible.length > 0)
			step("build", true, (next) => {
				const { suspects, picks } = nextPicks(eligible, state.suspects);
				next.suspects = suspects;
				const members: number[] = [];
				for (const { number } of picks) {
					if (members.length >= BATCH) break;
					if (state.prs[number]!.truth !== "conflict") members.push(number);
					// One behind another pick waits to lead a later candidate, which proves whom it conflicts with.
					else if (members.length === 0) drop(next, number, "conflict");
				}
				if (members.length > 0) {
					reduce(next, { type: "build", active: { members, outcome: "pending" } });
				}
			});
	} else if (active.landing) {
		const landing = active.landing;
		const promoStale = active.members.some((number) => !promotionAllowed(state.prs[number]!));
		// Each durable landing operation is its own edge. This exposes a restart after one head moved or one restore
		// refusal instead of hiding the sequence inside an atomic model step.
		for (const number of active.members) {
			if (
				active.outcome === "failed" ||
				state.prs[number]!.at === "quarantined" ||
				landing.heads.some((head) => head.number === number)
			)
				continue;
			step(`head move ${number}`, true, (next) =>
				reduce(next, { type: "head_move", head: { number, ref: `topic-${number}`, from: "from", to: "to" } }),
			);
		}
		if (active.outcome === "pending" && landing.heads.length === active.members.length) {
			if (promoStale)
				step("promotion give up", true, (next) => {
					reduce(next, { type: "base_push", reached: false });
					next.active!.outcome = "failed";
				});
			else
				step("base push", true, (next) => {
					reduce(next, { type: "base_push", reached: true });
					next.active!.outcome = "succeeded";
				});
		}
		for (const number of active.members) {
			if (
				state.prs[number]!.at !== "armed" ||
				!landing.heads.some((head) => head.number === number) ||
				(active.outcome !== "pending" && active.outcome !== "failed")
			)
				continue;
			step(`restore refused ${number}`, false, (next) => {
				reduce(next, { type: "restore_refused", pick: { number, enabledAt: state.prs[number]!.enabledAt } });
				next.active!.outcome = "failed";
				next.prs[number]!.at = "quarantined";
				next.prs[number]!.why = "restore_refused";
				next.prs[number]!.unlanded = true;
			});
		}
		for (const number of active.members) {
			if (
				active.outcome !== "succeeded" ||
				state.prs[number]!.at !== "armed" ||
				!landing.heads.some((head) => head.number === number)
			)
				continue;
			if (landing.settled.includes(number)) continue;
			step(`settle member ${number}`, true, (next) => {
				reduce(next, { type: "settle_member", number });
				next.prs[number]!.at = "landed";
			});
		}
		for (const head of landing.heads)
			if (active.outcome !== "succeeded")
				step(`head restore ${head.number}`, true, (next) => {
					reduce(next, { type: "base_push", reached: false });
					reduce(next, { type: "head_restore", number: head.number });
					next.active!.outcome = "failed";
				});
		if (
			active.outcome === "succeeded" &&
			active.members.every((number) => ["landed", "quarantined"].includes(state.prs[number]!.at))
		)
			step("settle", true, (next) => {
				for (const number of active.members)
					if (next.prs[number]!.at === "quarantined") next.prs[number]!.at = "waiting";
				reduce(next, { type: "abandon" });
			});
		if (!state.restarted)
			step("restart landing", true, (next) => {
				next.restarted = true;
				next.ended = JSON.parse(JSON.stringify(next.ended));
				const reached = state.active?.outcome === "succeeded";
				reduce(next, { type: "restart", reached });
				if (next.active) next.active.outcome = reached ? "succeeded" : "failed";
			});
		if (
			active.outcome === "failed" &&
			landing.heads.length === 0 &&
			active.members.some((number) => state.prs[number]!.at === "armed" || state.prs[number]!.at === "quarantined")
		)
			step("resume landing", true, (next) => {
				reduce(next, { type: "resume" });
				if (next.active?.landing !== undefined) throw new Error("resume left active.landing defined");
				if (next.active) next.active.outcome = "pending";
				if (next.prs.some((pr) => pr.at === "quarantined") || promoStale) {
					for (const pr of next.prs) if (pr.at === "quarantined") pr.at = "waiting";
					reduce(next, { type: "abandon" });
				}
			});
	} else {
		const fail = (next: State, cause: Cause) => {
			const [effect] = reduce(next, {
				type: "fail",
				infrastructure: cause !== "checks",
			});
			if (effect?.type === "drop") drop(next, active.members[0]!, cause);
		};
		const promoStale = active.members.some((number) => !promotionAllowed(state.prs[number]!));
		if (promoStale)
			step("promotion give up", true, (next) => {
				reduce(next, { type: "abandon" });
			});
		else if (active.members.every((number) => state.prs[number]!.truth === "pass"))
			step("pass", true, (next) => {
				reduce(next, { type: "pass" });
				next.active!.outcome = "pending";
			});
		else step("fail", true, (next) => fail(next, "checks"));
		step("flake", false, (next) => fail(next, "checks"));
		step("timeout before start", false, (next) => fail(next, "timeout_before_start"));
		step("transient fault", false, (next) => fail(next, "transient"));
		const runners =
			"ci-1" in state.health.seen ||
			state.health.paused?.runner === "ci-1" ||
			state.prs.some((pr) => typeof pr.removal?.cause === "object" && pr.removal.cause.runner === "ci-1")
				? ["ci-1", "ci-2"]
				: ["ci-1"];
		for (const runner of runners) step(`fault ${runner}`, false, (next) => fail(next, { runner }));
		const pushes = active.lost?.pushes ?? 0;
		const grace = LOST_PUSH_GRACE * 60_000;
		// Verify non-silent and pre-grace checks wait rather than retrying or stalling.
		if (
			lostPushDecision(false, grace, grace, pushes, LOST_PUSH_RETRIES) !== "wait" ||
			lostPushDecision(true, grace - 1, grace, pushes, LOST_PUSH_RETRIES) !== "wait"
		)
			throw new Error("lostPushDecision failed to wait before grace or while a run exists");
		const lost = lostPushDecision(true, grace, grace, pushes, LOST_PUSH_RETRIES);
		if (lost === "retry") step("lost push", false, (next) => reduce(next, { type: "lost_push", pushes: pushes + 1 }));
		else if (lost === "stall" && !active.lost?.stalled)
			step("lost stall", true, (next) => reduce(next, { type: "lost_push", pushes, stalled: true }));
		else if (active.lost?.stalled)
			step("lost recovered", false, (next) => reduce(next, { type: "lost_recovered", pushes }));
	}

	let cooling = false;
	for (const [number, pr] of state.prs.entries()) {
		const { removal } = pr;
		const waiting = recoveryWaiting(pr.recovery, now);
		if (waiting) cooling = true;
		if (removal && !awaitsRunner(state.health, removal.requeuing, now) && !waiting) {
			if (removal.requeuing) {
				step(`requeue failure ${number}`, false, (next) => {
					const effect = reduceRecovery(next.prs[number]!, {
						type: "failure",
						outage: false,
						now: next.now,
						maxAttempts: MODEL_RECOVERY_ATTEMPTS,
					});
					if (effect?.type === "handback") wait(next, number, "handed_back");
					else if (effect?.type !== "retry") throw new Error(`unexpected recovery effect: ${effect?.type}`);
				});
				step(`requeue outage ${number}`, false, (next) => {
					const before = next.prs[number]!.recovery?.attempts ?? 0;
					const effect = reduceRecovery(next.prs[number]!, {
						type: "failure",
						outage: true,
						now: next.now,
						maxAttempts: MODEL_RECOVERY_ATTEMPTS,
					});
					if (effect?.type !== "retry" || (next.prs[number]!.recovery?.attempts ?? 0) !== before)
						throw new Error("outage recovery failure mutated attempts or handed back");
				});
				step(`requeue ${number}`, true, (next) => {
					Object.assign(next.prs[number]!, { at: "armed", removal: undefined, enabledAt: `${pr.enabledAt}+` });
					reduceRecovery(next.prs[number]!, { type: "clear" });
				});
			} else {
				const { cause } = removal;
				const transientReady = now - removal.at >= IDLE_DELAY;
				const preview = removalRecoveryDecision(
					cause === "conflict",
					cause === "timeout_before_start",
					typeof cause === "object" || cause === "transient",
					cause === "transient",
					transientReady,
					pr.retried,
				);
				if (preview === "wait") cooling = true;
				else
					step(`recover ${number}`, true, (next) => {
						if (typeof cause === "object") {
							const fault = { runner: cause.runner, failure: "setup", number, event: `${number}:${pr.enabledAt}` };
							const noted = noteFault(state.health, { ...fault, at: iso(removal.at) }, now);
							next.health = noted.health;
							if (noted.called) return;
						}
						const decision = removalRecoveryDecision(
							cause === "conflict",
							cause === "timeout_before_start",
							typeof cause === "object" || cause === "transient",
							cause === "transient",
							now - removal.at >= IDLE_DELAY,
							pr.retried,
						);
						if (decision === "handback" || decision === "repair") return wait(next, number, "handed_back");
						if (decision === "wait") return;
						next.prs[number]!.retried = true;
						next.prs[number]!.removal = { ...removal, requeuing: true };
					});
			}
		}
		const landedAlready =
			active?.landing !== undefined && active.outcome === "succeeded" && active.members.includes(number);
		if (pr.at === "armed" && !landedAlready && pr.promotion && promotionAllowed(pr)) {
			if (pr.promotion.release === "none")
				step(`promotion drift release ${number}`, false, (next) => {
					next.prs[number]!.promotion!.release = "v1 (#1)";
				});
			if (pr.promotion.body !== "")
				step(`promotion drift body ${number}`, false, (next) => {
					next.prs[number]!.promotion!.body = "";
				});
		}
		if (pr.at === "armed") step(`dequeue ${number}`, false, (next) => wait(next, number, "dequeued"));
		if (pr.at !== "landed")
			step(`push ${number}`, false, (next) => {
				wait(next, number, "pushed");
				next.prs[number]!.unlanded = false;
			});
		if (pr.at === "waiting" && (pr.unlanded ? REARMS.stuck : REARMS.moved))
			step(`arm ${number}`, false, (next) => {
				const arms = pr.arms + 1;
				Object.assign(next.prs[number]!, {
					at: "armed",
					why: undefined,
					enabledAt: `pick ${arms}`,
					arms,
					retried: false,
				});
			});
	}

	// Time passes on its own while a runner pause, transient fault cooldown, or recovery cooldown is waited out.
	const paused = awaitsRunner(state.health, false, now);
	const timeMatters =
		paused ||
		cooling ||
		Object.keys(state.health.seen).length > 0 ||
		state.prs.some((pr) => pr.removal !== undefined || pr.recovery !== undefined);
	if (timeMatters)
		step("tick", paused || cooling, (next) => {
			next.now += TICK;
		});
	return found;
}

/**
 * Time-translation canonicalization: every clock rule depends only on elapsed differences from `now`, so states that
 * differ only by a uniform shift of `now` and all stored timestamps are bisimilar.
 */
function rebase(state: State): State {
	if (state.now === 0) return state;
	let origin = state.now;
	for (const pr of state.prs) {
		if (pr.removal && pr.removal.at < origin) origin = pr.removal.at;
		if (pr.recovery && pr.recovery.at < origin) origin = pr.recovery.at;
	}
	if (origin === 0) return state;
	for (const fault of Object.values(state.health.seen)) {
		const at = Date.parse(fault.at);
		if (at < origin) origin = at;
	}
	if (origin === 0) return state;
	if (state.health.paused) {
		const since = Date.parse(state.health.paused.since);
		if (since < origin) origin = since;
	}
	if (origin === 0) return state;
	state.now -= origin;
	for (const pr of state.prs) {
		if (pr.removal) pr.removal = { ...pr.removal, at: pr.removal.at - origin };
		if (pr.recovery) pr.recovery = { ...pr.recovery, at: pr.recovery.at - origin };
	}
	const seenEntries = Object.entries(state.health.seen);
	if (seenEntries.length > 0 || state.health.paused) {
		state.health = {
			seen: Object.fromEntries(
				seenEntries.map(([runner, fault]) => [runner, { ...fault, at: iso(Date.parse(fault.at) - origin) }]),
			),
			...(state.health.paused
				? {
						paused: {
							...state.health.paused,
							since: iso(Date.parse(state.health.paused.since) - origin),
							until: iso(Date.parse(state.health.paused.until) - origin),
						},
					}
				: {}),
		};
	}
	return state;
}

interface Graph {
	states: State[];
	edges: { name: string; own: boolean; to: number }[][];
	/** The first step into each state, to print a counterexample. */
	from: { state: number; name: string }[];
}

function explore(start: State): Graph {
	const states = [start];
	const ids = new Map([[JSON.stringify(start), 0]]);
	const edges: Graph["edges"] = [];
	const from: Graph["from"] = [{ state: -1, name: "" }];
	for (let id = 0; id < states.length; id++) {
		if (states.length > MAX_STATES) throw new Error(`the queue never settles: ${trace({ states, edges, from }, id)}`);
		edges.push(
			steps(states[id]!).map(({ name, own, to }) => {
				const key = JSON.stringify(rebase(to));
				let known = ids.get(key);
				if (known === undefined) {
					known = states.push(to) - 1;
					ids.set(key, known);
					from.push({ state: id, name });
				}
				return { name, own, to: known };
			}),
		);
	}
	return { states, edges, from };
}

function trace({ from }: Graph, id: number): string {
	const names: string[] = [];
	for (let at = id; at > 0; at = from[at]!.state) names.unshift(from[at]!.name);
	return names.join(" -> ");
}

/** Build reverse `own`-edge adjacency once per graph so `settles` reuses it across every PR check. */
function reverseOwn(graph: Graph): number[][] {
	const back: number[][] = Array.from({ length: graph.states.length }, () => []);
	for (let id = 0; id < graph.edges.length; id++) {
		for (const edge of graph.edges[id]!) if (edge.own) back[edge.to]!.push(id);
	}
	return back;
}

/** The states from which the queue's own steps alone can reach one that is `done`. */
function settles(states: State[], back: number[][], done: (state: State) => boolean): Uint8Array {
	const n = states.length;
	const found = new Uint8Array(n);
	const queue = new Int32Array(n);
	let tail = 0;
	for (let id = 0; id < n; id++) {
		if (done(states[id]!)) {
			found[id] = 1;
			queue[tail++] = id;
		}
	}
	for (let head = 0; head < tail; head++) {
		const prevs = back[queue[head]!]!;
		for (let i = 0; i < prevs.length; i++) {
			const prev = prevs[i]!;
			if (!found[prev]) {
				found[prev] = 1;
				queue[tail++] = prev;
			}
		}
	}
	return found;
}

const TRUTHS: Truth[] = ["pass", "fail", "conflict"];
const scenarios = (size: number): Truth[][] =>
	size === 0 ? [[]] : scenarios(size - 1).flatMap((rest) => TRUTHS.map((truth) => [...rest, truth]));

/** Independent specification for whether a promotion PR's preview is stale, so a broken `promotionDecision` fails verify(). */
const promotionStale = (pr: Pr): boolean =>
	pr.promotion !== undefined &&
	(pr.promotion.versioned
		? pr.promotion.release !== "none" || pr.promotion.body !== PROMO_BODY
		: pr.promotion.body.includes(" with latest release `") && pr.promotion.release !== "none");

/** Every invariant the queue owes, checked on each reachable state and step. */
function verify(graph: Graph, seen: Set<string>): void {
	const refuse = (id: number, why: string): never => {
		throw new Error(`${why}: ${JSON.stringify(graph.states[0]!.prs.map(({ truth }) => truth))} ${trace(graph, id)}`);
	};
	for (let id = 0; id < graph.states.length; id++) {
		const state = graph.states[id]!;
		const { prs, active, health, now } = state;
		for (let number = 0; number < prs.length; number++) {
			const pr = prs[number]!;
			const building = active?.members.includes(number) === true;
			if ((pr.at === "landed" || (building && active!.landing !== undefined)) && pr.truth !== "pass")
				refuse(id, `#${number} lands without passing its gates`);
			if (
				(pr.at === "landed" || (building && active!.landing !== undefined && active!.outcome === "succeeded")) &&
				promotionStale(pr)
			)
				refuse(id, `#${number} promotion landed with stale preview`);
			if (building && pr.at !== "armed" && pr.at !== "quarantined" && pr.at !== "landed")
				refuse(id, `#${number} builds without a pick`);
			if (pr.unlanded && pr.at !== "waiting" && pr.at !== "quarantined")
				refuse(id, `#${number} came back before its branch moved`);
			if (pr.at === "quarantined" && !state.ended.some((pick) => pick.number === number))
				refuse(id, `#${number} was quarantined without being retained in ended state`);
			if (
				(pr.at === "dropped") !== (pr.removal !== undefined) ||
				(pr.at === "waiting" || pr.at === "quarantined") !== (pr.why !== undefined)
			)
				refuse(id, `#${number} is out of the queue with no record of why`);
			if (
				pr.removal &&
				!pr.removal.requeuing &&
				pr.removal.cause === "transient" &&
				!pr.retried &&
				now - pr.removal.at < IDLE_DELAY
			)
				seen.add("transient wait");
			if (pr.recovery !== undefined && now - pr.recovery.at < IDLE_DELAY) seen.add("recovery wait");
		}
		const paused = health.paused !== undefined && Date.parse(health.paused.until) > now;
		const out = graph.edges[id]!;
		for (let ei = 0; ei < out.length; ei++) {
			const { name, to } = out[ei]!;
			const last = name.charCodeAt(name.length - 1);
			seen.add(last >= 48 && last <= 57 && name.charCodeAt(name.length - 2) === 32 ? name.slice(0, -2) : name);
			const nextState = graph.states[to]!;
			// The queue keeps the same members in order until the whole candidate leaves.
			const next = nextState.active;
			if (
				active &&
				next &&
				(active.members.length !== next.members.length ||
					active.members.some((number, i) => number !== next.members[i]))
			)
				refuse(to, "a transition changed the active candidate's members");
			for (let number = 0; number < nextState.prs.length; number++) {
				const nextPr = nextState.prs[number]!;
				const pr = prs[number]!;
				if (pr.removal && !pr.removal.requeuing && nextPr.removal?.requeuing) {
					if (pr.removal.cause === "transient") {
						if (!pr.retried && now - pr.removal.at < IDLE_DELAY)
							refuse(to, `#${number} retried transient fault before cooldown`);
						if (now - pr.removal.at >= IDLE_DELAY) seen.add("transient retry");
					} else if (pr.removal.cause === "timeout_before_start") {
						seen.add("timeout retry");
					}
				}
				if (pr.removal?.requeuing && nextPr.at === "waiting" && nextPr.why === "handed_back")
					seen.add("recovery handback");
				if (
					pr.recovery !== undefined &&
					now - pr.recovery.at < IDLE_DELAY &&
					(name === `requeue ${number}` || name === `requeue failure ${number}` || name === `requeue outage ${number}`)
				)
					refuse(to, `#${number} retried recovery during cooldown`);
			}
			if (!paused) continue;
			if (active?.landing && name === "base push") seen.add("land while paused");
			if (active?.landing && name === "settle") seen.add("settle while paused");
			for (let number = 0; number < nextState.prs.length; number++)
				if (nextState.prs[number]!.removal?.requeuing && !prs[number]!.removal?.requeuing)
					refuse(to, `#${number} goes back to a failing runner during its pause`);
		}
		for (let number = 0; number < prs.length; number++) {
			const pr = prs[number]!;
			if (paused && pr.removal?.requeuing) {
				seen.add("requeuing while paused");
				if (!recoveryWaiting(pr.recovery, now) && !out.some(({ name }) => name === `requeue ${number}`))
					refuse(id, `the pause strands #${number}'s requeue`);
			}
		}
	}
	const back = reverseOwn(graph);
	for (let number = 0; number < graph.states[0]!.prs.length; number++) {
		// Left alone, a queued pick that passes lands, and any other lands or comes back to its author.
		const lands = settles(graph.states, back, ({ prs }) => prs[number]!.at === "landed");
		const ends = settles(graph.states, back, ({ prs }) => {
			const at = prs[number]!.at;
			return at === "landed" || at === "waiting";
		});
		for (let id = 0; id < graph.states.length; id++) {
			const pr = graph.states[id]!.prs[number]!;
			if (pr.at === "armed" && pr.truth === "pass" && !promotionStale(pr) && !lands[id]) {
				refuse(id, `#${number} is stranded in the queue`);
			}
			if (!ends[id]) refuse(id, `#${number} is silently lost`);
		}
	}
}

test("only a push off the unlanded commit lets a restore-refused PR queue again", () => {
	expect(REARMS).toEqual({ stuck: false, moved: true });
});

test("no reachable queue state strands a pick, lands an unproven one, or requeues into a paused runner", () => {
	const seen = new Set<string>();
	for (const [size, budget] of [
		[3, 2],
		[2, 3],
	] as const)
		for (const truths of scenarios(size)) {
			verify(explore(initial(truths, budget)), seen);
		}
	const promo: Promotion = { versioned: true, body: PROMO_BODY, main: "A", stable: "S", release: "none" };
	for (const [truths, budget, promotions] of [
		[["pass"], 2, [promo]],
		[["pass", "pass"], 2, [promo, undefined]],
		[["pass"], 1, [{ ...promo, versioned: false }]],
	] as [Truth[], number, (Promotion | undefined)[]][]) {
		verify(explore(initial(truths, budget, promotions)), seen);
	}
	// The exploration is only worth its invariants if it reaches every transition, and work during a pause.
	expect([...seen].sort()).toEqual(
		[
			"arm",
			"base push",
			"build",
			"dequeue",
			"fail",
			"fault ci-1",
			"fault ci-2",
			"flake",
			"head move",
			"head restore",
			"land while paused",
			"lost push",
			"lost recovered",
			"lost stall",
			"pass",
			"promotion drift body",
			"promotion drift release",
			"promotion give up",
			"promotion refused",
			"push",
			"recover",
			"recovery handback",
			"recovery wait",
			"requeue",
			"requeue failure",
			"requeue outage",
			"requeuing while paused",
			"restart landing",
			"restore refused",
			"resume landing",
			"settle",
			"settle member",
			"settle while paused",
			"tick",
			"timeout before start",
			"timeout retry",
			"transient fault",
			"transient retry",
			"transient wait",
		].sort(),
	);
});

test("a dequeued or dropped suspect never holds up the picks behind it", () => {
	const eligible = [2, 3].map((number) => ({ number, enabledAt: "t" }));
	const suspects = [1, 2].map((number) => ({ number, enabledAt: "t" }));
	expect(nextPicks(eligible, suspects)).toEqual({ suspects: [eligible[0]!], picks: [eligible[0]!] });
	expect(nextPicks([eligible[1]!], suspects)).toEqual({ suspects: [], picks: [eligible[1]!] });
	// Armed again, it is another pick, which the failed batch never tested.
	expect(nextPicks([{ number: 1, enabledAt: "later" }, eligible[1]!], suspects).suspects).toEqual([]);
});

test("watcher progress keeps late removals and unsaid comments restart-safe", () => {
	const window = 8;
	const attempts = 3;
	expect(unlistedProgress(false, 7, window)).toBe("wait");
	expect(unlistedProgress(false, 8, window)).toBe("handle");
	expect(unsaidProgress(true, true, true, true, 0, attempts)).toBe("wait");
	expect(unsaidProgress(true, true, true, false, 0, attempts)).toBe("drop");
	expect(unsaidProgress(true, true, false, false, 0, attempts)).toBe("post");
	expect(unsaidProgress(true, true, false, false, attempts, attempts)).toBe("drop");
});

test("the production queue reducer emits retry, bisect, and landing effects", () => {
	const state = { suspects: [] as PickKey[] };
	let result = transitionQueue(state, { type: "build", active: { members: [1, 2] } });
	expect(result.effects).toEqual([]);
	result = transitionQueue(result.state, { type: "fail", infrastructure: true });
	expect(result.effects).toEqual([{ type: "retry", numbers: [1, 2] }]);
	expect(result.state.active?.infraRetried).toBe(true);
	result = transitionQueue(result.state, { type: "fail", infrastructure: true });
	expect(result.effects).toEqual([{ type: "bisect", numbers: [1, 2] }]);
	expect(result.state.active).toBeUndefined();
	result = transitionQueue({ active: { members: [3] }, suspects: [] }, { type: "pass" });
	expect(result.effects).toEqual([{ type: "land", numbers: [3] }]);
	result = transitionQueue(result.state, {
		type: "head_move",
		head: { number: 3, ref: "topic-3", from: "a", to: "b" },
	});
	expect(transitionQueue(result.state, { type: "restart", reached: false }).effects).toEqual([
		{ type: "restore", numbers: [3] },
	]);
	expect(transitionQueue(result.state, { type: "restart", reached: true }).effects).toEqual([
		{ type: "settle", numbers: [3] },
	]);
});

test("landing progress is restart-safe and only settles recorded members", () => {
	let state = transitionQueue({ active: { members: [1, 2] }, suspects: [] }, { type: "pass" }).state;
	state = transitionQueue(state, { type: "head_move", head: { number: 1, ref: "topic-1", from: "a", to: "b" } }).state;
	const beforePush = transitionQueue(state, { type: "settle_member", number: 1 }).state;
	expect(beforePush.active?.landing?.settled).toEqual([]);
	state = transitionQueue(state, { type: "base_push", reached: true }).state;
	state = transitionQueue(state, { type: "settle_member", number: 1 }).state;
	// A process restart rehydrates this exact reducer state and can continue with member 2.
	const restarted = JSON.parse(JSON.stringify(state)) as typeof state;
	expect(restarted.active?.landing).toBeDefined();
	expect(restarted.active?.landing?.heads).toEqual([{ number: 1, ref: "topic-1", from: "a", to: "b" }]);
	expect(restarted.active?.landing?.settled).toEqual([1]);
	const restored = transitionQueue(restarted, { type: "head_restore", number: 1 }).state;
	expect(restored.active?.landing?.heads).toEqual([]);
	expect(restored.active?.members).toEqual([1, 2]);
	const refused = transitionQueue(restarted, {
		type: "restore_refused",
		pick: { number: 1, enabledAt: "t0" },
	}).state;
	expect(refused.ended).toEqual([{ number: 1, enabledAt: "t0" }]);
	const refusedAfterRestart = JSON.parse(JSON.stringify(refused)) as typeof refused;
	expect(refusedAfterRestart.ended).toEqual([{ number: 1, enabledAt: "t0" }]);
});

test("lost pushes are reducer state across retry, stall, and recovery", () => {
	let state = transitionQueue({ suspects: [] }, { type: "build", active: { members: [1] } }).state;
	state = transitionQueue(state, { type: "lost_push", pushes: 1 }).state;
	expect(state.active?.lost).toEqual({ pushes: 1, stalled: false });
	state = transitionQueue(state, { type: "lost_push", pushes: 1, stalled: true }).state;
	expect(state.active?.lost).toEqual({ pushes: 1, stalled: true });
	state = transitionQueue(state, { type: "lost_recovered", pushes: 1 }).state;
	expect(state.active?.lost).toEqual({ pushes: 1, stalled: false });
});

test("transient failure cooldown, restore refusals, and unknown effect guard are reducer-owned", () => {
	let state = transitionQueue({ suspects: [] }, { type: "build", active: { members: [1, 2] } }).state;
	const waiting = transitionQueue(state, {
		type: "fail",
		infrastructure: true,
		transient: true,
		now: 1000,
		cooldown: IDLE_DELAY,
	});
	expect(waiting.effects).toEqual([{ type: "wait_transient", numbers: [1, 2] }]);
	expect(waiting.state.active?.transient).toEqual({ at: 1000 });
	const retried = transitionQueue(waiting.state, {
		type: "fail",
		infrastructure: true,
		transient: true,
		now: 1000 + IDLE_DELAY,
		cooldown: IDLE_DELAY,
	});
	expect(retried.effects).toEqual([{ type: "retry", numbers: [1, 2] }]);
	expect(retried.state.active?.infraRetried).toBe(true);
	expect(retried.state.active?.transient).toBeUndefined();

	state = transitionQueue({ active: { members: [1] }, suspects: [] }, { type: "pass" }).state;
	state = transitionQueue(state, { type: "head_move", head: { number: 1, ref: "topic-1", from: "a", to: "b" } }).state;
	const first = transitionQueue(state, {
		type: "restore_refusal",
		number: 1,
		now: 0,
		cooldown: IDLE_DELAY,
		maxAttempts: 2,
	});
	expect(first.effects).toEqual([]);
	expect(first.state.active?.landing?.heads[0]?.refused).toEqual({ count: 1, at: 0 });
	const insideCooldown = transitionQueue(first.state, {
		type: "restore_refusal",
		number: 1,
		now: IDLE_DELAY - 1,
		cooldown: IDLE_DELAY,
		maxAttempts: 2,
	});
	expect(insideCooldown.effects).toEqual([]);
	expect(insideCooldown.state.active?.landing?.heads[0]?.refused).toEqual({ count: 1, at: 0 });
	const quarantine = transitionQueue(insideCooldown.state, {
		type: "restore_refusal",
		number: 1,
		now: IDLE_DELAY,
		cooldown: IDLE_DELAY,
		maxAttempts: 2,
	});
	expect(quarantine.effects).toEqual([{ type: "quarantine", numbers: [1] }]);
	expect(quarantine.state.active?.landing?.heads[0]?.refused).toEqual({ count: 2, at: IDLE_DELAY });
	const bogus = { type: "bogus", numbers: [] };
	// @ts-expect-error unknown effects are rejected at compile time by `never` exhaustiveness
	expect(() => unexpectedEffect(bogus)).toThrow(/unexpected queue kernel effect/);
});

test("recovery retry attempts and cooldown are per-PR reducer state", () => {
	let step = transitionRecovery(undefined, { type: "failure", outage: false, now: 0, maxAttempts: 3 });
	expect(step.effect).toEqual({ type: "retry" });
	step = transitionRecovery(step.state, { type: "failure", outage: true, now: 1, maxAttempts: 3 });
	expect(step.state).toEqual({ attempts: 1, at: 1 });
	expect(step.effect).toEqual({ type: "retry" });
	expect(transitionRecovery(step.state, { type: "wait", now: 1, cooldown: 2 }).effect).toEqual({ type: "wait" });
	step = transitionRecovery(step.state, { type: "failure", outage: false, now: 2, maxAttempts: 3 });
	step = transitionRecovery(step.state, { type: "failure", outage: false, now: 3, maxAttempts: 3 });
	expect(step.effect).toEqual({ type: "handback" });
	expect(transitionRecovery(step.state, { type: "clear" }).state).toBeUndefined();
});

test("batch, emptied-tree, and never-started timeout decisions are pure", () => {
	const picks = [{ number: 1 }, { number: 2 }, { number: 3 }];
	expect(singletons(picks, ({ number }) => number === 3)).toEqual(picks.slice(0, 2));
	expect(
		emptiedSplits(["app/quest/m0/README.md"], ["app/quest/m0/child.md"], (readme, path) =>
			path.startsWith(readme.slice(0, -"README.md".length)),
		),
	).toBe(true);
	expect(timedOutBeforeStart([{ conclusion: "queued" }, { conclusion: "requested" }])).toBe(true);
	expect(timedOutBeforeStart([{ conclusion: "queued" }, { conclusion: "failure" }])).toBe(false);
});

test("two PRs' faults on one runner pause recovery in whichever order they are noted", () => {
	const minute = 60_000;
	const fault = fc.record({
		runner: fc.constantFrom("ci-1", "ci-2"),
		number: fc.integer({ min: 1, max: 3 }),
		minute: fc.integer({ min: 0, max: 60 }),
	});
	let paused = 0;
	fc.assert(
		fc.property(fault, fault, fc.integer({ min: 60, max: 90 }), (a, b, noted) => {
			const now = noted * minute;
			const note = (first: typeof a, second: typeof a) => {
				const of = ({ runner, number, minute: at }: typeof a): RunnerFault => ({
					runner,
					number,
					failure: "setup",
					event: `${number} ${at}`,
					at: iso(at * minute),
				});
				return noteFault(noteFault({ seen: {} }, of(first), now).health, of(second), now);
			};
			const recent = (first: typeof a) => noted - first.minute <= 30;
			const pair = a.runner === b.runner && a.number !== b.number && Math.abs(a.minute - b.minute) <= 30;
			for (const [first, second] of [
				[a, b],
				[b, a],
			] as const) {
				const { health, called } = note(first, second);
				expect(called !== undefined).toBe(pair && recent(first) && recent(second));
				if (!called) continue;
				paused++;
				expect(awaitsRunner(health, false, now)).toBe(true);
				expect(awaitsRunner(health, true, now)).toBe(false);
				expect(awaitsRunner(health, false, now + RUNNER_PAUSE)).toBe(false);
			}
		}),
		{ seed: 9, numRuns: 1_000 },
	);
	expect(paused).toBeGreaterThan(0);
});

test("an older fault noted late neither hides the newer one nor forgets another runner's", () => {
	const at = (minute: number) => iso(minute * 60_000);
	const note = (health: RunnerHealth, runner: string, number: number, minute: number) =>
		noteFault(health, { runner, failure: "setup", number, event: `${number}`, at: at(minute) }, 45 * 60_000);
	let health = note({ seen: {} }, "ci-2", 9, 44).health;
	health = note(health, "ci-1", 1, 40).health;
	health = note(health, "ci-1", 2, 5).health;
	expect(health.seen).toEqual({
		"ci-1": { number: 1, event: "1", at: at(40) },
		"ci-2": { number: 9, event: "9", at: at(44) },
	});
	expect(note(health, "ci-1", 3, 45).called?.numbers).toEqual([1, 3]);
});

test("a stale incoming runner fault cannot renew a pause", () => {
	const at = (minute: number) => iso(minute * 60_000);
	const now = 60 * 60_000;
	const first = noteFault({ seen: {} }, { runner: "ci-1", failure: "setup", number: 1, event: "one", at: at(50) }, now);
	const second = noteFault(
		first.health,
		{ runner: "ci-1", failure: "setup", number: 2, event: "two", at: at(20) },
		now,
	);
	expect(second.called).toBeUndefined();
});

test("a fault on another runner is not suppressed by an existing pause", () => {
	const now = 10 * 60_000;
	let health = noteFault(
		{ seen: {} },
		{ runner: "ci-1", failure: "setup", number: 1, event: "one", at: iso(8 * 60_000) },
		now,
	).health;
	health = noteFault(
		health,
		{ runner: "ci-2", failure: "setup", number: 8, event: "eight", at: iso(8 * 60_000) },
		now,
	).health;
	health = noteFault(
		health,
		{ runner: "ci-1", failure: "setup", number: 2, event: "two", at: iso(9 * 60_000) },
		now,
	).health;
	const other = noteFault(
		health,
		{ runner: "ci-2", failure: "setup", number: 3, event: "three", at: iso(11 * 60_000) },
		12 * 60_000,
	);
	expect(other.called?.runner).toBe("ci-2");
});

test("a promotion may land only while every preview input still matches", () => {
	const heading = "Verified main `A` against stable `S` with latest release `none`";
	const block = `<!-- quest-preview -->\n${heading}\n\n- lib → 1.0.0\n<!-- /quest-preview -->`;
	for (const versioned of [true, false]) {
		for (const main of ["A", "B"])
			for (const stable of ["S", "T"])
				for (const release of ["none", "v1 (#1)"]) {
					expect(promotionDecision(versioned, block, main, stable)).toBe("read-release");
					expect(promotionDecision(versioned, block, main, stable, release) === "allow").toBe(
						main === "A" && stable === "S" && release === "none",
					);
					for (const body of [block + block, block.replace("- lib → 1.0.0", ""), heading, ""]) {
						expect(promotionDecision(true, body, main, stable, release)).not.toBe("allow");
					}
				}
	}
	expect(promotionDecision(false, "cut", "A", "S")).toBe("allow");
});
