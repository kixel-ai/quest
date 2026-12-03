# [M] Verify and enable the Codex reviewer sandbox on native Windows

## Goal

`quest review` runs the Codex review seat on native Windows with `--ignore-user-config` and a verified read-only, offline sandbox backend (confirming file reads succeed, writes and network access are denied, and an unavailable backend skips the seat cleanly before starting a round) so M and L reviews on Windows regain a second seat.

Non-goals: relaxing read-only or offline isolation, enabling untrusted repository `.codex/config.toml`, or changing Claude Code's native Windows review path (already shipped in [kixel-ai/quest#1182](https://github.com/kixel-ai/quest/pull/1182)).

## Plan

Deferred from [kixel-ai/quest#1182](https://github.com/kixel-ai/quest/pull/1182): `packages/cli/src/review.ts` currently returns `ReviewerUnavailableError("codex", "not supported", ...)` on `win32` because Codex CLI 0.172.0 on Windows 11 rejected harmless read-only PowerShell commands under `--ignore-user-config` + `sandbox_mode=read-only`, and selecting the elevated backend hit a runner pipe timeout over native SSH.

- On a native Windows host (reusing `just review-sandbox` / a local mock model endpoint so tests do not burn account quota), test Codex CLI's Windows sandbox backends with `--ignore-user-config` and identify a backend that works cleanly in both interactive and SSH sessions.
- Verify three concrete sandbox properties on native Windows: a workspace read succeeds, a file write is denied, and an outbound network connection is denied.
- Preserve Codex's built-in model instructions when handling the Windows command-line length limit (do not clobber them via flags that replace base instructions).
- Add a fast preflight check in `packages/cli/src/review.ts` so if the required Windows sandbox backend is unavailable on a host, Codex fails fast with `ReviewerUnavailableError` before starting a review round (falling through to Claude cleanly as today).
- If upstream Codex still has no working unprivileged read-only offline backend on native Windows, file a minimal upstream repro issue on `openai/codex` and record it under `## Waiting` rather than shipping an unverified or weakened sandbox.

Tests: unit tests for Windows Codex argv/sandbox flags and unavailable-backend preflight; real-surface native Windows sandbox check (`just review-sandbox`) confirming read allowed, write denied, and network denied with `--ignore-user-config`.

## Hosts

- windows - requires verifying Codex CLI's native Windows sandbox backend on Windows

## Waiting

- openai/codex: [Windows OpenSSH session 0 cannot launch sandboxed PowerShell](https://github.com/openai/codex/issues/46412). On Windows 11 x64, Codex CLI 0.173.0 with `windows.sandbox="mxc"` and `--ignore-user-config` read the checkout and denied the workspace write and loopback connection in the desktop session. Over native OpenSSH the same read exited with `0xC0000142`. Recheck both sessions with a fixed upstream release before enabling the reviewer.

## Closes

- [#1186](https://github.com/kixel-ai/quest/issues/1186)
