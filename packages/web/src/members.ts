import { ADMIN } from "./access";
import { GitHubError } from "./github";
import { installationClient } from "./installation";
import { charged, Refused } from "./spend";

// Who belongs to an allowed account, as GitHub's organization memberships say, read with the account's installation
// (which needs the App's `Members: read` permission, so a private member shows too).

/** A person's role in one allowed account, by its GitHub id. */
export interface Membership {
	accountId: number;
	role: "member" | typeof ADMIN;
}

/**
 * What reading a person's memberships found: each account GitHub answered for on its own, and each it could not. An
 * installed account the read was not asked about is in none of these.
 */
export interface Read {
	/** The accounts the person belongs to, with their role. */
	found: Membership[];
	/** The accounts GitHub could not say, as a refused `Members: read` permission cannot, by id. */
	failed: { accountId: number; error: unknown }[];
	/** Every account with an installation that answered, member or not, by id. */
	answered: number[];
	/** The login GitHub gives the person's id now, which is not the one stored after a rename; null when not asked. */
	login: string | null;
}

/**
 * The person's membership in each allowed account: an organization's active members and owners, and the person whose
 * own account it is, as its owner. Each account is settled on its own, so one that cannot be read leaves the others'
 * answers standing. Empty for no one this site serves. Given `only`, asks no other installed account; an account without an
 * installation needs no asking, so it is always settled.
 */
export async function lookup(
	env: Env,
	user: { id: number; login: string },
	now: number,
	review?: true,
	only?: readonly number[],
): Promise<Read> {
	const { results: all } = await env.DB.prepare(
		`SELECT a.github_id, a.login, (SELECT MIN(i.id) FROM installations i WHERE i.account_id = a.github_id) AS installation
		FROM accounts a`,
	).all<{ github_id: number; login: string; installation: number | null }>();
	const results = all.filter((a) => a.installation === null || only === undefined || only.includes(a.github_id));
	return charged(env, review ? { asker: user.id, review, members: true } : "members", async () => {
		// Asked for by id, since a person's stored login is the one they signed in with, which they may have renamed, and
		// another account may bear it now.
		const named = async (): Promise<string> => {
			let last: unknown = null;
			// The installations being asked first, so one this read skips cannot hold it up.
			const asking = (a: (typeof all)[number]) => (only === undefined || only.includes(a.github_id) ? 0 : 1);
			for (const account of all.toSorted((a, b) => asking(a) - asking(b))) {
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
		return { found, failed, answered, login };
	});
}

/**
 * The statements recording what a read found: each account it answered for is made exactly what it said, confirmed now,
 * and an account it could not read, or did not ask, keeps its row and when it was confirmed. An account that failed waits
 * until `retryAt` before it is asked again, and stays in doubt until one answers; one a quota refused keeps its backoff,
 * since the refusal says when to retry. The membership is current, `members_at`, once every installed account's last
 * answer stands, as of the oldest of them. An account no longer allowed holds no one.
 */
export function record(env: Env, githubId: number, read: Read, now: number, retryAt: number): D1PreparedStatement[] {
	const answered = JSON.stringify(read.answered);
	const failed = JSON.stringify(read.failed.flatMap((f) => (f.error instanceof Refused ? [] : [f.accountId])));
	return [
		env.DB.prepare(
			`DELETE FROM org_memberships WHERE github_id = ?1 AND (account_id IN (SELECT value FROM json_each(?2))
				OR NOT EXISTS (SELECT 1 FROM installations i WHERE i.account_id = org_memberships.account_id)
				OR account_id NOT IN (SELECT github_id FROM accounts))`,
		).bind(githubId, answered),
		// Only while the account is still allowed, so a read that raced its removal restores nothing.
		...read.found.map((m) =>
			env.DB.prepare(
				`INSERT INTO org_memberships (github_id, account_id, role, checked_at)
				SELECT ?1, ?2, ?3, ?4 WHERE EXISTS (SELECT 1 FROM accounts WHERE github_id = ?2)
				ON CONFLICT (github_id, account_id) DO UPDATE SET role = ?3, checked_at = ?4`,
			).bind(githubId, m.accountId, m.role, now),
		),
		env.DB.prepare(
			// An account that lost its installation is asked afresh once it has one again.
			`DELETE FROM membership_reads WHERE github_id = ? AND (account_id NOT IN (SELECT github_id FROM accounts)
				OR NOT EXISTS (SELECT 1 FROM installations i WHERE i.account_id = membership_reads.account_id))`,
		).bind(githubId),
		env.DB.prepare(
			`INSERT INTO membership_reads (github_id, account_id, read_at, retry_at)
			SELECT ?1, value, ?3, NULL FROM json_each(?2) WHERE value IN (SELECT github_id FROM accounts)
			ON CONFLICT (github_id, account_id) DO UPDATE SET read_at = ?3, retry_at = NULL`,
		).bind(githubId, answered, now),
		env.DB.prepare(
			`INSERT INTO membership_reads (github_id, account_id, read_at, retry_at)
			SELECT ?1, value, NULL, ?3 FROM json_each(?2) WHERE value IN (SELECT github_id FROM accounts)
			ON CONFLICT (github_id, account_id) DO UPDATE SET retry_at = ?3`,
		).bind(githubId, failed, retryAt),
		env.DB.prepare(
			`UPDATE people SET login = coalesce(?2, login),
				members_at = CASE WHEN NOT EXISTS (${unsettled}) THEN max(coalesce((${oldest}), ?3), coalesce(members_at, 0))
					ELSE members_at END
			WHERE github_id = ?1`,
		).bind(githubId, read.login, now),
		...legacy(env, githubId),
	];
}

/** An installed account whose last answer for person `?1` does not stand: never read, or failed since. */
const unsettled = `SELECT 1 FROM accounts a WHERE EXISTS (SELECT 1 FROM installations i WHERE i.account_id = a.github_id)
	AND NOT EXISTS (SELECT 1 FROM membership_reads r WHERE r.github_id = ?1 AND r.account_id = a.github_id
		AND r.read_at IS NOT NULL AND r.retry_at IS NULL)`;

/** When the installed account that answered for person `?1` least recently did. */
const oldest = `SELECT MIN(r.read_at) FROM membership_reads r WHERE r.github_id = ?1
	AND EXISTS (SELECT 1 FROM installations i WHERE i.account_id = r.account_id)
	AND r.account_id IN (SELECT github_id FROM accounts)`;

/**
 * The statement keeping the person-wide `members_retry_at` and `members_answered` that a Worker one deploy back reads,
 * from `membership_reads`: the latest pending retry of an installed account, and the accounts whose last answer stands,
 * tagged with it.
 */
export function legacy(env: Env, githubId: number): D1PreparedStatement[] {
	const failing = `FROM membership_reads r WHERE r.github_id = ?1 AND r.retry_at IS NOT NULL
		AND r.account_id IN (SELECT github_id FROM accounts)
		AND EXISTS (SELECT 1 FROM installations i WHERE i.account_id = r.account_id)`;
	return [
		env.DB.prepare(
			`UPDATE people SET
				members_retry_at = (SELECT MAX(r.retry_at) ${failing}),
				members_answered = (SELECT json_object('retry', MAX(r.retry_at), 'accounts', json((
						SELECT json_group_array(s.account_id) FROM membership_reads s WHERE s.github_id = ?1
							AND s.read_at IS NOT NULL AND s.retry_at IS NULL)))
					${failing} HAVING MAX(r.retry_at) IS NOT NULL)
			WHERE github_id = ?1`,
		).bind(githubId),
	];
}
