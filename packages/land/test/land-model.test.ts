// Exhaustive model check of the own queue's lifecycle, over the same decisions the queue and its recovery run.
import { expect, test } from "bun:test";
import { type EnqueueFacts, evaluatePr } from "@kixel-ai/quest-core/pr-policy";
import * as fc from "fast-check";
import {
	awaitsRunner,
	candidateFailure,
	nextPicks,
	noteFault,
	RUNNER_PAUSE,
	type RunnerFault,
	type RunnerHealth,
} from "../src/land-queue-kernel";

/** What a PR's code does to a build that runs it: `conflict` never merges onto the base. */
type Truth = "pass" | "fail" | "conflict";
type Cause = "conflict" | "checks" | "infrastructure" | { runner: string };

interface Pr {
	truth: Truth;
	/** `waiting` is the maintainer's or author's to act on, which `why` told them. */
	at: "armed" | "dropped" | "waiting" | "landed";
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
	active?: { members: number[]; retried: boolean; landing: boolean };
	suspects: { number: number; enabledAt: string }[];
	health: RunnerHealth;
	now: number;
	/** How much more the world may interfere: faults, flakes, pushes, dequeues, refusals, and re-arms. */
	budget: number;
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
	health: { seen: {} },
	now: 0,
	budget,
});

function steps(state: State): Step[] {
	const found: Step[] = [];
	const step = (name: string, own: boolean, change: (next: State) => void) => {
		if (!own && state.budget === 0) return;
		// Changes replace `suspects`, `health`, and a removal whole, so only these need a copy.
		const to: State = {
			...state,
			prs: state.prs.map((pr) => ({ ...pr })),
			active: state.active && { ...state.active },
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
		if (next.active?.members.includes(number)) next.active = undefined;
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
				if (members.length > 0) next.active = { members, retried: false, landing: false };
			});
	} else if (active.landing) {
		step("land", true, (next) => {
			for (const number of active.members) next.prs[number]!.at = "landed";
			next.active = undefined;
		});
		for (const number of active.members)
			step(`restore refused ${number}`, false, (next) => {
				wait(next, number, "restore_refused");
				next.prs[number]!.unlanded = true;
			});
	} else {
		const fail = (next: State, cause: Cause) => {
			const decision = candidateFailure(active.members.length, cause !== "checks", active.retried);
			if (decision === "retry") {
				next.active!.retried = true;
				return;
			}
			next.active = undefined;
			if (decision === "drop") drop(next, active.members[0]!, cause);
			else next.suspects = active.members.map((number) => ({ number, enabledAt: state.prs[number]!.enabledAt }));
		};
		if (active.members.every((number) => state.prs[number]!.truth === "pass"))
			step("pass", true, (next) => {
				next.active!.landing = true;
			});
		else step("fail", true, (next) => fail(next, "checks"));
		step("flake", false, (next) => fail(next, "checks"));
		step("infrastructure", false, (next) => fail(next, "infrastructure"));
		for (const runner of ["ci-1", "ci-2"]) step(`fault ${runner}`, false, (next) => fail(next, { runner }));
	}

	for (const [number, pr] of state.prs.entries()) {
		const { removal } = pr;
		if (removal && !awaitsRunner(state.health, removal.requeuing, now)) {
			if (removal.requeuing)
				step(`requeue ${number}`, true, (next) => {
					Object.assign(next.prs[number]!, { at: "armed", removal: undefined, enabledAt: `${pr.enabledAt}+` });
				});
			else
				step(`recover ${number}`, true, (next) => {
					const { cause } = removal;
					if (typeof cause === "object") {
						const fault = { runner: cause.runner, failure: "setup", number, event: `${number} ${removal.at}` };
						const noted = noteFault(state.health, { ...fault, at: iso(removal.at) }, now);
						next.health = noted.health;
						if (noted.called) return;
					}
					if (cause === "conflict" || cause === "checks" || pr.retried) return wait(next, number, "handed_back");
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
			if (building && pr.at !== "armed") refuse(id, `#${number} builds without a pick`);
			if (pr.unlanded && pr.at !== "waiting") refuse(id, `#${number} came back before its branch moved`);
			if ((pr.at === "dropped") !== (pr.removal !== undefined) || (pr.at === "waiting") !== (pr.why !== undefined))
				refuse(id, `#${number} is out of the queue with no record of why`);
		}
		const paused = health.paused !== undefined && Date.parse(health.paused.until) > now;
		for (const { name, to } of graph.edges[id]!) {
			seen.add(name.replace(/ \d+$/, ""));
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
			if (at === "armed" && truth === "pass" && !lands.has(id)) refuse(id, `#${number} is stranded in the queue`);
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
			"build",
			"dequeue",
			"fail",
			"fault ci-1",
			"fault ci-2",
			"flake",
			"infrastructure",
			"land",
			"land while paused",
			"pass",
			"push",
			"recover",
			"requeue",
			"requeuing while paused",
			"restore refused",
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
				expect(called !== undefined).toBe(pair && recent(first));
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
