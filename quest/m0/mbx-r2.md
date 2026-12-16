# [M] Move shared mbx-public Rust cache off Backblaze B2 onto Cloudflare R2

## Goal

Migrate `POST /mbx/credentials` (`packages/cache/src/mbx.ts`) and `.github/actions/setup-mbx/configure.sh` off Backblaze B2 (`mbx-public`) onto Cloudflare R2 using scoped per-job temporary credentials, prove `mbx`'s S3 `AWS_SESSION_TOKEN`, `HeadBucket`, and concurrent conditional-write retry behavior against R2, and enable conditional writes on R2 remotes.

Non-goals: migrating `tasks-public` / `tasks-private` off Backblaze B2; refactoring `packages/cache/src/nix.ts` to native R2 Worker bindings (`nix.kixel.quest` is already live on R2 from [#2080](https://github.com/kixel-ai/quest/pull/2080) and [#2088](https://github.com/kixel-ai/quest/pull/2088), and `nix.moq.dev` aliasing is tracked in [nix-cache.md](/quest/m2/nix-cache.md)); touching `moq.pro` B2 storage; or changing OIDC admission policy (public repositories only, `read-write` only for protected `main` `push`/`schedule` runs, and `{"mode":"read-only"}` downgrade).

## Plan

Decided 2026-12-16 (maintainer, `/quest-import` of [#2144](https://github.com/kixel-ai/quest/issues/2144)): ✅ narrow `#2144` to migrating `mbx-public` (`POST /mbx/credentials` and `setup-mbx`) from Backblaze B2 onto Cloudflare R2 with scoped per-job temporary credentials and conditional writes, leaving Nix already on R2 and `tasks-*` on B2 (rejected: bundling `tasks-public`/`tasks-private` B2 migration here, refactoring Nix to native R2 Worker bindings, or closing).

Split into code + live proof here and production cutover in [mbx-r2-rollout.md](/quest/m0/mbx-r2-rollout.md) (which owns `## Closes` for `#2144` so downstream `moq-dev/moq` verification waits until R2 is actually live): `moq-dev/moq`'s `.github/actions/rust-cache/action.yml` pins `kixel-ai/quest/.github/actions/setup-mbx` by commit SHA (`@b6f5362be5da0d2953b8ec99f738c443d0e2fd0a`), and `packages/cache` deploys independently of merges to `main`, so `setup-mbx` must gain optional `AWS_SESSION_TOKEN` support and downstream SHA pins must bump before deploying the Worker switch.

Implementation guidance:

- **Provision the R2 proof environment and prove `mbx` S3 behavior before cutover:** create the empty private `mbx-public` R2 bucket in Kixel Quest's Cloudflare account (30-day object expiration lifecycle matching the prior cache policy, public endpoints disabled — zero production traffic hits it until [mbx-r2-rollout.md](/quest/m0/mbx-r2-rollout.md) deploys `packages/cache`) along with least-privilege Cloudflare API credentials for minting R2 temporary access credentials scoped to `mbx-public` (or use a disposable R2 bucket for the proof). Against that bucket, verify:
  - The `mbx` version installed by `.github/actions/setup-mbx/action.yml` accepts `AWS_SESSION_TOKEN` alongside `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` and passes `mbx doctor --json` (including `HeadBucket`) with R2 temporary credentials (`permission: "object-read-only"` and `"object-read-write"`).
  - Document and verify R2's permission scope: Cloudflare's `/r2/temp-access-credentials` endpoint takes a `permission` enum (`"object-read-only"` / `"object-read-write"`, plus optional `prefixes`/`objects` scoping) with no per-action exclude list, so unlike B2's `WRITE` omitting `deleteFiles`, R2 `"object-read-write"` includes object deletion with no hidden-version recovery. Only protected `main` push/schedule runs of admitted `GITHUB_OWNER_IDS` repos receive write credentials for this ephemeral 30-day rebuildable compilation cache (flagged for maintainer confirmation at PR pick).
  - Two concurrent writers updating the same `Cargo.lock` task manifest with conditional writes enabled preserve both writers' entries: a stale conditional PUT fails (`412 Precondition Failed`) and `mbx`'s retry re-reads, merges, and succeeds without clobbering. If `mbx` mishandles concurrent conditional-write retries on R2, add an explicit R2-endpoint override setting `MBX_REMOTE_S3_CONDITIONAL_WRITES=off` in `.github/actions/setup-mbx/configure.sh`, file a follow-up issue, and leave [mbx-r2-rollout.md](/quest/m0/mbx-r2-rollout.md) blocked on resolving it rather than shipping silent manifest loss.
- **Expand `.github/actions/setup-mbx/configure.sh` and `scripts/setup-mbx.test.ts`:**
  - Read optional `sessionToken` from `POST /mbx/credentials` JSON; when present (and non-empty), immediately mask it with `::add-mask::` before printing anything and export `AWS_SESSION_TOKEN` to `GITHUB_ENV`.
  - Keep `sessionToken` optional so `auth: static` and the currently deployed B2 Worker keep working during rollout.
  - Keep `MBX_REMOTE_S3_CONDITIONAL_WRITES=off` scoped to `*.backblazeb2.com` so R2 endpoints run with conditional writes active once the proof passes.
- **Switch `packages/cache/src/mbx.ts` to Cloudflare R2 temporary access credentials:**
  - Replace `b2_authorize_account` + `b2_create_key` with Cloudflare's R2 temporary access credentials API (`POST https://api.cloudflare.com/client/v4/accounts/<accountId>/r2/temp-access-credentials`), minting per-job credentials scoped to `bucket: "mbx-public"` with `parentAccessKeyId`, `permission: write ? "object-read-write" : "object-read-only"`, and `ttlSeconds: LIFETIME` (6 hours, within R2's 7-day maximum).
  - Return `Credentials` with `bucket: "mbx-public"`, `endpoint` from the validated account R2 S3 endpoint (reusing `packages/cache/src/r2.ts` conventions), `region: "auto"`, `mode`, `accessKeyId`, `secretAccessKey`, `sessionToken`, and `expires`.
  - Keep OIDC eligibility identical (`claims.visibility === "public"`, `write` only when `mode === "policy" && claims.ref === "refs/heads/main" && claims.protected && WRITERS.has(claims.event)`, rejecting malformed bodies).
  - Update `packages/cache/wrangler.jsonc` secrets (replace `MBX_B2_KEY_ID` / `MBX_B2_KEY` with least-privilege R2 temp-credential minting secrets), `packages/cache/vitest.config.ts`, `packages/cache/test/cache.test.ts`, `packages/cache/README.md`, and `README.md`.
- **Tests:** offline `scripts/setup-mbx.test.ts` covering OIDC responses with and without `sessionToken` (verifying `::add-mask::`, `AWS_SESSION_TOKEN` export, and conditional-write env behavior for B2 vs R2 endpoints) and `packages/cache/test/cache.test.ts` exercising the Wrangler Worker against a faked Cloudflare temp-credentials API (`object-read-only` vs `object-read-write` scoping, `{"mode":"read-only"}` downgrade, private repo 403, upstream error propagation).

## Related

- [Cut over and verify mbx-public on Cloudflare R2](/quest/m0/mbx-r2-rollout.md) - bumps downstream `setup-mbx` pins, deploys the Worker, verifies live hosted Rust builds, and closes `#2144`
- [Alias nix.moq.dev onto nix.kixel.quest](/quest/m2/nix-cache.md) - separate Nix cache alias work
- [moq-dev/moq#12085](https://github.com/moq-dev/moq/issues/12085) - B2 `503 SlowDown` throttling triage that triggered the R2 move
