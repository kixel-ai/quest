# [S] Require ruleset protection before quest-land enables candidate-b parallel bisection

## Goal

Prevent `quest-land` from pushing bisection builds to an unprotected `quest-queue/<base>/candidate-b` branch whose `github.ref_protected` workflow guard skips required checks and drops innocent PRs (as observed on [kixel-ai/quest#2703](https://github.com/kixel-ai/quest/pull/2703) after [kixel-ai/quest#2705](https://github.com/kixel-ai/quest/pull/2705)), by verifying active GitHub branch/ruleset protection on `candidate-b` before enabling parallel bisection and falling back to serial bisection with a one-time warning when unprotected.

Non-goals: creating or mutating GitHub rulesets from `quest-land`, changing the workflow opt-in literal match in `supportsParallelBisection()`, or widening runner trust for `candidate-b`.

## Plan

Decided 2026-12-26 (maintainer, `/quest-plan` merge-conflict & CI failure audit): ✅ guard `candidate-b` parallel bisection in `packages/land/src/land-queue.ts` by reading active ruleset rules for `candidateBBranch(base)` via GitHub's `/repos/{owner}/{repo}/rules/branches/{ref}` endpoint (`branchRules` in `packages/github/src/client.ts`), staying serial and warning once when `candidate-b` has no active ruleset protection (rejected: trusting `.github/workflows/*.yml` `on.push.branches` alone; calling `requirements()`, whose `/branches/{ref}` lookup 404s whenever ephemeral `candidate-b` does not exist; hard-failing the entire queue pass when `candidate-b` is unprotected, which would halt landings during rollouts).

Implementation:

- **Ruleset protection check (`packages/github/src/client.ts`, `packages/land/src/land-queue.ts`)**:
  - Export a focused helper from `@kixel-ai/quest-github/client` (e.g. `branchProtectionRules(github, repository, branch)` wrapping the existing `branchRules(github, `${base}/rules/branches/${encodeURIComponent(branch)}?per_page=100`)`) that queries **only** `/rules/branches/{ref}` and never `/branches/{ref}`. Verified live against GitHub: `/rules/branches/{ref}` evaluates matching rulesets by branch name even when `refs/heads/quest-queue/<base>/candidate-b` does not currently exist (the normal state after `clear()` deletes it).
  - Classic branch protection is intentionally not queried or accepted for `candidate-b`: classic branch protection cannot grant the queue App `always` bypass to create, force-push, and delete an ephemeral branch, and `/branches/{ref}` returns 404 while the branch is absent. Require an active repository/org ruleset with at least one guarding rule (`GUARDED_RULES` in `land-queue.ts`: `creation`, `update`, `deletion`, `non_fast_forward`, `pull_request`, `required_status_checks`, `merge_queue`).
  - At `ownPass()` (`packages/land/src/land-queue.ts:1742`), only enable `parallelBisection` when `supportsParallelBisection(queue.root, plan.base.sha, base)` is `true` **and** `branchProtectionRules(github, repository, candidateBBranch(base))` includes at least one rule in `GUARDED_RULES`.
  - Cache the protection verdict across idle passes on `OwnQueue` (revalidating when `plan.base.sha` changes or after a bounded TTL, and never caching transient API failures as unprotected).
  - When workflow YAML opts into `candidate-b` but GitHub returns no matching ruleset rule for `refs/heads/quest-queue/<base>/candidate-b`, stay serial (`parallelBisection = false`) and log a clear warning once per process naming the unprotected branch.
  - Also confirm that if `secondary` (`candidate-b`) is already persisted in `queue.json` while protection is missing, an in-flight `candidate-b` is handled cleanly without crashing the pass.
- **Docs & tests**:
  - Update [docs/merge-queue.md](/docs/merge-queue.md) to note that `quest-land` verifies `candidate-b` ruleset protection via `/rules/branches/<ref>` before enabling parallel bisection and stays serial with a warning until a ruleset protects that branch.
  - Add unit tests in `packages/land/test/land-queue-parallel.test.ts` covering: (a) workflow opt-in + protected `candidate-b` **when the `candidate-b` ref does not exist yet** (confirming `/branches/<ref>` is never called and parallel bisection turns on), (b) workflow opt-in + unprotected `candidate-b` stays serial and emits the warning once, and (c) ruleset protection appearing later activates parallel bisection on a subsequent pass.
  - Run `just check` and `just test`.

## Related

- [Spike disjoint-cone parallel landing and sandboxed AST merge replay](/quest/m1/factory-2/spike-disjoint-cone-and-ast-merge.md) - parallel bisection is the current baseline for queue throughput
