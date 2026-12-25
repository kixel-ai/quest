# [S] Eliminate quest hook git-push self-blocks

## Goal

Stop `quest hook`'s `PreToolUse` handler from denying safe standalone feature-branch `git push` calls (620 explicit-refspec blocks across 4 days), while adding a base-branch push guard so feature branches cannot push onto the repository's default branch.

Non-goals: relaxing `--force`/rebase (`rewrite`), `pkill`/`killall`, `stress`, or `gh run view --job` guards.

## Plan

Decided 2026-12-23 (maintainer, `/quest-plan` after a 4-day fleet transcript audit):

- **`git push` base guard and rewrite** (620 denials on bare `git push`, `git push -u origin HEAD`, and `git push origin HEAD`): ✅ replace `packages/cli/src/quest/rules.ts`'s blanket explicit-refspec denial with a new base-branch push guard + `push.default` check, and auto-rewrite safe standalone bare `git push` calls in Claude Code and Codex `PreToolUse` `updatedInput` (rejected: `updatedInput` rewrite only while still denying on Antigravity; keeping the blanket explicit-refspec denial).

Implementation:

- Add a new base-branch push guard in `packages/cli/src/quest/rules.ts` and `packages/cli/src/quest/hooks.ts` deriving the default branch from the repository (`origin/HEAD`, falling back to `main`) instead of a hardcoded list, catching bare pushes targeting the base, explicit `HEAD:refs/heads/<base>` / `refs/heads/<base>:refs/heads/<base>`, `--all`, and `--mirror`, and allowing `QUEST_USER_ASKED=1` through just like `rewrite`.
- Scope bare-push allowance and Claude/Codex `updatedInput` auto-rewrite strictly to a standalone `git push` with no `-C`, `--git-dir`, earlier `cd`, or earlier `switch`/`checkout` (keeping the explicit-refspec denial otherwise so `cwd` cannot drift from the command's target checkout). Read the branch's configured push target (`branch.<local>.merge`) and deny when the tracked upstream branch name differs from the local branch (avoiding silently creating a stray remote branch when a temporary local branch tracks a differently named PR head).
- Keep `packages/cli/assets/CONTEXT.md` and `docs/context.md` in sync with `RULES`, and cover all cases in `packages/cli/test/hooks.test.ts` and `packages/cli/test/rules.test.ts`.
