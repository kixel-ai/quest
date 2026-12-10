import { createRemoteJWKSet, customFetch, errors, jwtVerify } from "jose";

/** Verifies a request's Access application token, resolving to the verified email, or `null` for a missing or invalid token. */
export type Verify = (request: Request) => Promise<string | null>;

/** Verify a human's application token against the configured Cloudflare Access team and application. */
export function access(team: string, audience: string, fetchKeys?: typeof globalThis.fetch): Verify {
	if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(team) || team.length > 63 || !audience)
		throw new Error("Access needs a Cloudflare team name and application audience");
	const issuer = `https://${team}.cloudflareaccess.com`;
	const keys = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`), { [customFetch]: fetchKeys });
	return async (request) => {
		const token = request.headers.get("Cf-Access-Jwt-Assertion");
		if (!token || token.length > 16384) return null;
		try {
			const { payload } = await jwtVerify(token, keys, {
				issuer,
				audience,
				algorithms: ["RS256"],
				requiredClaims: ["exp", "sub", "email"],
				// Access stamps `nbf` with its own clock and redirects straight here, as oidc.ts allows for GitHub.
				clockTolerance: 60,
			});
			return payload.type === "app" && typeof payload.email === "string" && payload.email.length > 0
				? payload.email
				: null;
		} catch (error) {
			// What the token alone can cause is a refusal. Anything else, such as Access's key endpoint failing or
			// answering malformed keys (a plain JOSEError), is an outage.
			if (
				error instanceof errors.JWTClaimValidationFailed ||
				error instanceof errors.JWTExpired ||
				error instanceof errors.JWSInvalid ||
				error instanceof errors.JWTInvalid ||
				error instanceof errors.JWSSignatureVerificationFailed ||
				error instanceof errors.JOSEAlgNotAllowed ||
				error instanceof errors.JOSENotSupported ||
				error instanceof errors.JWKSNoMatchingKey ||
				error instanceof errors.JWKSMultipleMatchingKeys
			)
				return null;
			throw error;
		}
	};
}
