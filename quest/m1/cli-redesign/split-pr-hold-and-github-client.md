# [M] Decompose pr/hold.ts and github/client.ts into focused modules with hold-lock interleaving proof

## Goal

Split `packages/cli/src/pr/hold.ts` (1,285 LOC) and `packages/github/src/client.ts` (1,676 LOC) into focused, single-responsibility modules, tighten `Labels.claims` permission checks and `take()` cleanup, and add a seeded crash-interleaving state-machine test for hold locking.

Non-goals: changing public CLI flags or GitHub REST/GraphQL wire behavior.

## Plan

Decided 2026-12-31 (maintainer, `/quest-plan` after codebase bug hunt): ✅ separate `hold.ts` and `client.ts` into focused modules after their `m0` bug fixes land, using `## Required` to prevent merge churn (rejected: bundling `hold.ts`/`client.ts` with unrelated CI/cache monolith splits).

- **`packages/cli/src/pr/hold.ts`:**
  - Split into `hold-lock.ts` (`Labels`, `take`, `release`, `keep`), `ready.ts` (`finish`), and `land-flow.ts` (typed pipeline sharing one `repositoryReader` context).
  - Fix `take()` (`hold.ts:147-151`) to check `kept.voided` before running takeover `withdraw` scans on non-takeover takes, and validate write permission rather than `author_association` (`MEMBER`/`COLLABORATOR`) in `Labels.claims` (`hold.ts:1197-1204`).
  - Add a seeded crash-interleaving state-machine test for `hold-lock.ts` covering concurrent `take`, `claim`, `--takeover=ended`, `release`, and lost-HTTP-response retries.
- **`packages/github/src/client.ts`:**
  - Separate into `http.ts` (transport, retry, rate-limit, token rotation), `etag-cache.ts` (cache keys, `settled`, `sensitive`/isolation, 304 refresh), `mutations.ts` (idempotent repeat/confirm and `land`), and `requirements.ts` (branch protection and rulesets).
- **Verification:** `just gate` passes with all existing GitHub/PR tests plus the new `hold-lock` interleaving suite green.

## Required

- [Fix GitHub ETag disk-cache bypass, watchPull event loss, and client/files bugs](/quest/m0/fix-github-client-cache-and-wait-bugs.md) - patches `client.ts` before it is split
- [Fix PR workflow, fleet placement, body rollback, takeover, and next/checks bugs](/quest/m0/fix-pr-flow-fleet-and-takeover-bugs.md) - patches `hold.ts` before it is split
