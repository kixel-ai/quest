// Posting this host's GitHub quota to Kixel Quest's `/quota` once an hour, so its factory page shows a host draining
// the person's token before agents stall. `GET /rate_limit` costs no quota. Each sample is queued on disk until Kixel
// Quest takes it, so an outage or a 503 loses nothing, and what is older than a week is dropped, which bounds the queue
// by time alone.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { QUOTA_AGE, QUOTA_RESOURCES, type QuotaUpload, parseQuota } from "@kixel-ai/quest-core/core";
import type { GitHubDependencies } from "@kixel-ai/quest-core/github/client";
import { refusal, refuse, stateDirectory, writeFailure } from "./send";
import { kixelUrl, tokenFor } from "./tokens";

const HOUR = 3_600_000;

/** What sampling and posting need. */
export interface QuotaDependencies {
	env: NodeJS.ProcessEnv;
	/** The person's own GitHub token, which `GET /rate_limit` is answered for. */
	github(): GitHubDependencies;
	fetch: typeof globalThis.fetch;
	now(): number;
	sleep(ms: number): Promise<unknown>;
	/** The name this host's series is filed under. */
	host: string;
	/** The time between passes. */
	interval: number;
}

// Kept per Kixel Quest URL, so a sample taken for a test server is never posted to production, nor the reverse.
const directory = (env: NodeJS.ProcessEnv, url: string) =>
	join(stateDirectory(env), "quota", createHash("sha256").update(url).digest("hex").slice(0, 32));
const lastPath = (env: NodeJS.ProcessEnv, url: string) => join(directory(env, url), "last");
const nextPath = (env: NodeJS.ProcessEnv, url: string) => join(directory(env, url), "next");

/** The epoch ms in `path`, or null when it is missing or unreadable. */
function readInstant(path: string): number | null {
	try {
		const at = Number(readFileSync(path, "utf8"));
		return Number.isFinite(at) ? at : null;
	} catch {
		return null;
	}
}

/** The `core` and `graphql` limits GitHub reports for the token, as an upload `parseQuota` takes, or an error. */
async function sample(deps: QuotaDependencies): Promise<QuotaUpload> {
	const { token } = deps.github();
	const at = Math.floor(deps.now() / 1000);
	const response = await deps.fetch("https://api.github.com/rate_limit", {
		headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
		redirect: "error",
	});
	if (!response.ok) throw new Error(`GitHub's rate_limit answered ${response.status}`);
	const { resources } = (await response.json()) as { resources?: Record<string, Record<string, unknown>> };
	const samples = QUOTA_RESOURCES.map((resource) => {
		const { limit, used, reset } = resources?.[resource] ?? {};
		return { resource, limit, used, reset };
	});
	return parseQuota({ host: deps.host, at, samples }, deps.now());
}

/** Drop every queued sample older than a week, in every destination's queue, so a Kixel Quest the host stopped posting to keeps none. */
function expire(deps: QuotaDependencies): string[] {
	const root = join(stateDirectory(deps.env), "quota");
	const lines: string[] = [];
	if (!existsSync(root)) return lines;
	for (const destination of readdirSync(root)) {
		const queue = join(root, destination, "pending");
		if (!existsSync(queue)) continue;
		for (const name of readdirSync(queue)) {
			const at = Number.parseInt(name);
			if (at * 1000 >= deps.now() - QUOTA_AGE) continue;
			rmSync(join(queue, name), { force: true });
			lines.push(`dropped the quota sample ${name}, older than a week`);
		}
	}
	return lines;
}

/**
 * One pass: sample if an hour has passed, then post each queued upload, oldest first. A 503 or an outage keeps the
 * rest queued, a 403 or a body refused whole drops only that upload, and a 401 stops posting until `quest login`
 * signs in again, as for a refused record. Returns what happened, a line each, for the sender's log.
 */
export async function quotaPass(deps: QuotaDependencies): Promise<string[]> {
	const { env } = deps;
	const lines = expire(deps);
	const url = kixelUrl(env);
	const token = tokenFor(url, env);
	if (token === null || existsSync(refusal(env, url, token))) return lines;
	const queue = join(directory(env, url), "pending");
	mkdirSync(queue, { recursive: true, mode: 0o700 });
	const last = readInstant(lastPath(env, url));
	if (last === null || deps.now() - last >= HOUR) {
		// Set before the call, so a GitHub outage skips an hour instead of retrying every pass.
		writeFileSync(lastPath(env, url), String(deps.now()));
		try {
			const upload = await sample(deps);
			writeFileSync(join(queue, `${upload.at}.json`), JSON.stringify(upload));
		} catch (error) {
			lines.push(`quota not sampled: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (deps.now() < (readInstant(nextPath(env, url)) ?? 0)) return lines;
	const files = readdirSync(queue)
		.filter((name) => name.endsWith(".json"))
		.sort((a, b) => Number.parseInt(a) - Number.parseInt(b));
	for (const name of files) {
		const path = join(queue, name);
		let upload: QuotaUpload;
		try {
			upload = parseQuota(JSON.parse(readFileSync(path, "utf8")), deps.now());
		} catch (error) {
			rmSync(path, { force: true });
			lines.push(
				`dropped the queued quota sample ${name}: ${error instanceof Error ? error.message : String(error)}`,
			);
			continue;
		}
		let response: Response;
		try {
			response = await deps.fetch(`${url}/quota`, {
				method: "POST",
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				body: JSON.stringify(upload),
				// The token is Kixel Quest's alone, and a redirect that turns the POST into a GET could settle a sample it never took.
				redirect: "error",
			});
		} catch (error) {
			lines.push(
				`${url}/quota is unreachable, so quota samples stay queued: ${error instanceof Error ? error.message : String(error)}`,
			);
			break;
		}
		if (response.ok) {
			rmSync(path);
			lines.push(`sent the quota of ${upload.host} at ${upload.at} to ${url}/quota`);
		} else if (response.status === 401) {
			// A token `quest login` replaced during the pass was revoked by that sign-in, so the queue waits for the new one.
			if (tokenFor(url, env) !== token) break;
			refuse(env, url, token);
			rmSync(queue, { recursive: true, force: true });
			const notice = `${url} refused this host's token (401), so it is sent no more quota or session records until \`quest login\` signs in again`;
			writeFailure(env, notice);
			lines.push(notice);
			break;
		} else if (response.status === 403 || response.status === 400 || response.status === 409) {
			// Only a change in the person's push access, or a different body, would clear these, so retrying cannot.
			rmSync(path);
			lines.push(
				`${url}/quota refused the quota of ${upload.at} (${response.status}), so it was dropped: ${(await response.text()).slice(0, 300)}`,
			);
		} else {
			const after = Number(response.headers.get("retry-after"));
			if (Number.isFinite(after) && after > 0)
				writeFileSync(nextPath(env, url), String(deps.now() + after * 1000));
			lines.push(`${url}/quota answered ${response.status}, so quota samples stay queued`);
			break;
		}
	}
	return lines;
}

/** Run `quotaPass` every `interval` until stopped; a failed pass is logged and the next one tries again. */
export async function runQuota(deps: QuotaDependencies, log: (line: string) => void): Promise<never> {
	for (;;) {
		try {
			for (const line of await quotaPass(deps)) log(line);
		} catch (error) {
			log(error instanceof Error ? error.message : String(error));
		}
		await deps.sleep(deps.interval);
	}
}
