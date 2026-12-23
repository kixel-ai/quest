/**
 * Run `work` in the background, one run at a time. A call during a run asks for one more after it, so work that starts
 * by reading what is missing never misses a row written before the call. A failure is logged for a later call to retry.
 */
export function singleFlight(work: () => Promise<void>, failure: string): () => Promise<void> {
	let running: Promise<void> | null = null;
	let again = false;
	return () => {
		again = true;
		running ??= (async () => {
			while (again) {
				again = false;
				try {
					await work();
				} catch (error) {
					console.error(failure, error);
				}
			}
			running = null;
		})();
		return running;
	};
}
