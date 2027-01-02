// Fails a test that spends more than CPU_BUDGET_MS of CPU, counting its hooks and the processes it
// spawned and waited for. A wall-clock limit would instead measure the host's load, so the wall
// timeout in scripts/test.ts only catches a test awaiting what never comes.

import { afterEach, beforeEach } from "bun:test";
import { readFileSync } from "node:fs";

/** The CPU one test may spend, five times the 2 s a test should stay under (the heaviest: 1.6 s on Linux, 2026-11-28). */
export const CPU_BUDGET_MS = 10_000;

/** Cumulative process and reaped-child CPU time in milliseconds, from `/proc/self/stat`. */
export interface CpuTicks {
	utime: number;
	stime: number;
	cutime: number;
	cstime: number;
}

/** A `/proc/self/stat` CPU reading paired with a monotonic wall-clock timestamp in milliseconds. */
export interface CpuSample extends CpuTicks {
	wall: number;
}

/** Per-test CPU and wall deltas in milliseconds. */
export interface CpuBreakdown extends CpuSample {
	total: number;
}

/** Parse fields 14–17 (`utime`, `stime`, `cutime`, `cstime`) from a Linux `/proc/<pid>/stat` line into milliseconds. */
export function parseProcStat(stat: string): CpuTicks {
	// The command name, in parentheses, may hold spaces or `)`; utime, stime, cutime, and cstime follow it
	// as fields 14 to 17.
	const close = stat.lastIndexOf(")");
	if (close === -1 || stat[close + 1] !== " ")
		throw new Error(`malformed /proc/self/stat: missing closing parenthesis in ${JSON.stringify(stat.slice(0, 80))}`);
	const fields = stat.slice(close + 2).split(" ");
	if (fields.length < 15)
		throw new Error(`malformed /proc/self/stat: expected at least 15 fields after comm, got ${fields.length}`);
	const parseTicks = (index: number, label: string): number => {
		const raw = fields[index]!;
		if (!/^\d+$/.test(raw)) throw new Error(`malformed /proc/self/stat: invalid ${label} ${JSON.stringify(raw)}`);
		// Linux reports these in USER_HZ, 100 per second on every architecture Node/Bun supports.
		return Number(raw) * 10;
	};
	return {
		utime: parseTicks(11, "utime"),
		stime: parseTicks(12, "stime"),
		cutime: parseTicks(13, "cutime"),
		cstime: parseTicks(14, "cstime"),
	};
}

/**
 * This process's CPU time and that of every child it waited for, in milliseconds, paired with wall time.
 * A child counts once reaped, as when a test awaits it. Node reports only its own time (`process.cpuUsage`).
 */
export function sampleCpu(): CpuSample {
	return { ...parseProcStat(readFileSync("/proc/self/stat", "utf8")), wall: performance.now() };
}

/** Compute per-field CPU and wall deltas between two samples. */
export function diffCpu(before: CpuSample, after: CpuSample): CpuBreakdown {
	const utime = after.utime - before.utime;
	const stime = after.stime - before.stime;
	const cutime = after.cutime - before.cutime;
	const cstime = after.cstime - before.cstime;
	return {
		utime,
		stime,
		cutime,
		cstime,
		total: utime + stime + cutime + cstime,
		wall: Math.round(after.wall - before.wall),
	};
}

/** Format a CPU breakdown for `QUEST_TEST_CPU=1` and budget-failure diagnostics. */
export function formatCpu(usage: CpuBreakdown): string {
	return `utime ${usage.utime} ms, stime ${usage.stime} ms, cutime ${usage.cutime} ms, cstime ${usage.cstime} ms, wall ${usage.wall} ms`;
}

/** Register `beforeEach`/`afterEach` hooks enforcing {@link budgetMs} on Linux. */
export function installCpuBudget(budgetMs = CPU_BUDGET_MS): void {
	// Only Linux exposes its children's CPU (`/proc`), so elsewhere the wall timeout alone applies.
	if (process.platform !== "linux") return;
	let start: CpuSample | undefined;
	beforeEach(() => {
		start = sampleCpu();
	});
	// QUEST_TEST_CPU=1 prints each test's CPU, to measure a test against the budget.
	const report = process.env.QUEST_TEST_CPU === "1";
	afterEach(() => {
		if (!start) return;
		const usage = diffCpu(start, sampleCpu());
		if (report) process.stderr.write(`cpu ${usage.total} ms (${formatCpu(usage)})\n`);
		if (usage.total > budgetMs)
			throw new Error(`test spent ${usage.total} ms of CPU, over its ${budgetMs} ms budget (${formatCpu(usage)})`);
	});
}
