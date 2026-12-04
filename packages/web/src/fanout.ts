import { waitUntil } from "cloudflare:workers";
import { AsyncLocalStorage } from "node:async_hooks";
import { createMiddleware } from "hono/factory";
import { type Access, holds } from "./access";
import { notify } from "./live";
import { repository } from "./repos";
import { type Db, remote } from "./store";
import * as timing from "./timing";

// The reader a page that spans repositories uses: it lists from D1 the repositories the person may see, asks each one's
// object for its part in parallel, and merges the parts. A repository whose object fails fails the page, rather than
// leaving its rows out unnoticed, unless the page reads through {@link latest}, which stands in a recent part instead.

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

/** A repository as {@link latest} reads it: D1's listing, or any row naming it the same way. */
export type Listed = Pick<Repository, "id" | "owner" | "name">;

/**
 * How long {@link latest} waits on a repository's read before its kept part stands in: an object's own work, such as an
 * alarm's, holds its reads for seconds at a time, and a page that fans out to every repository waits on the slowest.
 */
export const PATIENCE = 1000;

/** How old a kept part may be and still stand in; a repository with none as recent is waited on, failing the page. */
export const KEPT_AGE = 10 * 60 * 1000;

/** Which of a person's summaries {@link latest} reads, and so keeps: its name and whose it is. */
export interface Kept {
	name: string;
	person: number;
}

/** Each repository's part of a kept summary, by repository id, with when the read that gave it began. */
type Parts<T> = Record<string, { at: number; value: T }>;

/**
 * Each repository's part as {@link each} reads it, but a repository that has not answered within {@link PATIENCE}, or
 * whose read failed, gives the part it last gave `kept` instead, when one was read within {@link KEPT_AGE}. Every read
 * still runs to its end, and the parts it gave are kept for the next read, in this data center, so a slow repository's
 * part lags the page by one read rather than holding it; when a part it gave differs from the one that stood in, the
 * person's live pages are told to make that read. The parts must survive JSON. Kept under the Worker's version, since a deploy may change a part's shape.
 */
export async function latest<R extends Listed, T>(
	env: Env,
	kept: Kept,
	list: R[],
	read: (db: Db, repo: R) => Promise<T>,
): Promise<T[]> {
	const start = Date.now();
	const reads = list.map((repo) => timing.measured(() => read(index(env, repo.id), repo)));
	// Each failure is handled below, after the kept parts are read; until then, it must not count as unhandled.
	for (const reading of reads) reading.catch(() => {});
	const key = keptAt(env, kept);
	const held = await keptParts<T>(key);
	/** The part each repository that did not answer in time gave in its place, by its place in `list`. */
	const stoodIn = new Map<number, T>();
	let timer: number | null = null;
	const late = new Promise<"late">((resolve) => {
		timer = setTimeout(() => resolve("late"), PATIENCE);
	});
	try {
		return await Promise.all(
			list.map(async (repo, i) => {
				const name = `${repo.owner}/${repo.name}`;
				const reading = reads[i] as Promise<{ value: T; ms: number }>;
				const stand = held[repo.id];
				if (stand === undefined || stand.at < start - KEPT_AGE || stand.at > start) {
					const { value, ms } = await reading;
					timing.repository(name, ms);
					return value;
				}
				const first = await Promise.race([
					reading.then(
						(answer) => ({ answer }),
						(error: unknown) => ({ error }),
					),
					late,
				]);
				if (first === "late") {
					timing.kept();
					stoodIn.set(i, stand.value);
					return stand.value;
				}
				if ("error" in first) {
					console.error(
						`${name}'s ${kept.name} read failed; its part from ${new Date(stand.at).toISOString()} stands in:`,
						first.error,
					);
					timing.kept();
					return stand.value;
				}
				timing.repository(name, first.answer.ms);
				return first.answer.value;
			}),
		);
	} finally {
		clearTimeout(timer);
		waitUntil(keep(env, kept.person, key, list, reads, start, stoodIn));
	}
}

/** Where this data center keeps `kept`; kixel.quest is the Worker's only zone. */
function keptAt(env: Env, kept: Kept): string {
	return `https://kixel.quest/.kept/latest/${env.VERSION.id}/${encodeURIComponent(kept.name)}/${kept.person}`;
}

/** The parts kept at `key`, or none when a read of them fails, which costs only waiting on every repository. */
async function keptParts<T>(key: string): Promise<Parts<T>> {
	try {
		const found = await caches.default.match(key);
		return found ? await found.json<Parts<T>>() : {};
	} catch (error) {
		console.warn(`Cannot read the parts kept at ${key}:`, error);
		return {};
	}
}

/**
 * Keeps each part `reads` gave, read from `start`, beside the part kept for each other repository in `list`, unless an
 * overlapping read kept a newer one first. The Cache API has no compare-and-set, so a read that keeps between this one's
 * match and put can lose its part, which costs only an older stand-in. A repository no longer listed is dropped. Once a
 * part at least as new reads back, tells `person`'s open pages when a late part differs from the one `stoodIn` for it, so
 * they read it.
 */
async function keep<T>(
	env: Env,
	person: number,
	key: string,
	list: Listed[],
	reads: Promise<{ value: T }>[],
	start: number,
	stoodIn: Map<number, T>,
): Promise<void> {
	const settled = await Promise.allSettled(reads);
	if (!settled.some((read) => read.status === "fulfilled")) return;
	const held = await keptParts<T>(key);
	const parts: Parts<T> = {};
	for (const [i, repo] of list.entries()) {
		const read = settled[i];
		const before = held[repo.id];
		if (read?.status === "fulfilled" && (before === undefined || before.at <= start))
			parts[repo.id] = { at: start, value: read.value.value };
		else if (before !== undefined) parts[repo.id] = before;
	}
	const body = new Response(JSON.stringify(parts), {
		headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${KEPT_AGE / 1000}` },
	});
	try {
		await caches.default.put(key, body);
	} catch (error) {
		console.warn(`Cannot keep the parts at ${key}:`, error);
		return;
	}
	const changed = [...stoodIn].filter(([i, stood]) => {
		const read = settled[i];
		return read?.status === "fulfilled" && JSON.stringify(read.value.value) !== JSON.stringify(stood);
	});
	if (changed.length === 0) return;
	// `put` can resolve without storing the entry, as for one too large, so read it back: a re-read that would only meet
	// the same stand-in again would repeat this whole fan-out.
	const stored = await keptParts<T>(key);
	const kept = changed.some(([i]) => {
		const repo = list[i];
		const part = repo && stored[repo.id];
		return part !== undefined && part.at >= start;
	});
	if (kept) await notify(env, [person]);
}
