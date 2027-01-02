# [S] Retire the private Nix cache release branch exception

## Goal

Remove the temporary private/internal `refs/heads/release` Nix cache push exception from `packages/cache/src/policy.ts`, update its rejection tests and `packages/cache/README.md`, and deploy `packages/cache` once the last private deployment previously publishing from protected `release` has verified production Nix cache writes and substitution from protected `stable`.

Non-goals: altering tag push rules (`refs/tags/*`), changing public or `main`/`stable` branch policy, or adding runtime GitHub API repository-inventory scanning to the stateless Worker (`policy.ts` remains a pure JWT claim evaluator).

## Plan

Decided 2027-01-02 (orchestrator, `/quest-import` triage): ✅ plan retiring the `refs/heads/release` exception as a standalone waiting `m1` quest representing the contract half of the deployed expand-contract security policy in `packages/cache` (rejected: removing the exception immediately, which would strand the remaining private deployment publishing from protected `release`; folding into `/quest/m0/ci/quest-stable-release-cutover.md` or `/quest/m2/nix-cache.md`, which track independent waits; adding runtime GitHub API inventory calls inside `packages/cache`, which would violate its stateless JWT-only policy design).

- **Confirm `## Waiting` cleared before editing:**
  - Re-scan private and internal repositories across all allowed cache owners (`GITHUB_OWNER_IDS`) with `gh api "repos/$repo/actions/workflows/nix-cache.yml/runs?branch=release&event=push&per_page=1"` (failing closed on any inconclusive API response) to confirm zero active `release`-branch Nix cache publishers remain and that the migrated deployment has verified both cache writes and production substitution from protected `stable`.
- **Policy, tests, and documentation (`packages/cache`):**
  - Remove `deployed` (`claims.ref === "refs/heads/release" && claims.visibility !== "public"`) from `admitNixPush` in `packages/cache/src/policy.ts:81-90` and drop `private release` from the 403 refusal message so only protected `refs/heads/main`, `refs/heads/stable`, and guarded `refs/tags/*` may push.
  - Update `packages/cache/test/cache.test.ts:877-895`, `packages/cache/test/cache.test.ts:992-1008`, and the OIDC isolation matrix (`packages/cache/test/cache.test.ts:1547-1616`, flipping `["heads/release", null, true, []]` at `:1552` to `false`) so protected private and internal `refs/heads/release` pushes return `403` while protected `stable` and tag writes stay unchanged.
  - Update `packages/cache/README.md:30` to remove "a private or internal repository's protected `release`" from the allowed push refs.
- **Verification and deploy:**
  - Run `bun run --cwd packages/cache check && bun run --cwd packages/cache test` and `just fast && just gate`.
  - Deploy `packages/cache` and verify `X-Cache-Worker-Version` on Nix cache responses reflects the new Worker version.

## Waiting

- Cache owners: zero active `release`-branch `.github/workflows/nix-cache.yml` push runs remain across all allowed cache owners (`GITHUB_OWNER_IDS`), and the last private deployment previously publishing from protected `release` has verified production Nix cache writes and substitution from protected `stable`; verify by checking `gh api "repos/$repo/actions/workflows/nix-cache.yml/runs?branch=release&event=push&per_page=1"` across all allowed owners' private/internal repositories and confirming green `stable` publisher runs plus production substitution readback.

## Closes

- [kixel-ai/quest#3158](https://github.com/kixel-ai/quest/issues/3158) - Retire the private Nix cache release branch exception after the last deployment moves

## Related

- [Cut kixel-ai/quest releases over to main -> stable promotion](/quest/m0/ci/quest-stable-release-cutover.md) - sibling `stable` cutover quest that references `#3158`
- [Alias nix.moq.dev onto nix.kixel.quest after moq-dev/moq migrates](/quest/m2/nix-cache.md) - independent Nix cache migration quest
