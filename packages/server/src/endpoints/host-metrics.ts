import { createHash } from "node:crypto";
import { type HostMetricsUpload, parseHostMetrics } from "@kixel-ai/quest-core/host-metrics";
import { INGEST } from "@kixel-ai/quest-protocol/ingest";
import type { Sender } from "../auth";
import type { HostIngest } from "../endpoint";
import type { Rows } from "../rows";

export const { path } = INGEST["host-metrics"];
export const admission = "host-scoped";
export const rateLimit = "none" as const;

export const parse = (body: unknown, now: number) => parseHostMetrics(body, now);

export const ingest: HostIngest = (body, { poster, now }) => hostMetrics(parse(body, now), poster.sender);

const id = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** The authenticated host's event rows. Event identity survives repackaging a retry. */
function hostMetrics(upload: HostMetricsUpload, sender: Sender): Rows {
	const owner = { person: sender.person, host: sender.host };
	return {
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
