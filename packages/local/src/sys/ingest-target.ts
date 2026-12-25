// Where this host posts telemetry, and with what token. The senders themselves stay in the CLI.

import { join } from "node:path";
import { configDirectory, httpsOrigin, readTarget, type Target } from "./user-config";

/** The variable naming the visibility server's origin, which ingest posts and `quest query` share. */
export const SERVER_URL = "QUEST_INGEST_URL";
/** {@link SERVER_URL}, as ingest posts name it. */
export const INGEST_URL = SERVER_URL;
/** The variable holding this host's static ingest bearer token. */
export const INGEST_TOKEN = "QUEST_INGEST_TOKEN";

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

/** Kixel Quest (401), or possibly a proxy before it (403), refused this host's credential. */
export class Refused extends Error {
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
	}
}
