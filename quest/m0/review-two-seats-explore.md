# [S] Two cross-family review seats on every level with symmetric rung exploration

## Goal

Every `quest review` level (`XXS` through `XXL`) seats exactly two reviewers from different model families (one Codex model and one Claude model, with no fallback and never mixing same-vendor pairs such as Opus+Fable or Sol+Astra, and no Neon on reviews), arranged as a strictly monotonic 7-rung ladder. Per-PR exploration replaces the first-model skip on `REVIEWS` with a deterministic `25% -1 rung / 25% +1 rung / 50% nominal` draw (clamped to `XXS`..`XXL`), generating samples across adjacent rungs so `quest usage` and Kixel Quest report observed cost, findings, and 7-day escapes by rung while keeping cross-family coverage on every PR.

Non-goals: Round 2+ cross-checking and advisor tiebreaking ([Round 2+ cross-check and tiebreaker](/quest/m0/review-disagreement-tiebreaker.md)); local Round-3 checkpoint enforcement ([local checkpoint enforcement](/quest/m0/review-checkpoint-enforce.md)); changing writer ladders or manual `quest advise`; adding new wire fields for the exploration draw.

## Plan

Decided 2026-12-05 (maintainer, `/quest-plan` after the 5-host review and advisor audit; supersedes the 2026-11-28 "never lower rungs" rule because every rung now seats two cross-family reviewers):

- **Cross-family seats on every level?** ✅ Hard-require 2 seats across different model families (1 Codex + 1 Claude, zero fallback, never mixing Opus+Fable or Sol+Astra, no Neon as a reviewer) on every level `XXS`–`XXL` (rejected: keeping `XXS`–`S` or `XXS`–`XS` at 1 seat; allowing same-family fallback seats).
- **7-rung ladder & efforts?** ✅ Strictly monotonic 7-rung ladder with `XXS` keeping Sol off `low`:
  - `XXS`: Sol `medium` + Opus `low`
  - `XS`: Sol `medium` + Opus `medium`
  - `S`: Sol `high` + Opus `medium`
  - `M`: Sol `xhigh` + Opus `medium`
  - `L`: Sol `xhigh` + Opus `high`
  - `XL`: Astra `high` + Opus `xhigh`
  - `XXL`: Astra `xhigh` + Opus `xhigh`
  (rejected: `XXS = Sol low + Opus low`; `XXS = Sol medium + Opus medium`, which leaves `XS` `-1` identical to `XS`; seating Sonnet `high` on `XXS`–`S`, since 128 historical local Sonnet review sessions had a 52.1% refutation rate, Pullfrog accepted 0/52 Sonnet heads, and `weaker()` blocks Sonnet from reviewing Opus-written `S` PRs).
- **Exploration?** ✅ Replace the old `REVIEWS` first-model skip with deterministic per-PR symmetric rung exploration: `25%` move `-1` rung, `25%` move `+1` rung, `50%` nominal, clamped to `XXS`..`XXL` and applied before the PR's monotonic level floor. No arm field goes on the wire because every posted round already names its `level`, `model`, and `effort` (rejected: keeping the 25% first-model skip, which is a no-op once every level has 2 seats and no fallback; dropping review exploration).

This decision authorizes updating `README.md` (including removing stale stall step-up prose) and `quest review --help` to match the new 2-seat ladder and `±1` exploration.

Agent's choices, for the implementer to revisit:

- **Deterministic draw:** Derive the shift from `sha256("review:<owner/repo>#<number>")` first byte: `< 64` shifts `-1`, `64..127` shifts `+1`, `128..255` shifts `0`. Branches without an open PR draw `0`. Apply the shift to `reviewLevel(size, tier)` (clamped to `0..LEVELS.length - 1`), then apply the PR's monotonic level floor (`higher(shifted, floor)`), so a PR's level still never drops mid-PR. Print the shift in the plain report (e.g. `explored -1` / `explored +1`) without adding wire fields.
- **No fallback / strict cross-vendor invariant:** Because every `REVIEWS[level]` lists exactly its 2 seats (1 Codex, 1 Claude), any missing, logged-out, or rate-limited seat fails as a `ReviewOutageError` (exit 3), and `REVIEWS` keeps the typed `Model` list without `agy`. Keep `WRITERS` and `ADVICE` using the existing `explores()` first-model skip unless separately changed.
- **Retired single-seat assumptions:** Update `packages/cli/src/models.ts` (including the "no reviewer at low" and stall-ceiling comments, now allowing `Opus low` on `XXS` only) and `packages/cli/src/review.ts` (including `--exclude-model` / `--harness` interactions and test fixtures expecting 1 seat on `XXS`–`S`).

Tests: every `REVIEWS[level]` seats exactly 1 Codex and 1 Claude model with no fallback; deterministic `sha256` draw splits PRs 25% `-1`, 25% `+1`, 50% nominal and clamps at `XXS` and `XXL`; level floor never lowers across heads; missing or rate-limited Codex or Claude at any level exits 3 as an outage; no wire schema fields are added; `README.md` matches `--help`.

## Related

- [Round 2+ cross-check and tiebreaker](/quest/m0/review-disagreement-tiebreaker.md) - relies on 2 cross-family seats on every level
- [Post review levels, and read out each seat and reviewing model](/quest/m0/review-third-seat.md) - posts `level` and reads out per-seat metrics
- [Second-seat ablation on levels M and L](/quest/m1/second-seat-ablation.md) - parked ablation superseded by 2 seats everywhere
