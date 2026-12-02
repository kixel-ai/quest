// Hourly deltas of the counters an explicitly configured local cache exposes on its Prometheus `/metrics`: an mbx
// cache server's action and pack counters, and a Nix binary cache's (harmonia's) narinfo and NAR requests. Nothing is
// probed unless the host opted in to host metrics and `config.json` names the endpoint.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CacheScrapeDelta } from "@kixel-ai/quest-core/core";
import { cacheSavingsDirectory, logCacheSavings } from "./cache-savings";
import { cacheMetricsEndpoints, hostMetricsConsent } from "./telemetry-config";
import { isoTime } from "./host-runs";

/** How often a configured cache is scraped. */
export const SCRAPE_INTERVAL = 3_600_000;

/** How long one scrape may take, so a hung local service never stalls the sender. */
const SCRAPE_TIMEOUT = 500;

/** The largest `/metrics` body read, far past any real cache's. */
const BODY_LIMIT = 4 * 1024 * 1024;

type Labels = Record<string, string>;
type Pick = (name: string, labels: Labels) => boolean;

/** Each source's counters, as each sums the samples it picks. */
const COUNTERS: Record<"mbx" | "nix", Record<string, Pick>> = {
	mbx: {
		actionHits: (name) => name === "mbx_cache_action_hits_total",
		actionMisses: (name) => name === "mbx_cache_action_misses_total",
		actionCommits: (name) => name === "mbx_cache_action_commits_total",
		packBlobsRequested: (name, { kind }) => name === "mbx_cache_pack_blobs_total" && kind === "requested",
		packBlobsMissing: (name, { kind }) => name === "mbx_cache_pack_blobs_total" && kind === "missing",
		packBytesRequested: (name, { kind }) => name === "mbx_cache_pack_bytes_total" && kind === "requested",
		packBytesServed: (name, { kind }) => name === "mbx_cache_pack_bytes_total" && kind === "served",
	},
	nix: {
		narinfoHits: (name, { path, status }) =>
			name === "harmonia_http_requests_total" && !!path?.endsWith(".narinfo") && status === "200",
		narinfoMisses: (name, { path, status }) =>
			name === "harmonia_http_requests_total" && !!path?.endsWith(".narinfo") && status === "404",
		narHits: (name, { path, status }) =>
			name === "harmonia_http_requests_total" && !!path?.startsWith("/nar/") && status === "200",
	},
};

/** A Prometheus text exposition's samples with finite values; malformed lines are skipped. */
export function parsePrometheus(text: string): { name: string; labels: Labels; value: number }[] {
	const samples: { name: string; labels: Labels; value: number }[] = [];
	for (const line of text.split("\n")) {
		const match = /^([A-Za-z_:][\w:]*)(?:\{(.*)\})?\s+(\S+)(?:\s+-?\d+)?\s*$/.exec(line);
		if (match === null) continue;
		const value = Number(match[3]);
		if (!Number.isFinite(value)) continue;
		const labels: Labels = {};
		for (const label of (match[2] ?? "").matchAll(/([A-Za-z_]\w*)="((?:[^"\\]|\\.)*)"/g))
			labels[label[1]!] = label[2]!.replace(/\\(.)/g, (_, c: string) => (c === "n" ? "\n" : c));
		samples.push({ name: match[1]!, labels, value });
	}
	return samples;
}

/** The counters of `source` that `text` exposes, each the sum of the samples it picks; absent ones are left out. */
export function cacheCounters(source: "mbx" | "nix", text: string): Record<string, number> {
	const samples = parsePrometheus(text);
	const counters: Record<string, number> = {};
	for (const [counter, pick] of Object.entries(COUNTERS[source])) {
		const picked = samples.filter((sample) => pick(sample.name, sample.labels));
		if (picked.length > 0) counters[counter] = picked.reduce((sum, sample) => sum + sample.value, 0);
	}
	return counters;
}

interface Baseline {
	url: string;
	at: number;
	counters: Record<string, number>;
}

interface ScrapeState {
	/** When the last scrape was attempted, so a failing endpoint is retried hourly, not every pass. */
	attempted: number;
	baselines: Partial<Record<"mbx" | "nix", Baseline>>;
}

const statePath = (env: NodeJS.ProcessEnv) => join(cacheSavingsDirectory(env), "scrape.json");

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** The saved state, keeping each well-formed baseline; anything else starts fresh, so a damaged file heals. */
function readState(env: NodeJS.ProcessEnv): ScrapeState {
	let saved: unknown;
	try {
		saved = JSON.parse(readFileSync(statePath(env), "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
	}
	const state: ScrapeState = { attempted: 0, baselines: {} };
	if (!isRecord(saved)) return state;
	if (typeof saved.attempted === "number" && Number.isFinite(saved.attempted)) state.attempted = saved.attempted;
	for (const source of ["mbx", "nix"] as const) {
		const baseline = isRecord(saved.baselines) ? saved.baselines[source] : undefined;
		if (
			isRecord(baseline) &&
			typeof baseline.url === "string" &&
			typeof baseline.at === "number" &&
			isRecord(baseline.counters) &&
			Object.values(baseline.counters).every((value) => typeof value === "number")
		)
			state.baselines[source] = baseline as unknown as Baseline;
	}
	return state;
}

/**
 * The delta from `baseline` to `counters`, or null when a counter fell or vanished, as when the service restarted, which
 * starts a fresh baseline instead.
 */
export function counterDelta(
	source: "mbx" | "nix",
	baseline: Record<string, number>,
	counters: Record<string, number>,
): Record<string, number | null> | null {
	const delta: Record<string, number | null> = {};
	for (const counter of Object.keys(COUNTERS[source])) {
		const before = baseline[counter];
		const after = counters[counter];
		if (before !== undefined && (after === undefined || after < before)) return null;
		if (before === undefined || after === undefined) delta[counter] = null;
		else delta[counter] = after - before;
	}
	return delta;
}

async function scrape(url: string, fetch: typeof globalThis.fetch): Promise<string> {
	const response = await fetch(url, { signal: AbortSignal.timeout(SCRAPE_TIMEOUT), redirect: "error" });
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	const reader = response.body?.getReader();
	if (reader === undefined) return "";
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.length;
		if (size > BODY_LIMIT) {
			await reader.cancel();
			throw new Error(`its /metrics is larger than ${BODY_LIMIT} bytes`);
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks).toString("utf8");
}

/**
 * Scrape each configured cache once `SCRAPE_INTERVAL` has passed since the last attempt, logging each one's delta since
 * its last good scrape. A failed scrape logs nothing and keeps the baseline, so the next delta spans the gap; a counter
 * that fell starts a new baseline. Returns the failures, each naming its source.
 */
export async function scrapeCacheMetrics(
	env: NodeJS.ProcessEnv,
	now: number,
	fetch: typeof globalThis.fetch,
): Promise<string[]> {
	const consent = hostMetricsConsent(env);
	if (consent === undefined) return [];
	const endpoints = Object.entries(cacheMetricsEndpoints(env)) as ["mbx" | "nix", string][];
	if (endpoints.length === 0) return [];
	const state = readState(env);
	if (now - state.attempted < SCRAPE_INTERVAL) return [];
	const failures: string[] = [];
	const entries: CacheScrapeDelta[] = [];
	const baselines = { ...state.baselines };
	for (const source of ["mbx", "nix"] as const)
		if (!endpoints.some(([each]) => each === source)) delete baselines[source];
	await Promise.all(
		endpoints.map(async ([source, url]) => {
			let counters: Record<string, number>;
			try {
				counters = cacheCounters(source, await scrape(url, fetch));
			} catch (error) {
				failures.push(
					`cannot scrape the ${source} cache's metrics: ${error instanceof Error ? error.message : String(error)}`,
				);
				return;
			}
			const baseline = baselines[source];
			const delta = baseline?.url === url ? counterDelta(source, baseline.counters, counters) : null;
			if (delta !== null && baseline !== undefined)
				entries.push({
					kind: "scrape",
					source,
					start: isoTime(baseline.at),
					end: isoTime(now),
					counters: delta,
				});
			baselines[source] = { url, at: now, counters };
		}),
	);
	await consent(() => {
		for (const entry of entries) logCacheSavings(entry, now, env);
		mkdirSync(cacheSavingsDirectory(env), { recursive: true, mode: 0o700 });
		writeFileSync(statePath(env), JSON.stringify({ attempted: now, baselines }), { mode: 0o600 });
	});
	return failures;
}
