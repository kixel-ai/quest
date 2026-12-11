# [S] Add write: false, shallow-writer refusal, and probe retries to setup-mbx

## Goal

Add three reusable guards to `.github/actions/setup-mbx` (and `packages/cache/src/mbx.ts` for OIDC read-only credential minting) so downstream repositories like `moq-dev/moq` can drop custom wrapper steps: (1) explicit `mbx-write: false` under `auth: oidc` narrowing an OIDC-admitted writer job to a read-only B2 key and `MBX_REMOTE_MODE=read-only` (while omitted `mbx-write` preserves OIDC policy and `mbx-write: true` never widens a read-only grant), (2) refusing shallow checkouts (`git -C <path> rev-parse --is-shallow-repository != false`) for effective writers before any publish path so unseeded manifests are never uploaded, and (3) bounded, jittered probe retries (`probe-retries` input) scoped strictly to the setup probe step.

Non-goals: warning-only handling for B2 `503 SlowDown` throttling in `mbx doctor --json` (blocked on upstream `jdx/mr-boxington/discussions/1044`; leave out until `mbx` reliably distinguishes throttling from auth/config failures), allowing `mbx-write: true` to widen an OIDC read-only grant, or refusing shallow checkouts for read-only jobs.

## Plan

Decided 2026-12-10 (maintainer, `/quest-import` of [#1795](https://github.com/kixel-ai/quest/issues/1795)):

- ✅ Mint a real read-only B2 key under `auth: oidc` when explicit `mbx-write: false` is passed (rather than only lowering client `MBX_REMOTE_MODE=read-only` while holding a write-capable B2 key), refuse shallow checkouts only for effective writers, bound/jitter retries strictly on the setup probe, and defer throttle-vs-auth warning until upstream `mbx` supports it (rejected: client-mode-only narrowing; closing and keeping wrapper guards in `moq-dev/moq`).

Implementation design (`.github/actions/setup-mbx/action.yml`, `.github/actions/setup-mbx/configure.sh`, `.github/workflows/platform.yml`, `packages/cache/src/mbx.ts`, `scripts/setup-mbx.test.sh`, `packages/cache/test/`, `README.md`):

1. **OIDC `mbx-write: false` narrowing (expand-before-contract):**
   - Extend `POST /mbx/credentials` in `packages/cache/src/mbx.ts` to accept an optional `{ mode: "read-only" }` request field (ignoring or refusing any attempt to widen a non-writer OIDC claim to `read-write`) and mint a read-only B2 application key + `mode: "read-only"` when requested.
   - Change `mbx-write`'s default in `.github/actions/setup-mbx/action.yml` from `"false"` to `""` (empty means Kixel Quest OIDC policy decides under `auth: oidc`, and read-only under `auth: static`), and update `configure.sh:24` to accept `"" | true | false`.
   - Under `auth: oidc`, keep omitted `mbx-write` (`""`) preserving Kixel Quest's OIDC policy (so existing protected-main writers without `mbx-write` continue writing), pass `{ mode: "read-only" }` to `/mbx/credentials` only on explicit `mbx-write: false` (setting `MBX_REMOTE_MODE=read-only`), and keep rejecting `mbx-write: true` under `oidc`.
2. **Shallow-checkout refusal for effective writers (and shipped callers):**
   - Add an optional `path` input (default `.`) to `.github/actions/setup-mbx/action.yml` naming the repository checkout to inspect.
   - When effective `MBX_REMOTE_MODE=read-write`, check `git -C "$CHECKOUT_PATH" rev-parse --is-shallow-repository` and fail loud with a clear diagnostic unless it outputs `false` (preserving seeded `Cargo.lock` history without blocking shallow read-only jobs).
   - Update both callers in `.github/workflows/platform.yml` (`:148-175` and `:278-302`) in the same PR to pass `path: repo` to `setup-mbx` and set `fetch-depth: 0` whenever `inputs.mbx-write == true` (as well as when `inputs.base != ''`), and update the OIDC example in `README.md:2415` to set `fetch-depth: 0` for writer jobs.
3. **Bounded probe retries:**
   - Add a `probe-retries` input (default e.g. `6`, passing `MBX_HTTP_RETRIES` strictly to the `Check the mbx cache` probe step and not exporting it globally into `GITHUB_ENV`).
4. **Verification:**
   - Add Worker unit tests in `packages/cache` verifying OIDC writer narrowed to read-only mints a read-only key and OIDC reader requesting write is still read-only/rejected.
   - Extend `scripts/setup-mbx.test.sh` for OIDC omitted `mbx-write` (preserves OIDC write), explicit OIDC `mbx-write: false` (narrows to read-only), OIDC `mbx-write: true` refusal, static omitted `mbx-write` (defaults to read-only), `path`-scoped shallow writer refusal vs shallow reader allowance, and probe-only retry env scoping; verify `actionlint`/`zizmor`/`shellcheck`.

## Closes

- [#1795](https://github.com/kixel-ai/quest/issues/1795)
