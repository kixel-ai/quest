# [S] Delete jose and verify Cloudflare Access JWTs with @kixel-ai/quest-protocol/oidc

## Goal

Remove `jose` (`6.3.1`) from `packages/server` and unify all RS256 JWKS JWT verification onto Quest's existing zero-dependency Web Crypto verifier in `packages/protocol/src/oidc.ts`.

Non-goals: supporting non-RS256 Access algorithms or changing `/api/query`, `/ingest/*`, or GitHub webhook authentication.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` dependency audit):

- ✅ Delete `jose@6.3.1` (-220 KB unpacked, -9.0 ms cold / -2.7 ms in-process import, -1 Nix `fetchurl` drv in `nix/server.nix`) and parameterize `packages/protocol/src/oidc.ts` so GitHub Actions OIDC and Cloudflare Access share one Web Crypto RS256 JWKS implementation (rejected: keeping `jose` alongside `oidc.ts`).

Implementation and verification checklist:

- **Generalize `packages/protocol/src/oidc.ts`**:
  - Add optional `issuer` (defaulting to `ISSUER`) and `jwks` (defaulting to `${issuer}/.well-known/jwks`) options to `VerifierOptions<C>`, keeping existing GitHub OIDC callers (`packages/cache/src/oidc.ts`, `packages/server/src/oidc.ts`) unchanged.
  - Make refusal/unavailability error messages accurate for non-GitHub issuers (e.g. avoid hardcoding "GitHub" when a custom `issuer`/`jwks` is passed, while preserving existing GitHub OIDC test assertions in `packages/protocol/test/oidc.test.ts`).
  - Add a unit test in `packages/protocol/test/oidc.test.ts` covering custom `issuer` + `jwks` URL verification and 503/network outage handling.
- **Migrate `packages/server/src/access.ts` and tests**:
  - Implement `access(team, audience, fetchKeys)` using `oidc.verifier({ issuer, jwks: `${issuer}/cdn-cgi/access/certs`, audience, fetch: fetchKeys, claims })`, preserving the team-name validation, 16 KB token cap, 60 s clock skew, required `exp`/`sub`/`email` claims, and `payload.type === "app"` check.
  - Map `oidc.Refused` to `null` (401 refusal) and rethrow `oidc.Unavailable` / other errors (503 outage), matching current dashboard behavior.
  - Replace `jose` test helpers (`generateKeyPair`, `exportJWK`, `SignJWT`) in `packages/server/test/dashboard.test.ts` with Web Crypto helpers matching `packages/protocol/test/oidc.test.ts`. Note that `oidc.ts` refuses tokens without a `kid` header before fetching JWKS (Cloudflare Access always sets `kid`), so test missing-`kid` refusal separately and pass a `kid` on the unreachable-JWKS 503 outage test.
- **Clean up manifest and verify**:
  - Remove `"jose"` from `packages/server/package.json` and refresh `bun.lock` (`bun install`), confirming `jose` is gone from `bun.lock`.
  - Run `just check` and `just test` (including `packages/protocol`, `packages/server`, `packages/cache`, and `package-server`).
