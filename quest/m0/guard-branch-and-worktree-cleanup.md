# [M] Guard quest branch deletion and worktree removal before they lose work

## Goal

`quest hook` refuses, in Claude Code, Codex, and Antigravity alike, a command that could lose unmerged or unsaved work by deleting or renaming a `quest/*` branch or removing a worktree, so the prose rules for both can leave `packages/cli/assets/AGENTS.md` (`Execution` and `Coordination`). `QUEST_USER_ASKED=1` passes each when the user asked. The guard is simpler and stricter than the one removed from PR #3044: it refuses whatever it cannot prove from a check that still describes the command when Git runs it.

Non-goals: the push rewriting, `sleepPoll`, and directory tracking, which are PR #3044; and unifying the shell scanner (`/quest/m0/harden-hook-shell-and-gh-parsers.md`).

## Plan

Decided 2026-12-31 (maintainer, `/quest-plan` after cross-host context audit + guard-over-prose direction): ✅ turn conflicting `quest/*` branch deletion or renaming and unsafe `git worktree remove` into mechanical `PreToolUse` guards with `QUEST_USER_ASKED=1` overrides, so their prose can be deleted (rejected: keeping those rules in prose).

Decided 2027-01-01 (maintainer): ✅ the guards move out of PR #3044 to their own PR for a simpler, stricter redesign (rejected: more rounds in #3044; dropping the guard).

Decided 2027-01-01 (orchestrator): ✅ refuse every remote `quest/*` deletion, and allow a local deletion or worktree removal only as the sole changing command on its line (rejected: clearing chained deletions by evidence, which is what kept failing review; agreeing a refusal limit before building, which would stop the implementer halfway).

What made #3044 stall is that the hook answers before the line runs, while the old guard cleared a deletion by evidence read at that moment. Each review round found another way for the two to differ. Remove allowances rather than add checks for them.

- **Remote branches:** refuse every deletion of a remote `quest/*` branch, with no evidence step. Real lines rarely have one: 5 of the 1,357 cleanup lines counted for PR #3044 (recount on the set under Verification). GitHub already deletes merged heads, and `deleteBranch` in `packages/cli/src/pr/start.ts` deletes with a lease where Quest itself needs to. Refuse too a deletion whose branch names the line hides, and `git push --prune`.
- **Local branches and worktrees:** allow a local `quest/*` deletion or a `git worktree remove` only as the only command on its line that changes anything. `cd` and commands that only read may stand beside it.
  - Measure how many real cleanup lines it newly refuses, split by everyday shape, and put the numbers in the PR for the maintainer's pick. `git worktree remove <path> && git branch -D <branch>` and `git merge --ff-only origin/main && git branch -D <branch>` are common ones. The refusal says to run each command on its own line.
- **What a lone command still has to prove**, from the original plan:
  - Renaming a `quest/*` branch is refused, as is renaming another onto an existing one.
  - A local deletion passes only when the branch's tip is in `origin/<default>`, in any `refs/remotes/*` ref, or in a merged PR's head, so a squash-merged branch still cleans up. `/quest-finish` sweeps and the stale branches `quest start` replaces must keep working.
  - A worktree removal, with or without `--force`, passes only when the worktree has no uncommitted or untracked change, holds no nested `.git`, and its tip passes the same test.
  - Reuse only the merged-PR lookup of `staleLocal` in `packages/cli/src/pr/start.ts`, rather than a second one. `staleLocal` itself has no deadline and also accepts released empty claims, so the guard adds its own deadline, shorter than each harness's hook timeout, and refuses when the forge is slow, unreachable, or ambiguous.
  - An approval from the forge covers one exact deletion: kind, directory, branch, and tip. Read the local state again once the forge answers, and refuse anything that differs.
  - A repository, branch, or path the line does not show is refused: a variable, substitution, glob, or `xargs`, an unknown directory, or `--git-dir`, `-c`, or `GIT_DIR`.
- **Cases the design must handle.** PR #3044's review found these six in the old guard; each needs a test.
  1. Fixed there: a remote's push URL can differ from its fetch URL, so the branch was checked in one repository and deleted in another.
  2. Fixed there: an option's word was taken for the remote, so `git push --repo fork --delete origin quest/a` checked `fork` while Git deletes on `origin`. `heads/quest/a`, `--del`, and `--prune` also went unnoticed.
  3. Fixed there: the forge's answer was one yes or no for the whole call, so it also cleared a local branch that moved while the hook waited.
  4. Open: a worktree is checked clean before the line runs. In `git -C ../wt stash pop && git worktree remove --force ../wt`, the restored files are then deleted, and the stash is gone.
  5. Open: a local branch is cleared because a remote ref holds its commits, and the same line can delete that ref first. In `git push origin --delete backup && git branch -D quest/a`, the last copy is lost when only `backup` held it.
  6. Open: a remote branch can move after the last check and before the deletion, and a plain `git push --delete` then removes the new commits. Only a lease, or refusing the deletion, closes this.
- **Decide and document:** whether `git update-ref -d`, `git branch -r -d`, `gh pr close --delete-branch`, and `gh api -X DELETE .../git/refs/heads/quest/...`, which the old guard ignored, are refused too or listed as limits.
- **Old code:** commit `3d2cc3bc766bf2a83dc2fc5a5a2fd5cb18684fb9` is the last head with it: `questBranch`, `worktreeRemove`, and `CleanupCheck` in `packages/cli/src/quest/rules.ts`, `cleanupCoverage` in `packages/cli/src/pr/claims.ts`, the async step in `packages/cli/src/quest/hooks/`, and their tests. Take pieces from it, not the design.
- **Docs:** describe the guards and their override in `docs/agents.md`, and regenerate `docs/context.md`.
- **Verification:**
  - **Compare on real lines.** The old guard was measured over the 1,661 distinct commands on one host's Claude Code transcripts (`~/.claude/projects/**/*.jsonl`) that run `git branch -d`, `git worktree remove`, or a deleting `git push`. Run each through the rules before and after the change, in a temporary repository holding every `quest/*` branch the lines name, with `cd` and `git -C` paths pointed at it, both before and after every check is approved. List what is newly refused and newly allowed, and read the real lines among them. Add random lines for the forms agents rarely write.
  - Cover the six cases, the overrides in POSIX shells and PowerShell, and all three harnesses in `packages/cli/test/rules.test.ts` and `packages/cli/test/hooks-rules.test.ts`.
  - Run `just gate` on Linux, macOS, and Windows. The rules are `agent_rules` paths, so the PR needs a maintainer's pick. Keep the code that approves a deletion under `packages/cli/src/quest/hooks/`, or add its module to `INSTRUCTIONS` in `packages/core/src/paths.ts`, so a later PR cannot loosen it without one.

## Required

- [Replace shell prose rules with mechanical hooks and rewrite chained git push](/quest/m0/chained-pin-push-and-sleep-poll-hook.md) - PR #3044 adds the directory tracking these guards use

## Related

- [Unify the PreToolUse shell scanner and gh option parser](/quest/m0/harden-hook-shell-and-gh-parsers.md) - the guard reads commands through the scanner it replaces
- [Intercept Codex routing calls outside referenced checkouts and warn on missing Quests lines](/quest/m0/codex-route-hook-and-reference-check.md) - also edits `packages/cli/src/quest/hooks/dispatch.ts`
