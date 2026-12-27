// The `/ingest/ci` audience's Actions token claims: the repository and run a CI post reports.

import * as oidc from "@kixel-ai/quest-protocol/oidc";

export { ISSUER, isJwt, Refused } from "@kixel-ai/quest-protocol/oidc";

/** What a verified token says of its job. */
export interface Claims {
	/** Lowercase `owner/repo`. */
	repository: string;
	/** The owning account's lowercase login. */
	owner: string;
	/** The owning account's ID, which another account taking its login does not share. */
	ownerId: number;
	runId: number;
	attempt: number;
	/** The commit the job ran on: for a `pull_request` event, the test merge commit. */
	sha: string;
	/** The event that started the workflow, such as `push`. */
	event: string;
	/** The full ref the job ran on, such as `refs/heads/main`. */
	ref: string;
}

function claims(payload: Record<string, unknown>): Claims {
	const { repository, repository_owner, repository_owner_id, run_id, run_attempt, event_name, ref, sha } = payload;
	const id = (value: unknown) => typeof value === "string" && /^[1-9][0-9]{0,14}$/.test(value);
	if (
		typeof repository !== "string" ||
		typeof repository_owner !== "string" ||
		!id(repository_owner_id) ||
		!id(run_id) ||
		!id(run_attempt) ||
		typeof event_name !== "string" ||
		typeof ref !== "string" ||
		typeof sha !== "string" ||
		!/^[0-9a-f]{40}$/.test(sha)
	)
		throw new oidc.Refused("the token lacks a repository, run, event, ref, or commit");
	return {
		repository: repository.toLowerCase(),
		owner: repository_owner.toLowerCase(),
		ownerId: Number(repository_owner_id),
		runId: Number(run_id),
		attempt: Number(run_attempt),
		sha,
		event: event_name,
		ref,
	};
}

/** A verifier of `/ingest/ci` Actions tokens, caching GitHub's signing keys. */
export function verifier(
	options: { fetch?: typeof fetch; now?: () => number } = {},
): (token: string) => Promise<Claims> {
	return oidc.verifier({ ...options, audience: oidc.CI_AUDIENCE, claims, shareFetch: true });
}
