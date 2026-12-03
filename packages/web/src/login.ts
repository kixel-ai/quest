import { failing, settle } from "./auth";
import { randomToken, seal, sha256, unseal } from "./crypto";
import { parseLabel, revokeHash } from "./records";

// `quest login`: a machine gets a token to post with once a signed-in person approves the code it shows, as OAuth's
// device authorization grant (RFC 8628) does, in its field and error names. Asking for a code stores nothing: the device
// code is the code, the machine's label, and its expiry, sealed with the Worker's key, so only approvals, one per
// signed-in person, are ever held.

/** How long a code may be approved and collected. */
export const CODE_AGE = 10 * 60 * 1000;

/**
 * Default collection window when an older CLI omits `deadline`: matches the current CLI's 20-second window inside its
 * 30-second request timeout so a delayed request cannot issue a token after the caller gave up.
 */
const DEFAULT_COLLECTION_WINDOW = 20 * 1000;

/** How long a machine waits between asks for its token, in seconds. */
export const INTERVAL = 5;

/** The letters a user code is drawn from: no vowels, so no code spells a word, and none confused with digits. */
const LETTERS = "BCDFGHJKLMNPQRSTVWXZ";

/** A user code's letters, 20^8 of them: past guessing while a code waits, typed in a few seconds. */
const LENGTH = 8;

const LABEL = "login:device";

/** What a machine starting `quest login` gets, as RFC 8628's device authorization response. */
export interface Code {
	device_code: string;
	user_code: string;
	verification_uri: string;
	expires_in: number;
	interval: number;
}

/** RFC 8628's answer to a machine asking for its token, or why it has none yet. */
export type Collected =
	| { status: 200; body: { access_token: string; token_type: "Bearer" } }
	| { status: 400; body: { error: "invalid_request" | "invalid_grant" | "authorization_pending" | "expired_token" } };

/** A random user code. */
function userCode(): string {
	let code = "";
	while (code.length < LENGTH)
		for (const byte of crypto.getRandomValues(new Uint8Array(LENGTH))) {
			// 240 is the largest multiple of 20 a byte holds, so every letter is as likely.
			if (byte < 240 && code.length < LENGTH) code += LETTERS[byte % LETTERS.length];
		}
	return code;
}

/** A user code as a person reads it, split in two halves. */
export function display(code: string): string {
	return `${code.slice(0, LENGTH / 2)}-${code.slice(LENGTH / 2)}`;
}

/** A typed user code without its dash or spaces, any case, or null when it is not one. */
export function parseCode(typed: unknown): string | null {
	if (typeof typed !== "string") return null;
	const code = typed.replace(/[\s-]/g, "").toUpperCase();
	return new RegExp(`^[${LETTERS}]{${LENGTH}}$`).test(code) ? code : null;
}

/** The JSON object `body` holds, when it holds `field`, a string, and no field `optional` does not name. */
function object(body: string, field: string, optional: string[] = []): Record<string, unknown> | null {
	try {
		const parsed: unknown = JSON.parse(body);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
		const fields = parsed as Record<string, unknown>;
		const keys = Object.keys(fields);
		const named = keys.every((key) => key === field || optional.includes(key));
		return named && typeof fields[field] === "string" ? fields : null;
	} catch {
		return null;
	}
}

/** The JSON object `body` holds with exactly `field`, a string, or null. */
function only(body: string, field: string): string | null {
	return (object(body, field)?.[field] as string | undefined) ?? null;
}

/** What a device code seals. */
interface Sealed {
	code: string;
	label: string;
	expires: number;
	/** Whether the person at the machine agreed to store their sessions' transcripts; absent from a code before it was asked. */
	transcripts?: boolean;
	/** Deterministic token reused across retries from older CLIs that omit `deadline`. */
	legacy?: string;
}

/**
 * `POST /login/device`: a new code for the machine `body` names, as `{ "label": "<host>" }`, whose token will carry
 * that label. A `"transcripts": true` beside it says the person agreed there to store their sessions' transcripts, which
 * collecting the token turns on; `false` leaves the setting as it is. Null for a body that is not one.
 */
export async function start(env: Env, body: string, origin: string, now: number): Promise<Code | null> {
	const fields = object(body, "label", ["transcripts"]);
	const label = parseLabel(fields?.label);
	const transcripts = fields?.transcripts === undefined ? false : fields.transcripts;
	if (label === null || typeof transcripts !== "boolean") return null;
	const code = userCode();
	const sealed: Sealed = { code, label, expires: now + CODE_AGE, transcripts, legacy: randomToken() };
	const device = await seal(env, LABEL, JSON.stringify(sealed));
	return {
		device_code: device,
		user_code: display(code),
		verification_uri: `${origin}/login`,
		expires_in: CODE_AGE / 1000,
		interval: INTERVAL,
	};
}

/** Who approves a code: the signed-in person, and the cookie of the session they approve it in. */
export interface Approver {
	githubId: number;
	session: string;
}

/**
 * Approves `code` for the person, replacing any code they approved before, until it is collected or expires. False when
 * it is not a code, another person approved the same one, or the session approving it ended meanwhile, as signing out
 * everywhere does, so it cannot be outrun by an approval already under way.
 */
export async function approve(env: Env, approver: Approver, typed: unknown, now: number): Promise<boolean> {
	const code = parseCode(typed);
	if (code === null) return false;
	const { githubId } = approver;
	try {
		const [, approved] = await env.DB.batch([
			env.DB.prepare("DELETE FROM logins WHERE expires_at <= ?").bind(now),
			env.DB.prepare(
				`INSERT INTO logins (github_id, user_code, expires_at) SELECT ?1, ?2, ?3
				WHERE NOT EXISTS (SELECT 1 FROM logins WHERE user_code = ?2 AND github_id <> ?1)
					AND EXISTS (SELECT 1 FROM sessions WHERE id_hash = ?4 AND github_id = ?1)
				ON CONFLICT (github_id) DO UPDATE SET user_code = excluded.user_code, expires_at = excluded.expires_at`,
			).bind(githubId, code, now + CODE_AGE, await sha256(approver.session)),
		]);
		return approved?.meta.changes === 1;
	} catch (err) {
		// Another person's approval of the same code landed between the check and the write.
		if (err instanceof Error && /UNIQUE/.test(err.message)) return false;
		throw err;
	}
}

/**
 * `POST /login/token`: issues an approved device code's token once, before the client's deadline in Unix milliseconds.
 * With a client-supplied `deadline`, the token immediately replaces any of the approver's tokens with the same label,
 * applies transcript consent, and consumes the approval. Legacy CLIs that omit `deadline` receive a recoverable
 * per-device-code token (bounded by {@link DEFAULT_COLLECTION_WINDOW}) without revoking the host's existing working
 * token, altering transcript consent, or consuming the approval, so a poll delayed past the client's timeout can never
 * break an already-signed-in host.
 */
export async function collect(env: Env, body: string): Promise<Collected> {
	const fields = object(body, "device_code", ["deadline"]);
	const givenDeadline = fields?.deadline;
	if (
		fields === null ||
		(givenDeadline !== undefined &&
			(typeof givenDeadline !== "number" || !Number.isSafeInteger(givenDeadline) || givenDeadline <= 0))
	)
		return { status: 400, body: { error: "invalid_request" } };
	const expired = { status: 400, body: { error: "expired_token" } } as const;
	const pending = { status: 400, body: { error: "authorization_pending" } } as const;
	const device = fields.device_code as string;
	let sealed: Sealed;
	try {
		sealed = JSON.parse(await unseal(env, LABEL, device));
	} catch {
		return { status: 400, body: { error: "invalid_grant" } };
	}
	const now = Date.now();
	if (sealed.expires <= now) return expired;
	const legacy = givenDeadline === undefined;
	const deadline = legacy ? Math.min(sealed.expires, now + DEFAULT_COLLECTION_WINDOW) : (givenDeadline as number);
	if (deadline <= now) return pending;
	const expires = Math.min(sealed.expires, deadline);
	const approver = "(SELECT github_id FROM logins WHERE user_code = ?1 AND expires_at > ?2)";
	// A machine asks every few seconds until its code is approved, and each of those asks only reads.
	const approval = await env.DB.prepare(`SELECT ${approver} IS NULL AS pending`)
		.bind(sealed.code, now)
		.first<{ pending: number }>();
	if (approval?.pending !== 0) return pending;
	// Refresh membership when needed so a member whose org access changed gets current access without polling for confirmed nonmembers.
	const who = await env.DB.prepare(
		`SELECT l.github_id, p.members_at,
			EXISTS (SELECT 1 FROM org_memberships m WHERE m.github_id = l.github_id) AS eligible,
			${failing("l.github_id")} AS failing
		FROM logins l JOIN people p ON p.github_id = l.github_id
		WHERE l.user_code = ? AND l.expires_at > ?`,
	)
		.bind(sealed.code, now)
		.first<{ github_id: number; members_at: number | null; eligible: number; failing: number }>();
	if (who === null) return pending;
	await settle(env, who.github_id, who.eligible === 1, who.members_at, who.failing === 1, now);
	if (legacy) {
		// Without a client-supplied deadline, the Worker cannot tell whether the request arrived after the client timed
		// out: reuse one recoverable token per device code and skip token revocation, consent changes, and approval deletion.
		const token = sealed.legacy ?? (await sha256(`${env.TOKEN_KEY}:login:legacy:${device}`));
		const hash = await sha256(token);
		const [, held] = await env.DB.batch([
			env.DB.prepare(
				`INSERT OR IGNORE INTO record_tokens (hash, github_id, label, created_at) SELECT ?4, ${approver}, ?3, ?2
				WHERE unixepoch('subsec') * 1000 < ?5 AND ${approver} IS NOT NULL`,
			).bind(sealed.code, now, sealed.label, hash, expires),
			env.DB.prepare(
				`SELECT 1 AS ok FROM record_tokens WHERE hash = ?3 AND github_id = ${approver}
				AND unixepoch('subsec') * 1000 < ?4`,
			).bind(sealed.code, now, hash, expires),
		]);
		if (held?.results.length !== 1) return sealed.expires <= Date.now() ? expired : pending;
		return { status: 200, body: { access_token: token, token_type: "Bearer" } };
	}
	const token = randomToken();
	const hash = await sha256(token);
	// Check the deadline where the write runs, since the request to D1 can also arrive late.
	// The rest of the transaction only acts on the token this insert actually issued.
	const owner = "(SELECT github_id FROM record_tokens WHERE hash = ?1)";
	const [issued] = await env.DB.batch([
		env.DB.prepare(
			`INSERT INTO record_tokens (hash, github_id, label, created_at) SELECT ?4, ${approver}, ?3, ?2
			WHERE unixepoch('subsec') * 1000 < ?5 AND ${approver} IS NOT NULL`,
		).bind(sealed.code, now, sealed.label, hash, expires),
		env.DB.prepare(`DELETE FROM record_tokens WHERE github_id = ${owner} AND label = ?2 AND hash <> ?1`).bind(
			hash,
			sealed.label,
		),
		// Kept when they had agreed already, so an upload under way still lands, and refused for a code sealed before they
		// last turned it off, so an answer given before that cannot undo it.
		...(sealed.transcripts === true
			? [
					env.DB.prepare(
						`UPDATE people SET transcripts_at = ?2 WHERE github_id = ${owner} AND transcripts_at IS NULL
						AND (transcripts_off_at IS NULL OR transcripts_off_at < ?3)`,
					).bind(hash, now, sealed.expires - CODE_AGE),
				]
			: []),
		// Left in place when no token was issued, so the machine's next ask is answered by the same approval, not by none.
		env.DB.prepare(`DELETE FROM logins WHERE user_code = ?2 AND github_id = ${owner}`).bind(hash, sealed.code),
	]);
	if (issued?.meta.changes !== 1) return sealed.expires <= Date.now() ? expired : pending;
	return { status: 200, body: { access_token: token, token_type: "Bearer" } };
}

/**
 * `POST /login/revoke`: revokes the token `body` holds, as `{ "token": "..." }`, as RFC 7009 does: true whether or not
 * it was still issued, so a retried `quest logout`, or one after a revoke on the Tokens page, succeeds. False for a body
 * that is not one.
 */
export async function revoke(env: Env, body: string): Promise<boolean> {
	const token = only(body, "token");
	if (token === null) return false;
	await revokeHash(env, token);
	return true;
}
