// This host's Kixel Quest sign-ins, which `quest login` writes, and the Kixel Quest they pair with: one built-in URL,
// or the one `QUEST_KIXEL_URL` names. The forge reads and the record sender both send a token only to the URL the
// user's file pairs it with.
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { SERVER_URL } from "./query";
import { configDirectory, isObject, readObject, writeObject } from "./user-config";
import { acquire, unlock, waiting } from "./worktree";

/** Kixel Quest's own URL. */
export const KIXEL_QUEST = "https://kixel.quest";
/** The variable naming another Kixel Quest, such as one running locally. */
export const KIXEL_QUEST_URL = "QUEST_KIXEL_URL";

/** One origin's transcript choice, and its token when this host is signed in. */
export interface Login {
	token: string | null;
	transcripts: boolean;
	/** The latest setup decline, so repeating a saved no supersedes a pending yes. */
	decline?: string;
}

/** The host's sign-ins and choices, by Kixel Quest origin. */
export function tokensPath(env: NodeJS.ProcessEnv = process.env): string {
	return join(configDirectory(env), "login.json");
}

/**
 * The Kixel Quest `env` names, as its origin; a malformed or clear-text URL, or one with a path, throws.
 */
export function kixelUrl(env: NodeJS.ProcessEnv): string {
	const named = env[KIXEL_QUEST_URL] || KIXEL_QUEST;
	let url: URL;
	try {
		url = new URL(named);
	} catch {
		throw new Error(`${KIXEL_QUEST_URL}: ${named} is not a URL`);
	}
	// Anything but HTTPS, or HTTP to this host for a local store, would send the token in clear.
	const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
	if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
		throw new Error(`${KIXEL_QUEST_URL}: ${named} is not an HTTPS URL`);
	// Kixel Quest's routes sit at the root of its origin.
	if (url.pathname !== "/" || url.search || url.hash || url.username || url.password)
		throw new Error(`${KIXEL_QUEST_URL}: ${named} is not an origin, such as ${KIXEL_QUEST}`);
	return url.origin;
}

/** The variable naming the visibility server, which ingest posts and `quest query` share. */
export const INGEST_URL = SERVER_URL;
/** The variable holding this host's static ingest bearer token. */
export const INGEST_TOKEN = "QUEST_INGEST_TOKEN";

/**
 * The ingest server `env` names, as its origin, with this host's static bearer token for it, or null without a token,
 * as on a host that only queries. A token without a URL, a clear-text URL to another host, or a URL with a path throws.
 */
export function ingestTarget(env: NodeJS.ProcessEnv): { url: string; token: string } | null {
	const named = env[INGEST_URL]?.trim() ?? "";
	const token = env[INGEST_TOKEN]?.trim() ?? "";
	if (token === "") return null;
	if (named === "") throw new Error(`${INGEST_TOKEN} is set without ${INGEST_URL}`);
	let url: URL;
	try {
		url = new URL(named);
	} catch {
		throw new Error(`${INGEST_URL}: ${named} is not a URL`);
	}
	const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
	if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
		throw new Error(`${INGEST_URL}: ${named} is not an HTTPS URL`);
	if (url.pathname !== "/" || url.search || url.hash || url.username || url.password)
		throw new Error(`${INGEST_URL}: ${named} is not an origin`);
	return { url: url.origin, token };
}

/** The telemetry endpoint prefix also keys local queues to the credential's intended destination. */
export function telemetryUrl(env: NodeJS.ProcessEnv): string {
	const target = ingestTarget(env);
	return target ? target.url + "/ingest" : kixelUrl(env);
}

/** How to replace a refused telemetry credential for this destination. */
export const telemetryRecovery = (url: string) =>
	url.endsWith("/ingest") ? "QUEST_INGEST_TOKEN changes" : "`quest login` signs in again";

/** Resolve the token for a queued destination only in its original posting mode. */
export function telemetryToken(url: string, env: NodeJS.ProcessEnv): string | null {
	const target = ingestTarget(env);
	if (target) return url === target.url + "/ingest" ? target.token : null;
	return url.endsWith("/ingest") ? null : tokenFor(url, env);
}

/** The token this host signed in to `url` with, or null. */
export function tokenFor(url: string, env: NodeJS.ProcessEnv = process.env): string | null {
	return loginFor(url, env)?.token ?? null;
}

/** This host's sign-in or pre-login choice for `url`, or null. */
export function loginFor(url: string, env: NodeJS.ProcessEnv = process.env): Login | null {
	const logins = readLogins(env);
	return effectiveLogin(logins[url] ?? null, readDeclines(env)[url]);
}

/** The token this host signed in to `url` with, failing with what to run when it has none. */
export function requireToken(url: string, env: NodeJS.ProcessEnv = process.env): string {
	const token = tokenFor(url, env);
	if (token === null) throw new Error(notSignedIn(url));
	return token;
}

/** What a host holding no token for `url` is told. */
export const notSignedIn = (url: string) => `this host is not signed in to ${url}; run \`quest login\``;

/** Pair `login` with `url`, replacing any earlier entry there. */
export function saveLogin(url: string, login: Login, env: NodeJS.ProcessEnv = process.env): void {
	changeLogin(url, env, () => login);
}

/** Read and update one origin together, preserving changes from other Quest commands. */
export function updateLogin(
	url: string,
	env: NodeJS.ProcessEnv,
	update: (current: Login | null) => Login | null,
): Promise<void> {
	return holdingLogins(env, () =>
		waiting(() =>
			changeDeclines(env, (declines) => {
				const current = applyLogin(url, env, update, declines[url]);
				if (current !== null || !Object.hasOwn(declines, url)) return false;
				delete declines[url];
				return true;
			}),
		),
	);
}

/** Save a transcript decline without waiting for any in-flight collection. */
export function declineTranscripts(url: string, env: NodeJS.ProcessEnv): Promise<void> {
	readLogins(env);
	return waiting(() =>
		changeDeclines(env, (declines) => {
			declines[url] = randomUUID();
			return true;
		}),
	);
}

/** Hold the sign-ins lock across a collection so its replacement token can always be saved. */
export async function holdingLogins<T>(
	env: NodeJS.ProcessEnv,
	action: (change: (url: string, update: (current: Login | null) => Login | null) => void) => Promise<T>,
): Promise<T> {
	const lock = lockPath(tokensPath(env));
	const owner = await waiting(() => acquire(lock, "sign-ins file"));
	try {
		return await action((url, update) => applyLogin(url, env, update, readDeclines(env)[url]));
	} finally {
		unlock(lock, owner);
	}
}

function changeLogin(url: string, env: NodeJS.ProcessEnv, update: (current: Login | null) => Login | null): void {
	const lock = lockPath(tokensPath(env));
	const owner = acquire(lock, "sign-ins file");
	try {
		applyLogin(url, env, update, readDeclines(env)[url]);
	} finally {
		unlock(lock, owner);
	}
}

function lockPath(path: string): string {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	return `${path}.lock`;
}

function applyLogin(
	url: string,
	env: NodeJS.ProcessEnv,
	update: (current: Login | null) => Login | null,
	decline: string | undefined,
): Login | null {
	const logins = readLogins(env);
	const current = effectiveLogin(logins[url] ?? null, decline);
	const next = update(current);
	if (next === current) return next;
	if (next === null) delete logins[url];
	else logins[url] = { ...next, decline: decline ?? next.decline };
	writeObject(tokensPath(env), logins);
	return next;
}

const declinesPath = (env: NodeJS.ProcessEnv) => join(configDirectory(env), "transcript-declines.json");

function readDeclines(env: NodeJS.ProcessEnv): Record<string, string> {
	const path = declinesPath(env);
	const declines = readObject(path);
	if (Object.values(declines).some((value) => typeof value !== "string"))
		throw new Error(`${path}: each decline marker must be a string`);
	return declines as Record<string, string>;
}

function changeDeclines(env: NodeJS.ProcessEnv, update: (declines: Record<string, string>) => boolean): void {
	const path = declinesPath(env);
	const lock = lockPath(path);
	const owner = acquire(lock, "transcript declines file");
	try {
		const declines = readDeclines(env);
		if (update(declines)) writeObject(path, declines);
	} finally {
		unlock(lock, owner);
	}
}

// A decline can land between a sign-in's read and write. A token can only acknowledge the marker it saw.
function effectiveLogin(login: Login | null, decline: string | undefined): Login | null {
	if (decline === undefined || decline === login?.decline) return login;
	return { token: login?.token ?? null, transcripts: false, decline };
}

function readLogins(env: NodeJS.ProcessEnv): Record<string, Login> {
	const path = tokensPath(env);
	const logins = readObject(path);
	for (const [url, login] of Object.entries(logins)) {
		if (
			!isObject(login) ||
			(login.token !== null && (typeof login.token !== "string" || login.token === "")) ||
			typeof login.transcripts !== "boolean"
		)
			throw new Error(
				`${path}: the sign-in to ${url} is not {"token": "..." or null, "transcripts": true or false}`,
			);
		if (login.decline !== undefined && typeof login.decline !== "string")
			throw new Error(`${path}: the decline revision for ${url} must be a string`);
	}
	return logins as Record<string, Login>;
}
