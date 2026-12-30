# [M] Fix PR body governance bugs, quest hook bypasses, and rules.ts agent_rules coverage

## Goal

Fix the trust-boundary PR-body governance and `quest hook` bugs shipped in [#2931](https://github.com/kixel-ai/quest/pull/2931), [#2932](https://github.com/kixel-ai/quest/pull/2932), and [#2933](https://github.com/kixel-ai/quest/pull/2933), close raw `gh api` PR-edit/merge bypasses, and add `packages/cli/src/quest/rules.ts` and `docs/context.md` to `INSTRUCTIONS` (`agent_rules`) so edits to checked context rules cannot auto-merge.

Non-goals: reversing the automatic-landing default from [#2932](https://github.com/kixel-ai/quest/pull/2932), adding a `--auto` deprecation shim, weakening `## Review` monotonicity for unsettled items, or moving `quest review --new` into `quest hook`.

## Plan

Decided 2026-12-29 (autonomous `/quest-plan` after 24h PR audit, `v0.39.42..v0.39.43`):

- ✅ Keep this trust-boundary PR-body, `quest hook`, and `agent_rules` work in its own `[M]` quest (two-seat review) rather than bundling it at `[S]` with unrelated `quest.toml` checks, and keep `reviewItems(after) < reviewItems(before)` intact so agents can never clear an uncited `## Review` decision to bypass `decisions_pending` (rejected: bundling at `[S]`; dropping the `reviewItems` count guard; leaving raw `gh api` mutations or isolated `RULES` edits unguarded).

Implementation details:

1. **PR body editing & governance validation (`packages/core/src/pr-body.ts`, `packages/core/src/waiting.ts` — [#2933](https://github.com/kixel-ai/quest/pull/2933), [#2931](https://github.com/kixel-ai/quest/pull/2931), [#2930](https://github.com/kixel-ai/quest/pull/2930)):**
   - In `replaceSection()` (`packages/core/src/pr-body.ts:744-779`), pass heading-stripped `content` instead of raw `text` to `insert()` at line 779 so creating a missing section with a leading `## <Title>` does not double the heading; handle empty `content` and EOF trailing newlines cleanly.
   - When `--section Summary` targets a body with unheaded top-level summary prose before the first `## ` heading (`packages/core/src/pr-body.ts:772-778`), replace the unheaded summary prose while preserving leading directives (`Claims ...`, `Supersedes:`, `Retires ...`) instead of duplicating two summaries.
   - Keep `reviewItems(after) < reviewItems(before)` (`packages/core/src/pr-body.ts:560`) and `validReviewPlaces` intact so an agent cannot delete an uncited `## Review` decision to clear `listsReview(body)` and bypass `decisions_pending`, settled items included, since the location guard keeps cited ones anyway.
   - Scope the legacy `- Implementer:` check (`packages/core/src/pr-body.ts:503`) so unrelated `--section` edits on pre-existing PRs are not blocked unless `## Models` itself is modified.
   - Normalize `waitingItems()` (`packages/core/src/pr-body.ts:464-482`) across prose and list items so checking off a prose wait containing inline code or Markdown links as `- [x] ...` does not fail as a deleted wait.
   - Validate `## Models` `Size:` lines in `bodyWriteProblems()` (`packages/core/src/pr-body.ts:405-406, 562-567`) with the same invalid/duplicate check as `recordedSize()` (`packages/cli/src/review/size.ts:127-135`), only when the edit writes `## Models`.
   - Reject maintainer aliases (`Human:`, `Maintainers:`, `User:`, `Owner:`) in PR-body `## Waiting` as well as quest files (`packages/core/src/waiting.ts:201-208`, `packages/core/src/pr-body.ts:204-211, 502`) so `quest pr ready` and `quest pr park` agree, refusing an edit only when it writes `## Waiting`.
2. **Hook accuracy, bypass closure & `agent_rules` coverage (`packages/cli/src/quest/rules.ts`, `packages/core/src/paths.ts` — [#2932](https://github.com/kixel-ai/quest/pull/2932), [#2933](https://github.com/kixel-ai/quest/pull/2933)):**
   - Fix `writtenDecision()` (`packages/cli/src/quest/rules.ts:623-625, 664`) so multiline heredoc/stdin comments quoting `Maintainer decision:` after line 1 are allowed, matching `quest pr comment` (`packages/cli/src/commands/pr/comment.ts:22`).
   - Fix `ghPrEdit()` (`packages/cli/src/quest/rules.ts:714-738`): stop matching `-tb` as `-t -b` (remove `[defw]*` and `tb`), stop option scanning at `--`, skip `--add-assignee`, `--remove-assignee`, `--add-reviewer`, `--remove-reviewer`, `--add-project`, `--remove-project`, `-R`, and `--repo` values, and update `packages/cli/test/rules.test.ts:754`.
   - Close `ghLandPick()` / `ghPrEdit()` bypasses (`packages/cli/src/quest/rules.ts:610-663`): match leading-slash `/graphql`, inspect `-F <field>=@<file>` for non-`body` GraphQL/query files, ignore `--disable-auto` when it is another option's value, and guard raw `gh api` PR-merge (`PUT repos/.../pulls/N/merge`, GraphQL `mergePullRequest` / `enablePullRequestAutoMerge`) and PR-body edit (`PATCH repos/.../pulls/N`, GraphQL `updatePullRequest`) mutations.
   - Add `packages/cli/src/quest/rules.ts` and `docs/context.md` to `INSTRUCTIONS` (`packages/core/src/paths.ts:116-135`) so isolated edits to checked context rules require human picks under `agent_rules`. (Do not edit `packages/cli/assets/` here.)

Tests: add regression unit tests in `packages/core/test/pr-body.test.ts`, `packages/core/test/paths.test.ts`, `packages/cli/test/forge-writes.test.ts`, and `packages/cli/test/rules.test.ts` covering every item above (including uncited `## Review` deletion refusal); verify `just check` and `just test`.

## Related

- [Fix quest.toml manifest checks, local quest-check false positives, and offline review](/quest/m0/fix-manifest-and-quest-check.md) - companion non-governance fixes from `#2929`–`#2931`
