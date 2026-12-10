// Reading a GitHub answer whole only while it is small. An answer is read whole to be kept or shared, and GitHub
// answers some reads, such as a large pull request's diff, with tens of megabytes, which read whole would reset the
// Durable Object reading it; past a bound one streams through to its one reader instead, so no answer's size sets
// how much memory reading it holds.

/** The most bytes of an answer read whole before it streams through instead. */
export const WHOLE = 8 * 1024 * 1024;

/** `body` read whole when it ends within `limit` bytes; otherwise a stream of all of it, the bytes already read first. */
export async function bounded(
	body: ReadableStream<Uint8Array> | null,
	limit = WHOLE,
): Promise<{ whole: Uint8Array } | { stream: ReadableStream<Uint8Array> }> {
	if (body === null) return { whole: new Uint8Array() };
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
		chunks.push(chunk.value);
		size += chunk.value.byteLength;
		if (size > limit)
			return {
				stream: new ReadableStream<Uint8Array>({
					async pull(controller) {
						const next = chunks.shift() ?? (await reader.read()).value;
						if (next === undefined) controller.close();
						else controller.enqueue(next);
					},
					cancel: (reason) => reader.cancel(reason),
				}),
			};
	}
	const whole = new Uint8Array(size);
	let at = 0;
	for (const chunk of chunks) {
		whole.set(chunk, at);
		at += chunk.byteLength;
	}
	return { whole };
}
