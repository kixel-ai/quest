# [S] Diagnose untrusted Codex hooks and verify SessionStart/PreToolUse liveness fail-closed

## Goal

Verify live whether T3-launched Codex sessions diverge from native Codex beyond invalidated `trusted_hash` entries, and report specific fail-closed diagnostics for Codex hook trust drift and `SessionStart`/`PreToolUse` liveness in `quest records route` and `quest setup --status` without silently rewriting or trusting `~/.codex/config.toml`.

Non-goals: auto-trusting or silently modifying Codex's `[hooks.state.*]` trust hashes on running hosts, weakening fail-closed routing attribution, or using stale marker files as proof a hook is currently active.

## Plan

Verified in code (`packages/cli/src/hooks.ts:98-113,623-661`, `packages/cli/src/main.ts:2440-2443,3543-3544`, `test/live/review-sandbox.test.ts:206-215,258-285`):
- PR `#1828` (`94fdb7b158`) removed `apply_patch` and several guards from `CODEX_HOOKS`, so running `quest setup` rewrote `~/.codex/hooks.json` and invalidated Codex's `[hooks.state.*] trusted_hash` entries in `~/.codex/config.toml`. Headless/T3 Codex then silently skipped untrusted hooks (both `SessionStart` context injection and `PreToolUse` `records route` plus the 5 remaining guards in `packages/cli/src/rules.ts`).
- When `quest records route --harness codex` runs unintercepted, `main.ts:2440-2443` throws a generic `UsageError` with no indication of whether `hooks.json` is missing, drifted, or untrusted.

Implementation:
1. **Live T3 vs native Codex comparison:** reproduce on a Linux host comparing a fresh native Codex session and a T3-launched Codex session using the same `codex app-server` build, effective `CODEX_HOME`/config, and `quest` pin, probing `SessionStart` and `PreToolUse` independently to confirm whether stale `trusted_hash` is the sole cause or whether T3 diverges on `CODEX_HOME` or hook execution (and fix any T3/setup path mismatch if found).
2. **Fail-closed trust and liveness diagnostics (`packages/cli/src/hooks.ts`, `packages/cli/src/main.ts`):**
   - Inspect effective `$CODEX_HOME/hooks.json` and trust state (via `$CODEX_HOME/config.toml` and/or `codex app-server`'s `hooks/list` `currentHash` comparison where available) to distinguish: `hooks.json` missing, `hooks.json` out of sync with this `quest` pin, hook entry untrusted / `trusted_hash` mismatch (directing the user to re-trust via `/hooks`), or trust state unknown.
   - Surface this diagnosis in `quest records route` when a Codex call reaches the CLI unintercepted and in `quest setup --status` (including an optional harmless live probe that reports `SessionStart` and `PreToolUse` observations independently without treating a prior session marker as proof).
   - Keep `quest records route` strictly fail-closed on unintercepted calls and never mutate `config.toml` trust hashes silently.
3. **Verification:** unit tests covering missing `hooks.json`, drifted matcher/command, stale `trusted_hash` mismatch, matching trusted hashes, and unknown trust state, plus live verification on Linux that re-trusted hooks intercept both `SessionStart` and `PreToolUse` in T3 Codex.

## Closes

- [#1900](https://github.com/kixel-ai/quest/issues/1900)
