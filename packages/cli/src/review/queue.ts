import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
	type FindingOutcome,
	outcomeKey,
	parseOutcomesRefused,
	parseReviews,
	type ReviewUpload,
} from "@kixel-ai/quest-core/reviews";
import { type MergeUpload, parseMerges } from "@kixel-ai/quest-protocol/ingest/merges";
import { lockFile } from "../sys/lock";
import { quarantine } from "../sys/state-io";
import { digest, MalformedJson, readPrivateJson, type Target, writeObject } from "../sys/user-config";
import { refusal, refuse, requestFlush, stateDirectory, writeFailure } from "../telemetry/queue";
import { BACKOFF_START, backOff, clearBackoff, readBackoff } from "../telemetry/send";
import { type Coverage, coverage, ingestTarget, Refused, telemetryRecovery, telemetryToken } from "../telemetry/tokens";

type PostingDependencies = {
	env: NodeJS.ProcessEnv;
	fetch: typeof fetch;
	now(): number;
};

const directory = (env: NodeJS.ProcessEnv, url: string) => join(stateDirectory(env), "reviews", digest(url));

/** Queue a confirmed pick alongside reviews without a network probe. */
export function queueMerge(env: NodeJS.ProcessEnv, repositoryId: number, pick: MergeUpload["picks"][number]): boolean {
	const target = ingestTarget(env);
	if (!target) return false;
	const dir = directory(env, target.url);
	writeObject(
		join(dir, `${Date.now()}-merge${repositoryId}-${pick.number}-${randomUUID()}.json`),
		parseMerges({ repositoryId, picks: [pick] }),
	);
	requestFlush(env);
	return true;
}

/** Pin the destination without probing the server for routine reviews. */
export async function queueReview(
	upload: ReviewUpload,
	hold: boolean,
	deps: PostingDependencies & { warn(message: string): void; queued(): void },
): Promise<string | null> {
	const { env, warn } = deps;
	try {
		const target = ingestTarget(env);
		if (!target) return "this host has no ingest configuration";
		parseReviews(upload);
		const group = `${upload.repositoryId}-${upload.runs[0]!.number}`;
		const dir = directory(env, target.url);
		const path = join(dir, `${deps.now()}-${group}-${randomUUID()}.json`);
		writeObject(path, upload);
		if (hold) {
			// Drain earlier rounds before an acceptance can replace them under the same server key.
			try {
				const { warnings, delivery } = await drain(deps, target, { group, path });
				for (const line of warnings) warn(line);
				if (delivery === "uploaded") return null;
				if (delivery === "skipped") return "review upload permanently skipped";
				warn("review upload unconfirmed; quest records flush will retry any pending review");
			} catch (error) {
				warn(`review still queued for quest records flush: ${String(error)}`);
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

/** Drain each PR's reviews in order, including when a decision hold races the scheduled pass. */
export async function flushReviews(deps: PostingDependencies): Promise<string[]> {
	if (!existsSync(join(stateDirectory(deps.env), "reviews"))) return [];
	const target = ingestTarget(deps.env);
	return target ? (await drain(deps, target)).warnings : [];
}

type Delivery = "uploaded" | "skipped" | "pending";

async function drain(deps: PostingDependencies, target: Target, only?: { group: string; path: string }) {
	let delivery: Delivery = "pending";
	const warnings: string[] = [];
	const dir = directory(deps.env, target.url);
	if (!existsSync(dir)) return { warnings, delivery };
	const groups = new Map<string, string[]>();
	for (const name of readdirSync(dir).sort()) {
		if (!name.endsWith(".json")) continue;
		const [, id, number] = name.split("-");
		// Picks replace no other row, so a repository's go in one post, while each PR's reviews go in order.
		const group = id!.startsWith("merge") ? id! : `${id}-${number}`;
		if (only && group !== only.group) continue;
		const paths = groups.get(group) ?? [];
		paths.push(join(dir, name));
		groups.set(group, paths);
	}
	if (!groups.size) return { warnings, delivery };
	const failures: string[] = [];
	const url = `${target.url}/ingest`;
	const backoff = `reviews\0${url}`;
	if (existsSync(refusal(deps.env, url, target.token))) {
		// A flush stays quiet, since the stop hook says it once.
		if (only) throw new Error(`${url} refused this host's token, so reviews wait until ${telemetryRecovery}`);
		return { warnings, delivery };
	}
	// A person waiting on a decision hold tries now.
	if (!only && (readBackoff(deps.env, backoff)?.next ?? 0) > deps.now()) return { warnings, delivery };
	try {
		const served = await coverage(target, deps.fetch, 5000)();
		for (const [group, paths] of groups) {
			const lock = join(dir, `${group}.lock`);
			let release = await lockFile(lock);
			if (only && !release) {
				const deadline = performance.now() + 5000;
				for (let delay = 250; !release && performance.now() < deadline; delay *= 2) {
					await sleep(Math.min(delay, deadline - performance.now()));
					release = await lockFile(lock);
				}
			}
			if (!release) continue;
			try {
				if (group.startsWith("merge")) {
					await sendMerges(paths, target, served, deps, warnings);
					continue;
				}
				for (const path of paths) {
					if (!existsSync(path)) continue;
					const body = readQueued(path, warnings);
					if (body === undefined) {
						if (path === only?.path) delivery = "skipped";
						continue;
					}
					try {
						const upload = parseReviews(body);
						const { dropped, pending } = await deliver(upload, target, served, deps);
						if (path === only?.path && upload.runs.length) delivery = "uploaded";
						if (dropped.length) {
							const names = [...new Set(dropped.map(({ repository }) => repository))].join(", ");
							warnings.push(`review outcomes skipped: ${target.url} takes none on ${names} from this host`);
						}
						if (pending.length) writeObject(path, { ...upload, runs: [], outcomes: pending });
						else rmSync(path);
					} catch (error) {
						if (!(error instanceof PostFailure) || !error.permanent) throw error;
						if (path === only?.path) delivery = "skipped";
						warnings.push(`review upload skipped: ${error.message}`);
						rmSync(path);
					}
				}
			} catch (error) {
				// Every other PR's upload would be refused too.
				if (error instanceof Refused)
					throw new Refused([...warnings, ...failures, `${group}: ${error.message}`].join("\n"), error.status);
				// A later round of this PR must not overtake the failed one. Other PRs are independent.
				failures.push(`${group}: ${String(error)}`);
			} finally {
				await release();
			}
		}
		clearBackoff(deps.env, backoff);
		if (failures.length) throw new Error([...warnings, ...failures].join("\n"));
		if (warnings.length) writeFailure(deps.env, warnings.join("\n"));
		return { warnings, delivery };
	} catch (error) {
		let message = `review uploads await quest records flush: ${String(error)}`;
		if (error instanceof Refused && error.status === 401) {
			// A token replaced while the request was in flight is tried by the next pass.
			if (telemetryToken(url, deps.env) === target.token) {
				refuse(deps.env, url, target.token);
				message = `${url} refused this host's token (401), so reviews wait until ${telemetryRecovery}: ${error.message}`;
			}
		} else if (error instanceof Refused) {
			const next = backOff({ env: deps.env, now: deps.now, interval: BACKOFF_START }, backoff);
			message += ` (tried again by the first flush after ${new Date(next).toISOString()})`;
		}
		writeFailure(deps.env, message);
		throw new Error(message);
	}
}

/** The upload queued at `path`, or undefined once one that is not JSON is moved aside with a warning. */
function readQueued(path: string, warnings: string[]): unknown {
	try {
		return readPrivateJson(path);
	} catch (error) {
		// JSON of another shape stays queued, since the newer quest that wrote it can send it.
		if (!(error instanceof MalformedJson)) throw error;
		warnings.push(quarantine(path, error));
		return undefined;
	}
}

/** Send one repository's queued picks in a post for each name it was queued under, which is one unless it was renamed. */
async function sendMerges(
	paths: string[],
	target: Target,
	served: Coverage,
	deps: PostingDependencies,
	warnings: string[],
): Promise<void> {
	const batches = new Map<string, { upload: MergeUpload; paths: string[] }>();
	const unread: string[] = [];
	for (const path of paths) {
		if (!existsSync(path)) continue;
		const body = readQueued(path, warnings);
		if (body === undefined) continue;
		let upload: MergeUpload;
		try {
			upload = parseMerges(body);
		} catch (error) {
			unread.push(String(error));
			continue;
		}
		const { repository } = upload.picks[0]!;
		const batch = batches.get(repository);
		if (batch) {
			batch.upload.picks.push(...upload.picks);
			batch.paths.push(path);
		} else batches.set(repository, { upload, paths: [path] });
	}
	for (const [repository, batch] of batches) {
		try {
			if (!served.has(repository)) throw new PostFailure(`${target.url} does not serve ${repository}`, true);
			await post(`${target.url}/ingest/merges`, target.token, deps, batch.upload);
		} catch (error) {
			if (!(error instanceof PostFailure) || !error.permanent) throw error;
			warnings.push(`merge upload skipped: ${error.message}`);
		}
		for (const path of batch.paths) rmSync(path);
	}
	if (unread.length) throw new Error(unread.join("\n"));
}

/**
 * Post `upload`, returning outcomes dropped from it and those whose repository coverage is still unknown. A fork losing
 * coverage cannot block posting an upstream round that settled one of its findings, and its unknown outcomes stay queued.
 */
async function deliver(
	upload: ReviewUpload,
	target: Target,
	served: Coverage,
	deps: PostingDependencies,
): Promise<{ dropped: FindingOutcome[]; pending: FindingOutcome[] }> {
	for (const run of upload.runs)
		if (!served.names.has(run.repository.toLowerCase())) {
			if (!served.complete)
				throw new Error(`${target.url} could not confirm with GitHub whether this host can post for ${run.repository}`);
			throw new PostFailure(`${target.url} does not serve ${run.repository}`, true);
		}
	const dropped: FindingOutcome[] = [];
	const pending: FindingOutcome[] = [];
	let outcomes: FindingOutcome[] = [];
	for (const outcome of upload.outcomes) {
		const name = outcome.repository.toLowerCase();
		if (served.names.has(name)) outcomes.push(outcome);
		else if (served.complete) dropped.push(outcome);
		else pending.push(outcome);
	}
	while (upload.runs.length || outcomes.length) {
		try {
			await sendReviews(`${target.url}/ingest`, target.token, deps, { ...upload, outcomes });
			break;
		} catch (error) {
			if (!(error instanceof PostFailure)) throw error;
			const refused = new Set(error.refused.map(outcomeKey));
			const kept = outcomes.filter((each) => !refused.has(outcomeKey(each)));
			if (kept.length === outcomes.length) throw error;
			dropped.push(...outcomes.filter((each) => refused.has(outcomeKey(each))));
			outcomes = kept;
		}
	}
	return { dropped, pending };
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
	return post(`${url}/reviews`, token, deps, upload);
}

async function post(
	endpoint: string,
	token: string,
	deps: { fetch: typeof fetch },
	upload: ReviewUpload | MergeUpload,
) {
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
	const message = `${endpoint} answered HTTP ${response.status}: ${why}`;
	if (response.status === 401 || response.status === 403) throw new Refused(message, response.status);
	const refused = response.status === 422 ? parseOutcomesRefused(body) : null;
	throw new PostFailure(message, [400, 409, 413, 422].includes(response.status), refused?.outcomes);
}
