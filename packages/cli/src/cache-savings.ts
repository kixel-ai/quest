// The opted-in local log of what caching and path skipping saved: one line per `quest run` and per hourly scrape of a
// configured cache's `/metrics`, under `$XDG_STATE_HOME/quest/cache-savings/`, which the host-metrics sender drains.
import type { TaskProvenance, TaskResult, TaskTier } from "@kixel-ai/quest-core/core";
import type { NixSubstitutions } from "./nix-log";
import { appendLog, logDirectory } from "./waits";

/** How one unit of a run got its outcome: run, replayed from this host's or a remote pass, or skipped by the diff. */
export type SavingOutcome = "ran" | "hit-local" | "hit-remote" | "skipped-diff";

/** One unit of a run and what it used or saved. */
export interface UnitSaving {
	/** The task's name, then `:` and the crate's for one crate. */
	unit: string;
	task: string;
	crate: string | null;
	outcome: SavingOutcome;
	/** Where the run whose resources a hit saves ran, or null when no opted-in producer measured them. */
	baselineProvenance: TaskProvenance | null;
	/** What this run of the unit took, or null when it did not run. */
	seconds: number | null;
	cpuMs: number | null;
	peakMemBytes: number | null;
	/** The recording run's measures a hit avoided, as baseline estimates, or null when its producer measured none. */
	savedSeconds: number | null;
	savedCpuMs: number | null;
	savedPeakMemBytes: number | null;
	/** How long a remote lookup and download took, or null for no remote hit. */
	remoteLatencyMs: number | null;
	/** The bytes of the reports it wrote or replayed, or null when it wrote none it kept. */
	reportBytes: number | null;
}

/** One `quest run`. */
export interface RunSavings {
	kind: "run";
	at: string;
	/** The repository as `owner/repo`, from its `origin`, or null. */
	repository: string | null;
	tier: TaskTier;
	/** How long fingerprinting and capturing the dev shell took, or null when the run did neither. */
	devShellEvalMs: number | null;
	devShellCaptureMs: number | null;
	/** What Nix substituted while the run evaluated and captured its dev shell, or null when it did neither. */
	nix: NixSubstitutions | null;
	units: UnitSaving[];
}

/** One configured cache's counters, as deltas over `[start, end]`; null for a counter either scrape lacked. */
export interface ScrapeSavings {
	kind: "scrape";
	source: "mbx" | "nix";
	start: string;
	end: string;
	counters: Record<string, number | null>;
}

/** The directory of the cache-savings log, which opting out of host metrics removes. */
export const cacheSavingsDirectory = (env: NodeJS.ProcessEnv) => logDirectory("cache-savings", env);

/** Append to today's cache-savings log; the caller holds host-metric consent. */
export function logCacheSavings(entry: RunSavings | ScrapeSavings, now: number, env: NodeJS.ProcessEnv): void {
	appendLog(cacheSavingsDirectory(env), entry, now, "cache savings");
}

type UnitName = Pick<UnitSaving, "unit" | "task" | "crate">;

/** A unit's record with every measure null. */
export function blankSaving(unit: UnitName, outcome: SavingOutcome): UnitSaving {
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
	return reports.reduce((sum, { base64 }) => sum + Buffer.byteLength(base64, "base64"), 0);
}
