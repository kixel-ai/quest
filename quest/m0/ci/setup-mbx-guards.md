# [S] Add write: false, shallow-writer refusal, and probe retries to setup-mbx

## Goal

Add three reusable guards to `.github/actions/setup-mbx` (and `packages/cache/src/mbx.ts` for OIDC read-only credential minting) so downstream repositories like `moq-dev/moq` can drop custom wrapper steps: (1) `mbx-write: false` under `auth: oidc` narrowing an OIDC-admitted writer job to a read-only B2 key and `MBX_REMOTE_MODE=read-only` (never widening a read-only grant), (2) refusing shallow checkouts (`git rev-parse --is-shallow-repository != false`) for effective writers before any publish path so unseeded manifests are never uploaded, and (3) bounded, jittered probe retries (`probe-retries` input) scoped strictly to the setup probe step.

Non-goals: warning-only handling for B2 `503 SlowDown` throttling in `mbx doctor --json` (blocked on upstream `jdx/mr-boxington/discussions/1044`; leave out until `mbx` reliably distinguishes throttling from auth/config failures), allowing `mbx-write: true` to widen an OIDC read-only grant, or refusing shallow checkouts for read-only jobs.

## Plan

Decided 2026-12-10 (maintainer, `/quest-import` of [#1795](https://github.com/kixel-ai/quest/issues/1795)):

- ✅ Mint a real read-only B2 key under `auth: oidc` when `mbx-write: false` is passed (rather than only lowering client `MBX_REMOTE_MODE=read-only` while holding a write-capable B2 key), refuse shallow checkouts only for effective writers, bound/jitter retries strictly on the setup probe, and defer throttle-vs-auth warning until upstream `mbx` supports it (rejected: client-mode-only narrowing; closing and keeping wrapper guards in `moq-dev/moq`).

Implementation design (`.github/actions/setup-mbx/action.yml`, `.github/actions/setup-mbx/configure.sh`, `packages/cache/src/mbx.ts`, `scripts/setup-mbx.test.sh`, `packages/cache/test/`):

1. **OIDC `mbx-write: false` narrowing (expand-before-contract):**
   - Extend `POST /mbx/credentials` in `packages/cache/src/mbx.ts` to accept an optional `{ mode: "read-only" }` request field (ignoring or refusing any attempt to widen a non-writer OIDC claim to `read-write`) and mint a read-only B2 application key + `mode: "read-only"` when requested.
   - Update `.github/actions/setup-mbx/configure.sh` so `auth: oidc` accepts `mbx-write: false` (passing `mode: "read-only"` to `/mbx/credentials` and setting `MBX_REMOTE_MODE=read-only`) while still rejecting `mbx-write: true` under `oidc` (OIDC policy alone grants write).
2. **Shallow-checkout refusal for effective writers:**
   - In `.github/actions/setup-mbx/action.yml` (or `configure.sh`), when effective `MBX_REMOTE_MODE=read-write`, check `git rev-parse --is-shallow-repository` and fail loud with a clear diagnostic unless it outputs `false` (preserving seeded `Cargo.lock` history without blocking shallow read-only jobs).
3. **Bounded probe retries:**
   - Add a `probe-retries` input (default e.g. `6`, passing `MBX_HTTP_RETRIES` strictly to the `Check the mbx cache` probe step and not exporting it globally into `GITHUB_ENV`).
4. **Verification:**
   - Add Worker unit tests in `packages/cache` verifying OIDC writer narrowed to read-only mints a read-only key and OIDC reader requesting write is still read-only/rejected.
   - Extend `scripts/setup-mbx.test.sh` for OIDC `mbx-write: false`, OIDC `mbx-write: true` refusal, shallow writer refusal vs shallow reader allowance, and probe-only retry env scoping; verify `actionlint`/`zizmor`/`shellcheck`.

## Closes

- [#1795](https://github.com/kixel-ai/quest/issues/1795)
