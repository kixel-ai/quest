// This host's Kixel Quest sign-ins, which `quest login` writes, and the Kixel Quest they pair with: one built-in URL,
// or the one `QUEST_KIXEL_URL` names. The forge reads and the record sender both send a token only to the URL the
// user's file pairs it with.
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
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

/** The token this host signed in to `url` with, or null. */
export function tokenFor(url: string, env: NodeJS.ProcessEnv = process.env): string | null {
	return loginFor(url, env)?.token ?? null;
}

/** This host's sign-in or pre-login choice for `url`, or null. */
export function loginFor(url: string, env: NodeJS.ProcessEnv = process.env): Login | null {
	const logins = readLogins(env);
	return Object.hasOwn(logins, url) ? logins[url]! : null;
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
	return holdingCollections(env, (change) => change(url, update));
}

/** Save a transcript decline without waiting for any in-flight collection. */
export function declineTranscripts(url: string, env: NodeJS.ProcessEnv): Promise<void> {
	return waiting(() =>
		changeLogin(url, env, (current) => ({
			token: current?.token ?? null,
			transcripts: false,
			decline: randomUUID(),
		})),
	);
}

/** Serialize collection with other sign-in changes while allowing declines through the short write lock. */
export async function holdingCollections<T>(
	env: NodeJS.ProcessEnv,
	action: (change: (url: string, update: (current: Login | null) => Login | null) => Promise<void>) => Promise<T>,
): Promise<T> {
	const path = tokensPath(env);
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const lock = `${path}.collect.lock`;
	const owner = await waiting(() => acquire(lock, "sign-in collection"));
	try {
		return await action((url, update) => waiting(() => changeLogin(url, env, update)));
	} finally {
		unlock(lock, owner);
	}
}

function changeLogin(url: string, env: NodeJS.ProcessEnv, update: (current: Login | null) => Login | null): void {
	const lock = loginLock(env);
	const owner = acquire(lock, "sign-ins file");
	try {
		applyLogin(url, env, update);
	} finally {
		unlock(lock, owner);
	}
}

function loginLock(env: NodeJS.ProcessEnv): string {
	const path = tokensPath(env);
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	return `${path}.lock`;
}

function applyLogin(url: string, env: NodeJS.ProcessEnv, update: (current: Login | null) => Login | null): void {
	const logins = readLogins(env);
	const current = Object.hasOwn(logins, url) ? logins[url]! : null;
	const next = update(current);
	if (next === current) return;
	if (next === null) delete logins[url];
	else logins[url] = next;
	writeObject(tokensPath(env), logins);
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
