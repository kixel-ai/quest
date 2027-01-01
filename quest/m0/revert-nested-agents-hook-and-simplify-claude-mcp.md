# [S] Revert nested AGENTS.md edit hook and simplify Claude MCP SessionEnd handling

## Goal

Revert PR `#3073` (`1ef5bc9d0`, Claude Code `Edit`/`Write` nested `AGENTS.md` PreToolUse hook) to eliminate its global per-edit subprocess/lock/disk-write overhead, and replace PR `#3083` (`640bc6af3`)'s version-pinned Claude Code 2.1.354 process-tree/CLI-flag parser (`isClaudeMcp()`) with clean, cross-platform session-less `ENOENT` handling on `SessionEnd`.

Non-goals: changing Bash/shell `PreToolUse` rules, changing `SessionStart` context injection, or adding new harness-specific edit hooks.

## Plan

Decided 2027-01-01 (maintainer, `/quest-plan` after 2027-01-01 PR audit of `#3073` and `#3083`): ✅ revert `#3073` completely and replace `#3083`'s brittle Claude Code 2.1.354 CLI-flag shadow parser with session-less `ENOENT` handling in `dispatch.ts` (rejected: keeping `#3073` with hot-path short-circuiting; keeping `isClaudeMcp()`'s `/proc`/`ps` CLI-flag parser).

- **Revert `#3073` (`1ef5bc9d0`):**
  - Delete `packages/cli/src/quest/hooks/nested-agents.ts` and its test suite (`packages/cli/test/nested-agents.test.ts` or equivalent tests added by `#3073`).
  - Remove `Edit|Write|MultiEdit|NotebookEdit` from `CLAUDE_HOOKS` PreToolUse matchers in `packages/cli/src/quest/hooks/claude.ts` so `quest hook` no longer spawns on every file edit.
  - Remove `nestedAgentsContext` and `resetNestedAgents` wiring from `packages/cli/src/quest/hooks/dispatch.ts` and any doc/setup references added in `#3073`.
- **Replace `#3083` (`640bc6af3`)'s `isClaudeMcp()` with universal `SessionStart`-marker `ENOENT` handling:**
  - Delete `isClaudeMcp()`, its hardcoded Claude Code 2.1.354 `SWITCHES`/`VALUED`/`JOINED`/`MCP_COMMANDS` tables, and `/proc`/`/bin/ps` ancestor walking from `packages/cli/src/quest/hooks/claude.ts`.
  - Address `#3083`'s earlier objection (that `keepStart` skips `resume`/`compact` sources and repos without a GitHub origin): in `packages/cli/src/quest/hooks/dispatch.ts`, record a lightweight session-seen start marker on *every* Claude Code `SessionStart` source (`startup`, `clear`, `resume`, `compact`) regardless of GitHub origin, without changing `keepStart`'s existing PR-attribution rules for `resume`/`compact`.
  - On Claude Code `SessionEnd`, treat `TranscriptNotFoundError` as a non-session CLI invocation (such as `claude mcp ...`) and exit cleanly across Linux, macOS, and Windows *only* when that universal start marker is absent; when a session *did* fire `SessionStart` (including `resume` and `compact`), keep surfacing the `ENOENT` error so missing session records are never lost silently.
  - Retain the `test.each(["startup", "clear", "resume", "compact"])` missing-transcript regression coverage from `hooks-claude-mcp.test.ts` (replacing the deleted `isClaudeMcp` process-tree tests with universal-marker `SessionStart` + `SessionEnd` tests).
- **Governance & verification:**
  - Touches `packages/cli/src/quest/hooks/` (`agent_rules`), so expect a maintainer `--pick` when landing.
  - Record `#3073` and `#3083` in `## Caused by` (`high` severity — global per-edit hook I/O overhead and fragile version-pinned harness parsing).
  - Run `just gate`.
