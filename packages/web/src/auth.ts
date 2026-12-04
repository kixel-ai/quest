import { Access, holds } from "./access";
import { randomToken, seal, sha256, unseal } from "./crypto";
import type * as github from "./github";
import * as members from "./members";
import type { ReviewMembership, Tokens } from "./tokens";

/** How long a session lasts: about the refresh token's six months, and it ends sooner if the token does. */
export const SESSION_AGE = 180 * 24 * 60 * 60 * 1000;

/**
 * How long an organization membership is trusted before the person's next request reads it again. GitHub sends this App
 * no webhook when membership changes, so this is how long a removed member can still act.
 */
export const ACCESS_AGE = 15 * 60 * 1000;

/** How soon an account is asked about a person's membership again after it could not answer. */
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

/** The stored App, with its OAuth credentials opened. */
export interface App extends github.Client {
	seedHash: string | null;
}

/** A signed-in person. */
export interface Person {
	githubId: number;
	login: string;
	/** Runs this deployment: its People and Repositories pages. Only holds while they belong to an allowed account. */
	admin: boolean;
	/** Whether they belong to an allowed account, which unlocks dashboards, stats, and repository access. */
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

/** The columns of person `p` a {@link Person} is read from, with whether they are in an allowed account. */
const PERSON = `p.github_id, p.login, p.admin, EXISTS (SELECT 1 FROM org_memberships WHERE github_id = p.github_id) AS eligible,
	(SELECT json_group_array(r.id) FROM repositories r WHERE ${holds(Access.maintain, "p.github_id")}) AS maintains`;

type PersonRow = { github_id: number; login: string; admin: number; eligible: number; maintains: string };

/** The person a {@link PERSON} row reads, or null when no row exists. */
function personOf(row: PersonRow | null): Person | null {
	if (!row) return null;
	const member = row.eligible === 1;
	return {
		githubId: row.github_id,
		login: row.login,
		admin: member && row.admin === 1,
		member,
		maintains: new Set(JSON.parse(row.maintains) as number[]),
	};
}

/**
 * The person with this GitHub id, with whether they belong to an allowed account and the repositories they maintain as
 * last read; null for one never signed in.
 */
export async function person(env: Env, githubId: number): Promise<Person | null> {
	return personOf(await env.DB.prepare(`SELECT ${PERSON} FROM people p WHERE p.github_id = ?1`).bind(githubId).first());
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
 * read again first when it is stale. A confirmed nonmember returns a {@link Person} with `member: false` without
 * periodic GitHub membership reads. When membership is still in doubt, throws {@link Unknown} unless `allowUnknown` is
 * set (for identity-only routes such as `/login`, `/tokens`, and sign-out), which returns `member: false, admin: false`.
 */
export async function sessionPerson(
	env: Env,
	cookie: string,
	now: number,
	options: { allowUnknown?: boolean } = {},
): Promise<Person | null> {
	const hash = await sha256(cookie);
	// The session and its person in one read, which an up-to-date membership or confirmed nonmember needs no other.
	const find = async () =>
		env.DB.prepare(
			`SELECT ${PERSON}, p.members_at, ${failing("p.github_id")} AS failing FROM sessions s
			JOIN people p ON p.github_id = s.github_id
			JOIN tokens t ON t.github_id = s.github_id
			WHERE s.id_hash = ?1 AND s.created_at > ?2 - ?3 AND (t.refresh_expires_at IS NULL OR t.refresh_expires_at > ?2)`,
		)
			.bind(hash, now, SESSION_AGE)
			.first<PersonRow & { members_at: number | null; failing: number }>();
	const row = await find();
	if (!row) return null;
	// A read that waited in line may have outlasted the session, which a sign-out everywhere ends meanwhile, and changed
	// what they hold.
	const checked = (await settle(env, row.github_id, row.eligible === 1, row.members_at, row.failing === 1, now))
		? await find()
		: row;
	if (!checked) return null;
	const found = personOf(checked);
	if (!found) return null;
	const unknown = !found.member && (checked.members_at === null || checked.failing === 1);
	if (unknown && !options.allowUnknown) throw new Unknown();
	return found;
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
 * Reads the person's membership again when `membersAt`, when it was last read in full, is older than {@link ACCESS_AGE}.
 * An account that failed is asked again after {@link ACCESS_RETRY}, so a GitHub outage costs one attempt per person and
 * account a minute, never one per request. True when it tried.
 */
export async function current(
	env: Env,
	githubId: number,
	membersAt: number | null,
	now: number,
	review?: ReviewCheck,
): Promise<boolean> {
	if (membersAt !== null && membersAt > now - ACCESS_AGE) return false;
	await reread(env, githubId, review ? now - 1 : now - ACCESS_AGE, now, [], review);
	return true;
}

/**
 * Refreshes a person's membership when needed: for members whose read is stale, for anyone never checked in full, or
 * when an installed allowed account has a failed read waiting to retry. Confirmed nonmembers trigger no periodic GitHub
 * membership reads and pick up newly granted org membership on their next sign-in. Returns true when a refresh ran.
 */
export async function settle(
	env: Env,
	githubId: number,
	eligible: boolean,
	membersAt: number | null,
	isFailing: boolean,
	now: number,
	review?: ReviewCheck,
): Promise<boolean> {
	if (!eligible && membersAt !== null && !isFailing) return false;
	if (await current(env, githubId, membersAt, now, review)) return true;
	if (!isFailing || review) return false;
	const { results } = await env.DB.prepare(
		`SELECT r.account_id FROM membership_reads r
		WHERE r.github_id = ?1 AND r.retry_at IS NOT NULL AND r.retry_at <= ?2
			AND r.account_id IN (SELECT github_id FROM accounts)
			AND EXISTS (SELECT 1 FROM installations i WHERE i.account_id = r.account_id)`,
	)
		.bind(githubId, now)
		.all<{ account_id: number }>();
	if (results.length === 0) return false;
	await refresh(
		env,
		githubId,
		now - 1,
		now,
		results.map((r) => r.account_id),
	);
	return true;
}

/** The accounts owning the indexed repositories among the JSON array of ids `?1`. */
const OWNERS = `SELECT DISTINCT i.account_id FROM repositories r JOIN installations i ON i.id = r.installation_id
	WHERE r.id IN (SELECT value FROM json_each(?1))`;

/**
 * Reads the person's membership in `accounts`, or in every installed account, unless a read since `after` already did or
 * the account is backing off a failed read. A failure is recorded, never thrown.
 */
export async function refresh(
	env: Env,
	githubId: number,
	after: number,
	now: number,
	accounts?: readonly number[],
): Promise<void> {
	// An older Tokens object ignores `accounts` and reads every account under the person's one backoff, as it did.
	const reader: { fresh(githubId: number, after: number, now: number, accounts?: readonly number[]): Promise<void> } =
		tokens(env, githubId);
	try {
		await reader.fresh(githubId, after, now, accounts);
	} catch (err) {
		console.error("reading membership failed:", err);
		await env.DB.batch(lapse(env, githubId, now, accounts));
	}
}

/**
 * Reads the person's membership again unless a read since `after` already did, for a step that must not act on one up to
 * {@link ACCESS_AGE} old. A failed read keeps what was last read until {@link MEMBERSHIP_GRACE} passes. True when the
 * membership now stands on a read since `after`, so a step that needs one can refuse on false. Given the
 * `repositories` the step is about, a read of just their accounts since `after` is enough.
 */
export async function reread(
	env: Env,
	githubId: number,
	after: number,
	now: number,
	repositories: number[] = [],
	review?: ReviewCheck,
): Promise<boolean> {
	// A step about some repositories needs only their owners read, so another account's backoff holds nothing up.
	let owners: number[] = [];
	if (repositories.length > 0) {
		const { results } = await env.DB.prepare(OWNERS).bind(JSON.stringify(repositories)).all<{ account_id: number }>();
		owners = results.map((row) => row.account_id);
	}
	if (review) {
		if (review.result === undefined) {
			// An older Tokens object cannot charge the uploader. It must never refresh on the internal budget.
			// One without `accounts` reads every account, as it did.
			const reader: Pick<Tokens, "fresh"> & {
				reviewMembership?(
					githubId: number,
					after: number,
					now: number,
					accounts?: readonly number[],
				): Promise<ReviewMembership | null>;
			} = tokens(env, githubId);
			try {
				review.result = await reader.reviewMembership?.(
					githubId,
					after,
					now,
					repositories.length > 0 ? owners : undefined,
				);
			} catch {
				throw new Unknown();
			}
			if (review.result === undefined) throw new Unknown();
		}
	} else await refresh(env, githubId, after, now, repositories.length > 0 ? owners : undefined);
	const refreshed = review?.result;
	const at = await env.DB.prepare("SELECT members_at FROM people WHERE github_id = ?")
		.bind(githubId)
		.first<number | null>("members_at");
	if (at !== null && at > after) return true;
	if (repositories.length === 0) {
		if (!refreshed?.refused.length) return false;
		// A bearer needs one confirmed membership, regardless of which other accounts could be read.
		const eligible = await env.DB.prepare(
			"SELECT 1 FROM org_memberships WHERE github_id = ? AND checked_at > ? LIMIT 1",
		)
			.bind(githubId, after)
			.first();
		if (eligible === null) throw new Unknown(Math.max(...refreshed.refused.map(({ retryAfter }) => retryAfter)));
		return true;
	}
	// An account GitHub could not answer for holds the step up only if it is one the step depends on: it stands when each
	// account that owns one of `repositories` answered since `after`, member or not, whatever another account's read did.
	// The review's own answers count too, since an older Tokens object records none in `membership_reads`.
	// The owners are found again, so a repository that moved to another account meanwhile is judged by its new one.
	const { results: unconfirmed } = await env.DB.prepare(
		`SELECT a.account_id FROM (${OWNERS}) a
		WHERE NOT EXISTS (SELECT 1 FROM org_memberships m WHERE m.github_id = ?2 AND m.account_id = a.account_id
			AND m.checked_at > ?3)
		AND NOT EXISTS (SELECT 1 FROM membership_reads r WHERE r.github_id = ?2 AND r.account_id = a.account_id
			AND r.read_at > ?3 AND r.retry_at IS NULL)
		AND NOT EXISTS (SELECT 1 FROM json_each(?4) answered WHERE answered.value = a.account_id)`,
	)
		.bind(JSON.stringify(repositories), githubId, after, JSON.stringify(refreshed?.answered ?? []))
		.all<{ account_id: number | null }>();
	const waits = refreshed?.refused.filter(({ accountId }) => unconfirmed.some((row) => row.account_id === accountId));
	if (waits?.length) throw new Unknown(Math.max(...waits.map(({ retryAfter }) => retryAfter)));
	return unconfirmed.length === 0;
}

/** Whether any allowed installed account has a failed membership read waiting to retry for `person`. */
export function failing(person = "?1"): string {
	return `EXISTS (SELECT 1 FROM membership_reads r
		WHERE r.github_id = ${person} AND r.retry_at IS NOT NULL
			AND r.account_id IN (SELECT github_id FROM accounts)
			AND EXISTS (SELECT 1 FROM installations i WHERE i.account_id = r.account_id))`;
}

/**
 * The statement finding the allowed accounts that may hold the person without a row saying so: each with an
 * installation that never answered for them, or failed since it last did, that they hold no row in, by `account_id`.
 */
export function doubted(env: Env, githubId: number): D1PreparedStatement {
	return env.DB.prepare(
		`SELECT a.github_id AS account_id FROM accounts a
		WHERE EXISTS (SELECT 1 FROM installations i WHERE i.account_id = a.github_id)
			AND NOT EXISTS (SELECT 1 FROM membership_reads r WHERE r.github_id = ?1 AND r.account_id = a.github_id
				AND r.read_at IS NOT NULL AND r.retry_at IS NULL)
			AND NOT EXISTS (SELECT 1 FROM org_memberships m WHERE m.github_id = ?1 AND m.account_id = a.github_id)
			-- An older Tokens object records a partial read only in the person-wide columns, which this Worker keeps
			-- listing no account whose own retry is the latest.
			AND NOT EXISTS (SELECT 1 FROM people p WHERE p.github_id = ?1
				AND json_extract(p.members_answered, '$.retry') IS p.members_retry_at
				AND a.github_id IN (SELECT value FROM json_each(p.members_answered, '$.accounts'))
				AND p.members_retry_at > coalesce((SELECT r.retry_at FROM membership_reads r
					WHERE r.github_id = ?1 AND r.account_id = a.github_id), 0))`,
	).bind(githubId);
}

/** The statement ending each membership of the person GitHub last confirmed more than {@link MEMBERSHIP_GRACE} ago. */
export function expire(env: Env, githubId: number, now: number): D1PreparedStatement {
	return env.DB.prepare("DELETE FROM org_memberships WHERE github_id = ? AND checked_at <= ?").bind(
		githubId,
		now - MEMBERSHIP_GRACE,
	);
}

/**
 * The statements recording that a read of the person's membership in `accounts`, or in every installed account, failed
 * whole: each waits {@link ACCESS_RETRY} before it is asked again, and a membership GitHub last confirmed more than
 * {@link MEMBERSHIP_GRACE} ago ends.
 */
export function lapse(env: Env, githubId: number, now: number, accounts?: readonly number[]): D1PreparedStatement[] {
	return [
		expire(env, githubId, now),
		env.DB.prepare(
			`INSERT INTO membership_reads (github_id, account_id, read_at, retry_at)
			SELECT ?1, a.github_id, NULL, ?2 FROM accounts a
			WHERE EXISTS (SELECT 1 FROM installations i WHERE i.account_id = a.github_id)
				AND (?3 IS NULL OR a.github_id IN (SELECT value FROM json_each(?3)))
				AND EXISTS (SELECT 1 FROM people WHERE github_id = ?1)
			ON CONFLICT (github_id, account_id) DO UPDATE SET retry_at = ?2`,
		).bind(githubId, now + ACCESS_RETRY, accounts === undefined ? null : JSON.stringify(accounts)),
		...members.legacy(env, githubId),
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
