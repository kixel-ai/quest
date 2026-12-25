import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ingestPath } from "@kixel-ai/quest-local/sys/ingest-target";

export const KIXEL = "http://localhost:8787";
export const REPOSITORY = { owner: "example", repo: "project" };

/** Set or clear a test host's ingest configuration. */
export function configureIngest(env: NodeJS.ProcessEnv, url?: string, token = "secret") {
	const path = ingestPath(env);
	mkdirSync(dirname(path), { recursive: true });
	if (url) writeFileSync(path, JSON.stringify({ url, token }), { mode: 0o600 });
	else rmSync(path, { force: true });
}
