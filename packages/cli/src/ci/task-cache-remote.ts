// The remote task-result cache: batch lookups after local disk misses, pass downloads, and publication
// by protected GitHub Actions OIDC runs (Kixel Quest) or host write tokens (a loopback or tailnet server).
import { join } from "node:path";
import { OIDC_AUDIENCE } from "@kixel-ai/quest-protocol/oidc";
import {
	parseTaskLookup,
	parseTaskLookupAnswer,
	parseTaskPass,
	parseTaskUpload,
	TASK_ANONYMOUS_LOOKUP_LIMIT,
	TASK_LOOKUP_LIMIT,
	TASK_STORAGE,
	TASK_UPLOAD_LIMIT,
	type TaskHit,
	type TaskLookup,
	type TaskResult,
	type TaskScope,
	type TaskUnit,
	type TaskVisibility,
	taskCacheTrusted,
	taskNamesFit,
	taskObjectPath,
} from "@kixel-ai/quest-protocol/task-cache";
import { originRepository } from "../pr/github";
import { git } from "../sys/git";
import { configDirectory, isObject, readPrivateJson } from "../sys/user-config";

const ORIGIN = "https://kixel.quest";
const RESPONSE_TIMEOUT = 30_000;
// A lookup returns at most one signed S3 URL per unit. Pass bodies have the same bound as uploads.
const CONTROL_LIMIT = TASK_LOOKUP_LIMIT * 4096;
const DOWNLOADS = 6;

const READ_TOKEN = "QUEST_TASK_CACHE_TOKEN";
const PRIMARY_URL = "QUEST_TASK_CACHE_URL";
const FALLBACK_URL = "QUEST_TASK_CACHE_FALLBACK_URL";
const HOST_READ_TOKEN = "QUEST_TASK_CACHE_URL_TOKEN";
const HOST_WRITE_TOKEN = "QUEST_TASK_CACHE_URL_WRITE_TOKEN";
const OIDC_URL = "ACTIONS_ID_TOKEN_REQUEST_URL";
const OIDC_SECRET = "ACTIONS_ID_TOKEN_REQUEST_TOKEN";

/** Remove every `QUEST_TASK_CACHE_*` and Actions OIDC request variable, so no task can read or mint a cache credential. */
export function taskCacheEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const child = { ...env };
	for (const name of Object.keys(child)) {
		const key = process.platform === "win32" ? name.toUpperCase() : name;
		if (key.startsWith("QUEST_TASK_CACHE_") || key === OIDC_URL || key === OIDC_SECRET) delete child[name];
	}
	return child;
}

/** Whether `url` names this host by address. `localhost` does not count, since a resolver decides where it leads. */
const loopback = (url: URL): boolean => url.hostname === "127.0.0.1" || url.hostname === "[::1]";

/**
 * Whether a cache endpoint may speak plain HTTP: loopback (`127.0.0.1`, `[::1]`), or a Tailscale address
 * (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`) whose traffic WireGuard already encrypts.
 */
export function taskCacheHttpAllowed(url: URL): boolean {
	const host = url.hostname;
	if (loopback(url) || host.startsWith("[fd7a:115c:a1e0:")) return true;
	// URL parsing canonicalizes IPv4 hosts, so a dotted quad here is the address itself.
	const second = /^100\.(\d+)\.\d+\.\d+$/.exec(host)?.[1];
	return second !== undefined && Number(second) >= 64 && Number(second) <= 127;
}

/** Where a host keeps its cache server URL, fallback, and tokens when the environment names none. */
function taskCachePath(env: NodeJS.ProcessEnv): string {
	return join(configDirectory(env), "task-cache.json");
}

/** A host cache setting, named in errors by where it came from: its variable or its file field. */
interface Setting {
	name: string;
	value: string;
}

/** A host's cache server settings, from the environment or `task-cache.json`, never a mix of both. */
interface HostSettings {
	url: Setting | null;
	fallback: Setting | null;
	read: Setting | null;
	write: Setting | null;
}

const FILE_FIELDS = { url: "url", fallback: "fallback_url", read: "read_token", write: "write_token" } as const;

/**
 * Any non-blank `QUEST_TASK_CACHE_URL`, `_FALLBACK_URL`, `_URL_TOKEN`, or `_URL_WRITE_TOKEN` variable makes the environment the only source, so an explicit server or a
 * read-only setup never picks up a token from `task-cache.json`; else the file, reread on every run so a host rotates
 * tokens by replacing it.
 */
function hostSettings(env: NodeJS.ProcessEnv): HostSettings {
	const variable = (name: string): Setting | null => {
		const value = env[name]?.trim() ?? "";
		return value === "" ? null : { name, value };
	};
	const named: HostSettings = {
		url: variable(PRIMARY_URL),
		fallback: variable(FALLBACK_URL),
		read: variable(HOST_READ_TOKEN),
		write: variable(HOST_WRITE_TOKEN),
	};
	if (Object.values(named).some((setting) => setting !== null)) return named;
	const path = taskCachePath(env);
	const file = readPrivateJson(path);
	if (file === undefined) return named;
	const fields: readonly string[] = Object.values(FILE_FIELDS);
	const shape = `${path} must hold {"url": "...", "fallback_url": "...", "read_token": "...", "write_token": "..."} with only url required`;
	if (!isObject(file) || Object.keys(file).some((key) => !fields.includes(key))) throw new Error(shape);
	const field = (key: keyof HostSettings): Setting | null => {
		const value = file[FILE_FIELDS[key]];
		if (value === undefined) return null;
		const name = `${path}: ${FILE_FIELDS[key]}`;
		if (typeof value !== "string" || value.trim() === "") throw new Error(`${name} must be a non-empty string`);
		return { name, value: value.trim() };
	};
	const settings = { url: field("url"), fallback: field("fallback"), read: field("read"), write: field("write") };
	if (settings.url === null) throw new Error(shape);
	for (const token of [settings.read, settings.write]) if (token !== null) bearerToken(token.name, token.value);
	return settings;
}

/** A cache server: `${base}/tasks/lookup` and `${base}/tasks/upload`, named in errors by `label`. */
interface Endpoint {
	base: string;
	url: URL;
	label: string;
}

function endpoint({ name, value }: Setting, role: "primary" | "fallback"): Endpoint {
	if (!URL.canParse(value)) throw new Error(`${name} is not a URL`);
	const url = new URL(value);
	if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "")
		throw new Error(`${name} must not carry credentials, a query, or a fragment`);
	const base = `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
	if (role === "fallback") {
		// HTTPS proves the name, so only it may reach `localhost`.
		const local = loopback(url) || (url.protocol === "https:" && url.hostname === "localhost");
		if (base !== ORIGIN && !(local && (url.protocol === "http:" || url.protocol === "https:")))
			throw new Error(
				`${name} must be ${ORIGIN} or a loopback HTTP(S) URL, with HTTP to 127.0.0.1 or [::1]. Non-loopback quest cache serve requires authentication.`,
			);
	} else if (url.protocol !== "https:" && !(url.protocol === "http:" && taskCacheHttpAllowed(url)))
		throw new Error(`${name} must use HTTPS, or HTTP to a loopback or Tailscale address`);
	return { base, url, label: base === ORIGIN ? "Kixel Quest task cache" : `task cache at ${base}` };
}

interface RemoteIO {
	env: NodeJS.ProcessEnv;
	now(): number;
	stderr(text: string): void;
	fetch?: typeof globalThis.fetch;
}

interface ActionsToken {
	value: string;
	expires: number;
	repository: string;
	visibility: TaskVisibility;
	sha: string;
	protected: boolean;
}

function actionsToken(value: string): ActionsToken {
	const [, payload] = value.split(".");
	const claims = JSON.parse(Buffer.from(payload ?? "", "base64url").toString()) as Record<string, unknown>;
	const { repository, repository_visibility, sha, exp, ref, ref_protected, event_name } = claims;
	if (
		typeof repository !== "string" ||
		!["public", "private", "internal"].includes(String(repository_visibility)) ||
		typeof sha !== "string" ||
		typeof exp !== "number"
	)
		throw new Error("the Actions OIDC token lacks task cache claims");
	return {
		value,
		repository: repository.toLowerCase(),
		visibility: repository_visibility === "public" ? "public" : "private",
		sha,
		expires: exp * 1000,
		protected: taskCacheTrusted({
			ref: String(ref),
			protected: ref_protected === "true",
			event: String(event_name),
		}),
	};
}

type Operation = "OIDC request" | "lookup" | "download" | "upload";
type Send = (label: string, operation: Operation, url: string | URL, init: RequestInit) => Promise<Response>;

/**
 * A cache endpoint that did not answer (transport error, timeout, or HTTP 429 or 5xx): the run warns, stops asking it, and
 * misses (or falls back) instead of failing. Auth, configuration, and storage-URL errors stay plain `Error`s.
 */
class Unavailable extends Error {}

const HINT = "; use --no-remote-cache to run with disk only";

function unreachable(label: string, operation: Operation): Error {
	const message = `${label} ${operation} did not complete`;
	// GitHub's OIDC endpoint is not a cache endpoint, so its failures stay loud.
	return operation === "OIDC request" ? new Error(message + HINT) : new Unavailable(message);
}

async function receive(label: string, operation: Operation, response: Response, limit: number): Promise<string | null> {
	const reader = response.body?.getReader();
	if (reader === undefined) return "";
	const bytes: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return Buffer.concat(bytes, size).toString("utf8");
			size += value.byteLength;
			if (size > limit) {
				await reader.cancel().catch(() => {});
				return null;
			}
			bytes.push(value);
		}
	} catch {
		throw unreachable(label, operation);
	} finally {
		reader.releaseLock();
	}
}

/** A run's OIDC token source, refreshed once for concurrent uploads that outlive the original token. */
async function actions(io: RemoteIO, send: Send): Promise<(() => Promise<ActionsToken>) | null> {
	const url = io.env[OIDC_URL];
	const request = io.env[OIDC_SECRET];
	if (!url && !request) return null;
	if (!url || !request) throw new Error(`the task cache needs both ${OIDC_URL} and ${OIDC_SECRET}`);
	const endpoint = new URL(url);
	if (endpoint.protocol !== "https:") throw new Error("the Actions OIDC request URL must use HTTPS");
	endpoint.searchParams.set("audience", OIDC_AUDIENCE);
	const ask = async () => {
		const label = "Kixel Quest task cache";
		const response = await send(label, "OIDC request", endpoint, {
			headers: { Authorization: `Bearer ${request}` },
		});
		const text = await receive(label, "OIDC request", response, CONTROL_LIMIT);
		if (!response.ok) throw new Error(`GitHub answered HTTP ${response.status} to the task cache OIDC request`);
		const { value } = JSON.parse(text ?? "{}") as { value?: unknown };
		if (typeof value !== "string") throw new Error("GitHub's OIDC answer holds no token");
		// Kixel Quest verifies the signature; the CLI reads the claims to check repository, visibility, and head SHA.
		return actionsToken(value);
	};
	let token = await ask();
	let refreshing: Promise<ActionsToken> | undefined;
	return async () => {
		if (token.expires - io.now() > 60_000) return token;
		refreshing ??= ask()
			.then((next) => {
				token = next;
				return next;
			})
			.finally(() => {
				refreshing = undefined;
			});
		return refreshing;
	};
}

type Credential = {
	bearer(): Promise<string>;
	visibility: TaskVisibility;
} & ({ kind: "org" } | { kind: "oidc"; write: boolean } | { kind: "host"; write: boolean });

/** The base64url token a host reads from its file or a client from its environment. */
export function bearerToken(name: string, value: string): string {
	if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error(`${name} must be a base64url bearer token`);
	return value;
}

/**
 * The host token for a `QUEST_TASK_CACHE_URL` server: its write token, unless the run is read-only, else its read
 * token (or, lacking one, the write token for lookups only).
 */
function hostCredential(
	{ read, write }: HostSettings,
	visibility: TaskVisibility,
	readOnly: boolean,
): Credential | "anonymous" | null {
	const chosen = !readOnly && write ? write : (read ?? write);
	if (chosen === null) return visibility === "public" ? "anonymous" : null;
	const token = bearerToken(chosen.name, chosen.value);
	return { bearer: async () => token, visibility, kind: "host", write: !readOnly && chosen === write };
}

/** Kixel Quest's credential: Actions OIDC when its claims fit this checkout, else an org read token. */
async function kixelCredential(
	top: string,
	repository: string,
	visibility: TaskVisibility,
	io: RemoteIO,
	send: Send,
	readOnly: boolean,
): Promise<Credential | "anonymous" | null> {
	const get = await actions(io, send);
	if (get !== null) {
		const first = await get();
		if (first.repository === repository) {
			if (first.visibility !== visibility) {
				io.stderr(
					`quest: skipping the Kixel Quest task cache, since Actions OIDC reports ${first.visibility} visibility while quest.toml sets task_cache = ${JSON.stringify(visibility)}\n`,
				);
				return null;
			}
			if (first.protected || visibility === "public") {
				const write = !readOnly && first.protected && first.sha === git(top, ["rev-parse", "HEAD"]);
				return { bearer: async () => (await get()).value, visibility, kind: "oidc", write };
			}
		}
	}
	const token = io.env[READ_TOKEN];
	if (token) {
		bearerToken(READ_TOKEN, token);
		return { bearer: async () => token, visibility, kind: "org" };
	}
	return visibility === "public" ? "anonymous" : null;
}

/** The remote pass lookup and, for a writer, publication. */
interface RemoteTaskCache {
	lookup(units: TaskUnit[]): Promise<(TaskResult | null)[]>;
	upload: ((unit: TaskUnit, result: TaskResult) => Promise<void>) | undefined;
}

const discard = (response: Response) => response.body?.cancel().catch(() => {});

function refused(label: string, operation: string, status: number): Error {
	const message = `${label} ${operation} failed (HTTP ${status})`;
	return status === 429 || status >= 500 ? new Unavailable(message) : new Error(message + HINT);
}

/**
 * Fetch a presigned storage object without credentials, or a self-hosted pass with its server's bearer token. After URL
 * normalization a self-hosted pass must be under the server's /tasks/pass/, with no query or fragment and no escape a
 * reverse proxy could decode into another path, since other services may share its origin.
 */
async function download(
	send: Send,
	server: Endpoint,
	auth: Credential | null,
	hit: TaskHit,
	key: TaskScope & TaskUnit,
	visibility: TaskVisibility,
): Promise<TaskResult | null> {
	const relative = hit.url.startsWith("/tasks/pass/");
	const url = new URL(relative ? server.base + hit.url : hit.url);
	const passes = `${server.base}/tasks/pass/`;
	const own = server.base !== ORIGIN && url.href.startsWith(passes) && !/[?#]|%2f|%5c/i.test(url.href);
	const storage = !relative && url.origin === TASK_STORAGE && url.pathname === taskObjectPath(visibility, key, key);
	if ((!own && !storage) || url.username !== "" || url.password !== "")
		throw new Error(`${server.label} returned a download URL outside its task storage`);
	const headers: Record<string, string> =
		own && auth !== null ? { Authorization: `Bearer ${await auth.bearer()}` } : {};
	const response = await send(server.label, "download", url, { headers });
	if (!response.ok) {
		await discard(response);
		if (response.status === 404) return null;
		throw refused(server.label, "download", response.status);
	}
	const text = await receive(server.label, "download", response, TASK_UPLOAD_LIMIT);
	if (text === null) return null;
	try {
		const result = parseTaskPass(JSON.parse(text), key);
		if (result.seconds !== hit.seconds) return null;
		return result;
	} catch {
		return null;
	}
}

/** One cache server's lookups and, for a writer, uploads; null when this run has no credential to read it with. */
async function server(
	top: string,
	at: Endpoint,
	primary: boolean,
	scope: TaskScope,
	visibility: TaskVisibility,
	io: RemoteIO,
	send: Send,
	readOnly: boolean,
	host: HostSettings,
): Promise<RemoteTaskCache | null> {
	// Kixel Quest's credentials go only to Kixel Quest, and host tokens only to `QUEST_TASK_CACHE_URL`'s server.
	const kixel = at.base === ORIGIN;
	const chosen = kixel
		? await kixelCredential(top, scope.repository, visibility, io, send, readOnly)
		: primary
			? hostCredential(host, visibility, readOnly)
			: visibility === "public"
				? "anonymous"
				: null;
	if (chosen === null) return null;
	const auth = chosen === "anonymous" ? null : chosen;
	const anonymousCaller =
		auth === null && kixel
			? !primary
				? "fallback"
				: io.env.GITHUB_ACTIONS === "true"
					? "gha-no-oidc"
					: "local"
			: undefined;
	const post = async (operation: "lookup" | "upload", body: string) =>
		send(at.label, operation, `${at.base}/tasks/${operation}`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				...(auth === null ? {} : { Authorization: `Bearer ${await auth.bearer()}` }),
				...(operation === "lookup" && anonymousCaller !== undefined ? { "X-Quest-Cache-Caller": anonymousCaller } : {}),
			},
			body,
		});

	// Whether Kixel Quest serves this repository, until a public lookup learns its owner is not allowlisted (e.g. a
	// fork): HTTP 404 JSON to an anonymous or org-token caller, 403 JSON to an Actions OIDC token. The run then misses
	// remotely and publishes nothing, rather than failing. Any other server's refusal fails the run. An unavailable
	// server is likewise skipped for the rest of the run, so later lookups and uploads do not each wait out a timeout.
	let served = true;
	const degrade = (error: unknown) => {
		if (!(error instanceof Unavailable)) throw error;
		if (served) io.stderr(`quest: skipping the ${at.label} for the rest of this run: ${error.message}\n`);
		served = false;
	};
	const lookup = async (units: TaskUnit[]): Promise<(TaskResult | null)[]> => {
		const all: (TaskResult | null)[] = [];
		try {
			await batches(units, all);
		} catch (error) {
			degrade(error);
		}
		return [...all, ...units.slice(all.length).map(() => null)];
	};
	const batches = async (units: TaskUnit[], all: (TaskResult | null)[]) => {
		const size = auth === null ? TASK_ANONYMOUS_LOOKUP_LIMIT : TASK_LOOKUP_LIMIT;
		for (let i = 0; i < units.length && served; i += size) {
			const batch = units.slice(i, i + size);
			const body: TaskLookup = parseTaskLookup({ ...scope, visibility, units: batch });
			const response = await post("lookup", JSON.stringify(body));
			const text = await receive(at.label, "lookup", response, CONTROL_LIMIT);
			if (!response.ok) {
				const json = response.headers.get("content-type")?.startsWith("application/json");
				const unallowed = auth?.kind === "oidc" ? 403 : 404;
				if (!kixel || visibility !== "public" || response.status !== unallowed || !json)
					throw refused(at.label, "lookup", response.status);
				io.stderr(`quest: skipping the Kixel Quest task cache, since it does not serve ${scope.repository}\n`);
				served = false;
				break;
			}
			const { results } = parseTaskLookupAnswer(JSON.parse(text ?? "null"), batch);
			for (let j = 0; j < results.length; j += DOWNLOADS) {
				const group = results.slice(j, j + DOWNLOADS);
				// Settle the whole group, so a refusal is never masked by a sibling's outage and its hits are kept.
				const settled = await Promise.allSettled(
					group.map(async (hit, index) => {
						if (hit === null) return null;
						const key = { ...scope, ...batch[j + index]! };
						return download(send, at, auth, hit, key, visibility);
					}),
				);
				const failures = settled.flatMap((outcome) => (outcome.status === "rejected" ? [outcome.reason] : []));
				const loud = failures.find((error) => !(error instanceof Unavailable));
				if (loud !== undefined) throw loud;
				all.push(...settled.map((outcome) => (outcome.status === "fulfilled" ? outcome.value : null)));
				if (failures.length > 0) throw failures[0];
			}
		}
	};

	const writer = (auth?.kind === "oidc" || auth?.kind === "host") && auth.write ? auth : undefined;
	const upload =
		writer === undefined
			? undefined
			: async (unit: TaskUnit, result: TaskResult) => {
					if (!served || !taskNamesFit(unit)) return;
					const payload = parseTaskUpload({
						...scope,
						visibility: writer.visibility,
						digest: unit.digest,
						result,
					});
					const body = JSON.stringify(payload);
					if (Buffer.byteLength(body) > TASK_UPLOAD_LIMIT) {
						const name = unit.crate === null ? unit.task : `${unit.task}/${unit.crate}`;
						io.stderr(`quest: ${name} is not uploaded, since its pass exceeds ${TASK_UPLOAD_LIMIT} bytes\n`);
						return;
					}
					let text: string | null;
					try {
						const response = await post("upload", body);
						text = await receive(at.label, "upload", response, CONTROL_LIMIT);
						if (!response.ok) throw refused(at.label, "upload", response.status);
					} catch (error) {
						return degrade(error);
					}
					const answer = JSON.parse(text ?? "null") as { stored?: unknown } | null;
					if (answer?.stored !== true) throw new Error(`${at.label} did not confirm storing the pass`);
				};
	return { lookup, upload };
}

/** The system the remote cache keys this host's passes by. */
export function taskSystem(
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): Pick<TaskScope, "os" | "arch"> {
	const os = platform === "win32" ? "windows" : platform === "linux" || platform === "darwin" ? platform : null;
	const cpu = arch === "x64" ? "x86_64" : arch === "arm64" ? "aarch64" : null;
	if (os === null || cpu === null)
		throw new Error(`the remote task cache supports x64 and arm64 Linux, macOS, and Windows, not ${arch} ${platform}`);
	return { os, arch: cpu };
}

/**
 * Set up the remote cache for a GitHub checkout opted in via `quest.toml`'s `[repo] task_cache`: `QUEST_TASK_CACHE_URL`
 * or `task-cache.json`'s `url` (Kixel Quest by default) for lookups and uploads, then its fallback, if set, for lookups
 * the first missed. A fallback hit is never copied back to the first server.
 */
export async function remoteTaskCache(
	top: string,
	visibility: TaskVisibility,
	io: RemoteIO,
	readOnly: boolean,
): Promise<RemoteTaskCache | null> {
	const origin = originRepository(top);
	if (origin === null) return null;
	const repository = `${origin.owner}/${origin.repo}`.toLowerCase();
	const scope: TaskScope = { repository, ...taskSystem() };
	const host = hostSettings(io.env);
	const first = endpoint(host.url ?? { name: PRIMARY_URL, value: ORIGIN }, "primary");
	const second = host.fallback === null ? null : endpoint(host.fallback, "fallback");
	if (second?.base === first.base)
		throw new Error(`${host.fallback!.name} names the same server as ${host.url?.name ?? PRIMARY_URL}`);
	const send: Send = async (label, operation, url, init) => {
		let response: Response;
		try {
			response = await (io.fetch ?? fetch)(url, {
				...init,
				redirect: "manual",
				signal: AbortSignal.timeout(RESPONSE_TIMEOUT),
			});
		} catch {
			// A transport error can include the signed storage URL.
			throw unreachable(label, operation);
		}
		// A redirect is a misconfigured URL rather than an outage, so it fails the run.
		if (response.status >= 300 && response.status < 400) {
			await discard(response);
			throw new Error(`${label} ${operation} answered a redirect (HTTP ${response.status})${HINT}`);
		}
		return response;
	};
	const main = await server(top, first, true, scope, visibility, io, send, readOnly, host);
	const fallback = second === null ? null : await server(top, second, false, scope, visibility, io, send, true, host);
	if (second !== null && fallback === null)
		io.stderr(`quest: skipping the fallback ${second.label}, since this run has no credential to read it with\n`);
	if (main === null && fallback === null) return null;
	const lookup = async (units: TaskUnit[]): Promise<(TaskResult | null)[]> => {
		const hits = main === null ? units.map(() => null) : await main.lookup(units);
		if (fallback === null) return hits;
		const missed = units.flatMap((_, index) => (hits[index] === null ? [index] : []));
		if (missed.length === 0) return hits;
		const found = await fallback.lookup(missed.map((index) => units[index]!));
		missed.forEach((index, position) => {
			hits[index] = found[position] ?? null;
		});
		return hits;
	};
	return { lookup, upload: main?.upload };
}
