# [S] Emit primary language packs from quest context and suppress redundant checked rules when hooked

## Goal

Make `quest context` (with no topic-pack arguments) resolve the checkout root, print `languageContext(root)` alongside `CONTEXT` and `repositoryContext(root)`, and omit `CHECKED_CONTEXT` only when the calling harness itself has Quest's `PreToolUse` hooks installed for its active config, so Antigravity and other manual-`quest context` sessions receive primary language rules (`rust`, `ts`, `nix`, `python`) without wasting ~3 KB on rules already enforced by `PreToolUse`.

Non-goals: changing `docs/context.md` (which remains the repo-agnostic fallback `${CONTEXT}\n${CHECKED_CONTEXT}` for users without `quest` installed) or adding Antigravity `SessionStart` injection before Antigravity supports `additionalContext`.

## Plan

Decided 2026-12-31 (maintainer, `/quest-plan` after cross-host context audit): ✅ fix `quest context` to emit `languageContext(root)` and suppress redundant `CHECKED_CONTEXT` when hooks are confirmed active for the calling session, keeping `CHECKED_CONTEXT` for unhooked environments and `docs/context.md` (rejected: leaving Antigravity without language packs or dropping `CHECKED_CONTEXT` unconditionally for unhooked harnesses).

- **Resolve checkout root and emit `languageContext(root)` in `packages/cli/src/commands/context.ts` (`:26-30`):**
  - Resolve the checkout root via `questRoot(root)` / `checkoutRoot(root)` (instead of passing raw `--root` / `.`, which fails from subdirectories) before calling `languageContext(...)` and `repositoryContext(...)`, matching `packages/cli/src/quest/hooks/dispatch.ts:70-83`, and append `languageContext` whenever non-empty.
- **Suppress redundant `CHECKED_CONTEXT` fail-closed when hooked:**
  - Identify the immediate calling harness via `callingSession` (`packages/cli/src/sys/session.ts`, walking the process tree rather than trusting inherited `envSession`, so a Codex CLI launched from an Antigravity session is not misclassified as Antigravity).
  - Check **only** the exact hook config the calling session actually reads (for a T3 Code Antigravity session, its active profile's `config/hooks.json`—never falling back to `~/.gemini/config/hooks.json`; for a standalone Antigravity session, `~/.gemini/config/hooks.json`; for Claude Code/Codex, that harness's active settings file). Omit `CHECKED_CONTEXT` only when that exact config confirms Quest's `PreToolUse` hook is installed; whenever the caller or active config path cannot be confirmed, fail closed and keep `CHECKED_CONTEXT`.
- **Keep `docs/context.md` unchanged:**
  - Preserve `packages/cli/test/skills.test.ts:169` (`docs/context.md` equals `${CONTEXT}\n${CHECKED_CONTEXT}`).
- **Verification:**
  - Update `packages/cli/test/hooks-session.test.ts:294` and `packages/cli/test/rules.test.ts:484`, and add unit tests covering manifest detection from both repo root and a nested subdirectory (`Cargo.toml`, `package.json`, `flake.nix`, `pyproject.toml`), hooked vs. unhooked T3 Antigravity profile (home `~/.gemini/config/hooks.json` present while active T3 profile lacks it must keep `CHECKED_CONTEXT`), nested harness process-tree attribution (`callingSession`), and `repositoryContext`.
  - Run `just gate`.
