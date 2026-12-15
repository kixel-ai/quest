import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
	type FindingOutcome,
	type ReviewUpload,
	outcomeKey,
	parseOutcomesRefused,
	parseReviews,
} from "@kixel-ai/quest-core/core";
import { requestFlush, stateDirectory, writeFailure } from "./send";
import { coverage, INGEST_URL, ingestPath, requireIngest } from "./tokens";
import { digest, httpsOrigin, isObject, readPrivateJson, writeObject } from "./user-config";

type PostingDependencies = {
	env: NodeJS.ProcessEnv;
	fetch: typeof fetch;
	now(): number;
	sleep(milliseconds: number): Promise<unknown>;
};

const directory = (env: NodeJS.ProcessEnv, url: string) => join(stateDirectory(env), "reviews", digest(url));

/** Pin the destination without requiring credentials or probing the server on the review path. */
export async function queueReview(
	upload: ReviewUpload,
	hold: boolean,
	deps: PostingDependencies & { warn(message: string): void; queued(): void },
): Promise<string | null> {
	const { env, warn } = deps;
	try {
		const configured = env[INGEST_URL]?.trim() || readPrivateJson(ingestPath(env));
		if (configured === undefined) {
			if (hold) warn("flagged decisions could not be stored: this host has no ingest configuration");
			return "this host has no ingest configuration";
		}
		const origin = isObject(configured) ? configured.url : configured;
		if (typeof origin !== "string") throw new Error("invalid ingest destination");
		const url = httpsOrigin(INGEST_URL, origin);
		parseReviews(upload);
		if (hold) {
			// A lost checkout must not lose the list behind the hold. Never clear the GitHub marker on failure.
			try {
				const target = requireIngest(env);
				if (target.url !== url) throw new Error("ingest destination changed");
				const served = await coverage(target, deps.fetch)();
				upload = await deliver(upload, target, served, deps);
				if (!upload.outcomes.length) return null;
			} catch (error) {
				warn(
					`flagged decisions may be incomplete on Kixel Quest; queuing for quest records flush: ${String(error)}`,
				);
			}
		}
		writeObject(join(directory(env, url), deps.now() + "-" + randomUUID() + ".json"), upload);
	} catch (error) {
		const reason = `cannot queue review: ${String(error)}`;
		warn(reason);
		return reason;
	}
	deps.queued();
	try {
		requestFlush(env);
	} catch (error) {
		warn(`review queued, but cannot request a flush: ${String(error)}`);
	}

	return null;
}

/** Drain this destination under the records pass lock, preserving failed uploads across checkout removal. */
export async function flushReviews(deps: PostingDependencies): Promise<string[]> {
	if (!existsSync(join(stateDirectory(deps.env), "reviews"))) return [];
	try {
		const target = requireIngest(deps.env);
		const dir = directory(deps.env, target.url);
		if (!existsSync(dir)) return [];
		const files = readdirSync(dir)
			.filter((name) => name.endsWith(".json"))
			.sort();
		if (!files.length) return [];
		const served = await coverage(target, deps.fetch)();
		const errors: string[] = [];
		for (const name of files) {
			const path = join(dir, name);
			try {
				const upload = parseReviews(readPrivateJson(path));
				const left = await deliver(upload, target, served, deps);
				if (left.outcomes.length) writeObject(path, left);
				else rmSync(path);
			} catch (error) {
				errors.push(String(error));
			}
		}
		if (errors.length) throw new Error(errors.join("\n"));
		return [`processed ${files.length} queued review uploads`];
	} catch (error) {
		const message = `review uploads await quest records flush: ${String(error)}`;
		writeFailure(deps.env, message);
		throw new Error(message);
	}
}

// A fork losing coverage cannot block posting an upstream round that settled one of its findings.
async function deliver(
	upload: ReviewUpload,
	target: { url: string; token: string },
	served: Set<string>,
	deps: PostingDependencies,
): Promise<ReviewUpload> {
	for (const run of upload.runs)
		if (!served.has(run.repository.toLowerCase()))
			throw new Error(`${target.url} does not serve ${run.repository}`);
	const left = upload.outcomes.filter((each) => !served.has(each.repository.toLowerCase()));
	let outcomes = upload.outcomes.filter((each) => served.has(each.repository.toLowerCase()));
	while (upload.runs.length || outcomes.length) {
		try {
			await sendReviews(target.url + "/ingest", target.token, deps, { ...upload, outcomes });
			break;
		} catch (error) {
			if (!(error instanceof PostFailure)) throw error;
			const refused = new Set(error.refused.map(outcomeKey));
			const kept = outcomes.filter((each) => !refused.has(outcomeKey(each)));
			if (kept.length === outcomes.length) throw error;
			left.push(...outcomes.filter((each) => refused.has(outcomeKey(each))));
			outcomes = kept;
		}
	}
	return { repositoryId: upload.repositoryId, runs: [], outcomes: left };
}

/** The longest `Retry-After` a run waits out to send its post again; a longer one fails the run. */
export const RETRY_LIMIT_MS = 60_000;
/** How long a run waits to send again when the refusal names no `Retry-After`, as a dropped connection does not. */
export const RETRY_DEFAULT_MS = 5_000;

/** Kixel Quest's refusal of a post, and whether it is one a later send may get past: a 429, a 503, or no answer. */
class PostFailure extends Error {
	constructor(
		message: string,
		/** The HTTP status, null where no answer came. */
		readonly status: number | null,
		readonly temporary: boolean,
		/** How long the answer asked to wait, null where it named nothing. */
		readonly retryAfter: number | null,
		/** The outcomes an ingest server refused alone, for a post without them; empty where it refused the whole post. */
		readonly refused: FindingOutcome[] = [],
	) {
		super(message);
	}
}

/**
 * Send `upload` to Kixel Quest at `url` with `token`, once more after the `Retry-After` of a temporary refusal, unless
 * that is past {@link RETRY_LIMIT_MS}.
 */
export async function sendReviews(
	url: string,
	token: string,
	deps: Pick<PostingDependencies, "fetch" | "now" | "sleep">,
	upload: ReviewUpload,
): Promise<void> {
	try {
		parseReviews(upload);
	} catch (error) {
		throw new Error(`this quest built a review post its own parseReviews refuses: ${(error as Error).message}`);
	}
	let retried = false;
	for (;;) {
		try {
			await postReviews(url, token, deps, upload);
			return;
		} catch (error) {
			if (!(error instanceof PostFailure) || !error.temporary) throw error;
			const wait = error.retryAfter ?? RETRY_DEFAULT_MS;
			if (retried || wait > RETRY_LIMIT_MS) throw error;
			retried = true;
			await deps.sleep(wait);
		}
	}
}

/** The wait a `Retry-After` header names, as seconds or an HTTP date, in milliseconds; null where it names none. */
function retryAfter(header: string | null, now: number): number | null {
	if (header === null) return null;
	if (/^\d+$/.test(header.trim())) return Number(header.trim()) * 1000;
	const at = Date.parse(header);
	return Number.isNaN(at) ? null : Math.max(0, at - now);
}

/** POST `upload` to Kixel Quest at `url` with `token`, throwing a {@link PostFailure} unless it is stored. */
async function postReviews(
	url: string,
	token: string,
	deps: Pick<PostingDependencies, "fetch" | "now">,
	upload: ReviewUpload,
): Promise<void> {
	const endpoint = `${url}/reviews`;
	let response: Response;
	let text: string;
	try {
		response = await deps.fetch(endpoint, {
			method: "POST",
			// The token is Kixel Quest's alone, so it follows no redirect elsewhere.
			redirect: "error",
			headers: {
				Authorization: `Bearer ${token}`,
				Accept: "application/json",
				"Content-Type": "application/json",
				"User-Agent": "quest",
			},
			body: JSON.stringify(upload),
		});
		text = await response.text();
	} catch (error) {
		throw new PostFailure(
			`posting the run to ${endpoint} failed: ${error instanceof Error ? error.message : String(error)}`,
			null,
			true,
			null,
		);
	}
	if (response.ok) return;
	let why = text.slice(0, 500);
	let body: unknown = null;
	try {
		body = JSON.parse(text);
		const error = (body as { error?: unknown } | null)?.error;
		if (typeof error === "string") why = error;
	} catch {}
	const refused = response.status === 422 ? parseOutcomesRefused(body) : null;
	const wait = retryAfter(response.headers.get("retry-after"), deps.now());
	throw new PostFailure(
		`${endpoint} answered HTTP ${response.status}: ${why}${wait === null ? "" : `; try again in ${Math.ceil(wait / 1000)} seconds`}`,
		response.status,
		response.status === 429 || response.status === 503 || response.status === 502,
		wait,
		refused?.outcomes,
	);
}
