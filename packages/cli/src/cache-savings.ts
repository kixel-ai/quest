// The opted-in local log of what caching and path skipping saved: one line per `quest test`, under
// `$XDG_STATE_HOME/quest/cache-savings/`, which each `quest records flush` drains (see host-logs.ts).
import type { CacheSavingsSummary, TaskResult, UnitSaving } from "@kixel-ai/quest-core/core";
import { appendLog, logDirectory } from "./waits";

/** The directory of the cache-savings log, which opting out of host metrics removes. */
export const cacheSavingsDirectory = (env: NodeJS.ProcessEnv) => logDirectory("cache-savings", env);

/** Append to today's cache-savings log; the caller holds host-metric consent. */
export function logCacheSavings(entry: CacheSavingsSummary, now: number, env: NodeJS.ProcessEnv): void {
	appendLog(cacheSavingsDirectory(env), entry, now, "cache savings");
}

type UnitName = Pick<UnitSaving, "unit" | "task" | "crate">;

type Lookup = { digest: string; lookedUpAt: string };
type Result =
	| { outcome: "skipped-diff" }
	| ({ outcome: "hit-local" | "hit-remote" } & Lookup)
	| { outcome: "ran"; digest: string | null; lookedUpAt: string | null; passed: boolean; finishedAt: string };

/** A unit's record before adding resource measures. */
export function blankSaving(unit: UnitName, result: Result): UnitSaving {
	return {
		...unit,
		outcome: result.outcome,
		digest: result.outcome === "skipped-diff" ? null : result.digest,
		lookedUpAt: result.outcome === "skipped-diff" ? null : result.lookedUpAt,
		passed: result.outcome === "ran" ? result.passed : null,
		finishedAt: result.outcome === "ran" ? result.finishedAt : null,
		baselineProvenance: null,
		seconds: null,
		cpuMs: null,
		peakMemBytes: null,
		savedSeconds: null,
		savedCpuMs: null,
		savedPeakMemBytes: null,
		remoteLatencyMs: null,
		reportBytes: null,
	};
}

/** A replayed pass's unit record: the producer's measures as savings only when it opted in and measured them. */
export function hitSaving(unit: UnitName, lookup: Lookup, hit: TaskResult, remoteLatencyMs: number | null): UnitSaving {
	const baseline = hit.resources;
	return {
		...blankSaving(unit, { ...lookup, outcome: remoteLatencyMs === null ? "hit-local" : "hit-remote" }),
		baselineProvenance: baseline?.provenance ?? null,
		savedSeconds: baseline === undefined ? null : hit.seconds,
		savedCpuMs: baseline?.cpuMs ?? null,
		savedPeakMemBytes: baseline?.peakMemBytes ?? null,
		remoteLatencyMs,
		reportBytes: reportBytes(hit.reports),
	};
}

/** The decoded size of `reports`, or null for none. */
export function reportBytes(reports: TaskResult["reports"]): number | null {
	if (reports.length === 0) return null;
	return reports.reduce((sum, { base64 }) => sum + Buffer.byteLength(base64, "base64"), 0);
}
