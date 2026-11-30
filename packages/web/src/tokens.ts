import { DurableObject } from "cloudflare:workers";
import { ACCESS_RETRY, type App, lapse, loadApp, type SignedIn } from "./auth";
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
 * It is the only writer of their `tokens`, `org_memberships`, and `repo_grants` rows, and runs one operation at a time, so a refresh never races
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
	 * Reads the person's membership, as {@link readable} does, unless a read since `after` already did. A failed read is
	 * recorded, never thrown: the membership last read stands until it lapses.
	 */
	fresh(githubId: number, after: number, now: number): Promise<void> {
		return this.#serial(async () => {
			await this.#fresh(githubId, after, now);
		});
	}

	/** Charges a review uploader for the refresh, returning any quota delays to that upload. */
	reviewMembership(githubId: number, after: number, now: number): Promise<ReviewMembership | null> {
		return this.#serial(() => this.#fresh(githubId, after, now, true));
	}

	async #fresh(githubId: number, after: number, now: number, review?: true): Promise<ReviewMembership | null> {
		// Requests that found it stale together queue here; the first one's read serves the rest.
		const state = await this.env.DB.prepare(
			"SELECT members_at, grants_at, members_retry_at, grants_retry_at FROM people WHERE github_id = ?",
		)
			.bind(githubId)
			.first<{
				members_at: number | null;
				grants_at: number | null;
				members_retry_at: number | null;
				grants_retry_at: number | null;
			}>();
		// Memberships and grants each stand on a read since `after` or wait out their own failed read's retry, whoever
		// asks meanwhile, and only a half that does neither is read, so one failing never holds back reading the other
		// nor is asked again before its retry.
		const due = (at: number | null | undefined, retry: number | null | undefined) =>
			(at ?? 0) <= after && (retry ?? 0) <= now;
		const halves = {
			members: due(state?.members_at, state?.members_retry_at),
			grants: due(state?.grants_at, state?.grants_retry_at),
		};
		if (!halves.members && !halves.grants) return null;
		try {
			return await this.#members(githubId, now, review, halves);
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

	async #members(githubId: number, now: number, review?: true, halves?: members.Halves): Promise<ReviewMembership> {
		const held = () =>
			this.env.DB.prepare(
				`SELECT json_array((SELECT json_group_array(json_array(account_id, role)) FROM org_memberships WHERE github_id = ?1),
					(SELECT json_group_array(json_array(repository_id, level)) FROM repo_grants WHERE github_id = ?1)) AS held`,
			)
				.bind(githubId)
				.first<string>("held");
		const before = await held();
		let refreshed: ReviewMembership;
		let recorded = false;
		try {
			const person = await this.env.DB.prepare("SELECT login FROM people WHERE github_id = ?")
				.bind(githubId)
				.first<{ login: string }>();
			if (!person) throw new Error(`person ${githubId} never signed in`);
			const read = await members.lookup(
				this.env,
				{ id: githubId, ...person },
				now,
				() => this.#token(githubId, now),
				review,
				halves,
			);
			// Store the answers the uploader's budget could still pay for without starting an ordinary read's backoff.
			const refused = read.failed.flatMap(({ accountId, error }) =>
				error instanceof Refused ? [{ accountId, retryAfter: error.retryAfter }] : [],
			);
			const retryAt = refused.length === 0 ? now + ACCESS_RETRY : null;
			await this.env.DB.batch(members.record(this.env, githubId, read, now, retryAt));
			recorded = true;
			const failures = [...read.failed, ...read.grantsFailed];
			if (failures.length > 0 && retryAt !== null)
				throw new AggregateError(
					failures.map((f) => f.error),
					`GitHub could not say about ${failures.length} allowed account(s)`,
				);
			// An account is answered for only where it holds them or listed their grants in full: a grant there may be stale.
			const settled = new Set([...read.found.map((m) => m.accountId), ...read.grantsListed]);
			refreshed = { answered: read.answered.filter((id) => settled.has(id)), refused };
		} catch (err) {
			// A read that was recorded set each half's retry itself, so a grant listing that failed never delays memberships.
			if (!recorded) await this.env.DB.batch(lapse(this.env, githubId, now));
			throw err;
		}
		if ((await held()) !== before) await notify(this.env, [githubId]);
		return refreshed;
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
