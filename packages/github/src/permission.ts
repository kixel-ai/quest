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

/** Triage may label a PR, but only writers can claim a hold. */
export type ViewerAccess = "read" | "triage" | "write";

/** The token owner's access from REST metadata, or null when GitHub does not say. */
export async function viewerAccess(github: GitHubReader, repository: Repository): Promise<ViewerAccess | null> {
	try {
		const { permissions } = object(await (await github.request(repositoryPath(repository))).json());
		if (permissions == null || typeof permissions !== "object") return null;
		const values = object(permissions);
		if (["push", "maintain", "admin"].some((name) => values[name] === true)) return "write";
		return values.triage === true ? "triage" : "read";
	} catch (error) {
		if (error instanceof GitHubRateLimitError) return null;
		throw error;
	}
}
