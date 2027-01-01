// The GitHub client: authenticated REST and GraphQL requests with paging, retries, rate limits, and a deadline.
// It reads no files, environment, or processes; the caller supplies `fetch`, the token, and the clock.

import { createHash } from "node:crypto";
import { type LandingReceipt, type Method, Refusal, type Repository } from "@kixel-ai/quest-core/forge";
import type { HoldEnds } from "@kixel-ai/quest-core/hold";
import { clockOffset } from "@kixel-ai/quest-protocol/clock";
import { requestSignal } from "@kixel-ai/quest-protocol/request";
import { enabledHead } from "./activity";
import { Unreadable } from "./artifact";
import { LAND_CHECK, manualPicked, pinned } from "./land-markers";
import { manualPicker } from "./signal-gates";

const API = "https://api.github.com";
const MAX_SLEEP = 2_147_483_647;

/** Resolve a repository to the read credential that may see its private data. */
export type RepositoryReader = (repository: Repository) => Promise<GitHubReader>;

/**
 * Where a client's credential came from, which 401, 403, and 404 errors name. `cached` is an App token read from disk
 * and `fresh` one this process obtained.
 */
export type CredentialSource =
	| "env:GH_TOKEN"
	| "env:GITHUB_TOKEN"
	| "gh_cli"
	| "direct_read_token"
	| "local_app_cached"
	| "local_app_fresh"
	| "broker_app_cached"
	| "broker_app_fresh";

/**
 * Whether `head` only merged the base branch, whose tip is `base`, since the commit `reviewed`: whether that is one of
 * its first parents back across clean merges of the base. It throws when it cannot tell.
 */
export type BaseMergeReaches = (merges: {
	repository: Repository;
	head: string;
	base: string;
	reviewed: string;
}) => Promise<boolean>;

/**
 * What a read-only client needs from its host: `fetch`, a clock, a way to pause, the token it reads
 * with, where warnings go, and what to do once the token's hourly quota is spent. A read token can have
 * read-only permissions. A write takes {@link GitHubDependencies}.
 */
export interface GitHubReadDependencies {
	/** Stop requests and retries, independently of the per-attempt timeout. */
	signal?: AbortSignal;
	fetch: typeof fetch;
	now(): number;
	sleep(milliseconds: number): Promise<unknown>;
	/** Static token or async getter (e.g. a refreshing GitHub App installation token). */
	readToken: string | (() => Promise<string>);
	/**
	 * Drop a token GitHub answered with 401, so the next `readToken` call returns another. The request is then sent once
	 * more. Without it, or when `readToken` returns the rejected token again, the 401 fails.
	 */
	invalidateToken?(rejected: string): void;
	/**
	 * Mark a token whose primary GitHub rate limit is spent (until `resetAt`, epoch ms on the host's clock, when known),
	 * so the next `readToken` call can return another credential from a pool or fallback. When `readToken` returns a
	 * different token, the request is retried at once; otherwise the client waits or fails as `quota` says.
	 */
	exhaustToken?(exhausted: string, info: { resource: string; resetAt: number | undefined }): void;
	/** Where the token came from, or how to look that up for one of several `readToken` returns. */
	credentialSource?: CredentialSource | ((token: string) => CredentialSource | undefined);
	/**
	 * Whose answers `token` reads, to key the ETag cache by while `readToken` rotates (e.g. hourly App installation
	 * tokens). Tokens may share an identity only when GitHub answers them alike. The token itself when undefined.
	 */
	cacheIdentity?(token: string): string | undefined;
	/** Observe the headers of each GitHub API response, including refusals and ETag revalidations. */
	onRateLimit?(headers: Headers): void;
	warn(message: string): void;
	/**
	 * `wait` sleeps until a spent quota resets, up to an hour, for a daemon or a waiter whose job is to
	 * outlast it; `fail` fails at once, naming the reset, so a one-shot command never stalls on it. On a secondary
	 * limit `fail` waits at most once, and only for {@link SHORT_LIMIT} or less.
	 */
	quota: "wait" | "fail";
	/** Where GET answers are kept to revalidate by ETag, so an unchanged read costs no quota; none when absent. */
	cache?: ResponseCache;
	/** Repository visibility shared by this token's clients. */
	isolation?: Isolation;
	/** Whether a head only merged the base since a review; without it such a review is unread, never stale. */
	baseMergeReaches?: BaseMergeReaches;
	/** Whether holds' sessions have ended; without it every hold reads as held. */
	holdEnds?: HoldEnds;
	/** Names the person reading when `readToken` is not theirs, such as an App installation's. */
	viewer?: () => Promise<string>;
	/**
	 * Whether that person may label a repository, or null when it cannot tell. Give it with `viewer`; without either,
	 * the reading token is the person's and answers for itself.
	 */
	viewerCanLabel?: (repository: Repository) => Promise<boolean | null>;
}

/**
 * A write needs the caller's own credential, such as a personal token or a daemon's installation token.
 * It has no `readToken`, so it never stands in for read dependencies built on another token.
 */
export interface GitHubDependencies
	extends Omit<GitHubReadDependencies, "readToken" | "exhaustToken" | "credentialSource"> {
	token: GitHubReadDependencies["readToken"];
	/** Called synchronously at the transport boundary for an arm, enqueue or merge. */
	onLandingAttempt?: RequestOptions["onAttempt"];
	/** Where `token` came from. */
	credentialSource?: CredentialSource;
}

/**
 * `deps` as read dependencies, reading on the writer's token. Each member is forwarded, called on `deps`, so a
 * host whose members are a class's methods keeps them and their receiver.
 */
export function reading(deps: GitHubDependencies): GitHubReadDependencies {
	return {
		signal: deps.signal,
		fetch: ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
			deps.fetch(input, init)) as typeof fetch,
		now: () => deps.now(),
		sleep: (milliseconds) => deps.sleep(milliseconds),
		warn: (message) => deps.warn(message),
		readToken: typeof deps.token === "function" ? deps.token.bind(deps) : deps.token,
		invalidateToken: deps.invalidateToken?.bind(deps),
		cacheIdentity: deps.cacheIdentity?.bind(deps),
		onRateLimit: deps.onRateLimit?.bind(deps),
		credentialSource: deps.credentialSource,
		isolation: deps.isolation,
		baseMergeReaches: deps.baseMergeReaches,
		holdEnds: deps.holdEnds,
		viewer: deps.viewer,
		viewerCanLabel: deps.viewerCanLabel,
		quota: deps.quota,
		...(deps.cache === undefined ? {} : { cache: deps.cache }),
	};
}

/** A comment, block string, string, or name, possibly a variable's, at the start of a GraphQL document's rest. */
const TOKEN = /^(?:#[^\n\r]*|"""(?:\\"""|[\s\S])*?"""|"(?:\\.|[^"\\\n\r])*"|\$?[_A-Za-z][_0-9A-Za-z]*)/;

/**
 * Whether a GraphQL document may define a mutation: whether `mutation` is a name outside every brace and parenthesis,
 * skipping comments and strings, since GraphQL lets an operation follow a comment, a comma, or a fragment. It errs
 * toward a mutation, as for a fragment or operation named `mutation`, which is never repeated blindly and which a
 * read-only client refuses.
 */
export function mutates(query: string): boolean {
	let depth = 0;
	for (let i = 0; i < query.length; ) {
		const token = TOKEN.exec(query.slice(i));
		if (token) {
			if (depth === 0 && token[0] === "mutation") return true;
			i += token[0].length;
			continue;
		}
		const char = query[i++];
		if (char === "{" || char === "(") depth++;
		else if ((char === "}" || char === ")") && depth > 0) depth--;
	}
	return false;
}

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

/** A request or pause reached the client's deadline; the caller decides what that means. */
export class GitHubDeadline extends Error {
	constructor() {
		super("deadline reached");
	}
}

/**
 * GitHub could not be reached or failed rather than refusing the request: a 5xx, a dropped connection, a credential it
 * would not mint, or a rate limit that outlasted its waits. It says nothing about what was asked for.
 */
export class GitHubOutage extends Error {}

/** A PR changed between the requests of one read, so what they returned does not belong together; reading again may work. */
export class ChangedWhileReading extends Error {}

/** GitHub refused a request for a rate limit that the client did not wait out. */
export class GitHubRateLimitError extends GitHubOutage {
	constructor(
		message: string,
		/** The spent hourly quota, a REST secondary limit, or a GraphQL limit that reports no spent quota. */
		readonly limitKind: "primary" | "secondary" | "graphql",
		/** How long GitHub, or the client's own backoff when GitHub names no time, says to wait. */
		readonly retryAfterSeconds: number,
	) {
		super(message);
	}
}

/** GitHub refused a request with a 4xx that no wait or other credential cures. */
export class GitHubHttpError extends Error {
	constructor(
		readonly status: number,
		message: string,
		/** Where the refused credential came from. */
		readonly source?: CredentialSource,
		options?: ErrorOptions,
	) {
		super(message, options);
	}
}

/** GitHub answered a GraphQL operation with errors; `types` are their types, `undefined` for an untyped one. */
export class GitHubGraphQLError extends Error {
	constructor(
		readonly types: (string | undefined)[],
		messages: string[],
		/** Where the credential it ran with came from. */
		readonly source?: CredentialSource,
	) {
		super(
			`GitHub GraphQL error: ${messages.join("; ")}${types.some((type) => type && ACCESS_ERRORS.has(type)) ? using(source) : ""}`,
		);
	}

	/** Whether GitHub itself failed to run the operation, which it answers with a 200 and one of these. */
	get outage(): boolean {
		return this.types.includes("INTERNAL") || /something went wrong while executing your query/i.test(this.message);
	}
}

/** Whether a read failed for an outage or its caller's stop, an `AbortError`, so its answer is unknown, never a no. */
export const unanswered = (error: unknown): boolean =>
	error instanceof GitHubOutage || (error instanceof Error && error.name === "AbortError");

/** A JSON object from a GitHub response. */
export type ObjectValue = Record<string, unknown>;

/** GraphQL error types that can fault the credential, as a 401, 403, or 404 does over REST. */
const ACCESS_ERRORS = new Set(["FORBIDDEN", "NOT_FOUND", "INSUFFICIENT_SCOPES"]);
/** The credential that each response {@link GitHubReader} returned was read with, for errors raised from it later. */
const sources = new WeakMap<Response, CredentialSource>();
/** The raw token each response was read with, kept private to rotate on GraphQL rate limits. */
const usedTokens = new WeakMap<Response, string>();
const using = (source: CredentialSource | undefined) => (source === undefined ? "" : ` (credential: ${source})`);

/** The error for a request GitHub refused with a 4xx. */
function refusal(status: number, path: string, reason: string | undefined, source: CredentialSource | undefined) {
	return `GitHub HTTP ${status} for ${path}; ${reason ?? "check repository access and token permissions"}${[401, 403, 404].includes(status) ? using(source) : ""}`;
}

/** The longest a client that may not wait on a quota pauses for a secondary rate limit, a maintainer's choice. */
const SHORT_LIMIT = 15_000;
/** How long one read from artifact storage may take, about the life of the signed URL it reads. */
const STORAGE_TIMEOUT = 60_000;
/** Retries of a 5xx or a dropped connection, waiting 1, 2, 4, then 8 seconds unless GitHub says how long. */
const TRANSIENT_RETRIES = 4;
/** Most distinct credentials one request rotates through on primary rate limits before failing or waiting. */
const MAX_TOKEN_ROTATIONS = 8;
const backoff = (failures: number) => 1000 * 2 ** failures;
/** How far GitHub's clock may run behind ours, as when looking for what a lost request created. */
export const CLOCK_SKEW = 60_000;
/** Statuses whose response has no body. */
const NULL_BODY = [204, 205];

/**
 * Whether a request may repeat after a 5xx or a dropped connection, after which GitHub may have
 * acted anyway: `true` when repeating leaves the same state, or a check, run before each repeat,
 * for the response of an earlier attempt that took effect (undefined if none did).
 */
type Repeat = boolean | ((started: number) => Promise<Response | undefined>);

/** How {@link GitHub.request} sends a request and which refusals it returns rather than throws. */
interface RequestOptions {
	/** Checkpoint a non-repeatable write at the transport boundary and undo a definite refusal. */
	onAttempt?(state: "sending" | "refused"): void;
	body?: unknown;
	method?: "POST" | "PUT" | "PATCH" | "DELETE";
	allow?: number[];
	/** A media type other than JSON, such as `application/vnd.github.diff`. */
	accept?: string;
	/** Overrides how the request repeats; the default follows its method and endpoint. */
	repeat?: Repeat;
	/**
	 * Run before the client resends the request, after a rate-limit wait or after `repeat` finds no earlier
	 * attempt took effect; it throws to stop the request when what it was sent for no longer holds.
	 */
	resend?: () => Promise<void>;
	/**
	 * `digest` reads a 2xx body as its hex SHA-256, hashed as it streams, which becomes the response's body, so an
	 * answer of any size, such as a diff, holds constant memory.
	 */
	read?: "text" | "digest";
	/** `manual` returns a redirect as GitHub answers it instead of following it, for {@link GitHubReader.download}. */
	redirect?: "manual";
	/**
	 * How long a cached answer serves without asking GitHub, in milliseconds; only for immutable objects or advisory reads such as
	 * {@link METADATA_TTL}'s, never for one that authorizes, which must see a revocation at once.
	 */
	ttl?: number;
	/** A token already resolved for this attempt, so rotating in {@link GitHubReader.operate} never asks `readToken` twice. */
	token?: string;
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
type Isolation = Map<string, boolean>;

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

/** GitHub rate-limit resources worth rotating a whole App installation for (excludes small per-minute buckets like `search`). */
const ROTATABLE_RESOURCES = new Set(["core", "graphql"]);

/** Whether a response's headers report a spent primary quota, and when it resets on GitHub's clock. */
function primaryLimit(headers: Headers): { spent: boolean; reset: number | undefined; resource: string } {
	const retry = seconds(headers.get("retry-after"));
	const remaining = headers.get("x-ratelimit-remaining");
	const reset = remaining === "0" ? seconds(headers.get("x-ratelimit-reset")) : undefined;
	const spent = retry === undefined && (reset !== undefined || remaining === "0");
	return { spent, reset, resource: headers.get("x-ratelimit-resource") ?? "core" };
}

/** Whether GitHub turned a request away for a rate limit, which any request may wait out and repeat. */
export function limited(response: Response, body: string): boolean {
	return (
		response.status === 429 ||
		(response.status === 403 &&
			(response.headers.has("retry-after") ||
				response.headers.get("x-ratelimit-remaining") === "0" ||
				/rate limit/i.test(body)))
	);
}

/** How {@link GitHubReader.request} reads: a GET, so it takes neither method nor body. */
type ReadOptions = Pick<RequestOptions, "allow" | "accept" | "ttl">;

/**
 * Authenticated REST GETs and GraphQL queries that wait out rate limits, bounded by an optional deadline. It
 * cannot write, so it may hold a read-only credential. {@link GitHub} writes too.
 */
export class GitHubReader {
	/** The longest X-Poll-Interval GitHub asked for since the caller last set this, in milliseconds. */
	pollInterval = 0;
	/** The host's check of a head's merges of the base, when it has a clone. */
	readonly baseMergeReaches: GitHubReadDependencies["baseMergeReaches"];
	/** The response cache, dropped after its first failure. */
	private cache: ResponseCache | undefined;
	/** A wait can revalidate even when the repository cannot be persisted. */
	private readonly polling: ResponseCache | undefined;
	/** Which repositories may be cached with this token. */
	private readonly isolation: Isolation;
	#viewer: Promise<string> | undefined;
	/** How far GitHub's clock runs ahead of this host's, as its last answer said. */
	#clockOffset = 0;

	constructor(
		readonly deps: GitHubReadDependencies,
		protected readonly deadline = Infinity,
	) {
		this.cache = deps.cache;
		this.polling = deps.quota === "wait" && !deps.cache?.memoryOnly ? memoryResponseCache() : undefined;
		this.isolation = deps.isolation ?? new Map();
		this.baseMergeReaches = deps.baseMergeReaches;
	}

	/**
	 * The login of the person reading, whichever credential serves the reads: whose own activity `quest wait` ignores.
	 * Kept once read, and read again after a failure.
	 */
	viewer(): Promise<string> {
		this.#viewer ??=
			this.deps.viewer?.() ??
			this.graphql("query { viewer { login } }", {}).then((data) =>
				string(object(data.viewer, "viewer").login, "viewer.login"),
			);
		const read = this.#viewer;
		read.catch(() => {
			if (this.#viewer === read) this.#viewer = undefined;
		});
		return read;
	}

	/**
	 * GitHub's time when this host's clock reads `at`, now by default, to compare with times GitHub assigns. Before the
	 * first answer it is the host's own.
	 */
	serverNow(at = this.deps.now()): number {
		return at + this.#clockOffset;
	}

	/** The `owner/name` of the repository with `id`, or null when the read token cannot see it. */
	async repositoryName(id: number): Promise<string | null> {
		const response = await this.request(`/repositories/${id}`, { allow: [404] });
		return response.ok
			? string(object(await response.json(), `/repositories/${id}`).full_name, `/repositories/${id} full_name`)
			: null;
	}

	/**
	 * The lowercase `owner/name` that `repository` is served under now, as GitHub's redirect from a transferred or
	 * renamed repository's former name answers; null when it serves none there, or the read token cannot see it.
	 * It may be {@link RENAME_TTL} old unless `live`.
	 */
	async currentName(repository: Repository, { live = false } = {}): Promise<string | null> {
		const response = await this.request(repositoryPath(repository), {
			allow: [403, 404, 451],
			ttl: live ? undefined : RENAME_TTL,
		});
		if (!response.ok) return null;
		const path = repositoryPath(repository);
		const body = object(await response.json(), path);
		return `${string(object(body.owner, `${path} owner`).login, `${path} owner.login`)}/${string(body.name, `${path} name`)}`.toLowerCase();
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

	/** Sleep, cut short by the deadline. */
	async pause(milliseconds: number): Promise<void> {
		const remaining = this.deadline - this.deps.now();
		if (remaining <= 0) throw new GitHubDeadline();
		await this.deps.sleep(Math.min(milliseconds, remaining, MAX_SLEEP));
		if (this.deps.now() >= this.deadline) throw new GitHubDeadline();
	}

	/** A GET: see {@link GitHubReader.send}. */
	request(path: string, options: ReadOptions = {}): Promise<Response> {
		return this.send(path, options);
	}

	/** A GET's body as its hex SHA-256, read as it streams so an answer of any size holds constant memory; null for a status `allow` lists. */
	async digest(path: string, options: ReadOptions = {}): Promise<string | null> {
		const response = await this.send(path, { ...options, read: "digest" });
		return response.ok ? await response.text() : null;
	}

	/**
	 * The bytes GitHub's storage redirect for `path` serves, such as an Actions artifact's zip, or null when GitHub
	 * answers 404 or 410, as for a deleted or expired artifact. The token goes to GitHub only, never to storage. A body
	 * past `limit` bytes is refused as {@link Unreadable}; a storage outage is retried like GitHub's own, then fails
	 * plainly, so a later read may succeed.
	 */
	async download(path: string, limit: number): Promise<Uint8Array<ArrayBuffer> | null> {
		let reissued = false;
		for (let failures = 0; ; ) {
			const pointer = await this.send(path, {
				redirect: "manual",
				allow: [302, ...Array.from({ length: 100 }, (_, i) => 400 + i)],
			});
			if (pointer.status === 404 || pointer.status === 410) return null;
			if (pointer.status >= 400 && pointer.status < 500 && pointer.status !== 408 && pointer.status !== 429)
				throw new Unreadable(refusal(pointer.status, path, explanation(await pointer.text()), sources.get(pointer)));
			const location = pointer.status === 302 ? pointer.headers.get("location") : null;
			if (location === null || !location.startsWith("https://"))
				throw new Error(`GitHub HTTP ${pointer.status} for ${path} without a storage redirect`);
			const remaining = this.deadline - this.deps.now();
			if (remaining <= 0) throw new GitHubDeadline();
			let failure: Error;
			try {
				const response = await this.deps.fetch(location, {
					headers: { "User-Agent": "quest" },
					signal: requestSignal(Math.min(remaining, STORAGE_TIMEOUT), this.deps.signal),
				});
				if (response.ok) return await bounded(response, path, limit);
				await response.body?.cancel();
				// A signed storage URL lasts about a minute, so a refusal may only be its expiry: ask for a fresh one once.
				if (response.status === 403 && !reissued) {
					reissued = true;
					continue;
				}
				failure = new Error(`storage HTTP ${response.status} for ${path}`);
				if (response.status < 500 && response.status !== 408 && response.status !== 429) failures = TRANSIENT_RETRIES;
			} catch (error) {
				this.deps.signal?.throwIfAborted();
				if (error instanceof Unreadable) throw error;
				if (this.deps.now() >= this.deadline) throw new GitHubDeadline();
				failure = new Error(`cannot read storage for ${path}: ${message(error)}`, { cause: error });
			}
			if (failures >= TRANSIENT_RETRIES) throw failure;
			const delay = backoff(failures++);
			this.deps.warn(`${failure.message}; retrying in ${delay / 1000} seconds`);
			// Each retry asks GitHub for a new URL, since the last one may expire during the pause.
			await this.pause(delay);
		}
	}

	private currentToken(): Promise<string> {
		this.deps.signal?.throwIfAborted();
		return typeof this.deps.readToken === "function" ? this.deps.readToken() : Promise.resolve(this.deps.readToken);
	}

	/**
	 * A 2xx response, its body already read; anything else fails, with GitHub's reason when it gives
	 * one, unless `allow` lists its status. A GET revalidates the cached answer by its ETag and serves
	 * it on a 304, under the 304's own headers. A spent primary `core` or `graphql` rate limit rotates
	 * through `exhaustToken` when another credential is available; otherwise rate limits are waited out
	 * as `quota` allows. A 401 is sent once more when `invalidateToken` leads to another token. A 5xx or a
	 * connection dropped before the body is in, after which GitHub may or may not have acted, is
	 * retried with bounded backoff as `repeat` allows, then fails with the last error. `body` makes
	 * it a POST unless `method` says otherwise.
	 */
	protected async send(path: string, options: RequestOptions = {}): Promise<Response> {
		this.deps.signal?.throwIfAborted();
		// Follow only same-origin pagination links; never send a token to another host.
		const url = new URL(path, API);
		if (url.origin !== API || url.username || url.password) throw new Error("invalid GitHub pagination URL");
		const started = this.serverNow();
		const repeat = options.repeat ?? (await this.repeatable(url, options, started));
		const json = "application/vnd.github+json";
		const accept = options.accept ?? json;
		const get = options.body === undefined && options.method === undefined;
		const digest = options.read === "digest";
		const named = this.cache?.memoryOnly ? null : pathRepository(url.pathname);
		const advisory = url.pathname.split("/").includes("security-advisories");
		let token = options.token ?? (await this.currentToken());
		const sourceOf = () => {
			const { credentialSource } = this.deps;
			return typeof credentialSource === "function" ? credentialSource(token) : credentialSource;
		};
		const ownerOf = (token: string) => this.deps.cacheIdentity?.(token) ?? token;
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
				const key = await cacheKey(owner, json, metadata.href);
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
		let kept: Awaited<ReturnType<typeof lookUp>> | undefined;
		let limits = 0;
		let failures = 0;
		let invalidated = false;
		let rotations = 0;
		const exhaustedTokens = new Set<string>();
		for (;;) {
			// Another credential may be refused what the last one read, so it neither serves, revalidates, nor replaces it.
			const owner = ownerOf(token);
			if (kept?.owner !== owner) kept = await lookUp(owner);
			const { cache, key, cached, age } = kept;
			// A clock set back leaves an age below zero, which proves nothing about freshness.
			if (cached && age !== undefined && options.ttl !== undefined && age >= 0 && age < options.ttl)
				return new Response(cached.body, { status: 200, headers: cached.headers });
			const remaining = this.deadline - this.deps.now();
			if (remaining <= 0) throw new GitHubDeadline();
			let response: Response | undefined;
			let failure: unknown;
			// Without a caller deadline use the same limit as a GitHub App request.
			const signal = requestSignal(Number.isFinite(remaining) ? remaining : 30_000, this.deps.signal);
			options.onAttempt?.("sending");
			try {
				response = await this.deps.fetch(url, {
					...(options.redirect && { redirect: options.redirect }),
					...(options.body === undefined
						? options.method && { method: options.method }
						: { method: options.method ?? "POST", body: JSON.stringify(options.body) }),
					headers: {
						Accept: accept,
						Authorization: `Bearer ${token}`,
						"X-GitHub-Api-Version": "2022-11-28",
						"User-Agent": "quest",
						...(cached ? { "If-None-Match": cached.etag } : {}),
					},
					signal,
				});
			} catch (error) {
				if (beforeConnect(error)) options.onAttempt?.("refused");
				this.deps.signal?.throwIfAborted();
				if (this.deps.now() >= this.deadline) throw new GitHubDeadline();
				failure = error;
			}
			let retry: number | undefined;
			if (response) {
				if (response.status >= 400 && response.status < 500) options.onAttempt?.("refused");
				this.deps.onRateLimit?.(response.headers);
				this.#clockOffset = clockOffset(response, this.deps.now()) ?? this.#clockOffset;
				this.pollInterval = Math.max(this.pollInterval, seconds(response.headers.get("x-poll-interval")) ?? 0);
				// Read the body here, so a connection that drops mid-body is retried like one that drops before it.
				const read = await (digest && response.ok ? sha256Hex(response.body) : response.text()).then(
					(text) => ({ text }),
					(error: unknown) => ({ error }),
				);
				this.deps.signal?.throwIfAborted();
				const source = sourceOf();
				// GitHub turned the request away unprocessed, so any request repeats.
				if (response.status === 401 && this.deps.invalidateToken && !invalidated) {
					invalidated = true;
					const rejected = token;
					this.deps.invalidateToken(rejected);
					try {
						token = await this.currentToken();
					} catch (error) {
						if (unanswered(error)) throw error;
						const reason = explanation("text" in read ? read.text : "");
						throw new GitHubHttpError(
							401,
							`${refusal(401, url.pathname, reason, source)}; no other credential: ${message(error)}`,
							source,
							{ cause: error },
						);
					}
					if (token !== rejected) continue;
				}
				if (response.status === 304) {
					if (!cached) throw new Error(`unexpected GitHub 304 for ${url.pathname} without a cached response`);
					if (named?.metadata) sensitive(url, this.isolation, cached.body);
					const headers = new Headers(cached.headers);
					response.headers.forEach((value, name) => {
						headers.set(name, value);
					});
					// GitHub confirmed it, so a later read within its `ttl` may serve it unasked, and a repository's metadata lets
					// a later process keep that repository's other answers. A read neither applies to spares the disk write.
					if (options.ttl !== undefined || named?.metadata)
						await this.cached(() => cache.set(key, { ...cached, cachedAt: this.deps.now() }));
					return new Response(cached.body, { status: 200, statusText: "OK", headers });
				}
				// A rate limit is waited out even when the caller allows its status, such as a 403 refusal.
				if (
					response.ok ||
					(options.allow?.includes(response.status) && !limited(response, "text" in read ? read.text : ""))
				) {
					const { status, statusText, headers } = response;
					const etag = headers.get("etag");
					// Classifies the repository a metadata answer describes, whether or not it is kept.
					const hidden =
						!cache?.memoryOnly &&
						"text" in read &&
						response.ok &&
						sensitive(url, this.isolation, digest ? undefined : read.text);
					if (
						"text" in read &&
						cache !== undefined &&
						status === 200 &&
						etag &&
						!hidden &&
						(digest || settled(response, url, read.text))
					)
						await this.cached(() =>
							cache.set(key, {
								etag,
								cachedAt: this.deps.now(),
								headers: [...headers],
								body: read.text,
							}),
						);
					if ("text" in read) {
						const answer = new Response(NULL_BODY.includes(status) ? null : read.text, {
							status,
							statusText,
							headers,
						});
						if (source !== undefined) sources.set(answer, source);
						usedTokens.set(answer, token);
						return answer;
					}
					if (this.deps.now() >= this.deadline) throw new GitHubDeadline();
					failure = read.error;
				} else {
					// A refusal's status still says what to do when its body was cut off.
					const body = "text" in read ? read.text : "";
					if (limited(response, body)) {
						const limit = primaryLimit(response.headers);
						if (
							limit.spent &&
							ROTATABLE_RESOURCES.has(limit.resource) &&
							this.deps.exhaustToken &&
							rotations < MAX_TOKEN_ROTATIONS &&
							!exhaustedTokens.has(token)
						) {
							exhaustedTokens.add(token);
							const resetAt = limit.reset === undefined ? undefined : limit.reset - this.#clockOffset;
							this.deps.exhaustToken(token, { resource: limit.resource, resetAt });
							let next: string | undefined;
							try {
								next = await this.currentToken();
							} catch {
								this.deps.signal?.throwIfAborted();
								// Fall through so waitOut reports the rate limit instead of masking it.
							}
							if (next !== undefined && next !== token && !exhaustedTokens.has(next)) {
								token = next;
								rotations++;
								await options.resend?.();
								continue;
							}
						}
						// GitHub turned the request away unprocessed, so any request repeats.
						await this.waitOut(
							response.headers,
							limits++,
							`GitHub HTTP ${response.status} for ${url.pathname}`,
							"secondary",
						);
						await options.resend?.();
						token = await this.currentToken();
						continue;
					}
					const reason = explanation(body);
					if (response.status < 500)
						throw new GitHubHttpError(response.status, refusal(response.status, url.pathname, reason, source), source);
					failure = new Error(`GitHub HTTP ${response.status} for ${url.pathname}; ${reason ?? "GitHub server error"}`);
					retry = seconds(response.headers.get("retry-after"));
				}
			}
			if (repeat === false || failures >= TRANSIENT_RETRIES)
				throw new GitHubOutage(message(failure), { cause: failure });
			const delay = retry ?? backoff(failures);
			failures++;
			this.deps.warn(`${message(failure)}; retrying in ${Math.ceil(delay / 1000)} seconds`);
			await this.pause(delay);
			if (typeof repeat === "function") {
				const landed = await repeat(started);
				if (landed) return landed;
			}
			await options.resend?.();
			token = await this.currentToken();
		}
	}

	/**
	 * Run `attempt` again while `transient` names its result a passing GitHub failure, with the bounded
	 * backoff of a failed request, and return its last result.
	 */
	async retry<T>(attempt: () => Promise<T>, transient: (result: T) => string | undefined): Promise<T> {
		for (let failures = 0; ; failures++) {
			this.deps.signal?.throwIfAborted();
			const result = await attempt();
			const reason = transient(result);
			if (reason === undefined || failures >= TRANSIENT_RETRIES) return result;
			const delay = backoff(failures);
			this.deps.warn(`${reason}; retrying in ${delay / 1000} seconds`);
			await this.pause(delay);
		}
	}

	/**
	 * Wait out a rate limit, the `limits`th in a row, as its headers say: Retry-After, else the primary limit's reset,
	 * else a minute doubling each time. Fails after six. Unless `quota` says to wait, it fails at once on a spent quota,
	 * and on any other limit, of `kind`, that asks for over {@link SHORT_LIMIT} or outlasts one wait. `request` names
	 * what was refused.
	 */
	private async waitOut(
		headers: Headers,
		limits: number,
		request: string,
		kind: "secondary" | "graphql",
	): Promise<void> {
		const retry = seconds(headers.get("retry-after"));
		const reset = headers.get("x-ratelimit-remaining") === "0" ? seconds(headers.get("x-ratelimit-reset")) : undefined;
		const spent = retry === undefined && reset !== undefined;
		const delay = retry ?? (reset === undefined ? 60_000 * 2 ** limits : Math.max(1000, reset - this.serverNow()));
		const wait = Math.ceil(delay / 1000);
		const fail = (text: string) => new GitHubRateLimitError(text, spent ? "primary" : kind, wait);
		if (limits >= 6) throw fail(`${request}; rate limit persisted`);
		if (this.deps.quota === "fail") {
			if (spent) {
				const minutes = Math.max(1, Math.ceil((reset - this.serverNow()) / 60_000));
				const resource = headers.get("x-ratelimit-resource") ?? "API";
				throw fail(
					`GitHub's ${resource} rate limit for this token is spent until ${new Date(reset).toISOString()}, ${minutes} minute${minutes === 1 ? "" : "s"} from now`,
				);
			}
			if (limits > 0 || delay > SHORT_LIMIT)
				throw fail(
					`${request}; GitHub's ${kind === "graphql" ? "GraphQL" : "secondary"} rate limit applies; retry in ${wait} seconds`,
				);
		}
		this.deps.warn(`GitHub rate limited this request; waiting ${wait} seconds`);
		await this.pause(delay);
	}

	/**
	 * How a request may repeat after a 5xx or a dropped connection. A GET reads and a PUT, PATCH, or
	 * DELETE sets state, so each repeats; so does adding labels. A merge is confirmed first by its
	 * pinned head, and a POST that creates something by what it created: a comment by its body, among
	 * those not already there before it, a pull request by its branch. Any other POST never repeats.
	 */
	private async repeatable(url: URL, options: RequestOptions, started: number): Promise<Repeat> {
		const method = options.method ?? (options.body === undefined ? "GET" : "POST");
		const body = typeof options.body === "object" && options.body !== null ? (options.body as ObjectValue) : {};
		const merge = /^(\/repos\/[^/]+\/[^/]+\/pulls\/\d+)\/merge$/.exec(url.pathname);
		if (method === "PUT" && merge) {
			return async () => {
				const pull = object(await (await this.request(merge[1])).json(), merge[1]);
				// Merged at another head is not this merge; repeating it gets GitHub's refusal for the caller.
				if (pull.merged !== true || typeof pull.merge_commit_sha !== "string") return;
				if (body.sha !== undefined && object(pull.head, `${merge[1]} head`).sha !== body.sha) return;
				return Response.json({
					merged: true,
					sha: pull.merge_commit_sha,
					message: "Pull Request successfully merged",
				});
			};
		}
		if (method !== "POST") return true;
		const issue = /^\/repos\/[^/]+\/[^/]+\/issues\/\d+\/(labels|comments)$/.exec(url.pathname);
		if (issue?.[1] === "labels") return true;
		if (issue?.[1] === "comments" && typeof body.body === "string") {
			const since = new Date(started - CLOCK_SKEW).toISOString();
			const identical = async () =>
				(await this.all(`${url.pathname}?since=${since}&per_page=100`)).filter((comment) => comment.body === body.body);
			// An identical comment already there, such as one from a requeued PR's earlier ejection, is not this one.
			const earlier = new Set((await identical()).map((comment) => comment.id));
			return async () => {
				const found = (await identical()).find((comment) => !earlier.has(comment.id));
				return found && Response.json(found, { status: 201 });
			};
		}
		const pulls = /^\/repos\/([^/]+)\/[^/]+\/pulls$/.exec(url.pathname);
		if (pulls && typeof body.head === "string") {
			const head = body.head.includes(":") ? body.head : `${pulls[1]}:${body.head}`;
			return async (started) => {
				const open = await this.list(`${url.pathname}?state=open&head=${encodeURIComponent(head)}&per_page=100`);
				const found = open.rows.find(
					(pull) => typeof pull.created_at === "string" && Date.parse(pull.created_at) >= started - CLOCK_SKEW,
				);
				return found && Response.json(found, { status: 201 });
			};
		}
		return false;
	}

	/** One page of a REST listing, and its response for the next link. */
	async list(path: string): Promise<{ rows: ObjectValue[]; response: Response }> {
		const response = await this.request(path);
		return { rows: array(await response.json(), new URL(path, API).pathname), response };
	}

	/** Every page of a REST listing. */
	async all(path: string): Promise<ObjectValue[]> {
		const rows: ObjectValue[] = [];
		for (let next: string | undefined = path; next; ) {
			const page = await this.list(next);
			rows.push(...page.rows);
			next = link(page.response, "next");
		}
		return rows;
	}

	/**
	 * Run a GraphQL query and return its data, failing on any reported error, and on a mutation, which only
	 * {@link GitHub} runs. A query repeats after a 5xx or a dropped connection. GitHub can report a rate limit as a
	 * 200 whose errors say `RATE_LIMITED`; that is waited out like a REST one.
	 */
	async graphql(query: string, variables: ObjectValue): Promise<ObjectValue> {
		if (mutates(query)) throw new Error("a read-only GitHub client cannot run a mutation");
		return this.operate(query, variables, true);
	}

	/** Run a GraphQL operation that repeats as `repeat` says. */
	protected async operate(
		query: string,
		variables: ObjectValue,
		repeat: Repeat,
		resend?: RequestOptions["resend"],
		onAttempt?: RequestOptions["onAttempt"],
	): Promise<ObjectValue> {
		const operation = `GraphQL ${operationName(query)}`;
		let rotations = 0;
		const exhaustedTokens = new Set<string>();
		let nextToken: string | undefined;
		for (let limits = 0; ; limits++) {
			const response = await this.send("/graphql", {
				body: { query, variables },
				repeat,
				resend,
				onAttempt,
				token: nextToken,
			});
			nextToken = undefined;
			const body = object(await response.json(), operation);
			if (body.errors === undefined) return object(body.data, `${operation} data`);
			const errors = array(body.errors, `${operation} errors`);
			if (!errors.some(isGraphQLRateLimit))
				throw new GitHubGraphQLError(
					errors.map((error) => (typeof error.type === "string" ? error.type : undefined)),
					errors.map((error) => String(error.message)),
					sources.get(response),
				);
			onAttempt?.("refused");
			const limit = primaryLimit(response.headers);
			const secondary =
				seconds(response.headers.get("retry-after")) !== undefined ||
				errors.some(
					(error) => typeof error.message === "string" && /secondary rate limit|abuse detection/i.test(error.message),
				);
			const used = usedTokens.get(response);
			if (
				!secondary &&
				used !== undefined &&
				this.deps.exhaustToken &&
				rotations < MAX_TOKEN_ROTATIONS &&
				!exhaustedTokens.has(used)
			) {
				exhaustedTokens.add(used);
				const resetAt = limit.reset === undefined ? undefined : limit.reset - this.#clockOffset;
				this.deps.exhaustToken(used, {
					resource: "graphql",
					resetAt,
				});
				let next: string | undefined;
				try {
					next = await this.currentToken();
				} catch {
					this.deps.signal?.throwIfAborted();
					// Fall through so waitOut reports the rate limit instead of masking it.
				}
				if (next !== undefined && next !== used && !exhaustedTokens.has(next)) {
					nextToken = next;
					rotations++;
					limits--;
					await resend?.();
					continue;
				}
			}
			// GitHub turned the operation away unprocessed, so any operation repeats.
			await this.waitOut(response.headers, limits, `GitHub ${operation}`, "graphql");
			await resend?.();
		}
	}
}

/** A client that reads and writes on the caller's own credential. */
export class GitHub extends GitHubReader {
	private readonly onLandingAttempt?: RequestOptions["onAttempt"];

	constructor(
		deps: GitHubDependencies,
		deadline = Infinity,
		private readonly retryMutations = true,
	) {
		super(reading(deps), deadline);
		this.onLandingAttempt = deps.onLandingAttempt?.bind(deps);
	}

	/** A request of any method, with {@link GitHubReader.send}'s retries. */
	override request(path: string, options: RequestOptions = {}): Promise<Response> {
		return this.send(path, options);
	}

	/**
	 * Run a GraphQL query, or a mutation: it repeats only once its effect is confirmed missing, and one
	 * confirmed to have taken effect returns the payload its caller needs.
	 */
	override async graphql(
		query: string,
		variables: ObjectValue,
		resend?: RequestOptions["resend"],
	): Promise<ObjectValue> {
		return this.operate(query, variables, await this.mutationRepeat(query, variables), resend);
	}

	/** Verify any existing auto-merge request, then report the pinned landing outcome. */
	async land(
		{ id, head, beforeMutation, ...pick }: LandingMutation,
		reader: GitHubReader = this,
		repositoryReader: RepositoryReader = async () => reader,
	): Promise<LandingReceipt> {
		const action = pick.action;
		const { mutation, query, fields } = LAND_MUTATIONS[action];
		const body = action === "arm" ? pick.body : undefined;
		const pull = object((await reader.graphql(LANDING_STATE, { id })).node, `pull request ${id}`);
		if (pull.headRefOid !== head)
			throw new Refusal(`GitHub pull request head moved to ${string(pull.headRefOid, "headRefOid")}`);
		if (pull.merged === true) return { head, outcome: "merged" };
		if (action !== "merge" && pull.mergeQueueEntry != null) return { head, outcome: "queued" };
		if (pull.autoMergeRequest != null) {
			// GitHub can return the current head alongside a request that survived a writer's push.
			const headRepository = pull.headRepository == null ? null : string(object(pull.headRepository).nameWithOwner);
			const slash = headRepository?.indexOf("/") ?? -1;
			const headReader =
				slash <= 0 || slash === headRepository!.length - 1
					? reader
					: await repositoryReader({ owner: headRepository!.slice(0, slash), repo: headRepository!.slice(slash + 1) });
			const armed = await enabledHead(headReader, pull, (warning) => this.deps.warn(warning));
			const hint = "disarm auto-merge and land it again";
			if (armed === null) throw new Refusal(`cannot verify which head has auto-merge enabled; ${hint}`);
			if (armed !== head) throw new Refusal(`auto-merge was enabled on ${armed}, but the pick is for ${head}; ${hint}`);
			const commitBody = object(pull.autoMergeRequest, "autoMergeRequest").commitBody;
			if (body !== undefined && (typeof commitBody !== "string" || pinned(commitBody) !== head))
				throw new Refusal(`the existing auto-merge request lacks the Quest queue pin for ${head}; ${hint}`);
			if (pick.action === "arm") {
				// A manual pick must be durable. Replace both unmarked and unverified requests.
				const verified = async () => {
					if (typeof commitBody !== "string" || !manualPicked(commitBody)) return false;
					const [owner, repo] = string(object(pull.repository).nameWithOwner).split("/");
					return manualPicker(reader, { owner: owner!, repo: repo! }, object(pull.autoMergeRequest).enabledBy);
				};
				if (body === undefined || !manualPicked(body) || (await verified())) {
					if (!armedMethod(pull, pick))
						throw new Refusal(
							`auto-merge was enabled with ${String(object(pull.autoMergeRequest).mergeMethod)}, but the pick is for ${pick.method.toUpperCase()}; ${hint}`,
						);
					return { head, outcome: "armed" };
				}
				await this.graphql(
					"mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }",
					{ id },
				);
			}
		}
		const variables =
			action === "enqueue" ? { id, sha: head } : { id, sha: head, method: pick.method.toUpperCase(), body };
		const observe = (pull: ObjectValue) => landingOutcome(pull, head, pick);
		let confirmed: LandingReceipt["outcome"] | undefined;
		const repeat = this.confirmPull(
			id,
			fields,
			(pull) => {
				confirmed = observe(pull);
				return confirmed !== undefined;
			},
			undefined,
			reader,
		);
		beforeMutation?.();
		const data = await this.operate(
			query,
			variables,
			this.retryMutations ? repeat : false,
			undefined,
			this.onLandingAttempt,
		);
		const result = data[mutation];
		let outcome = confirmed;
		if (outcome === undefined && result != null) {
			const payload = object(result, mutation);
			if (action === "enqueue") {
				// A queue entry's headCommit is the synthetic merge-group commit.
				const pull =
					payload.mergeQueueEntry == null
						? null
						: object(payload.mergeQueueEntry, `${mutation} mergeQueueEntry`).pullRequest;
				if (pull != null && object(pull).headRefOid === head) outcome = "queued";
			} else if (payload.pullRequest != null) outcome = observe(object(payload.pullRequest));
		}
		if (outcome === undefined) throw new Error(`GitHub ${mutation} did not confirm landing head ${head}`);
		return { head, outcome };
	}

	/**
	 * Repeat queries and confirm known mutations before retrying. Never repeat an unknown mutation.
	 * One pinned to `expectedHeadOid` is confirmed only at that head; at any other, its repeat gets
	 * GitHub's refusal for the caller.
	 */
	private async mutationRepeat(query: string, variables: ObjectValue): Promise<Repeat> {
		if (!mutates(query)) return true;
		if (!this.retryMutations) return false;
		if (query === WRITE.createLabel) {
			return async () => {
				const data = await this.graphql(
					`query($repository: ID!, $name: String!) { node(id: $repository) { ... on Repository { label(name: $name) { id } } } }`,
					variables,
				);
				const label = object(data.node, "repository").label;
				if (label !== null) return Response.json({ data: { createLabel: { label } } });
			};
		}
		if (query === WRITE.addComment)
			return this.confirmComment("PullRequest", variables, (node) => ({ addComment: { commentEdge: { node } } }));
		if (query === WRITE.addPullRequestReviewThreadReply)
			return this.confirmComment("PullRequestReviewThread", variables, (comment) => ({
				addPullRequestReviewThreadReply: { comment },
			}));
		if (query === WRITE.resolveReviewThread) {
			const id = string(variables.id, "review thread ID");
			return async () => {
				const data = await this.graphql(
					"query($id: ID!) { node(id: $id) { ... on PullRequestReviewThread { isResolved } } }",
					{ id },
				);
				if (object(data.node, `review thread ${id}`).isResolved === true)
					return Response.json({ data: { resolveReviewThread: { thread: { id } } } });
			};
		}
		if (query === WRITE.dequeuePullRequest) {
			// A merge leaves the queue too, so it is no dequeue: the repeat gets GitHub's refusal.
			return this.confirmPull(
				string(variables.id, "pull request ID"),
				"merged mergeQueueEntry { state }",
				(pull) => pull.merged === false && pull.mergeQueueEntry === null,
			);
		}
		if (query === WRITE.addLabelsToLabelable || query === WRITE.removeLabelsFromLabelable) {
			const label = string(variables.label, "label ID");
			return this.confirmPull(
				string(variables.id, "labelable ID"),
				`labels(first:100){nodes{id} pageInfo{hasNextPage}} ${query === WRITE.addLabelsToLabelable ? LABEL_EVENTS : ""}`,
				(pull) => {
					const labels = object(pull.labels, "labels");
					const present = array(labels.nodes, "labels.nodes").some((node) => node.id === label);
					if (!present && object(labels.pageInfo, "labels.pageInfo").hasNextPage !== false)
						throw new Error("cannot confirm label change from a partial label list");
					return present === (query === WRITE.addLabelsToLabelable);
				},
				(pull) => (query === WRITE.addLabelsToLabelable ? { addLabelsToLabelable: { labelable: pull } } : {}),
			);
		}
		const call = /^\s*mutation\b[^{]*\{\s*(\w+)\s*\(\s*input:\s*\{\s*pullRequestId:\s*\$(\w+)\b/.exec(query);
		const effect = call && Object.hasOwn(PULL_MUTATIONS, call[1]) ? PULL_MUTATIONS[call[1]] : undefined;
		const id = call && variables[call[2]];
		if (!effect || typeof id !== "string") return false;
		const pinned = /\bexpectedHeadOid:\s*\$(\w+)\b/.exec(query);
		const head = pinned ? variables[pinned[1]] : undefined;
		return this.confirmPull(
			id,
			effect.fields,
			(pull) => (head === undefined || pull.headRefOid === head) && effect.landed(pull),
		);
	}

	/**
	 * Confirm a comment posted on `variables.id`, a node of `type`, by its body, and answer with the `payload` of the one
	 * found. It anchors the search before posting, so an older identical comment never confirms this write.
	 */
	private async confirmComment(
		type: "PullRequest" | "PullRequestReviewThread",
		variables: ObjectValue,
		payload: (comment: ObjectValue) => ObjectValue,
	): Promise<Repeat> {
		const id = string(variables.id, `${type} ID`);
		const before = await this.graphql(
			`query($id: ID!) { node(id: $id) { ... on ${type} { comments(last: 1) { pageInfo { endCursor } } } } }`,
			{ id },
		);
		const cursor = object(
			object(object(before.node, `${type} ${id}`).comments, "comments").pageInfo,
			"comments.pageInfo",
		).endCursor;
		return async () => {
			let after = cursor === null ? null : string(cursor, "comments.pageInfo.endCursor");
			for (;;) {
				const data = await this.graphql(
					`query($id: ID!, $after: String) { node(id: $id) { ... on ${type} {
						comments(first: 100, after: $after) { nodes { body url } pageInfo { hasNextPage endCursor } }
					} } }`,
					{ id, after },
				);
				const comments = object(object(data.node, `${type} ${id}`).comments, "comments");
				const found = array(comments.nodes, "comments.nodes").find((comment) => comment.body === variables.body);
				if (found) return Response.json({ data: payload(found) });
				const page = object(comments.pageInfo, "comments.pageInfo");
				if (page.hasNextPage === false) return;
				after = string(page.endCursor, "comments.pageInfo.endCursor");
			}
		};
	}

	private confirmPull(
		id: string,
		fields: string,
		landed: (pull: ObjectValue) => boolean,
		payload: (pull: ObjectValue) => ObjectValue = () => ({}),
		reader: GitHubReader = this,
	): Repeat {
		const read = `query($id: ID!) { node(id: $id) { ... on PullRequest { headRefOid ${fields} } } }`;
		return async () => {
			const pull = object((await reader.graphql(read, { id })).node, `pull request ${id}`);
			return landed(pull) ? Response.json({ data: payload(pull) }) : undefined;
		};
	}
}

/** The newest events that added a label to a `PullRequest`, oldest first, up to the cursor `before` places. */
export const labelEventsPage = (before = "") => `timelineItems(last: 100${before}, itemTypes: [LABELED_EVENT]) {
	pageInfo { hasPreviousPage startCursor }
	nodes { __typename ... on LabeledEvent { id createdAt label { name } actor { login } } }
}`;
export const LABEL_EVENTS = labelEventsPage();
/** Exact mutation documents whose variable and result shapes the retry checks rely on. */
export const WRITE = {
	createLabel: `mutation($repository: ID!, $name: String!) {
		createLabel(input: { repositoryId: $repository, name: $name, color: "5319E7" }) { label { id } }
	}`,
	addLabelsToLabelable: `mutation($id: ID!, $label: ID!) {
		addLabelsToLabelable(input: { labelableId: $id, labelIds: [$label] }) {
			labelable { ... on PullRequest { ${LABEL_EVENTS} } }
		}
	}`,
	removeLabelsFromLabelable: `mutation($id: ID!, $label: ID!) {
		removeLabelsFromLabelable(input: { labelableId: $id, labelIds: [$label] }) { clientMutationId }
	}`,
	addComment: `mutation($id: ID!, $body: String!) {
		addComment(input: { subjectId: $id, body: $body }) { commentEdge { node { url } } }
	}`,
	addPullRequestReviewThreadReply: `mutation($id: ID!, $body: String!) {
		addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $id, body: $body }) { comment { url } }
	}`,
	resolveReviewThread: `mutation($id: ID!) {
		resolveReviewThread(input: { threadId: $id }) { thread { id } }
	}`,
	dequeuePullRequest: `mutation($id: ID!) {
		dequeuePullRequest(input: { id: $id }) { clientMutationId }
	}`,
};

/** The head and method of a landing mutation, with a custom commit body for a Quest queue signal. */
type LandingMutation = { id: string; head: string; beforeMutation?: () => void } & LandingPick;

const QUEUE_ENTRY = "mergeQueueEntry { id }";
const ARMED_FIELDS = `merged ${QUEUE_ENTRY} autoMergeRequest { mergeMethod commitBody } isMergeQueueEnabled`;
const LANDING_STATE = `query LandingState($id: ID!) { node(id: $id) { ... on PullRequest {
	headRefOid headRefName headRepository { nameWithOwner }
	repository { nameWithOwner } merged ${QUEUE_ENTRY} autoMergeRequest { enabledAt mergeMethod commitBody enabledBy { __typename login } } isMergeQueueEnabled
} } }`;
const LAND_MUTATIONS = {
	enqueue: {
		mutation: "enqueuePullRequest",
		query: `mutation($id: ID!, $sha: GitObjectID!) {
			enqueuePullRequest(input: { pullRequestId: $id, expectedHeadOid: $sha }) {
				mergeQueueEntry { pullRequest { headRefOid } }
			}
		}`,
		fields: `merged ${QUEUE_ENTRY}`,
	},
	arm: {
		mutation: "enablePullRequestAutoMerge",
		query: `mutation($id: ID!, $sha: GitObjectID!, $method: PullRequestMergeMethod!, $body: String) {
			enablePullRequestAutoMerge(input: { pullRequestId: $id, expectedHeadOid: $sha, mergeMethod: $method, commitBody: $body }) {
				pullRequest { headRefOid ${ARMED_FIELDS} }
			}
		}`,
		fields: ARMED_FIELDS,
	},
	merge: {
		mutation: "mergePullRequest",
		query: `mutation($id: ID!, $sha: GitObjectID!, $method: PullRequestMergeMethod!) {
			mergePullRequest(input: { pullRequestId: $id, expectedHeadOid: $sha, mergeMethod: $method }) {
				pullRequest { headRefOid merged }
			}
		}`,
		fields: "merged",
	},
} as const;

/** What a {@link LandingMutation} does, apart from the pull request it names. */
type LandingPick =
	| { action: "enqueue" }
	| { action: "arm"; method: Method; body?: string }
	| { action: "merge"; method: Method };

/**
 * Whether `pull`'s auto-merge request lands with the method picked. A `quest land` pin only signals its queue, and a
 * merge queue sets the request's method itself when it merges, so there the method decides nothing.
 */
function armedMethod(pull: ObjectValue, pick: Extract<LandingPick, { action: "arm" }>): boolean {
	return (
		pick.body !== undefined ||
		pull.isMergeQueueEnabled === true ||
		object(pull.autoMergeRequest, "autoMergeRequest").mergeMethod === pick.method.toUpperCase()
	);
}

function landingOutcome(pull: ObjectValue, head: string, pick: LandingPick) {
	if (pull.headRefOid !== head) return;
	if (pull.merged === true) return "merged";
	if (pick.action !== "merge" && pull.mergeQueueEntry != null) return "queued";
	if (
		pick.action === "arm" &&
		pull.autoMergeRequest != null &&
		(pick.body === undefined || object(pull.autoMergeRequest).commitBody === pick.body) &&
		armedMethod(pull, pick)
	)
		return "armed";
}

/**
 * Pull request mutations whose effect can be read back: the fields that show it, and whether
 * they do. Each takes its pull request as `pullRequestId`.
 */
const PULL_MUTATIONS: Record<string, { fields: string; landed(pull: ObjectValue): boolean }> = {
	closePullRequest: { fields: "closed", landed: (pull) => pull.closed === true },
	mergePullRequest: { fields: "merged", landed: (pull) => pull.merged === true },
	enqueuePullRequest: {
		fields: "merged mergeQueueEntry { state }",
		landed: (pull) => pull.merged === true || pull.mergeQueueEntry != null,
	},
	enablePullRequestAutoMerge: {
		fields: "merged autoMergeRequest { enabledAt } mergeQueueEntry { state }",
		landed: (pull) => pull.merged === true || pull.autoMergeRequest != null || pull.mergeQueueEntry != null,
	},
	disablePullRequestAutoMerge: {
		fields: "autoMergeRequest { enabledAt }",
		landed: (pull) => pull.autoMergeRequest === null,
	},
	convertPullRequestToDraft: { fields: "isDraft", landed: (pull) => pull.isDraft === true },
	markPullRequestReadyForReview: { fields: "isDraft", landed: (pull) => pull.isDraft === false },
};

/** A response's body, refused as {@link Unreadable} once it passes `limit` bytes. */
async function bounded(response: Response, path: string, limit: number): Promise<Uint8Array<ArrayBuffer>> {
	const chunks: Uint8Array[] = [];
	let length = 0;
	const reader = (response.body ?? new Blob([]).stream()).getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		length += value.length;
		if (length > limit) {
			await reader.cancel();
			throw new Unreadable(`${path} serves over ${limit} bytes`);
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(length);
	let at = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, at);
		at += chunk.length;
	}
	return bytes;
}

/** `body`'s hex SHA-256, hashed a chunk at a time as it arrives. */
async function sha256Hex(body: ReadableStream<Uint8Array> | null): Promise<string> {
	const hash = createHash("sha256");
	if (body !== null) {
		const reader = body.getReader();
		for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) hash.update(chunk.value);
	}
	return hash.digest("hex");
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

/** Whether a GraphQL error reports a primary, secondary, or installation rate limit. */
function isGraphQLRateLimit(error: ObjectValue): boolean {
	return error.type === "RATE_LIMITED" || error.type === "RATE_LIMIT" || error.code === "graphql_rate_limit";
}
/** The REST path of a repository. */
export function repositoryPath(repository: Repository): string {
	return `/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.repo)}`;
}

/** A check a base branch requires. */
export interface RequiredCheck {
	name: string;
	/** The GitHub App whose check run alone satisfies it, or null for any source. */
	app: number | null;
}

/** GitHub repository settings and display names for the supported merge methods. */
export const ALLOWS: Record<Method, string> = {
	merge: "allow_merge_commit",
	squash: "allow_squash_merge",
	rebase: "allow_rebase_merge",
};

export const METHOD_NAMES: Record<Method, string> = {
	merge: "merge commits",
	squash: "squash merges",
	rebase: "rebase merges",
};

/** What a base branch requires, read from branch protection and rulesets. */
export interface Requirements {
	checks: RequiredCheck[];
	/** Workflow files that must pass as a whole, so each of their jobs is required, from {@link workflowKey}. */
	workflows: string[];
	/** Every rule the branch's active rulesets apply: `type`, `parameters`, and the ruleset's source. */
	rules: ObjectValue[];
	/** Whether classic branch protection may be on; its settings beyond required checks need admin rights to read. */
	classic: boolean;
	resolvesThreads: boolean;
	mergeQueue: boolean;
	/** Apps authorized to post the gate's check. Null means any app. */
	landApps: (number | null)[];
	/** Methods permitted by every pull request rule, before repository settings. */
	allowedMergeMethods: Method[];
	/** Highest approval count among the applicable rulesets. */
	requiredApprovals: number;
}

/**
 * Every rule a branch's active rulesets apply. GitHub Free offers no rulesets on a private repository and
 * answers 403 with an upgrade notice, so none apply there; any other refusal fails.
 */
async function branchRules(github: GitHubReader, path: string): Promise<ObjectValue[]> {
	const first = await github.request(path, { allow: [403] });
	if (first.status !== 403) {
		const next = link(first, "next");
		return [...array(await first.json(), new URL(path, API).pathname), ...(next ? await github.all(next) : [])];
	}
	const reason = explanation(await first.text());
	if (reason?.startsWith("Upgrade to GitHub Pro")) return [];
	throw new Error(refusal(403, new URL(path, API).pathname, reason, sources.get(first)));
}

/**
 * A workflow file as requirements name it: its repository's `owner/name` and its path, since a ruleset may
 * require a workflow from another repository at the same path as a local one.
 */
export function workflowKey(repository: string, path: string): string {
	return `${repository.toLowerCase()}:${path}`;
}

/** The workflow files `rules` require, each keyed by {@link workflowKey} from its rule's `repository_id`. */
async function requiredWorkflows(github: GitHubReader, rules: ObjectValue[]): Promise<string[]> {
	const names = new Map<number, string>();
	const keys: string[] = [];
	for (const row of rules
		.filter((rule) => rule.type === "workflows")
		.flatMap((rule) =>
			array(object(rule.parameters, "workflows rule parameters").workflows, "workflows rule parameters.workflows"),
		)) {
		const id = Number(row.repository_id);
		if (!names.has(id)) {
			// A repository no token can see is still required; nothing on the head can match its name.
			names.set(id, (await github.repositoryName(id)) ?? `repository ${id}`);
		}
		keys.push(workflowKey(names.get(id)!, string(row.path, "workflows rule path")));
	}
	return [...new Set(keys)];
}

/** What `branch` of `repository` requires, read with read access from branch protection and rulesets. */
export async function requirements(
	github: GitHubReader,
	repository: Repository,
	branch: string,
): Promise<Requirements> {
	const base = `/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.repo)}`;
	const ref = encodeURIComponent(branch);
	const found = object(await (await github.request(`${base}/branches/${ref}`)).json(), `${base}/branches/${ref}`);
	const protection = object(found.protection ?? {}, "branch protection");
	const legacy = object(protection.required_status_checks ?? {}, "protection.required_status_checks");
	const source = (app: unknown) => (typeof app === "number" && app > 0 ? app : null);
	// Classic protection may list only `contexts`, without the newer `checks`.
	const classic: RequiredCheck[] =
		legacy.enforcement_level === "off"
			? []
			: legacy.checks === undefined
				? (Array.isArray(legacy.contexts) ? legacy.contexts : []).map((name) => ({
						name: string(name, "required_status_checks.contexts"),
						app: null,
					}))
				: array(legacy.checks, "required_status_checks.checks").map((row) => ({
						name: string(row.context, "required check context"),
						app: source(row.app_id),
					}));
	const rules = await branchRules(github, `${base}/rules/branches/${ref}?per_page=100`);
	const checks = [
		...classic,
		...rules
			.filter((rule) => rule.type === "required_status_checks")
			.flatMap((rule) =>
				array(
					object(rule.parameters, "required_status_checks rule parameters").required_status_checks,
					"required_status_checks rule checks",
				),
			)
			.map((row) => ({ name: string(row.context, "required check context"), app: source(row.integration_id) })),
	];
	const uniqueChecks = checks.filter(
		(check, index) => checks.findIndex((other) => other.name === check.name && other.app === check.app) === index,
	);
	let allowedMergeMethods = Object.keys(ALLOWS) as Method[];
	let requiredApprovals = 0;
	let resolvesThreads = false;
	for (const rule of rules) {
		if (rule.type !== "pull_request") continue;
		const parameters = object(rule.parameters ?? {});
		resolvesThreads ||= parameters.required_review_thread_resolution === true;
		const count = parameters.required_approving_review_count ?? 0;
		if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0)
			throw new Error("invalid required_approving_review_count");
		requiredApprovals = Math.max(requiredApprovals, count);
		const methods = parameters.allowed_merge_methods;
		if (methods != null) {
			if (!Array.isArray(methods)) throw new Error("invalid allowed_merge_methods");
			allowedMergeMethods = allowedMergeMethods.filter((method) => methods.includes(method));
		}
	}
	return {
		checks: uniqueChecks,
		resolvesThreads,
		mergeQueue: rules.some((rule) => rule.type === "merge_queue"),
		landApps: uniqueChecks.filter(({ name }) => name === LAND_CHECK).map(({ app }) => app),
		allowedMergeMethods,
		requiredApprovals,
		workflows: await requiredWorkflows(github, rules),
		rules,
		// Unknown counts as on, so a reader that needs the settings reads them rather than assume none, unless GitHub
		// says the branch is unprotected.
		classic: typeof protection.enabled === "boolean" ? protection.enabled : found.protected !== false,
	};
}

/** A login, a committer name without spaces, or `-` for a deleted account. */
export function actor(value: unknown): string {
	if (value === null || value === undefined) return "-";
	const record = object(value);
	return typeof record.login === "string"
		? record.login
		: typeof record.name === "string"
			? record.name.replace(/\s/g, "_")
			: "-";
}

/** The error for a GitHub value of the wrong shape, naming it by `context` when the caller says what it read. */
function invalid(expected: string, value: unknown, context: string | undefined): Error {
	const found =
		value === null ? "null" : value === "" ? "an empty string" : Array.isArray(value) ? "array" : typeof value;
	return new Error(
		`invalid GitHub response${context === undefined ? "" : ` for ${context}`}: expected ${expected}, got ${found}`,
	);
}

/** `value` as a JSON object, or a thrown invalid-response error naming `context`, the operation or field read. */
export function object(value: unknown, context?: string): ObjectValue {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid("an object", value, context);
	return value as ObjectValue;
}

/** `value` as an array of JSON objects, or a thrown invalid-response error naming `context`. */
export function array(value: unknown, context?: string): ObjectValue[] {
	if (!Array.isArray(value)) throw invalid("an array", value, context);
	return value.map((row, index) => object(row, `${context ?? "array"}[${index}]`));
}

/** `value` as a nonempty string, or a thrown invalid-response error naming `context`. */
export function string(value: unknown, context?: string): string {
	if (typeof value !== "string" || !value) throw invalid("a nonempty string", value, context);
	return value;
}

/** The URL a response's `Link` header gives for `relation`, such as the next page. */
export function link(response: Response, relation: string): string | undefined {
	return response.headers
		.get("link")
		?.split(",")
		.map((entry) => /<([^>]+)>;\s*rel="([^"]+)"/.exec(entry.trim()))
		.find((match) => match?.[2] === relation)?.[1];
}

/** A GraphQL document's operation as errors name it: its own name, else its first field. */
function operationName(query: string): string {
	const named = /^\s*(query|mutation)\s+(\w+)/.exec(query);
	if (named) return `${named[1]} ${named[2]}`;
	const field = /^\s*(query|mutation)?[^{]*\{\s*(\w+)/.exec(query);
	return field ? `${field[1] ?? "query"} ${field[2]}` : "operation";
}

/** GitHub's reason in an error body, such as why it refused to create a pull request. */
function explanation(body: string): string | undefined {
	try {
		const parsed = object(JSON.parse(body));
		const errors = Array.isArray(parsed.errors) ? (parsed.errors as unknown[]) : [];
		const parts = [parsed.message, ...errors.map((error) => (error as ObjectValue | null)?.message)];
		return parts.filter((part): part is string => typeof part === "string" && part !== "").join(": ") || undefined;
	} catch {
		return undefined;
	}
}

/** Bun reports the socket code directly, Node on the fetch error's cause. A reset or generic timeout
 * can also happen after sending, so only undo the checkpoint on a definite failure to connect. */
function beforeConnect(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const failure = "code" in error ? error : error.cause;
	return (
		failure instanceof Error &&
		"code" in failure &&
		["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"].includes(
			String(failure.code),
		)
	);
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function seconds(value: string | null): number | undefined {
	if (value === null || !/^\d+(?:\.\d+)?$/.test(value)) return undefined;
	const result = Number(value) * 1000;
	return Number.isFinite(result) ? result : undefined;
}
