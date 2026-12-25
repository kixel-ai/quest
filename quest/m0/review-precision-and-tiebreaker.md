# [S] Cut XS/S dual-seat review waste and skip clean second seat on Round 2+

## Goal

Reduce review spend without increasing escaped bugs by dropping the low-signal Codex seat on non-protected writer `XS`/`S` PRs and skipping a clean second reviewer seat on Round 2+ when no new files enter the diff.

Non-goals: changing the `claude-ask` pilot ([readout](/quest/m1/experiments/claude-review-readout.md)), relaxing contributor `Security pass:` isolation or dual-seat review on contributor or protected-path (`.github/workflows/`, `.github/actions/`, `CODEOWNERS`) PRs, changing writer model ladders, or scoping the review tiebreaker (the entire review courtroom/tiebreaker is retired by [drop-review-courtroom-and-advise.md](/quest/m0/drop-review-courtroom-and-advise.md)).

## Plan

Decided 2026-12-24 (maintainer, `/quest-plan` after a live ClickHouse and fleet audit following [#2375](https://github.com/kixel-ai/quest/pull/2375); amended 2026-12-24 in `/quest-plan` CLI diet to strip the Neon tiebreaker scoping half once the tiebreaker itself is retired):

- **Seating & Round 2+ skip.** ✅ Single-seat Claude Opus 5.6 on non-protected writer `XS`/`S` PRs (dropping `gpt-6.3-astra low`, which yielded 0.04 fixes/PR — 10 unique fixes across 424 PRs — at an 86.1% refutation rate and `$0.33` sub-effective cost/fix vs Opus medium's 0.46 fixes/PR and `$0.04` sub-effective cost/fix); keep 2 cross-family seats on writer `M`–`XL` PRs and on all contributor and protected-path (`.github/workflows/`, `.github/actions/`, `CODEOWNERS`) PRs at every size and round; on Round 2+, always run at least one seat whenever the head's diff changed, skipping only a second clean seat whose prior round left zero open findings when commits since that clean round touch no files outside what it already reviewed (rejected: flipping `M`–`XL` to Opus + Neon and retiring Astra from routine reviews; keeping 2 seats on non-protected writer `XS`/`S`).

Implementation:

- Update `REVIEWS` and seating selection in `packages/cli/src/review/models.ts` and `packages/cli/src/review/seats.ts` so non-protected writer `XS` and `S` PRs seat 1 reviewer (`opus("medium")`, with `astra("medium")` as fallback — and `neon("medium")` only while `agy` remains in `REVIEWS`), while writer `M`–`XL`, all contributor PRs, and all PRs touching protected paths (`.github/workflows/`, `.github/actions/`, `CODEOWNERS`) keep 2 cross-family seats at every size and round.
- Update `packages/cli/src/review/seats.ts` so Round 2+ tracks each seat's last clean reviewed head and file set: whenever the head's diff changed, always run at least one seat (the primary seat on `XS`/`S`, or the first seat on `M`–`XL`), and skip only the second seat when its prior round passed cleanly and commits since that clean head touch no new files outside what it already passed (never skipping all seats on a changed diff, and never skipping on contributor or protected-path PRs). Do not drop out-of-diff paths mechanically, since reviewers legitimately report stale dependents at untouched caller lines (`packages/cli/src/review/prompt.ts:195-199`).
- Keep `docs/review.md`, `README.md`, and `packages/cli/src/commands/review.ts` `--help` in sync with the new seating and Round 2+ skip rules.
- Add unit tests in `packages/cli/test/review-rounds.test.ts` and `packages/cli/test/review-forks.test.ts` covering non-protected writer `XS`/`S` single-seat pass, contributor and protected-path `XS`/`S` two-seat enforcement, changed-diff Round 2+ never skipping all seats (including single-seat `XS`/`S` after a clean Round 1 and two-seat `M`–`XL` after both clean), R2+ second-seat skip vs new-file wake-up, and stale-dependent findings on untouched files preserved.

## Related

- [Blow up review courtroom, tiebreaker, checkpoint locks, and quest advise](/quest/m0/drop-review-courtroom-and-advise.md) - retires anonymous cross-judging, tiebreaker, and advisor checkpoints
- [Read out the Claude review pilot (claude-ask)](/quest/m1/experiments/claude-review-readout.md) - tracks `/code-review` vs direct `ask`
- [Sandbox Claude reviewers instead of relying on dontAsk](/quest/m0/claude-reviewer-sandbox.md) - cuts Bash denials inside Claude review subagents
