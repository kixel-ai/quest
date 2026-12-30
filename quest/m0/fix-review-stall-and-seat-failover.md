# [S] Fix cross-host review_stall blindness and Seat-2 failover ping-pong

## Goal

Make `quest review` and `quest next` detect consecutive failing review attempts and carried findings reliably across hosts, harness failovers, level raises, and alternating seat failures (`STALL_ROUNDS = 3`, non-locking), and keep Seat 2 sticky to an already-continuing backup session on the ladder instead of ping-ponging into full Round-1 re-audits.

Non-goals: adding spend-cap circuit breakers (violates [VISION.md](/VISION.md#bets-to-favor) and [VISION.md anti-goals](/VISION.md#anti-goals), `VISION.md:17, 26`, and [2026-12-29-vision-leverage-and-verification.md](/docs/decisions/2026-12-29-vision-leverage-and-verification.md)), re-ranking built-in writer/review ladders (already Opus-first for writers/iterates and reviews, with Astra `medium` on `XS`–`L` reviews per [2026-12-21-opus-5-6-writers.md](/docs/decisions/2026-12-21-opus-5-6-writers.md) and [2026-12-25-opus-first-reviews.md](/docs/decisions/2026-12-25-opus-first-reviews.md); cohort evaluation lives in [Model check](/quest/m1/model-check.md)), editing host `~/.config/quest/models.json` overrides (belongs in host config per [2026-12-27-scope-reset-and-routing-config.md](/docs/decisions/2026-12-27-scope-reset-and-routing-config.md)), or breaking `State.sessions`'s single-session-per-seat invariant (`packages/cli/src/review/state.ts:413-415`).

## Plan

Decided 2026-12-30 (maintainer, `/quest-import` [#2957](https://github.com/kixel-ai/quest/issues/2957)):

- ✅ Fix the two verified mechanical bugs behind runaway review loops: PR-level cross-host/failover `review_stall` blindness (tightening `--new` so only a passing review, attested acceptance, or write-access comment resets the failing-attempt streak rather than `--new` or a fresh local session) and Seat-2 backup stickiness on non-spared rounds (amending [2026-12-27-restore-two-seats-and-neon.md](/docs/decisions/2026-12-27-restore-two-seats-and-neon.md) so a backup that already took Seat 2 continues incrementally on that PR rather than reverting mid-PR to a fresh Round-1 audit once a higher-ranked reviewer recovers); explicitly reject spend caps and built-in model-ladder re-ranking (rejected: adding per-PR spend/round circuit breakers; re-ranking built-in `models.ts` ladders ahead of cohort readout; closing `#2957` and filing a separate issue; closing `#2957` without planning yet).

### 1. Unify and fix `review_stall` (`packages/cli/src/review/stall.ts`, `review.ts`, `hydrate.ts`, `state.ts`, `packages/cli/src/pr/next/gather.ts`, `docs/review/rounds.md`)

- **PR-level consecutive failing-attempt counting (`packages/cli/src/review/stall.ts:8-73`):**
  - Drop `ordered === false` attempts (such as replayed passes uploaded without `order` at `packages/cli/src/review/record.ts:636` and sorted last by `packages/server/src/endpoints/pr-state.ts:237-242`, as `packages/cli/src/review/hydrate.ts:93` already excludes them when finding the latest run) from both the streak and the `latest` slice, while keeping `acceptance()` filtering (`stall.ts:41-42`) for older servers that omit `ordered`.
  - Deduplicate recorded attempts inside `attemptStall()` by their set of turn IDs (`seats.map((s) => s.id)`), counting each distinct set of turns once so a status-retry duplicate upload (`packages/cli/src/review/hydrate.ts:100`) never counts as two failing rounds.
  - Change `attemptStall()` (`stall.ts:45-73`) from per-seat same-harness strictly-increasing-round streaks (`turnOf(found).harness !== turnOf(after).harness || turnOf(found).round >= turnOf(after).round`) to PR-level consecutive failing attempts (`seats.some((s) => s.open)`) counted backward from the end of `counted`, breaking only on a passing ordered attempt (`!seats.some((s) => s.open)`).
  - Do not break the streak on harness failovers, level bumps, `round = 1` restarts from cross-host runs / `--new` / fresh local sessions, or alternating `pick`/`second` open findings across consecutive rounds.
  - Keep `STALL_ROUNDS = 3`, the carried-finding check (`a finding stayed open through 2 more rounds`), and non-locking escalation (`packages/core/src/pr-policy.ts:772-775`).
- **Agree between `quest review` and `quest next` (`packages/cli/src/review/review.ts:277, 784-785`, `packages/cli/src/review/hydrate.ts:120-128`, `packages/cli/src/review/state.ts`, `packages/cli/src/pr/next/gather.ts:264-273, 371-392`):**
  - Feed `progress.attempts` (already fetched at `review.ts:277`) plus the current local run's synthesized `ReviewAttempt` (linking `carriedTo` edges from `opens` to `done` and deduplicating turns already recorded in `progress.attempts`) into `quest review`'s stall check so `quest review`'s `next escalate` and `quest next`'s `review_stall` agree across multi-host `/quest-yolo` runs.
  - Share the `stallSince` / `answered` boundary helper between `gather.ts:371-392` and `quest review` (`review.ts:784-785` / `record.ts`), bounding recorded attempts to failing `quest review` statuses strictly after `answered = Math.max(prior?.acceptedAt ?? -Infinity, lastWriterCommentAt, lastSuccessStatusAt)` (plus 1 for the current unposted failing run in `quest review`, fetched lazily only when the current run is failing and the unbounded check would stall).
  - Persist an optional `failedAt?: number[]` list on local `State` (`packages/cli/src/review/state.ts`, compatible with existing files under `strict: false`) recording failing-attempt timestamps since the last passing review or attested acceptance, retained across `--new`, harness failovers, level bumps, and alternating seats so offline/no-ingest runs compute the same PR-level failing-attempt streak since `answered` even when `--new` drops `sessions` or failover replaces Seat 2.
  - Inspect and fix hydrated `Open` items in `packages/cli/src/review/hydrate.ts:120-128` where `at` and prior `carries` provenance are currently dropped, deriving prior-carry provenance from `attempts`'s `carriedTo` chain so cross-host carried findings trigger escalation cleanly instead of silently failing `finding.carries !== undefined && at !== undefined && at > since` (`stall.ts:27-33`).
- **Docs (`docs/review/rounds.md:57-67`):**
  - Update the stall rules to state that a review stalls on 3 consecutive failing review attempts on the PR (across hosts, seats, failovers, and fresh sessions) or when a finding is carried through 2 more rounds, and that only a passing review, an attested acceptance, or a write-access comment resets the count — not `--new` or a fresh session (matching [#2930](https://github.com/kixel-ai/quest/pull/2930)); on a fork PR without write access (where unattested `quest review accept` is not saved per `packages/cli/src/review/record.ts:567, 639`), only a passing review (or a maintainer's comment or attested acceptance) restarts it.

### 2. Make Seat 2 sticky to a continuing ladder session (`packages/cli/src/review/review.ts:670-684`, `packages/cli/src/review/seats.ts:107-117, 341-380`, `packages/cli/src/review/lineup.ts:48-67`, `packages/cli/src/review/models.ts:61`, `docs/review/seats.md:17-18`)

- Export `continues` from `packages/cli/src/review/seats.ts:366-367` (which already verifies `matchesSeat` — same seat, model, effort, base ref, instructions/rules digests, head present — and `covers(root, previous.mergeBase, change.mergeBase)`).
- In `packages/cli/src/review/review.ts:670-684`, on non-spared (`!spare`) rounds before seating a fresh `order[1]` with `session = undefined` (guarded PRs where `both` is true, or unguarded PRs whose new files make `sparable()` false) and before the diff-identical replay check (`review.ts:686-718`):
  - When `second !== undefined && auto && (second.session === undefined || !continues(shared, second))` and Seat 2 is not locked to an `owed` contributor `Security pass:` settler (`!owed.has(second.reviewer.harness)` and `second.settles.length === 0`, preserving `review.ts:387`, `lineup.ts:48-67`, and `seats.ts:96-111`), scan non-`pick` available ladder entries in `order` (`reviewer.harness !== pick.reviewer.harness` and `!sameModel(reviewer.model, pick.reviewer.model)`) for an entry whose saved `second` session (`sessionIn(sessions, reviewer, second.seat)`) satisfies `continues(shared, candidate)` — matching the scan `sparable` already performs at `review.ts:676-679`.
  - If found, assign `seats[1] = candidate` so Seat 2 continues incrementally with `since.patch` (or repeats/replays when unchanged) instead of launching a full Round-1 audit on `order[1]` and clobbering the saved `second` session at `review.ts:807`.
- Keep `State.sessions`'s single-session-per-seat invariant (`state.ts:413-415`) with zero Seat-2 session schema changes, preserve `runSeats` failover (`review.ts:735-743`) back to `order[1]` if the sticky backup itself becomes unavailable, and keep `routing(entry).passed` (`review.ts:659-669`) clean (no false outage recorded against `order[1]` when a backup stays sticky).
- Update `docs/review/seats.md:17-18` and the `Ladder` doc comment in `packages/cli/src/review/models.ts:61` to note that once a backup takes Seat 2 on a PR, later continuing rounds keep that backup seated until a fresh full audit is needed (such as a level/effort/rules change or `--new`), unless a contributor `Security pass:` finding is owed by another reviewer.

### 3. Verification

- Add unit and matrix/property tests across:
  - `packages/cli/test/review-stall.test.ts`: multi-host `round = 1` streaks, harness failovers, level bumps, alternating `pick`/`second` open findings, failing rounds after a replayed (`ordered: false`) pass, duplicate turn-ID retry uploads counted once, `--new` non-reset, passing-review / acceptance / writer-comment resets, and carried-finding chains across hosts and post-answer windows.
  - `packages/cli/test/review-pr.test.ts` and `packages/cli/test/review-levels.test.ts`: `quest review` `next escalate` parity with `progress.attempts` + shared `stallSince` boundary, local `failedAt` persistence across `--new`/failovers without ingest, and writer-comment / acceptance resets.
  - `packages/cli/test/review-hydrate.test.ts`: cross-host carried findings preserving carry provenance into escalation when hydrated from `progress.attempts`.
  - `packages/cli/test/next-decide.test.ts` (and `gather` coverage): `quest next` reporting `review_stall` in exact lockstep with `quest review` on cross-host/failover/alternating streaks and resetting after writer comments or passing reviews.
  - `packages/cli/test/review-second.test.ts`: guarded PRs and new-file unguarded rounds keeping Seat 2 sticky to a continuing backup (`agy`) instead of ping-ponging into full Round-1 `codex` audits, falling back cleanly if the sticky backup goes unavailable, resetting to `order[1]` when `continues()` is false (level/effort/rules change), and never displacing an `owed` contributor `Security pass:` settler.
- Run `just fast` and `just gate`.

## Closes

- [#2957](https://github.com/kixel-ai/quest/issues/2957) - fixes cross-host/failover `review_stall` blindness and Seat-2 failover ping-pong

## Related

- [Model check](/quest/m1/model-check.md) - recurring ClickHouse model-ladder and cohort readout
- [Fix Codex outer exec yield guidance, spike diagnosis, and review harness config](/quest/m0/fix-codex-outer-exec-yield.md) - companion `m0` fix for runaway Codex review polling turns
