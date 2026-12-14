import type { HostReading } from "@kixel-ai/quest-protocol/host";
import { bounded } from "../../../server/src/shared/http";
import type { Config } from "./config";

const labels = new Map<string, string[]>([
	["node_cpu_seconds_total", ["cpu", "mode"]],
	["node_memory_MemTotal_bytes", []],
	["node_memory_MemAvailable_bytes", []],
	["node_filesystem_size_bytes", ["mountpoint"]],
	["node_filesystem_avail_bytes", ["mountpoint"]],
	["node_disk_read_bytes_total", ["device"]],
	["node_disk_written_bytes_total", ["device"]],
	["node_network_receive_bytes_total", ["device"]],
	["node_network_transmit_bytes_total", ["device"]],
	["node_systemd_unit_state", ["name", "state"]],
	["quest_mount_present", ["id"]],
	["quest_mount_floor_bytes", ["id"]],
	["quest_mount_free_bytes", ["id"]],
	["quest_mount_total_bytes", ["id"]],
	["quest_service_failed", ["id"]],
	["mbx_cache_action_hits_total", []],
	["mbx_cache_action_misses_total", []],
	["process_start_time_seconds", []],
]);
for (const resource of ["cpu", "memory", "io"])
	for (const state of ["waiting", "stalled"]) labels.set(`node_pressure_${resource}_${state}_seconds_total`, []);

function invalid(): never {
	throw new Error("invalid exporter reading");
}

/** Project classic Prometheus text onto known series. Never copy arbitrary labels to the wire. */
export class Metrics {
	readonly values = new Map<string, number>();
	readonly cpus = new Set<string>();
	private filesystems = false;
	constructor(text: string) {
		for (const raw of text.split("\n")) {
			const line = raw.trim();
			const name = /^[\w:]+/.exec(line)?.[0];
			if (!name) continue;
			const keep = labels.get(name);
			if (!keep) continue;
			const selected = new Map<string, string>();
			let offset = name.length;
			if (line[offset] === "{") {
				offset++;
				const pair = /\s*(\w+)\s*=\s*"((?:[^"\\]|\\[n"\\])*)"\s*([,}])/y;
				while (line[offset] !== "}") {
					pair.lastIndex = offset;
					const m = pair.exec(line);
					if (!m) invalid();
					if (keep.includes(m[1])) {
						if (selected.has(m[1])) invalid();
						selected.set(
							m[1],
							m[2].replace(/\\(.)/g, (_, c) => (c === "n" ? "\n" : c)),
						);
					}
					offset = pair.lastIndex;
					if (m[3] === "}") break;
				}
				if (line[offset] === "}") offset++;
			}
			if (selected.size !== keep.length) invalid();
			const match = /^\s+(\S+)(?:\s+-?\d+)?$/.exec(line.slice(offset));
			if (!match) invalid();
			const key = JSON.stringify([name, ...keep.map((k) => selected.get(k))]);
			// A second series differing only by a discarded label cannot safely be attributed.
			const number = /^[+]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(match[1]) ? Number(match[1]) : NaN;
			this.values.set(key, this.values.has(key) ? NaN : number);
			if (name === "node_filesystem_size_bytes") this.filesystems = true;
			if (name === "node_cpu_seconds_total" && selected.get("mode") === "idle")
				this.cpus.add(selected.get("cpu")!);
		}
	}
	get(...series: string[]) {
		const value = this.values.get(JSON.stringify(series));
		if (value !== undefined && !Number.isFinite(value)) invalid();
		return value;
	}
	need(...series: string[]) {
		return this.get(...series) ?? invalid();
	}
	flag(...series: string[]) {
		const n = this.get(...series);
		if (n !== undefined && n !== 0 && n !== 1) invalid();
		return n;
	}
	cpu(epoch: string): HostReading | null {
		if (!this.cpus.size) return null;
		const sum = (mode: string) => {
			let total = 0;
			for (const id of this.cpus) total += this.need("node_cpu_seconds_total", id, mode);
			return Number.isFinite(total) ? total : invalid();
		};
		return {
			kind: "cpu",
			epoch,
			cores: this.cpus.size,
			userSeconds: sum("user"),
			systemSeconds: sum("system"),
			idleSeconds: sum("idle"),
		};
	}
	mount({ path, id, check, floorBytes }: Config["mounts"][number]): HostReading {
		const present = check ? this.flag("quest_mount_present", id) : undefined;
		if (!check && !this.filesystems) return { kind: "mount", floorBytes, state: "unchecked" };
		if (check) floorBytes = this.get("quest_mount_floor_bytes", id) ?? floorBytes;
		if (check && present === undefined) return { kind: "mount", floorBytes, state: "unchecked" };
		const totalBytes = check
			? this.get("quest_mount_total_bytes", id)
			: this.get("node_filesystem_size_bytes", path);
		if (present === 0 || (!check && totalBytes === undefined))
			return { kind: "mount", floorBytes, state: "missing" };
		const freeBytes = check
			? this.need("quest_mount_free_bytes", id)
			: this.need("node_filesystem_avail_bytes", path);
		return {
			kind: "mount",
			floorBytes,
			totalBytes: totalBytes ?? invalid(),
			freeBytes,
			state: freeBytes < floorBytes ? "low" : "ok",
		};
	}
	service({ unit, id, check }: Config["services"][number]): HostReading {
		const failed = check
			? this.flag("quest_service_failed", id)
			: this.flag("node_systemd_unit_state", unit, "failed");
		return { kind: "service", state: failed === undefined ? "unchecked" : failed ? "failed" : "ok" };
	}
}

/** One bounded scrape per endpoint and tick, shared by all dependent sources. */
export async function scrape(url: URL, stop: AbortSignal): Promise<Metrics> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 10000);
	try {
		const response = await fetch(url, {
			redirect: "error",
			signal: AbortSignal.any([stop, controller.signal]),
			headers: { Accept: "text/plain; version=0.0.4" },
		});
		if (!response.ok) invalid();
		const body = await bounded(response, 8 * 1024 * 1024);
		return new Metrics(body ?? invalid());
	} finally {
		clearTimeout(timer);
		controller.abort();
	}
}
