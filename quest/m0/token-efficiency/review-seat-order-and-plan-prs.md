# [M] Seat Opus first on M-XL reviews, skip Astra on R2+, and single-seat markdown/quest-only PRs

## Goal

Eliminate inverted two-seat review churn by putting Claude Opus 5.6 in Seat 1 (`pick`) and Codex Astra in Seat 2 (`second`) on `M`–`XL` reviews, skipping Seat 2 on Round 2+ unguarded writer PRs whenever no new files enter the diff, and seating Opus alone (keeping `floorPlanned()` effort) on unguarded writer PRs that change only `quest/` or `*.md` files.

Non-goals: dropping two-seat R1 coverage on `M`–`XL` code PRs (tested separately via 75/25 A/B in [experiments-opus-effort-and-m-single-seat.md](/quest/m0/token-efficiency/experiments-opus-effort-and-m-single-seat.md)), or relaxing two-seat every-round guards on contributor PRs and protected paths (`.github/workflows/`, `.github/actions/`, `CODEOWNERS`).

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` after ClickHouse teardown showed post-[PR #2496](https://github.com/kixel-ai/quest/pull/2496) Astra in Seat 1 had 59% R1 / 52–58% R2+ refute rates vs Opus's 91–94% fix rate, `sparable()` fired on only 14.7–18.5% of bounced `M`/`L` PRs instead of 41.8–42.1%, Codex burned `~$7.3K API/mo` / `~$380/mo` realized seat cost on `M`–`XL` R2+, and Astra had a 61.5% refute rate on `quest/*.md` while Opus had 91.1% fixed):
- ✅ Swap `M`/`L`/`XL` seats to Opus first + Astra second and skip Seat 2 on R2+ unguarded writer PRs whenever no new file enters the diff, even if Seat 2 raised findings in R1 (rejected: swapping Seat 1↔2 while keeping clean-only `sparable()`; keeping Astra in Seat 1).
- ✅ Seat Opus alone (keeping `floorPlanned()` effort) on unguarded writer PRs whose changed paths are exclusively `quest/` or non-instruction `*.md` (excluding agent rules/instructions matching `RULES` in `packages/cli/src/review/record.ts:601-609` and `REVIEW.md`), amending the 2026-12-24 two-seat `M`–`XL` rule for markdown/quest-only PRs (rejected: keeping 2 seats on `M`–`XL` plan PRs; single-seating `quest/**` only; single-seating agent-instruction/skill `*.md` files).

Implementation:

- **Swap Seat 1 and Seat 2 on `M`–`XL` (`packages/cli/src/review/models.ts`)**:
  - Update `REVIEWS.M` and `REVIEWS.L` to `{ seats: 2, models: [opus("high"), astra("medium")] }`, and `REVIEWS.XL` to `{ seats: 2, models: [opus("high"), astra("high")] }` (`XS` and `S` already lead with `opus("medium")`).
- **Skip Seat 2 on R2+ unless new files enter the diff (`packages/cli/src/review/seats.ts`, `packages/cli/src/review/review.ts`, `packages/cli/src/review/report.ts`)**:
  - Update `sparable(shared, seat)` (`packages/cli/src/review/seats.ts:285-291`) to drop the `previous.findings.length > 0` check: on unguarded writer PRs (`auto && !both` in `packages/cli/src/review/review.ts:483-490`), once Seat 2 completed R1 under matching rules/model/effort/base (`continues(shared, seat)`) and `changedPaths(root, change.mergeBase, change.head)` adds no path outside the files Seat 2 read in its last round, skip Seat 2 on R2+. Seat 1 (`opus-5-6 high`) already settles every open finding from both seats with `--responses` and audits `since.patch`.
  - Once Seat 1 settles or carries a spared Seat 2's findings (`packages/cli/src/review/review.ts:230,638`), clear those settled/carried findings from the spared session's saved open set so Round 3+ neither reopens fixed findings nor duplicates carried ones.
  - Keep contributor PRs and protected-path PRs (`both === true`) running both seats every round, and bring Seat 2 back whenever a fix adds a new file, `--new` is passed, or base rules/model/effort/base change.
  - Update the `not needed` line in `packages/cli/src/review/report.ts:39` so it accurately reflects why Seat 2 was skipped (already audited these files in an earlier round, no new file added, and Seat 1 settles any open findings).
  - Verify `--accept` (`packages/cli/src/review/review.ts:365-425`) continues to recognize the spared second seat cleanly when Seat 1 carries or settles Seat 2's R1 findings.
- **Single-seat Opus on unguarded markdown/quest-only writer PRs (`packages/cli/src/review/instructions.ts`, `packages/cli/src/review/models.ts`, `packages/cli/src/review/record.ts`, `packages/cli/src/review/review.ts`)**:
  - Compute `docsOnly` from `changedPaths(root, mergeBase, head)`: true when non-empty, `!both` (never contributor, never `.github/workflows/`, `.github/actions/`, or `CODEOWNERS`), every path starts with `quest/` or ends with `.md` (case-insensitive), and **no** path matches agent-instruction/rule files (share the `RULES` matcher from `packages/cli/src/review/record.ts:601-609` plus `**/REVIEW.md`, so `AGENTS.md`, `CLAUDE.md`, `REVIEW.md`, `CONTRIBUTING.md`, `packages/cli/assets/CONTEXT.md`, `packages/cli/assets/context/`, and `packages/cli/assets/skills/` stay two-seat at `M`–`XL`).
  - Pass `docsOnly` into `reviewLadder` / `seating` so an unguarded `docsOnly` writer PR seats `1` reviewer (Opus at the `floorPlanned()` level's effort, with Astra as its outage backup), while still raising effort via `floorPlanned()` so `L`/`XL` plan PRs get `opus("high")`.
  - Update `docs/review.md`, `quest/m1/model-check.md` (its current-ladders summary), and `packages/cli/test/review*.test.ts` covering Opus-first `M`–`XL` seating, R2+ Seat 2 skipping even when Seat 2 raised R1 findings, Round 3+ open-set cleanup without reopening or duplicating settled/carried findings, new-file Seat 2 re-entry, guarded PR preservation, and `docsOnly` single-seat vs instruction-file two-seat behavior (including `--accept`).

## Related

- [Split quest review subcommands, fix exit codes, and decouple engine from recorder](/quest/m1/cli-redesign/review-subcommands-and-engine-split.md) - touches `review.ts` and `report.ts`
- [End claude-ask and launch 75/25 review-m-single-opus and writer-opus-effort-down experiments](/quest/m0/token-efficiency/experiments-opus-effort-and-m-single-seat.md) - builds `review-m-single-opus` on top of the Opus-first M baseline
