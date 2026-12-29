// Five alternating runs of the 147-file CLI suite on 128 Linux ARM64 CPUs (#2913) took a median 21.10s
// with 24 workers and 20.57s with 32. Their ranges overlapped, so use the smaller pool.
export const JS_WORKER_CAP = 24;

/** A caller's budget, also inherited by a nested run that already has its share of the host. */
export function explicitWorkers(given: string | undefined): number | undefined {
	if (given === undefined) return undefined;
	if (!/^[1-9]\d*$/.test(given) || !Number.isSafeInteger(Number(given)))
		throw new Error(`QUEST_WORKERS must be a positive integer, not ${given}`);
	return Number(given);
}
