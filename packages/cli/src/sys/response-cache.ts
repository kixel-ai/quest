// GitHub GET answers kept on disk, so quest's one-process-per-command runs revalidate by ETag across runs.

import { homedir } from "node:os";
import { join } from "node:path";

import type { CachedResponse, ResponseCache } from "@kixel-ai/quest-github/client";
import { sqliteCache } from "./disk-cache";

/** The cache's size bound; past it, the least recently used entries go first. */
const LIMIT = 256 * 1024 * 1024;

/** Where the cache lives: `$XDG_CACHE_HOME/quest/github.sqlite`, else `~/.cache/quest/github.sqlite`. */
export function responseCacheDirectory(env: NodeJS.ProcessEnv = process.env): string {
	return join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "quest", "github.sqlite");
}

/** A {@link ResponseCache} in SQLite, private to its user and bounded by `limit` bytes. */
export function diskResponseCache(databasePath: string, limit = LIMIT): ResponseCache {
	const legacy = databasePath.endsWith(".sqlite") ? databasePath.slice(0, -".sqlite".length) : undefined;
	return sqliteCache(databasePath, parse, limit, legacy);
}

function parse(value: unknown): CachedResponse | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const { etag, cachedAt, headers, body } = value as Record<string, unknown>;
	if (typeof etag !== "string" || !etag || typeof body !== "string" || !Array.isArray(headers)) return undefined;
	if (typeof cachedAt !== "number" || !Number.isFinite(cachedAt)) return undefined;
	if (
		!headers.every((pair) => Array.isArray(pair) && pair.length === 2 && pair.every((part) => typeof part === "string"))
	)
		return undefined;
	return { etag, cachedAt, headers: headers as [string, string][], body };
}
