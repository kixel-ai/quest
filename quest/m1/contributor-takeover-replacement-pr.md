# [S] Open a writer-owned replacement PR on contributor takeover

## Goal

Avoid writer-takeover security-pass deadlocks by making maintainer takeover always open a writer-owned replacement PR from a live `security-pass clear` contributor SHA (preserving contributor commits and attribution) instead of pushing writer commits onto a non-writer's fork PR.

Non-goals: weakening `quest status` or `quest review`'s live exact-head `security-pass clear` requirement on non-writer PRs, carrying a failed security pass across writer-authored commits, or force-pushing or closing contributor PRs without confirmation.

## Plan

Decided 2026-12-13 (maintainer, `/quest-import` for [#2024](https://github.com/kixel-ai/quest/issues/2024)):

- ✅ Always open a writer-owned replacement PR from a live `security-pass clear` contributor SHA (preserving contributor commits) instead of pushing onto a non-writer's fork PR (rejected: keep pushing to contributor fork PR and recover from the last cleared ancestor SHA; rejected: leave rules unchanged).

Implementation guidance:

- Update `assets/AGENTS.md` (`## Contributors`), `assets/skills/iterate.md`, and `assets/skills/review.md` so maintainer takeover (`Maintainer decision: takeover`) always checks out the exact SHA live `QUEST_FORGE=github quest status <pr-url>` confirms as `security-pass clear` (or `exempt`), opens a writer-owned replacement PR preserving the contributor's commits and attribution (which then goes through normal writer review), and leaves the original contributor PR open with a comment linking the replacement PR rather than pushing onto the contributor's fork branch, force-pushing, or closing unconfirmed.
- Audit sibling skills (`assets/skills/run.md`, `assets/skills/afk.md`, `assets/skills/advice.md`) for any conflicting wording that still describes pushing onto a contributor's fork branch on takeover, keeping rules concise per `## Prompting` and within Claude Code's inline skill limit.
- Update tests in `test/skills.test.ts` (and check `test/review-pr.test.ts` / `test/status.test.ts` for any expectations coupled to the old takeover wording).
- Check whether a follow-up issue in `kixel-ai/dotfiles` is needed for global agent rules that still pre-approve pushing to a contributor's fork branch on an open PR, and file it if not already tracked.

## Closes

- [#2024](https://github.com/kixel-ai/quest/issues/2024)
