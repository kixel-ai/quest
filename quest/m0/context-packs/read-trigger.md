# [S] Inject lazy context packs on Read

## Goal

Claude Code agents see matching language and topic context packs while reading code and designing a change rather than only when submitting their first edit, with once-per-session deduplication preserved.

## Plan

Decided 2026-11-29 (maintainer, `/quest-plan`, see the [context-packs epic](/quest/m0/context-packs/README.md)):

- ✅ Inject lazy packs on `Read` as well as edit tools (`Write|Edit|MultiEdit|apply_patch`), keeping `quest context <pack>` CLI fallback for unhooked harnesses such as Gemini/Antigravity (rejected: add Gemini/Antigravity hooks now; keep edit-only triggers).
- Keep the 1-line subagent reporting rule in `assets/CONTEXT.md` (do not move it to `SubagentStart`-only): `quest agent` workers spawn via `claude -p` and `codex exec`, which trigger `SessionStart` and never `SubagentStart`, and `CODEX_HOOKS` has no `SubagentStart` event.

Implementation guidance:

- Add `Read` to `CLAUDE_HOOKS`'s `PreToolUse` matcher in `src/cli/hooks.ts`, and handle `Read` (`file_path`) in `packsForToolCall` (`src/cli/context.ts`). Keep `claimSessionPacks` once-per-session deduplication so subsequent reads and edits add zero hook output.
- Clarify in `docs/context.md` and `quest context --help` that automatic read-time triggers apply to Claude Code's `Read` tool (Codex reads via `Bash`, where pack injection triggers on `apply_patch` edits and PR commands, or agents can run `quest context <pack>` directly).
- Update `quest setup` tests and `test/hooks.test.ts` to verify: first `Read` of a `.rs`, `.ts`, or FFI file injects the pack once; a following `Edit` does not repeat it; `SessionStart` and `SubagentStart` keep `CONTEXT.md` intact and well within `CONTEXT_LIMIT`.
