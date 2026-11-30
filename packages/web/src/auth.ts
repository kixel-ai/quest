import { Access, ADMITTED, ELIGIBLE, holds } from "./access";
import { randomToken, seal, sha256, unseal } from "./crypto";
import type * as github from "./github";
import type { ReviewMembership, Tokens } from "./tokens";

/** How long a session lasts: about the refresh token's six months, and it ends sooner if the token does. */
export const SESSION_AGE = 180 * 24 * 60 * 60 * 1000;

/**
 * How long an organization membership is trusted before the person's next request reads it again. GitHub sends this App
 * no webhook when membership changes, so this is how long a removed member can still act.
 */
export const ACCESS_AGE = 15 * 60 * 1000;

/** How soon a person's membership is read again after a read that failed. */
export const ACCESS_RETRY = 60 * 1000;

/**
 * How long a membership GitHub cannot confirm keeps counting, so an outage of GitHub's does not lock every operator out
 * while a removed member still loses access within a bounded time.
 */
export const MEMBERSHIP_GRACE = 6 * 60 * 60 * 1000;

/** The membership result one review upload shares between bearer and repository authorization. */
export interface ReviewCheck {
	result?: ReviewMembership | null;
}

/**
 * When what person `p` may do was last read in full, membership and grants alike, epoch ms; null until both have been.
 * `members_at` alone is not enough: a Worker or Tokens object from before grants advances it without reading them. When
 * to read again, never whether a listing is whole, which each account says on its own ({@link unsettled}).
 */
export const READ_AT =
	"(CASE WHEN p.members_at IS NULL OR p.grants_at IS NULL THEN NULL ELSE min(p.members_at, p.grants_at) END)";

/** The stored App, with its OAuth credentials opened. */
export interface App extends github.Client {
	seedHash: string | null;
}

/** A signed-in person. */
export interface Person {
	githubId: number;
	login: string;
	/** Runs this deployment: its People and Repositories pages. */
	admin: boolean;
	/**
	 * Belongs to an allowed account, which every page asks but the few an outside collaborator, admitted on their grants
	 * alone, also gets.
	 */
	member: boolean;
	/** The repositories of the accounts they own, whose inbox, queue, and merge cards are theirs. */
	maintains: ReadonlySet<number>;
}

/** The person's token is gone: they revoked the App, or their refresh token expired. They must sign in again. */
export class SignedOut extends Error {}

/** The App, or null on a fresh deployment. */
export async function loadApp(env: Env): Promise<App | null> {
	const row = await env.DB.prepare("SELECT client_id, client_secret, seed_hash FROM app WHERE id = 1").first<{
		client_id: string;
		client_secret: string;
		seed_hash: string | null;
	}>();
	if (!row) return null;
	return {
		clientId: row.client_id,
		clientSecret: await unseal(env, "app:client_secret", row.client_secret),
		seedHash: row.seed_hash,
	};
}

/**
 * Stores the App GitHub created from the manifest, and returns the seed cookie value:
 * whoever signs in holding it becomes the first admin.
 * Fails if an App is already stored.
 */
export async function storeApp(env: Env, created: github.CreatedApp, now: number): Promise<string> {
	const seed = randomToken();
	await env.DB.prepare(
		`INSERT INTO app (id, app_id, client_id, client_secret, private_key, webhook_secret, seed_hash, created_at)
		VALUES (1, ?, ?, ?, ?, ?, ?, ?)`,
	)
		.bind(
			created.id,
			created.client_id,
			await seal(env, "app:client_secret", created.client_secret),
			await seal(env, "app:private_key", created.pem),
			await seal(env, "app:webhook_secret", created.webhook_secret),
			await sha256(seed),
			now,
		)
		.run();
	return seed;
}

/** Makes the App's creator the first admin, once. Returns false when the seed does not match or was used. */
export async function seed(env: Env, seedCookie: string, user: github.User, now: number): Promise<boolean> {
	const claimed = await env.DB.prepare("UPDATE app SET seed_hash = NULL WHERE id = 1 AND seed_hash = ?")
		.bind(await sha256(seedCookie))
		.run();
	if (claimed.meta.changes !== 1) return false;
	await env.DB.prepare(
		`INSERT INTO people (github_id, login, admin, added_at) VALUES (?, ?, 1, ?)
		ON CONFLICT (github_id) DO UPDATE SET login = excluded.login, admin = 1`,
	)
		.bind(user.id, user.login, now)
		.run();
	return true;
}

/** Records a GitHub user who signed in, the first time or again, refreshing their login. */
export async function join(env: Env, user: github.User, now: number): Promise<void> {
	await env.DB.prepare(
		`INSERT INTO people (github_id, login, added_at) VALUES (?, ?, ?)
		ON CONFLICT (github_id) DO UPDATE SET login = excluded.login`,
	)
		.bind(user.id, user.login, now)
		.run();
}

/** How many people signed in, and the logins of this deployment's admins. */
export async function people(env: Env): Promise<{ total: number; admins: string[] }> {
	const row = await env.DB.prepare(
		`SELECT COUNT(*) AS total, (SELECT json_group_array(login) FROM
			(SELECT login FROM people WHERE admin = 1 ORDER BY login COLLATE NOCASE)) AS admins FROM people`,
	).first<{ total: number; admins: string }>();
	return { total: row?.total ?? 0, admins: JSON.parse(row?.admins ?? "[]") };
}

/**
 * The person with this GitHub id, with the repositories they maintain as last read; null for one never signed in, or in
 * no allowed account and invited to no repository here.
 */
export async function person(env: Env, githubId: number): Promise<Person | null> {
	const row = await env.DB.prepare(
		`SELECT github_id, login, admin, ${ELIGIBLE} AS member, (SELECT json_group_array(r.id) FROM repositories r
			WHERE ${holds(Access.maintain)}) AS maintains
		FROM people WHERE github_id = ?1 AND ${ADMITTED}`,
	)
		.bind(githubId)
		.first<{ github_id: number; login: string; admin: number; member: number; maintains: string }>();
	return (
		row && {
			githubId: row.github_id,
			login: row.login,
			// Running this deployment is a member's alone.
			admin: row.admin === 1 && row.member === 1,
			member: row.member === 1,
			maintains: new Set(JSON.parse(row.maintains) as number[]),
		}
	);
}

// One Durable Object per person is the only writer of their token, so a refresh, a sign-in, and a
// sign-out never interleave: GitHub rotates refresh tokens, and two refreshes racing would lose one.
function tokens(env: Env, githubId: number) {
	return env.TOKENS.get(env.TOKENS.idFromName(String(githubId)));
}

/** A sign-in's freshly issued token, for the person whose browser session it started. */
export interface SignedIn {
	githubId: number;
	/** The session's cookie value. */
	session: string;
	grant: github.Grant;
}

/**
 * Stores a sign-in's token, replacing any older one, while the session it started still exists; false when that session
 * ended, as a sign-out everywhere does, which leaves whatever is stored as it was.
 */
export function storeGrant(env: Env, signedIn: SignedIn, now: number): Promise<boolean> {
	return tokens(env, signedIn.githubId).store(signedIn, now);
}

/**
 * A user access token that acts as the person for at least a few more minutes, refreshing it when needed.
 * Throws SignedOut when the person must sign in again.
 */
export async function userToken(env: Env, githubId: number, now: number): Promise<string> {
	const token = await tokens(env, githubId).token(githubId, now);
	if (token === null) throw new SignedOut();
	return token;
}

/** GitHub refused the person's token although it has not expired: they revoked the App. Signs them out. */
export async function rejected(env: Env, githubId: number, token: string): Promise<never> {
	await tokens(env, githubId).rejected(githubId, token);
	throw new SignedOut();
}

/** Forgets the person's token and sessions, then revokes their authorization of the App on GitHub. */
export function revoke(env: Env, githubId: number, now: number): Promise<void> {
	return tokens(env, githubId).revoke(githubId, now);
}

/** Starts a session for the person and returns its cookie value. */
export async function startSession(env: Env, githubId: number, now: number): Promise<string> {
	const id = randomToken();
	await env.DB.prepare("INSERT INTO sessions (id_hash, github_id, created_at) VALUES (?, ?, ?)")
		.bind(await sha256(id), githubId, now)
		.run();
	return id;
}

/**
 * The person a session cookie belongs to, while they still hold a token that can be refreshed, with their membership
 * read again first when it is stale. Someone confirmed to hold no membership or grant returns null, and one still in
 * doubt throws Unknown.
 */
export async function sessionPerson(env: Env, cookie: string, now: number): Promise<Person | null> {
	const find = async () =>
		env.DB.prepare(
			`SELECT p.github_id, ${READ_AT} AS read_at FROM sessions s
			JOIN people p ON p.github_id = s.github_id
			JOIN tokens t ON t.github_id = s.github_id
			WHERE s.id_hash = ?1 AND s.created_at > ?2 - ?3 AND (t.refresh_expires_at IS NULL OR t.refresh_expires_at > ?2)`,
		)
			.bind(await sha256(cookie), now, SESSION_AGE)
			.first<{ github_id: number; read_at: number | null }>();
	const row = await find();
	if (!row) return null;
	// A read that waited in line may have outlasted the session, which a sign-out everywhere ends meanwhile.
	const checked = (await current(env, row.github_id, row.read_at, now)) ? await find() : row;
	if (!checked) return null;
	const found = await person(env, checked.github_id);
	if (found) return found;
	// Neither a membership nor a grant on record is a refusal only once every account answered recently, and the read
	// that settles it may outlast the session too.
	if (!(await admitted(env, checked.github_id, now)) || !(await find())) return null;
	return person(env, checked.github_id);
}

/**
 * Whether the person holds a membership or a grant, which counts as no only once every account answered recently: their
 * memberships all at once, and their grants under each account they are not a member of. An account whose grants were
 * not listed recently, as for someone just admitted or just leaving one, is read now, at most once per retry while
 * GitHub cannot answer; still unsure, it throws {@link Unknown}.
 */
export async function admitted(env: Env, githubId: number, now: number, review?: ReviewCheck): Promise<boolean> {
	const held = await env.DB.prepare(`SELECT ${ADMITTED} AS admitted`).bind(githubId).first<number>("admitted");
	if (held === 1) return true;
	// Read in one batch, so a concurrent read cannot land between the two.
	const settle = async () => {
		const [state, unsure] = await env.DB.batch([
			env.DB.prepare(
				`SELECT ${ADMITTED} AS admitted, (SELECT members_at FROM people WHERE github_id = ?1) AS members_at`,
			).bind(githubId),
			unsettled(env, githubId, now - ACCESS_AGE),
		]);
		const found = state?.results[0] as { admitted: number; members_at: number | null } | undefined;
		return {
			admitted: found?.admitted === 1,
			settled: found?.members_at != null && found.members_at > now - ACCESS_AGE && (unsure?.results.length ?? 0) === 0,
		};
	};
	let state = await settle();
	if (!state.admitted && !state.settled) {
		await reread(env, githubId, now - 1, now, [], Access.read, review);
		state = await settle();
	}
	if (state.admitted) return true;
	if (!state.settled) throw new Unknown();
	return false;
}

/** The statement ending every session of the person, for a batch that ends what else they hold with it. */
export function endSessions(env: Env, githubId: number): D1PreparedStatement {
	return env.DB.prepare("DELETE FROM sessions WHERE github_id = ?").bind(githubId);
}

/** Ends one session. */
export async function endSession(env: Env, cookie: string): Promise<void> {
	await env.DB.prepare("DELETE FROM sessions WHERE id_hash = ?")
		.bind(await sha256(cookie))
		.run();
}

/**
 * Reads the person's membership in each allowed account, as GitHub says, now. Throws when GitHub could not say, which
 * leaves the membership last read until {@link MEMBERSHIP_GRACE} passes.
 */
export function readable(env: Env, githubId: number, now: number): Promise<void> {
	return tokens(env, githubId).readable(githubId, now);
}

/**
 * Reads the person's membership and grants again when `readAt`, when both were last read in full ({@link READ_AT}), is
 * older than {@link ACCESS_AGE}. A failed read is tried again after {@link ACCESS_RETRY}, so a GitHub outage costs one
 * attempt per person a minute, never one per request. True when it tried.
 */
export async function current(
	env: Env,
	githubId: number,
	readAt: number | null,
	now: number,
	review?: ReviewCheck,
): Promise<boolean> {
	if (readAt !== null && readAt > now - ACCESS_AGE) return false;
	await reread(env, githubId, review ? now - 1 : now - ACCESS_AGE, now, [], Access.read, review);
	return true;
}

/**
 * Reads the person's membership again unless a read since `after` already did, for a step that must not act on one up to
 * {@link ACCESS_AGE} old. A failed read keeps what was last read until {@link MEMBERSHIP_GRACE} passes. True when the
 * membership now stands on a read since `after`, so a step that needs one can refuse on false. Given the
 * `repositories` the step is about, it is enough that each has, since `after`, its account's membership confirmed or,
 * below `level` maintain, the person's grant of at least `level` on it: a step that writes never stands on a fresh read
 * grant beside a stale membership, nor one that maintains on any grant.
 */
export async function reread(
	env: Env,
	githubId: number,
	after: number,
	now: number,
	repositories: number[] = [],
	level: Access = Access.read,
	review?: ReviewCheck,
): Promise<boolean> {
	if (review) {
		if (review.result === undefined) {
			// An older Tokens object cannot charge the uploader. It must never refresh on the internal budget.
			const reader: Pick<Tokens, "fresh"> & Partial<Pick<Tokens, "reviewMembership">> = tokens(env, githubId);
			try {
				review.result = await reader.reviewMembership?.(githubId, after, now);
			} catch {
				throw new Unknown();
			}
			if (review.result === undefined) throw new Unknown();
		}
	} else {
		try {
			await tokens(env, githubId).fresh(githubId, after, now);
		} catch (err) {
			console.error("reading membership failed:", err);
			await env.DB.batch(lapse(env, githubId, now));
		}
	}
	const refreshed = review?.result;
	const at = await env.DB.prepare(`SELECT ${READ_AT} AS read_at FROM people p WHERE github_id = ?`)
		.bind(githubId)
		.first<number | null>("read_at");
	if (at !== null && at > after) return true;
	if (repositories.length === 0) {
		if (!refreshed?.refused.length) return false;
		// A bearer needs one confirmed membership or grant, regardless of which other accounts could be read.
		const eligible = await env.DB.prepare(
			`SELECT 1 FROM org_memberships WHERE github_id = ?1 AND checked_at > ?2
			UNION ALL SELECT 1 FROM repo_grants g JOIN accounts a ON a.github_id = g.account_id
				WHERE g.github_id = ?1 AND g.checked_at > ?2
			LIMIT 1`,
		)
			.bind(githubId, after)
			.first();
		if (eligible === null) throw new Unknown(Math.max(...refreshed.refused.map(({ retryAfter }) => retryAfter)));
		return true;
	}
	// An account GitHub could not answer for holds the step up only if it is one the step depends on: it stands when each
	// of `repositories` has its account's membership, or below `level` maintain the person's grant of at least `level` on
	// it, confirmed since `after`, whatever another account's read did.
	const { results: unconfirmed } = await env.DB.prepare(
		`SELECT i.account_id FROM repositories r JOIN installations i ON i.id = r.installation_id
		WHERE r.id IN (SELECT value FROM json_each(?1)) AND r.id > 0
			AND NOT EXISTS (SELECT 1 FROM org_memberships m WHERE m.github_id = ?2 AND m.account_id = i.account_id
				AND m.checked_at > ?3)
			AND NOT EXISTS (SELECT 1 FROM repo_grants g WHERE g.github_id = ?2 AND g.repository_id = r.id
				AND g.account_id = i.account_id
				AND g.checked_at > ?3 AND g.level >= ?4 AND ?4 < ${Access.maintain})
			AND NOT EXISTS (SELECT 1 FROM json_each(?5) answered WHERE answered.value = i.account_id)`,
	)
		.bind(JSON.stringify(repositories), githubId, after, level, JSON.stringify(refreshed?.answered ?? []))
		.all<{ account_id: number | null }>();
	const waits = refreshed?.refused.filter(({ accountId }) => unconfirmed.some((row) => row.account_id === accountId));
	if (waits?.length) throw new Unknown(Math.max(...waits.map(({ retryAfter }) => retryAfter)));
	return unconfirmed.length === 0;
}

/**
 * The statement finding whether an allowed account may hold the person without a row saying so: one with an
 * installation that their last membership read had no answer from, while a retry is pending, that they hold no row in.
 * A row when so.
 */
export function doubted(env: Env, githubId: number): D1PreparedStatement {
	return env.DB.prepare(
		`SELECT 1 FROM people p JOIN accounts a
		WHERE p.github_id = ?1 AND p.members_retry_at IS NOT NULL
			AND EXISTS (SELECT 1 FROM installations i WHERE i.account_id = a.github_id)
			AND NOT (json_extract(p.members_answered, '$.retry') IS p.members_retry_at
				AND a.github_id IN (SELECT value FROM json_each(p.members_answered, '$.accounts')))
			AND NOT EXISTS (SELECT 1 FROM org_memberships m WHERE m.github_id = ?1 AND m.account_id = a.github_id)
		LIMIT 1`,
	).bind(githubId);
}

/**
 * The statement finding whether an installed allowed account may have granted the person a repository no row says: one
 * they hold no membership row in whose grants were not listed in full since `since`. A row when so. The same accounts
 * `lookup` in src/members.ts lists grants under, so an account it never lists is never unsettled.
 */
export function unsettled(env: Env, githubId: number, since: number): D1PreparedStatement {
	return env.DB.prepare(
		`SELECT 1 FROM accounts a
		WHERE EXISTS (SELECT 1 FROM installations i WHERE i.account_id = a.github_id AND i.id > 0)
			AND NOT EXISTS (SELECT 1 FROM org_memberships m WHERE m.github_id = ?1 AND m.account_id = a.github_id)
			AND NOT EXISTS (SELECT 1 FROM account_reads r WHERE r.github_id = ?1 AND r.account_id = a.github_id
				AND r.grants_at > ?2)
		LIMIT 1`,
	).bind(githubId, since);
}

/**
 * The statements recording that a read of the person's membership failed, ending what GitHub last confirmed more than
 * {@link MEMBERSHIP_GRACE} ago, as {@link expire} says. An ordinary failure waits {@link ACCESS_RETRY} before the next read.
 */
export function lapse(env: Env, githubId: number, now: number, backoff = true): D1PreparedStatement[] {
	return [
		...expire(env, githubId, now),
		...(backoff
			? [
					env.DB.prepare("UPDATE people SET members_retry_at = ? WHERE github_id = ?").bind(
						now + ACCESS_RETRY,
						githubId,
					),
				]
			: []),
	];
}

/** The statements ending the person's memberships and grants GitHub last confirmed more than {@link MEMBERSHIP_GRACE} ago. */
export function expire(env: Env, githubId: number, now: number): D1PreparedStatement[] {
	return [
		env.DB.prepare("DELETE FROM org_memberships WHERE github_id = ? AND checked_at <= ?").bind(
			githubId,
			now - MEMBERSHIP_GRACE,
		),
		env.DB.prepare("DELETE FROM repo_grants WHERE github_id = ? AND checked_at <= ?").bind(
			githubId,
			now - MEMBERSHIP_GRACE,
		),
	];
}

/**
 * Membership could not be confirmed in time. A 503 with `Retry-After` lets the caller try again with the same credentials.
 */
export class Unknown extends Error {
	constructor(readonly retryAfter: number = ACCESS_RETRY / 1000) {
		super(
			"GitHub could not confirm which of our organizations this token's holder belongs to just now; try again shortly.",
		);
	}
}
