# [L] Batch-and-bisect merge queue builds in quest land

## Goal

`quest land watch` batches up to `N` armed picks into a single candidate build on `quest-queue/<base>/candidate` (`ownPass` in `packages/cli/src/land-queue.ts`), lands all `N` picks atomically in pick order from that single green build, and bisects in halves on failure or timeout until a single culprit PR fails alone and is handed to the land fixer. This cuts both CI CPU and wall-clock drain time by up to `N`x on clean batches while keeping zero speculative builds discarded on predecessor failures.

Non-goals: running speculative parallel builds (rejected on 2026-12-10 in [kixel-ai/quest#1754](https://github.com/kixel-ai/quest/pull/1754) because it only cuts wall-clock time while burning extra CPU whenever a predecessor fails), raising `max_entries_to_build` on GitHub's native merge queue (which dispatches one speculative `merge_group` build per PR rather than batching `N` PRs into one build), merging PRs out of pick order, weakening tested-tree equality or live security/review checks before landing, or flipping repository rulesets in this CLI PR (repo ruleset cutovers from GitHub's native `merge_queue` rule to `quest land` happen separately per repository).

## Plan

Decided 2026-12-10 (maintainer, [kixel-ai/quest#1754](https://github.com/kixel-ai/quest/pull/1754)):

- ✅ **Batch-and-bisect instead of speculative stacking:** speculative stacking runs `N` builds in parallel, only cuts wall-clock time, and wastes runner CPU whenever a predecessor fails and stacked children cancel and rebuild. Batch-and-bisect tests up to `N` picks in **1** candidate build, lands all `N` picks together on green (cutting both CI CPU and wall-clock drain time by `N`x), and bisects in halves only on failure (isolating a single culprit in `O(log N)` builds with zero wasted speculative builds and zero retry cost on innocent PRs).
- ✅ **Strictly CPU-optimal (one active candidate per base):** never start speculative successor builds behind an active candidate. Reuse the batch-and-bisect model already proven in `packages/web/src/queue.ts` (scheduled for retirement in [Retire the legacy Cloudflare D1/DO Worker](/quest/m0/visibility/retire-cf-worker.md)) and the `quest-queue/<base>/candidate` commit-chain contract already built by `.github/workflows/queue.yml` and `.github/workflows/queue-build.yml`.
- ✅ **Own-queue is the batching surface (GitHub native merge queue does not batch CI builds):** GitHub's native `merge_queue` ruleset always dispatches one `merge_group` workflow run per queued PR even with `max_entries_to_build > 1`, `max_entries_to_merge > 1`, and `HEADGREEN` (merge limits only group how already-tested entries merge, not how CI builds them). Keep native `merge_queue` rulesets at `max_entries_to_build = 1` (no speculative builds) and migrate repositories onto `quest land watch`'s own batch-and-bisect queue (replacing `merge_queue` with the unreported `quest land` gate check plus App ruleset bypass) to get `N`x CPU and wall-clock savings.

Implementation design:

1. **Batch-size configuration and ruleset preflight (`packages/cli/src/main.ts`, `packages/cli/src/land-watch.ts`, `packages/cli/src/land-queue.ts`, `packages/core/src/core/manifest.ts`):**
   - Add `--batch-size <N>` (positive integer, default `1` for safe opt-in rollout; rollout target `4` to `8`) on `quest land watch`, and an optional `[land]` table with `batch_size` in `quest.toml` (`packages/core/src/core/manifest.ts`, validating a positive integer and failing loud on invalid values).
   - Read `[land] batch_size` from the landed `plan.base.sha:quest.toml` (cached by `baseSha`, defaulting to `1` when absent); `--batch-size` overrides the manifest so hosts can pin or override rollout cleanly, and repositories can tune or roll back `batch_size` via normal PRs without restarting daemons.
   - Keep `batch_size === 1` on the existing single-PR path (`quest-queue/<base>/<pr>` with `HEAD^2 = baseSha` and `prepareHead`/`mergePinned`/`landFallback`) so existing private repositories and classic-protection bases have zero breakage on upgrade.
   - For `batch_size > 1`, verify at pass start that `base` does not use classic branch protection and that the App can bypass every ruleset blocking direct push (`pull_request`, `required_status_checks`, matching `packages/web/src/queue.ts:510-541`), failing loud before building rather than failing after CI finishes.

2. **Persisted batch, bisect, and adaptive-poll state (`packages/cli/src/land-queue.ts`):**
   - Replace the single-PR `Build` record in `queue.json` with a batch-aware state object holding:
     - `active?: Candidate`: the single active candidate build (strictly at most 1 per base), recording `base` (`plan.base.sha`), `branch` (`quest-queue/<base>/candidate`), ordered `members` (`entry`, `pick`, `commit`, `tree`), final `tip` and `tree`, `started`, `lost`, `infraRetried` (boolean, for one bounded runner-failure retry before bisecting), optional `drop` (for singleton failure handoff), and optional `landing` (durable per-member post-fast-forward settlement state, replacing/generalizing `fallback.json`).
     - `pending: number[][]`: ordered list of pending bisect sub-batches (arrays of PR numbers) waiting to be tested in strict pick order.
   - Keep `activeBuild` and `activeBuildChanged` (from adaptive active-build polling) reading `active.tip` and waking a full pass whenever `active.tip` changes or `active.drop` / `active.landing` is set.
   - Keep `prune()` preserving only `active?.branch` and deleting any orphaned `quest-queue/<base>/*` branches left by older daemons or crashes.

3. **Batch assembly and candidate push (`packages/cli/src/land-queue.ts`):**
   - When no `active` candidate or unfinished `landing` exists:
     - If `pending` is non-empty, pop the first sub-batch, filter it to picks still eligible in `plan.queue` (unheld, non-parked, cleared), preserve pick order, and skip empty sub-batches.
     - Otherwise take up to `batchSize` eligible, unheld, non-parked picks from `plan.queue` in pick order.
   - Starting from `tip = plan.base.sha`, assemble the linear commit chain in `queue.root`:
     - Fetch `plan.base.sha` and each pick's `approved` head.
     - Merge `p_i.approved` onto `tip` using the quest merge driver (resolving quest link-list conflicts and pruning finished-quest links).
     - If index `0` conflicts directly against real `plan.base.sha`, drop `p_0` with `merge_conflict` for the land fixer and continue assembling the batch from remaining picks.
     - If index `i > 0` conflicts against unlanded `tip`, do NOT drop or blame `p_i`: stop adding conflicting picks to this batch and leave `p_i` (and any unmerged suffix of a bisect sub-batch) queued for the next pass so a PR is only dropped for conflict when it reproduces directly against real `plan.base.sha`.
     - Create one commit per pick on `tip`:
       - Under `--method squash`: a single-parent squash commit (`-p tip`) with the merged tree, PR author identity preserved, and message `<title> (#<number>)` with CI-skip markers (`[skip ci]`, `[ci skip]`, `[no ci]`, `[skip actions]`, `[actions skip]`) unbracketed (matching `unskipped()` in `packages/web/src/queue.ts:70-71` and `.github/workflows/queue-build.yml:61-75`).
       - Under `--method merge`: a two-parent merge commit (`-p tip -p p_i.approved`) with the merged tree and the same unskipped message.
     - Advance `tip` and record `{ entry, pick, commit, tree }`.
   - Push final `tip` to `quest-queue/<base>/candidate` (requesting workflow write permission whenever `baseSha..tip` touches `.github/workflows`), persist `active` to `queue.json`, and update each member's `quest queue` check run. Note: when `batch_size > 1`, even a 1-PR batch or bisect leaf uses `quest-queue/<base>/candidate` so the repository's workflow contract stays uniform.

4. **Failure handling, bisection, and invalidation (`packages/cli/src/land-queue.ts`, `packages/cli/src/land-watch-fix.ts`):**
   - Re-read `requirements()` on every pass so any check newly required on `base` while the candidate was running must pass on `active.tip` before landing.
   - **Crash recovery before abandonment:** if `plan.base.sha !== active.base`, first check whether `base` already contains `active.tip` (as after a lost push response during fast-forward, mirroring `#recover` in `packages/web/src/queue.ts:458-461`) and finish post-land settlement instead of abandoning.
   - **External base move or member departure:** if `plan.base.sha !== active.base` (not containing `active.tip`) or any member leaves the queue (disarmed, closed, head moved, held, or ejected), cancel unfinished runs on `active.branch`, clear `active` without splitting or spending retries, filter departed PRs out of `pending`, and immediately rebuild.
   - **Checks failed or timed out (`failed_checks` / `checks_timed_out`):**
     - If `active.members.length === 1`: culprit isolated. Drop that single PR (`drop()` with failing jobs/logs, disarming auto-merge and handing it to the land fixer), clear `active`, and advance.
     - If `active.members.length > 1`:
       - If `failed_checks` and `runnerFailure(jobs)` detects a runner/infrastructure failure before PR code ran and `!active.infraRetried`, cancel and re-push the intact batch once (`infraRetried: true`) before bisecting so a transient runner outage does not fragment a healthy batch.
       - Otherwise cancel unfinished runs on `active.branch`, split `members` at `mid = Math.ceil(members.length / 2)` into `left = members.slice(0, mid)` and `right = members.slice(mid)`, prepend `[left, right]` to `pending` (depth-first left-to-right, strictly preserving pick order and landing verified innocent halves immediately on `base` while testing remaining innocent halves as batches), clear `active` with zero `REQUEUE_LIMIT` or fixer cost, and immediately start `left`.
   - Keep existing lost-push retry and stall handling (`LOST_PUSH_GRACE`, `LOST_PUSH_RETRIES`) across all members of `active`.

5. **Atomic batch landing and durable PR settlement (`packages/cli/src/land-queue.ts`, `packages/cli/src/land-head.ts`):**
   - Once all required checks pass on `active.tip` and `plan.base.sha === active.base`:
     - Re-verify live eligibility of every member before pushing `base` (open, same `enabledAt` and `approved` head, unheld, `causedByRefusal`, `unclearedPick`, head checks, and signals). If any member fails re-check, drop/wait it as appropriate, abandon the batch with zero retry penalty to the remaining members, and immediately rebuild without it.
     - Persist durable `landing` state in `queue.json` (each member's `entry`, `commit`, and settlement phase `pending | commented | moved | closing | done`) BEFORE pushing `base`.
     - Fast-forward `refs/heads/<base>` from `active.base` to `active.tip` in ONE atomic leased push (`--force-with-lease=refs/heads/<base>:<baseSha>`, with workflow token if any member touches `.github/workflows`), guaranteeing all-or-nothing landing of the exact tested tree with zero intermediate untested base tips. If raced, check whether `base` already contains `active.tip`; if not, clear `landing` and rebuild on the new base.
   - Once `base` holds `active.tip`, settle every member `p_i` idempotently (resuming cleanly across restarts, reusing the proven flow from `packages/web/src/queue.ts:1398-1493` and `finishFallback`):
     - Post the landed comment linking `c_i` (`<!-- quest land: landed <c_i> -->`, deduplicated by marker).
     - For same-repo PRs under `--method squash` whose live head is still `p_i.approved`: lease-push `refs/heads/<p_i.branch>` from `p_i.approved` to `c_i` so GitHub marks the PR **Merged**; wait within settle window and close only if GitHub does not mark it merged and the PR's head is still `p_i.approved` or `c_i` (never closing if a writer pushed newer commits).
     - Under `--method merge`, wait briefly for GitHub to mark each PR merged from its merge commit on `base`, closing only if it does not and the head has not moved.
     - For fork PRs (or when head-branch push is refused), close the PR if still at `p_i.approved`.
     - Complete each member's `quest queue` check as `success` ("Landed") and emit `queueReporter(..., "landed")`.
   - Delete `quest-queue/<base>/candidate` once no picks remain queued.

6. **Workflows, telemetry, and documentation (`.github/workflows/queue.yml`, `.github/workflows/queue-build.yml`, `packages/cli/src/land-queue.ts`, `packages/cli/src/land-events.ts`, `README.md`):**
   - Confirm `.github/workflows/queue-build.yml`'s `refs/heads/quest-queue/main/candidate` commit-chain inspection (`compare/main...$SHA`, single-parent squash check, per-pick `quest check --no-stubs`, single `just gate --base "$BASE"` run) matches `land-queue.ts`'s batch commits end-to-end, and update `.github/workflows/queue.yml` and `README.md` comments so they describe `quest land watch`'s batch-and-bisect queue on `quest-queue/<base>/candidate` (instead of the retiring Cloudflare Worker) and note that downstream `quest-queue/**` workflows opting into `batch_size > 1` must compute their diff base via `merge-base <base> HEAD` / `compare/<base>...$SHA` rather than `HEAD^2`.
   - Update `quest queue` check run titles/summaries and `queueReporter` transitions so batched PRs clearly show batch membership and bisect state (e.g., `Building batch of 4 on main`, `Bisecting batch (2 of 4)`), and queued PRs no longer say "tests one pull request at a time".

7. **Verification:**
   - Add unit and real-git state-machine tests in `test/land-queue-*.test.ts` and `test/manifest.test.ts` covering:
     - `[land] batch_size` parsing/validation and `--batch-size` CLI precedence, plus fail-loud preflight refusal on classic branch protection or missing App ruleset bypass when `batch_size > 1`;
     - clean batch of `N` picks (e.g., `N = 4` and `N = 8`): 1 build on `quest-queue/<base>/candidate`, 1 atomic fast-forward of `base`, exact tested-tree match, and all `N` same-repo and fork PRs settled (marked Merged or closed with landed comment);
     - bisection on deterministic culprit (1 bad PR in batch of 4 and 8): splits in halves, lands innocent half immediately, isolates and drops only the culprit with single-PR failure logs and zero `REQUEUE_LIMIT`/fixer cost on innocent PRs;
     - bisection on timeout (`checks_timed_out`) and flake (both halves pass after initial batch failure, landing all PRs with zero drops);
     - bounded single retry of intact batch on runner/infra failure before bisecting;
     - index `0` conflict against real `base` drops immediately, while index `i > 0` conflict against unlanded batch prefix is deferred to the next batch without blaming `p_i`;
     - mid-build departure (disarm, push, hold, ejection), newly required check added mid-build, live pre-land eligibility failure, external base push, crash/restart recovery mid-fast-forward and mid-settlement, adaptive `activeBuildChanged` wakeups on `active.tip`, and `batch_size = 1` preserving legacy serial behavior;
     - replay of `.github/workflows/queue-build.yml`'s `compare/main...$SHA` pick-inspection logic against a multi-PR candidate chain generated by `land-queue.ts` (including a PR title containing `[skip ci]`).
   - Measure before/after CI CPU builds and wall-clock drain time on a simulated multi-PR backlog (clean backlog and 1-culprit backlog at `batch_size = 1` vs `4` vs `8`) and record the numbers in PR `## Validation`.

## Closes

- [#1742](https://github.com/kixel-ai/quest/issues/1742)

## Related

- [Park base-blamed PRs in quest land until the base advances](/quest/m0/land-base-parking.md) - prevents a broken base from wasting queue builds and fixer runs on doomed PRs
