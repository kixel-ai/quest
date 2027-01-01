import type { AwsClient } from "aws4fetch";
import { backoff } from "../r2";
import { logError } from "../response";
import { discard } from "../s3";

/**
 * How many times one response resumes a body R2 fails to finish. The response already sent its status and length, so
 * the only other outcome is a reset connection, which Nix answers by disabling the whole cache for a minute.
 */
const RESUMES = 5;

/**
 * Bytes `start` through `end` of the object at `url` with `etag`: `body` if given, which starts at `start`, else a
 * ranged read, resumed from where it broke with another ranged read, up to {@link RESUMES} times.
 */
export function resume(
	r2: AwsClient,
	url: string,
	key: string,
	from: {
		body: ReadableStream<Uint8Array> | null;
		start: number;
		end: number;
		etag: string;
		lost: (error: unknown) => void;
	},
): ReadableStream<Uint8Array> {
	let reader = from.body?.getReader();
	const length = from.end - from.start + 1;
	let sent = 0;
	// The first ranged read, when no body was given, is no resume.
	let resumes = from.body === null ? -1 : 0;
	let cancelled = false;
	let failure: unknown;

	return new ReadableStream({
		async pull(controller) {
			while (!cancelled) {
				if (reader !== undefined) {
					try {
						const chunk = await reader.read();
						if (cancelled) return;
						if (!chunk.done) {
							sent += chunk.value.byteLength;
							return controller.enqueue(chunk.value);
						}
						if (sent === length) return controller.close();
						throw new Error(`premature EOF after ${sent} of ${length} bytes`);
					} catch (error) {
						if (cancelled) return;
						// Every byte already arrived; only the end of the stream was lost.
						if (sent === length) return controller.close();
						logError(`Nix cache body read failed at byte ${from.start + sent}, resuming: ${key}`, error);
						failure = error;
						reader = undefined;
					}
				}
				const at = from.start + sent;
				if (resumes++ >= RESUMES) {
					logError(`Nix cache body failed at byte ${at}, out of resumes: ${key}`, failure);
					from.lost(failure);
					return controller.error(failure);
				}
				if (resumes > 0) {
					await backoff("GET", resumes);
					if (cancelled) return;
				}
				// Only the same object continues the stream: another etag ends the stream instead of splicing another
				// object's bytes. It is compared rather than sent as If-Match, which aws4fetch would sign and Cloudflare may
				// drop from a subrequest (Range it leaves unsigned).
				try {
					const next = await r2.fetch(url, { headers: { Range: `bytes=${at}-${from.end}` } });
					// The ETag first, so a replaced object of another size ends the stream rather than spending resumes.
					if (next.status === 206 && next.headers.get("ETag") !== from.etag) {
						await discard(next);
						return controller.error(new Error(`object changed mid-read: ${key}`));
					}
					const answered = next.headers.get("Content-Range");
					if (next.status !== 206 || !next.body || !answered?.startsWith(`bytes ${at}-${from.end}/`)) {
						await discard(next);
						throw new Error(`ranged read answered ${next.status} (${answered})`);
					}
					if (cancelled) return next.body.cancel();
					reader = next.body.getReader();
				} catch (error) {
					logError(`Nix cache ranged read failed at byte ${at}: ${key}`, error);
					failure = error;
				}
			}
		},
		cancel(reason) {
			cancelled = true;
			return reader?.cancel(reason);
		},
	});
}
