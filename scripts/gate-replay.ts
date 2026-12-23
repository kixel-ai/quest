// Replay this host's logged `quest gate` runs through the gate's CPU budget.
//
//   bun scripts/gate-replay.ts [--cpus N] [--memory GiB] [--working-set] [directory]
//
// Reads every gate run in the host-runs log (`$XDG_STATE_HOME/quest/host-runs`, kept with host metrics on) and
// prints what they waited in the log and what they would have waited in the gate's queue, with this host's CPU budget
// and usable memory unless given, and for both schedules the most CPU and memory their running commands held at once
// and how long they held more than the host's logical CPUs or its usable memory. Runs arrive when they were logged
// arriving and run as long as they were logged running. The gate charges each command as `quest gate` does, from its
// own earlier runs as recorded when each ended, and admits through the gate's own `room` rule. Checks that land PRs
// (`context: land`) are admitted as priority gates are.
//
// The replay is open loop: a run never speeds up with fewer neighbours, and its agent never waits to send the next
// one, so too little room grows the queue without bound where real agents would slow down. It reads no stage, so
// finish work ranks with the rest. It leaves out the gate's wait for available memory and pressure, since the log keeps
// one peak per run rather than what the host had available: compare the memory the replayed schedule holds with the
// logged one's instead, which today's gate ran safely, as both count peaks that seldom coincide.
// Linux logs `memory.peak`, which counts file cache the gate's own working-set samples leave out, so a run's memory is
// its logged `peakWorkingSetBytes` where present and its `memory.peak` otherwise; `--working-set` replays only runs
// carrying one.

import { readFileSync } from "node:fs";
import { availableParallelism, cpus } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { LoggedGateRun } from "@kixel-ai/quest-core";
import {
	coldCharge,
	type Held,
	hostLimits,
	type Lane,
	type Limits,
	owner,
	room,
	sliceUser,
	usableMemory,
} from "../packages/cli/src/ci/gate";
import { charge, LIGHT_MS, light, RECENT_RUNS, RUN_AGE_MS, type Usage } from "../packages/cli/src/ci/gate-runs";
import { logDays, logDirectory } from "../packages/cli/src/pr/waits";

interface Run {
	start: number;
	/** When the logged gate admitted it. */
	admitted: number;
	ms: number;
	/** What the run held, where its gate measured it. */
	use: { cpu: number; memory: number } | undefined;
	/**
	 * The command, its repository, recipe, task, and units, standing in for the arguments, directory, and units `quest gate`
	 * keys its run history by, which the log leaves out: two tasks logged alike share a history here.
	 */
	key: string;
	priority: boolean;
	/** Whether it succeeded uncancelled. */
	ok: boolean;
	/** Whether the gate would record it: a success, or a run of at least LIGHT_MS. */
	teaches: boolean;
}

const { values, positionals } = parseArgs({
	options: {
		cpus: { type: "string" },
		memory: { type: "string" },
		"working-set": { type: "boolean", default: false },
	},
	allowPositionals: true,
});
const processors = Math.max(availableParallelism(), cpus().length);
// The limits a gate run from here would have, its `background.slice` cap included.
const host = hostLimits(processors, usableMemory(sliceUser(owner(process.env).unit)));
const limits: Limits = {
	cpu: values.cpus === undefined ? host.cpu : Number(values.cpus),
	memory: values.memory === undefined ? host.memory : Number(values.memory) * 2 ** 30,
};
const directory = positionals[0] ?? logDirectory("host-runs");

/** What this reads of a gate log line, whose kind it checks before the rest. */
type Entry = Pick<
	LoggedGateRun,
	"start" | "end" | "cpuMs" | "repository" | "command" | "recipe" | "task" | "crate" | "context" | "exit" | "cancelled"
> & {
	kind: string;
	admitted: string | null;
	peakWorkingSetBytes?: number | null;
	peakMemBytes: number | null;
};

const runs: Run[] = [];
for (const day of logDays(directory))
	for (const line of readFileSync(join(directory, `${day}.jsonl`), "utf8").split("\n")) {
		if (line === "") continue;
		let entry: Entry;
		try {
			entry = JSON.parse(line);
		} catch {
			continue; // A line cut short, as by a full disk.
		}
		if (entry.kind !== "gate" || entry.admitted === null) continue;
		if (values["working-set"] && typeof entry.peakWorkingSetBytes !== "number") continue;
		const memory: number | null = entry.peakWorkingSetBytes ?? entry.peakMemBytes;
		const start = Date.parse(entry.start);
		const admitted = Date.parse(entry.admitted);
		const ms = Date.parse(entry.end) - admitted;
		runs.push({
			start,
			admitted,
			ms,
			use: entry.cpuMs === null || memory === null || ms <= 0 ? undefined : { cpu: entry.cpuMs / ms, memory },
			key: JSON.stringify([entry.repository, entry.command, entry.recipe, entry.task, entry.crate]),
			priority: entry.context === "land",
			ok: entry.exit === 0 && !entry.cancelled,
			teaches: (entry.exit === 0 && !entry.cancelled) || ms >= LIGHT_MS,
		});
	}
runs.sort((a, b) => a.start - b.start);

/** One run as a schedule started it. */
interface Started {
	at: number;
	run: Run;
}

/**
 * What a schedule's running commands measured together: the most CPU and memory held at once, and the milliseconds
 * they held more than the host's logical CPUs or its usable memory.
 */
function load(started: Started[]) {
	const events = started
		.filter(({ run }) => run.use !== undefined)
		.flatMap(({ at, run }) => [
			{ at, ...run.use! },
			{ at: at + run.ms, cpu: -run.use!.cpu, memory: -run.use!.memory },
		])
		// An end before a start at the same moment, so a handoff never counts both.
		.sort((a, b) => a.at - b.at || a.memory - b.memory);
	const held = { cpu: 0, memory: 0 };
	const peak = { cpu: 0, memory: 0 };
	const over = { cpu: 0, memory: 0 };
	let last = events[0]?.at ?? 0;
	for (const { at, cpu, memory } of events) {
		if (held.cpu > processors) over.cpu += at - last;
		if (held.memory > limits.memory) over.memory += at - last;
		last = at;
		held.cpu += cpu;
		held.memory += memory;
		peak.cpu = Math.max(peak.cpu, held.cpu);
		peak.memory = Math.max(peak.memory, held.memory);
	}
	return { peak, over };
}

/** Every run started under the gate's `room` rule, with how long and how many waited. */
function replay() {
	// Each key's runs, as `quest gate` records them when they end.
	const history = new Map<string, (Usage & { at: number })[]>();
	const recent = (run: Run) => (history.get(run.key) ?? []).filter(({ at }) => at > run.start - RUN_AGE_MS);
	type Running = Started & { end: number; held: Held };
	// Every run started and not yet ended, soonest end first.
	let running: Running[] = [];
	const started: Started[] = [];
	const queue: { run: Run; lane: Lane; held: Held }[] = [];
	let waited = 0;
	let long = 0;
	// CPU- and memory-milliseconds charged, for the mean each holds over the log.
	const charged = { cpu: 0, memory: 0 };
	// Start each waiting run, in order, that has room beside the runs running and the queued runs ahead of it.
	const drain = (now: number) => {
		for (let i = 0; i < queue.length; ) {
			const { run, lane, held } = queue[i]!;
			const ahead = queue.slice(0, i).map(({ held }) => held);
			if (
				room(
					limits,
					lane,
					held,
					running.map(({ held }) => held),
					ahead,
				)
			) {
				queue.splice(i, 1);
				waited += now - run.start;
				if (now - run.start > 60_000) long++;
				charged.cpu += held.cpu * run.ms;
				charged.memory += held.memory * run.ms;
				started.push({ at: now, run });
				running = [...running, { at: now, end: now + run.ms, run, held }].sort((a, b) => a.end - b.end);
				i = 0;
			} else i++;
		}
	};
	let next = 0;
	while (next < runs.length || queue.length > 0 || running.length > 0) {
		const arrival = runs[next]?.start ?? Infinity;
		const first = running[0];
		if (first !== undefined && first.end <= arrival) {
			running = running.slice(1);
			const { run, end } = first;
			if (run.teaches && run.use !== undefined)
				history.set(
					run.key,
					[...(history.get(run.key) ?? []), { at: end, ms: run.ms, ok: run.ok, ...run.use }].slice(-RECENT_RUNS),
				);
			drain(end);
			continue;
		}
		if (first === undefined && arrival === Infinity) {
			// Nothing runs, so the head of the queue always has room.
			throw new Error("replay stalled with runs still waiting");
		}
		const run = runs[next++]!;
		const past = recent(run);
		const lane: Lane = run.priority ? "priority" : light(past) ? "light" : "queue";
		queue.push({
			run,
			lane,
			held: { ...charge(past, coldCharge(limits)), ...(lane === "light" && { light: true }) },
		});
		drain(run.start);
	}
	return { started, waited, long, charged };
}

const hours = (ms: number) => (ms / 3_600_000).toFixed(1);
const gib = (bytes: number) => (bytes / 2 ** 30).toFixed(1);
const span = runs.length === 0 ? 0 : Math.max(...runs.map(({ start, ms }) => start + ms)) - runs[0]!.start;
const report = (name: string, wait: string, started: Started[]) => {
	const { peak, over } = load(started);
	console.log(
		`${name}: ${wait}; at most ${peak.cpu.toFixed(1)} CPUs and ${gib(peak.memory)} GiB held at once, ` +
			`over ${processors} CPUs for ${hours(over.cpu)} h and over ${gib(limits.memory)} GiB for ${hours(over.memory)} h`,
	);
};
console.log(
	`${runs.length} runs from ${directory} (${runs.filter(({ use }) => use === undefined).length} unmeasured) over ` +
		`${hours(span)} h`,
);
const logged = runs.map((run) => ({ at: run.admitted, run }));
report(
	"logged",
	`${hours(runs.reduce((sum, run) => sum + run.admitted - run.start, 0))} h waited, ` +
		`${runs.filter((run) => run.admitted - run.start > 60_000).length} runs over a minute`,
	logged,
);
const gate = replay();
report(
	`gate with ${limits.cpu} CPUs of budget`,
	`${hours(gate.waited)} h waited, ${gate.long} runs over a minute`,
	gate.started,
);
console.log(
	`the gate's runs were charged a mean of ${(gate.charged.cpu / span).toFixed(1)} CPUs and ` +
		`${gib(gate.charged.memory / span)} GiB`,
);
