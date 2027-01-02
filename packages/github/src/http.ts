// The GitHub client: authenticated REST and GraphQL requests with paging, retries, rate limits, and a deadline.
// It reads no files, environment, or processes; the caller supplies `fetch`, the token, and the clock.

import { createHash } from "node:crypto";
import type { Repository } from "@kixel-ai/quest-core/forge";
import type { HoldEnds } from "@kixel-ai/quest-core/hold";
import { clockOffset } from "@kixel-ai/quest-protocol/clock";
import { requestSignal } from "@kixel-ai/quest-protocol/request";
import { Unreadable } from "./artifact";
import { ETags, GITHUB_JSON, type Isolation, RENAME_TTL, type ResponseCache } from "./etag-cache";
import type { ViewerAccess } from "./permission";
import { API, array, explanation, link, message, type ObjectValue, object, repositoryPath, string } from "./response";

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
	 * That person's repository access, or null when it cannot be determined. Give it with `viewer`; without either,
	 * the reading token is the person's and answers for itself.
	 */
	viewerAccess?: (repository: Repository) => Promise<ViewerAccess | null>;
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
		viewerAccess: deps.viewerAccess,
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
		/** Only for pure NOT_FOUND replies. A nullable batch must still verify each path and every requested field. */
		readonly notFound?: { data: unknown; paths: unknown[] },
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

/** A refusal returned under an allowed status that the caller could not handle. */
export function responseRefusal(response: Response, path: string, reason: string | undefined): Error {
	return new Error(refusal(response.status, new URL(path, API).pathname, reason, sources.get(response)));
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
export type Repeat = boolean | ((started: number) => Promise<Response | undefined>);

/** How {@link GitHub.request} sends a request and which refusals it returns rather than throws. */
export interface RequestOptions {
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

	private readonly etags: ETags;
	#viewer: Promise<string> | undefined;
	/** How far GitHub's clock runs ahead of this host's, as its last answer said. */
	#clockOffset = 0;

	constructor(
		readonly deps: GitHubReadDependencies,
		protected readonly deadline = Infinity,
	) {
		this.etags = new ETags(deps);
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

	protected async send(
		path: string,
		options: RequestOptions = {},
		plan?: (url: URL, started: number) => Promise<Repeat>,
	): Promise<Response> {
		this.deps.signal?.throwIfAborted();
		// Follow only same-origin pagination links; never send a token to another host.
		const url = new URL(path, API);
		if (url.origin !== API || url.username || url.password) throw new Error("invalid GitHub pagination URL");
		const started = this.serverNow();

		const accept = options.accept ?? GITHUB_JSON;
		const get = options.body === undefined && options.method === undefined;
		const digest = options.read === "digest";

		const repeat = options.repeat ?? (plan ? await plan(url, started) : get);
		const lookUp = this.etags.request(url, accept, get, digest, options.ttl);
		let token = options.token ?? (await this.currentToken());
		const sourceOf = () => {
			const { credentialSource } = this.deps;
			return typeof credentialSource === "function" ? credentialSource(token) : credentialSource;
		};
		const ownerOf = (token: string) => this.deps.cacheIdentity?.(token) ?? token;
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

			if (kept.fresh) return kept.fresh;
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
						...(kept.etag !== undefined ? { "If-None-Match": kept.etag } : {}),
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

				if (response.status === 304) return kept.refresh(response);
				// A rate limit is waited out even when the caller allows its status, such as a 403 refusal.
				if (
					response.ok ||
					(options.allow?.includes(response.status) && !limited(response, "text" in read ? read.text : ""))
				) {
					const { status, statusText, headers } = response;
					if ("text" in read) {
						await kept.store(response, read.text);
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
					errors.length && errors.every((error) => error.type === "NOT_FOUND")
						? { data: body.data, paths: errors.map((error) => error.path) }
						: undefined,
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

/** Whether a GraphQL error reports a primary, secondary, or installation rate limit. */
function isGraphQLRateLimit(error: ObjectValue): boolean {
	return error.type === "RATE_LIMITED" || error.type === "RATE_LIMIT" || error.code === "graphql_rate_limit";
}

/** A GraphQL document's operation as errors name it: its own name, else its first field. */
function operationName(query: string): string {
	const named = /^\s*(query|mutation)\s+(\w+)/.exec(query);
	if (named) return `${named[1]} ${named[2]}`;
	const field = /^\s*(query|mutation)?[^{]*\{\s*(\w+)/.exec(query);
	return field ? `${field[1] ?? "query"} ${field[2]}` : "operation";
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

function seconds(value: string | null): number | undefined {
	if (value === null || !/^\d+(?:\.\d+)?$/.test(value)) return undefined;
	const result = Number(value) * 1000;
	return Number.isFinite(result) ? result : undefined;
}
