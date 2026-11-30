import { ADMIN } from "./access";
import { expire } from "./auth";
import { Api, GitHubError } from "./github";
import { installationClient } from "./installation";
import { charged, Refused } from "./spend";

// Who belongs to an allowed account, as GitHub's organization memberships say, read with the account's installation
// (which needs the App's `Members: read` permission, so a private member shows too), and which repositories under an
// account they are not a member of they were invited to as outside collaborators, read with their own token so it spends
// their limit and works the same for a personal account, which has no members.

/** A person's role in one allowed account, by its GitHub id. */
export interface Membership {
	accountId: number;
	role: "member" | typeof ADMIN;
}

/**
 * An outside collaborator's access to one repository, by its GitHub id, under the allowed account GitHub listed it under:
 * 1 to read, 2 to write.
 */
export interface Grant {
	repositoryId: number;
	accountId: number;
	level: 1 | 2;
}

/** Which halves of a person's access a read asks GitHub about; one left out keeps what was last read of it. */
export interface Halves {
	members: boolean;
	grants: boolean;
}

/** What reading a person's memberships found: each account GitHub answered for on its own, and each it could not. */
export interface Read {
	/** The halves GitHub was asked about; one it was not keeps its rows, stamp, and retry as they stand. */
	halves: Halves;
	/** The accounts the person belongs to, with their role. */
	found: Membership[];
	/** The repositories they were invited to under the allowed accounts they do not belong to, indexed or not. */
	grants: Grant[];
	/**
	 * The accounts whose grants GitHub could not list, by id, whose rows stand meanwhile. Apart from `failed`, so a
	 * membership GitHub did answer for, a removal included, takes effect whatever the person's own token did.
	 */
	grantsFailed: { accountId: number; error: unknown }[];
	/**
	 * The allowed accounts they are not a member of whose grants were listed in full, none included, by id: each that is
	 * not in `found` or `grantsFailed`.
	 */
	grantsListed: number[];
	/** The accounts GitHub could not say about membership, as a refused `Members: read` permission cannot, by id. */
	failed: { accountId: number; error: unknown }[];
	/** Every account with an installation that answered, member or not, by id. */
	answered: number[];
	/** The login GitHub gives the person's id now, which is not the one stored after a rename; null when not asked. */
	login: string | null;
}

/**
 * The person's membership in each allowed account: an organization's active members and owners, and the person whose
 * own account it is, as its owner. Each account is settled on its own, so one that cannot be read leaves the others'
 * answers standing. With the person's GitHub `token`, also their grants under each allowed account they are not a
 * member of; with none, as for someone whose sign-in here lapsed, they hold none. Empty for no one this site serves.
 * Only the `halves` asked for are read: without memberships, grants are listed beside the memberships on record.
 */
export async function lookup(
	env: Env,
	user: { id: number; login: string },
	now: number,
	token: () => Promise<string | null>,
	review?: true,
	halves: Halves = { members: true, grants: true },
): Promise<Read> {
	const read = halves.members ? await memberships(env, user, now, review) : await recorded(env, user.id);
	read.halves = halves;
	if (halves.grants) await grants(env, read, token);
	return read;
}

/** The memberships on record for the person, standing in for a read of them. */
async function recorded(env: Env, githubId: number): Promise<Read> {
	const { results } = await env.DB.prepare("SELECT account_id, role FROM org_memberships WHERE github_id = ?")
		.bind(githubId)
		.all<{ account_id: number; role: Membership["role"] }>();
	const found = results.map((row) => ({ accountId: row.account_id, role: row.role }));
	return { ...empty(), found };
}

/** A read that found nothing and asked GitHub about nothing. */
function empty(): Read {
	return {
		halves: { members: false, grants: false },
		found: [],
		grants: [],
		grantsFailed: [],
		grantsListed: [],
		failed: [],
		answered: [],
		login: null,
	};
}

/** Fills in {@link lookup}'s grants, under each allowed account `read` did not find the person a member of. */
async function grants(env: Env, read: Read, token: () => Promise<string | null>): Promise<void> {
	const { results } = await env.DB.prepare(
		"SELECT github_id FROM accounts WHERE github_id NOT IN (SELECT value FROM json_each(?1))",
	)
		.bind(JSON.stringify(read.found.map((m) => m.accountId)))
		.all<{ github_id: number }>();
	const wanted = new Set(results.map((row) => row.github_id));
	await list(read, wanted, token);
	const failed = new Set(read.grantsFailed.map((f) => f.accountId));
	read.grantsListed = [...wanted].filter((id) => !failed.has(id));
}

/**
 * Lists the person's grants in each of the App's installations GitHub says they reach on a `wanted` account, every
 * repository it lists there, as GitHub says it.
 */
async function list(read: Read, wanted: Set<number>, token: () => Promise<string | null>): Promise<void> {
	if (wanted.size === 0) return;
	const failed = (accountId: number, error: unknown) => read.grantsFailed.push({ accountId, error });
	let api: Api;
	let reached: { id: number; account: { id: number } }[];
	try {
		const held = await token();
		if (held === null) return;
		api = new Api(held);
		// Only the installations they reach, so a person costs one request plus one per installation they can see.
		const listed = await api.all<{ id: number; account: { id: number } }>(
			"/user/installations?per_page=100",
			"installations",
		);
		reached = listed.items.filter((i) => wanted.has(i.account.id));
	} catch (err) {
		// GitHub refusing a token that has not expired means the person revoked the App, so they hold nothing here until
		// they sign in again; anything else leaves every grant unknown.
		if (err instanceof GitHubError && err.status === 401) return;
		for (const accountId of wanted) failed(accountId, err);
		return;
	}
	await Promise.all(
		reached.map(async (installation) => {
			try {
				const path = `/user/installations/${installation.id}/repositories?per_page=100`;
				const listed = (await api.all<{ id: number; permissions?: Permissions }>(path, "repositories")).items;
				for (const repo of listed)
					read.grants.push({
						repositoryId: repo.id,
						accountId: installation.account.id,
						level: level(repo.permissions),
					});
			} catch (err) {
				// A 404 is an installation they reach nothing in; anything else leaves their grants there unknown.
				if (!(err instanceof GitHubError && err.status === 404)) failed(installation.account.id, err);
			}
		}),
	);
}

/** What GitHub says a person may do in a repository it lists to them. */
interface Permissions {
	admin?: boolean;
	maintain?: boolean;
	push?: boolean;
}

/** A collaborator's level: write for GitHub's write, maintain, and admin roles, read for read and triage. */
function level(permissions: Permissions | undefined): 1 | 2 {
	return permissions?.push || permissions?.maintain || permissions?.admin ? 2 : 1;
}

/** {@link lookup}'s memberships alone, read with each account's installation. */
async function memberships(env: Env, user: { id: number; login: string }, now: number, review?: true): Promise<Read> {
	const { results } = await env.DB.prepare(
		`SELECT a.github_id, a.login, (SELECT MIN(i.id) FROM installations i WHERE i.account_id = a.github_id) AS installation
		FROM accounts a`,
	).all<{ github_id: number; login: string; installation: number | null }>();
	return charged(env, review ? { asker: user.id, review } : "members", async () => {
		// Asked for by id, since a person's stored login is the one they signed in with, which they may have renamed, and
		// another account may bear it now.
		const named = async (): Promise<string> => {
			let last: unknown = null;
			for (const account of results) {
				if (account.installation === null || account.github_id === user.id) continue;
				try {
					const api = await installationClient(env, account.installation, now);
					return (await api.get<{ login: string }>(`/user/${user.id}`)).login;
				} catch (err) {
					// Another installation may answer, as one that is suspended or not yet approved cannot.
					if (!(last instanceof Refused) || (err instanceof Refused && err.retryAfter > last.retryAfter)) last = err;
				}
			}
			if (last !== null) throw last;
			return user.login;
		};
		let login: string | null = null;
		let unnamed: unknown = null;
		try {
			login = await named();
		} catch (err) {
			// Without it no organization can be asked about the right account, but the person's own needs no one's answer.
			unnamed = err;
		}
		const settled = await Promise.allSettled(
			results.map(async (account): Promise<Membership | null> => {
				if (account.github_id === user.id) return { accountId: account.github_id, role: ADMIN };
				// An account without an installation has no repositories to read, and nothing to ask GitHub with.
				if (account.installation === null) return null;
				if (login === null) throw unnamed;
				const api = await installationClient(env, account.installation, now);
				try {
					const path = `/orgs/${encodeURIComponent(account.login)}/memberships/${encodeURIComponent(login)}`;
					const membership = await api.get<{ state: string; role: string; user?: { id?: number } }>(path);
					// Never another account's, which a reused login would name.
					if (membership.user?.id !== undefined && membership.user.id !== user.id) return null;
					if (membership.state !== "active") return null;
					if (membership.role === "admin") return { accountId: account.github_id, role: ADMIN };
					return membership.role === "member" ? { accountId: account.github_id, role: "member" } : null;
				} catch (err) {
					// A user account has no members, and a person outside an organization has no membership.
					if (err instanceof GitHubError && err.status === 404) return null;
					throw err;
				}
			}),
		);
		const found: Membership[] = [];
		const failed: Read["failed"] = [];
		const answered: number[] = [];
		for (const [i, result] of settled.entries()) {
			const accountId = results[i]?.github_id as number;
			if (result.status === "rejected") failed.push({ accountId, error: result.reason });
			else {
				// Not one without an installation, which was never asked, so one indexed later is in doubt until read.
				if (results[i]?.installation != null) answered.push(accountId);
				if (result.value !== null) found.push(result.value);
			}
		}
		return { ...empty(), found, failed, answered, login };
	});
}

/**
 * The statements recording what a read found: each account it answered for is made exactly what it said, confirmed now,
 * and an account it could not read keeps its row and when it was confirmed. Only once every account answered is the read
 * current; otherwise the next attempt waits until `retryAt`, the accounts it did read are kept, tagged with `retryAt`, to
 * say which stand in doubt meanwhile, and whatever GitHub last confirmed more than `MEMBERSHIP_GRACE` ago ends. A null
 * `retryAt` keeps that backoff untouched. An account no longer allowed holds no one. Grants follow the same rule, by the
 * account GitHub listed them under, each account's listing stamped on its own, so neither read's failure holds back what
 * the other said. A half the read left out is not touched.
 */
export function record(
	env: Env,
	githubId: number,
	read: Read,
	now: number,
	retryAt: number | null,
): D1PreparedStatement[] {
	const failed = JSON.stringify(read.failed.map((f) => f.accountId));
	const grantsFailed = JSON.stringify(read.grantsFailed.map((f) => f.accountId));
	return [
		...(read.halves.members ? recordMembers(env, githubId, read, now, failed) : []),
		...(read.halves.grants ? recordGrants(env, githubId, read, now, grantsFailed) : []),
		env.DB.prepare(
			`UPDATE people SET login = coalesce(?2, login),
				members_at = CASE WHEN ?8 AND ?3 = 0 THEN ?4 ELSE members_at END,
				grants_at = CASE WHEN ?9 AND ?7 = 0 THEN ?4 ELSE grants_at END,
				members_retry_at = CASE WHEN NOT ?8 THEN members_retry_at WHEN ?3 = 0 THEN NULL
					ELSE coalesce(?5, members_retry_at) END,
				members_answered = CASE WHEN NOT ?8 THEN members_answered WHEN ?3 = 0 THEN NULL
					ELSE coalesce(?6, members_answered) END,
				grants_retry_at = CASE WHEN NOT ?9 THEN grants_retry_at WHEN ?7 = 0 THEN NULL
					ELSE coalesce(?5, grants_retry_at) END
			WHERE github_id = ?1`,
		).bind(
			githubId,
			read.login,
			read.failed.length,
			now,
			retryAt,
			retryAt === null ? null : JSON.stringify({ retry: retryAt, accounts: read.answered }),
			read.grantsFailed.length,
			read.halves.members ? 1 : 0,
			read.halves.grants ? 1 : 0,
		),
		...(read.failed.length + read.grantsFailed.length > 0 ? expire(env, githubId, now) : []),
	];
}

/** {@link record}'s statements for the memberships a read found. */
function recordMembers(env: Env, githubId: number, read: Read, now: number, failed: string): D1PreparedStatement[] {
	return [
		env.DB.prepare(
			`DELETE FROM org_memberships WHERE github_id = ?1 AND (account_id NOT IN (SELECT value FROM json_each(?2))
				OR account_id NOT IN (SELECT github_id FROM accounts))`,
		).bind(githubId, failed),
		// Only while the account is still allowed, so a read that raced its removal restores nothing.
		...read.found.map((m) =>
			env.DB.prepare(
				`INSERT INTO org_memberships (github_id, account_id, role, checked_at)
				SELECT ?1, ?2, ?3, ?4 WHERE EXISTS (SELECT 1 FROM accounts WHERE github_id = ?2)
				ON CONFLICT (github_id, account_id) DO UPDATE SET role = ?3, checked_at = ?4`,
			).bind(githubId, m.accountId, m.role, now),
		),
	];
}

/** {@link record}'s statements for the grants a read listed. */
function recordGrants(
	env: Env,
	githubId: number,
	read: Read,
	now: number,
	grantsFailed: string,
): D1PreparedStatement[] {
	return [
		// Grants under an account whose grants it could not list stand, as its memberships do, and so does when they were
		// last listed there; the rest are made what it found. An account they belong to now is listed no more, so it
		// loses its stamp, and one they just left has none until its grants are listed. Only under an account still
		// allowed, so a read that raced its removal restores nothing.
		env.DB.prepare(
			"DELETE FROM repo_grants WHERE github_id = ?1 AND account_id NOT IN (SELECT value FROM json_each(?2))",
		).bind(githubId, grantsFailed),
		...read.grants.map((g) =>
			env.DB.prepare(
				`INSERT INTO repo_grants (github_id, repository_id, account_id, level, checked_at)
				SELECT ?1, ?2, ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM accounts WHERE github_id = ?3)
				ON CONFLICT (github_id, repository_id) DO UPDATE SET account_id = ?3, level = ?4, checked_at = ?5`,
			).bind(githubId, g.repositoryId, g.accountId, g.level, now),
		),
		env.DB.prepare(
			"DELETE FROM account_reads WHERE github_id = ?1 AND account_id NOT IN (SELECT value FROM json_each(?2))",
		).bind(githubId, grantsFailed),
		...read.grantsListed.map((accountId) =>
			env.DB.prepare(
				`INSERT INTO account_reads (github_id, account_id, grants_at) SELECT ?1, ?2, ?3
				WHERE EXISTS (SELECT 1 FROM accounts WHERE github_id = ?2)
				ON CONFLICT (github_id, account_id) DO UPDATE SET grants_at = ?3`,
			).bind(githubId, accountId, now),
		),
	];
}
