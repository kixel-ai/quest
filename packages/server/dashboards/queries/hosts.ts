import { HOST, type Query, REPO, WINDOW } from "./shared";

export const hosts = {
	hostQueueWaits: {
		title: "Gate queue and admission waits",
		description: "Mean gate queue time per run and agent admission wait per wait, hourly, or daily over 30 days.",
		sql: `SELECT hour, host, gate_queue_ms_per_run, admit_ms_per_wait FROM ui_host_overview
			WHERE ${WINDOW} AND ${HOST} ORDER BY hour, host`,
	},
	hostCommands: {
		title: "Gate compute by command",
		description: "Includes agent, CI, land, and manual runs. Failure CPU excludes cancellations.",
		sql: `SELECT host, context, repository, pulls, command, recipe, task, crate,
			runs, cpu_hours, peak_ram_bytes, io_read_bytes, io_write_bytes,
			cpu_stall_seconds, memory_stall_seconds, io_stall_seconds, failures, cancellations, failed_cpu_hours
			FROM ui_host_commands WHERE ${WINDOW} AND ${HOST} AND ${REPO}
			ORDER BY cpu_hours DESC NULLS LAST, runs DESC, host, command, context, repository, pulls, recipe, task, crate`,
	},
	hostWaits: {
		title: "Gate queue and agent admission waits",
		sql: `SELECT host, context, repository, pulls, kind, command, recipe, task, crate,
			reason, waits, wait_seconds FROM ui_host_waits WHERE ${WINDOW} AND ${HOST} AND ${REPO}
			ORDER BY wait_seconds DESC, host, kind, reason, command, context, repository, pulls, recipe, task, crate`,
	},
	quota: {
		title: "GitHub quota headroom",
		description:
			"Lowest remaining share sampled per hour, or per day for 30 days, including hosts without a utilization report.",
		sql: `SELECT hour, host, person, resource, remaining_pct FROM ui_quota
			WHERE ${WINDOW} AND ${HOST} ORDER BY hour, host, person, resource`,
	},
} satisfies Record<string, Query>;
