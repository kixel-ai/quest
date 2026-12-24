# [S] Eliminate quest hook session-injection and git-push self-blocks

## Goal

Stop `quest hook`'s `PreToolUse` handler from denying benign compound `quest` commands and safe standalone feature-branch `git push` calls (1,159 standalone-command blocks and 620 explicit-refspec blocks across 4 days), while still attributing every Claude session accurately (without leaking parent IDs to workers) and adding a base-branch push guard so feature branches cannot push onto the repository's default branch.

Non-goals: relaxing `--force`/rebase (`rewrite`), `pkill`/`killall`, `stress`, or `gh run view --job` guards.

## Plan

Decided 2026-12-23 (maintainer, `/quest-plan` after a 4-day fleet transcript audit):

- **Compound `quest` commands** (1,066 `quest review`, 80 `quest records route`, 13 `quest implementer` denials — 689 piped `| tail`, 433 chained `&&`/`;`, 20 multiline): ✅ inject `--claude-session <id>` in-place at each matching top-level `simpleCommands` span in `packages/cli/src/quest/hooks.ts` (`claudeRoute`), preserving prefix permission matching for standalone calls while allowing pipelines, lists, and multiline scripts; keep denying `sh -c` wrappers (zero observed denials and never pass session IDs via an inherited env var, which would leak a parent's ID to spawned workers) (rejected: keeping standalone-only denials; passing `QUEST_CLAUDE_SESSION` in env).
- **`git push` base guard and rewrite** (620 denials on bare `git push`, `git push -u origin HEAD`, and `git push origin HEAD`): ✅ replace `packages/cli/src/quest/rules.ts`'s blanket explicit-refspec denial with a new base-branch push guard + `push.default` check, and auto-rewrite safe standalone bare `git push` calls in Claude Code and Codex `PreToolUse` `updatedInput` (rejected: `updatedInput` rewrite only while still denying on Antigravity; keeping the blanket explicit-refspec denial).

Implementation:

- Update `claudeRoute` in `packages/cli/src/quest/hooks.ts` to rewrite right-to-left over matching top-level `simpleCommands` spans so offsets stay valid across pipelines, chains, and multiline scripts, while still denying nested `sh -c` scripts that cannot be attributed safely.
- Add a new base-branch push guard in `packages/cli/src/quest/rules.ts` and `packages/cli/src/quest/hooks.ts` deriving the default branch from the repository (`origin/HEAD`, falling back to `main`) instead of a hardcoded list, catching bare pushes targeting the base, explicit `HEAD:refs/heads/<base>` / `refs/heads/<base>:refs/heads/<base>`, `--all`, and `--mirror`, and allowing `QUEST_USER_ASKED=1` through just like `rewrite`.
- Scope bare-push allowance and Claude/Codex `updatedInput` auto-rewrite strictly to a standalone `git push` with no `-C`, `--git-dir`, earlier `cd`, or earlier `switch`/`checkout` (keeping the explicit-refspec denial otherwise so `cwd` cannot drift from the command's target checkout). Read the branch's configured push target (`branch.<local>.merge`) and deny when the tracked upstream branch name differs from the local branch (avoiding silently creating a stray remote branch when a temporary local branch tracks a differently named PR head).
- Keep `packages/cli/assets/CONTEXT.md` and `docs/context.md` in sync with `RULES`, and cover all cases in `packages/cli/test/hooks.test.ts` and `packages/cli/test/rules.test.ts`.
