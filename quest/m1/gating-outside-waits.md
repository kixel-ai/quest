# [S] Flag wait-only quests and epics that alone block downstream quests

## Goal

Compute which downstream quests would immediately become ready if a wait-only quest (or an epic whose remaining work consists only of `## Waiting` items) cleared, surface that gating count in `quest waiting` (both text and `--json`) and `quest unblocked` stderr, and have `/quest-run` raise gating waits each round so outside or maintainer waits never silently stall large subtrees.

Non-goals: automatically rewriting `## Required` links to `## Related`, counting quests that remain blocked by unfinished agent-actionable code work, or flagging active code quests that also have waits.

## Plan

Decided 2026-12-07 (maintainer, `/quest-import` of [kixel-ai/quest#1575](https://github.com/kixel-ai/quest/issues/1575)): ✅ plan in `m1` (authorizing the concise `/quest-run` update in `assets/skills/run.md`).

Verified on `main`:

- `packages/core/src/core/unblocked.ts:106-180` (`waiting()`) computes `dependents: rank.impact(path)` (all distinct transitive dependents regardless of other blockers) and `ready: startable.has(path)`, without distinguishing a wait-only blocker that alone prevents dependents from becoming ready.
- `packages/cli/src/main.ts:765-965` formats `quest unblocked` (with stderr stale-claim lines) and `quest waiting` (`--json` and text output).
- `assets/skills/run.md:43-47` (`## Waits`) drives how `/quest-run` surfaces waits each round.

Implementation notes:

- In `packages/core/src/core/unblocked.ts`, compute sole-blocker gating from `quest unblocked`'s readiness and standing-wait rules (never raw transitive dependents):
  - A waiting quest (or epic whose remaining unfinished children are all wait-only, with no agent-actionable code work left) gates a distinct downstream quest `D` when `D` is currently blocked and would become unblocked (all other `Required` links, `Parked`, and `Scheduled` checks satisfied, and `standingWaits(docs, D).length === 0`, excluding dependents that still have a `## Waiting` item on themselves or an ancestor epic) if that waiting quest/epic cleared.
  - Keep agent-owned actionable code work out of the gating flag; if multiple wait-only items jointly gate readiness (for example, two wait-only children remaining in one required epic, as in `kixel-ai/rust2`), report the epic-level or joint gating accurately rather than claiming either individual wait alone unblocks `D`.
  - Use identical semantics in `quest waiting` text and `--json` (adding a clear gating field such as `gates` / sole-blocked count to `WaitingQuest`) and print one concise stderr line per gating wait in `quest unblocked` (matching the existing stale-claim stderr pattern).
- Update `assets/skills/run.md` (`## Waits`) concisely (respecting `test/skills.test.ts`'s inline char budget) so `/quest-run` highlights gating waits each round and recommends either clearing the wait or asking the maintainer whether specific dependents' `## Required` edges should relax to `## Related`.
- Update `README.md` and `--help` text in `packages/cli/src/main.ts` to match the new output and JSON field.
- Add unit tests in `test/` covering: a single wait-only quest gating multiple dependents, an epic shrunk to two wait-only children gating dependents, a dependent still blocked by another unfinished code quest or by a standing wait on itself or an ancestor epic (not counted as gated), parked quests excluded, JSON/text parity, and `quest unblocked` stderr output.

## Closes

- [#1575](https://github.com/kixel-ai/quest/issues/1575)
