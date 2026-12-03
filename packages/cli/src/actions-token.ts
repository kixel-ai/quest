// A GitHub Actions job's OIDC token, which Kixel Quest takes in place of a stored credential.
import { OIDC_AUDIENCE } from "@kixel-ai/quest-core/core";

/** Where a job asks GitHub for its token, or null outside a job granted `permissions: id-token: write`. */
export function tokenRequest(env: NodeJS.ProcessEnv): { url: string; bearer: string } | null {
	const url = env.ACTIONS_ID_TOKEN_REQUEST_URL;
	const bearer = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
	return url && bearer ? { url, bearer } : null;
}

/** What `command` is told when its job cannot ask GitHub for a token. */
export const noTokenRequest = (command: string) =>
	`${command} authenticates with the job's GitHub Actions OIDC token, but ACTIONS_ID_TOKEN_REQUEST_URL and ` +
	`ACTIONS_ID_TOKEN_REQUEST_TOKEN are unset: run it in a GitHub Actions job with \`permissions: id-token: write\`, ` +
	`which it asks for a token with the audience ${OIDC_AUDIENCE}`;

/** A fresh token for the audience Kixel Quest checks. */
export async function actionsToken(
	request: { url: string; bearer: string },
	get: (url: string, init: RequestInit) => Promise<Response>,
): Promise<string> {
	const url = new URL(request.url);
	url.searchParams.set("audience", OIDC_AUDIENCE);
	const response = await get(url.toString(), {
		headers: { Authorization: `bearer ${request.bearer}` },
		signal: AbortSignal.timeout(30_000),
	});
	const text = await response.text();
	if (!response.ok) throw new Error(`GitHub answered ${response.status} to the OIDC token request: ${text}`);
	const value = (JSON.parse(text) as { value?: unknown }).value;
	if (typeof value !== "string") throw new Error("GitHub's OIDC token answer holds no token");
	return value;
}
