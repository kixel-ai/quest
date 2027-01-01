import { AwsClient } from "aws4fetch";
import { discard } from "./s3";

/** Sign only for the configured account's R2 S3 origin. */
export function endpoint(value: string): string {
	if (!/^https:\/\/[a-f0-9]{32}\.r2\.cloudflarestorage\.com\/?$/i.test(value))
		throw new Error("Expected an account-specific NIX_R2_ENDPOINT");
	return new URL(value).origin;
}

/** Sign for R2 without automatic retries. */
export const client = (accessKeyId: string, secretAccessKey: string) =>
	new AwsClient({ accessKeyId, secretAccessKey, service: "s3", region: "auto", retries: 0 });

/** The answers R2 gives during its bursts of brief failures, which are sent again. */
const TRANSIENT = new Set([429, 500, 503]);

/** How many times one R2 request is sent at most. */
const TRIES = 3;

/** Mean initial read delay in milliseconds. */
const BACKOFF = 250;

/** Share the R2 backoff schedule between initial requests and resumed reads. */
export function backoff(method: string, attempt: number): Promise<void> {
	// R2 allows one write per second to the same key. Reads can retry sooner.
	const delay = method === "PUT" ? 1000 + Math.random() * BACKOFF : BACKOFF * (0.5 + Math.random());
	return scheduler.wait(delay * 2 ** (attempt - 1));
}

/**
 * `send`'s answer, sending it again after a {@link TRANSIENT} answer, up to {@link TRIES} in all with jittered
 * exponential backoff, and the last answer if every try was refused. Another answer, or a thrown fetch, is returned or
 * thrown at once.
 */
export async function resend(method: string, url: string, send: () => Promise<Response>): Promise<Response> {
	for (let tried = 1; ; tried++) {
		const response = await send();
		if (tried === TRIES || !TRANSIENT.has(response.status)) return response;
		console.warn(`R2 answered ${response.status}, resending: ${method} ${url}`);
		await discard(response);
		await backoff(method, tried);
	}
}

/**
 * A client like `r2` whose every request goes through {@link resend}, for pushes, which fail whole on one failed call.
 * A `524` copy timeout would only time out again. A request's body must be resendable, such as a string.
 */
export function retrying(r2: AwsClient): AwsClient {
	const { accessKeyId, secretAccessKey, service, region } = r2;
	return new (class extends AwsClient {
		override fetch(...args: Parameters<AwsClient["fetch"]>): Promise<Response> {
			const [input, init] = args;
			const method = init?.method ?? (input instanceof Request ? input.method : "GET");
			return resend(method, input instanceof Request ? input.url : String(input), () => super.fetch(...args));
		}
	})({ accessKeyId, secretAccessKey, service, region, retries: 0 });
}
