import { availableParallelism } from "node:os";
import type { Canceller } from "../sys/interrupt";
import { worktree } from "./failures";
import { COMMAND_CPUS, gate, LIGHT_CPUS, LIGHT_MEMORY } from "./gate";
import type { JsPackage } from "./js-workspace";
import { isTestEntry } from "./task-cache";
import type { TestIO } from "./test-exec";
import type { Unit } from "./test-plan";
import type { commands } from "./test-runtime";
import type { Batch, Scheduler } from "./test-scheduler";
import { leasedWorkers, workerShare } from "./test-workers";

export function planBatch(units: Unit[], listed: string[] | null): Batch {
	const first = units[0]!;
	const { task } = first;
	const files = task.workspace === "js" ? testFiles(units, listed!) : null;
	const quick =
		(task.phase === "fast" && task.workspace !== "cargo" && !task.caches.includes("mbx")) ||
		(files !== null && files <= SMALL_SUITE && !task.caches.includes("mbx"));
	const base = quick ? LIGHT_CPUS : COMMAND_CPUS;
	// A small memory declaration also defaults to one CPU in sized().
	const cpus = task.cpus ?? (task.memory !== null && task.memory <= LIGHT_MEMORY ? LIGHT_CPUS : base);
	return {
		units,
		task,
		weight: task.cpus ?? files ?? base,
		order: files ?? task.cpus ?? base,
		cpus,
		quick,
		backfill: quick && cpus <= LIGHT_CPUS && (task.memory ?? LIGHT_MEMORY) <= LIGHT_MEMORY,
	};
}
/** The most test files of a suite that goes first: this repository's of 15 takes under a second. */
const SMALL_SUITE = 16;

/** How many of the `listed` files are tests of the JS packages `units` name. */
function testFiles(units: Unit[], listed: string[]): number | null {
	const dirs = units.map((unit) => `${(unit.member as JsPackage).dir}/`);
	const count = listed.filter((path) => isTestEntry(path) && dirs.some((dir) => path.startsWith(dir))).length;
	return count === 0 ? null : count;
}

/** Keep the last part of a task's output for the failure digest without retaining an entire CI log. */
function boundedTail(maxLines = 40, maxBytes = 8 * 1024): { push(line: string): void; text(): string } {
	const lines: string[] = [];
	let bytes = 0;
	const ending = (value: string, limit: number): string => {
		const encoded = Buffer.from(value);
		if (encoded.length <= limit) return value;
		let start = encoded.length - limit;
		while (start < encoded.length && (encoded[start]! & 0xc0) === 0x80) start++;
		return encoded.subarray(start).toString("utf8");
	};
	return {
		push(line) {
			const value = ending(line.replace(/\r$/, ""), maxBytes - 1);
			lines.push(value);
			bytes += Buffer.byteLength(value) + 1;
			while (lines.length > maxLines || bytes > maxBytes) {
				const first = lines[0]!;
				const firstBytes = Buffer.byteLength(first) + 1;
				const excess = bytes - maxBytes;
				if (lines.length > maxLines || excess >= firstBytes) {
					lines.shift();
					bytes -= firstBytes;
					continue;
				}
				const shortened = ending(first, firstBytes - excess - 1);
				lines[0] = shortened;
				bytes += Buffer.byteLength(shortened) - Buffer.byteLength(first);
			}
		},
		text: () => lines.join("\n"),
	};
}

/** Write each line `stream` carries with `prefix`, returning the function that writes a last unterminated line. */
function prefixed(
	prefix: string,
	stream: NodeJS.ReadableStream,
	write: (text: string) => void,
	observe?: (line: string) => void,
): () => void {
	let rest = "";
	const emit = (line: string) => {
		const prefixedLine = `${prefix}${line}`;
		observe?.(prefixedLine);
		write(`${prefixedLine}\n`);
	};
	stream.setEncoding("utf8");
	stream.on("data", (chunk: string) => {
		const lines = (rest + chunk).split("\n");
		rest = lines.pop()!;
		for (const line of lines) emit(line);
	});
	return () => {
		if (rest !== "") emit(rest);
		rest = "";
	};
}

/** Run one batch. Admission releases the waiter before the command completes. A heavy one first waits for `turn`. */
export async function runBatch(
	top: string,
	io: TestIO,
	launch: ReturnType<typeof commands>,
	queued: Batch,
	cancel: Canceller,
	workers: number | undefined,
	turn: Promise<void> | undefined,
	onAdmit: () => Scheduler,
	request: () => void,
) {
	const { runtimeOf, envOf, width, command } = launch;
	const { units: batch, task } = queued;
	const first = batch[0]!;
	const workspaceTask = task.workspace !== null;
	const runtime = runtimeOf(batch);
	const label = workspaceTask ? `${task.name} (${batch.map((unit) => unit.member!.name).join(", ")})` : first.name;
	const prefix = `${(workspaceTask ? task.name : first.name).padEnd(width)} | `;
	const tail = boundedTail();
	const env = envOf(batch, runtime);
	const flushes: (() => void)[] = [];
	let started: number | undefined;
	const code = await (io.gate ?? gate)(command(batch, runtime), {
		cpus: task.cpus ?? undefined,
		memory: task.memory ?? undefined,
		quick: queued.quick,
		profileKey: workspaceTask && batch.length === 1 ? `task:${task.name}:${first.member!.name}` : `task:${task.name}`,
		run: {
			cwd: top,
			env,
			heavy: () => {
				// Sizing happens before gate's first await. A learned peak can move this request into the heavy queue,
				// leaving the light slot free for the next one to ask.
				queued.backfill = false;
				return turn;
			},
			...(process.platform === "win32" && !("develop" in runtime) ? { childEnv: task.environment } : {}),
			cancel,
			tree: () => worktree(top),
			say: (text) => {
				tail.push(`${prefix}${text}`);
				io.stderr(`${prefix}${text}\n`);
			},
			output: (stdout, stderr) =>
				flushes.push(
					prefixed(prefix, stdout, io.stdout, (line) => tail.push(line)),
					prefixed(prefix, stderr, io.stderr, (line) => tail.push(line)),
				),
			admitted: (grant) => {
				if (grant) queued.cpus = grant.grantedCpus;
				const state = onAdmit();
				const { admitted } = state;
				const pending = [...state.waiting, ...state.ready];
				const share =
					workers === undefined
						? leasedWorkers(
								queued,
								admitted,
								pending,
								io.cpus ?? availableParallelism(),
								grant,
								io.env.QUEST_GATE_LEASE,
							)
						: workerShare(workers, queued, [...admitted, ...pending]);
				started = io.now();
				io.stderr(`quest: ${label} started\n`);
				request();
				return { QUEST_WORKERS: String(share) };
			},
		},
	}).catch((error: unknown) => {
		const message = `${prefix}quest: ${error instanceof Error ? error.message : String(error)}`;
		tail.push(message);
		io.stderr(`${message}\n`);
		return 1;
	});
	for (const flush of flushes) flush();

	return { code, started, label, prefix, tail };
}
