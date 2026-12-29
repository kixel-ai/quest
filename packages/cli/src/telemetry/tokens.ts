import { join } from "node:path";
import { INGEST_REPOSITORIES } from "@kixel-ai/quest-protocol/ingest";
import { configDirectory, httpsOrigin, readTarget, type Target } from "../sys/user-config";
import { INGEST_TOKEN, INGEST_URL } from "./variables";

/** Where this host's ingest server and token live when the environment names neither. */
export function ingestPath(env: NodeJS.ProcessEnv): string {
	return join(configDirectory(env), "ingest.json");
}

/**
 * The ingest server's origin with this host's static bearer token for it, or null, as on a host that only queries or a
 * CI job posting with its OIDC token. A token in `env` needs the URL there too; a URL alone in `env` means no ingest
 * token, never one from `ingest.json`, which is read only when `env` names neither. Invalid settings throw.
 */
export function ingestTarget(env: NodeJS.ProcessEnv): Target | null {
	const named = env[INGEST_URL]?.trim() ?? "";
	const token = env[INGEST_TOKEN]?.trim() ?? "";
	if (token !== "") {
		if (named === "") throw new Error(`${INGEST_TOKEN} is set without ${INGEST_URL}`);
		return { url: httpsOrigin(INGEST_URL, named), token };
	}
	return named === "" ? readTarget(ingestPath(env)) : null;
}

/** Where this host's GitHub broker server and token live. */
export function brokerPath(env: NodeJS.ProcessEnv): string {
	return join(configDirectory(env), "github-broker.json");
}

/** Require a configured destination before starting work that must be recorded. */
export function requireIngest(env: NodeJS.ProcessEnv): Target {
	const target = ingestTarget(env);
	if (!target) throw new Error("set QUEST_INGEST_URL and QUEST_INGEST_TOKEN or write ingest.json");
	return target;
}

/** The current token for `url`, to check that a refused one was not replaced meanwhile. */
export function telemetryToken(url: string, env: NodeJS.ProcessEnv): string | null {
	const target = ingestTarget(env);
	return target && `${target.url}/ingest` === url ? target.token : null;
}

/** How to resume uploads after a token refusal. */
export const telemetryRecovery = "the ingest token (QUEST_INGEST_TOKEN or ingest.json) changes";

/** Longest one request of a records flush may take, since a stalled one would hold the pass lock from every later flush. */
export const FLUSH_TIMEOUT = 30_000;

/** The ingest server, or a proxy before it, answered with an error status. */
export class Answered extends Error {
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
	}
}

/** Kixel Quest (401), or possibly a proxy before it (403), refused this host's credential. */
export class Refused extends Answered {}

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

/** Read from the configured ingest origin without forwarding the host token on redirects. Throws on any status but 2xx and 304. */
export async function ingestGet(
	target: Target,
	path: string,
	fetch: typeof globalThis.fetch,
	{ timeout = FLUSH_TIMEOUT, headers = {} }: { timeout?: number; headers?: Record<string, string> } = {},
): Promise<Response> {
	const endpoint = target.url + path;
	const response = await fetch(endpoint, {
		method: "GET",
		headers: { ...headers, authorization: `Bearer ${target.token}` },
		redirect: "error",
		signal: AbortSignal.timeout(timeout),
	});
	if (!response.ok && response.status !== 304) {
		const message = `${endpoint} answered HTTP ${response.status}${await errorDetail(response)}`;
		if (response.status === 401 || response.status === 403) throw new Refused(message, response.status);
		throw new Answered(message, response.status);
	}
	return response;
}

/** The repositories a server takes this host's records for. */
export interface Coverage {
	/** Their lowercase names. */
	names: ReadonlySet<string>;
	/** Whether every other repository is refused, rather than unknown while GitHub cannot say. */
	complete: boolean;
	/** Whether `name` is covered, throwing when unknown so its records stay queued. */
	has(name: string): boolean;
}

/** Lazily read coverage once per pass, including a failed lookup. */
export function coverage(target: Target, fetch: typeof globalThis.fetch, timeout = FLUSH_TIMEOUT) {
	let cached: Promise<Coverage> | undefined;
	async function read(): Promise<Coverage> {
		const response = await ingestGet(target, INGEST_REPOSITORIES, fetch, { timeout });
		const body = (await response.json()) as { repositories?: unknown; incomplete?: unknown } | null;
		const listed = body?.repositories;
		if (!Array.isArray(listed) || !listed.every((name) => typeof name === "string" && /^[^/\s]+\/[^/\s]+$/.test(name)))
			throw new Error(`${target.url + INGEST_REPOSITORIES} returned invalid repositories`);
		const names = new Set(listed.map((name: string) => name.toLowerCase()));
		const complete = body?.incomplete !== true;
		return {
			names,
			complete,
			has(name) {
				if (!names.has(name) && !complete)
					throw new Error(`${target.url} could not confirm with GitHub whether this host can post for ${name}`);
				return names.has(name);
			},
		};
	}
	return () => (cached ??= read());
}
