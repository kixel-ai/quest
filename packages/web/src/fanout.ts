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

/** Repository `id`'s index, in its object. */
export function index(env: Env, id: number): Db {
	return remote(repository(env, id));
}

/**
 * The repositories in which person `person` holds `level`, `only` alone when given, in the order pages list them: by
 * owner, then name, each without regard to case.
 */
export async function repositories(
	env: Env,
	person: number,
	level: Access,
	only: number | null = null,
): Promise<Repository[]> {
	const { results } = await env.DB.prepare(
		`SELECT r.id, r.owner, r.name, r.default_branch, r.slug FROM repositories r
		WHERE ${holds(level)} AND (?2 IS NULL OR r.id = ?2)
		ORDER BY r.owner COLLATE NOCASE, r.name COLLATE NOCASE`,
	)
		.bind(person, only)
		.all<Repository>();
	return results;
}

/** Of `list`, `only` alone when given, else all. */
export function only(list: Repository[], id: number | null): Repository[] {
	return id === null ? list : list.filter((repo) => repo.id === id);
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
