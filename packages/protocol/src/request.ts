/** Bound a single HTTP attempt, including its body, while honoring an earlier caller cancellation. */
export function requestSignal(milliseconds: number, signal?: AbortSignal): AbortSignal {
	signal?.throwIfAborted();
	const timeout = AbortSignal.timeout(Math.ceil(milliseconds));
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
