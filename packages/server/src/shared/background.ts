/** Background work that repeats until it is stopped. */
export interface Loop {
	/** Run now and repeatedly thereafter. */
	start(): void;
	/** Start nothing more, resolving once whatever is running ends. */
	stop(): Promise<void>;
}

/** A failure no retry can fix, so a worker drops the item rather than let it block later ones. */
export class PermanentError extends Error {}

/** Run `work`, which handles its own failures, now and again after the milliseconds each run returns. */
export function repeat(work: () => Promise<number>): Loop {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let running: Promise<void> = Promise.resolve();
	let stopped = false;
	const run = () => {
		running = work().then((delay) => {
			if (!stopped) timer = setTimeout(run, delay);
		});
	};
	return {
		start: run,
		stop() {
			stopped = true;
			clearTimeout(timer);
			return running;
		},
	};
}

/**
 * Run `work` in the background, one run at a time. A call during a run asks for one more after it, so work that starts
 * by reading what is missing never misses a row written before the call. A failure is logged for a later call to retry.
 * `stop` aborts the signal `work` checks between items and makes later calls start nothing.
 */
export function singleFlight(work: (stopping: AbortSignal) => Promise<void>, failure: string) {
	const stopping = new AbortController();
	const { signal } = stopping;
	let running: Promise<void> | null = null;
	let again = false;
	return {
		schedule(): Promise<void> {
			if (signal.aborted) return running ?? Promise.resolve();
			again = true;
			running ??= (async () => {
				while (again && !signal.aborted) {
					again = false;
					try {
						await work(signal);
					} catch (error) {
						console.error(failure, error);
					}
				}
				running = null;
			})();
			return running;
		},
		stop(): Promise<void> {
			stopping.abort();
			return running ?? Promise.resolve();
		},
	};
}
