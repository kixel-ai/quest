import { drain, reap, STOP_TIMEOUT, send } from "./groups";
import { signalProcess, type spawnPiped } from "./program";

/** A cancelled reader must release its pipe even if an orphan outside the session kept the write end. */
async function* chunks(stream: ReadableStream<Uint8Array>, signal: AbortSignal) {
	const reader = stream.getReader();
	const cancel = () => {
		void reader.cancel().catch(() => {});
	};
	signal.addEventListener("abort", cancel, { once: true });
	try {
		while (!signal.aborted) {
			const { done, value } = await reader.read();
			if (done) break;
			yield value;
		}
	} finally {
		signal.removeEventListener("abort", cancel);
		reader.releaseLock();
	}
}

/**
 * Read both pipes and wait for the leader. On cancellation give it the same grace as a gate teardown,
 * then kill and confirm its whole group, even when the leader left first. POSIX callers spawn detached.
 */
export async function collectPiped(
	child: ReturnType<typeof spawnPiped>,
	read: (chunks: AsyncIterable<Uint8Array>) => Promise<string>,
	signal: AbortSignal,
	killGraceMs = STOP_TIMEOUT,
): Promise<[number, string, string]> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const pipes = new AbortController();
	const groups = new Set<number>();
	const kill = () => {
		clearTimeout(timer);
		pipes.abort();
		if (process.platform === "win32") {
			if (child.exitCode === null && child.signalCode === null) signalProcess(child.pid, "SIGKILL");
		} else reap(child.pid, groups);
	};
	const stop = () => {
		if (process.platform !== "win32") send(child.pid, "SIGTERM");
		if (process.platform === "win32" || child.exitCode !== null || child.signalCode !== null) kill();
		else timer = setTimeout(kill, killGraceMs);
	};
	signal.addEventListener("abort", stop, { once: true });
	const output = [read(chunks(child.stdout, pipes.signal)), read(chunks(child.stderr, pipes.signal))] as const;
	if (signal.aborted) stop();
	try {
		return await Promise.all([
			child.exited.then((code) => {
				if (signal.aborted && !pipes.signal.aborted) kill();
				return code;
			}),
			...output,
		]);
	} catch (error) {
		// Losing one pipe must not abandon the child or leave its other pipe open.
		if (!pipes.signal.aborted) kill();
		await child.exited;
		throw error;
	} finally {
		signal.removeEventListener("abort", stop);
		clearTimeout(timer);
		if (groups.size) await drain(groups);
	}
}
