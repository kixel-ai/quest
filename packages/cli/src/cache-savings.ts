// The opted-in local log of what caching and path skipping saved: one line per `quest test` and per hourly scrape of a
// configured cache's `/metrics`, under `$XDG_STATE_HOME/quest/cache-savings/`, which the host-metrics sender drains.
import type {
	CacheSavingsSummary,
	CacheScrapeDelta,
	SavingOutcome,
	TaskResult,
	UnitSaving,
} from "@kixel-ai/quest-core/core";
import { appendLog, logDirectory } from "./waits";

/** The directory of the cache-savings log, which opting out of host metrics removes. */
export const cacheSavingsDirectory = (env: NodeJS.ProcessEnv) =>
	logDirectory("cache-savings", env);

/** Append to today's cache-savings log; the caller holds host-metric consent. */
export function logCacheSavings(
	entry: CacheSavingsSummary | CacheScrapeDelta,
	now: number,
	env: NodeJS.ProcessEnv,
): void {
	appendLog(cacheSavingsDirectory(env), entry, now, "cache savings");
}

type UnitName = Pick<UnitSaving, "unit" | "task" | "crate">;

/** A unit's record with every measure null. */
export function blankSaving(
	unit: UnitName,
	outcome: SavingOutcome,
): UnitSaving {
	return {
		...unit,
		outcome,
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
export function hitSaving(
	unit: UnitName,
	outcome: "hit-local" | "hit-remote",
	hit: TaskResult,
	remoteLatencyMs: number | null,
): UnitSaving {
	const baseline = hit.resources;
	return {
		...blankSaving(unit, outcome),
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
	return reports.reduce(
		(sum, { base64 }) => sum + Buffer.byteLength(base64, "base64"),
		0,
	);
}
