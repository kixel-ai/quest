# [M] Cut review false positives, XS/S dual-seat waste, and Neon tiebreaker churn

## Goal

Reduce review, advising, and multi-round iteration spend without increasing escaped bugs by dropping the low-signal Codex seat on non-protected writer `XS`/`S` PRs, skipping a clean second reviewer seat on Round 2+ when no new files enter the diff, and letting Opus's line-cited refutations settle `medium` non-security Codex findings without calling the Neon tiebreaker.

Non-goals: changing the `claude-ask` pilot ([readout](/quest/m1/experiments/claude-review-readout.md)), relaxing contributor `Security pass:` isolation or dual-seat review on contributor or protected-path (`.github/workflows/`, `.github/actions/`, `CODEOWNERS`) PRs, or changing writer or advice model ladders.

## Plan

Decided 2026-12-24 (maintainer, `/quest-plan` after a live ClickHouse and fleet audit following [#2375](https://github.com/kixel-ai/quest/pull/2375)):

- **Seating & Round 2+ skip.** ✅ Single-seat Claude Opus 5.6 on non-protected writer `XS`/`S` PRs (dropping `gpt-6.3-astra low`, which yielded 0.04 fixes/PR — 10 unique fixes across 424 PRs — at an 86.1% refutation rate and `$0.33` sub-effective cost/fix vs Opus medium's 0.46 fixes/PR and `$0.04` sub-effective cost/fix); keep 2 cross-family seats on writer `M`–`XL` PRs and on all contributor and protected-path (`.github/workflows/`, `.github/actions/`, `CODEOWNERS`) PRs at every size and round; on Round 2+, always run at least one seat whenever the head's diff changed, skipping only a second clean seat whose prior round left zero open findings when commits since that clean round touch no files outside what it already reviewed (rejected: flipping `M`–`XL` to Opus + Neon and retiring Astra from routine reviews; keeping 2 seats on non-protected writer `XS`/`S`).
- **Tiebreaker scoping (revising the 2026-12-22 decision in [quest/README.md](/quest/README.md)).** ✅ Skip the Neon tiebreaker when Opus refutes a `medium`, non-security Codex finding with a grounded source citation (`path:line` or verified rule/code reference); keep Neon for `high`-severity disputes, `Security pass:` disputes, uncited refutations, and stall/third-failure advisor calls (post-`#2375` UTC telemetry through 2026-12-25 04:00Z showed Neon sided with Opus against Codex 96.2% of the time — 203/211; 92.8% of `medium` disputes over 7d — while burning `$2.3k`/wk in advising calls) (rejected: skipping Neon on `high`-severity disputes too; keeping Neon on every disputed finding).

Implementation:

- Update `REVIEWS` and seating selection in `packages/cli/src/review/models.ts` and `packages/cli/src/review/seats.ts` so non-protected writer `XS` and `S` PRs seat 1 reviewer (`opus("medium")`, with `astra("medium")` and `neon("medium")` as fallbacks), while writer `M`–`XL`, all contributor PRs, and all PRs touching protected paths (`.github/workflows/`, `.github/actions/`, `CODEOWNERS`) keep 2 cross-family seats at every size and round.
- Update `packages/cli/src/review/seats.ts` so Round 2+ tracks each seat's last clean reviewed head and file set: whenever the head's diff changed, always run at least one seat (the primary seat on `XS`/`S`, or the first seat on `M`–`XL`), and skip only the second seat when its prior round passed cleanly and commits since that clean head touch no new files outside what it already passed (never skipping all seats on a changed diff, and never skipping on contributor or protected-path PRs).
- Update `packages/cli/src/review/seats.ts` and `packages/cli/src/review/arbitrate.ts` to auto-close `medium`, non-security Codex findings refuted by Opus with an explicit `path:line` citation as `"refuted"` (recording Opus's refutation in outcomes/telemetry) without invoking `TIEBREAKER`; continue routing `high`-severity, `Security pass:`, uncited refutations, and advisor triggers to `arbitrate()`. Do not drop out-of-diff paths mechanically, since reviewers legitimately report stale dependents at untouched caller lines (`packages/cli/src/review/prompt.ts:195-199`).
- Keep `docs/review.md`, `README.md`, and `packages/cli/src/commands/review.ts` `--help` in sync with the new seating, Round 2+ skip, and tiebreaker rules.
- Add unit tests in `packages/cli/test/review-rounds.test.ts`, `packages/cli/test/review-tiebreak.test.ts`, and `packages/cli/test/review-forks.test.ts` covering non-protected writer `XS`/`S` single-seat pass, contributor and protected-path `XS`/`S` two-seat enforcement, changed-diff Round 2+ never skipping all seats (including single-seat `XS`/`S` after a clean Round 1 and two-seat `M`–`XL` after both clean), R2+ second-seat skip vs new-file wake-up, stale-dependent findings on untouched files preserved, and `medium` cited vs `high`/security/uncited tiebreaker routing.

## Related

- [Audit live tiebreaker v3 rulings after rollout](/quest/m1/tiebreaker-v3-audit.md) - monitors post-dismissal escape safety
- [Read out the Claude review pilot (claude-ask)](/quest/m1/experiments/claude-review-readout.md) - tracks `/code-review` vs direct `ask`
- [Sandbox Claude reviewers instead of relying on dontAsk](/quest/m0/claude-reviewer-sandbox.md) - cuts Bash denials inside Claude review subagents
