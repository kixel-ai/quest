# [M] Close Codex sandbox holes, canonicalize production Windows paths, and harden hooks and triage

## Goal

Fix the verified Linux/Windows Codex sandbox confinement holes, production Windows 8.3 short-path and macOS symlink canonicalization bugs, `.git/config` credential-inspection gaps, Windows PowerShell/cmd hook bypasses, and confined-triage owner misclassification introduced by [`#2701`](https://github.com/kixel-ai/quest/pull/2701), [`#2774`](https://github.com/kixel-ai/quest/pull/2774), [`#2778`](https://github.com/kixel-ai/quest/pull/2778), [`#2768`](https://github.com/kixel-ai/quest/pull/2768), and [`#2767`](https://github.com/kixel-ai/quest/pull/2767).

Non-goals: changing `packages/test-support/src/temp.ts` (already fixed in [`#2824`](https://github.com/kixel-ai/quest/pull/2824)), adding new review harnesses, or changing review seat ladders.

## Plan

Implementation:

- **Shared native path canonicalization (`packages/cli/src/sys/`, `packages/cli/src/review/claude-sandbox.ts`, `packages/cli/src/review/harnesses/codex.ts`, `packages/cli/src/ci/mise.ts`, `packages/cli/src/ci/task-cache.ts`, `packages/cli/src/pr/worktree-root.ts`, `packages/cli/src/quest/codex-hooks.ts`):**
  - Extract one shared `nativeRealpath()` helper (calling `realpathSync.native()`, stripping `\\?\` UNC prefixes on Windows, and falling back cleanly to `resolve()` when a path does not exist or a Windows mounted volume rejects `GetFinalPathNameByHandleW`, matching `codex-hooks.ts:124-134`).
  - Use it in `claude-sandbox.ts:106,111,137,142,149`, `codex.ts:159`, `mise.ts:21` (`MISE_TRUSTED_CONFIG_PATHS` and `MISE_CEILING_PATHS`), `task-cache.ts:893-899`, and `worktree-root.ts:21,37,59` so `inside()`, `assertHomeOutside()`, `MISE_CEILING_PATHS`, and cache keys never disagree across Windows 8.3 short paths (`RUNNER~1` vs `runneradmin`) or macOS `/tmp` -> `/private/tmp` symlinks.
- **Linux and Windows Codex confinement (`packages/cli/src/review/harnesses/codex.ts`, `packages/cli/src/review/claude-sandbox.ts`, `packages/cli/src/review/harnesses/claude.ts`, `packages/cli/src/review/prompt.ts`, `packages/cli/src/review/process.ts`, `test/live/review-sandbox.test.ts`):**
  - **Linux bwrap masks (`codex.ts:173-179`):** Stop stripping `/tmp`, `$XDG_RUNTIME_DIR`, or `$CODEX_HOME` protection when `paths.readable` (`diffDirectory()`) or `paths.executables` sit underneath them:
    - Stage `diffDirectory()` outside masked system temp roots (or preserve sibling masks without unmasking `/tmp` and `$XDG_RUNTIME_DIR`).
    - When `codex` itself is installed under `$CODEX_HOME` (e.g. `$CODEX_HOME/packages/standalone/...`), keep the binary mountable by masking the private credential/config/session entries inside `$CODEX_HOME` individually (`auth.json`, `config.toml`, `sessions`, `history.jsonl`, `log`, `tmp`, etc.) instead of masking `$CODEX_HOME` as a parent directory (which stops bwrap from mounting the executable).
    - Assert in both `codexSandbox()` (`codex.ts:226-237`) and `test/live/review-sandbox.test.ts:535-545` using realistic nested layouts (checkout inside `$HOME`, readable diff dir, `codex` under `$CODEX_HOME` with private files alongside it, and canaries in `/tmp` and `$XDG_RUNTIME_DIR`) that `codex` executes while every private file stays unreadable.
  - **Windows MXC (`claude-sandbox.ts:116,167-181`, `codex.ts:158-160,188`):** Add `env.USERPROFILE`, `env.APPDATA`, `env.LOCALAPPDATA`, `env.TEMP`, and `env.TMP` to `confinementDeniedRead()`; translate or fall back from POSIX-style MSYS/Git Bash `HOME` (`/c/Users/...`) to `USERPROFILE` instead of dropping `paths.home` on `win32`; use `devNull` (`"NUL"` on Windows) instead of `"/dev/null"` in `codex.ts:188` and `base.ts:171`.
  - **Sandbox env & prompt escaping:** Keep `approval_policy="never"` in `codexFlags()` (since `codex exec` rejects interactive approval policies like `untrusted`, and `"never"` means never prompt to escape the sandbox), relying on the tightened filesystem profile and disabled network; pass `context.sandboxEnv ?? context.env` in `claude.ts:276`; escape `${error}` inside `<validation-error>` in `prompt.ts:391`.
  - **Git credential inspection (`claude-sandbox.ts:194-213`):** Extend `embeddedGitCredential()` to catch deprecated dot-subsection `[http.<url>]` `extraHeader`, `.git/worktrees/<name>/config.worktree` (when `extensions.worktreeConfig` is enabled), inline `credential.helper` / `core.sshCommand` secrets, and deny or inspect `.git/FETCH_HEAD`.
- **Windows hook bypasses (`packages/core/src/wrappers.ts`, `packages/cli/src/quest/rules.ts`, `packages/cli/src/quest/hooks/agy.ts`, `packages/cli/src/quest/hooks/dispatch.ts`):**
  - Unwrap `pwsh -Command`/`-c`, `powershell -Command`/`-c`, and `cmd /c` in `wrappers.ts:14` so nested PowerShell/cmd invocations cannot bypass PreToolUse rules.
  - Pass `process.platform` / PowerShell syntax through `agyHook` (`agy.ts:132,154`) and `callSyntax("run_command", ...)` (`rules.ts:233`) on native Windows.
  - Add `--config-env` to `GIT_VALUE_OPTIONS` (`rules.ts:577`), handle attached `-C/path` in `gitDirectory`, accept `${env:QUEST_USER_ASKED} = '1'` (`rules.ts:357`), and ensure `dispatch.ts:137-139` does not skip `codexRoute` after `pinPush`.
- **Confined issue triage (`packages/github/src/triage.ts`, `packages/cli/src/review/triage.ts`):**
  - Fetch `authorAssociation` in `COMMENT_FIELDS` (`triage.ts:75`) so repo owners (`OWNER`) and bots are classified consistently with issue authors when falling back under read tokens (`triage.ts:155-160`), and paginate `collaborators` (`triage.ts:107`) instead of truncating at 100.
  - Fail loudly rather than silently stripping hallucinated/out-of-checkout evidence paths in `packages/cli/src/review/triage.ts:132-146`.
- **Verification:**
  - Unit tests covering Windows 8.3/symlink canonicalization in `mise`, `claude-sandbox`, `codex`, and `worktree-root`; Linux/Windows Codex profile mask preservation under real nested layouts; `embeddedGitCredential()` dot-syntax, `config.worktree`, and `FETCH_HEAD`; `pwsh`/`powershell`/`cmd /c` hook unwrapping, Antigravity Windows syntax, and `git --config-env`; and `triage.ts` owner/bot comments + >100 collaborators.
  - Run `just check`, `just test`, and `just review-sandbox` on Linux and macOS (plus Windows CI verification).

## Hosts

- linux - verifies bwrap Codex sandbox masks and live sandbox checks
- windows - verifies native 8.3 path canonicalization, MXC confinement, and PowerShell/cmd hooks
