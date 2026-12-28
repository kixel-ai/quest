import type { Repository } from "@kixel-ai/quest-core/forge";
import { GitHubRateLimitError, type GitHubReader, object, repositoryPath, string } from "./client";

type Access = { kind: "write" } | { kind: "no-write"; role: string } | { unreadable: string };

function access(permission: unknown): Access {
	const role = string(permission).toLowerCase();
	return ["write", "maintain", "admin"].includes(role) ? { kind: "write" } : { kind: "no-write", role };
}

/**
 * Another account's push access, distinguishing a refused lookup from no access.
 * Uses the REST endpoint directly so GraphQL quota is untouched, conditional ETag revalidation is free,
 * and repo-scoped GitHub App tokens without org `members: read` still resolve org owners and team members.
 */
export async function permission(github: GitHubReader, repository: Repository, login: string): Promise<Access> {
	const response = await github.request(
		`${repositoryPath(repository)}/collaborators/${encodeURIComponent(login)}/permission`,
		{ allow: [403, 404] },
	);
	if (response.status === 403) return { unreadable: string(object(await response.json()).message) };
	return access(response.status === 404 ? "no" : object(await response.json()).permission);
}

/**
 * Whether the account whose token `github` reads with may label `repository`, or null when GitHub does not say. Read
 * from REST metadata, keeping viewer-dependent checks off GraphQL.
 */
export async function canLabel(github: GitHubReader, repository: Repository): Promise<boolean | null> {
	try {
		const { permissions } = object(await (await github.request(repositoryPath(repository))).json());
		if (permissions == null || typeof permissions !== "object") return null;
		const values = object(permissions);
		return ["push", "triage", "maintain", "admin"].some((name) => values[name] === true);
	} catch (error) {
		if (error instanceof GitHubRateLimitError) return null;
		throw error;
	}
}
