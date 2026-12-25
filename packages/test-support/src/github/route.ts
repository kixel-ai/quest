// A request as each domain's handlers take it, and the replies they share.

import { defaultOf, type Repo, type World } from "./world";

export type Permission =
	| "metadata"
	| "contents"
	| "issues"
	| "pull_requests"
	| "checks"
	| "statuses"
	| "administration"
	| "secrets"
	| "actions"
	| "environments";
/** What an installation token may do: the repositories (`owner/name`) and permissions it was minted for. */
export type Grant = { repositories: Set<string>; permissions: Partial<Record<Permission, string>> };

/** One authorized request below `/repos/<owner>/<repo>`. */
export interface Route {
	world: World;
	repo: Repo;
	/** The path after the repository's, such as `/pulls/1`. */
	tail: string;
	method: string;
	url: URL;
	request: Request;
	// biome-ignore lint/suspicious/noExplicitAny: untyped JSON the test reads or breaks
	body: Record<string, any>;
	scope: Grant;
	/** Whether the token may write what `permission` covers. */
	writes: (permission: Permission) => boolean;
	/** The next timeline event's number. */
	nextEvent: () => number;
}
/** One GraphQL request, before any repository its variables name is resolved. */
export interface Query extends Pick<Route, "world" | "scope" | "writes" | "nextEvent"> {
	query: string;
	// biome-ignore lint/suspicious/noExplicitAny: untyped JSON the test reads or breaks
	variables: Record<string, any>;
}
export const json = (body: unknown, status = 200) => Response.json(body, { status });
export const notFound = () => json({ message: "Not Found" }, 404);
export const unauthorized = () => json({ message: "Bad credentials" }, 401);
export const forbidden = () => json({ message: "Resource not accessible by integration" }, 403);
export const missing = (method: string, url: string) => {
	console.warn(`fake GitHub: no model for ${method} ${url}`);
	return json({ message: "Not modeled by the fake GitHub" }, 501);
};
/** The default branch, as a path segment. */
export const trunkOf = (repo: Repo) => `/${encodeURIComponent(defaultOf(repo))}`;
