import { readFileSync, statSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { cpus, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { HostReading } from "@kixel-ai/quest-protocol/host";
import { readDarwinMemory } from "../gate";
import type { Config } from "./config";

function field(input: string, re: RegExp): number {
	const value = Number(re.exec(input)?.[1]);
	if (!Number.isFinite(value)) throw new Error("missing kernel statistic");
	return value;
}

/** Whole-host CPU totals across logical cores, in seconds. */
export function cpu(epoch: string): HostReading | null {
	const cores = cpus();
	if (!cores.length) return null;
	const sum = (key: "user" | "sys" | "idle") => cores.reduce((total, core) => total + core.times[key], 0) / 1000;
	return {
		kind: "cpu",
		epoch,
		cores: cores.length,
		userSeconds: sum("user"),
		systemSeconds: sum("sys"),
		idleSeconds: sum("idle"),
	};
}

/** Read the kernel's capacity and reclaimable memory without the gate's cgroup clamp. */
export function memory(): HostReading | null {
	if (process.platform === "darwin")
		return { kind: "memory", totalBytes: totalmem(), availableBytes: readDarwinMemory() };
	if (process.platform !== "linux") return null;
	const input = readFileSync("/proc/meminfo", "utf8");
	return {
		kind: "memory",
		totalBytes: field(input, /^MemTotal:\s+(\d+) kB/m) * 1024,
		availableBytes: field(input, /^MemAvailable:\s+(\d+) kB/m) * 1024,
	};
}

/** Kernel PSI totals are microseconds. Older kernels omit full CPU stalls. */
export function psi(input: string, epoch: string): HostReading {
	const someSeconds = field(input, /^some .*\btotal=(\d+)/m) / 1e6;
	const fullSeconds = /^full /m.test(input) ? field(input, /^full .*\btotal=(\d+)/m) / 1e6 : null;
	return { kind: "pressure", epoch, someSeconds, fullSeconds };
}

/** Unsupported kernels need no pressure files. */
export function pressure(resource: string, epoch: string): HostReading | null {
	if (process.platform !== "linux") return null;
	try {
		return psi(readFileSync("/proc/pressure/" + resource, "utf8"), epoch);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "EOPNOTSUPP") return null;
		throw error;
	}
}

/** Measure just the configured aggregate. Discard a sample spanning directory replacement. */
export function workload(path: string | undefined, opaque: (identity: string) => string): HostReading | null {
	if (!path || process.platform !== "linux") return null;
	const identity = () => {
		const { dev, ino } = statSync(path, { bigint: true });
		return opaque(`cgroup:${dev}:${ino}`);
	};
	const epoch = identity();
	const cpuSeconds = field(readFileSync(join(path, "cpu.stat"), "utf8"), /^usage_usec (\d+)$/m) / 1e6;
	const memoryBytes = field(readFileSync(join(path, "memory.current"), "utf8"), /^(\d+)$/m);
	if (identity() !== epoch) throw new Error("cgroup changed during observation");
	return { kind: "ci", epoch, cpuSeconds, memoryBytes };
}

function mounted(path: string) {
	const target = resolve(path);
	if (process.platform === "linux") {
		// Comparing device numbers alone loses bind mounts.
		return readFileSync("/proc/self/mountinfo", "utf8")
			.split("\n")
			.some(
				(line) =>
					line
						.split(" ")[4]
						?.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8))) === target,
			);
	}
	return target === dirname(target) || statSync(target).dev !== statSync(dirname(target)).dev;
}

/** An unmounted directory must never report its parent's free space. */
export async function mount({ path, floorBytes }: Config["mounts"][number]): Promise<HostReading> {
	const missing = { kind: "mount", floorBytes, state: "missing" } as const;
	try {
		if (!mounted(path)) return missing;
		const { bsize, blocks, bavail } = await statfs(path);
		if (!mounted(path)) return missing;
		const freeBytes = bavail * bsize;
		return {
			kind: "mount",
			state: freeBytes < floorBytes ? "low" : "ok",
			floorBytes,
			freeBytes,
			totalBytes: blocks * bsize,
		};
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return missing;
		throw error;
	}
}
