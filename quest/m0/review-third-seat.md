# [M] Add Neon, Astra, and Fable to top review rungs and never lower rungs

## Goal

Extend the 7-rung `(size + risk)` `REVIEW_RUNGS` ladder (`0..6`) with `gemini-4-neon` (`agy`), `gpt-6.2-astra` (`codex`), and `claude-fable-5-2` (`claude`) on the top rungs — reusing `quest advise`'s read-only `agy` runner and failing loud as an outage when any required seat cannot run — and enforce that a PR's rung never lowers mid-PR across heads or reclassifications:

- **Rung 5 (`L high`, `XL med`):** Sol `xhigh` + Opus `high` + Neon `medium` (3 seats — Neon enters first, ahead of Astra and Fable)
- **Rung 6 (`XL high`, ladder ceiling):** Neon `high` + Astra `high` + Fable `medium` (3 seats — replaces capping out at Opus `xhigh`; stalls at rung 6 hand back to the maintainer with no duplicate rung 7)

Non-goals: using `agy`/Neon, Astra, or Fable for writers, risk classification, or initial rungs `0`–`4`; degrading silently to fewer seats when a required seat is unavailable; lowering rungs on any PR; a separate rung 7.

## Plan

Decided 2026-11-27 (maintainer, `/quest-plan`):

- Goal? ✅ Add Neon via `agy` as the 3rd reviewer on rungs `5` (`Neon medium`)
  and `6` (`Neon high`) of the `(size + risk)` ladder (rejected:
  2 reviewers max without Neon; Neon only on `high` so `XL med` stays 2 seats).
- Outage behavior when `agy` is missing, logged out, at its limit, or
  unsupported on the host (such as macOS's default case-insensitive
  filesystem)? ✅ Fail as an outage, matching how multi-seat rungs fail when
  Sol or Opus cannot run; `--harness` still lets a person override manually
  (rejected: degrade to 2 seats with a warning; fall through to Fable or Astra).

Amended 2026-11-28 (maintainer, `/quest-plan` raising the bar):

- Top rungs & ceiling? ✅ Make rung 6 the ceiling (no duplicate rung 7; stalls at rung 6 hand back to the maintainer), include `gpt-6.2-astra` (`high` via `codex`) and `claude-fable-5-2` (`medium` via `claude`, instead of capping out at Opus `xhigh`, preferring Neon first on rungs 5–6 and recalibrating Fable's ROI per N reviewed PRs from cost/quality stats, since `XL high` PRs are too rare for meaningful daily recalibration), and enforce that a PR's rung never lowers mid-PR across heads or reclassifications:
  - Rung 5 (`L high`, `XL med`): Sol `xhigh` + Opus `high` + Neon `medium`
  - Rung 6 (`XL high`, ceiling): Neon `high` + Astra `high` + Fable `medium`
  (rejected: duplicate rung 7; keeping Sol on rung 6; capping rung 6 at Opus `xhigh`; replacing Sol with Astra on rung 5; keeping `second-seat-ablation` active).

The maintainer authorized the edits this needs in `assets/skills/review.md`,
`assets/skills/merge.md`, `assets/skills/run.md`, and `README.md`.

Recommended, for the implementer to confirm:

- `src/core/reviews.ts`: `"third"` is already in `SEATS` without sending any
  `"third"` rounds yet. Checked 2026-11-28: kixel.quest pins `quest` at
  `a8b9e776d`, whose `SEATS` includes `"third"`, and has deployed it since, so
  clients may post `seat: "third"` with no new `kixel.quest` wire change.
  (Cross-host `level` persistence in `POST /reviews` is handled by
  [Score-progress and dispute stall detection](/quest/m0/advise-stop.md); this
  quest enforces the monotonic rung floor from local `.git/quest/review/` state
  immediately.)
- `src/cli/models.ts`:
  - Add `astra = (effort: string): Model => ({ harness: "codex", model: "gpt-6.2-astra", effort })`, `fable = (effort: string): Model => ({ harness: "claude", model: "claude-fable-5-2", effort })`, and `agy = (model: string, effort: string): Model => ({ harness: "agy", model, effort })`.
  - Update `REVIEW_RUNGS` for rungs `5` (`[sol("xhigh"), opus("high"), agy("gemini-4-neon", "medium")]`) and `6` (`[agy("gemini-4-neon", "high"), astra("high"), fable("medium")]`).
  - Support `seats: 1 | 2 | 3` and rung floor clamping (`effectiveRung = Math.max(reviewRungIndex(size, tier), previousMaxRung)`) so a PR's rung only ever moves up across heads or reclassifications.
- `src/cli/review.ts` & `src/cli/agent.ts`:
  - Reuse the read-only `agy` turn runner, deny rules, limit parsing,
    case-insensitive volume refusal, and persisted API-list pricing restored by
    [kixel-ai/quest#993](https://github.com/kixel-ai/quest/pull/993) for `quest advise` (instead of duplicating harness plumbing); its `agy`
    reviewer refuses `review` and `resume` turns today, so this adds them,
    with `quest review`'s queueing of `agy` sessions' tokens as `quest advise`
    queues them.
  - Generalize `SeatId` / `Session` / `Tally` / `Round` from `second?: true` to
    `seat: "pick" | "second" | "third"` so findings number cleanly across all 3 seats, all 3 seats run in
    parallel under `runSeats`, `--accept` requires every seat on the rung, and
    any open findings on `third` are settled.
  - Record the highest rung run on the branch in `.git/quest/review/` so a later head that classifies at a lower tier or size stays at the PR's highest rung and never lowers.
  - When `agy`, `codex` (Astra), or `claude` (Fable) cannot run (missing CLI, logged out, usage limit, or unsupported
    case-insensitive filesystem), fail the run as a `ReviewOutageError` naming
    the reason rather than dropping a seat.
- `src/cli/usage.ts`: surface `third`-seat tallies, Astra and Fable spend, `agy` API-list spend, and **unique valid findings per seat** (findings only one seat raised on multi-seat heads that were fixed rather than refuted, giving observational 2nd/3rd-seat value while [second-seat ablation](/quest/m0/second-seat-ablation.md) is parked) alongside `pick` and `second`.

Tests: unit tests for 3-seat scheduling on rungs `5` and `6` (Neon + Sol + Opus on 5; Neon + Astra + Fable on 6), monotonic rung floor (a later lower-tier head never drops below a PR's prior rung), finding numbering
and settlement across 3 seats, outage failure when any required seat is unavailable or `agy` is on a
case-insensitive filesystem, `--accept` requiring all 3 seats on rungs `5`–`6`,
`parseReviews` accepting `seat: "third"`, and `just review-sandbox` covering
`agy`'s read-only review invocation.

## Related

- [Score-progress and dispute stall detection](/quest/m0/advise-stop.md) - steps PRs up this ladder on stall and persists `level` cross-host
- [Historical Astra audit and model/effort ranking](/quest/m0/audit-pr-backfill.md) - calibrates Fable, Astra, and Neon cost/quality on these rungs
- [Routing evidence](/quest/m0/routing-evidence/README.md) - tracks per-rung
  findings, fix rate, spend, and escapes
