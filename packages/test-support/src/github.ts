// A fake of the GitHub endpoints the land tests call, answering from an
// in-memory world. It never holds or forwards real credentials, and it refuses
// anything it does not model. Like GitHub, it scopes each installation token
// to the repositories and permissions it was minted for. Each API's routes are
// in ./github/<domain>.ts.

import { appRoutes, installation, mintToken, repositoryById } from "./github/app";
import { checkQueries, checkRoutes } from "./github/checks";
import { contentQueries, contentRoutes } from "./github/contents";
import { issueRoutes } from "./github/issues";
import { mergeMutations, mergeRoutes } from "./github/merges";
import { pullNodes, pullQueries, pullRoutes } from "./github/pulls";
import { reviewQueries } from "./github/reviews";
import { type Grant, json, missing, notFound, type Permission, unauthorized } from "./github/route";
import { connect, type World } from "./github/world";

export { ACTIONS_APP } from "./github/checks";
export { blob, databaseId, type Pull, type World } from "./github/world";

/** Each domain's REST routes and repository queries. No two answer the same request, so their order is free. */
const ROUTES = [appRoutes, contentRoutes, checkRoutes, mergeRoutes, pullRoutes, issueRoutes];
const QUERIES = [pullQueries, reviewQueries, checkQueries, contentQueries];

/**
 * Answer one outbound request to GitHub's API from the world's repositories,
 * scoping each read and write to the repositories and permissions of the
 * installation token it carries.
 */
export function fakeGitHub(world: World) {
	for (const repo of world.repos) connect(repo);
	const grants = new Map<string, Grant>();
	let events = 0;
	const nextEvent = () => ++events;

	return async function (this: unknown, input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
		// Called like fetch, with the runtime's checks: workerd's fetch throws when
		// called as another object's method, and building the Request validates
		// RequestInit as the real fetch does, refusing `redirect: "error"`.
		if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation: fetch called as a method");
		const request = new Request(input, init);
		const url = new URL(request.url);
		const method = request.method;
		const path = url.pathname;
		if (url.origin !== "https://api.github.com") return missing(method, request.url);
		const text = await request.text();
		// biome-ignore lint/suspicious/noExplicitAny: untyped JSON the test reads or breaks
		const body = text ? (JSON.parse(text) as Record<string, any>) : {};

		const token = request.headers.get("Authorization")?.replace(/^Bearer /, "") ?? "";
		// The App authenticates as itself with a JWT, and as an installation with a token minted from it.
		const app = token.split(".").length === 3;
		const minted = mintToken(world, grants, path, method, app, body);
		if (minted) return minted;
		const scope = grants.get(token);
		const byId = repositoryById(world, path, scope);
		if (byId) return byId;
		const match = path.match(/^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/);
		const fullName = match && `${match[1]}/${match[2]}`;
		const tail = match?.[3] ?? "";
		const repo = match && world.repos.find((r) => r.owner === match[1] && r.name === match[2]);
		if (match && tail === "/installation") return installation(world, repo, app);
		if (!scope) return unauthorized();
		// An installation token reaches only its repositories, and writes only what it was granted.
		const writes = (permission: Permission) => scope.permissions[permission] === "write";

		if (path === "/graphql") {
			// biome-ignore lint/suspicious/noExplicitAny: untyped JSON the test reads or breaks
			const { query, variables } = body as { query: string; variables: Record<string, any> };
			if (query.includes("viewer { login }")) return json({ data: { viewer: { login: `${world.app.slug}[bot]` } } });
			const asked = { world, scope, writes, nextEvent, query, variables };
			const byNode = pullNodes(asked) ?? mergeMutations(asked);
			if (byNode) return byNode;
			const repo = world.repos.find(
				(r) => r.owner === variables.owner && r.name === (variables.name ?? variables.repo),
			);
			if (!repo || !scope.repositories.has(`${repo.owner}/${repo.name}`))
				return json({ errors: [{ type: "NOT_FOUND", message: "Not Found" }] });
			for (const answer of QUERIES) {
				const response = answer(repo, asked);
				if (response) return response;
			}
			// Anything else reads as a repository with none of the fields asked for.
			return json({ data: { repository: {} } });
		}
		if (!repo || !scope.repositories.has(fullName!)) return notFound();

		const route = { world, repo, tail, method, url, request, body, scope, writes, nextEvent };
		for (const answer of ROUTES) {
			const response = answer(route);
			if (response) return response;
		}
		return missing(method, request.url);
	};
}
