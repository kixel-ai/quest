import type { GitHubReadDependencies } from "./http";
import { API, link, message } from "./response";

export const GITHUB_JSON = "application/vnd.github+json";

/** A 200 answer to a GET, kept to serve when GitHub answers its ETag with a 304, or unasked within a read's `ttl`. */
export interface CachedResponse {
	etag: string;
	/** When GitHub last sent or confirmed it, epoch milliseconds. */
	cachedAt: number;
	headers: [string, string][];
	body: string;
}

/** Stored GET answers by an opaque key, a hex SHA-256 that covers the token, so no token is stored. */
export interface ResponseCache {
	/** Process-local polling caches can revalidate without ever persisting an answer. */
	readonly memoryOnly?: true;
	get(key: string): Promise<CachedResponse | undefined>;
	set(key: string, entry: CachedResponse): Promise<void>;
}

/** In-memory LRU {@link ResponseCache} bounded by entry count and bytes so long-lived daemons revalidate GETs by ETag. */
export function memoryResponseCache(maxEntries = 256, maxBytes = 8 * 1024 * 1024): ResponseCache {
	const entries = new Map<string, { value: CachedResponse; bytes: number }>();
	let total = 0;
	return {
		memoryOnly: true,
		async get(key) {
			const hit = entries.get(key);
			if (!hit) return undefined;
			entries.delete(key);
			entries.set(key, hit);
			return hit.value;
		},
		async set(key, value) {
			const bytes = value.body.length;
			if (bytes > 1024 * 1024 || bytes > maxBytes) return;
			const existing = entries.get(key);
			if (existing) {
				total -= existing.bytes;
				entries.delete(key);
			}
			entries.set(key, { value, bytes });
			total += bytes;
			while (entries.size > maxEntries || total > maxBytes) {
				const oldestKey = entries.keys().next().value;
				if (oldestKey === undefined) break;
				total -= entries.get(oldestKey)!.bytes;
				entries.delete(oldestKey);
			}
		},
	};
}

/**
 * How long a repository's own metadata (`GET /repos/:owner/:repo`) serves from the cache unasked where a command only
 * finds its upstream: its name, ID, parent, and default branch. Each command reads it, so revalidating every time cost
 * most of quest's REST requests. The body also carries the token's permissions and merge settings, so a read acting
 * on those, such as recording a review or landing, revalidates instead.
 */
export const METADATA_TTL = 15 * 60_000;

/**
 * Whether each repository read is a private fork of a public parent, such as a security advisory's temporary fork,
 * keyed by lowercase `owner/repo` and by `#<id>`. An isolated repository's answers are never kept on disk.
 */
export type Isolation = Map<string, boolean>;

/**
 * The key a REST path under `/repos/:owner/:repo` or `/repositories/:id` names its repository by, and whether the path
 * is that repository's own metadata; null for any other path.
 */
function pathRepository(pathname: string): { key: string; metadata: boolean } | null {
	const parts = pathname.split("/");
	const [, root, first, second] = parts;
	if (root === "repos" && first && second)
		return {
			key: `${decodeURIComponent(first)}/${decodeURIComponent(second)}`.toLowerCase(),
			metadata: parts.length === 4,
		};
	if (root === "repositories" && first && /^\d+$/.test(first))
		return { key: `#${first}`, metadata: parts.length === 3 };
	return null;
}

/**
 * Whether a GitHub answer at `url` must stay off disk: a security advisory read, or a read of a
 * repository whose metadata has not established it is safe to cache. Given a successful metadata answer's `body`, it classifies that repository
 * there, under its path, its current name, and its ID.
 */
function sensitive(url: URL, isolation: Isolation, body?: string): boolean {
	if (url.origin !== API) return false;
	if (url.pathname.split("/").includes("security-advisories")) return true;
	const named = pathRepository(url.pathname);
	if (named === null) return false;
	if (body === undefined || !named.metadata) return isolation.get(named.key) !== false;
	let info: unknown;
	try {
		info = JSON.parse(body);
	} catch {
		info = null;
	}
	const { private: hidden, fork, parent, full_name, id } = (info ?? {}) as Record<string, unknown>;
	// Only positive evidence permits caching. Missing or incomplete fork metadata stays private.
	const isolated =
		hidden !== false &&
		!(
			hidden === true &&
			(fork === false ||
				(fork === true &&
					typeof parent === "object" &&
					parent !== null &&
					(parent as Record<string, unknown>).private === true))
		);
	isolation.set(named.key, isolated);
	// A renamed repository answers under its current name too, and `/repositories/:id` under its ID.
	if (typeof full_name === "string") isolation.set(full_name.toLowerCase(), isolated);
	if (typeof id === "number") isolation.set(`#${id}`, isolated);
	return isolated;
}

/**
 * Advisory rename lookups tolerate a day of staleness even when pushes change the repository ETag. A caller that finds
 * the name refused or unserved reads it live instead.
 */
export const RENAME_TTL = 24 * 60 * 60_000;

/** Cache state lives as long as its reader. Each retry uses the entry for its own credential. */
export class ETags {
	/** The response cache, dropped after its first failure. */
	private cache: ResponseCache | undefined;
	/** A wait can revalidate even when the repository cannot be persisted. */
	private readonly polling: ResponseCache | undefined;
	/** Which repositories may be cached with this token. */
	private readonly isolation: Isolation;

	constructor(private readonly deps: Pick<GitHubReadDependencies, "cache" | "quota" | "isolation" | "now" | "warn">) {
		this.cache = deps.cache;
		this.polling = deps.quota === "wait" && !deps.cache?.memoryOnly ? memoryResponseCache() : undefined;
		this.isolation = deps.isolation ?? new Map();
	}
	/**
	 * A cache operation's result, or undefined once it fails: the cache only saves quota, so a full
	 * or unwritable disk warns once and leaves the client reading GitHub uncached.
	 */
	private async cached<T>(operation: () => Promise<T>): Promise<T | undefined> {
		try {
			return await operation();
		} catch (error) {
			this.cache = undefined;
			this.deps.warn(`GitHub response cache failed, reading uncached: ${message(error)}`);
			return undefined;
		}
	}

	/** Prepare a lookup once per request, keeping the URL and visibility rules fixed across token rotation. */
	request(url: URL, accept: string, get: boolean, digest: boolean, ttl: number | undefined) {
		const named = this.cache?.memoryOnly ? null : pathRepository(url.pathname);
		const advisory = url.pathname.split("/").includes("security-advisories");
		/** Where `owner`'s answer to this GET is kept, and the kept answer if it may be revalidated. */
		const lookUp = async (owner: string) => {
			// Consult only fresh metadata already on disk. A cache miss never adds a GitHub request.
			if (this.cache && !advisory && get && named && !named.metadata && !this.isolation.has(named.key)) {
				const metadata = new URL(
					url.pathname
						.split("/")
						.slice(0, named.key.startsWith("#") ? 3 : 4)
						.join("/"),
					API,
				);
				const key = await cacheKey(owner, GITHUB_JSON, metadata.href);
				const stored = await this.cached(() => this.cache!.get(key));
				if (stored) {
					const age = this.deps.now() - stored.cachedAt;
					if (age >= 0 && age < METADATA_TTL) sensitive(metadata, this.isolation, stored.body);
				}
			}
			const persistent =
				!named ||
				(named.metadata ? !digest && this.isolation.get(named.key) !== true : this.isolation.get(named.key) === false);
			const cache = !get || advisory ? undefined : persistent && this.cache ? this.cache : this.polling;
			if (cache === undefined) return { owner };
			const key = await cacheKey(owner, digest ? `${accept}; sha256` : accept, url.href);
			const stored = await this.cached(() => cache.get(key));
			// Metadata kept before its repository was known private with a public parent marks it, and is reread.
			// A day-old rename hint must not grant permission to persist other routes.
			const age = stored && this.deps.now() - stored.cachedAt;
			const visibility =
				named?.metadata && age !== undefined && (age < 0 || age >= METADATA_TTL)
					? new Map<string, boolean>()
					: this.isolation;
			const cached = stored && !cache.memoryOnly && sensitive(url, visibility, stored.body) ? undefined : stored;
			return { owner, cache, key, cached, age };
		};

		type Entry = Awaited<ReturnType<typeof lookUp>>;

		const refresh = async ({ cache, key, cached }: Entry, response: Response) => {
			if (!cached) throw new Error(`unexpected GitHub 304 for ${url.pathname} without a cached response`);
			if (named?.metadata) sensitive(url, this.isolation, cached.body);
			const headers = new Headers(cached.headers);
			response.headers.forEach((value, name) => {
				headers.set(name, value);
			});
			// GitHub confirmed it, so a later read within its `ttl` may serve it unasked, and a repository's metadata lets
			// a later process keep that repository's other answers. A read neither applies to spares the disk write.
			if (ttl !== undefined || named?.metadata)
				await this.cached(() => cache.set(key, { ...cached, cachedAt: this.deps.now() }));
			return new Response(cached.body, { status: 200, statusText: "OK", headers });
		};

		const store = async ({ cache, key }: Entry, response: Response, body: string) => {
			const { status, headers } = response;
			const etag = headers.get("etag");
			// A metadata response classifies the repository even when we cannot keep the response.
			const hidden = !cache?.memoryOnly && response.ok && sensitive(url, this.isolation, digest ? undefined : body);
			if (cache && status === 200 && etag && !hidden && (digest || settled(response, url, body)))
				await this.cached(() => cache.set(key, { etag, cachedAt: this.deps.now(), headers: [...headers], body }));
		};

		return async (owner: string) => {
			const entry = await lookUp(owner);
			const { cached, age } = entry;
			// A clock set back leaves an age below zero, which proves nothing about freshness.
			const fresh =
				cached && age !== undefined && ttl !== undefined && age >= 0 && age < ttl
					? new Response(cached.body, { status: 200, headers: cached.headers })
					: undefined;
			return {
				owner,
				fresh,
				etag: cached?.etag,
				refresh: (response: Response) => refresh(entry, response),
				store: (response: Response, body: string) => store(entry, response, body),
			};
		};
	}
}

/** The cache key of a GET: a hex SHA-256 of the token, media type, and URL, so tokens never share answers. */
async function cacheKey(token: string, accept: string, url: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${token}\n${accept}\n${url}`));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Whether a 304 can show that an answer is still whole. A 304 carries no Link header and its ETag
 * covers only the body, so a full last page of a listing, whose next page may since have appeared
 * without changing it, is reread whole instead; a page not full changes when anything joins it. A listing is an
 * array, or an object holding its rows beside their `total_count`, as Actions and check runs are listed.
 */
function settled(response: Response, url: URL, body: string): boolean {
	if (link(response, "next")) return true;
	let rows: unknown;
	try {
		rows = JSON.parse(body);
	} catch {
		return true;
	}
	const lists =
		typeof rows === "object" && rows !== null && !Array.isArray(rows) && "total_count" in rows
			? Object.values(rows)
			: [rows];
	const full = Number(url.searchParams.get("per_page") ?? 30);
	return !lists.some((list) => Array.isArray(list) && list.length >= full);
}
