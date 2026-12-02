import { type Credentials, mint } from "../../cache/src/mbx";
import * as oidc from "./oidc";

type Outcome = { status: 200; body: Credentials } | { status: 401 | 403 | 409; error: string };

/** Trades a verified public job's token for its mbx key until route cutover. */
export async function credentials(env: Env, authorization: string | undefined, now: number): Promise<Outcome> {
	let claims: oidc.Claims;
	try {
		claims = await oidc.verify(authorization, now);
	} catch (err) {
		if (err instanceof oidc.Refused) return { status: 401, error: err.message };
		throw err;
	}
	if (claims.visibility !== "public") {
		return { status: 403, error: `Only public repositories read the shared mbx cache; ${claims.repository} is not.` };
	}
	// Under the account the App's installation is allowed for, since a transferred repository keeps its id.
	const row = await env.DB.prepare(
		`SELECT r.private FROM repositories r JOIN installations i ON i.id = r.installation_id
		JOIN accounts a ON a.github_id = i.account_id WHERE r.id = ?1 AND a.github_id = ?2`,
	)
		.bind(claims.repositoryId, claims.ownerId)
		.first<{ private: number }>();
	if (row === null) return { status: 403, error: `The Kixel Quest App is not installed on ${claims.repository}.` };
	if (row.private !== 0) {
		return { status: 409, error: `${claims.repository} changed visibility; ask again once Kixel Quest sees it.` };
	}

	return { status: 200, body: await mint(env, claims, now) };
}
