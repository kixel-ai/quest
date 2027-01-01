# [S] Resolve Windows Codex executable when OpenSSH cannot traverse the PATH junction

## Goal

Fix Windows `codex` binary discovery over OpenSSH so `quest admit --probe` (and `quest review` / `quest setup`) no longer reports `codex is not installed: no codex on PATH` when `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin` fails with `EACCES`/`EPERM` ("untrusted mount point"), unblocking Windows hosts for `M`+ dispatches in `/quest-yolo`.

Non-goals: mutating system `PATH` in `kixel-ai/dotfiles` on every Codex upgrade, or relaxing relative-PATH/checkout-binary refusal in `packages/cli/src/sys/program.ts`.

## Plan

Decided 2027-01-01 (maintainer, `/quest-plan` backlog audit of [#3074](https://github.com/kixel-ai/quest/issues/3074)): ✅ import `#3074` into `m0` and resolve the newest standalone Windows Codex release binary under `%USERPROFILE%\.codex\packages\standalone\releases\<version>\bin\codex.exe` when the `PATH` junction is unreadable over OpenSSH, while surfacing distinct unreadable-PATH diagnostics when no fallback binary exists (rejected: hardcoding versioned release paths in `dotfiles` `PATH`; only changing the error message without unblocking Windows `M`+ dispatches).

- **Detect unreadable `PATH` entries and add Windows Codex standalone fallback (`packages/cli/src/sys/program.ts`, `packages/cli/src/review/process.ts`):**
  - Keep `which()` / `pathProgram()`'s security invariant in `packages/cli/src/sys/program.ts:86-120`: only search absolute directories on `PATH`, never the current checkout directory.
  - When `statSync`/`realpathSync` on a candidate Windows `PATH` directory or executable fails with `EACCES`/`EPERM`, distinguish that unreadable-junction failure from plain `ENOENT`.
  - For `codex` on `win32` when `PATH` lookup finds no readable binary specifically because a `PATH` candidate failed with `EACCES`/`EPERM` (never when `codex` is simply absent from `PATH`), check the user's `%USERPROFILE%\.codex\packages\standalone\releases` directory (using `env.USERPROFILE` / `homedir()`, never a relative or repo path), pick the highest valid release version containing `bin\codex.exe` that passes `launchable(..., "win32")`, and resolve it via `realpathSync()`.
  - If a `PATH` candidate failed with `EACCES`/`EPERM` and no readable standalone release binary exists, report an actionable unreadable-junction error rather than misleading `"no codex on PATH"`.
- **Verification:**
  - Add unit tests in `packages/cli/test/program.test.ts` (and `probe.test.ts` if applicable) simulating a Windows `PATH` junction returning `EACCES`/`EPERM` alongside mocked `%USERPROFILE%\.codex\packages\standalone\releases\<semver>\bin\codex.exe` versions (verifying highest-version selection, symlink resolution, rejection of relative paths, and unreadable-junction diagnostics when no release exists).
  - Run `just gate` (and verify live over OpenSSH on a Windows host if available, recording the result in `## Validation`).

## Closes

- [#3074](https://github.com/kixel-ai/quest/issues/3074) - `quest admit --probe` reports Codex missing over SSH on Windows, excluding the host from `M`+ dispatches
