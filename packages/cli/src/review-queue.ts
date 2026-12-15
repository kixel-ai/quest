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
import { lockFile } from "./lock";
import { coverage, INGEST_URL, INGEST_TOKEN, ingestPath, ingestTarget } from "./tokens";
import { type Target, digest, httpsOrigin, isObject, readPrivateJson, writeObject } from "./user-config";

type PostingDependencies = {
	env: NodeJS.ProcessEnv;
	fetch: typeof fetch;
	now(): number;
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
		const named = env[INGEST_URL]?.trim();
		const hasToken = !!env[INGEST_TOKEN]?.trim();
		if (hasToken && !named) throw new Error(`${INGEST_TOKEN} is set without ${INGEST_URL}`);
		const configured = named ? (hasToken ? named : undefined) : readPrivateJson(ingestPath(env));
		if (configured === undefined) {
			if (hold) warn("flagged decisions could not be stored: this host has no ingest configuration");
			return "this host has no ingest configuration";
		}
		const origin = isObject(configured) ? configured.url : configured;
		if (typeof origin !== "string") throw new Error("invalid ingest destination");
		const url = httpsOrigin(INGEST_URL, origin);
		parseReviews(upload);
		const group = upload.repositoryId + "-" + upload.runs[0]!.number;
		const dir = directory(env, url);
		const path = join(dir, `${deps.now()}-${group}-${randomUUID()}.json`);
		writeObject(path, upload);
		if (hold) {
			// Drain earlier rounds before an acceptance can replace them under the same server key.
			try {
				const warnings = await flushReviews(deps, group);
				for (const line of warnings) warn(line);
				if (!existsSync(path)) return null;
				warn("flagged decisions may be incomplete on Kixel Quest; review still queued");
			} catch (error) {
				warn(
					`flagged decisions may be incomplete on Kixel Quest; queued for quest records flush: ${String(error)}`,
				);
			}
		}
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

/** Drain each PR in order, including when a decision hold races the scheduled pass. */
export async function flushReviews(deps: PostingDependencies, only?: string): Promise<string[]> {
	if (!existsSync(join(stateDirectory(deps.env), "reviews"))) return [];
	const target = ingestTarget(deps.env);
	if (!target) return [];
	const dir = directory(deps.env, target.url);
	if (!existsSync(dir)) return [];
	const groups = new Map<string, string[]>();
	for (const name of readdirSync(dir).sort()) {
		if (!name.endsWith(".json")) continue;
		const group = name.split("-").slice(1, 3).join("-");
		if (only && group !== only) continue;
		const paths = groups.get(group) ?? [];
		paths.push(join(dir, name));
		groups.set(group, paths);
	}
	const repositories = coverage(target, deps.fetch, 5000);
	const warnings: string[] = [];
	const failures: string[] = [];
	try {
		for (const [group, paths] of groups) {
			const release = await lockFile(join(dir, group + ".lock"));
			if (!release) continue;
			try {
				for (const path of paths) {
					if (!existsSync(path)) continue;
					const upload = parseReviews(readPrivateJson(path));
					try {
						const left = await deliver(upload, target, await repositories(), deps);
						if (left.outcomes.length) writeObject(path, left);
						else rmSync(path);
					} catch (error) {
						if (!(error instanceof PostFailure) || !error.permanent) throw error;
						warnings.push(`review upload skipped: ${error.message}`);
						rmSync(path);
					}
				}
			} catch (error) {
				// A later round of this PR must not overtake the failed one. Other PRs are independent.
				failures.push(`${group}: ${String(error)}`);
			} finally {
				await release();
			}
		}
		if (failures.length) throw new Error([...warnings, ...failures].join("\n"));
		if (warnings.length) writeFailure(deps.env, warnings.join("\n"));
		return warnings;
	} catch (error) {
		const message = `review uploads await quest records flush: ${String(error)}`;
		writeFailure(deps.env, message);
		throw new Error(message);
	}
}

// A fork losing coverage cannot block posting an upstream round that settled one of its findings.
async function deliver(
	upload: ReviewUpload,
	target: Target,
	served: Set<string>,
	deps: PostingDependencies,
): Promise<ReviewUpload> {
	for (const run of upload.runs)
		if (!served.has(run.repository.toLowerCase()))
			throw new PostFailure(`${target.url} does not serve ${run.repository}`, true);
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

class PostFailure extends Error {
	constructor(
		message: string,
		readonly permanent: boolean,
		readonly refused: FindingOutcome[] = [],
	) {
		super(message);
	}
}

/** Make one upload attempt. Transient failures wait for the next records pass. */
export async function sendReviews(
	url: string,
	token: string,
	deps: { fetch: typeof fetch },
	upload: ReviewUpload,
): Promise<void> {
	parseReviews(upload);
	const endpoint = `${url}/reviews`;
	const response = await deps.fetch(endpoint, {
		signal: AbortSignal.timeout(5000),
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
	const text = await response.text();
	if (response.ok) return;
	let why = text.slice(0, 500);
	let body: unknown = null;
	try {
		body = JSON.parse(text);
		const error = (body as { error?: unknown } | null)?.error;
		if (typeof error === "string") why = error;
	} catch {}
	const refused = response.status === 422 ? parseOutcomesRefused(body) : null;
	throw new PostFailure(
		`${endpoint} answered HTTP ${response.status}: ${why}`,
		[400, 409, 413, 422].includes(response.status),
		refused?.outcomes,
	);
}
