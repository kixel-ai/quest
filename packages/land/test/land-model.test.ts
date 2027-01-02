// Exhaustive model check of the own queue's lifecycle, over the same decisions the queue and its recovery run.
import { expect, test } from "bun:test";
import { type EnqueueFacts, evaluatePr } from "@kixel-ai/quest-core/pr-policy";
import * as fc from "fast-check";
import {
	awaitsRunner,
	emptiedSplits,
	nextPicks,
	noteFault,
	promotionDecision,
	type QueueMachineHead,
	RUNNER_PAUSE,
	type RunnerFault,
	type RunnerHealth,
	removalRecoveryDecision,
	singletons,
	timedOutBeforeStart,
	transitionQueue,
	unlistedProgress,
	unsaidProgress,
} from "../src/land-queue-kernel";

/** What a PR's code does to a build that runs it: `conflict` never merges onto the base. */
type Truth = "pass" | "fail" | "conflict";
type Cause = "conflict" | "checks" | "infrastructure" | { runner: string };

interface Pr {
	truth: Truth;
	/** `waiting` is the maintainer's or author's to act on, which `why` told them. */
	at: "armed" | "dropped" | "waiting" | "landed" | "quarantined";
	why?: "handed_back" | "dequeued" | "pushed" | "restore_refused";
	/** The current pick, and how many a person has made. */
	enabledAt: string;
	arms: number;
	/** Whether the branch is stuck on the queue's unlanded commit. */
	unlanded: boolean;
	/** Whether this pick spent its one unchanged retry. */
	retried: boolean;
	removal?: { cause: Cause; at: number; requeuing: boolean };
}

interface State {
	prs: Pr[];
	active?: {
		members: number[];
		retried: boolean;
		landing: boolean;
		/** The base push has not happened, happened, or the landing began restoring after it was refused. */
		outcome: "pending" | "succeeded" | "failed";
		heads?: QueueMachineHead[];
		settled?: number[];
		lostPushes?: number;
		lostStalled?: boolean;
	};
	suspects: { number: number; enabledAt: string }[];
	ended: number[];
	recovery?: { attempts: number; at: number };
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
const iso = (at: number) => new Date(at).toISOString();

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

const initial = (truths: Truth[], budget: number): State => ({
	prs: truths.map((truth) => ({
		truth,
		at: "armed",
		enabledAt: "pick 0",
		arms: 0,
		unlanded: false,
		retried: false,
	})),
	suspects: [],
	ended: [],
	health: { seen: {} },
	now: 0,
	budget,
	restarted: false,
});

function steps(state: State): Step[] {
	const found: Step[] = [];
	const reduce = (next: State, event: Parameters<typeof transitionQueue>[1]) => {
		const result = transitionQueue(
			{
				active: next.active && { ...next.active },
				suspects: next.suspects,
				ended: next.ended,
				recovery: next.recovery,
			},
			event,
		);
		next.suspects = result.state.suspects;
		const outcome = next.active?.outcome ?? state.active?.outcome ?? "pending";
		next.active = result.state.active && { ...result.state.active, outcome };
		next.ended = result.state.ended ?? [];
		next.recovery = result.state.recovery;
		return result.effects;
	};
	const step = (name: string, own: boolean, change: (next: State) => void) => {
		if (!own && state.budget === 0) return;
		// Changes replace `suspects`, `health`, and a removal whole, so only these need a copy.
		const to: State = {
			...state,
			prs: state.prs.map((pr) => ({ ...pr })),
			active: state.active && { ...state.active },
			ended: [...state.ended],
			recovery: state.recovery && { ...state.recovery },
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
		// `ownPass` abandons a candidate one of whose picks ended, and `giveUp` one it cannot land.
		if (next.active?.members.includes(number)) {
			for (const member of next.active.members)
				if (next.prs[member]!.at === "quarantined") next.prs[member]!.at = "waiting";
			next.active = undefined;
		}
	};
	const { active, now } = state;

	if (!active) {
		const eligible = state.prs.flatMap(({ at, enabledAt }, number) => (at === "armed" ? [{ number, enabledAt }] : []));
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
					reduce(next, { type: "build", members });
					next.active!.outcome = "pending";
				}
			});
	} else if (active.landing) {
		// Each durable landing operation is its own edge. This exposes a restart after one head moved or one restore
		// refusal instead of hiding the sequence inside an atomic model step.
		for (const number of active.members) {
			if (
				active.outcome === "failed" ||
				state.prs[number]!.at === "quarantined" ||
				active.heads?.some((head) => head.number === number)
			)
				continue;
			step(`head move ${number}`, true, (next) =>
				reduce(next, { type: "head_move", head: { number, ref: `topic-${number}`, from: "from", to: "to" } }),
			);
		}
		if (active.outcome === "pending" && (active.heads?.length ?? 0) === active.members.length)
			step("base push", true, (next) => {
				reduce(next, { type: "base_push", reached: true });
				next.active!.outcome = "succeeded";
			});
		for (const number of active.members) {
			if (
				state.prs[number]!.at !== "armed" ||
				!active.heads?.some((head) => head.number === number) ||
				(active.outcome !== "pending" && active.outcome !== "failed")
			)
				continue;
			step(`restore refused ${number}`, false, (next) => {
				reduce(next, { type: "restore_refused", number });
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
				!active.heads?.some((head) => head.number === number)
			)
				continue;
			if (active.settled?.includes(number)) continue;
			step(`settle member ${number}`, true, (next) => {
				reduce(next, { type: "settle_member", number });
				next.prs[number]!.at = "landed";
			});
		}
		for (const head of active.heads ?? [])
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
			(active.heads?.length ?? 0) === 0 &&
			active.members.some((number) => state.prs[number]!.at === "armed" || state.prs[number]!.at === "quarantined")
		)
			step("resume landing", true, (next) => {
				reduce(next, { type: "resume" });
				expect(next.active?.landing).toBe(false);
				if (next.active) next.active.outcome = "pending";
				if (next.prs.some((pr) => pr.at === "quarantined")) {
					for (const pr of next.prs) if (pr.at === "quarantined") pr.at = "waiting";
					reduce(next, { type: "abandon" });
				}
			});
	} else {
		const fail = (next: State, cause: Cause) => {
			next.active = { members: [...active.members], retried: active.retried, landing: false, outcome: active.outcome };
			const [effect] = reduce(next, {
				type: "fail",
				infrastructure: cause !== "checks",
				suspects: active.members.map((number) => ({ number, enabledAt: state.prs[number]!.enabledAt })),
			});
			if (effect?.type === "drop") drop(next, active.members[0]!, cause);
		};
		if (active.members.every((number) => state.prs[number]!.truth === "pass"))
			step("pass", true, (next) => {
				reduce(next, { type: "pass" });
				next.active!.outcome = "pending";
			});
		else step("fail", true, (next) => fail(next, "checks"));
		step("flake", false, (next) => fail(next, "checks"));
		step("infrastructure", false, (next) => fail(next, "infrastructure"));
		for (const runner of ["ci-1", "ci-2"]) step(`fault ${runner}`, false, (next) => fail(next, { runner }));
		if ((active.lostPushes ?? 0) < 2)
			step("lost push", false, (next) => reduce(next, { type: "lost_push", pushes: (active.lostPushes ?? 0) + 1 }));
		else if (!active.lostStalled)
			step("lost stall", true, (next) =>
				reduce(next, { type: "lost_push", pushes: active.lostPushes!, stalled: true }),
			);
		else step("lost recovered", false, (next) => reduce(next, { type: "lost_recovered", pushes: active.lostPushes! }));
	}

	for (const [number, pr] of state.prs.entries()) {
		const { removal } = pr;
		if (removal && !awaitsRunner(state.health, removal.requeuing, now)) {
			if (removal.requeuing) {
				step(`requeue failure ${number}`, false, (next) => {
					const [effect] = reduce(next, {
						type: "recovery_failure",
						outage: false,
						now: next.now,
						maxAttempts: 3,
					});
					expect(effect?.type).toBe("recovery_retry");
				});
				step(`requeue ${number}`, true, (next) => {
					Object.assign(next.prs[number]!, { at: "armed", removal: undefined, enabledAt: `${pr.enabledAt}+` });
					reduce(next, { type: "recovery_clear" });
				});
			} else
				step(`recover ${number}`, true, (next) => {
					const { cause } = removal;
					if (typeof cause === "object") {
						const fault = { runner: cause.runner, failure: "setup", number, event: `${number} ${removal.at}` };
						const noted = noteFault(state.health, { ...fault, at: iso(removal.at) }, now);
						next.health = noted.health;
						if (noted.called) return;
					}
					const decision = removalRecoveryDecision(
						cause === "conflict",
						false,
						typeof cause === "object",
						false,
						true,
						pr.retried,
					);
					if (decision === "handback" || decision === "repair") return wait(next, number, "handed_back");
					if (decision === "wait") return;
					next.prs[number]!.retried = true;
					next.prs[number]!.removal = { ...removal, requeuing: true };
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

	// Time passes on its own while a pause is waited out, and otherwise only as the world chooses.
	const paused = awaitsRunner(state.health, false, now);
	step("tick", paused, (next) => {
		next.now += TICK;
	});
	return found;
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
				const key = JSON.stringify(to);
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

/** The states from which the queue's own steps alone can reach one that is `done`. */
function settles({ states, edges }: Graph, done: (state: State) => boolean): Set<number> {
	const back: number[][] = states.map(() => []);
	for (const [id, out] of edges.entries()) for (const { own, to } of out) if (own) back[to]!.push(id);
	const found = new Set(states.flatMap((state, id) => (done(state) ? [id] : [])));
	for (const id of found) for (const previous of back[id]!) found.add(previous);
	return found;
}

const TRUTHS: Truth[] = ["pass", "fail", "conflict"];
const scenarios = (size: number): Truth[][] =>
	size === 0 ? [[]] : scenarios(size - 1).flatMap((rest) => TRUTHS.map((truth) => [...rest, truth]));

/** Every invariant the queue owes, checked on each reachable state and step. */
function verify(graph: Graph, seen: Set<string>): void {
	const refuse = (id: number, why: string): never => {
		throw new Error(`${why}: ${JSON.stringify(graph.states[0]!.prs.map(({ truth }) => truth))} ${trace(graph, id)}`);
	};
	for (const [id, { prs, active, health, now }] of graph.states.entries()) {
		for (const [number, pr] of prs.entries()) {
			const building = active?.members.includes(number) ?? false;
			if ((pr.at === "landed" || (building && active!.landing)) && pr.truth !== "pass")
				refuse(id, `#${number} lands without passing its gates`);
			if (building && !["armed", "quarantined", "landed"].includes(pr.at))
				refuse(id, `#${number} builds without a pick`);
			if (pr.unlanded && !["waiting", "quarantined"].includes(pr.at))
				refuse(id, `#${number} came back before its branch moved`);
			if (pr.at === "quarantined" && !graph.states[id]!.ended.includes(number))
				refuse(id, `#${number} was quarantined without being retained in ended state`);
			if (
				(pr.at === "dropped") !== (pr.removal !== undefined) ||
				["waiting", "quarantined"].includes(pr.at) !== (pr.why !== undefined)
			)
				refuse(id, `#${number} is out of the queue with no record of why`);
		}
		const paused = health.paused !== undefined && Date.parse(health.paused.until) > now;
		for (const { name, to } of graph.edges[id]!) {
			seen.add(name.replace(/ \d+$/, ""));
			// The queue keeps the same members in order until the whole candidate leaves.
			const next = graph.states[to]!.active;
			if (
				active &&
				next &&
				(active.members.length !== next.members.length ||
					active.members.some((number, i) => number !== next.members[i]))
			)
				refuse(to, "a transition changed the active candidate's members");
			if (!paused) continue;
			if (active?.landing && name === "land") seen.add("land while paused");
			for (const [number, { removal }] of graph.states[to]!.prs.entries())
				if (removal?.requeuing && !prs[number]!.removal?.requeuing)
					refuse(to, `#${number} goes back to a failing runner during its pause`);
		}
		for (const [number, { removal }] of prs.entries())
			if (paused && removal?.requeuing) {
				seen.add("requeuing while paused");
				if (!graph.edges[id]!.some(({ name }) => name === `requeue ${number}`))
					refuse(id, `the pause strands #${number}'s requeue`);
			}
	}
	for (const number of graph.states[0]!.prs.keys()) {
		// Left alone, a queued pick that passes lands, and any other lands or comes back to its author.
		const lands = settles(graph, ({ prs }) => prs[number]!.at === "landed");
		const ends = settles(graph, ({ prs }) => ["landed", "waiting"].includes(prs[number]!.at));
		for (const [id, { prs }] of graph.states.entries()) {
			const { at, truth } = prs[number]!;
			if (at === "armed" && truth === "pass" && !lands.has(id)) {
				refuse(id, `#${number} is stranded in the queue`);
			}
			if (!ends.has(id)) refuse(id, `#${number} is silently lost`);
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
			"infrastructure",
			"lost push",
			"lost recovered",
			"lost stall",
			"pass",
			"push",
			"recover",
			"requeue",
			"requeue failure",
			"requeuing while paused",
			"restart landing",
			"restore refused",
			"resume landing",
			"settle",
			"settle member",
			"tick",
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
	const state = { suspects: [] as { number: number; enabledAt: string }[] };
	let result = transitionQueue(state, { type: "build", members: [1, 2] });
	expect(result.effects).toEqual([]);
	result = transitionQueue(result.state, { type: "fail", infrastructure: true });
	expect(result.effects).toEqual([{ type: "retry", numbers: [1, 2] }]);
	expect(result.state.active?.retried).toBe(true);
	result = transitionQueue(result.state, { type: "fail", infrastructure: true });
	expect(result.effects).toEqual([{ type: "bisect", numbers: [1, 2] }]);
	expect(result.state.active).toBeUndefined();
	result = transitionQueue(
		{ active: { members: [3], retried: false, landing: false }, suspects: [] },
		{ type: "pass" },
	);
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
	let state = transitionQueue(
		{ active: { members: [1, 2], retried: false, landing: false }, suspects: [] },
		{ type: "pass" },
	).state;
	state = transitionQueue(state, { type: "head_move", head: { number: 1, ref: "topic-1", from: "a", to: "b" } }).state;
	const beforePush = transitionQueue(state, { type: "settle_member", number: 1 }).state;
	expect(beforePush.active?.settled).toEqual([]);
	state = transitionQueue(state, { type: "base_push", reached: true }).state;
	state = transitionQueue(state, { type: "settle_member", number: 1 }).state;
	// A process restart rehydrates this exact reducer state and can continue with member 2.
	const restarted = JSON.parse(JSON.stringify(state)) as typeof state;
	expect(restarted.active?.landing).toBe(true);
	expect(restarted.active?.heads).toEqual([{ number: 1, ref: "topic-1", from: "a", to: "b" }]);
	expect(restarted.active?.settled).toEqual([1]);
	const restored = transitionQueue(restarted, { type: "head_restore", number: 1 }).state;
	expect(restored.active?.heads).toEqual([]);
	expect(restored.active?.members).toEqual([1, 2]);
	const refused = transitionQueue(restarted, { type: "restore_refused", number: 1 }).state;
	expect(refused.ended).toContain(1);
	const refusedAfterRestart = JSON.parse(JSON.stringify(refused)) as typeof refused;
	expect(refusedAfterRestart.ended).toContain(1);
});

test("lost pushes are reducer state across retry, stall, and recovery", () => {
	let state = transitionQueue({ suspects: [] }, { type: "build", members: [1], lostPushes: 0 }).state;
	state = transitionQueue(state, { type: "lost_push", pushes: 1 }).state;
	expect(state.active).toMatchObject({ lostPushes: 1, lostStalled: false });
	state = transitionQueue(state, { type: "lost_push", pushes: 1, stalled: true }).state;
	expect(state.active).toMatchObject({ lostPushes: 1, lostStalled: true });
	state = transitionQueue(state, { type: "lost_recovered", pushes: 1 }).state;
	expect(state.active).toMatchObject({ lostPushes: 1, lostStalled: false });
});

test("recovery retry attempts and cooldown are reducer state", () => {
	let state = transitionQueue({ suspects: [] }, { type: "recovery_failure", outage: false, now: 0, maxAttempts: 3 });
	expect(state.effects).toEqual([{ type: "recovery_retry", numbers: [] }]);
	state = transitionQueue(state.state, { type: "recovery_failure", outage: true, now: 1, maxAttempts: 3 });
	expect(state.state.recovery).toEqual({ attempts: 1, at: 1 });
	expect(state.effects).toEqual([{ type: "recovery_retry", numbers: [] }]);
	expect(transitionQueue(state.state, { type: "recovery_wait", now: 1, cooldown: 2 }).effects).toEqual([
		{ type: "recovery_wait", numbers: [] },
	]);
	state = transitionQueue(state.state, { type: "recovery_failure", outage: false, now: 2, maxAttempts: 3 });
	state = transitionQueue(state.state, { type: "recovery_failure", outage: false, now: 3, maxAttempts: 3 });
	expect(state.effects).toEqual([{ type: "recovery_handback", numbers: [] }]);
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
