import { HOST, type Query, REPO, WINDOW } from "./shared";

export const hosts = {
	hosts: {
		title: "Host utilization",
		description: "Hourly CPU and memory utilization, or daily totals over 30 days.",
		sql: `SELECT hour, host, cpu_pct, memory_pct FROM ui_host_overview WHERE ${WINDOW} AND ${HOST} ORDER BY hour, host`,
	},
	hostQueueWaits: {
		title: "Gate queue and admission waits",
		description: "Mean gate queue time per run and agent admission wait per wait, hourly, or daily over 30 days.",
		sql: `SELECT hour, host, gate_queue_ms_per_run, admit_ms_per_wait FROM ui_host_overview
			WHERE ${WINDOW} AND ${HOST} ORDER BY hour, host`,
	},
	saturation: {
		title: "Host saturation",
		description: "Hourly CPU, peak RAM, PSI stalls, disk headroom, hardware, storage, and network.",
		sql: `SELECT hour, host, person, cpu_pct, peak_load_per_core, peak_ram_pct, swap_peak_bytes, oom_kills,
			cpu_stall_pct, memory_stall_pct, io_stall_pct, disk_free_pct, queued_gates,
			os, arch, cpu_model, cores, memory_available_bytes, cpu_full_stall_pct, memory_full_stall_pct, io_full_stall_pct,
			disk_free_bytes, quest_tasks_bytes, nix_store_bytes, overlay_rx_bytes, overlay_tx_bytes,
			physical_rx_bytes, physical_tx_bytes, active_agents, active_gates
			FROM ui_host_saturation WHERE ${WINDOW} AND ${HOST} ORDER BY hour DESC, host, person`,
	},
	workloads: {
		title: "Host workload groups",
		sql: `SELECT hour, host, workload, host_cpu_share_pct, cpu_hours, peak_ram_bytes,
			io_read_bytes, io_write_bytes, cpu_stall_ms, memory_stall_ms, io_stall_ms
			FROM ui_host_workloads WHERE ${WINDOW} AND ${HOST} ORDER BY hour DESC, host, cpu_hours DESC, workload`,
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
