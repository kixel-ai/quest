import { createHash } from "node:crypto";
import { type HostMetricsUpload, parseHostMetrics } from "@kixel-ai/quest-core/host-metrics";
import { INGEST } from "@kixel-ai/quest-protocol/ingest";
import type { Sender } from "../auth";
import type { HostIngest } from "../endpoint";
import { type Rows, Unfit } from "../rows";

export const { path } = INGEST["host-metrics"];
export const admission = "host-scoped";
export const rateLimit = "none" as const;

export const parse = (body: unknown, now: number) => parseHostMetrics(body, now);

export const ingest: HostIngest = (body, { poster, now }) => hostMetrics(parse(body, now), poster.sender);

const HOUR = 3_600_000;
const hour = (at: string) => new Date(Math.floor(Date.parse(at) / HOUR) * HOUR).toISOString();
const id = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Only legacy entries need hardware details. The parser requires a spec whenever any of them are present. */
function legacyRows(
	{ spec, at, rollups = [], cacheSavings = [], cacheScrapes = [] }: HostMetricsUpload,
	owner: Pick<Sender, "person" | "host">,
): Rows {
	if (spec === undefined) return { host_metrics: [], cache_savings: [] };
	const platform = { os: spec.os, arch: spec.arch };
	if (spec.logicalCores > 65535) throw new Unfit("host logical cores exceeds UInt16");
	const whole = (n: number) => {
		const rounded = Math.round(n);
		if (!Number.isSafeInteger(rounded)) throw new Unfit("a host resource total exceeds the safe integer range");
		return rounded;
	};
	const total = (...values: number[]) => {
		const sum = values.reduce((a, b) => a + b, 0);
		if (!Number.isFinite(sum)) throw new Unfit("a host CPU total is out of range");
		return sum;
	};
	const cache: Rows[string] = [];
	for (const run of cacheSavings) {
		const { at, repository, tier, nix, units, cargoBaselines } = run;
		const base = { ...owner, ...platform, hour: hour(at), at, repository, tier };
		const runId = id(run);
		for (const unit of units) {
			const hit = unit.outcome === "hit-local" || unit.outcome === "hit-remote";
			// A hit without an opted-in baseline may carry no estimate, even if a sender claims one.
			const provenance = hit ? unit.baselineProvenance : null;
			cache.push({
				...base,
				cache: "tasks",
				event_id: id([runId, unit.unit]),
				task: unit.task,
				crate: unit.crate,
				outcome: unit.outcome,
				provenance,
				hits: Number(hit),
				misses: Number(unit.outcome === "ran"),
				cpu_ms: unit.outcome === "ran" ? unit.cpuMs : null,
				elapsed_seconds: unit.outcome === "ran" ? unit.seconds : null,
				estimated_cpu_ms: provenance === null ? null : unit.savedCpuMs,
				estimated_wall_seconds: provenance === null ? null : unit.savedSeconds,
				saved_ms: provenance === null ? 0 : whole((unit.savedSeconds ?? 0) * 1000),
				digest: unit.digest ?? null,
				passed: unit.passed ?? null,
				looked_up_at: unit.lookedUpAt ?? null,
				finished_at: unit.finishedAt ?? null,
			});
		}
		for (const { task, cpuMs, seconds } of cargoBaselines ?? [])
			cache.push({
				...base,
				cache: "tasks",
				event_id: id([runId, "cargo-baseline", task]),
				task,
				crate: null,
				outcome: "ran",
				cpu_ms: cpuMs,
				elapsed_seconds: seconds,
			});
		for (const [substituter, tally] of Object.entries(nix?.substituters ?? {}))
			cache.push({
				...base,
				cache: "nix-substitute",
				event_id: id([runId, substituter]),
				detail: substituter,
				counter: "paths",
				counter_value: tally.paths,
				bytes: tally.downloadBytes,
			});
	}
	for (const scrape of cacheScrapes)
		for (const [counter, value] of Object.entries(scrape.counters))
			cache.push({
				...owner,
				...platform,
				hour: hour(scrape.end),
				at: scrape.end,
				cache: scrape.source,
				event_id: id([scrape.start, scrape.end, counter]),
				counter,
				counter_value: value,
			});
	return {
		host_metrics: rollups.map((r) => ({
			...owner,
			...platform,
			hour: hour(r.start),
			reported_at: at,
			cores: spec.logicalCores,
			physical_cores: spec.physicalCores,
			cpu_model: spec.cpuModel,
			battery: spec.isBattery,
			memory_bytes: spec.memTotalBytes,
			samples: r.samples,
			cpu_ms: total(r.cpu.userMs, r.cpu.systemMs),
			cpu_capacity_ms: total(r.cpu.userMs, r.cpu.systemMs, r.cpu.idleMs, r.cpu.iowaitMs ?? 0, r.cpu.stealMs ?? 0),
			load_max: r.cpu.load1mMax,
			memory_avg_bytes: r.memory.usedMeanBytes,
			memory_peak_bytes: r.memory.usedMaxBytes,
			memory_available_bytes: r.memory.availMinBytes,
			swap_peak_bytes: r.memory.swapUsedMaxBytes,
			oom_kills: r.memory.oomKills,
			psi_cpu_ms: r.psi?.cpuSome ?? null,
			psi_memory_ms: r.psi?.memSome ?? null,
			psi_io_ms: r.psi?.ioSome ?? null,
			psi_cpu_full_ms: r.psi?.cpuFull ?? null,
			psi_memory_full_ms: r.psi?.memFull ?? null,
			psi_io_full_ms: r.psi?.ioFull ?? null,
			disk_bytes: r.disk.totalBytes ?? spec.diskTotalBytes,
			disk_free_bytes: r.disk.freeMinBytes,
			disk_read_bytes: r.disk.readBytes,
			disk_write_bytes: r.disk.writeBytes,
			quest_tasks_bytes: r.disk.caches.questTasksBytes,
			nix_store_bytes: r.disk.caches.nixStoreBytes,
			net_rx_bytes: r.network === null ? null : whole(r.network.overlayRxBytes + r.network.physicalRxBytes),
			net_tx_bytes: r.network === null ? null : whole(r.network.overlayTxBytes + r.network.physicalTxBytes),
			overlay_rx_bytes: r.network?.overlayRxBytes ?? null,
			overlay_tx_bytes: r.network?.overlayTxBytes ?? null,
			physical_rx_bytes: r.network?.physicalRxBytes ?? null,
			physical_tx_bytes: r.network?.physicalTxBytes ?? null,
			active_agents: r.slots.activeAgentsMax,
			active_gates: r.slots.activeGatesMax,
			queued_gates: r.slots.queuedGatesMax,
			groups: Object.entries(r.cpu.groups ?? {}).map(([name, group]) => ({
				name,
				cpu_ms: group.cpuMs,
				memory_avg_bytes: group.memMeanBytes,
				memory_peak_bytes: group.memMaxBytes,
				io_read_bytes: group.ioReadBytes,
				io_write_bytes: group.ioWriteBytes,
				psi_cpu_ms: group.psiCpuSomeMs,
				psi_cpu_full_ms: group.psiCpuFullMs,
				psi_memory_ms: group.psiMemSomeMs,
				psi_memory_full_ms: group.psiMemFullMs,
				psi_io_ms: group.psiIoSomeMs,
				psi_io_full_ms: group.psiIoFullMs,
			})),
		})),
		cache_savings: cache,
	};
}

/** The authenticated host's event rows. Event identity survives repackaging a retry. */
function hostMetrics(upload: HostMetricsUpload, sender: Sender): Rows {
	const owner = { person: sender.person, host: sender.host };
	return {
		...legacyRows(upload, owner),
		host_gate_runs: upload.gateRuns.map((r) => ({
			...owner,
			event_id: id(r),
			start: r.start,
			end: r.end,
			admitted: r.admitted,
			context: r.context,
			harness: r.harness ?? null,
			session: r.session ?? null,
			repository: r.repository,
			command: r.command,
			recipe: r.recipe,
			task: r.task,
			crate: r.crate,
			exit: r.exit,
			cancelled: r.cancelled,
			wait_reason: r.waitReason,
			waited_load_ms: r.waited?.load ?? null,
			waited_memory_ms: r.waited?.memory ?? null,
			waited_queue_ms: r.waited?.queue ?? null,
			cpu_ms: r.cpuMs,
			peak_memory_bytes: r.peakMemBytes,
			io_read_bytes: r.ioReadBytes,
			io_write_bytes: r.ioWriteBytes,
			psi_cpu_ms: r.psiCpuMs,
			psi_memory_ms: r.psiMemMs,
			psi_io_ms: r.psiIoMs,
		})),
		host_admit_waits: upload.admitWaits.map((w) => ({
			...owner,
			event_id: id(w),
			start: w.start,
			end: w.end,
			harness: w.harness ?? null,
			session: w.session ?? null,
			wait_reason: w.waitReason,
		})),
	};
}
