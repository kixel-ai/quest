# [M] Support parallel two-half bisection (candidate-b) in quest-land and queue-run

## Goal

Cut `quest-land` failed-batch bisection wall-clock latency in half by running both bisection halves concurrently (`quest-queue/<base>/candidate` and `quest-queue/<base>/candidate-b`), while remaining backwards-compatible with downstream repositories whose queue workflow still triggers only on `candidate` and without widening task-cache OIDC trust.

Non-goals: speculative multi-candidate trains during normal (non-failing) batch operation, adding a new `quest.toml` option, or trusting `candidate-b` in `packages/cache` OIDC (bisection halves on `candidate-b` still use public caches and run normally without requiring a cache Worker allowlist).

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` scaling audit): ✅ bisect failed `quest-land` batches using 2 parallel candidate halves (`candidate` and `candidate-b`), gated solely on a workflow trigger literally naming `quest-queue/<base>/candidate-b` (no new `quest.toml` key) while keeping `candidate-b` untrusted by `packages/cache` OIDC so no Worker allowlist or trust-boundary expansion is needed (rejected: adding `[land] parallel_bisect` in `quest.toml`; trusting `candidate-b` globally or via a `CANDIDATE_B_REPOS` Worker allowlist; staying permanently on serial bisection; shipping multi-candidate speculative trains now).

Implementation:

- **Accept `candidate-b` in `queue-run` and this repo's queue workflows (`.github/actions/queue-run/action.yml`, `.github/workflows/queue*.yml`)**:
  - Update `.github/actions/queue-run/action.yml` and this repository's `.github/workflows/queue*.yml` to accept both `refs/heads/quest-queue/<base>/candidate` and `refs/heads/quest-queue/<base>/candidate-b`, keeping the `github.ref_protected` guard intact (so an unprotected `candidate-b` can never execute untrusted code on self-hosted runners) and keeping `TRUSTED_CANDIDATES` in `packages/protocol/src/task-cache.ts` and `packages/cache/src/tasks.ts` unchanged so `candidate-b` cannot write or read private task-cache passes.
- **Literal-trigger opt-in parallel two-half bisection in `OwnQueue` (`packages/land/src/land-queue.ts`, `packages/land/src/land-watch.ts`)**:
  - Extend persisted queue state (`QUEUE_STATE`) to track an optional secondary bisection slot (`candidate-b`) alongside the primary `candidate` slot when `suspects.length > 1`.
  - **Never infer `candidate-b` support from wildcard triggers** (`quest-queue/**` or `quest-queue/<base>/*`), because existing downstream workflows and pinned `queue-run` actions reject non-`candidate` refs and would drop healthy PRs. Enable parallel bisection **only** when a workflow on the base commit literally names `quest-queue/<base>/candidate-b` in `on.push.branches`. When present, push both halves (`suspects[0..mid]` on `candidate`, `suspects[mid..]` on `candidate-b`) in parallel; otherwise stay on serial single-candidate bisection.
  - When either half passes while the other fails, land the passing half immediately (after confirming base hasn't diverged or rebuilding on the updated base if both pass) and continue bisecting only the failing half; clean up both candidate refs on completion or abort.
- **Docs (`docs/merge-queue.md`, `docs/github-actions.md`)**:
  - Document the mandatory two-step opt-in order: (1) extend the repository's branch ruleset so `quest-queue/<base>/candidate-b` is protected and writable only by the queue App and admins (required by the `github.ref_protected` guard in `queue-build.yml`), then (2) add the literal `quest-queue/<base>/candidate-b` trigger and updated `queue-run` ref in `queue.yml`. Note that `candidate-b` stays untrusted by private task caches so adopting it requires no cache Worker allowlist changes.
- **Verification**:
  - Unit tests in `packages/protocol/test/` and `packages/land/test/` covering: `taskCacheTrusted()` continuing to reject `candidate-b` even when `ref_protected: true`; wildcard `quest-queue/**` triggers staying on serial bisection while a literal `quest-queue/<base>/candidate-b` trigger enables parallel bisection; and both-pass, left-pass/right-fail, left-fail/right-pass, and both-fail bisection convergence + ref cleanup.
  - Run `just check` and `just test`.

## Related

- [Cache quest-land push tokens, add repo GC, settle link-only deletes in batches, and pack across conflicts](/quest/m0/scaling/land-token-cache-and-conflict-resilient-batches.md) - base `quest-land` throughput and conflict resilience improvements
