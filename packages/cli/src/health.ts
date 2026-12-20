// Read the informational health signal used by coordinators to rotate runaway sessions.

import { queryConfigured, queryTarget } from "./query";

export interface RunawaySessionSignal {
	count: number;
	sessions: { harness: string; session: string }[];
}

/** Read `/api/health` without making status depend on telemetry availability. */
export async function runawaySessionSignal(
	env: NodeJS.ProcessEnv,
	fetcher: typeof fetch = globalThis.fetch,
): Promise<RunawaySessionSignal | null> {
	let target: ReturnType<typeof queryTarget>;
	try {
		if (!queryConfigured(env)) return null;
		target = queryTarget(env);
	} catch {
		return null;
	}
	const { url, token } = target;
	let response: Response;
	try {
		response = await fetcher(`${url}/api/health`, {
			method: "GET",
			redirect: "manual",
			signal: AbortSignal.timeout(5_000),
			headers: { Authorization: `Bearer ${token}`, "User-Agent": "quest" },
		});
	} catch {
		return null;
	}
	if (!response.ok && response.status !== 503) return null;
	let body: unknown;
	try {
		body = await response.json();
	} catch {
		return null;
	}
	if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
	const check = (body as Record<string, unknown>).checks;
	if (typeof check !== "object" || check === null || Array.isArray(check)) return null;
	const runaway = (check as Record<string, unknown>).runawaySessions;
	if (typeof runaway !== "object" || runaway === null || Array.isArray(runaway)) return null;
	const sessions = (runaway as Record<string, unknown>).sessions;
	if (!Array.isArray(sessions)) return null;
	const matched = sessions.filter(
		(item): item is { harness: string; session: string } =>
			typeof item === "object" &&
			item !== null &&
			typeof (item as Record<string, unknown>).harness === "string" &&
			typeof (item as Record<string, unknown>).session === "string",
	);
	return {
		count: matched.length,
		sessions: matched,
	};
}
