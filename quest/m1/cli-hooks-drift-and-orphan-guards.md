# [S] Retire quest implementer, relax question hooks, and guard CLI/doc and issue drift

## Goal

Eliminate recurring agent self-blocks, doc/CLI contradictions, and orphaned `quest`-labeled GitHub issues (29% of open issues had no matching quest file, including 6 already-fixed/obsolete items) by retiring the unused `quest implementer` CLI command, relaxing `AskUserQuestion` hook false denials, reducing 98%-agreed `merge-pick`/`pr-close` prompts, retrying transient exit-3 review crashes, requiring a completion PR that deletes its quest to close the issues that quest owned, and adding automated CLI/doc drift and read-only orphan `quest`-labeled issue checks.

Non-goals: broad rewrites of `AGENTS.md` or skills beyond these targeted edits, or changing the `hook-self-blocks.md` compound-command / `git push` fixes ([hook-self-blocks.md](/quest/m0/hook-self-blocks.md)).

## Plan

Decided 2026-12-24 (maintainer, `/quest-plan` after fleet audit verified `docs/routing.md:66-92` still instructs agents to run `quest implementer` despite `packages/cli/assets/AGENTS.md:107` forbidding `Implementer:` lines, `PreToolUse:AskUserQuestion` blocked factual yes/no questions and prefix `(Recommended)`, `merge-pick` had 98.2% agreement and `pr-close` 100%, `review.md` still parks transient exit-3 crashes per [#2204](https://github.com/kixel-ai/quest/issues/2204), and 10/34 open issues carried `quest` with no file in `quest/`): ✅ retire the `quest implementer` subcommand (keeping internal transcript helpers), accept `RECOMMENDED_EITHER` + factual questions in the question hook, move mechanical `merge-pick`/`pr-close` gates into `quest next`, fix [#2204](https://github.com/kixel-ai/quest/issues/2204) in `review.md`, and add automated CLI/doc drift and orphan `quest`-label checks (rejected: keeping the `quest implementer` CLI subcommand).

Decided 2026-12-24 (triage, folding [#2453](https://github.com/kixel-ai/quest/issues/2453)): ✅ fold the deleting-PR closure check and read-only orphan audit constraints into this quest (`quest waiting --check` in `packages/cli/src/commands/quest.ts:288-298` and `docs/quest-log.md:211` already flags stale `## Waiting` links, and this quest already plans the orphan `quest`-labeled issue check, so only the deleting-PR closure check is new; rejected: separate `[S]` quest, or closing and dropping the new check).

Implementation:

- **Retire `quest implementer` CLI & sync drifted docs**:
  - Remove the `implementer` Commander subcommand from `packages/cli/src/commands/telemetry.ts` and `implementer` special-casing from `packages/cli/src/quest/hooks.ts` (`claudeRoute` / `unnamedCalls`), keeping internal `invokingSession` / `latestModel` helpers in `packages/cli/src/telemetry/implementer.ts` that `quest review` and `knownWriters` still use.
  - Move `scripts/release/lifecycle-check.ts:48` (run by `.github/workflows/release.yml:244` and `quest.toml`) off `quest implementer` onto another bundled token-max/catalog command (such as `quest records flush` or a direct catalog check) so CI and release checks stay green.
  - Delete the stale `quest implementer` / `Implementer:` section from `docs/routing.md:66-92`, clean up remaining references (`SETUP.md:108-109`, `AGENTS.md:10`, `docs/agents.md:153`, `docs/review.md:93`, and `quest/m0/hook-self-blocks.md:13` if still open), update `README.md:122-125` to match current review behavior, and scrub stale `quest break` (`breaking`) references from `docs/telemetry.md:52` (keeping historical schema notes clearly labeled as legacy).
- **Relax question-dialog hook false denials** (`packages/cli/src/quest/rules.ts`, `packages/cli/src/quest/hooks.ts`, `packages/cli/assets/CONTEXT.md`, `docs/context.md`):
  - Accept `RECOMMENDED_EITHER` (prefix or suffix `(Recommended)`) across all harnesses (`AskUserQuestion`, `request_user_input`, `request_user_input_async`, `ask_question`) instead of denying prefix `(Recommended)` on Claude/Codex, or normalize via `updatedInput`.
  - Allow purely factual confirmation/status prompts (e.g. binary observation checks where recommending an outcome is nonsensical) without forcing an artificial `(Recommended)` label.
- **Trim rubber-stamp `merge-pick` & `pr-close` prompts** (`packages/cli/src/pr/next.ts`, `packages/cli/assets/AGENTS.md`):
  - Compute remaining mechanical `judge` checks (`flagged_decisions`, routine docs/design-only PRs) directly inside `quest next` so already-settled PRs land as `merge_candidate` instead of escalating to 98%-agreed `merge-pick` prompts (add-only `quest-plan/*`/`quest-import/*` `plan_choices` handling is owned by [auto-land-clean-and-plan-prs.md](/quest/m0/pr-flow/auto-land-clean-and-plan-prs.md)).
- **Fix transient exit-3 review crash handling ([#2204](https://github.com/kixel-ai/quest/issues/2204))**:
  - Update `packages/cli/assets/skills/review.md` step 4 so an exit-3 `quest review` outage naming only crashed/unanswered seats (no usage-limit reset time and no login command) retries once before parking under `## Waiting`.
- **Automated drift & orphan-issue checks**:
  - Add a test in `packages/cli/test/` that extracts `` `quest <subcommand>` `` references from `README.md`, `docs/*.md`, and `packages/cli/assets/**/*.md` and verifies each against the live Commander command tree (failing on retired commands like `quest break` or `quest implementer` outside explicit legacy notes).
  - Extend `closingFindings` in `packages/cli/src/pr/landed.ts:300-320` (using `issueOwners` from `packages/core/src/issues.ts:12`, which currently only flags the reverse case where a PR body closes an issue whose quest survives) so a completion PR (a `quest/*` branch deleting its claimed quest without moving/renaming it or transferring ownership to a surviving quest, exempting deletion-only abandonment PRs per `packages/cli/assets/AGENTS.md:117`) must close those issues in its PR body; also update `retirementBody` in `packages/cli/src/pr/retire.ts:9-10` to emit `Closes` for the retired quest's owned issues (or exempt `retire/` branches) so backport retirement PRs into the default branch pass cleanly.
  - Add a read-only orphan `quest`-label audit (in `quest check` when GitHub access is requested or in `quest next` / `/quest-import` triage) that lists open issues carrying the `quest` label with no referencing quest file in `quest/`, distinguishing merged, closed-unmerged, reopened, transferred, and unverified links; never auto-close, relabel, or delete issues or quests.

## Closes

- [#2204](https://github.com/kixel-ai/quest/issues/2204)
- [#2453](https://github.com/kixel-ai/quest/issues/2453)

## Related

- [Eliminate quest hook session-injection and git-push self-blocks](/quest/m0/hook-self-blocks.md) - sibling hook ergonomics quest
- [Reject ## Closes on unsized epic READMEs](/quest/m1/reject-unsized-epic-closes.md) - sibling issue-ownership guard in `quest check`
