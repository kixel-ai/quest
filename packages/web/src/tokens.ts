import { DurableObject } from "cloudflare:workers";
import { ACCESS_RETRY, type App, expire, lapse, loadApp, type SignedIn } from "./auth";
import { seal, sha256, unseal } from "./crypto";
import * as github from "./github";
import { notify } from "./live";
import * as members from "./members";
import { Refused } from "./spend";

/** Refresh a little before GitHub's expiry, so a token handed out is good for at least this long. */
const REFRESH_MARGIN = 5 * 60 * 1000;

interface TokenRow {
	access_token: string;
	access_expires_at: number | null;
	refresh_token: string | null;
	refresh_expires_at: number | null;
}

/** The accounts a review refresh confirmed, and the quota delays for the ones it could not ask. */
export interface ReviewMembership {
	answered: number[];
	refused: { accountId: number; retryAfter: number }[];
}

/**
 * One person's GitHub token, named by their GitHub id.
 * It is the only writer of their `tokens` and `org_memberships` rows, and runs one operation at a time, so a refresh never races
 * another refresh, a new sign-in, or a sign-out. Methods return null where the person must sign in again,
 * since an error's class does not survive RPC.
 */
export class Tokens extends DurableObject<Env> {
	#tail: Promise<unknown> = Promise.resolve();

	#serial<T>(op: () => Promise<T>): Promise<T> {
		const run = this.#tail.then(op, op);
		this.#tail = run.catch(() => {});
		return run;
	}

	async #app(): Promise<App> {
		const app = await loadApp(this.env);
		if (!app) throw new Error("no GitHub App");
		return app;
	}

	/** Stores a sign-in's token, as {@link storeGrant} does. */
	store(signedIn: SignedIn, now: number): Promise<boolean> {
		return this.#serial(async () => {
			const stored = await this.env.DB.prepare(
				`INSERT INTO tokens (github_id, access_token, access_expires_at, refresh_token, refresh_expires_at, updated_at)
				SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE EXISTS (SELECT 1 FROM sessions WHERE id_hash = ?7 AND github_id = ?1)
				ON CONFLICT (github_id) DO UPDATE SET access_token = ?2, access_expires_at = ?3, refresh_token = ?4,
					refresh_expires_at = ?5, updated_at = ?6, revoking = 0`,
			)
				.bind(...(await this.#seal(signedIn.githubId, signedIn.grant)), now, await sha256(signedIn.session))
				.run();
			return stored.meta.changes === 1;
		});
	}

	/** A token good for a few more minutes, refreshed if needed; null when the person must sign in again. */
	token(githubId: number, now: number): Promise<string | null> {
		return this.#serial(() => this.#token(githubId, now));
	}

	/** Forgets the token GitHub just refused, unless a newer one has replaced it. */
	rejected(githubId: number, token: string): Promise<void> {
		return this.#serial(async () => {
			const row = await this.#row(githubId, true);
			if (row && (await unseal(this.env, `token:${githubId}:access`, row.access_token)) === token) {
				await this.#forget(githubId);
			}
		});
	}

	/**
	 * Revokes the person's authorization of the App on GitHub, then forgets their token and sessions. A token GitHub has
	 * not revoked yet is kept, so revoking again retries, but acts for nobody from the start until a
	 * new sign-in replaces it.
	 */
	revoke(githubId: number, now: number): Promise<void> {
		return this.#serial(async () => {
			await this.env.DB.prepare("UPDATE tokens SET revoking = 1 WHERE github_id = ?").bind(githubId).run();
			const token = await this.#token(githubId, now, true);
			// No usable token: GitHub holds no grant this deployment can reach.
			if (token) await github.revokeGrant(await this.#app(), token);
			await this.#forget(githubId);
		});
	}

	/**
	 * Reads the person's membership, as {@link readable} does, in each of `accounts`, or of every installed account, that
	 * has not answered since `after` and is not backing off a failed read. A failed read is recorded, never thrown: the
	 * membership last read stands until it lapses.
	 */
	fresh(githubId: number, after: number, now: number, accounts?: readonly number[]): Promise<void> {
		return this.#serial(async () => {
			await this.#fresh(githubId, after, now, accounts);
		});
	}

	/** Charges a review uploader for the refresh, as {@link fresh} reads, returning any quota delays to that upload. */
	reviewMembership(
		githubId: number,
		after: number,
		now: number,
		accounts?: readonly number[],
	): Promise<ReviewMembership | null> {
		return this.#serial(() => this.#fresh(githubId, after, now, accounts, true));
	}

	async #fresh(
		githubId: number,
		after: number,
		now: number,
		accounts: readonly number[] | undefined,
		review?: true,
	): Promise<ReviewMembership | null> {
		// Requests that found it stale together queue here; the first one's read serves the rest.
		const state = await this.env.DB.prepare(
			`SELECT p.members_at,
				(SELECT json_group_array(a.github_id) FROM accounts a
				WHERE EXISTS (SELECT 1 FROM installations i WHERE i.account_id = a.github_id)
					AND (?4 IS NULL OR a.github_id IN (SELECT value FROM json_each(?4)))
					AND NOT EXISTS (SELECT 1 FROM membership_reads r WHERE r.github_id = ?1 AND r.account_id = a.github_id
						AND ((r.read_at > ?2 AND r.retry_at IS NULL) OR r.retry_at > ?3))) AS due,
				EXISTS (SELECT 1 FROM accounts a JOIN installations i ON i.account_id = a.github_id) AS installed
			FROM people p WHERE p.github_id = ?1`,
		)
			.bind(githubId, after, now, accounts === undefined ? null : JSON.stringify(accounts))
			.first<{ members_at: number | null; due: string; installed: number }>();
		if (state === null) return null;
		if (accounts === undefined && state.members_at !== null && state.members_at > after) return null;
		const due = JSON.parse(state.due) as number[];
		// A failed account is not asked again until its retry, whoever asks meanwhile. With none installed, a whole read
		// asks GitHub nothing but still makes the membership current.
		if (due.length === 0 && (accounts !== undefined || state.installed)) return null;
		try {
			return await this.#members(githubId, now, review, due);
		} catch (err) {
			console.error("reading membership failed:", err);
			return null;
		}
	}

	/**
	 * Records the person's membership in each allowed account, as GitHub says, and tells their open pages when that
	 * changed. Run here so an older read never lands after a newer one. A read that fails changes nothing but when it is
	 * tried again, and fails this call; the membership last read ends once it is {@link MEMBERSHIP_GRACE} old.
	 */
	readable(githubId: number, now: number): Promise<void> {
		return this.#serial(async () => {
			await this.#members(githubId, now);
		});
	}

	/** Reads the person's membership in `only`, or in every installed account, and records it. */
	async #members(githubId: number, now: number, review?: true, only?: readonly number[]): Promise<ReviewMembership> {
		const held = () =>
			this.env.DB.prepare(
				"SELECT json_group_array(json_array(account_id, role)) AS held FROM org_memberships WHERE github_id = ?",
			)
				.bind(githubId)
				.first<string>("held");
		const before = await held();
		let read: members.Read;
		try {
			const person = await this.env.DB.prepare("SELECT login FROM people WHERE github_id = ?")
				.bind(githubId)
				.first<{ login: string }>();
			if (!person) throw new Error(`person ${githubId} never signed in`);
			read = await members.lookup(this.env, { id: githubId, ...person }, now, review, only);
			await this.env.DB.batch([
				...members.record(this.env, githubId, read, now, now + ACCESS_RETRY),
				...(read.failed.length > 0 ? [expire(this.env, githubId, now)] : []),
			]);
		} catch (err) {
			await this.env.DB.batch(lapse(this.env, githubId, now, only));
			throw err;
		}
		// The uploader's budget refused these, which starts no backoff: the upload is told when to retry instead.
		const refused = read.failed.flatMap(({ accountId, error }) =>
			error instanceof Refused ? [{ accountId, retryAfter: error.retryAfter }] : [],
		);
		if ((await held()) !== before) await notify(this.env, [githubId]);
		if (read.failed.length > 0 && refused.length === 0)
			throw new AggregateError(
				read.failed.map((f) => f.error),
				`GitHub could not say about ${read.failed.length} allowed account(s)`,
			);
		return { answered: read.answered, refused };
	}

	/** The person's token, renewed when it is about to expire; never one being revoked, unless `revoked`. */
	async #token(githubId: number, now: number, revoked = false): Promise<string | null> {
		const row = await this.#row(githubId, revoked);
		if (!row) return null;
		if (row.access_expires_at === null || row.access_expires_at > now + REFRESH_MARGIN) {
			return unseal(this.env, `token:${githubId}:access`, row.access_token);
		}
		if (!row.refresh_token || (row.refresh_expires_at !== null && row.refresh_expires_at <= now)) {
			await this.#forget(githubId);
			return null;
		}

		let grant: github.Grant;
		try {
			const refreshToken = await unseal(this.env, `token:${githubId}:refresh`, row.refresh_token);
			grant = await github.refresh(await this.#app(), refreshToken, now);
		} catch (err) {
			// Refreshes are serialized here, so a rejected refresh token means the person revoked the App.
			if (!(err instanceof github.BadRefreshToken)) throw err;
			await this.#forget(githubId);
			return null;
		}
		// The renewed token is stored whatever happened meanwhile, since GitHub rotated the old one away, but handed out
		// only if it was not revoked while GitHub renewed it.
		const usable = await this.env.DB.prepare(
			`UPDATE tokens SET access_token = ?2, access_expires_at = ?3, refresh_token = ?4, refresh_expires_at = ?5,
				updated_at = ?6 WHERE github_id = ?1
			RETURNING ?7 OR revoking = 0 AS usable`,
		)
			.bind(...(await this.#seal(githubId, grant)), now, revoked ? 1 : 0)
			.first<number>("usable");
		return usable === 1 ? grant.accessToken : null;
	}

	/** The person's stored token; never one being revoked, unless `revoked`. */
	#row(githubId: number, revoked = false): Promise<TokenRow | null> {
		return this.env.DB.prepare(
			`SELECT access_token, access_expires_at, refresh_token, refresh_expires_at FROM tokens WHERE github_id = ?1
			AND (?2 OR revoking = 0)`,
		)
			.bind(githubId, revoked ? 1 : 0)
			.first<TokenRow>();
	}

	async #seal(githubId: number, grant: github.Grant) {
		return [
			githubId,
			await seal(this.env, `token:${githubId}:access`, grant.accessToken),
			grant.accessExpiresAt,
			grant.refreshToken && (await seal(this.env, `token:${githubId}:refresh`, grant.refreshToken)),
			grant.refreshExpiresAt,
		] as const;
	}

	/** Drops the token and every session, so the person must sign in again. */
	async #forget(githubId: number): Promise<void> {
		await this.env.DB.batch([
			this.env.DB.prepare("DELETE FROM tokens WHERE github_id = ?").bind(githubId),
			this.env.DB.prepare("DELETE FROM sessions WHERE github_id = ?").bind(githubId),
		]);
	}
}
