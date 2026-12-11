// Replay this host's logged `quest gate` runs through the weighted CPU and memory budgets, against the 10-slot pool.
//
//   bun scripts/gate-replay.ts [--cpus N] [--memory GiB] [--slots N] [--working-set] [directory]
//
// Reads every gate run in the host-runs log (`$XDG_STATE_HOME/quest/host-runs`, kept with host metrics on) and
// prints what they waited in the log, then what they would have waited with the gate's budgets (this host's unless
// given) and with a fixed slot pool, and the most CPU and memory their running commands held at once in each. Runs
// arrive when they were logged arriving and run as long as they were logged running. The budgets charge each command
// as `quest gate` does, from its own earlier runs as recorded when each ended, and admit through the gate's own `room`
// rule; the slot pool admits first come, first served, and lets a command whose last RECENT_RUNS runs each took under
// LIGHT_MS skip the slots, as that pool did. Checks that land PRs (`context: land`) skip both, as priority gates do.
//
// The replay is open loop: a run never speeds up with fewer neighbours, and its agent never waits to send the next
// one, so too little room grows the queue without bound where real agents would slow down. It reads no stage, so
// finish work ranks with the rest, and no live memory or pressure, so only the budgets hold runs back. Linux logs
// `memory.peak`, which counts file cache the gate's own working-set samples leave out, so a run's memory is its logged
// `peakWorkingSetBytes` where present and its `memory.peak` otherwise; `--working-set` replays only runs carrying one.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import {
	clamp,
	coldCharge,
	type Held,
	hostLimits,
	type Lane,
	type Limits,
	owner,
	room,
	sliceUser,
	usableMemory,
} from "../packages/cli/src/gate";
import { charge, LIGHT_MS, light, RECENT_RUNS, RUN_AGE_MS, type Usage } from "../packages/cli/src/gate-runs";
import { logDays, logDirectory } from "../packages/cli/src/waits";

interface Run {
	start: number;
	ms: number;
	/** What the run held, where its gate measured it. */
	use: { cpu: number; memory: number } | undefined;
	/**
	 * The command, its repository, recipe, task, and units, standing in for the arguments, directory, and units `quest gate`
	 * keys its run history by, which the log leaves out: two tasks logged alike share a history here.
	 */
	key: string;
	priority: boolean;
	/** Whether the gate would record it: a success, or a run of at least LIGHT_MS. */
	teaches: boolean;
}

const { values, positionals } = parseArgs({
	options: {
		cpus: { type: "string" },
		memory: { type: "string" },
		slots: { type: "string", default: "10" },
		"working-set": { type: "boolean", default: false },
	},
	allowPositionals: true,
});
// The budgets a gate run from here would have, its `background.slice` cap included.
const host = hostLimits(undefined, usableMemory(sliceUser(owner(process.env).unit)));
const limits: Limits = {
	cpu: values.cpus === undefined ? host.cpu : Number(values.cpus),
	memory: values.memory === undefined ? host.memory : Number(values.memory) * 2 ** 30,
};
const slots = Number(values.slots);
const directory = positionals[0] ?? logDirectory("host-runs");

const runs: Run[] = [];
let logged = 0;
for (const day of logDays(directory))
	for (const line of readFileSync(join(directory, `${day}.jsonl`), "utf8").split("\n")) {
		if (line === "") continue;
		let entry;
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
		logged += admitted - start;
		runs.push({
			start,
			ms,
			use: entry.cpuMs === null || memory === null || ms <= 0 ? undefined : { cpu: entry.cpuMs / ms, memory },
			key: JSON.stringify([entry.repository, entry.command, entry.recipe, entry.task, entry.crate]),
			priority: entry.context === "land",
			teaches: (entry.exit === 0 && !entry.cancelled) || ms >= LIGHT_MS,
		});
	}
runs.sort((a, b) => a.start - b.start);

/** How a pool admits a run, from its key's earlier runs, and whether it starts beside the running runs and those ahead. */
interface Pool {
	/** How `run` is admitted, from its key's earlier runs. */
	lane(run: Run, history: Usage[]): Lane;
	/** What `run` holds in the pool, from its key's earlier runs. */
	held(run: Run, history: Usage[], lane: Lane): Held;
	starts(lane: Lane, held: Held, running: Held[], ahead: Held[]): boolean;
}

const budgets: Pool = {
	lane: (run, history) => (run.priority ? "priority" : light(history) ? "light" : "queue"),
	held: (_run, history, lane) => ({
		...clamp(charge(history, coldCharge(limits)), limits),
		...(lane === "light" && { light: true as const }),
	}),
	starts: (lane, held, running, ahead) => room(limits, lane, held, running, ahead),
};

// Every run holds one slot; light and priority runs start past the slots, but still hold one from the rest.
const pool: Pool = {
	lane: (run, history) =>
		run.priority || (history.length >= RECENT_RUNS && history.every(({ ms }) => ms < LIGHT_MS))
			? "priority"
			: "queue",
	held: () => ({ cpu: 1, memory: 0 }),
	starts: (lane, _held, running, ahead) => lane === "priority" || running.length + ahead.length < slots,
};

/** The total wait, the runs that waited over a minute, and the most CPU and memory held at once. */
function replay(admission: Pool) {
	// Each key's runs, as `quest gate` records them when they end.
	const history = new Map<string, (Usage & { at: number })[]>();
	const recent = (run: Run) => (history.get(run.key) ?? []).filter(({ at }) => at > run.start - RUN_AGE_MS);
	type Started = { end: number; run: Run; held: Held };
	// Every run started and not yet ended, soonest end first.
	let running: Started[] = [];
	const queue: { run: Run; lane: Lane; held: Held }[] = [];
	let waited = 0;
	let long = 0;
	// CPU- and memory-milliseconds charged and measured, for the mean each holds over the log.
	const offered = { cpu: 0, measuredCpu: 0, charged: 0, measured: 0 };
	const peak = { cpu: 0, memory: 0 };
	const begin = (run: Run, held: Held, now: number) => {
		waited += now - run.start;
		offered.cpu += held.cpu * run.ms;
		offered.measuredCpu += (run.use?.cpu ?? 0) * run.ms;
		offered.charged += held.memory * run.ms;
		offered.measured += (run.use?.memory ?? 0) * run.ms;
		if (now - run.start > 60_000) long++;
		running = [...running, { end: now + run.ms, run, held }].sort((a, b) => a.end - b.end);
		const measured = running.flatMap(({ run }) => (run.use === undefined ? [] : [run.use]));
		peak.cpu = Math.max(
			peak.cpu,
			measured.reduce((sum, { cpu }) => sum + cpu, 0),
		);
		peak.memory = Math.max(
			peak.memory,
			measured.reduce((sum, { memory }) => sum + memory, 0),
		);
	};
	// Start each waiting run, in order, that has room beside the runs running and the queued runs ahead of it.
	const drain = (now: number) => {
		for (let i = 0; i < queue.length;) {
			const { run, lane, held } = queue[i]!;
			const ahead = queue.slice(0, i).filter((waiting) => waiting.lane !== "priority");
			if (
				admission.starts(
					lane,
					held,
					running.map(({ held }) => held),
					ahead.map(({ held }) => held),
				)
			) {
				queue.splice(i, 1);
				begin(run, held, now);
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
					[...(history.get(run.key) ?? []), { at: end, ms: run.ms, ...run.use }].slice(-RECENT_RUNS),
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
		const lane = admission.lane(run, past);
		queue.push({ run, lane, held: admission.held(run, past, lane) });
		drain(run.start);
	}
	return { waited, long, peak, offered };
}

const hours = (ms: number) => (ms / 3_600_000).toFixed(1);
const gib = (bytes: number) => (bytes / 2 ** 30).toFixed(1);
const span = runs.length === 0 ? 0 : Math.max(...runs.map(({ start, ms }) => start + ms)) - runs[0]!.start;
const report = (name: string, { waited, long, peak }: ReturnType<typeof replay>) =>
	console.log(
		`${name}: ${hours(waited)} h waited, ${long} runs over a minute; at most ${peak.cpu.toFixed(1)} CPUs and ` +
			`${gib(peak.memory)} GiB held at once`,
	);
console.log(
	`${runs.length} runs from ${directory} (${runs.filter(({ use }) => use === undefined).length} unmeasured); ` +
		`logged wait ${hours(logged)} h`,
);
const weighted = replay(budgets);
report(`budgets of ${limits.cpu} CPUs and ${gib(limits.memory)} GiB`, weighted);
console.log(
	`over ${hours(span)} h, the budgets' runs held a mean of ${(weighted.offered.measuredCpu / span).toFixed(1)} CPUs ` +
		`and ${gib(weighted.offered.measured / span)} GiB measured, and were charged a mean of ` +
		`${(weighted.offered.cpu / span).toFixed(1)} CPUs and ${gib(weighted.offered.charged / span)} GiB`,
);
report(`${slots} slots`, replay(pool));
