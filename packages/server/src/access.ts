import * as oidc from "@kixel-ai/quest-protocol/oidc";

/** Verifies a request's Access application token, resolving to the verified email, or `null` for a missing or invalid token. */
export type Verify = (request: Request) => Promise<string | null>;

/** Verify a human's application token against the configured Cloudflare Access team and application. */
export function access(team: string, audience: string, fetchKeys?: typeof globalThis.fetch): Verify {
	if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(team) || team.length > 63 || !audience)
		throw new Error("Access needs a Cloudflare team name and application audience");
	const issuer = `https://${team}.cloudflareaccess.com`;
	const verify = oidc.verifier({
		issuer,
		jwks: `${issuer}/cdn-cgi/access/certs`,
		audience,
		fetch: fetchKeys,
		shareFetch: true,
		claims: ({ type, sub, email }) => {
			if (type !== "app" || typeof sub !== "string" || typeof email !== "string" || email.length === 0)
				throw new oidc.Refused("not an application token naming a user's email");
			return email;
		},
	});
	return async (request) => {
		const token = request.headers.get("Cf-Access-Jwt-Assertion");
		if (!token) return null;
		try {
			return await verify(token);
		} catch (error) {
			// Anything else, such as Access's key endpoint failing or answering malformed keys, is an outage.
			if (error instanceof oidc.Refused) return null;
			throw error;
		}
	};
}
