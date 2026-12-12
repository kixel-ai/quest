import { appJwt, appKey } from "@kixel-ai/quest-protocol/github-app";
import { seal, unseal } from "./crypto";
import { Api } from "./github";

/** Mint a new installation token this long before GitHub's expiry, so one handed out lasts at least that long. */
const TOKEN_MARGIN = 5 * 60 * 1000;

/** The App's id and webhook secret, and its private key ready to sign; null on a fresh deployment. */
export interface Credentials {
	appId: number;
	webhookSecret: string;
	key: CryptoKey;
}

/**
 * The App's last private key imported, by its sealed form and the TOKEN_KEY that opens it: unsealing and importing an
 * RSA key for every webhook and token costs each request a few milliseconds of CPU.
 */
let imported: { sealed: string; secret: string; key: Promise<CryptoKey> } | undefined;

/** The App's credentials as D1 holds them, or null before it is set up. */
export async function credentials(env: Env): Promise<Credentials | null> {
	const row = await env.DB.prepare("SELECT app_id, private_key, webhook_secret FROM app WHERE id = 1").first<{
		app_id: number;
		private_key: string;
		webhook_secret: string;
	}>();
	if (!row) return null;
	if (imported === undefined || imported.sealed !== row.private_key || imported.secret !== env.TOKEN_KEY)
		imported = { sealed: row.private_key, secret: env.TOKEN_KEY, key: importAppKey(env, row.private_key) };
	const key = await imported.key;
	return { appId: row.app_id, webhookSecret: await unseal(env, "app:webhook_secret", row.webhook_secret), key };
}

async function importAppKey(env: Env, sealed: string): Promise<CryptoKey> {
	const pem = await unseal(env, "app:private_key", sealed);
	return appKey(pem);
}

/** A client acting as the App, for listing and minting tokens for its installations. */
export async function appClient(app: Credentials, now: number): Promise<Api> {
	return new Api(await appJwt(app.appId, app.key, now));
}

/** A client acting as an installation, minting its token when the cached one is near expiry or forgotten. */
export async function installationClient(env: Env, installationId: number, now: number): Promise<Api> {
	const row = await env.DB.prepare("SELECT token, token_expires_at FROM installations WHERE id = ?")
		.bind(installationId)
		.first<Cached>();
	if (!row) throw new Error(`installation ${installationId} is not stored`);
	if (row.token && row.token_expires_at && row.token_expires_at > now + TOKEN_MARGIN) {
		return new Api(await unseal(env, `installation:${installationId}:token`, row.token), installationId);
	}
	const app = await credentials(env);
	if (!app) throw new Error("no GitHub App");
	return mint(env, app, installationId, now, row);
}

/** An installation's cached token as D1 holds it; `forget` leaves no token and the negated time it forgot one. */
interface Cached {
	token: string | null;
	token_expires_at: number | null;
}

/**
 * Drops the installation's cached token, so its next client mints one. A token reaches the repositories the
 * installation had when it was minted, so listing them after a change needs a new one; a token is otherwise kept until
 * it nears expiry, since GitHub's ETags differ per token and a new one pays again for every conditional read. It
 * records when it forgot, as a negative expiry, so a mint begun before it never caches its older token after it.
 * Given the token GitHub `rejected`, it forgets only that one.
 */
export async function forget(env: Env, installationId: number, rejected?: string): Promise<void> {
	if (rejected !== undefined) {
		// Only the token GitHub refused, so a replacement another caller cached meanwhile is kept.
		const row = await env.DB.prepare("SELECT token FROM installations WHERE id = ?")
			.bind(installationId)
			.first<{ token: string | null }>();
		if (!row?.token || (await unseal(env, `installation:${installationId}:token`, row.token)) !== rejected) return;
		await env.DB.prepare("UPDATE installations SET token = NULL, token_expires_at = ? WHERE id = ? AND token = ?")
			.bind(-Date.now(), installationId, row.token)
			.run();
		return;
	}
	await env.DB.prepare("UPDATE installations SET token = NULL, token_expires_at = ? WHERE id = ?")
		.bind(-Date.now(), installationId)
		.run();
}

/**
 * A client on a new installation token, cached only while D1 still holds `seen`, the token it replaces: a mint begun
 * before a `forget` or another mint leaves theirs, and its own token, which still works, serves only this client.
 */
async function mint(env: Env, app: Credentials, installationId: number, now: number, seen: Cached): Promise<Api> {
	const minted = await (await appClient(app, now)).post<{ token: string; expires_at: string }>(
		`/app/installations/${installationId}/access_tokens`,
	);
	await env.DB.prepare(
		"UPDATE installations SET token = ?, token_expires_at = ? WHERE id = ? AND token IS ? AND token_expires_at IS ?",
	)
		.bind(
			await seal(env, `installation:${installationId}:token`, minted.token),
			Date.parse(minted.expires_at),
			installationId,
			seen.token,
			seen.token_expires_at,
		)
		.run();
	return new Api(minted.token, installationId);
}
