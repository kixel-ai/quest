import type { Repository } from "@kixel-ai/quest-core";
import {
	array,
	GitHubGraphQLError,
	type GitHubReader,
	type ObjectValue,
	object,
	repositoryPath,
	string,
} from "./client";

type Access = { kind: "write" } | { kind: "no-write"; role: string } | { unreadable: string };

function access(permission: unknown): Access {
	const role = string(permission).toLowerCase();
	return ["write", "maintain", "admin"].includes(role) ? { kind: "write" } : { kind: "no-write", role };
}

/** Another account's push access, distinguishing a refused lookup from no access. */
export async function permission(github: GitHubReader, repository: Repository, login: string): Promise<Access> {
	const { owner, repo } = repository;
	let data: ObjectValue;
	try {
		data = await github.graphql(
			`query PushPermission($owner: String!, $repo: String!, $login: String!) {
				repository(owner: $owner, name: $repo) {
					collaborators(query: $login, first: 100) { edges { permission node { login } } }
				}
			}`,
			{ owner, repo, login },
		);
	} catch (error) {
		if (
			error instanceof GitHubGraphQLError &&
			error.types.every((type) => type === "FORBIDDEN" || type === "INSUFFICIENT_SCOPES")
		)
			return { unreadable: error.message };
		throw error;
	}
	// Refusals (`FORBIDDEN`, `INSUFFICIENT_SCOPES`, or withheld `null`) mean the token cannot read collaborators at
	// all (REST returns 403 for the same tokens), so they return `unreadable` without a redundant REST call.
	const result = object(data.repository).collaborators;
	if (result === null) return { unreadable: "GitHub withheld collaborators" };
	const match = array(object(result).edges).find(
		(edge) => string(object(edge.node).login).toLowerCase() === login.toLowerCase(),
	);
	if (match) return access(match.permission);
	// A GraphQL miss is inconclusive: search matches names and partial logins (truncating at 100), and repo-scoped
	// GitHub App tokens without org `members: read` silently omit org owners and team members from `collaborators`.
	const response = await github.request(
		`${repositoryPath(repository)}/collaborators/${encodeURIComponent(login)}/permission`,
		{ allow: [403, 404] },
	);
	if (response.status === 403) return { unreadable: string(object(await response.json()).message) };
	return access(response.status === 404 ? "no" : object(await response.json()).permission);
}
