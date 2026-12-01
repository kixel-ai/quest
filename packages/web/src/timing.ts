import { AsyncLocalStorage } from "node:async_hooks";
import { createMiddleware } from "hono/factory";

// How long each part of a page took, sent as its `Server-Timing` header, so a slow page says which read holds it up.
// A Worker's clock advances only across I/O, which is all these parts wait on.

/**
 * One timed part of a page: how long it took and, for a fan-out, its longest repository read and how many repositories
 * gave a kept part rather than wait.
 */
interface Part {
	name: string;
	ms: number;
	slowest: { repository: string; ms: number } | null;
	kept: number;
}

/** The parts one request timed, in the order they finished. */
const page = new AsyncLocalStorage<Part[]>();
/** The part a read runs under, which a fan-out inside it reports its longest repository read to. */
const within = new AsyncLocalStorage<Part>();

/**
 * Times each request it wraps, answering with every part {@link part} timed and the whole as `total`. A failed request
 * answers with none, as what failed may be a repository the person lost access to.
 */
export const timed = createMiddleware(async (c, next) => {
	const parts: Part[] = [];
	const start = Date.now();
	await page.run(parts, next);
	if (c.error) return;
	c.res.headers.append(
		"Server-Timing",
		header([...parts, { name: "total", ms: Date.now() - start, slowest: null, kept: 0 }]),
	);
});

/** Runs `read` as the part `name` of the page being timed; outside one, just runs it. */
export async function part<T>(name: string, read: () => Promise<T>): Promise<T> {
	const parts = page.getStore();
	if (!parts) return read();
	// Reads report into `sink`, and the part publishes a copy, so a read still in flight once it ends changes nothing.
	const sink: Part = { name, ms: 0, slowest: null, kept: 0 };
	const start = Date.now();
	let failed = false;
	try {
		return await within.run(sink, read);
	} catch (e) {
		failed = true;
		throw e;
	} finally {
		// A failed part may have failed on a repository the person just lost access to, which a caller that catches
		// the failure, as the page header's tally does, would otherwise still name, so it keeps only its duration.
		parts.push({ name, ms: Date.now() - start, slowest: failed ? null : sink.slowest, kept: sink.kept });
	}
}

/** `read`'s result and how long it took. */
export async function measured<T>(read: () => Promise<T>): Promise<{ value: T; ms: number }> {
	const start = Date.now();
	const value = await read();
	return { value, ms: Date.now() - start };
}

/**
 * Notes that `repository`'s read took `ms`, kept when the longest so far in the part it runs under. Only once the
 * person's access to it is confirmed, since the header names it.
 */
export function repository(repository: string, ms: number): void {
	const timing = within.getStore();
	if (timing && (timing.slowest === null || ms > timing.slowest.ms)) timing.slowest = { repository, ms };
}

/** Notes that a repository gave a kept part rather than wait, which the part it runs under counts. */
export function kept(): void {
	const timing = within.getStore();
	if (timing) timing.kept += 1;
}

/** `parts` as a `Server-Timing` value, each fan-out naming its longest repository read and counting its kept parts. */
function header(parts: Part[]): string {
	return parts
		.map(({ name, ms, slowest, kept }) => {
			const notes = [
				...(slowest === null ? [] : [`longest ${slowest.repository} ${slowest.ms}ms`]),
				...(kept === 0 ? [] : [`${kept} kept`]),
			];
			return notes.length === 0 ? `${name};dur=${ms}` : `${name};dur=${ms};desc="${notes.join(", ")}"`;
		})
		.join(", ");
}
