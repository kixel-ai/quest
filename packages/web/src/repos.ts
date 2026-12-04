import { DurableObject } from "cloudflare:workers";
import * as auth from "./auth";
import { type Api, EVENTS, GitHubError, type RepositoryInfo } from "./github";
import { appClient, credentials, forget, installationClient } from "./installation";
import { notify } from "./live";
import type { Info } from "./repository";
import * as slugs from "./slugs";
import * as spend from "./spend";
import type { Holder } from "./store";
import { FAILURE } from "./visible";

/** How long a webhook delivery's id is remembered, far beyond the days GitHub lets a delivery be redelivered. */
const DELIVERY_RETENTION = 30 * 24 * 60 * 60 * 1000;

/** The repository's Durable Object, the only writer of its rows. */
export function repository(env: Env, id: number) {
	return env.REPOSITORY.get(env.REPOSITORY.idFromName(String(id)));
}

/** The installation's Durable Object, which decides which repositories it indexes. */
export function installation(env: Env, id: number) {
	return env.INSTALLATION.get(env.INSTALLATION.idFromName(String(id)));
}

/** An installation as the App's API returns it. An enterprise's account has a slug instead of a login. */
interface Installed {
	id: number;
	account: { id: number; login?: string; slug?: string };
	target_type: string;
	created_at: string;
	suspended_at: string | null;
}

/** The account types the allow-list holds; an enterprise's ids are another id space, so none is ever allowed. */
const ALLOWABLE = ["User", "Organization"];

/**
 * One installation of the App, and the gate every request on its token passes. It runs one refresh at a time, so two
 * refreshes never act on snapshots taken in the wrong order, such as an older listing removing a repository a newer
 * one just added.
 */
export class Installation extends DurableObject<Env> {
	#tail: Promise<unknown> = Promise.resolve();
	readonly #gate = new spend.Gate(this.ctx.storage.sql);

	/** Admits a request on this installation's token, or says why not, as `spend.Gate.admit`. */
	admit(ask: spend.Ask): spend.Admission {
		return this.#gate.admit(ask);
	}

	/** Settles a request `admit` let through, as `spend.Gate.settle`. */
	settle(ticket: spend.Ticket, report: spend.Report): spend.Placed[] {
		return this.#gate.settle(ticket, report);
	}

	/** Each person's points of this installation's limits this hour and over the last day. */
	people(): { githubId: number; hour: number; day: number }[] {
		return this.#gate.people();
	}

	/**
	 * Indexes exactly the repositories the installation's cached token reaches, as GitHub reports it rather than as a
	 * delivery said, so a late `suspend` cannot drop an installation that was since unsuspended. A change of reach no
	 * webhook announced shows once that token expires, within the hour. An installation that is gone or suspended
	 * drops every row it indexed. One on an account not on the allow-list drops them too and is recorded as pending,
	 * before any token is minted for it. `installer` is who installed it, as its `created` delivery said. Returns
	 * whether it is indexed.
	 */
	refresh(installationId: number, now: number, installer: string | null = null): Promise<boolean> {
		const run = this.#tail.then(() =>
			spend.charged(this.env, "installation", () => this.#refresh(installationId, now, installer)),
		);
		this.#tail = run.catch(() => {});
		return run;
	}

	async #refresh(installationId: number, now: number, installer: string | null): Promise<boolean> {
		const db = this.env.DB;
		// An installation whose account was taken off the allow-list is dropped before GitHub is asked anything, so the
		// removal holds even while GitHub fails; only recording it as pending waits on GitHub's answer. A row indexed
		// before accounts were recorded on it is matched by its login instead.
		const revoked = await db
			.prepare(
				`SELECT 1 FROM installations i WHERE id = ? AND NOT EXISTS (SELECT 1 FROM accounts a WHERE
				CASE WHEN i.account_id IS NULL THEN a.login = i.account COLLATE NOCASE ELSE a.github_id = i.account_id END)`,
			)
			.bind(installationId)
			.first();
		if (revoked) await this.#drop(installationId);

		const app = await credentials(this.env);
		if (!app) throw new Error("no GitHub App");
		let found: Installed | null;
		try {
			found = await (await appClient(app, now)).get<Installed>(`/app/installations/${installationId}`);
		} catch (err) {
			if (!(err instanceof GitHubError) || err.status !== 404) throw err;
			found = null;
		}
		if (found === null || found.suspended_at !== null) {
			await this.#drop(installationId);
			await db.prepare("DELETE FROM pending_installations WHERE id = ?").bind(installationId).run();
			return false;
		}

		const account = found.account;
		const name = account.login ?? account.slug;
		const installedAt = Date.parse(found.created_at);
		if (!Number.isSafeInteger(account.id) || !name || Number.isNaN(installedAt)) {
			throw new Error(`installation ${installationId}: GitHub answered without its account or creation time`);
		}
		// Recorded as indexed only while the account is on the allow-list, in the same statement, so a removal of the
		// account either finds this row, and drops it with a refresh that queues behind this one, or comes first and
		// leaves this refresh finding the account gone.
		const [recorded] = ALLOWABLE.includes(found.target_type)
			? await db.batch([
					db
						.prepare(
							`INSERT INTO installations (id, account, account_id, updated_at)
							SELECT ?1, ?2, ?3, ?4 WHERE EXISTS (SELECT 1 FROM accounts WHERE github_id = ?3)
							ON CONFLICT (id) DO UPDATE SET account = ?2, account_id = ?3, updated_at = ?4`,
						)
						.bind(installationId, name, account.id, now),
					db
						.prepare(
							"DELETE FROM pending_installations WHERE id = ?1 AND EXISTS (SELECT 1 FROM installations WHERE id = ?1)",
						)
						.bind(installationId),
					// The allow-list shows each account's current login.
					db.prepare("UPDATE accounts SET login = ? WHERE github_id = ?").bind(name, account.id),
				])
			: [];
		if (recorded?.meta.changes !== 1) {
			await this.#drop(installationId);
			await db
				.prepare(
					`INSERT INTO pending_installations (id, account_id, account, account_type, installer, installed_at, seen_at)
					VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
					ON CONFLICT (id) DO UPDATE SET account_id = ?2, account = ?3, account_type = ?4,
						installer = COALESCE(?5, installer), installed_at = ?6, seen_at = ?7`,
				)
				.bind(installationId, account.id, name, found.target_type, installer, installedAt, now)
				.run();
			return false;
		}

		// On the cached token, which `forget` drops when the repositories it reaches may have changed; one added without a
		// webhook is listed once that token expires, within the hour. A token GitHub refuses, as one revoked, is replaced.
		const listing = async (client: Api) =>
			(await client.all<RepositoryInfo>("/installation/repositories?per_page=100", "repositories")).items;
		const client = await installationClient(this.env, installationId, now);
		let reached: RepositoryInfo[];
		try {
			reached = await listing(client);
		} catch (err) {
			if (!(err instanceof GitHubError) || err.status !== 401) throw err;
			await forget(this.env, installationId, client.token);
			reached = await listing(await installationClient(this.env, installationId, now));
		}
		const ids = new Set(reached.map((repo) => repo.id));
		for (const id of await this.#indexed(installationId))
			if (!ids.has(id)) await repository(this.env, id).remove(id, installationId);
		await db
			.prepare(
				`DELETE FROM repository_slug_blocks WHERE installation_id = ?1
				AND repository_id NOT IN (SELECT value FROM json_each(?2))`,
			)
			.bind(installationId, JSON.stringify([...ids]))
			.run();
		for (const repo of reached) {
			const info = {
				id: repo.id,
				installationId,
				owner: repo.owner.login,
				name: repo.name,
				defaultBranch: repo.default_branch,
				private: repo.private,
			} satisfies Info;
			await repository(this.env, repo.id).track(info);
		}
		return true;
	}

	/**
	 * Drops every row the installation indexed, then the installation with its token, and any row a delivery indexed
	 * hidden meanwhile with it.
	 */
	async #drop(installationId: number): Promise<void> {
		for (const id of await this.#indexed(installationId)) await repository(this.env, id).remove(id, installationId);
		await this.env.DB.batch([
			this.env.DB.prepare("DELETE FROM repositories WHERE installation_id = ?").bind(installationId),
			this.env.DB.prepare("DELETE FROM installations WHERE id = ?").bind(installationId),
		]);
	}

	async #indexed(installationId: number): Promise<number[]> {
		const { results } = await this.env.DB.prepare("SELECT id FROM repositories WHERE installation_id = ?")
			.bind(installationId)
			.all<{ id: number }>();
		return results.map((row) => row.id);
	}
}

/** An indexed repository, as the app lists it. */
export interface Indexed {
	id: number;
	owner: string;
	name: string;
	slug: string | null;
	indexedAt: number | null;
	error: string | null;
}

/** Every GitHub repository the App indexes, by name. */
export async function list(env: Env): Promise<Indexed[]> {
	const { results } = await env.DB.prepare(
		`SELECT id, owner, name, slug, indexed_at, ${FAILURE} AS error FROM repositories r ORDER BY owner COLLATE NOCASE, name COLLATE NOCASE`,
	).all<{
		id: number;
		owner: string;
		name: string;
		slug: string | null;
		indexed_at: number | null;
		error: string | null;
	}>();
	return results.map((r) => ({
		id: r.id,
		owner: r.owner,
		name: r.name,
		slug: r.slug,
		indexedAt: r.indexed_at,
		error: r.error,
	}));
}

/** The GitHub repositories an installation reached but could not give a short slug. */
export async function blockedSlugs(env: Env): Promise<{ id: number; owner: string; name: string }[]> {
	const { results } = await env.DB.prepare(
		"SELECT repository_id AS id, owner, name FROM repository_slug_blocks ORDER BY owner COLLATE NOCASE, name COLLATE NOCASE",
	).all<{ id: number; owner: string; name: string }>();
	return results;
}

/** Chooses an explicit slug for a GitHub repository before its next installation refresh. */
export async function chooseSlug(env: Env, id: number, value: string): Promise<string | null> {
	const slug = slugs.normalize(value);
	if (slug === null) return "Use an unreserved slug containing letters, digits, dots, hyphens, or underscores.";
	const chosen = await env.DB.prepare(
		`INSERT INTO repository_slug_choices (repository_id, slug)
		SELECT ?1, ?2 WHERE NOT EXISTS (SELECT 1 FROM repositories WHERE id = ?1 AND slug IS NOT NULL)
			AND NOT EXISTS (SELECT 1 FROM repositories WHERE slug = ?2)
			AND NOT EXISTS (SELECT 1 FROM repository_slug_choices WHERE slug = ?2 AND repository_id <> ?1)
		ON CONFLICT (repository_id) DO UPDATE SET slug = excluded.slug WHERE assigned = 0`,
	)
		.bind(id, slug)
		.run();
	return chosen.meta.changes === 1 ? null : "That slug is already assigned, or the repository already has a slug.";
}

/** An unused reservation can be released. An assigned slug remains attached to its repository ID. */
export async function releaseSlug(env: Env, id: number): Promise<boolean> {
	const removed = await env.DB.prepare("DELETE FROM repository_slug_choices WHERE repository_id = ? AND assigned = 0")
		.bind(id)
		.run();
	return removed.meta.changes === 1;
}

/** An account on the allow-list, whose installations are indexed. */
export interface Account {
	githubId: number;
	login: string;
}

/** Every account on the allow-list, by login. */
export async function accounts(env: Env): Promise<Account[]> {
	const { results } = await env.DB.prepare("SELECT github_id, login FROM accounts ORDER BY login COLLATE NOCASE").all<{
		github_id: number;
		login: string;
	}>();
	return results.map((r) => ({ githubId: r.github_id, login: r.login }));
}

/** The repositories indexed under an account's installations, by name. */
export async function listOf(env: Env, accountId: number): Promise<{ name: string }[]> {
	const { results } = await env.DB.prepare(
		`SELECT r.owner || '/' || r.name AS name FROM repositories r JOIN installations i ON i.id = r.installation_id
		WHERE i.account_id = ? ORDER BY name COLLATE NOCASE`,
	)
		.bind(accountId)
		.all<{ name: string }>();
	return results;
}

/** An installation on an account not on the allow-list, of which nothing is read. */
export interface Pending {
	id: number;
	accountId: number;
	account: string;
	/** Whether its account can be allowed: an enterprise's cannot. */
	allowable: boolean;
	installer: string | null;
	installedAt: number;
}

/** Every pending installation, newest first. */
export async function pending(env: Env): Promise<Pending[]> {
	const { results } = await env.DB.prepare(
		`SELECT id, account_id, account, account_type, installer, installed_at FROM pending_installations
		ORDER BY installed_at DESC, id`,
	).all<{
		id: number;
		account_id: number;
		account: string;
		account_type: string;
		installer: string | null;
		installed_at: number;
	}>();
	return results.map((r) => ({
		id: r.id,
		accountId: r.account_id,
		account: r.account,
		allowable: ALLOWABLE.includes(r.account_type),
		installer: r.installer,
		installedAt: r.installed_at,
	}));
}

/** Allows an account, then indexes its installations waiting on it. */
export async function allow(env: Env, account: Account, now: number): Promise<void> {
	await env.DB.prepare("INSERT INTO accounts (github_id, login, added_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING")
		.bind(account.githubId, account.login, now)
		.run();
	const { results } = await env.DB.prepare("SELECT id FROM pending_installations WHERE account_id = ?")
		.bind(account.githubId)
		.all<{ id: number }>();
	await refreshAll(
		env,
		results.map((r) => r.id),
		now,
	);
}

/** Allows the account a pending installation is on; false when there is no such installation or it cannot be allowed. */
export async function allowPending(env: Env, installationId: number, now: number): Promise<boolean> {
	const found = (await pending(env)).find((p) => p.id === installationId);
	if (!found?.allowable) return false;
	await allow(env, { githubId: found.accountId, login: found.account }, now);
	return true;
}

/** Takes an account off the allow-list, then drops what its installations indexed, leaving them pending. */
export async function disallow(env: Env, githubId: number, now: number): Promise<void> {
	// Its members' rows go with it, so someone in no other allowed account is signed out at once.
	await env.DB.batch([
		env.DB.prepare("DELETE FROM accounts WHERE github_id = ?").bind(githubId),
		env.DB.prepare("DELETE FROM org_memberships WHERE account_id = ?").bind(githubId),
		// Nor do its answers stand, should it be allowed again, here or in the copy a Worker one deploy back reads.
		env.DB.prepare("DELETE FROM membership_reads WHERE account_id = ?").bind(githubId),
		env.DB.prepare(
			`UPDATE people SET members_answered = json_set(members_answered, '$.accounts',
				json((SELECT json_group_array(value) FROM json_each(members_answered, '$.accounts') WHERE value IS NOT ?1)))
			WHERE ?1 IN (SELECT value FROM json_each(members_answered, '$.accounts'))`,
		).bind(githubId),
	]);
	// A refresh records an installation as indexed only while its account is allowed, so one this misses is recorded
	// after the removal finds the account gone. A row not refreshed since the account was recorded on it may be any
	// account's.
	const { results } = await env.DB.prepare("SELECT id FROM installations WHERE account_id = ? OR account_id IS NULL")
		.bind(githubId)
		.all<{ id: number }>();
	await refreshAll(
		env,
		results.map((r) => r.id),
		now,
	);
}

/**
 * Refreshes each installation, every one attempted even when another fails, and any failure failing the whole. An
 * allow-list change made before a failure stands, and the sweep, every 15 minutes, applies it.
 */
async function refreshAll(env: Env, ids: number[], now: number): Promise<void> {
	const results = await Promise.allSettled(ids.map((id) => installation(env, id).refresh(id, now)));
	const failed = results.flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
	if (failed.length > 0) throw new AggregateError(failed, `refreshing ${failed.length} installations failed`);
	// A repository just indexed is shown to its account's members, whose open pages read again.
	if (results.some((r) => r.status === "fulfilled" && r.value)) await notify(env, null);
}

/**
 * The slow reconcile behind the webhooks: every installation GitHub lists or D1 holds is refreshed, then each
 * repository's object is asked for its own sweep, which reads only what changed. The object runs that sweep in its
 * alarm and logs its failures there, so this never waits on one: a repository whose sweep outlasts the interval would
 * otherwise hold this past its wall time. Every one is attempted even when another fails, and any failure, a
 * repository's object not reached included, fails the sweep.
 */
export async function sweep(
	env: Env,
	now: number,
	posts?: { indexed: Promise<void>; backfilling: Promise<boolean> },
): Promise<void> {
	const backfilling = await posts?.backfilling;
	await env.DB.prepare("DELETE FROM deliveries WHERE received_at < ?")
		.bind(now - DELIVERY_RETENTION)
		.run();
	// A session past its age signs nobody in, and anyone can start one, so none is kept past it.
	await env.DB.prepare("DELETE FROM sessions WHERE created_at <= ?")
		.bind(now - auth.SESSION_AGE)
		.run();
	await spend.prune(env, now);
	const app = await credentials(env);
	if (!app) return;
	const client = await appClient(app, now);
	const failures: unknown[] = [];
	const settle = async (runs: Promise<unknown>[]) => {
		for (const result of await Promise.allSettled(runs)) if (result.status === "rejected") failures.push(result.reason);
	};
	// The App's settings on GitHub, not its manifest, decide what it hears, so a missing event fails each sweep until the
	// App subscribes.
	await client.get<{ events?: string[] }>("/app").then(
		({ events }) => {
			const missing = EVENTS.filter((event) => !events?.includes(event));
			if (missing.length > 0)
				failures.push(
					new Error(`the GitHub App is not subscribed to ${missing.join(", ")}; subscribe it in its settings`),
				);
		},
		(err: unknown) => void failures.push(err),
	);
	const listed = await client.all<Installed>("/app/installations?per_page=100");
	const { results } = await env.DB.prepare(
		`SELECT id FROM installations UNION SELECT id FROM pending_installations`,
	).all<{ id: number }>();
	const ids = new Set([...listed.items.map((i) => i.id), ...results.map((row) => row.id)]);
	await settle([...ids].map((id) => installation(env, id).refresh(id, now)));
	await settle(
		(await list(env)).map(async ({ id }) => {
			const object = repository(env, id);
			// Owed posts, as governing reviews, derive before the reconcile reads them, through the index once this sweep's
			// attempt at it settles, failed or not. During its first backfill, an object that already replays the posts log
			// reads past its own cursor, ahead of the index, directly, so only one that never has waits for it.
			if (!backfilling || !(await replaysPosts(env, id))) await posts?.indexed;
			const replayed = await object.replayPosts().then(
				() => null,
				(err: unknown) => err,
			);
			await object.sweep(now);
			if (replayed !== null) throw replayed;
		}),
	);
	if (failures.length > 0) throw new AggregateError(failures, `the sweep failed for ${failures.length} of its reads`);
}

/** Whether repository `id`'s object has begun replaying the posts log, as its cursor of it says. */
async function replaysPosts(env: Env, id: number): Promise<boolean> {
	const holder: Holder = repository(env, id);
	const [found] = await holder.sql([{ sql: "SELECT 1 FROM raw_cursors WHERE stream = 'posts'", params: [] }]);
	return (found?.results.length ?? 0) > 0;
}

/** Whether a delivery is new, recording it; a repeat changes nothing. */
export async function firstDelivery(env: Env, id: string, now: number): Promise<boolean> {
	const inserted = await env.DB.prepare("INSERT INTO deliveries (id, received_at) VALUES (?, ?) ON CONFLICT DO NOTHING")
		.bind(id, now)
		.run();
	return inserted.meta.changes === 1;
}

/** Forgets a delivery whose handling failed, so GitHub's redelivery of it is applied. */
export async function forgetDelivery(env: Env, id: string): Promise<void> {
	await env.DB.prepare("DELETE FROM deliveries WHERE id = ?").bind(id).run();
}
