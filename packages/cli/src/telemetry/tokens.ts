import { Refused } from "@kixel-ai/quest-local/sys/ingest-target";
import type { Target } from "@kixel-ai/quest-local/sys/user-config";
import { INGEST_REPOSITORIES } from "@kixel-ai/quest-protocol/ingest";

/** How to resume uploads after a token refusal. */
export const telemetryRecovery = "the ingest token (QUEST_INGEST_TOKEN or ingest.json) changes";

/** Longest one request of a records flush may take, since a stalled one would hold the pass lock from every later flush. */
export const FLUSH_TIMEOUT = 30_000;

/** The most of an error body read, and shown, since the server may not be the one expected. */
const DETAIL_BYTES = 4096;
const DETAIL_CHARACTERS = 500;

/**
 * What a refused response says went wrong, as `: <reason>` to follow its status: a JSON body's `error` or `message`,
 * else the text on one line. Empty when the body is, or cannot be read.
 */
export async function errorDetail(response: Response): Promise<string> {
	const decoder = new TextDecoder();
	let text = "";
	try {
		const reader = response.body?.getReader();
		for (let read = 0; reader && read < DETAIL_BYTES; ) {
			const { done, value } = await reader.read();
			if (done) break;
			const chunk = value.subarray(0, DETAIL_BYTES - read);
			read += chunk.length;
			text += decoder.decode(chunk, { stream: true });
			if (read >= DETAIL_BYTES) await reader.cancel();
		}
	} catch {
		// The status still says what happened when the body was cut off.
	}
	try {
		const { error, message } = JSON.parse(text) as { error?: unknown; message?: unknown };
		const reason = error ?? message;
		if (typeof reason === "string") text = reason;
	} catch {
		// Not JSON, such as a proxy's page, so show it as it is.
	}
	const line = text
		.replace(/[\p{Cc}\s]+/gu, " ")
		.trim()
		.slice(0, DETAIL_CHARACTERS);
	return line && `: ${line}`;
}

/** Read from the configured ingest origin without forwarding the host token on redirects. */
async function ingestGet(target: Target, path: string, fetch: typeof globalThis.fetch, timeout: number) {
	const endpoint = target.url + path;
	const response = await fetch(endpoint, {
		method: "GET",
		headers: { authorization: `Bearer ${target.token}` },
		redirect: "error",
		signal: AbortSignal.timeout(timeout),
	});
	if (!response.ok) {
		const message = `${endpoint} answered HTTP ${response.status}${await errorDetail(response)}`;
		if (response.status === 401 || response.status === 403) throw new Refused(message, response.status);
		throw new Error(message);
	}
	return response;
}

/** Lazily read coverage once per pass, including a failed lookup. */
export function coverage(target: Target, fetch: typeof globalThis.fetch, timeout = FLUSH_TIMEOUT) {
	let cached: Promise<Set<string>> | undefined;
	async function read() {
		const response = await ingestGet(target, INGEST_REPOSITORIES, fetch, timeout);
		const body = (await response.json()) as { repositories?: unknown } | null;
		const names = body?.repositories;
		if (!Array.isArray(names) || !names.every((name) => typeof name === "string" && /^[^/\s]+\/[^/\s]+$/.test(name)))
			throw new Error(`${target.url + INGEST_REPOSITORIES} returned invalid repositories`);
		return new Set(names.map((name: string) => name.toLowerCase()));
	}
	return () => (cached ??= read());
}
