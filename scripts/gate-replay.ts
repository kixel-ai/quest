// Replay this host's logged `quest gate` runs through the slot pool, to size its slots from real arrivals.
//
//   bun scripts/gate-replay.ts [slots...]
//
// Reads every outermost gate run in $XDG_STATE_HOME/quest/waits and prints what they waited in the log, then what
// they would have waited with each slot count (default 1 to 16): runs arrive when they were logged arriving and run as
// long as they were logged running, first come, first served, and a command whose last 8 runs each took under
// LIGHT_MS skips the slots, as `quest gate` does. The replay is open loop: a run never speeds up with fewer neighbours,
// and its agent never waits to send the next one, so too few slots grow the queue without bound where real agents
// would slow down. It reads no stage, so finish work ranks with the rest.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { LIGHT_MS, RECENT_RUNS } from "../packages/cli/src/gate-runs";
import { waitsDirectory } from "../packages/cli/src/waits";

interface Run {
	start: number;
	ms: number;
	/** The command and its repository, with a worktree's own directory folded into its repository's. */
	key: string;
}

const runs: Run[] = [];
let logged = 0;
const directory = waitsDirectory();
for (const file of readdirSync(directory).sort())
	for (const line of readFileSync(join(directory, file), "utf8").split("\n")) {
		if (line === "") continue;
		const entry = JSON.parse(line);
		if (entry.kind !== "gate" || entry.admitted === null) continue;
		const start = Date.parse(entry.start);
		const admitted = Date.parse(entry.admitted);
		logged += admitted - start;
		const repository = String(entry.directory).replace(/\/worktrees\/([^/]+)\/[^/]+/, "/worktrees/$1");
		runs.push({ start, ms: Date.parse(entry.end) - admitted, key: `${entry.command} @ ${repository}` });
	}
runs.sort((a, b) => a.start - b.start);

/** The total wait, and how many runs waited over a minute, with `slots` slots. */
function replay(slots: number) {
	const history = new Map<string, number[]>();
	const ends: number[] = [];
	const queue: Run[] = [];
	let waited = 0;
	let long = 0;
	const record = (run: Run) => history.set(run.key, [...(history.get(run.key) ?? []), run.ms].slice(-RECENT_RUNS));
	const begin = (run: Run, now: number) => {
		waited += now - run.start;
		if (now - run.start > 60_000) long++;
		ends.push(now + run.ms);
		ends.sort((a, b) => a - b);
		record(run);
	};
	let next = 0;
	while (next < runs.length || queue.length > 0) {
		const arrival = runs[next]?.start ?? Infinity;
		if (ends.length > 0 && ends[0]! <= arrival) {
			const now = ends.shift()!;
			const run = queue.shift();
			if (run !== undefined) begin(run, now);
			continue;
		}
		const run = runs[next++]!;
		const recent = history.get(run.key);
		if (recent !== undefined && Math.max(...recent) < LIGHT_MS) record(run);
		else if (ends.length < slots && queue.length === 0) begin(run, run.start);
		else queue.push(run);
	}
	return { waited, long };
}

const hours = (ms: number) => (ms / 3_600_000).toFixed(1);
const counts = process.argv.slice(2).map(Number);
console.log(`${runs.length} runs from ${directory}; logged wait ${hours(logged)} h`);
for (const slots of counts.length > 0 ? counts : [1, 2, 3, 4, 6, 7, 8, 10, 12, 16]) {
	const { waited, long } = replay(slots);
	console.log(`${slots} slots: ${hours(waited)} h waited, ${long} runs over a minute`);
}
