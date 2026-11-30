import {
	type Answer,
	type Claim,
	FORGE_READS,
	type ForgeCalls,
	type ForgeInfo,
	forgeJson,
	type Holdings,
	InputError,
	type OpenPull,
	type PullRequest,
	parseForgeAnswer,
	parseForgeRequest,
	type Repository,
	type Status,
	type WatchPoll,
} from "@kixel-ai/quest-core/core";
import { GitHubDeadline, GitHubForge, type GitHubReadDependencies, GitHubReader } from "@kixel-ai/quest-core/github";
import { Access, holds } from "./access";
import { doubted, reread, Unknown } from "./auth";
import { base64url, fromBase64, sha256 } from "./crypto";
import * as fanout from "./fanout";
import type { Api } from "./github";
import { installationClient } from "./installation";
import { attributeWriters, type Bearer, bearer, type Written } from "./records";
import * as rederive from "./rederive";
import * as repos from "./repos";
import { deps } from "./repository";
import * as rounds from "./rounds";
import { Reading, type Shared } from "./shared";
import { Refused } from "./spend";
import type { Db } from "./store";
import { VISIBLE } from "./visible";

// `quest`'s forge reads, with a token from `quest login`: a pull request's status, its activity since a wait's cursor, and the
// claims on quest branches from the index the webhooks keep, and every read the index cannot answer from GitHub on the
// repository's installation token, never the person's.

/**
 * The reads `quest/core` names that this does not answer from the index or GitHub: `writers` and `reviews`, which only
 * {@link writers} and {@link reviews} answer, and `updated`, which GitHub does not support.
 */
const OTHER = ["writers", "reviews", "updated"] as const;

/** A read `quest` makes that the index or GitHub can answer, as its path names it. */
export type Read = Exclude<(typeof FORGE_READS)[number], (typeof OTHER)[number]>;

/**
 * How long an indexed status is served after the read that found it. Webhooks mark most changes at once, but none
 * comes for a reaction, a resolved thread, or another PR adding the same quest, so a status older than this is read
 * again rather than trusted.
 */
export const FRESH = 60 * 1000;

/**
 * Which source answered a GitHub repository's read, in the `Quest-Read` header: the index, or GitHub because the index
 * could not.
 */
export type Source = "index" | "github";

/**
 * What became of a request. A 401 is a token never issued here or since revoked, a 404 a repository not indexed here or
 * that its person cannot push to (or, for one a read reaches past it, read), a 429 a read refused by its person's
 * budget or the installation's reserve (except a watch from a cursor or point, which answers a later poll instead).
 */
export type Served =
	| { status: 200; body: string; source: Source }
	| { status: 400 | 401 | 404 | 409 | 502 | 504; error: string }
	| { status: 429; error: string; retryAfter: number };

/**
 * {@link Served}, or the 503 of a {@link reviews} read of a window holding a run the posts log's views no longer hold
 * whole.
 */
export type Outcome = Served | { status: 503; error: string; retryAfter: number };

const REFUSED = "This token was never issued here, or it was revoked.";

/** Whether `call` is a read the index or GitHub can answer. */
export function isRead(call: string): call is Read {
	return !(OTHER as readonly string[]).includes(call) && (FORGE_READS as readonly string[]).includes(call);
}

/**
 * `GET /forge`: the person `authorization`'s token names, and every GitHub repository here they can push to, the only
 * ones whose reads come here: a read draws on the App's GitHub limit, which only the people who work in a repository
 * spend, so anyone else's `quest` reads GitHub on their own. `quest` also posts only to what
 * this names, and drops what it does not.
 */
export async function info(
	env: Env,
	authorization: string | undefined,
	now: number,
): Promise<{ status: 200; info: ForgeInfo } | { status: 401; error: string }> {
	const asker = await bearer(env, authorization, now);
	if (asker === null) return { status: 401, error: REFUSED };
	const person = await env.DB.prepare("SELECT login, members_retry_at FROM people WHERE github_id = ?")
		.bind(asker.githubId)
		.first<{ login: string; members_retry_at: number | null }>();
	// A token outlives no person: blocking one deletes their tokens.
	if (person === null) return { status: 401, error: REFUSED };
	const login = person.login;
	// A listing missing an account GitHub could not confirm yet would have `quest` drop that account's queued records
	// as unserved, so it is asked again once that account answers. One still on record lists as it stands. Both are
	// read in one batch, so a row a concurrent read removes is never missing from the listing alone.
	if (person.members_retry_at !== null) await reread(env, asker.githubId, now - 1, now);
	const [doubt, listing] = await env.DB.batch([
		doubted(env, asker.githubId),
		env.DB.prepare(
			`SELECT lower(r.owner || '/' || r.name) AS name, r.slug FROM repositories r WHERE ${holds(Access.write)}
			ORDER BY name`,
		).bind(asker.githubId),
	]);
	if ((doubt?.results.length ?? 0) > 0) throw new Unknown();
	const writable = (listing?.results ?? []) as { name: string; slug: string | null }[];
	const slugs = Object.fromEntries(writable.flatMap(({ name, slug }) => (slug === null ? [] : [[name, slug]])));
	return { status: 200, info: { login, repositories: writable.map((row) => row.name), slugs } };
}

/** An indexed repository the asker can read, by the name a request gives it. */
export interface Indexed {
	id: number;
	installationId: number;
}

/** `repository` as indexed here, if `githubId` can read it now. */
export async function readable(env: Env, githubId: number, repository: Repository): Promise<Indexed | null> {
	const row = await lookup(env, githubId, repository);
	return row?.visible ? row : null;
}

/** A repository a read reaches: by name, or by GitHub id as a pagination link names one. */
type Reached = Repository | { id: number };

/**
 * `repository`'s row under any installation here, and whether the asker can read it and push to it; null when none
 * indexes it.
 */
async function lookup(
	env: Env,
	githubId: number,
	repository: Reached,
): Promise<(Indexed & { visible: number; writable: number; private: number }) | null> {
	const [where, ...keys] =
		"id" in repository
			? ["r.id = ?2", repository.id]
			: ["lower(r.owner) = lower(?2) AND lower(r.name) = lower(?3)", repository.owner, repository.repo];
	return env.DB.prepare(
		`SELECT r.id, r.installation_id AS installationId, r.private, ${VISIBLE} AS visible,
			${holds(Access.write)} AS writable
		FROM repositories r WHERE ${where} AND r.id > 0`,
	)
		.bind(githubId, ...keys)
		.first<Indexed & { visible: number; writable: number; private: number }>();
}

/**
 * How long a `watch` may wait for GitHub to list the push its starting point names, past the longest it has been seen
 * to take (6 minutes): setup otherwise rereads the listing until it does, which for a push it never lists is forever.
 */
const LISTING = 10 * 60 * 1000;

/**
 * `POST /forge/<call>`: answers one read for `asker`, the person its token names (null for none), of a repository they
 * can push to, from the index, or else from GitHub through the repository's object, which shares what it reads among
 * people.
 */
export async function read(
	env: Env,
	asker: { githubId: number } | null,
	call: Read,
	body: string,
	now: number,
): Promise<Outcome> {
	if (asker === null) return { status: 401, error: REFUSED };
	let request: ForgeCalls[Read]["request"];
	try {
		request = parseForgeRequest(call, JSON.parse(body));
	} catch (err) {
		return { status: 400, error: err instanceof Error ? err.message : String(err) };
	}
	const named = repository(call, request);
	const target = await lookup(env, asker.githubId, named);
	if (!target?.writable)
		return {
			status: 404,
			error: `Not indexed here, or its sender cannot push to it: ${named.owner}/${named.repo}. Read it from GitHub.`,
		};

	const indexed =
		call === "status"
			? await fromIndex(env, target, (request as ForgeCalls["status"]["request"]).pull, now)
			: call === "held"
				? await heldFromIndex(env, target, request as ForgeCalls["held"]["request"], now)
				: null;
	if (indexed !== null) return { status: 200, body: forgeJson(indexed), source: "index" };

	const login = await env.DB.prepare("SELECT login FROM people WHERE github_id = ?")
		.bind(asker.githubId)
		.first<string>("login");
	if (login === null) return { status: 401, error: REFUSED };
	return repos
		.repository(env, target.id)
		.forge({ call, request, asker: { githubId: asker.githubId, login }, target, now });
}

/**
 * `POST /forge/writers`: who wrote a pull request, each model's part of its implementing and iterating sessions' cost
 * as {@link attributeWriters} reads it, largest first, for anyone who can read its repository.
 */
export async function writers(env: Env, asker: Bearer | null, body: string, _now: number): Promise<Outcome> {
	if (asker === null) return { status: 401, error: REFUSED };
	let pull: PullRequest;
	try {
		({ pull } = parseForgeRequest("writers", JSON.parse(body)));
	} catch (err) {
		return { status: 400, error: err instanceof Error ? err.message : String(err) };
	}
	const target = await lookup(env, asker.githubId, { owner: pull.owner, repo: pull.repo });
	if (!target?.visible) return unreadable(`${pull.owner}/${pull.repo}`);
	const written: Written = { repositoryId: target.id, number: pull.number, writers: [] };
	await attributeWriters(env, [written]);
	return { status: 200, body: forgeJson({ value: written.writers, asOf: null }), source: "index" };
}

/**
 * How long a {@link reviews} read refused for a run not yet kept whole waits: a repository's object rebuilds its views
 * of the posts log on its first read after a deploy changes what they derive, and tries a failed rebuild again this
 * long after.
 */
const KEPT_RETRY = rederive.RETRY / 1000;

/**
 * `POST /forge/reviews`: a page of the posted review runs and finding outcomes of a window of a repository's pull
 * requests, for anyone who can read it, from its object's views of the posts log alone.
 */
export async function reviews(env: Env, asker: Bearer | null, body: string): Promise<Outcome> {
	if (asker === null) return { status: 401, error: REFUSED };
	let request: ForgeCalls["reviews"]["request"];
	let after = 0;
	try {
		request = parseForgeRequest("reviews", JSON.parse(body));
		if (request.cursor !== null) {
			if (!/^[1-9]\d{0,15}$/.test(request.cursor)) throw new Error(`malformed forge cursor: ${request.cursor}`);
			after = Number(request.cursor);
		}
	} catch (err) {
		return { status: 400, error: err instanceof Error ? err.message : String(err) };
	}
	const { owner, repo } = request.repository;
	const target = await readable(env, asker.githubId, request.repository);
	if (target === null) return unreadable(`${owner}/${repo}`);
	// Derives any post the views lack, as one whose own replay failed after it was accepted, so the page holds every run
	// and outcome accepted before it was asked for.
	try {
		await repos.repository(env, target.id).replayPosts();
	} catch (err) {
		console.error(`deriving the posts log for ${owner}/${repo}'s reviews read failed`, err);
		return { status: 503, error: "The posts log is not yet derived here. Try again shortly.", retryAfter: 60 };
	}
	try {
		const page = await rounds.postedPage(fanout.index(env, target.id), target.id, request.numbers, after);
		return { status: 200, body: forgeJson({ value: page, asOf: null }), source: "index" };
	} catch (err) {
		if (err instanceof rounds.Unkept) return { status: 503, error: err.message, retryAfter: KEPT_RETRY };
		throw err;
	}
}

/** A read the index could not answer, for the repository's object to read from GitHub. */
export interface Fallthrough {
	call: Read;
	request: ForgeCalls[Read]["request"];
	asker: { githubId: number; login: string };
	target: Indexed;
	now: number;
}

/**
 * Answers `read` from GitHub on the installation token through `shared`, charging its requests to the asker. Any other
 * repository the read reaches, such as a claim read's or a pull request's head fork, `guard` admits only as the person
 * could read it, and reads on the person's own token only where it is private under another installation they do not
 * push to. An answer any part of which was served from memory is as old as that part.
 */
export async function fromGitHub(env: Env, db: Db, shared: Shared, read: Fallthrough): Promise<Served> {
	const { call, request, target, now } = read;
	const named = repository(call, request);
	// Only a watch waits on GitHub, so only it has a deadline; the reads `guard` makes on its behalf share it.
	const deadline = call === "watch" ? now + LISTING : Infinity;
	// A watch compares what it reads with what it saw before, so it reads nothing older than its own asking.
	const reading = new Reading(read.asker.githubId, call === "watch");
	const guarded = guard(env, await installationClient(env, target.installationId, now), {
		shared,
		reading,
		target,
		now,
		deadline,
	});
	const forge = new GitHubForge(guarded.deps, read.asker.login);
	let value: Answer<unknown>;
	try {
		let seen: Seen | null = null;
		if (call === "watch") {
			const github = new GitHubReader(guarded.deps, deadline);
			const watched = await watchFromIndex(env, db, target, github, request as ForgeCalls["watch"]["request"], now);
			if ("served" in watched) return { status: 200, body: forgeJson(watched.served), source: "index" };
			seen = watched.seen;
		}
		// Counted in the Worker's logs, so the reads that fall through most can be indexed next.
		console.log(`forge ${call} read GitHub for ${named.owner}/${named.repo}`);
		value = await live(forge, call, request, deadline);
		// A status counts a writer's posted review as every other reader of the head's review does.
		if (call === "status") {
			const { pull } = request as ForgeCalls["status"]["request"];
			const github = new GitHubReader(guarded.deps, deadline);
			const base = async () => {
				const response = await github.request(`/repos/${pull.owner}/${pull.repo}/pulls/${pull.number}`);
				return (await response.json<{ base: { ref: string } }>()).base.ref;
			};
			const repo = { id: target.id, owner: pull.owner, name: pull.repo };
			const counted = await rounds.counted(
				db,
				rounds.onGitHub(github, repo),
				repo,
				{ number: pull.number, base },
				value.value as Status,
			);
			value = { ...value, value: counted.status };
		}
		// A read that went on past a refusal it tolerated, as a 404 it allows, may be wrong, so the whole is refused. What it
		// reached before stands, as decided when it was reached.
		if (reading.refused !== null) throw reading.refused;
		if (reading.oldest < now) value = { ...value, asOf: new Date(reading.oldest).toISOString() };
		if (seen !== null) {
			const poll = value.value as WatchPoll;
			// The index answers the next poll from the webhooks since the oldest part of this one was read.
			const at = Math.min(seen.at, reading.oldest);
			value = { ...value, value: { ...poll, cursor: mint(poll.cursor, { ...seen, at }) } };
		}
	} catch (err) {
		if (reading.refused !== null) {
			// A poll from a cursor or point loses nothing by waiting: the next admitted one reads from the same place, and
			// `quest wait` sleeps for `pollInterval`. One with no `from` starts at the push of GitHub's current head, which
			// the index may not hold yet, so only it fails.
			const { from } = request as ForgeCalls["watch"]["request"];
			if (call === "watch" && from !== null) {
				const poll: WatchPoll = { events: [], cursor: from, pollInterval: reading.refused.retryAfter * 1000 };
				return { status: 200, body: forgeJson({ value: poll, asOf: null }), source: "index" };
			}
			return { status: 429, error: reading.refused.message, retryAfter: reading.refused.retryAfter };
		}
		// A read that failed on a refused repository's 404 fails as one, as GitHub answers the asker. One it tolerated
		// and then failed for another reason answers with that reason.
		const refused = guarded.refusal(err);
		if (refused !== null) return unreadable(refused);
		// A malformed wait point is the caller's to fix, as on GitHub.
		if (err instanceof InputError) return { status: 400, error: err.message };
		if (err instanceof GitHubDeadline)
			return {
				status: 504,
				error: `GitHub has not listed the push the watch starts from after ${LISTING / 60_000} minutes; retry, or pass a timestamp with --since`,
			};
		console.error(`forge ${call} for ${named.owner}/${named.repo}:`, err);
		return {
			status: 502,
			error: `GitHub failed the ${call} read: ${err instanceof Error ? err.message : String(err)}`,
		};
	}
	return { status: 200, body: forgeJson(value), source: "github" };
}

/** A 404 for `repository`, as `owner/repo`, which is not indexed here or not readable by the read's sender. */
function unreadable(repository: string): Served {
	return { status: 404, error: `Not indexed here, or not readable by its sender: ${repository}.` };
}

/**
 * Read dependencies on `client`, `target`'s installation, sending every request through `shared` as `reading`, and
 * admitting each repository a read reaches by its REST path as the asker could read it. `target`, one indexed under
 * its installation that they read, and one public anywhere are read on `target`'s token; one under another
 * installation they belong to on that installation's; and none else, which answers 404, as GitHub answers the asker.
 * `refusal` names the repository whose refusal a read failed on, if any. GraphQL passes through: quest's reads ask it only about the pull request the request names, which is
 * `target`'s. Once the reserve refuses a request, the read stops at its next retry's wait.
 */
function guard(
	env: Env,
	client: Api,
	{
		shared,
		reading,
		target,
		now,
		deadline,
	}: { shared: Shared; reading: Reading; target: Indexed; now: number; deadline: number },
): {
	deps: GitHubReadDependencies;
	refusal: (err: unknown) => string | null;
} {
	const base = deps(client);
	const reader: GitHubReadDependencies = {
		...base,
		fetch: (input, init) => shared.fetch(reading, client, input, init),
		sleep: (ms) => (reading.refused === null ? base.sleep(ms) : Promise.reject(reading.refused)),
	};
	/** Each refused request's path, with the repository it reached as the 404 names it. */
	const refused = new Map<string, string>();
	/** Each repository's client, `target`'s as null, or false when refused, decided once per read. */
	const decided = new Map<string, Promise<Api | null | false>>();
	const decide = async (reached: Reached, path: string): Promise<Api | null | false> => {
		const row = await lookup(env, reading.asker, reached);
		if (row !== null) {
			if (row.visible && row.installationId === target.installationId) return null;
			// Another installation's limit is spent only for a member of its account, who may read and act there.
			if (row.writable) return installationClient(env, row.installationId, now);
			return false;
		}
		// Not yet indexed, it may still be the installation's own and private, so only a public one is read. Whether it
		// is public now decides what the asker may read, so it is never served from memory.
		const probe: GitHubReadDependencies = {
			...reader,
			fetch: (input, init) =>
				client.fetch(input, init).catch((err: unknown) => {
					if (err instanceof Refused) reading.refused = err;
					throw err;
				}),
		};
		const response = await new GitHubReader(probe, deadline).request(path, { allow: [403, 404] });
		const info = response.ok ? ((await response.json()) as { private?: unknown }) : null;
		return info?.private === false ? null : false;
	};
	const fetch: GitHubReadDependencies["fetch"] = async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : input);
		// GitHub's pagination links may name a repository by id rather than by name.
		const named = /^\/repos\/([^/]+)\/([^/]+)(?:\/|$)/.exec(url.pathname);
		const byId = /^\/repositories\/(\d+)(?:\/|$)/.exec(url.pathname);
		const reached: Reached | null = named
			? { owner: decodeURIComponent(named[1] as string), repo: decodeURIComponent(named[2] as string) }
			: byId
				? { id: Number(byId[1]) }
				: null;
		if (reached === null) return reader.fetch(input, init);
		const key = "id" in reached ? `#${reached.id}` : `${reached.owner}/${reached.repo}`.toLowerCase();
		const path = "id" in reached ? `/repositories/${reached.id}` : `/repos/${reached.owner}/${reached.repo}`;
		if (!decided.has(key)) decided.set(key, decide(reached, path));
		const other = await decided.get(key);
		if (other === false || other === undefined) {
			refused.set(url.pathname, "id" in reached ? `repository ${reached.id}` : `${reached.owner}/${reached.repo}`);
			return Response.json({ message: "Not Found" }, { status: 404 });
		}
		if (other === null) return reader.fetch(input, init);
		// Another installation's repository, read on its token and charged to its limit, or on the asker's own, which is
		// theirs alone: GitHub decides what it answers them, so no one else's answer stands in for it.
		const headers = new Headers(init?.headers);
		headers.set("Authorization", `Bearer ${other.token}`);
		if (other.installation === null) return other.fetch(input, { ...init, headers });
		return shared.fetch(reading, other, input, { ...init, headers });
	};
	// quest's client fails a 404 it does not allow as `GitHub HTTP 404 for <path>;`, so that names the request.
	const refusal = (err: unknown): string | null => {
		const failed = err instanceof Error ? /^GitHub HTTP 404 for (\S+);/.exec(err.message)?.[1] : undefined;
		return failed === undefined ? null : (refused.get(failed) ?? null);
	};
	return { deps: { ...reader, fetch }, refusal };
}

/** The repository a read names: its pull request's, or its own, or for a claim read, the upstream's. */
function repository(call: Read, request: ForgeCalls[Read]["request"]): Repository {
	switch (call) {
		case "status":
		case "watch":
		case "view": {
			const { owner, repo } = (request as { pull: PullRequest }).pull;
			return { owner, repo };
		}
		case "pulls":
		case "files":
			return (request as { repository: Repository }).repository;
		case "held":
			return (request as ForgeCalls["held"]["request"]).sources.upstream.repository;
	}
}

/** One read as GitHub answers it now. */
async function live(
	forge: GitHubForge,
	call: Read,
	request: ForgeCalls[Read]["request"],
	deadline: number,
): Promise<Answer<unknown>> {
	switch (call) {
		case "status":
			return forge.status((request as ForgeCalls["status"]["request"]).pull);
		case "pulls":
			return forge.pulls((request as ForgeCalls["pulls"]["request"]).repository);
		case "files":
			return forge.files((request as ForgeCalls["files"]["request"]).repository);
		case "held": {
			const { sources, branches } = request as ForgeCalls["held"]["request"];
			return forge.held(sources, branches);
		}
		case "watch": {
			const { pull, from } = request as ForgeCalls["watch"]["request"];
			return forge.watch(pull, { since: from ?? undefined, deadline }).poll();
		}
		case "view":
			return forge.view((request as ForgeCalls["view"]["request"]).pull);
	}
}

/**
 * The status the index holds for an open pull request, or null when it holds none it can vouch for: none read yet, a
 * webhook since the read began, or a read older than `FRESH`, which also asks for a new read. Its ages are told from now.
 */
async function fromIndex(env: Env, repo: Indexed, pull: PullRequest, now: number): Promise<Answer<Status> | null> {
	const row = await fanout
		.index(env, repo.id)
		.prepare(
			`SELECT status, status_at, marked_at, CASE json_extract(review_record, '$.source')
				WHEN 'body' THEN 1
				WHEN 'post' THEN json_extract(review_record, '$.pushVerified') IS NOT 1
				ELSE 0 END AS stale_review
			FROM pulls WHERE repository_id = ? AND number = ?`,
		)
		.bind(repo.id, pull.number)
		.first<{ status: string | null; status_at: number | null; marked_at: number | null; stale_review: number }>();
	if (row?.status == null || row.status_at === null) return null;
	// An older Worker's status can still carry a review that would not count now.
	if (row.stale_review === 1) {
		await repos.repository(env, repo.id).reread({ pulls: [pull.number] });
		return null;
	}
	if (row.marked_at !== null && row.marked_at >= row.status_at) return null;
	if (now - row.status_at >= FRESH) {
		await repos.repository(env, repo.id).reread({ pulls: [pull.number] });
		return null;
	}
	let status: Status;
	try {
		// A row an older Worker wrote, before Quest's status gained or changed a field, is no answer `quest` decodes now.
		status = parseForgeAnswer("status", { value: JSON.parse(row.status), asOf: null }).value;
	} catch {
		return null;
	}
	// A required workflow of another repository that has not reported is named by a lookup on the installation's token,
	// which may name one the asker cannot read; read from GitHub, `guard` names it only as they could.
	const own = `${pull.owner}/${pull.repo}`.toLowerCase();
	const foreign = (name: string) => {
		const repository = /^([^\s/:]+\/[^\s/:]+):\.github\/workflows\//.exec(name)?.[1];
		return repository !== undefined && repository !== own;
	};
	if (status.checks.pending.some((check) => check.result === "expected" && foreign(check.name))) return null;
	for (const hold of status.holds) hold.age = hold.takenAt === null ? null : ago(now, Date.parse(hold.takenAt));
	if (status.starterHold) status.starterHold.age = ago(now, Date.parse(status.starterHold.lastActive));
	return { value: status, asOf: new Date(row.status_at).toISOString() };
}

/**
 * How long the index answers a watch or a claim read from webhooks alone before reading GitHub again: GitHub does not
 * guarantee a webhook arrives, so a lost one hides a change at most this long. It is three of `quest wait`'s 5-minute
 * polls, so a watch reads GitHub in full at most every third.
 */
export const RECHECK = 15 * 60 * 1000;

/**
 * How long after a webhook GitHub's API may still not show what it announced: a watch read that began less than this
 * after a webhook may have missed its change. The slowest surface a watch reads is the head's push-activity listing
 * (6 minutes, as `LISTING` notes), which quest needs to tell the head an unpinned auto-merge was enabled on.
 */
export const SETTLE = 6 * 60 * 1000;

/**
 * The claims on a request's branches as the index's last claim read found them, each claiming PR as its row holds it,
 * or null when it cannot vouch for them: a fork's, which it does not read; a branch outside its quest tree; a tip
 * other than the one it found, whose merged state it does not know; claims a webhook marked since; or a claiming PR's
 * row not read since its last mark. Claims never read, or claims or a claiming PR's row read longer ago than `RECHECK`,
 * also ask for a new read.
 */
async function heldFromIndex(
	env: Env,
	repo: Indexed,
	{ sources, branches }: ForgeCalls["held"]["request"],
	now: number,
): Promise<Answer<Holdings> | null> {
	if (sources.fork !== undefined) return null;
	// When claims were last read, before the claims themselves, so a claim read that lands between is never vouched for
	// by an older stamp.
	const state = await env.DB.prepare("SELECT claims_at, claims_marked_at FROM repositories WHERE id = ?")
		.bind(repo.id)
		.first<{ claims_at: number | null; claims_marked_at: number | null }>();
	const { results: all } = await fanout
		.index(env, repo.id)
		.prepare(
			`SELECT c.branch, c.tip, c.pull AS number, c.held, p.open_pull, p.status, p.status_at, p.marked_at FROM claims c
			LEFT JOIN pulls p ON p.repository_id = c.repository_id AND p.number = c.pull WHERE c.repository_id = ?`,
		)
		.bind(repo.id)
		.all<ClaimRow>();
	const { claims_at: read, claims_marked_at: marked } = state ?? { claims_at: null, claims_marked_at: null };
	if (read != null && marked != null && marked >= read) return null;
	// A claim read leaves PR rows alone, so a claiming PR's row older than RECHECK is asked for on its own.
	const pulls = all.flatMap((row) =>
		row.number !== null && row.status_at !== null && now - row.status_at >= RECHECK ? [row.number] : [],
	);
	const stale = read == null || now - read >= RECHECK;
	if (stale || pulls.length > 0) {
		await repos.repository(env, repo.id).reread({ claims: stale, pulls });
		return null;
	}
	const found = new Map(all.map((row) => [row.branch, row]));
	const claims: Claim[] = [];
	const landed = new Map<string, string>();
	// As quest's GitHub backend decides it: the earliest open PR from the branch, else its tip unless a PR merged it.
	for (const branch of [...new Set(branches)].sort()) {
		const row = found.get(branch);
		if (row === undefined) return null;
		if (row.number !== null) {
			// A row marked since its read is read again soon, as is every row once after the index gains a fact.
			if (row.open_pull === null || row.status === null || row.status_at === null) return null;
			if (row.marked_at !== null && row.marked_at >= row.status_at) return null;
			const pull = JSON.parse(row.open_pull) as OpenPull;
			const { author } = JSON.parse(row.status) as Status;
			if (author == null) return null;
			claims.push({ branch, url: pull.url, pull, contributor: author.access === "read" ? author.login : null });
			continue;
		}
		const tip = sources.upstream.tips === undefined ? row.tip : (sources.upstream.tips.get(branch) ?? null);
		if (tip === null) continue;
		if (tip !== row.tip) return null;
		if (row.held) claims.push({ branch, url: null, pull: null, contributor: null });
		else landed.set(branch, tip);
	}
	return { value: { claims, landed }, asOf: new Date(read).toISOString() };
}

/** A quest branch's claim row, with its claiming PR's row when it has one. */
interface ClaimRow {
	branch: string;
	tip: string | null;
	number: number | null;
	held: number;
	open_pull: string | null;
	status: string | null;
	status_at: number | null;
	marked_at: number | null;
}

/** What the index adds to quest's watch cursor: when the GitHub read that made it began, and the reactions seen then. */
interface Seen {
	at: number;
	/** A digest of every reaction a watch reads, which no webhook reports. */
	reactions: string;
}

/**
 * A `quest wait` poll from a cursor the index made, answered with no activity while neither the PR's row nor a comment
 * on the repository's commits holds a webhook since `SETTLE` before the cursor's read, and its reactions are
 * unchanged: read again unless the cursor's are younger
 * than `FRESH`. Otherwise what the cursor of the GitHub read that must follow notes, read before it, so a reaction
 * during that read is found by the next poll.
 */
async function watchFromIndex(
	env: Env,
	db: Db,
	repo: Indexed,
	github: GitHubReader,
	{ pull, from }: ForgeCalls["watch"]["request"],
	now: number,
): Promise<{ served: Answer<WatchPoll> } | { seen: Seen }> {
	const old = from === null ? null : seenIn(from, pull);
	if (from !== null && old !== null && old.at <= now && now - old.at < RECHECK) {
		// The PR's last mark, or a comment on any of the repository's commits, which may be one of the PR's.
		const [pulled, commented] = await Promise.all([
			db
				.prepare("SELECT coalesce(marked_at, 0) AS marked FROM pulls WHERE repository_id = ? AND number = ?")
				.bind(repo.id, pull.number)
				.first<number>("marked"),
			env.DB.prepare("SELECT coalesce(commit_commented_at, 0) AS marked FROM repositories WHERE id = ?")
				.bind(repo.id)
				.first<number>("marked"),
		]);
		const row = pulled === null ? null : { marked: Math.max(pulled, commented ?? 0) };
		// No row is a PR closed, or not yet read, which only GitHub answers.
		if (row !== null && row.marked < old.at - SETTLE) {
			const fresh = now - old.at < FRESH;
			const reactions = fresh ? old.reactions : await reacted(github, pull);
			if (reactions === old.reactions)
				return {
					served: {
						value: { events: [], cursor: from, pollInterval: 0 },
						asOf: new Date(fresh ? old.at : now).toISOString(),
					},
				};
			return { seen: { at: now, reactions } };
		}
	}
	return { seen: { at: now, reactions: await reacted(github, pull) } };
}

/** quest's watch cursor, a version prefix and base64url JSON, as an object; null for a point or another version. */
function decode(cursor: string): Record<string, unknown> | null {
	if (!cursor.startsWith(CURSOR)) return null;
	try {
		const bytes = fromBase64(cursor.slice(CURSOR.length).replaceAll("-", "+").replaceAll("_", "/"));
		const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
		return typeof value === "object" && value !== null && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

/** The version prefix of quest's watch cursor, whose decoder ignores fields it does not know. */
const CURSOR = "q1.";

/** What `cursor` notes for the index, when the index made it for `pull`; quest refuses one made for another PR. */
function seenIn(cursor: string, pull: PullRequest): Seen | null {
	const value = decode(cursor);
	if (value?.pr !== `${pull.owner}/${pull.repo}#${pull.number}`) return null;
	const seen = value.index as Partial<Seen> | undefined;
	return typeof seen?.at === "number" && Number.isSafeInteger(seen.at) && typeof seen.reactions === "string"
		? { at: seen.at, reactions: seen.reactions }
		: null;
}

/**
 * quest's `cursor` noting `seen`, still one quest's GitHub backend reads as its own, so a later wait that reads GitHub
 * directly resumes from it too.
 */
function mint(cursor: string, seen: Seen): string {
	const value = decode(cursor);
	if (value === null) throw new Error(`quest's watch returned a cursor the index cannot read: ${cursor.slice(0, 16)}`);
	return CURSOR + base64url(new TextEncoder().encode(JSON.stringify({ ...value, index: seen })));
}

/** The reactions quest's watch reads: the newest 100 on the PR and on each of its reviews. */
const REACTIONS = `query($owner: String!, $repo: String!, $number: Int!, $after: String) {
	repository(owner: $owner, name: $repo) {
		pullRequest(number: $number) {
			reactions(last: 100) { nodes { id } }
			reviews(first: 100, after: $after) {
				pageInfo { hasNextPage endCursor }
				nodes { reactions(last: 100) { nodes { id } } }
			}
		}
	}
}`;

interface Reacted {
	repository: {
		pullRequest: {
			reactions: { nodes: { id: string }[] };
			reviews: {
				pageInfo: { hasNextPage: boolean; endCursor: string | null };
				nodes: { reactions: { nodes: { id: string }[] } }[];
			};
		} | null;
	} | null;
}

/** A digest of the reactions a watch of `pull` reads, which changes when one is added or removed. */
async function reacted(github: GitHubReader, pull: PullRequest): Promise<string> {
	const ids: string[] = [];
	let after: string | null = null;
	do {
		const data = (await github.graphql(REACTIONS, {
			owner: pull.owner,
			repo: pull.repo,
			number: pull.number,
			after,
		})) as unknown as Reacted;
		const found = data.repository?.pullRequest;
		// A PR GitHub does not find is the watch read's to report.
		if (!found) break;
		if (after === null) ids.push(...found.reactions.nodes.map((node) => node.id));
		for (const review of found.reviews.nodes) ids.push(...review.reactions.nodes.map((node) => node.id));
		after = found.reviews.pageInfo.hasNextPage ? found.reviews.pageInfo.endCursor : null;
	} while (after !== null);
	return sha256(JSON.stringify(ids.sort()));
}

/** How long ago `time` was, roughly, worded as quest's GitHub backend words a hold's age. */
export function ago(now: number, time: number): string {
	const minutes = Math.max(0, Math.round((now - time) / 60_000));
	if (minutes === 0) return "just now";
	const [count, unit] =
		minutes < 60
			? [minutes, "minute"]
			: minutes < 48 * 60
				? [Math.round(minutes / 60), "hour"]
				: [Math.round(minutes / 1440), "day"];
	return `${count} ${unit}${count === 1 ? "" : "s"} ago`;
}
