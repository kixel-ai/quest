# [S] Fix intermittent Claude session-hook attribution failures in delegated T3 sessions

## Goal

Reproduce and fix intermittent `"quest's hook did not name this Claude Code session"` failures on standalone `quest review` and `quest implementer` calls (both bare and with inline env assignments) in T3-delegated Claude Code sessions, and surface specific fail-closed diagnostics without leaking session tokens or falling back to a parent session ID.

Non-goals: falling back to `CLAUDE_CODE_SESSION_ID` when hook attribution fails, weakening interactive Claude Code permission prompts, or handling `--accept` after base movement (tracked separately in `/quest/m1/review-accept-base-move.md`).

## Plan

Verified in code (`packages/cli/src/hooks.ts:700-725`, `packages/cli/src/rules.ts:209-223`, `packages/core/src/core/wrappers.ts:49-115`, `packages/cli/src/implementer.ts:50-58`):
- `standaloneCommand()` and `unwrap()` already parse bare `quest review ...` and inline env assignments (`QUEST_USER_ASKED=1 quest review ...`, `QUEST_GATE_STAGE=finish ...`, `env QUEST_USER_ASKED=1 ...`), and PR `#1860` (`da927e0fb7`) only diagnosed stale dev-shell pins (`#1783`).
- Intermittent failures on identical bare commands that succeed on retry point to Agent SDK / T3 Claude hook execution or `updatedInput` handling—notably `claudeRoute()` (`hooks.ts:719-724`) returns `updatedInput` without `permissionDecision: "allow"` (unlike `codexRoute()`). Meanwhile `invokingSession()` (`implementer.ts:50-58`) emits one generic error that hides which check failed.

Implementation:
1. **Reproduce live in a T3-delegated Claude Code session (`delegate_task`):** capture actual hook invocation and `updatedInput` delivery on a supported `quest` binary (separating pin skew from hook-not-invoked vs dropped `updatedInput`) for both bare commands and inline env assignments.
2. **Fix attribution without regressing interactive permissions:** fix the verified root cause in `packages/cli/src/hooks.ts` (if `permissionDecision: "allow"` is required for Agent SDK to apply `updatedInput`, confirm it scopes strictly to the exact matched `quest` command and does not bypass interactive permission rules for arbitrary shell calls).
3. **Specific fail-closed diagnostics (`packages/cli/src/implementer.ts`):** name which attribution/pin check failed (pin skew, hook absent/not triggered, `updatedInput` stripped, or non-standalone command wrapping) and show the exact supported invocation, without printing session tokens or falling back to parent session identity.
4. **Verification (`test/hooks.test.ts`, `test/review*.test.ts`):** add hook-shaped fixture tests for bare calls and inline env assignments (`QUEST_USER_ASKED=1`, `QUEST_GATE_STAGE=finish`, `env ...`) plus each diagnostic branch.

## Related

- [#1872](https://github.com/kixel-ai/quest/issues/1872) - bundled this delegated session-hook failure with `--accept` after base movement (closed by `/quest/m1/review-accept-base-move.md`)
- [Persist quest review --accept rulings across base movement](/quest/m1/review-accept-base-move.md) - other half of `#1872`
