// Kixel Quest's remote task-result cache: batch lookups after local disk misses, presigned pass downloads with
// provenance stamping, and protected GitHub Actions OIDC publication.
import {
	OIDC_AUDIENCE,
	TASK_LOOKUP_LIMIT,
	TASK_UPLOAD_LIMIT,
	type TaskHit,
	type TaskLookup,
	type TaskResult,
	type TaskScope,
	type TaskUnit,
	type TaskVisibility,
	parseTaskLookup,
	parseTaskLookupAnswer,
	parseTaskPass,
	parseTaskUpload,
	taskNamesFit,
	unitNameSegment,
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

/** Remove the task-cache token and Actions OIDC request variables, so no task can read or mint a cache credential. */
export function taskCacheEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const child = { ...env };
	for (const name of Object.keys(child)) {
		const key = process.platform === "win32" ? name.toUpperCase() : name;
		if (key === READ_TOKEN || key === OIDC_URL || key === OIDC_SECRET) delete child[name];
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
	visibility: TaskVisibility;
	sha: string;
	protected: boolean;
}

/** Branches whose protected pushes and schedules may publish passes with OIDC (matches `packages/cache/src/tasks.ts`). */
const TRUSTED_REFS = new Set(["refs/heads/main", "refs/heads/nightly", "refs/heads/stable"]);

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
		protected:
			TRUSTED_REFS.has(String(ref)) &&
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
		const response = await send("OIDC request", endpoint, { headers: { Authorization: `Bearer ${request}` } });
		const text = await receive("OIDC request", response, CONTROL_LIMIT);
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
		return (refreshing ??= ask()
			.then((next) => (token = next))
			.finally(() => (refreshing = undefined)));
	};
}

type Credential = {
	bearer(): Promise<string>;
	visibility: TaskVisibility;
} & ({ kind: "org" } | { kind: "oidc"; write: boolean });

async function credential(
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
					`quest: skipping remote task cache, since Actions OIDC reports ${first.visibility} visibility while quest.toml sets task_cache = ${JSON.stringify(visibility)}\n`,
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
		if (!/^[A-Za-z0-9_-]+$/.test(token)) throw new Error(`${READ_TOKEN} must be a base64url bearer token`);
		return { bearer: async () => token, visibility, kind: "org" };
	}
	return visibility === "public" ? "anonymous" : null;
}

export interface RemoteHit {
	result: TaskResult;
	latencyMs: number;
}

/** Kixel Quest's remote pass lookup and, for a protected job, publication. */
export interface RemoteTaskCache {
	lookup(units: TaskUnit[]): Promise<(RemoteHit | null)[]>;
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
	visibility: TaskVisibility,
): Promise<TaskResult | null> {
	const url = new URL(hit.url);
	// Matches `objectUrl` in `packages/cache/src/tasks.ts`: single-segment package names keep their percent escapes literal.
	const segment = encodeURIComponent(unitNameSegment(key.crate ?? "-"));
	const expected = `/tasks-${visibility}/${key.repository}/${key.os}/${key.arch}/${key.task}/${segment}/${key.digest}.json`;
	if (url.origin !== STORAGE || url.username !== "" || url.password !== "" || url.pathname !== expected)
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

/** Set up the remote cache for a GitHub checkout opted in via `quest.toml`'s `[repo] task_cache`. */
export async function remoteTaskCache(
	top: string,
	visibility: TaskVisibility,
	io: RemoteIO,
	readOnly: boolean,
): Promise<RemoteTaskCache | null> {
	const origin = originRepository(top);
	if (origin === null) return null;
	const repository = `${origin.owner}/${origin.repo}`.toLowerCase();
	const [arch, os] = nixSystem().split("-") as [TaskScope["arch"], TaskScope["os"]];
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
	const chosen = await credential(top, repository, visibility, io, send, readOnly);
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

	// Whether Kixel Quest serves this repository, until a public lookup learns its owner is not allowlisted (e.g. a
	// fork): HTTP 404 JSON to an anonymous or org-token caller, 403 JSON to an Actions OIDC token. The run then misses
	// remotely and publishes nothing, rather than failing.
	let served = true;
	const lookup = async (units: TaskUnit[]): Promise<(RemoteHit | null)[]> => {
		const all: (RemoteHit | null)[] = [];
		for (let i = 0; i < units.length && served; i += TASK_LOOKUP_LIMIT) {
			const batch = units.slice(i, i + TASK_LOOKUP_LIMIT);
			const body: TaskLookup = parseTaskLookup({ ...scope, visibility, units: batch });
			const start = io.now();
			const response = await post("lookup", JSON.stringify(body));
			const text = await receive("lookup", response, CONTROL_LIMIT);
			if (!response.ok) {
				const json = response.headers.get("content-type")?.startsWith("application/json");
				const unallowed = auth?.kind === "oidc" ? 403 : 404;
				if (visibility !== "public" || response.status !== unallowed || !json)
					throw refused("lookup", response.status);
				io.stderr(`quest: skipping remote task cache, since Kixel Quest does not serve ${repository}\n`);
				served = false;
				break;
			}
			const { results } = parseTaskLookupAnswer(JSON.parse(text ?? "null"), batch);
			for (let j = 0; j < results.length; j += DOWNLOADS) {
				const group = results.slice(j, j + DOWNLOADS);
				all.push(
					...(await Promise.all(
						group.map(async (hit, index) => {
							if (hit === null) return null;
							const result = await download(send, hit, { ...scope, ...batch[j + index]! }, visibility);
							return result === null ? null : { result, latencyMs: Math.max(0, io.now() - start) };
						}),
					)),
				);
			}
		}
		return [...all, ...units.slice(all.length).map(() => null)];
	};

	const writer = auth?.kind === "oidc" && auth.write ? auth : undefined;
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
