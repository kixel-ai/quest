// Measure one step of a job without granting it any upload credentials.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { CI_NAME_LIMIT, type CommandMetrics } from "@kixel-ai/quest-core/core";

import { follow, forwards, interrupts, requested } from "./interrupt";
import { NIX_JSON_LOG, nixLog } from "./nix-log";
import { cgroupMetrics, ciSlice, cpuDelegated, measuredRun, systemdScopes } from "./supervise";

/** CI fields from a private scope, or counter differences in a reused runner cgroup. */
export function ciResources(end: Partial<CommandMetrics>, start?: Partial<CommandMetrics>) {
	const delta = (key: keyof CommandMetrics) => {
		const after = end[key];
		const before = start === undefined ? 0 : start[key];
		return typeof after === "number" && typeof before === "number" && after >= before ? after - before : undefined;
	};
	return {
		cpuMs: delta("cpuMs"),
		peakMemoryBytes: start ? undefined : (end.peakMemBytes ?? undefined),
		ioReadBytes: delta("ioReadBytes"),
		ioWriteBytes: delta("ioWriteBytes"),
		psiCpuMs: delta("psiCpuMs"),
		psiMemoryMs: delta("psiMemMs"),
		psiIoMs: delta("psiIoMs"),
	};
}

// A container may expose only its delegated subtree, or no cgroup controller at all.
function counters(): Partial<CommandMetrics> {
	if (process.platform !== "linux") return {};
	try {
		const path = /^0::(\/.*)$/m.exec(readFileSync("/proc/self/cgroup", "utf8"))?.[1];
		if (!path || path.includes("..")) return {};
		const group = join("/sys/fs/cgroup", path);
		if (path === "/" && !existsSync(join(group, "memory.current"))) return {};
		return cgroupMetrics(group);
	} catch (error) {
		process.stderr.write(`quest ci run: cannot read runner counters: ${error}\n`);
		return {};
	}
}

// As in gate, use Bun's per-child rusage when the runner has no systemd user manager.
declare const Bun: {
	spawn(
		command: string[],
		options: { env: NodeJS.ProcessEnv; stdin: "inherit"; stdout: "inherit"; stderr: "pipe" | "inherit" },
	): {
		stderr: ReadableStream<Uint8Array> | undefined;
		exited: Promise<number>;
		resourceUsage(): { cpuTime: { total: bigint }; maxRSS: number } | undefined;
		kill(signal: NodeJS.Signals): void;
	};
};

/** Run a stage once, appending its measurements even on a nonzero exit. */
export async function ciRun(name: string, command: string[], env: NodeJS.ProcessEnv): Promise<number> {
	const dir = env.QUEST_CI_METRICS_DIR;
	if (!dir) throw new Error("quest ci run needs QUEST_CI_METRICS_DIR");
	if (!name || name.length > CI_NAME_LIMIT) throw new Error("invalid --stage name");
	const nix = basename(command[0]) === "nix" ? nixLog([]) : undefined;
	const argv = nix ? [command[0], ...NIX_JSON_LOG, ...command.slice(1)] : command;
	const log = async (stderr: Readable) => {
		const line = nix!.stream();
		for await (const raw of createInterface({ input: stderr, crlfDelay: Infinity })) {
			const text = line(raw);
			if (text !== null) process.stderr.write(text + "\n");
		}
	};
	let scoped = false;
	if (process.platform === "linux") {
		try {
			systemdScopes.check();
			scoped = true;
		} catch {
			// Select the counter baseline before launching. Never retry a command.
		}
	}
	let status: number;
	let resources = ciResources({});
	const started = performance.now();
	const cancel = interrupts();
	let drained: Promise<void> | undefined;
	try {
		if (scoped) {
			const unit = `quest-ci-${randomUUID()}.scope`;
			const slice = ciSlice(unit)!;
			try {
				({ status } = await measuredRun(unit, process.cwd(), argv, {
					env,
					cancel,
					slice,
					resources: (group) => {
						// A gate's own scope is a sibling. Read their shared slice while the holder is alive.
						const parent = dirname(group);
						if (basename(parent) !== slice) throw new Error("unexpected CI slice");
						resources = ciResources(cgroupMetrics(parent));
					},
					stderr: nix
						? (stream) => {
								drained = log(stream);
							}
						: undefined,
				}));
			} finally {
				// --collect releases the scope, but its implicitly created parent slice can stay active.
				const stop = spawnSync("systemctl", ["--user", "stop", "--no-block", slice], { env, stdio: "inherit" });
				if (stop.status !== 0)
					process.stderr.write(
						`quest ci run: cannot stop ${slice}: ${stop.error ?? stop.status ?? stop.signal}\n`,
					);
				// Drop the runtime CPUWeight its gates set (see `weighCiSlice`), which systemd keeps past the slice.
				if (cpuDelegated()) {
					const revert = spawnSync("systemctl", ["--user", "revert", "--no-reload", slice], {
						env,
						stdio: ["ignore", "ignore", "inherit"],
					});
					if (revert.status !== 0)
						process.stderr.write(
							`quest ci run: cannot revert ${slice}: ${revert.error ?? revert.status ?? revert.signal}\n`,
						);
				}
			}
		} else {
			const before = counters();
			const child = Bun.spawn(argv, {
				env,
				stdin: "inherit",
				stdout: "inherit",
				stderr: nix ? "pipe" : "inherit",
			});
			const close = follow(
				cancel,
				() => {
					if (forwards(cancel.signal)) child.kill(requested(cancel.signal));
				},
				() => child.kill("SIGKILL"),
			);
			try {
				if (child.stderr) drained = log(Readable.fromWeb(child.stderr));
				status = await child.exited;
			} finally {
				close();
			}
			resources = ciResources(counters(), before);
			const usage = child.resourceUsage();
			if (usage) {
				resources.cpuMs ??= Number(usage.cpuTime.total) / 1000;
				resources.peakMemoryBytes = usage.maxRSS;
			}
		}
	} finally {
		cancel.close();
		await drained;
	}
	const summary = nix?.summary();
	const caches = Object.values(summary?.substituters ?? {});
	const row = {
		name,
		status: cancel.signal.aborted ? "cancelled" : status === 0 ? "success" : "failure",
		wallMs: Math.round(performance.now() - started),
		...resources,
		nixBuiltPaths: summary?.builds,
		nixSubstitutedPaths: summary && caches.reduce((total, cache) => total + cache.paths, 0),
		nixDownloadedBytes: summary && caches.reduce((total, cache) => total + cache.downloadBytes, 0),
	};
	try {
		mkdirSync(dir, { recursive: true });
		appendFileSync(join(dir, "stages.jsonl"), JSON.stringify(row) + "\n");
	} catch (error) {
		// A missing artifact must not change the required build result.
		process.stderr.write(`quest ci run: cannot save stage: ${error}\n`);
	}
	return status;
}
