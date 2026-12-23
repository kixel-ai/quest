// Measure how long a queued `quest gate` caller takes to notice a publish, such as a release, and the CPU its wait
// burns, with `waiters` caller processes waiting on one ledger at once.
//
//   bun scripts/bench/gate-handoff-bench.ts watch|poll [waiters] [publishes]
//
// `watch` waits as `admit` does (woken by the ledger directory's watch, POLL_MS as the fallback); `poll` sleeps
// POLL_MS between reads, as before the watch. Publishes land at random offsets from the poll, 100-400 ms apart. Prints
// the median, p95, and max handoff latency over every waiter's first read of each publish, and the waiters' total
// user + system CPU per publish.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { fileHost, POLL_MS } from "../../packages/cli/src/ci/gate";

const at = () => performance.timeOrigin + performance.now();
const [mode, a, b, c] = process.argv.slice(2);

if (mode === "waiter") {
	// waiter <directory> <watch|poll> <publishes>
	const host = fileHost(a as string);
	const signal = new AbortController().signal;
	const start = host.ledger().version;
	const seen: [number, number][] = [];
	const cpu = process.cpuUsage();
	console.log("ready");
	let version = start;
	while (version < start + Number(c)) {
		await host.sleep(POLL_MS, signal, b === "watch" ? version : undefined);
		const next = host.ledger().version;
		// A read that skips a version still notices it now, so it counts for every version since the last read.
		const time = at();
		for (let v = version + 1; v <= next; v++) seen.push([v, time]);
		version = next;
	}
	const used = process.cpuUsage(cpu);
	console.log(JSON.stringify({ seen, cpu: (used.user + used.system) / 1000 }));
	process.exit(0);
}

const waiters = Number(a ?? 20);
const publishes = Number(b ?? 40);
if ((mode !== "watch" && mode !== "poll") || !(waiters > 0) || !(publishes > 0)) {
	console.error("usage: bun scripts/bench/gate-handoff-bench.ts watch|poll [waiters] [publishes]");
	process.exit(2);
}

const directory = mkdtempSync(join(tmpdir(), "quest-gate-handoff."));
const host = fileHost(directory);
host.publish(host.ledger(), []);
const children = Array.from({ length: waiters }, () => {
	const child = spawn(
		process.execPath,
		[fileURLToPath(import.meta.url), "waiter", directory, mode, String(publishes)],
		{
			stdio: ["ignore", "pipe", "inherit"],
		},
	);
	const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
	return { child, lines };
});
try {
	for (const { lines } of children) await lines.next();

	const published = new Map<number, number>();
	for (let i = 0; i < publishes; i++) {
		await new Promise((resolve) => setTimeout(resolve, 100 + Math.random() * 300));
		const base = host.ledger();
		const time = at();
		if (!host.publish(base, [])) throw new Error("lost a publish race with no other publisher");
		published.set(base.version + 1, time);
	}

	const latencies: number[] = [];
	let cpu = 0;
	for (const { lines } of children) {
		const { value } = await lines.next();
		const result = JSON.parse(value as string) as {
			seen: [number, number][];
			cpu: number;
		};
		cpu += result.cpu;
		for (const [version, time] of result.seen) {
			const sent = published.get(version);
			if (sent !== undefined) latencies.push(time - sent);
		}
	}
	latencies.sort((x, y) => x - y);
	const pick = (q: number) =>
		(latencies[Math.min(latencies.length - 1, Math.floor(q * latencies.length))] ?? NaN).toFixed(1);
	console.log(
		`${process.platform} ${mode} waiters=${waiters} publishes=${publishes} samples=${latencies.length}: ` +
			`median ${pick(0.5)} ms, p95 ${pick(0.95)} ms, max ${pick(1)} ms; ` +
			`waiter CPU ${(cpu / publishes).toFixed(1)} ms per publish (${cpu.toFixed(0)} ms total)`,
	);
} finally {
	for (const { child } of children) child.kill();
	rmSync(directory, { recursive: true, force: true });
}
