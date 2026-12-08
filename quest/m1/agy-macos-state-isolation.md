# [S] Isolate agy's own state in a per-turn HOME on confined macOS runs

## Goal

Run each confined macOS `agy` turn (`quest advise` and Round 2+ tiebreaking) with a fresh per-turn `HOME` directory holding only `Library/Application Support/antigravity/credential-user-scope` (removing real `~/.gemini/antigravity-cli` and `~/.gemini/config` from the Seatbelt profile) so a hostile diff on case-insensitive APFS cannot read user conversation summaries or `mcp_config.json`, while preserving keychain login via `/usr/bin/security`.

Non-goals: weakening Linux `agy` confinement, allowing file-based `antigravity-oauth-token` logins under Seatbelt, or copying user `mcp_config.json` or conversation history into the turn directory.

## Plan

Decided 2026-12-07 (maintainer, `/quest-import` of [kixel-ai/quest#1602](https://github.com/kixel-ai/quest/issues/1602)): ✅ plan in `m1` on macOS, following [Confine read-only agy on macOS with a native Seatbelt profile](/quest/m1/agy-macos-seatbelt.md) ([kixel-ai/quest#1594](https://github.com/kixel-ai/quest/pull/1594)).

Implementation notes:

- First verify on a signed-in macOS host (keychain login, no `antigravity-oauth-token` file) that `agy` and `/usr/bin/security` still resolve the login keychain when `HOME` points to a fresh per-turn directory containing only `Library/Application Support/antigravity/credential-user-scope`. If keychain auth cannot work under redirected `HOME`, stop and keep the existing confinement/fallback rather than weakening isolation.
- In the macOS Seatbelt profile and `agy` runner introduced by [the macOS Seatbelt quest](/quest/m1/agy-macos-seatbelt.md):
  - Create a per-turn temporary home directory inside the turn's scratch area, copy only the minimal `Library/Application Support/antigravity/credential-user-scope` file (never copying `~/.gemini` config, `mcp_config.json`, conversation state, or token files), and pass that directory as `HOME` to confined macOS `agy` invocations.
  - Narrow the Seatbelt profile so `agy` can read and write only its per-turn state directory under that temporary `HOME`, removing read/write grants to the real user's `~/.gemini` state and config paths.
  - Clean up the per-turn home directory when the turn ends.
- Update the macOS Seatbelt unit tests and live sandbox checks (`test/live/review-sandbox.test.ts`) to prove synthetic sentinels placed in a disposable synthetic source home (never overwriting the real user's live `conversation_summaries.db` or `mcp_config.json` on a signed-in Mac), including case-swapped spellings, are denied while a confined macOS `agy` turn succeeds.
- Update `README.md` and `quest advise --help` to reflect per-turn state isolation.

## Hosts

- macos

## Required

- [Confine read-only agy on macOS with a native Seatbelt profile](/quest/m1/agy-macos-seatbelt.md) - introduces the macOS Seatbelt profile this isolates further

## Closes

- [#1602](https://github.com/kixel-ai/quest/issues/1602)
