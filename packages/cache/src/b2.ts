// What every reader of the Backblaze B2 account's S3 API shares: its endpoint, a client, and bounded parallelism.

import { AwsClient } from "aws4fetch";

/** B2's S3 endpoint and region for the account's `us-east-005` buckets. */
export const ENDPOINT = "https://s3.us-east-005.backblazeb2.com";
export const REGION = "us-east-005";

/** A client signing with one application key. No retries of its own: {@link resend} chooses which requests retry. */
export const client = (accessKeyId: string, secretAccessKey: string) =>
	new AwsClient({ accessKeyId, secretAccessKey, service: "s3", region: REGION, retries: 0 });

/** The answers B2 gives during its bursts of brief failures, which are sent again. */
const TRANSIENT = new Set([429, 500, 503]);

/** How many times one B2 request is sent at most. */
const TRIES = 3;

/** The mean wait before the first resend, doubling before each later one: all of them stay near a second. */
const BACKOFF = 250;

/**
 * `send`'s answer, sending it again after a {@link TRANSIENT} answer, up to {@link TRIES} in all with jittered
 * exponential backoff, and the last answer if every try was refused. Another answer, or a thrown fetch, is returned or
 * thrown at once. `what` names the request in the log line each resend leaves.
 */
export async function resend(what: string, send: () => Promise<Response>): Promise<Response> {
	for (let tried = 1; ; tried++) {
		const response = await send();
		if (tried === TRIES || !TRANSIENT.has(response.status)) return response;
		console.warn(`B2 answered ${response.status}, resending: ${what}`);
		await discard(response);
		await scheduler.wait(BACKOFF * 2 ** (tried - 1) * (0.5 + Math.random()));
	}
}

/**
 * A client like `b2` whose every request goes through {@link resend}, for pushes, which fail whole on one failed call.
 * A `524` copy timeout would only time out again. A request's body must be resendable, such as a string.
 */
export function retrying(b2: AwsClient): AwsClient {
	const { accessKeyId, secretAccessKey, service, region } = b2;
	return new (class extends AwsClient {
		override fetch(...args: Parameters<AwsClient["fetch"]>): Promise<Response> {
			const [input, init] = args;
			const what =
				input instanceof Request ? `${input.method} ${input.url}` : `${init?.method ?? "GET"} ${input}`;
			return resend(what, () => super.fetch(...args));
		}
	})({ accessKeyId, secretAccessKey, service, region, retries: 0 });
}

/** SigV4's timestamp for `now`, so a presigned URL's lifetime runs from the request's clock. */
export const amzDate = (now: number) => new Date(now).toISOString().replace(/[-:]|\.\d{3}/g, "");

/** Drops a body the Worker won't forward. One that already failed has nothing left to drop. */
export async function discard(response: Response): Promise<void> {
	await response.body?.cancel().catch(() => {});
}

/** How many B2 requests one Worker request keeps in flight: a Worker opens six connections at once. */
const PARALLEL = 6;

/** Runs `work` over `items`, {@link PARALLEL} at a time, keeping their order. None starts after one fails. */
export async function each<T, R>(items: T[], work: (item: T) => Promise<R>): Promise<R[]> {
	const out: R[] = new Array(items.length);
	let next = 0;
	let failed = false;
	const worker = async () => {
		while (!failed && next < items.length) {
			const i = next++;
			try {
				out[i] = await work(items[i] as T);
			} catch (error) {
				failed = true;
				throw error;
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, worker));
	return out;
}

/** B2's `Code: Message` from an S3 error body, which a bare status hides, else nothing. */
export function errorCode(body: string): string | undefined {
	const code = /<Code>([^<]*)<\/Code>/.exec(body)?.[1];
	if (code === undefined) return undefined;
	const message = /<Message>([^<]*)<\/Message>/.exec(body)?.[1];
	return (message ? `${code}: ${message}` : code).slice(0, 200);
}

/** `response`'s status, with B2's error code or a success's `Content-Range`, once its body is consumed. */
export async function answer(response: Response): Promise<string> {
	if (response.ok) {
		await discard(response);
		const range = response.headers.get("Content-Range");
		return range === null ? String(response.status) : `${response.status} (${range})`;
	}
	const code = errorCode(await response.text().catch(() => ""));
	return code === undefined ? String(response.status) : `${response.status} (${code})`;
}
