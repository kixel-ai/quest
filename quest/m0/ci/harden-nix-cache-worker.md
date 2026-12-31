# [M] Harden Nix cache Worker auth, resumable streaming, and narinfo conflict checks

## Goal

Close the verified security, streaming-reliability, and narinfo-integrity bugs in `packages/cache/src/` (`nix.ts`, `narinfo.ts`, `auth.ts`, `tasks.ts`, `github.ts`, `mbx.ts`) and `packages/protocol/src/oidc.ts`: personal-account `v*` tag bypass onto `nix-public-release`, `resume()` failing to attempt ranged resume or report `access.lost()` on clean premature EOF and burning retries without backoff, header-only `Content-Length` bounds on `push()`, incomplete narinfo conflict checks (`StorePath`/`References`), unvalidated `CA` fields, and token/cache/IPv6 edge cases—backed by exhaustive auth-matrix, narinfo, and stream fault-injection tests.

Non-goals: splitting `packages/cache/src/nix.ts` into sub-modules (tracked in `/quest/m1/cli-redesign/split-nix-cache-worker-modules.md`), changing Cloudflare R2/B2 bucket topology, or rejecting organization `v*` releases guarded by shared organization rulesets (`nix.ts:492-494`).

## Plan

Decided 2026-12-31 (maintainer, `/quest-plan` after codebase bug hunt): ✅ close all verified cache-Worker auth, streaming, and narinfo integrity bugs in `m0` while keeping organization `v*` shared-ruleset releases working (rejected: applying `tagGuarded()` blindly to org `v*` tags where `bypass_actors` is unreadable by the App, or deferring these fixes until the module split).

- **Close personal-account `v*` tag bypass (`packages/cache/src/nix.ts:494,528-548`):**
  - Require `allowed.tagGuarded()` for `v*` tags on personal-account owners (such as `kixelated/*`, which cannot have GitHub organization rulesets) before permitting permanent writes to `nix-public-release`, while keeping organization `v*` tags relying on the shared organization ruleset intact (or adding explicit org-ruleset verification separately).
- **Fix resumable streaming and push bounds (`packages/cache/src/nix.ts:220-232,375-439,522-527,552`):**
  - In `resume()`, when a stream ends cleanly before `length` bytes (`done === true` with `sent < length`), attempt a ranged resume from `from.start + sent` (instead of immediately closing and letting `FixedLengthStream` error without recovery), add bounded jittered backoff (`scheduler.wait`) between resume attempts so brief 503 blips do not exhaust `RESUMES = 5` in milliseconds, and invoke `access.lost()` on exhaustion.
  - Validate `range()` before firing `keep()` via `ctx.waitUntil` (`nix.ts:220-232`) so unsatisfiable `416` requests never trigger wasted R2 reads.
  - Enforce actual request body bytes with `boundedBytes(request, PUSH_LIMIT)` in `push()` instead of relying only on `Number(Content-Length)` (where `""` and `"-1"` pass `Number.isSafeInteger`).
- **Fix narinfo conflict checks and validation (`packages/cache/src/nix.ts:612,639-647,704-705`, `packages/cache/src/narinfo.ts:82-92,132,203`):**
  - Compare `StorePath` and `References` alongside `NarHash` and `NarSize` in `contents()` conflict checks so altered references/store paths cannot silently overwrite and re-sign existing narinfos.
  - Deduplicate duplicate store hashes within a single push batch (`named`) to avoid concurrent R2 `PUT`s to the same key.
  - Validate `CA` syntax and reject embedded `\r` or empty `CA:` in `parseNarInfo()`.
- **Fix token, promise-cache, timeout, and IPv6 bugs (`packages/cache/src/{auth,github,narinfo,mbx,tasks}.ts`, `packages/protocol/src/oidc.ts`):**
  - Unify static-token vs JWT routing in `auth.ts:88-90` using `oidc.isJwt` (matching `nixCredential` at `auth.ts:41-52`).
  - Key `github.ts:19`'s `app.client` cache by `appId` + `pem` and evict rejected promises in both `github.ts:19` and `narinfo.ts:153`.
  - Add `AbortSignal.timeout` and `discard(res)` on error in `mbx.ts:57-76` and cancel error response bodies in `packages/protocol/src/oidc.ts:80`.
  - Canonicalize IPv6 hextets (lowercase, strip leading zeros) and fix IPv4-mapped IPv6 (`::ffff:x.x.x.x`) prefix grouping in `tasks.ts:206-212`.
- **Proof & verification:**
  - Add an exhaustive cache isolation/auth matrix test (`surface × caller × owner × visibility × ref × protected × event × bucket`) and a dedicated `tags.ts` unit/property suite (multi-ruleset composition, `bypass_actors`, wildcards, pagination).
  - Add `fast-check` property tests for `narinfo.ts` (`narChecksum` base32 round-trip, `parseNarInfo`/`signNarInfo`/`storedSignatures`, `StorePath`/`References` conflict rejection) and fault-injection state-machine tests for `nix.ts` `resume()` (clean premature EOF triggers ranged resume + backoff + `access.lost()` on exhaustion).
  - Run `just gate`.
