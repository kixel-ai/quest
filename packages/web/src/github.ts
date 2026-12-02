import type { Cache } from "./cache";
import * as spend from "./spend";

export const GITHUB = "https://github.com";
const API = "https://api.github.com";

const headers = {
	Accept: "application/vnd.github+json",
	"User-Agent": "kixel.quest",
	"X-GitHub-Api-Version": "2022-11-28",
};

/** The App as GitHub returns it from a manifest conversion. */
export interface CreatedApp {
	id: number;
	owner: { login: string; type: string };
	client_id: string;
	client_secret: string;
	webhook_secret: string;
	pem: string;
}

/** A user access token grant, with absolute expiries in milliseconds; null never expires. */
export interface Grant {
	accessToken: string;
	accessExpiresAt: number | null;
	refreshToken: string | null;
	refreshExpiresAt: number | null;
}

/** A GitHub account. */
export interface User {
	id: number;
	login: string;
}

/** GitHub answered a REST call with an error status. */
export class GitHubError extends Error {
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
	}

	/** Whether GitHub refused for a rate limit, primary or secondary, which a later retry outlasts. */
	get limited(): boolean {
		return this.status === 429 || (this.status === 403 && /rate limit/i.test(this.message));
	}
}

/** A GraphQL response that carried errors, or no data, with each error's `type` when GitHub gave one. */
export class GitHubGraphQLError extends Error {
	constructor(readonly errors: { message: string; type?: string }[]) {
		super(`GitHub GraphQL: ${errors.length > 0 ? errors.map((e) => e.message).join("; ") : "no data"}`);
	}
}

/** The refresh token was rejected: the person revoked the App, or another request already rotated it. */
export class BadRefreshToken extends Error {}

/** GitHub rejected an OAuth callback's code: made up, already used, or expired. */
export class BadCode extends Error {}

/** The App's OAuth credentials. */
export interface Client {
	clientId: string;
	clientSecret: string;
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
	const res = await fetch(`${API}${path}`, { ...init, headers: { ...headers, ...init.headers } });
	if (!res.ok) {
		throw new GitHubError(`GitHub ${init.method ?? "GET"} ${path}: ${res.status} ${await res.text()}`, res.status);
	}
	return res.status === 204 ? (undefined as T) : res.json<T>();
}

/** The events the whole plan needs the App to receive. */
export const EVENTS = [
	// Changes to the checks a base requires; both need administration read.
	"branch_protection_rule",
	"repository_ruleset",
	"check_run",
	"check_suite",
	// Comments `quest wait` reports, which the index's watch must hear of.
	"commit_comment",
	"issue_comment",
	"pull_request",
	"pull_request_review",
	"pull_request_review_comment",
	"push",
	"delete",
	// A repository going private, which hides it from signed-out pages at once. An App created before this event was
	// added subscribes to it once in its settings; until a sweep sees it has, no repository shows as public.
	"repository",
	"status",
	"workflow_job",
	// Scheduled attempts are read from this delivery. Existing Apps need this subscription enabled in their settings.
	"workflow_run",
];

/** The permissions and events the whole plan needs, so the App is approved once. */
export function manifest(origin: string) {
	return {
		name: "Kixel Quest",
		url: origin,
		hook_attributes: { url: `${origin}/github/webhook` },
		redirect_url: `${origin}/setup/callback`,
		callback_urls: [`${origin}/sign-in/callback`],
		public: false,
		request_oauth_on_install: false,
		default_permissions: {
			// Re-running CI and reading its runs.
			actions: "write",
			// Just-in-time runners for a repository, and its rulesets.
			administration: "write",
			// The queue's own check run.
			checks: "write",
			// Quest edits, staging branches, and fast-forwarding the base.
			contents: "write",
			// GitHub sends issue_comment, which carries comments on PRs too, only with this.
			issues: "read",
			// Which allowed organization's members a person is, which gates signing in and every read.
			members: "read",
			metadata: "read",
			// Comments, readying, and closing landed PRs.
			pull_requests: "write",
			statuses: "read",
			// Landing commits that touch .github/workflows.
			workflows: "write",
			organization_self_hosted_runners: "write",
		},
		default_events: EVENTS,
	};
}

/** Trades the code GitHub sends back from the manifest form for the new App's credentials. */
export function convertManifest(code: string): Promise<CreatedApp> {
	return call(`/app-manifests/${encodeURIComponent(code)}/conversions`, { method: "POST" });
}

interface TokenResponse {
	access_token?: string;
	expires_in?: number;
	refresh_token?: string;
	refresh_token_expires_in?: number;
	error?: string;
	error_description?: string;
}

async function token(params: Record<string, string>, now: number): Promise<Grant> {
	const res = await fetch(`${GITHUB}/login/oauth/access_token`, {
		method: "POST",
		headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": headers["User-Agent"] },
		body: JSON.stringify(params),
	});
	if (!res.ok) throw new Error(`GitHub token endpoint: ${res.status} ${await res.text()}`);
	const body = await res.json<TokenResponse>();
	if (body.error === "bad_refresh_token") throw new BadRefreshToken(body.error_description);
	if (body.error === "bad_verification_code") throw new BadCode(body.error_description);
	if (body.error || !body.access_token)
		throw new Error(`GitHub token endpoint: ${body.error} ${body.error_description}`);
	return {
		accessToken: body.access_token,
		accessExpiresAt: body.expires_in ? now + body.expires_in * 1000 : null,
		refreshToken: body.refresh_token ?? null,
		refreshExpiresAt: body.refresh_token_expires_in ? now + body.refresh_token_expires_in * 1000 : null,
	};
}

/** Trades an OAuth callback's code for the person's token. */
export function exchangeCode(
	client: Client,
	code: string,
	verifier: string,
	redirectUri: string,
	now: number,
): Promise<Grant> {
	return token(
		{
			client_id: client.clientId,
			client_secret: client.clientSecret,
			code,
			code_verifier: verifier,
			redirect_uri: redirectUri,
		},
		now,
	);
}

/** Trades a refresh token for a new grant; GitHub rotates the refresh token. */
export function refresh(client: Client, refreshToken: string, now: number): Promise<Grant> {
	return token(
		{
			client_id: client.clientId,
			client_secret: client.clientSecret,
			grant_type: "refresh_token",
			refresh_token: refreshToken,
		},
		now,
	);
}

/** The account a token acts as. */
export function viewer(accessToken: string): Promise<User> {
	return call("/user", { headers: { Authorization: `Bearer ${accessToken}` } });
}

/** Looks up an account by login, as the person holding the token. */
export function userByLogin(accessToken: string, login: string): Promise<User> {
	return call(`/users/${encodeURIComponent(login)}`, { headers: { Authorization: `Bearer ${accessToken}` } });
}

/** Revokes one access token GitHub issued the person, leaving any other they hold, as a newer sign-in's. */
export async function revokeToken(client: Client, accessToken: string): Promise<void> {
	await call(`/applications/${client.clientId}/token`, {
		method: "DELETE",
		headers: { Authorization: `Basic ${btoa(`${client.clientId}:${client.clientSecret}`)}` },
		body: JSON.stringify({ access_token: accessToken }),
	});
}

/** Revokes the person's whole authorization of the App: every access and refresh token it issued them. */
export async function revokeGrant(client: Client, accessToken: string): Promise<void> {
	try {
		await call(`/applications/${client.clientId}/grant`, {
			method: "DELETE",
			headers: { Authorization: `Basic ${btoa(`${client.clientId}:${client.clientSecret}`)}` },
			body: JSON.stringify({ access_token: accessToken }),
		});
	} catch (err) {
		// GitHub refuses to revoke through a token that is no longer valid; confirm it is dead rather than assume.
		if (!(err instanceof GitHubError) || err.status >= 500) throw err;
		try {
			await viewer(accessToken);
		} catch (e) {
			if (e instanceof GitHubError && e.status === 401) return;
			throw e;
		}
		throw err;
	}
}

/** A repository as an installation lists it. */
export interface RepositoryInfo {
	id: number;
	name: string;
	owner: { login: string };
	default_branch: string;
	private: boolean;
}

/** A REST client acting as the App or one of its installations, with the bearer token it sends. */
export class Api {
	/** `installation` is the installation whose token this is, whose limit each request spends; null for any other. */
	constructor(
		readonly token: string,
		readonly installation: number | null = null,
	) {}

	/** This installation's client, revalidating its GETs by ETag against the answers `cache` keeps. */
	cached(cache: Cache, mode?: "index"): Cached {
		if (this.installation === null) throw new Error("only an installation's client keeps answers");
		return new Cached(this.token, this.installation, cache, mode);
	}

	/** `fetch`, charging a request on an installation's token to the caller in scope. */
	readonly fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => this.transport(input, init);

	/** What `fetch` sends through. */
	protected transport(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
		return this.installation === null ? fetch(input, init) : spend.send(this.installation, input, init);
	}

	/** A request on `path` with the token, failing on an error status. */
	protected async request(path: string, init: RequestInit = {}): Promise<Response> {
		const res = await this.fetch(path.startsWith("https://") ? path : `${API}${path}`, {
			...init,
			headers: { ...headers, Authorization: `Bearer ${this.token}`, ...init.headers },
		});
		// A redirect is an answer only when the caller follows it by hand.
		if (!res.ok && !(init.redirect === "manual" && res.status === 302)) {
			throw new GitHubError(`GitHub ${init.method ?? "GET"} ${path}: ${res.status} ${await res.text()}`, res.status);
		}
		return res;
	}

	async get<T>(path: string): Promise<T> {
		return (await this.request(path)).json<T>();
	}

	async post<T>(path: string, body?: unknown): Promise<T> {
		return (await this.send("POST", path, body)).json<T>();
	}

	/**
	 * Sends `body` as JSON, answering with the response when its status is a success or one of `allow`; a rate limit
	 * throws even when its status is allowed, since it refuses nothing for good.
	 */
	async send(method: string, path: string, body?: unknown, allow: number[] = []): Promise<Response> {
		const res = await this.fetch(`${API}${path}`, {
			method,
			headers: { ...headers, Authorization: `Bearer ${this.token}` },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
		if (res.ok) return res;
		const err = new GitHubError(`GitHub ${method} ${path}: ${res.status} ${await res.clone().text()}`, res.status);
		if (!allow.includes(res.status) || err.limited) throw err;
		return res;
	}

	/** A GraphQL query's data; any error in the response fails it. */
	async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
		const body = await (await this.send("POST", "/graphql", { query, variables })).json<{
			data?: T;
			errors?: { message: string; type?: string }[];
		}>();
		if (body.errors?.length || !body.data) throw new GitHubGraphQLError(body.errors ?? []);
		return body.data;
	}

	/** Every page of a list, following `Link: next`, and each page's ETag. `field` names the array in an object response. */
	async all<T>(path: string, field?: string): Promise<{ items: T[]; etags: Record<string, string> }> {
		const items: T[] = [];
		const etags: Record<string, string> = {};
		for (let url: string | null = path; url !== null; ) {
			const res: Response = await this.request(url);
			const body = await res.json<T[] | Record<string, T[]>>();
			const page = field === undefined ? body : (body as Record<string, T[]>)[field];
			if (!Array.isArray(page)) throw new Error(`GitHub GET ${url}: expected a list`);
			items.push(...page);
			etags[url] = res.headers.get("ETag") ?? "";
			url = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get("Link") ?? "")?.[1] ?? null;
		}
		return { items, etags };
	}

	/**
	 * The response GitHub's download `path` redirects to, whatever its status. The redirect is followed by hand, without
	 * the token: it points at a signed storage URL that needs none, and the token must not leave GitHub.
	 */
	async download(path: string): Promise<Response> {
		const res = await this.request(path, { redirect: "manual" });
		const location = res.headers.get("Location");
		await res.body?.cancel();
		if (res.status !== 302 || location === null || !location.startsWith("https://")) {
			throw new GitHubError(`GitHub GET ${path}: ${res.status} without a storage redirect`, res.status);
		}
		return fetch(location, { headers: { "User-Agent": headers["User-Agent"] } });
	}
}

/**
 * An installation's client whose GETs revalidate by ETag against the answers a Durable Object keeps, so reading what
 * has not changed costs none of the limit, and the answer's ETag tells whether it changed since a reader last saw it.
 */
export class Cached extends Api {
	declare readonly installation: number;

	constructor(
		token: string,
		installation: number,
		readonly cache: Cache,
		readonly mode?: "index",
	) {
		super(token, installation);
	}

	protected override transport(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
		return this.cache.fetch(this.installation, input, init, this.mode);
	}

	/** Like `all`, but null when every page's ETag is one of `etags`, the pages as last read, in order. */
	async changed<T>(
		path: string,
		etags: Record<string, string>,
		field?: string,
	): Promise<{ items: T[]; etags: Record<string, string> } | null> {
		const listed = await this.all<T>(path, field);
		const pages = Object.entries(listed.etags);
		const same =
			pages.length === Object.keys(etags).length && pages.every(([url, etag]) => etag !== "" && etags[url] === etag);
		return same ? null : listed;
	}

	/** A single resource and its ETag, or null when its ETag is still `etag`. */
	async conditional<T>(path: string, etag: string | null): Promise<{ body: T; etag: string | null } | null> {
		const res = await this.request(path);
		const now = res.headers.get("ETag");
		if (etag !== null && now === etag) return null;
		return { body: await res.json<T>(), etag: now };
	}
}
