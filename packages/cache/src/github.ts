import { type GitHubApp, githubApp } from "@kixel-ai/quest-protocol/github-app";
import type { Job } from "./policy";
import type { RulesetApi } from "./tags";

interface Env {
	GITHUB_APP_ID: number;
	GITHUB_APP_PRIVATE_KEY: string;
	GITHUB_INSTALLATION_IDS: Record<string, number>;
}

// One isolate's App, made anew when the key rotates so no token minted with the old key outlives it.
let app: { id: number; pem: string; client: Promise<GitHubApp> } | undefined;

/** Reads tag rulesets with an installation token scoped to the signed repository. */
export async function rulesets(env: Env, { owner, claims }: Job): Promise<RulesetApi> {
	const installation = env.GITHUB_INSTALLATION_IDS[owner];
	if (installation === undefined) throw new Error(`No GitHub App installation configured for ${owner}`);
	const { GITHUB_APP_ID: id, GITHUB_APP_PRIVATE_KEY: pem } = env;
	if (app?.id !== id || app.pem !== pem) {
		const client = githubApp({ id, pem, userAgent: "kixel.quest" });
		app = { id, pem, client };
		client.catch(() => {
			if (app?.client === client) app = undefined;
		});
	}
	const client = await app.client;
	const token = await client.token(installation, {
		repositories: [claims.repositoryId],
		// GitHub only includes a ruleset's bypass actors when its caller can edit the ruleset.
		permissions: { administration: "write" },
	});
	async function request(path: string): Promise<Response> {
		const res = await client.request(path, token);
		if (res.ok) return res;
		await res.body?.cancel();
		throw new Error(`GitHub GET ${new URL(path, "https://api.github.com").pathname} answered ${res.status}`);
	}
	return {
		async get<T>(path: string): Promise<T> {
			return (await request(path)).json<T>();
		},
		async all<T>(path: string): Promise<{ items: T[] }> {
			const items: T[] = [];
			for (let next: string | null = path; next !== null; ) {
				const res: Response = await request(next);
				const page = await res.json<T[]>();
				if (!Array.isArray(page)) throw new Error("GitHub returned no ruleset list");
				items.push(...page);
				next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get("Link") ?? "")?.[1] ?? null;
			}
			return { items };
		},
	};
}
