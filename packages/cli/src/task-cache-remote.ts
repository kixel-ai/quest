import {
	TASK_LOOKUP_LIMIT,
	TASK_UPLOAD_LIMIT,
	type TaskHit,
	type TaskLookup,
	type TaskResult,
	type TaskScope,
	type TaskUnit,
	type TaskUpload,
	type TaskVisibility,
	parseTaskLookup,
	parseTaskLookupAnswer,
	parseTaskPass,
	taskNamesFit,
} from "@kixel-ai/quest-core/core";
import { git } from "./git";
import { originRepository } from "./github";
import { nixSystem } from "./task-cache";

const ORIGIN = "https://kixel.quest";
const STORAGE = "https://s3.us-east-005.backblazeb2.com";
const RESPONSE_TIMEOUT = 30_000;
// A lookup returns at most one signed S3 URL per unit. Pass bodies have the same bound as uploads.
const CONTROL_LIMIT = TASK_LOOKUP_LIMIT * 4096;
const DOWNLOADS = 6;

const READ_TOKEN = "QUEST_TASK_CACHE_TOKEN";
const OIDC_URL = "ACTIONS_ID_TOKEN_REQUEST_URL";
const OIDC_SECRET = "ACTIONS_ID_TOKEN_REQUEST_TOKEN";

/** Keep the cache token in the caller and reserve Actions OIDC for tasks outside the cache key. */
export function taskCacheEnvironment(env: NodeJS.ProcessEnv, keyed: boolean): NodeJS.ProcessEnv {
	const child = { ...env };
	for (const name of Object.keys(child)) {
		const key = process.platform === "win32" ? name.toUpperCase() : name;
		if (key === READ_TOKEN || (keyed && (key === OIDC_URL || key === OIDC_SECRET))) delete child[name];
	}
	return child;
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
	repositoryId: number;
	visibility: TaskVisibility;
	sha: string;
	protected: boolean;
}

const trustedRefs = new Set(["refs/heads/main", "refs/heads/nightly", "refs/heads/release"]);

function actionsToken(value: string): ActionsToken {
	const [, payload] = value.split(".");
	const claims = JSON.parse(Buffer.from(payload ?? "", "base64url").toString()) as Record<string, unknown>;
	const { repository, repository_id, repository_visibility, sha, exp, ref, ref_protected, event_name } = claims;
	const repositoryId = Number(repository_id);
	if (
		typeof repository !== "string" ||
		typeof repository_id !== "string" ||
		!Number.isSafeInteger(repositoryId) ||
		repositoryId <= 0 ||
		!["public", "private", "internal"].includes(String(repository_visibility)) ||
		typeof sha !== "string" ||
		typeof exp !== "number"
	)
		throw new Error("the Actions OIDC token lacks task cache claims");
	return {
		value,
		repository: repository.toLowerCase(),
		repositoryId,
		visibility: repository_visibility === "public" ? "public" : "private",
		sha,
		expires: exp * 1000,
		protected:
			trustedRefs.has(String(ref)) &&
			ref_protected === "true" &&
			(event_name === "push" || event_name === "schedule"),
	};
}

type Operation = "OIDC request" | "lookup" | "download" | "upload";
type Send = (operation: Operation, url: string | URL, init: RequestInit) => Promise<Response>;

function unreachable(operation: Operation): Error {
	return new Error(
		`Kixel Quest task cache ${operation} did not complete; use --no-remote-cache to run with disk only`,
	);
}

async function receive(operation: Operation, response: Response, limit: number): Promise<string | null> {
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
		throw unreachable(operation);
	} finally {
		reader.releaseLock();
	}
}

/** A run's token source, refreshed once for concurrent uploads that outlive the original token. */
async function actions(io: RemoteIO, send: Send): Promise<(() => Promise<ActionsToken>) | null> {
	const url = io.env[OIDC_URL];
	const request = io.env[OIDC_SECRET];
	if (!url && !request) return null;
	if (!url || !request) throw new Error(`the task cache needs both ${OIDC_URL} and ${OIDC_SECRET}`);
	const endpoint = new URL(url);
	if (endpoint.protocol !== "https:") throw new Error("the Actions OIDC request URL must use HTTPS");
	endpoint.searchParams.set("audience", "kixel.quest");
	const ask = async () => {
		const response = await send("OIDC request", endpoint, { headers: { Authorization: `Bearer ${request}` } });
		const text = await receive("OIDC request", response, CONTROL_LIMIT);
		if (!response.ok) throw new Error(`GitHub answered HTTP ${response.status} to the task cache OIDC request`);
		const { value } = JSON.parse(text ?? "{}") as { value?: unknown };
		if (typeof value !== "string") throw new Error("GitHub's OIDC answer holds no token");
		// Kixel Quest checks the signature. The CLI uses the claims to select the repository and its bucket.
		return actionsToken(value);
	};
	let token = await ask();
	let refreshing: Promise<ActionsToken> | undefined;
	return async () => {
		if (token.expires - io.now() > 60_000) return token;
		return (refreshing ??= ask()
			.then((next) => (token = next))
			.finally(() => (refreshing = undefined)));
	};
}

type Credential = {
	bearer(): Promise<string>;
	visibility: TaskVisibility;
} & ({ kind: "org" } | { kind: "oidc"; repositoryId: number; write: boolean });

async function credential(
	top: string,
	repository: string,
	io: RemoteIO,
	send: Send,
	readOnly: boolean,
): Promise<Credential | "anonymous" | null> {
	const get = await actions(io, send);
	let knownPrivate = false;
	if (get !== null) {
		const first = await get();
		if (first.repository === repository) {
			knownPrivate = first.visibility === "private";
			if (first.protected || !knownPrivate) {
				const { repositoryId, visibility } = first;
				const write = !readOnly && first.protected && first.sha === git(top, ["rev-parse", "HEAD"]);
				return { bearer: async () => (await get()).value, visibility, kind: "oidc", repositoryId, write };
			}
		}
	}
	const token = io.env[READ_TOKEN];
	if (!token) return knownPrivate ? null : "anonymous";
	if (!/^[A-Za-z0-9_-]+$/.test(token)) throw new Error(`${READ_TOKEN} must be a base64url bearer token`);
	// Setting an org token opts the run into its private cache. Public runs can read anonymously.
	return { bearer: async () => token, visibility: "private", kind: "org" };
}

type Replay = { result: TaskResult; latencyMs: number };

/** Kixel Quest's remote pass lookup and, for a protected job, publication. */
export interface RemoteTaskCache {
	lookup(units: TaskUnit[]): Promise<(Replay | null)[]>;
	upload: ((unit: TaskUnit, result: TaskResult) => Promise<void>) | undefined;
}

const discard = (response: Response) => response.body?.cancel().catch(() => {});

function refused(operation: string, status: number): Error {
	return new Error(
		`Kixel Quest task cache ${operation} failed (HTTP ${status}); use --no-remote-cache to run with disk only`,
	);
}

async function download(
	send: Send,
	hit: TaskHit,
	key: TaskScope & TaskUnit,
	bucketScope: { visibility: TaskVisibility; legacy: string | RegExp | null },
) {
	const url = new URL(hit.url);
	const bucket = `/tasks-${bucketScope.visibility}/`;
	const suffix = `/${key.os}/${key.arch}/${key.task}/${key.crate ?? "-"}/${key.digest}.json`;
	const prefix = url.pathname.slice(bucket.length, -suffix.length);
	const { legacy } = bucketScope;
	const knownRepository =
		prefix === key.repository || (legacy instanceof RegExp ? legacy.test(prefix) : prefix === legacy);
	if (
		url.origin !== STORAGE ||
		url.username ||
		url.password ||
		!url.pathname.startsWith(bucket) ||
		!url.pathname.endsWith(suffix) ||
		!knownRepository
	)
		throw new Error("Kixel Quest task cache returned a download URL outside its task storage");
	const response = await send("download", url, {});
	if (!response.ok) {
		await discard(response);
		if (response.status === 404) return null;
		throw refused("download", response.status);
	}
	const text = await receive("download", response, TASK_UPLOAD_LIMIT);
	if (text === null) return null;
	try {
		const result = parseTaskPass(JSON.parse(text), key);
		if (result.seconds !== hit.seconds) return null;
		if (result.resources !== undefined) result.resources.provenance = "remote";
		return result;
	} catch {
		return null;
	}
}

/** Set up the cache only for a GitHub checkout with a remote-eligible local miss. */
export async function remoteTaskCache(top: string, io: RemoteIO, readOnly: boolean): Promise<RemoteTaskCache | null> {
	const origin = originRepository(top);
	if (origin === null) return null;
	const repository = `${origin.owner}/${origin.repo}`.toLowerCase();
	const os = process.platform === "darwin" ? "darwin" : "linux";
	const arch = nixSystem().startsWith("x86_64-") ? "x86_64" : "aarch64";
	const scope: TaskScope = { repository, os, arch };
	const send: Send = async (operation, url, init) => {
		try {
			return await (io.fetch ?? fetch)(url, {
				...init,
				redirect: "error",
				signal: AbortSignal.timeout(RESPONSE_TIMEOUT),
			});
		} catch {
			// A transport error can include the signed storage URL.
			throw unreachable(operation);
		}
	};
	const chosen = await credential(top, repository, io, send, readOnly);
	if (chosen === null) return null;
	const auth = chosen === "anonymous" ? null : chosen;
	const post = async (operation: "lookup" | "upload", body: string) =>
		send(operation, `${ORIGIN}/tasks/${operation}`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				...(auth === null ? {} : { Authorization: `Bearer ${await auth.bearer()}` }),
			},
			body,
		});

	let legacy = false;
	const lookup = async (units: TaskUnit[]): Promise<(Replay | null)[]> => {
		const all: (Replay | null)[] = [];
		for (let i = 0; i < units.length; i += TASK_LOOKUP_LIMIT) {
			const batch = units.slice(i, i + TASK_LOOKUP_LIMIT);
			const body: TaskLookup = parseTaskLookup({ ...scope, units: batch });
			const start = io.now();
			let response = await post(
				"lookup",
				JSON.stringify(
					auth?.visibility !== undefined && !legacy ? { ...body, visibility: auth.visibility } : body,
				),
			);
			// During the Worker cutover only, admit its old protocol after a strict parser rejects the visibility
			// field. Both protocols authorize the same signed repository and visibility before returning a hit.
			if (response.status === 400 && auth?.kind === "oidc" && !legacy) {
				await discard(response);
				response = await post("lookup", JSON.stringify(body));
				legacy = response.ok;
			}
			const text = await receive("lookup", response, CONTROL_LIMIT);
			if (!response.ok) {
				const json = response.headers.get("content-type")?.startsWith("application/json");
				if (auth === null && response.status === 404 && json)
					return [...all, ...units.slice(i).map(() => null)];
				throw refused("lookup", response.status);
			}
			const { results } = parseTaskLookupAnswer(JSON.parse(text ?? "null"), batch);
			const bucket = {
				visibility: auth?.visibility ?? "public",
				legacy:
					legacy && auth?.kind === "oidc" ? String(auth.repositoryId) : auth === null ? /^[1-9]\d*$/ : null,
			} as const;
			for (let j = 0; j < results.length; j += DOWNLOADS) {
				const group = results.slice(j, j + DOWNLOADS);
				all.push(
					...(await Promise.all(
						group.map(async (hit, index) => {
							if (hit === null) return null;
							const result = await download(send, hit, { ...scope, ...batch[j + index]! }, bucket);
							return result === null ? null : { result, latencyMs: Math.max(0, io.now() - start) };
						}),
					)),
				);
			}
		}
		return all;
	};

	const writer = auth?.kind === "oidc" && auth.write ? auth : undefined;
	const upload =
		writer === undefined
			? undefined
			: async (unit: TaskUnit, result: TaskResult) => {
					if (!taskNamesFit(unit)) return;
					const modern: Omit<TaskUpload, "repositoryId"> = {
						...scope,
						visibility: writer.visibility,
						digest: unit.digest,
						result,
					};
					const body = JSON.stringify(
						legacy
							? {
									...modern,
									repositoryId: writer.repositoryId,
									result: { ...result, resources: undefined },
								}
							: modern,
					);
					if (Buffer.byteLength(body) > TASK_UPLOAD_LIMIT) {
						const name = unit.crate === null ? unit.task : `${unit.task}/${unit.crate}`;
						io.stderr(
							`quest: ${name} is not uploaded, since its pass exceeds ${TASK_UPLOAD_LIMIT} bytes\n`,
						);
						return;
					}
					const response = await post("upload", body);
					const text = await receive("upload", response, CONTROL_LIMIT);
					if (!response.ok) throw refused("upload", response.status);
					const answer = JSON.parse(text ?? "null") as { stored?: unknown } | null;
					if (answer?.stored !== true)
						throw new Error("Kixel Quest task cache did not confirm storing the pass");
				};
	return { lookup, upload };
}
