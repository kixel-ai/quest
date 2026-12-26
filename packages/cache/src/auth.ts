import type { TaskVisibility } from "@kixel-ai/quest-protocol/task-cache";
import * as oidc from "./oidc";
import { json } from "./response";

export interface Owners {
	GITHUB_OWNER_IDS: Record<string, number>;
}

export interface Tokens extends Owners {
	ORG_READ_TOKEN_SHA256: string;
	TASKS_RUNNER_TOKEN_SHA256: string;
}

/** The owning organization of an admitted name or signed GitHub job. */
export function allowedOwner(env: Owners, repository: string, ownerId?: number): string | undefined {
	const owner = repository.slice(0, repository.indexOf("/")).toLowerCase();
	if (!Object.hasOwn(env.GITHUB_OWNER_IDS, owner)) return undefined;
	return ownerId === undefined || env.GITHUB_OWNER_IDS[owner] === ownerId ? owner : undefined;
}

/** Internal repositories use the private bucket too. */
export const visibilityOf = (claims: oidc.Claims): TaskVisibility =>
	claims.visibility === "public" ? "public" : "private";

export interface Job {
	kind: "job";
	claims: oidc.Claims;
	owner: string;
}

/** Verifies a job's signature and binds both its owner name and signed account ID to the allowlist. */
export async function job(env: Owners, authorization: string | undefined): Promise<Job | Response> {
	const claims = await oidc.verify(authorization);
	if (claims instanceof Response) return claims;
	const owner = allowedOwner(env, claims.repository, claims.ownerId);
	if (owner === undefined) return json({ error: "This GitHub owner is not allowed to use the cache." }, 403);
	return { kind: "job", claims, owner };
}

/** The same literal token goes in a bearer header or in Nix's netrc password. */
export function nixCredential(authorization: string | undefined): string | null {
	const bearer = /^Bearer (\S+)$/.exec(authorization ?? "")?.[1];
	if (bearer !== undefined) return bearer;
	const basic = /^Basic ([A-Za-z0-9+/=]+)$/.exec(authorization ?? "")?.[1];
	if (basic === undefined) return null;
	try {
		const decoded = atob(basic);
		const colon = decoded.indexOf(":");
		return colon < 0 ? null : decoded.slice(colon + 1);
	} catch {
		return null;
	}
}

const digest = (token: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));

function matches(actual: ArrayBuffer, expected: string, setting: string): boolean {
	if (!/^[a-f0-9]{64}$/i.test(expected)) throw new Error(`${setting} requires full SHA-256 hex digests`);
	const bytes = Uint8Array.from(expected.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
	return crypto.subtle.timingSafeEqual(actual, bytes);
}

/** Finds every organization that grants this read token access. */
export async function orgsFor(env: Omit<Tokens, "TASKS_RUNNER_TOKEN_SHA256">, token: string): Promise<Set<string>> {
	const value: unknown = JSON.parse(env.ORG_READ_TOKEN_SHA256);
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("ORG_READ_TOKEN_SHA256 requires an object mapping organizations to lists of SHA-256 hashes");
	}
	const hash = await digest(token);
	const orgs = new Set<string>();
	for (const [org, hashes] of Object.entries(value)) {
		if (!Object.hasOwn(env.GITHUB_OWNER_IDS, org) || !Array.isArray(hashes)) {
			throw new Error(`ORG_READ_TOKEN_SHA256 has no valid hash list for ${org}`);
		}
		for (const expected of hashes) {
			if (typeof expected !== "string") throw new Error(`ORG_READ_TOKEN_SHA256 has an invalid hash for ${org}`);
			if (matches(hash, expected, "ORG_READ_TOKEN_SHA256")) orgs.add(org);
		}
	}
	return orgs;
}

/** Compare a static bearer credential to its configured digest. */
export async function validToken(token: string, expected: string, setting: string): Promise<boolean> {
	return matches(await digest(token), expected.trim(), setting);
}

export type Caller = Job | { kind: "anonymous" } | { kind: "reader"; orgs: Set<string> } | { kind: "runner" };

/** Authenticates a task-cache caller before picking its bucket. */
export async function identify(env: Tokens, authorization: string | undefined): Promise<Caller | Response> {
	if (authorization === undefined) return { kind: "anonymous" };
	const token = /^Bearer ([A-Za-z0-9_.-]+)$/.exec(authorization)?.[1];
	if (token === undefined) return json({ error: "Expected Authorization: Bearer <token>." }, 401);
	if (token.includes(".")) return job(env, authorization);
	const orgs = await orgsFor(env, token);
	if (orgs.size !== 0) return { kind: "reader", orgs };
	if (await validToken(token, env.TASKS_RUNNER_TOKEN_SHA256, "TASKS_RUNNER_TOKEN_SHA256")) {
		return { kind: "runner" };
	}
	return json({ error: "This cache token is not recognized." }, 401);
}
