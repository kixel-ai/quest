import { AsyncLocalStorage } from "node:async_hooks";
import { createMiddleware } from "hono/factory";
import { type Access, holds } from "./access";
import { repository } from "./repos";
import { type Db, remote } from "./store";
import * as timing from "./timing";

// The reader a page that spans repositories uses: it lists from D1 the repositories the person may see, asks each one's
// object for its part in parallel, and merges the parts. A repository whose object fails fails the page, rather than
// leaving its rows out unnoticed.

/** A repository a page reads, as D1 lists it. */
export interface Repository {
	id: number;
	owner: string;
	name: string;
	default_branch: string;
	slug: string | null;
}

/** The lists of repositories one request read, by person, level, and `only`, which its parts share. */
const lists = new AsyncLocalStorage<Map<string, Promise<Repository[]>>>();

/**
 * Has the parts of each GET request it wraps share each list of repositories they ask for, read once from D1: a page's
 * parts each ask for the same list, and a GET changes no one's access.
 */
export const shared = createMiddleware(async (c, next) =>
	c.req.method === "GET" ? lists.run(new Map(), next) : next(),
);

/** Repository `id`'s index, in its object. */
export function index(env: Env, id: number): Db {
	return remote(repository(env, id));
}

/**
 * The repositories in which person `person` holds `level`, `only` alone when given, in the order pages list them: by
 * owner, then name, each without regard to case. Within a {@link shared} request, read once per arguments.
 */
export function repositories(
	env: Env,
	person: number,
	level: Access,
	only: number | null = null,
): Promise<Repository[]> {
	const kept = lists.getStore();
	const key = `${person} ${level} ${only}`;
	const found = kept?.get(key);
	if (found) return found;
	const read = list(env, person, level, only);
	kept?.set(key, read);
	return read;
}

async function list(env: Env, person: number, level: Access, only: number | null): Promise<Repository[]> {
	const { results } = await env.DB.prepare(
		`SELECT r.id, r.owner, r.name, r.default_branch, r.slug FROM repositories r
		WHERE ${holds(level)} AND (?2 IS NULL OR r.id = ?2)
		ORDER BY r.owner COLLATE NOCASE, r.name COLLATE NOCASE`,
	)
		.bind(person, only)
		.all<Repository>();
	return results;
}

/**
 * Each repository's part, read from its index in parallel, in `list`'s order; any one failing fails the whole.
 */
export async function each<T>(
	env: Env,
	list: Repository[],
	read: (db: Db, repo: Repository) => Promise<T>,
): Promise<T[]> {
	const parts = await Promise.all(list.map((repo) => timing.measured(() => read(index(env, repo.id), repo))));
	for (const [i, repo] of list.entries()) timing.repository(`${repo.owner}/${repo.name}`, parts[i]?.ms ?? 0);
	return parts.map((part) => part.value);
}
