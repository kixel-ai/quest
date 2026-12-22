import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { type HostReading, type HostSource, type HostSnapshot, parseHostSnapshot } from "@kixel-ai/quest-protocol/host";
import type { Config } from "./config";
import { scrape } from "./exporter";
import * as native from "./native";

type Read = () => HostReading | null | Promise<HostReading | null>;

/** One bounded set of sources and reset histories per publisher, independent of relay sessions. */
export function sampler(config: Config, signal: AbortSignal) {
	// Frame timestamps must strictly increase even if the host corrects its wall clock.
	const startedAt = Date.now();
	let capturedAt = startedAt - 1;
	const incarnation = randomUUID();
	// Hashing with a secret keeps the boot ID, and device names a reader could guess, off the wire.
	const secret =
		process.platform === "linux" ? readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() : randomUUID();
	const opaque = (input: string) => createHash("sha256").update(`${secret}:${input}`).digest("hex");
	const boot = opaque("boot");
	let sample = 0;
	// Include the actual configured device, even when a deployment reassigns a public alias.
	const deviceEpoch = (device: string) => opaque("device:" + device);
	const previous = new Map<string, HostSource>();
	return async (): Promise<HostSnapshot> => {
		// A correction can also happen between two reads of the same frame.
		capturedAt++;
		const now = () => {
			capturedAt = Math.max(capturedAt, Date.now());
			return capturedAt;
		};
		const node = config.node && scrape(config.node, signal);
		const cache = config.cache && scrape(config.cache, signal);
		const tasks: Promise<HostSource>[] = [];
		function source(kind: HostSource["kind"], id: string, read: Read) {
			const key = kind + ":" + id;
			const last = previous.get(key)?.observation ?? null;
			async function observe(): Promise<HostSource> {
				try {
					const reading = await read();
					if (reading) {
						return { kind, id, status: "ok", observation: { observedAt: now(), reading } };
					}
					if (!last) return { kind, id, status: "unavailable", observation: null };
				} catch {
					// Never serialize an exporter error, URL, or local path.
				}
				return { kind, id, status: "error", observation: last };
			}
			tasks.push(observe());
		}
		// A device name may be reused before reboot. Keep its suffix through subsequent scrapes.
		function epoch(kind: "disk" | "network" | "cache", id: string, a: number, b: number, base: string) {
			const old = previous.get(kind + ":" + id)?.observation?.reading;
			if (!old || old.kind !== kind || !(old.epoch === base || old.epoch.startsWith(base + ":"))) return base;
			const [x, y] =
				old.kind === "disk"
					? [old.readBytes, old.writtenBytes]
					: old.kind === "network"
						? [old.receivedBytes, old.sentBytes]
						: [old.lookupHits, old.lookupMisses];
			return a < x || b < y ? base + ":" + randomUUID() : old.epoch;
		}
		source("cpu", "host", async () => (node ? (await node).cpu(boot) : native.cpu(boot)));
		source("memory", "host", async () => {
			if (!node) return native.memory();
			const metrics = await node;
			const totalBytes = metrics.get("node_memory_MemTotal_bytes");
			return totalBytes === undefined
				? null
				: { kind: "memory", totalBytes, availableBytes: metrics.need("node_memory_MemAvailable_bytes") };
		});
		for (const id of ["cpu", "memory", "io"])
			source("pressure", id, async () => {
				if (!node) return native.pressure(id, boot);
				const metrics = await node;
				const someSeconds = metrics.get(`node_pressure_${id}_waiting_seconds_total`);
				return someSeconds === undefined
					? null
					: {
							kind: "pressure",
							epoch: boot,
							someSeconds,
							fullSeconds: metrics.get(`node_pressure_${id}_stalled_seconds_total`) ?? null,
						};
			});
		for (const { id, device } of config.disks)
			source("disk", id, async () => {
				if (!node) return null;
				const metrics = await node;
				const readBytes = metrics.get("node_disk_read_bytes_total", device);
				if (readBytes === undefined) return null;
				const writtenBytes = metrics.need("node_disk_written_bytes_total", device);
				return {
					kind: "disk",
					readBytes,
					writtenBytes,
					epoch: epoch("disk", id, readBytes, writtenBytes, deviceEpoch(device)),
				};
			});
		for (const { id, device } of config.interfaces)
			source("network", id, async () => {
				if (!node) return null;
				const metrics = await node;
				const receivedBytes = metrics.get("node_network_receive_bytes_total", device);
				if (receivedBytes === undefined) return null;
				const sentBytes = metrics.need("node_network_transmit_bytes_total", device);
				return {
					kind: "network",
					receivedBytes,
					sentBytes,
					epoch: epoch("network", id, receivedBytes, sentBytes, deviceEpoch(device)),
				};
			});
		source("cache", "server", async () => {
			if (!cache) return null;
			const metrics = await cache;
			const lookupHits = metrics.need("mbx_cache_action_hits_total");
			const lookupMisses = metrics.need("mbx_cache_action_misses_total");
			const start = metrics.get("process_start_time_seconds");
			return {
				kind: "cache",
				lookupHits,
				lookupMisses,
				epoch:
					start === undefined
						? epoch("cache", "server", lookupHits, lookupMisses, incarnation)
						: "process:" + start,
			};
		});
		source("ci", "work", () => native.workload(config.cgroup, opaque));
		for (const mount of config.mounts)
			source("mount", mount.id, async () => (node ? (await node).mount(mount) : native.mount(mount)));
		for (const service of config.services)
			source("service", service.id, async () =>
				node ? (await node).service(service) : { kind: "service", state: "unchecked" },
			);
		const sources = await Promise.all(tasks);
		for (const source of sources) previous.set(source.kind + ":" + source.id, source);
		return parseHostSnapshot({
			version: 1,
			scope: config.scope,
			startedAt,
			incarnation,
			sample: ++sample,
			capturedAt: now(),
			sources,
		});
	};
}
