# [S] Fix intermittent Claude session-hook attribution failures in delegated T3 sessions

## Goal

Reproduce and fix intermittent `"quest's hook did not name this Claude Code session"` failures on standalone `quest review` and `quest implementer` calls (both bare and with inline env assignments) in T3-delegated Claude Code sessions, and surface specific fail-closed diagnostics without leaking session tokens or falling back to a parent session ID.

Non-goals: falling back to `CLAUDE_CODE_SESSION_ID` when hook attribution fails, weakening interactive Claude Code permission prompts, or handling `--accept` after base movement (tracked separately in `/quest/m1/review-accept-base-move.md`).

## Plan

Verified in code (`packages/cli/src/hooks.ts:700-725`, `packages/cli/src/rules.ts:209-223`, `packages/core/src/core/wrappers.ts:49-115`, `packages/cli/src/implementer.ts:50-58`):
- `standaloneCommand()` and `unwrap()` already parse bare `quest review ...` and inline env assignments (`QUEST_USER_ASKED=1 quest review ...`, `QUEST_GATE_STAGE=finish ...`, `env QUEST_USER_ASKED=1 ...`), and PR `#1860` (`da927e0fb7`) only diagnosed stale dev-shell pins (`#1783`).
- `claudeRoute()` (`hooks.ts:705-724`) intentionally omits `permissionDecision: "allow"` (`hooks.ts:696-698`), because unlike `codexRoute()` (which rejects shell syntax and replaces the command with `echo`), `claudeRoute()` executes the rewritten command after matching via `basename(argv[0]) === "quest"` and `standaloneCommand()` (which permits nested `$(...)` command substitutions and unwraps prefixes like `sudo`). Returning `permissionDecision: "allow"` from `claudeRoute()` is forbidden: it would bypass Claude Code's Bash permission boundary for arbitrary embedded/untrusted commands and auto-approve interactive `quest` calls.
- Meanwhile `invokingSession()` (`implementer.ts:50-58`) emits one generic error that hides which check failed when `--claude-session` is missing.

Implementation:
1. **Specific fail-closed diagnostics (`packages/cli/src/implementer.ts`, `packages/cli/src/hooks.ts`):** name which attribution/pin check failed (pin skew, hook absent/not triggered, `updatedInput` stripped, or non-standalone command wrapping) and show the exact supported invocation, without printing session tokens or falling back to `CLAUDE_CODE_SESSION_ID`.
2. **Reproduce live in a T3-delegated Claude Code session (`delegate_task`) and keep Bash authorization with Claude:** capture actual hook invocation and `updatedInput` delivery on a supported `quest` binary for both bare commands and inline env assignments. Keep Bash authorization strictly with Claude (never add `permissionDecision: "allow"` to `claudeRoute()`); fix any verified Quest hook-parsing/injection bug using a non-authorizing mechanism, or if T3's Agent SDK integration drops `updatedInput` whenever `permissionDecision: "allow"` is omitted, file the upstream T3 Code / Agent SDK fix instead of granting permission in Quest.
3. **Verification (`test/hooks.test.ts`, `test/review*.test.ts`):** add hook-shaped fixture tests for bare calls and inline env assignments (`QUEST_USER_ASKED=1`, `QUEST_GATE_STAGE=finish`, `env ...`), confirm `claudeRoute()` never returns `permissionDecision: "allow"`, and test each diagnostic branch.

## Related

- [#1872](https://github.com/kixel-ai/quest/issues/1872) - bundled this delegated session-hook failure with `--accept` after base movement (closed by `/quest/m1/review-accept-base-move.md`)
- [Persist quest review --accept rulings across base movement](/quest/m1/review-accept-base-move.md) - other half of `#1872`
