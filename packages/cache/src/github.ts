import { appJwt, appKey } from "./shared/app-key";
import type { Job } from "./auth";
import type { RulesetApi } from "./tags";

interface Env {
	GITHUB_APP_ID: number;
	GITHUB_APP_PRIVATE_KEY: string;
	GITHUB_INSTALLATION_IDS: Record<string, number>;
}

const API = "https://api.github.com";
const MARGIN = 5 * 60 * 1000;

function request(path: string, token: string, init: RequestInit = {}): Promise<Response> {
	const url = new URL(path, API);
	if (url.origin !== API) throw new Error("A GitHub ruleset page points outside the GitHub API");
	return fetch(url, {
		...init,
		redirect: "manual",
		headers: {
			Accept: "application/vnd.github+json",
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
			"User-Agent": "kixel.quest",
			"X-GitHub-Api-Version": "2022-11-28",
		},
	}).then(async (res) => {
		if (res.ok) return res;
		await res.body?.cancel();
		throw new Error(`GitHub ${init.method ?? "GET"} ${url.pathname} answered ${res.status}`);
	});
}

let imported: { pem: string; key: Promise<CryptoKey> } | undefined;

// Keep one repository-scoped token per configured organization, even when jobs name many repositories.
const tokens = new Map<string, { installation: number; repository: number; token: string; expires: number }>();

async function installationToken(env: Env, { owner, claims }: Job, now: number): Promise<string> {
	const installation = env.GITHUB_INSTALLATION_IDS[owner];
	if (installation === undefined || !Number.isSafeInteger(installation) || installation <= 0) {
		throw new Error(`No GitHub App installation configured for ${owner}`);
	}
	const pem = env.GITHUB_APP_PRIVATE_KEY;
	if (imported === undefined || imported.pem !== pem) {
		imported = { pem, key: appKey(pem) };
		tokens.clear();
	}
	const held = tokens.get(owner);
	if (held?.installation === installation && held.repository === claims.repositoryId && held.expires > now + MARGIN) {
		return held.token;
	}
	const jwt = await appJwt(env.GITHUB_APP_ID, await imported.key, now);
	const res = await request(`/app/installations/${installation}/access_tokens`, jwt, {
		method: "POST",
		// GitHub only includes a ruleset's bypass actors when its caller can edit the ruleset.
		body: JSON.stringify({ repository_ids: [claims.repositoryId], permissions: { administration: "write" } }),
	});
	const { token, expires_at } = await res.json<{ token?: string; expires_at?: string }>();
	const expires = Date.parse(expires_at ?? "");
	if (!token || !Number.isFinite(expires) || expires <= now)
		throw new Error("GitHub returned no usable installation token");
	tokens.set(owner, { installation, repository: claims.repositoryId, token, expires });
	return token;
}

/** Reads tag rulesets with an installation token scoped to the signed repository. */
export async function rulesets(env: Env, job: Job, now: number): Promise<RulesetApi> {
	const token = await installationToken(env, job, now);
	return {
		async get<T>(path: string): Promise<T> {
			return (await request(path, token)).json<T>();
		},
		async all<T>(path: string): Promise<{ items: T[] }> {
			const items: T[] = [];
			for (let next: string | null = path; next !== null;) {
				const res: Response = await request(next, token);
				const page = await res.json<T[]>();
				if (!Array.isArray(page)) throw new Error("GitHub returned no ruleset list");
				items.push(...page);
				next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get("Link") ?? "")?.[1] ?? null;
			}
			return { items };
		},
	};
}
