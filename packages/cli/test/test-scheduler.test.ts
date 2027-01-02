// Compare each scheduling wave to the transitive ordering implied by a generated manifest.
// The model has neither a gate queue nor phase state: fast tests are extra edges on main tests.
import { expect, spyOn, test } from "bun:test";
import { parseQuestManifest } from "@kixel-ai/quest-core/manifest-parse";
import * as fc from "fast-check";
import { gate } from "../src/ci/gate";
import { planBatch } from "../src/ci/test-batch";
import { schedulePlan } from "../src/ci/test-plan";
import {
	abort,
	admit,
	ask,
	canBackfill,
	demote,
	enqueue,
	finish,
	nextJob,
	type Outcome,
	release,
	scheduler,
} from "../src/ci/test-scheduler";
import type { Unit } from "../src/ci/test-types";
import * as signals from "../src/sys/interrupt";
import { admittedEnv } from "./gate-shared";
import { posix, repository, runIn, task } from "./test-shared";

const dag = fc.array(
	fc.record({
		fast: fc.boolean(),
		parents: fc.array(fc.boolean()),
		fails: fc.boolean(),
		hit: fc.boolean(),
		cpus: fc.integer({ min: 1, max: 4 }),
		/** Whether the gate sizes it as heavy once it asks, whatever it declares. */
		peaks: fc.boolean(),
	}),
	{ minLength: 1, maxLength: 12 },
);

test("DAG waves obey phases, queue heavy requests in order beside one light one, and drain on failure or interrupt", () => {
	fc.assert(
		fc.property(
			dag,
			fc.boolean(),
			fc.boolean(),
			fc.option(fc.nat(12)),
			fc.array(fc.nat()),
			(nodes, phases, failFast, interrupt, choices) => {
				const names = nodes.map((_, i) => `t${i}`);
				const after = nodes.map(({ fast, parents }, i) =>
					names.slice(0, i).filter((_, j) => parents[j] && (!fast || nodes[j]!.fast)),
				);
				const parsed = parseQuestManifest(
					nodes
						.map(
							({ fast, cpus }, i) => `[tests.${names[i]}]
tier="pr"
run="x"
cpus=${cpus}
phase="${fast ? "fast" : "main"}"
after=${JSON.stringify(after[i])}
`,
						)
						.join(""),
				);
				if (!parsed.ok) throw new Error(parsed.problems.join("\n"));
				const tasks = parsed.manifest.tasks;
				const units: Unit[] = tasks.map((task) => ({ task, name: task.name, member: null, digest: null }));
				const graph = schedulePlan(
					{ phases, tier: "pr", only: null },
					{
						tasks,
						units,
						kept: new Set(names),
						messages: [],
						selections: units.map((unit) => [unit]),
						chosenUnits: new Map(units.map((unit) => [unit.name, [unit]])),
						taskProducers: new Map(tasks.map((t) => [t.name, new Set(t.after)])),
						unitProducers: new Map(units.map((unit) => [unit, new Set(unit.task.after)])),
					},
					new Map(),
				);
				const needs = nodes.map(({ fast }, i) =>
					units.filter((u, j) => after[i]!.includes(u.name) || (phases && !fast && nodes[j]!.fast)),
				);
				const ended = new Map<Unit, Outcome>();
				const launched = new Set<Unit>();
				let state = scheduler(failFast);
				let stopped = false;
				let step = 0;
				for (;;) {
					for (const unit of graph.scheduled) {
						const i = units.indexOf(unit);
						const job = nextJob(state, graph, unit);
						if (!job) continue;
						expect(ended.has(unit) || launched.has(unit)).toBe(false);
						if (job.kind === "skip") {
							expect(needs[i]!.some((u) => ended.has(u) && ended.get(u) !== "passed")).toBe(true);
							ended.set(unit, "skipped");
							state = finish(state, unit, "skipped");
							continue;
						}
						expect(stopped).toBe(false);
						expect(needs[i]!.every((u) => ended.get(u) === "passed")).toBe(true);
						if (job.kind !== "prepare") throw new Error("a test cannot be omitted");
						if (nodes[i]!.hit) {
							ended.set(unit, "passed");
							state = finish(state, unit, "passed");
						} else {
							launched.add(unit);
							state = enqueue(state, planBatch(job.units, null));
						}
					}
					const before = state.waiting.length;
					for (let next = ask(state); next !== state; next = ask(state)) {
						const added = next.waiting.filter((b) => !state.waiting.includes(b));
						expect(added).toHaveLength(1);
						const asked = added[0]!;
						// Either waiting was empty, a light batch took the light slot, or a heavy batch took the empty heavy slot.
						const hadHeavy = state.waiting.some((b) => !canBackfill(state, b));
						const hadLight = state.waiting.some((b) => canBackfill(state, b));
						expect(state.waiting.length === 0 || (canBackfill(state, asked) ? !hadLight : !hadHeavy)).toBe(true);
						state = next;
						const originalBackfill = asked.backfill;
						if (nodes[units.indexOf(asked.units[0]!)]!.peaks) state = demote(state, asked);
						// Pure transition: never mutates the Batch object in place.
						expect(asked.backfill).toBe(originalBackfill);
					}
					// A light request is always the last, and the only one.
					expect(state.waiting.slice(0, -1).some((b) => canBackfill(state, b))).toBe(false);
					// Nothing that may ask is left behind: a free light slot pulls any ready light batch, and a free heavy slot
					// pulls a heavy batch at the head of ready.
					if (!state.waiting.some((b) => canBackfill(state, b)))
						expect(state.ready.some((b) => canBackfill(state, b))).toBe(false);
					if (!state.waiting.some((b) => !canBackfill(state, b)))
						expect(state.ready[0] === undefined || canBackfill(state, state.ready[0])).toBe(true);
					if (!state.waiting.length) expect(state.ready).toHaveLength(0);
					if (before > state.waiting.length) throw new Error("asking dropped a request");
					expect(new Set([...state.admitted, ...state.ready, ...state.waiting].flatMap((b) => b.units))).toEqual(
						launched,
					);
					expect(state.active).toEqual(launched);
					expect(state.outcomes).toEqual(ended);
					if (!launched.size) break;
					if (step === interrupt) {
						state = abort(state);
						stopped = true;
					}
					const choice = choices[step++] ?? 0;
					if (step > 2 * nodes.length) throw new Error("no progress");
					// The host holds a lease only for the first heavy request and the light one.
					const held = state.waiting.filter((b, i) => i === 0 || canBackfill(state, b));
					if (held.length && !stopped && (state.admitted.length === 0 || choice % 2 === 0)) {
						state = admit(state, held[(choice >> 1) % held.length]!);
						continue;
					}
					const batch = state.admitted.length ? state.admitted[choice % state.admitted.length]! : state.waiting[0]!;
					const unit = batch.units[0]!;
					const outcome = stopped ? "cancelled" : nodes[units.indexOf(unit)]!.fails ? "failed" : "passed";
					ended.set(unit, outcome);
					launched.delete(unit);
					if (failFast && outcome === "failed") {
						stopped = true;
						for (const queued of state.ready)
							for (const other of queued.units) {
								launched.delete(other);
								ended.set(other, "cancelled");
							}
					}
					state = finish(release(state, batch), unit, outcome);
					expect(state.stopping).toBe(stopped);
				}
				expect(state.waiting).toHaveLength(0);
				expect(state.ready).toHaveLength(0);
				expect(state.admitted).toHaveLength(0);
				if (!stopped) expect(ended.size).toBe(nodes.length);
			},
		),
		{ seed: 20270101, numRuns: 500 },
	);
});

test.if(posix)(
	"interrupt drains an admitted batch, a waiter and a queued batch without admitting another",
	async () => {
		const dir = repository({ "quest.toml": ["a", "b", "c"].map((name) => task(name, "exit 42")).join("") });
		const interrupt = { ...signals.canceller(), close() {} };
		const listen = spyOn(signals, "interrupts").mockReturnValue(interrupt);
		const aborted: boolean[] = [];
		try {
			const result = await runIn(
				dir,
				{ all: true },
				admittedEnv(),
				undefined,
				undefined,
				undefined,
				async (command, options) => {
					const run = options!.run!;
					aborted.push(run.cancel.signal.aborted);
					if (aborted.length === 1) {
						// Admission synchronously asks for the second batch, which triggers the interrupt below.
						run.admitted();
						return signals.cancelled(run.cancel.signal);
					}
					if (aborted.length === 2) interrupt.stop("SIGTERM");
					// Let the real gate return the status of each already-cancelled request.
					return gate(command, options);
				},
			);
			expect(aborted).toEqual([false, false, true]);
			expect(result.code).toBe(143);
			expect(result.stderr).toContain("quest: 3 cancelled");
			expect(result.stderr.match(/ started\n/g)).toHaveLength(1);
		} finally {
			listen.mockRestore();
		}
	},
);

test("demote is pure, unblocks the next light batch across async yield boundaries, and allows H2 to claim its heavy slot beside Q1", async () => {
	// 1. Pure scheduler reducer: H2 asks beside Q1 when only Q1 is waiting and H2 heads ready; Q2 still precedes H2.
	const parsed = parseQuestManifest(
		[
			'[tests.h1]\ntier="pr"\nrun="x"\ncpus=4\nphase="main"\n',
			'[tests.h2]\ntier="pr"\nrun="x"\ncpus=4\nphase="main"\n',
			'[tests.q1]\ntier="pr"\nrun="x"\ncpus=1\nphase="fast"\n',
			'[tests.q2]\ntier="pr"\nrun="x"\ncpus=1\nphase="fast"\n',
		].join(""),
	);
	if (!parsed.ok) throw new Error(parsed.problems.join("\n"));
	const byName = new Map(
		parsed.manifest.tasks.map((t) => [
			t.name,
			planBatch([{ task: t, name: t.name, member: null, digest: null }], null),
		]),
	);
	const [h1, h2, q1, q2] = [byName.get("h1")!, byName.get("h2")!, byName.get("q1")!, byName.get("q2")!];

	let s = scheduler(false);
	for (const b of [h1, h2, q1]) s = enqueue(s, b);
	// ready = [q1, h1, h2]
	s = ask(s);
	expect(s.waiting).toEqual([q1]);
	// Only q1 is waiting and h1 is at the front of ready -> h1 claims the heavy waiter slot ahead of q1.
	s = ask(s);
	expect(s.waiting).toEqual([h1, q1]);
	// Admit h1 while q1 still waits -> h2 claims the heavy waiter slot beside q1.
	s = admit(s, h1);
	expect(s.waiting).toEqual([q1]);
	s = ask(s);
	expect(s.waiting).toEqual([h2, q1]);

	// Pure demote does not mutate q1.backfill or the prior scheduler state.
	const beforeDemote = s;
	const afterDemote = demote(beforeDemote, q1);
	expect(q1.backfill).toBe(true);
	expect(canBackfill(beforeDemote, q1)).toBe(true);
	expect(canBackfill(afterDemote, q1)).toBe(false);
	// Now q2 can take the freed light slot.
	const withQ2 = ask(enqueue(afterDemote, q2));
	expect(withQ2.waiting).toEqual([h2, q1, q2]);

	// 2. Async yield before heavy() still unblocks the next light batch without waiting for the heavy batch.
	const dir = repository({
		"quest.toml":
			task("prepare", "true", 'phase = "fast"') +
			task("build", "true") +
			task("profiled", "true", 'phase = "fast"\nafter = ["prepare"]') +
			task("quick", "true", 'phase = "fast"\nafter = ["prepare"]'),
	});
	let releaseBuild!: () => void;
	const buildGate = new Promise<void>((resolve) => {
		releaseBuild = resolve;
	});
	const asked: string[] = [];
	const order: string[] = [];
	const result = await runIn(
		dir,
		{ all: true, phases: false },
		admittedEnv(),
		undefined,
		undefined,
		undefined,
		async (_, options) => {
			const name = options!.profileKey!.slice("task:".length);
			asked.push(name);
			if (name === "prepare") {
				options!.run!.admitted();
				order.push(name);
				return 0;
			}
			if (name === "build") {
				await buildGate;
				options!.run!.admitted();
				order.push(name);
				return 0;
			}
			if (name === "profiled") {
				// Yield asynchronously BEFORE calling heavy() (simulating async work/retry before sizing).
				await new Promise((resolve) => setTimeout(resolve, 10));
				const turn = options!.run!.heavy?.();
				expect(turn).toBeDefined();
				await turn;
				options!.run!.admitted();
				order.push(name);
				return 0;
			}
			// `quick` must be requested while `build` is still held, proving async demotion invoked request()!
			options!.run!.admitted();
			order.push(name);
			releaseBuild();
			return 0;
		},
	);
	expect(result.code, result.stderr).toBe(0);
	expect(asked).toEqual(["prepare", "build", "profiled", "quick"]);
	expect(order).toEqual(["prepare", "quick", "build", "profiled"]);
});
