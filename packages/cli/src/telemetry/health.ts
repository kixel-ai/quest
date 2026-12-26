// Read the informational health signal used by coordinators and Stop hooks to rotate runaway sessions.

import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { save } from "../sys/state-io";
import { queryConfigured, queryTarget } from "./query";
import { stateDirectory } from "./queue";

interface RunawaySessionSignal {
	count: number;
	sessions: { harness: string; session: string }[];
}

/** How long a cached runaway-session snapshot stays actionable for Stop-hook rotation warnings. */
const RUNAWAY_CACHE_TTL_MS = 2 * 60 * 60_000;

const runawayCachePath = (env: NodeJS.ProcessEnv) => join(stateDirectory(env), "runaway.json");

/** Persist the latest runaway-session snapshot locally so Stop hooks can check it without network I/O. */
export function cacheRunawaySessions(env: NodeJS.ProcessEnv, signal: RunawaySessionSignal, now = Date.now()): void {
	try {
		const path = runawayCachePath(env);
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		save(path, { cachedAt: now, sessions: signal.sessions });
	} catch {
		// Best-effort local cache; never fail status or flush on state-dir errors.
	}
}

/** Whether `(harness, session)` appears in a fresh cached runaway-session snapshot. */
export function isCachedRunawaySession(
	env: NodeJS.ProcessEnv,
	harness: string,
	session: string,
	now = Date.now(),
): boolean {
	try {
		const raw = JSON.parse(readFileSync(runawayCachePath(env), "utf8")) as Record<string, unknown>;
		if (typeof raw?.cachedAt !== "number" || !Number.isFinite(raw.cachedAt)) return false;
		if (now - raw.cachedAt > RUNAWAY_CACHE_TTL_MS || raw.cachedAt - now > RUNAWAY_CACHE_TTL_MS) return false;
		if (!Array.isArray(raw.sessions)) return false;
		return raw.sessions.some(
			(item) =>
				typeof item === "object" &&
				item !== null &&
				(item as Record<string, unknown>).harness === harness &&
				(item as Record<string, unknown>).session === session,
		);
	} catch {
		return false;
	}
}

/** Read the server's runaway sessions without making status depend on telemetry availability. */
export async function runawaySessionSignal(
	env: NodeJS.ProcessEnv,
	fetcher: typeof fetch = globalThis.fetch,
	now = Date.now(),
): Promise<RunawaySessionSignal | null> {
	let target: ReturnType<typeof queryTarget>;
	try {
		if (!queryConfigured(env)) return null;
		target = queryTarget(env);
	} catch {
		return null;
	}
	const { url, token } = target;
	const read = (path: string) =>
		fetcher(`${url}${path}`, {
			method: "GET",
			redirect: "manual",
			signal: AbortSignal.timeout(5_000),
			headers: { Authorization: `Bearer ${token}`, "User-Agent": "quest" },
		});
	let slice: unknown;
	try {
		let response = await read("/api/runaways");
		if (response.ok) slice = await response.json();
		else if (response.status === 404 || (response.status >= 300 && response.status < 400)) {
			// A server older than the route answers 404, and a login proxy that does not yet pass it redirects.
			response = await read("/api/health");
			if (!response.ok && response.status !== 503) return null;
			slice = ((await response.json()) as { checks?: { runawaySessions?: unknown } } | null)?.checks?.runawaySessions;
		} else return null;
	} catch {
		return null;
	}
	const sessions = (slice as { sessions?: unknown } | null | undefined)?.sessions;
	if (!Array.isArray(sessions)) return null;
	const matched = sessions
		.filter(
			(item): item is { harness: string; session: string } =>
				typeof item === "object" &&
				item !== null &&
				typeof (item as Record<string, unknown>).harness === "string" &&
				typeof (item as Record<string, unknown>).session === "string",
		)
		.map(({ harness, session }) => ({ harness, session }));
	const signal = {
		count: matched.length,
		sessions: matched,
	};
	cacheRunawaySessions(env, signal, now);
	return signal;
}
