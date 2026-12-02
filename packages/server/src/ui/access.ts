import { createRemoteJWKSet, customFetch, errors, jwtVerify } from "jose";

/** Verify a human's application token against the configured Cloudflare Access team and application. */
export function access(team: string, audience: string, fetchKeys?: typeof globalThis.fetch) {
	if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(team) || team.length > 63 || !audience)
		throw new Error("Access needs a Cloudflare team name and application audience");
	const issuer = `https://${team}.cloudflareaccess.com`;
	const keys = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`), { [customFetch]: fetchKeys });
	return async (request: Request): Promise<boolean> => {
		const token = request.headers.get("Cf-Access-Jwt-Assertion");
		if (!token || token.length > 16384) return false;
		try {
			const { payload } = await jwtVerify(token, keys, {
				issuer,
				audience,
				algorithms: ["RS256"],
				requiredClaims: ["exp", "sub", "email"],
			});
			return payload.type === "app" && typeof payload.email === "string" && payload.email.length > 0;
		} catch (error) {
			// Anything the token alone can cause is a refusal; only failing to read or parse Access's keys is an outage.
			if (
				error instanceof errors.JOSEError &&
				!(error instanceof errors.JWKSTimeout) &&
				!(error instanceof errors.JWKSInvalid)
			)
				return false;
			throw error;
		}
	};
}
