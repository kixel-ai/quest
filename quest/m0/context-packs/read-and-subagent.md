# [S] Inject lazy context packs on Read and move subagent rules to SubagentStart

## Goal

Agents see matching language and topic context packs while reading code and designing a change rather than only when submitting their first edit, and top-level sessions stop paying startup tokens for subagent-only instructions.

## Plan

Decided 2026-11-29 (maintainer, `/quest-plan`, see the [context-packs epic](/quest/m0/context-packs/README.md)):

- ✅ Inject lazy packs on `Read` as well as edit tools (`Write|Edit|MultiEdit|apply_patch`), keeping `quest context <pack>` CLI fallback for unhooked harnesses such as Gemini/Antigravity (rejected: add Gemini/Antigravity hooks now; keep edit-only triggers).
- ✅ Move subagent-only rules out of `assets/CONTEXT.md` so `SessionStart` stays lean and `SubagentStart` alone injects subagent reporting rules (rejected: keep `CONTEXT.md` structure unchanged).

Implementation guidance:

- Add `Read` to `CLAUDE_HOOKS`'s `PreToolUse` matcher in `src/cli/hooks.ts`, and handle `Read` (`file_path`) in `packsForToolCall` (`src/cli/context.ts`). Keep `claimSessionPacks` once-per-session deduplication so subsequent reads and edits add zero hook output.
- In `src/cli/hooks.ts`, split the subagent-only rule from `assets/CONTEXT.md` (currently the subagent reporting bullet under `## Workspace`) into a small `SubagentStart`-only addition (keep `quest context` CLI output consistent or clearly scoped).
- Update `quest setup` tests and `test/hooks.test.ts` to verify: first `Read` of a `.rs`/`.ts`/FFI file injects the pack once; a following `Edit` does not repeat it; `SessionStart` omits subagent-only instructions while `SubagentStart` includes them; `quest context` stays well within `CONTEXT_LIMIT`.
