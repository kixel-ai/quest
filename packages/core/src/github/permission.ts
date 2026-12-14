import type { Repository } from "../core";
import { array, GitHubGraphQLError, type GitHubReader, object, repositoryPath, string } from "./client";

type Access = { kind: "write" } | { kind: "no-write"; role: string } | { unreadable: string };

function access(permission: unknown): Access {
	const role = string(permission).toLowerCase();
	return ["write", "maintain", "admin"].includes(role) ? { kind: "write" } : { kind: "no-write", role };
}

/** Another account's push access, distinguishing a refused lookup from no access. */
export async function permission(github: GitHubReader, repository: Repository, login: string): Promise<Access> {
	const { owner, repo } = repository;
	let data;
	try {
		data = await github.graphql(
			`query PushPermission($owner: String!, $repo: String!, $login: String!) {
				repository(owner: $owner, name: $repo) {
					collaborators(query: $login, first: 100) { pageInfo { hasNextPage } edges { permission node { login } } }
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
	const result = object(data.repository).collaborators;
	if (result === null) return { unreadable: "GitHub withheld collaborators" };
	const connection = object(result);
	const match = array(connection.edges).find(
		(edge) => string(object(edge.node).login).toLowerCase() === login.toLowerCase(),
	);
	if (match) return access(match.permission);
	// Search also matches names and partial logins. Only a truncated miss needs a direct lookup.
	const next = object(connection.pageInfo).hasNextPage;
	if (next === false) return access("no");
	if (next !== true) throw new Error("missing collaborator page info");
	const response = await github.request(
		`${repositoryPath(repository)}/collaborators/${encodeURIComponent(login)}/permission`,
		{ allow: [403, 404] },
	);
	if (response.status === 403) return { unreadable: string(object(await response.json()).message) };
	return access(response.status === 404 ? "no" : object(await response.json()).permission);
}
