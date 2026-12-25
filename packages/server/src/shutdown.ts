import type { Loop } from "./shared/background";
import { removeScratch } from "./shared/scratch";

/** How long a shutdown waits for running work: Bun's idle timeout (src/main.ts), past which no request is answered. */
const GRACE = 30_000;

/**
 * Stop accepting requests and starting background work, wait up to `grace` ms for what is running, then remove this
 * process's temporary clones. The next boot's sweeps retry whatever was cut off.
 */
export async function shutdown(
	server: { stop(closeActiveConnections?: boolean): Promise<void> },
	loops: readonly Pick<Loop, "stop">[],
	grace = GRACE,
): Promise<void> {
	const { promise, resolve, reject } = Promise.withResolvers<boolean>();
	const timer = setTimeout(() => resolve(false), grace);
	Promise.all([server.stop(), ...loops.map((loop) => loop.stop())]).then(() => resolve(true), reject);
	try {
		if (!(await promise)) {
			console.error(`requests or background work outlasted the ${grace} ms shutdown grace and were cut off`);
			void server.stop(true);
		}
	} finally {
		clearTimeout(timer);
		await removeScratch();
	}
}
