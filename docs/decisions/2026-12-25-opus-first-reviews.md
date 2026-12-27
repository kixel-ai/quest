# Seat Opus first in reviews and escalate stalled rounds

Status: Partly superseded

Superseded by:

- [Revert cross-host review replay](2026-12-27-revert-cross-host-replay.md)
- [Review every writer PR with one seat](2026-12-27-single-seat-writer-reviews.md)

Supersedes:

- [Cap XL review effort and declare experiments in one registry](2026-12-15-experiment-registry.md)
- [Write all code on Claude Opus 5.6 first](2026-12-21-opus-5-6-writers.md)
- [Review XS and S writer PRs with one seat](2026-12-24-single-seat-small-reviews.md)

## Record

Amended 2026-12-25 (maintainer, `/quest-plan` after 30-day fleet token and routing teardown, see [token-efficiency epic](https://github.com/kixel-ai/quest/blob/8ed866030796bb9d2c19425967eb6b4856482dd3/quest/m0/token-efficiency/README.md)): ✅ Swap `M`–`XL` review seats to Claude Opus 5.6 first (`pick`) and Codex Astra second (`second`), and skip Seat 2 on Round 2+ unguarded writer PRs whenever no new files enter the diff (even when Seat 2 raised findings in R1, since Seat 1 settles all open findings and audits `since.patch`), superseding clean-only second-seat skipping (rejected: keeping clean-only `sparable`; keeping Astra in Seat 1). ✅ Seat Opus alone (keeping `floorPlanned()` effort) on unguarded writer PRs changing only `quest/` or non-instruction `*.md` files (excluding agent instructions, rules, and skills), amending the 2026-12-24 two-seat `M`–`XL` rule for markdown/quest-only PRs (rejected: keeping 2 seats on `M`–`XL` plan PRs; single-seating `quest/**` only; single-seating agent-instruction/skill `*.md` files). ✅ End `claude-ask` early (retiring `quest/m1/experiments/claude-review-readout.md`; Arm B doubled Opus 5.5 7-day escapes and cut Opus 5.6 unique fixes by 54–79%), launch 75/25 `review-m-single-opus` on unguarded `M` writer PRs in the reviewer slot (amending the 2026-12-24 `M` two-seat rule for the 25% arm; rejected: testing `review-opus-medium-ml` first or waiting until 2027-01-04), and launch 75/25 `writer-opus-effort-down` (`S`/`M` low, `L` medium, `XL` high) in the open writer slot (rejected: `L`/`XL` only; leaving writer slot empty). ✅ Add a non-locking Round 3+ `review_stall` escalation (`next escalate` in `quest review` and `ask_human` held under `/quest-afk` in `quest next`, without reintroducing `#2496`'s deleted branch locks; rejected: warning-only or uncapped rounds), stabilize review prompt-cache prefixes and Turn-2 `/code-review` formatting, cap coordinator and planner effort at `medium` with proactive pre-compaction rotation and deterministic `dispatch_iterate` sizing/`routeCommand`, and enable cross-host identical-diff base-merge replays via `POST /ingest/pr-state` digests (host CLI upgrades and Codex writer `background_terminal_max_timeout` tracked downstream in [kixel-ai/dotfiles#1535](https://github.com/kixel-ai/dotfiles/issues/1535)).

Amended 2026-12-25 (maintainer): ✅ Drop coordinator auto-rotation (`## Rotation`, `quest next`'s `rotate` action and `loop_budget`/compaction triggers) and the coordinator `medium`-effort rule in `/quest-run`, keeping `quest loop` only for manual resume (and keeping `/quest-plan` at `medium`). Coordinating was 3.0% of 14-day fleet spend ($3,579 of ~$119.6k) with top-10 runaways running 22–50 hours, while 60-minute auto-rotation spawned surprise threads at downgraded effort and lost in-flight context (rejected: auto-rotating with inherited model/effort; passive compaction hooks; deleting `quest loop`).
