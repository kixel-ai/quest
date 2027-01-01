# [M] Replace shell prose rules with mechanical hooks and rewrite chained git push

## Goal

Move three recurring shell/git prose rules out of always-loaded context and the Quest guide into deterministic `PreToolUse` guards in `packages/cli/src/quest/rules.ts` and `packages/cli/src/quest/hooks/dispatch.ts`, while extending `pinPush` to rewrite safe chained `git push` commands on rewriting harnesses (eliminating ~162 `refspec` denials per 5 days across hosts):

1. **Chained `pinPush`**: rewrite safe chained `git push` commands on harnesses that apply `updatedInput` (Claude Code, Codex) instead of forcing a retry turn (eliminating 145 explicit-refspec denials in 14d, including 57 on Windows PowerShell).
2. **`sleepPoll` guard**: mechanically deny shell `sleep >= 5s` / `Start-Sleep >= 5s` and `sleep` inside loops (eliminating 664 sleep-polling turns across 1,500 sessions on 6 hosts in 7d).
3. **`questBranch` guard**: mechanically protect active/unpushed `quest/*` branches from conflicting deletion or renaming, replacing the prose rule in `Execution`.
4. **`worktreeRemove` guard**: mechanically deny `git worktree remove` when the target worktree is dirty, has unpushed/unmerged commits, or contains nested `.git` checkouts, replacing the prose rule in `Coordination`.

Non-goals: unifying the shell scanner or `gh` flag parsers (owned by `/quest/m0/harden-hook-shell-and-gh-parsers.md`), or blocking `< 5s` non-loop local startup waits.

## Plan

Decided 2026-12-31 (maintainer, `/quest-plan` after cross-host context audit + guard-over-prose direction): ✅ convert shell `sleep` polling, conflicting `quest/*` branch deletion/renaming, and unsafe `git worktree remove` into mechanical `PreToolUse` guards (with `QUEST_USER_ASKED=1` overrides) alongside chained `pinPush` rewriting so the corresponding prose rules can be deleted from `CONTEXT.md` and `packages/cli/assets/AGENTS.md` (rejected: keeping those rules in prose; chained `pinPush` alone).

Amended 2026-12-31 (orchestrator, `/quest-import` `#3027` + `#3029`): ✅ fold `#3027` (7-day cross-host evidence: 664 sleep-polling turns across 1,500 sessions on 6 hosts) and `#3029` (14-day evidence: 145 explicit-refspec denials, including 57 on Windows PowerShell) into this quest, extending Case 1 chained `pinPush` to accept a single literal existing-directory `cd`/`Set-Location` prefix and plain single/double-quoted remote/branch args (rejected: `#3027`'s weaker `>= 10s` chained-only heuristic and premature duplicate close; `#3029`'s `quest pr push` CLI wrapper per `VISION.md` and unrewritten bare push allowlisting).

- **Extend `SimpleCommand` metadata (`packages/core/src/command.ts:270-277`):**
  - Add a `start` offset to `SimpleCommand` (for back-to-front chained `pinPush` rewrites) and loop-context metadata (`for`/`while`/`until`, for `RULES.sleepPoll`).
- **Extend `pinPush` to safe chained commands (`packages/cli/src/quest/rules.ts:1119-1163`, `packages/cli/src/quest/hooks/dispatch.ts:146-160`):**
  - Gate chained `pinPush` acceptance in `broken()` on harnesses that actually apply `updatedInput` (Claude Code and Codex). Keep `agyHook` denying chained bare pushes, because Antigravity's `PreToolUse` can only allow or deny and cannot rewrite the command before execution.
  - Walk top-level (`depth === 0`) `simpleCommands(line, syntax)` in order and rewrite each eligible plain `git push` (applying replacements back-to-front by `start`/`end` byte offset so earlier offsets stay valid):
    1. **Implicit/`HEAD` push (`git push`, `git push <remote>`, `git push <remote> HEAD`)**: rewrite when every earlier top-level command is strictly `cwd`- and `HEAD`-preserving (`git add`, `git rm`, `git commit`, `git status`, `git diff`, `git fetch`, `quest check`, `echo`, `true`, with no `git -C`, `git checkout`/`switch`/`branch`/`reset`/`worktree`/`rebase`/`merge`, or arbitrary script) **or** a single literal, existing-directory `cd` / `Set-Location` (`chdir`/`sl`) prefix resolved via `locate(start, dir)` (`packages/cli/src/quest/rules.ts:598`) with zero variable or substitution expansion (verifying git config in that resolved directory), so `HEAD` at push time is guaranteed unchanged. Accept plain single- or double-quoted remote/branch args whose unquoted value satisfies `PLAIN_WORD` (fixing Windows PowerShell quoting denials).
    2. **Explicit non-`HEAD` branch push (`git push [plain-opts] <remote> <branch>`)**: rewrite `<branch>` to `refs/heads/<branch>:refs/heads/<branch>` even after arbitrary earlier commands **only** when the directory is known, `<branch>` is a plain branch name containing no `:`, `+`, or `refs/` prefix (and not `HEAD`), and `<branch>` is not an existing local tag (`refs/tags/<branch>`)—leaving tags and full refspecs to the existing denial, and still enforcing `RULES.base` against `defaultBranch(dir)`.
    3. Keep all existing safety refusals intact (configured `remote.<r>.push`/`mirror`, branch tracking a different upstream name, subshells/`sh -c`, or unknown `cwd`). Update `RULES.refspec` wording to match.
- **Add mechanical `sleepPoll` guard (`packages/cli/src/quest/rules.ts`):**
  - Add `RULES.sleepPoll` to `RULES` and `ASKABLE` (`QUEST_USER_ASKED=1` / `$env:QUEST_USER_ASKED = '1';`): deny POSIX `sleep` and PowerShell `Start-Sleep` (including its `sleep` alias) when total sleep duration is `>= 5` seconds (decimal values, POSIX `s`/`m`/`h`/`d` suffixes, summed multiple POSIX args like `sleep 3 3`, PowerShell `-Seconds`/`-s`/`-Milliseconds >= 5000`/`-Duration`) OR when `sleep`/`Start-Sleep` appears inside a shell loop (`for`, `while`, `until` in POSIX or PowerShell).
  - Allow `< 5s` non-loop sleeps for brief local startup settling, and name the alternative in the denial message (blocking commands, `quest wait`, or backgrounding long waits/gates and ending the turn on waking harnesses).
- **Add mechanical `questBranch` guard (`packages/cli/src/quest/rules.ts`):**
  - Add `RULES.questBranch` to `RULES` and `ASKABLE`: deny remote deletes of `quest/*` branches (`git push --delete <remote> quest/...`, `git push <remote> :quest/...`), any rename of a `quest/*` branch (`git branch -m/-M/--move quest/...`), and local deletion (`git branch -d/-D/--delete quest/...`) **only** when the branch tip is neither merged into `origin/<default>` nor contained in any `refs/remotes/*` ref (nor a merged PR head, matching `packages/cli/src/pr/start.ts:225-265`). Allow ordinary local cleanup of merged or remotely saved `quest/*` branches (such as `/quest-finish` branch sweeps and `quest start`'s stale-branch cleanup), or when `QUEST_USER_ASKED=1` is set.
- **Add mechanical `worktreeRemove` guard (`packages/cli/src/quest/rules.ts`):**
  - Add `RULES.worktreeRemove` to `RULES` and `ASKABLE`: when a command runs `git worktree remove <path>` (with or without `--force`), resolve `<path>` against `cwd` and deny removal if the worktree has uncommitted/untracked changes (`git status --porcelain`), any nested `.git` file/directory inside it, or an unpushed tip. Treat the worktree's tip as pushed whenever any `refs/remotes/*` ref contains it, it is reachable from `origin/<default>`, or it is a merged PR's head (matching `packages/cli/src/pr/start.ts:225-265` so explicit-refspec pushes with no upstream tracking branch and squash-merged PRs clean up cleanly). Allow removal with `QUEST_USER_ASKED=1`.
- **Update public hook docs and checked context:**
  - Update `docs/agents.md` (`:117-184`) to document `sleepPoll`, `questBranch`, `worktreeRemove`, their `QUEST_USER_ASKED=1` overrides, and chained `pinPush` rewriting, and regenerate `docs/context.md` so it stays in sync with `CONTEXT` + `CHECKED_CONTEXT`.
- **Verification:**
  - Add unit tests in `packages/cli/test/rules.test.ts` and `packages/cli/test/hooks-rules.test.ts` covering `SimpleCommand` `start` offsets and loop metadata, chained `pinPush` (including single literal existing-directory `cd`/`Set-Location`/`chdir`/`sl` prefixes, plain single/double-quoted remote/branch args on POSIX and Windows PowerShell, `agyHook` continuing to deny chained bare pushes, `git checkout main && git push` and variable-expanded `cd "$dir" && git push` staying denied, and tags/`refs/tags/*` staying unrewritten), loop vs. non-loop `sleep`/`Start-Sleep`, `quest/*` local/remote delete & rename denials vs. merged/remotely-saved cleanup, dirty/unpushed/nested-`.git` `git worktree remove` denials vs. clean explicit-refspec and squash-merged worktree removal, and `QUEST_USER_ASKED=1` overrides across POSIX and PowerShell.
  - Extend `packages/cli/test/shell-differential.test.ts` for chained `pinPush` and `sleepPoll` against real Bash and PowerShell.
  - Run `just gate`.

## Closes

- [#3027](https://github.com/kixel-ai/quest/issues/3027)
- [#3029](https://github.com/kixel-ai/quest/issues/3029)

## Related

- [Close PreToolUse hook bypasses](/quest/m0/harden-hook-shell-and-gh-parsers.md) - touches `packages/cli/src/quest/rules.ts` and shell differential tests
