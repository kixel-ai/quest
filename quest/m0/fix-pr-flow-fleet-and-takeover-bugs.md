# [M] Fix PR workflow, fleet placement, body rollback, takeover, and next/checks bugs

## Goal

Fix the verified runtime bugs across `packages/cli/src/pr/` and `packages/cli/src/commands/next.ts`: exhausted shared-account entries outranking healthy fallbacks in `fleet.ts` (while preserving `entry`-first ranking per `docs/pull-requests/next.md`), `patchBody` conflict-rollback failure under `userContentEdits` lag, `takeover()` TOCTOU hold bypass and deleted-author crash, `next/checks.ts` workflow-trigger misclassifications, and `next/apply.ts`/`read-token.ts`/`hold.ts`/`writes.ts`/`retire.ts`/`claims.ts` edge cases.

Non-goals: splitting `pr/hold.ts` into separate modules (tracked in `/quest/m1/cli-redesign/split-pr-hold-and-github-client.md`), or short-blip spillover/CPU-peak learning (`#3011`).

## Plan

Decided 2026-12-31 (maintainer, `/quest-plan` after codebase bug hunt): ✅ isolate `packages/cli/src/pr/` runtime fixes into a focused `[M]` quest, preserving `docs/pull-requests/next.md`'s `entry`-first ranking by consulting `sharedAccountReadings()` inside `passedOver()`/`unreviewable()` (rejected: sorting `tier` before `entry`, which would demote an unknown-quota first-choice host behind a fallback model; bundling `packages/github` and `cli/src/review` changes into the same PR).

- **Fleet placement & `next` (`packages/cli/src/pr/fleet.ts`, `packages/cli/src/commands/next.ts`, `packages/cli/src/pr/next/{checks,apply}.ts`):**
  - In `fleet.ts:300-348,396-441`, pass `sharedAccountReadings(state, item.models)` into `place()`, `passedOver()`, and `unreviewable()` so an entry whose shared account is proven exhausted (`0%`) by a fresher sibling is treated as passed over (keeping `a.ranked.entry - b.ranked.entry` ahead of `a.tier - b.tier` so unknown-quota preferred models still rank ahead of fallbacks).
  - Fix `admitHost` (`fleet.ts:141-149`) so local leases created by `admission.admit(..., { tryOnly: true })` are not leaked when `printLease !== true`, and exclude `securityPassExempt` in-base bots from external-contributor 2-seat enforcement in `commands/next.ts:128-130`.
  - In `pr/next/checks.ts:22-30,86-98`, distinguish `pull_request` / `pull_request_target` from `pull_request_review*`, ignore base-repo `on: push` triggers for fork PRs, honor negated `!` branch globs, and recognize mixed `[main, 'quest-queue/**']` triggers.
  - In `pr/next/apply.ts:138-139,185-232`, skip unprobed hosts already recorded at `stage: "probe"` so busy rounds do not double-log `stage: "admit"` errors or drop items out of `deferred: "busy"`, and avoid misattributing `guard()` errors to a prior loop host.
- **PR body writes, `takeover()`, and hold/land/retire helpers (`packages/cli/src/pr/{body,takeover,hold,land,writes,retire,read-token,claims}.ts`):**
  - In `pr/body.ts:79-89,134-142` (`restBodyUpdate`, `patchBody`), track edit IDs/timestamps rather than `values.includes(body)` so reverting to a previously seen body (`A -> B -> A`, including `patchBody`'s own conflict rollback) works cleanly under `userContentEdits` lag.
  - In `pr/takeover.ts:73-115`, re-verify `keep(now, token)` / `unheld(now)` after re-reading `now` (closing the TOCTOU duplicate-PR window) and fall back to `"ghost"` when `row.user === null`.
  - Fix `pr/hold.ts:723` + `pr/land.ts:17` (pass `repositoryReader` in `quest-land`-gated `land()`), `pr/hold.ts:1158-1180` (distinguish lost-DELETE retry from rate-limit resend in `Labels.remove`), `pr/writes.ts:196-208` (read `target.base.repo.full_name` and skip `/user` for App tokens), `pr/retire.ts:163-179` (adopt concurrently opened retirement PR on 422), `pr/read-token.ts:183-360` (avoid 5-minute hot broker polling loop on near-expiry tokens), and `pr/claims.ts:210-250` (avoid eagerly requiring a personal write token on read-only `upstream()` callers).
- **Proof & verification:**
  - Extend `packages/cli/test/next-fleet.test.ts` property tests to multi-entry ladders with `0%` sibling exhaustion and `unreviewable()` checks.
  - Extend `packages/cli/test/body.test.ts` to test `A -> B -> A` and conflict rollback under 1-read `userContentEdits` lag.
  - Add end-to-end `takeover()` tests (hold loss mid-takeover, deleted author) and matrix tests for `next/checks.ts`.
  - Run `just gate`.

## Related

- [admit/next spillover, CPU peaks, and review-host placement](https://github.com/kixel-ai/quest/issues/3011) - complementary `fleet.ts` placement heuristics
