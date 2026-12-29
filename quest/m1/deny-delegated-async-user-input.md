# [S] Deny delegated Codex async user-input calls in PreToolUse hook

## Goal

Prevent non-interactive delegated Codex workers from calling `request_user_input` or `request_user_input_async` in `quest hook --harness codex`, stopping finished delegated worker threads from accumulating orphaned pending runtime requests that keep them permanently unsettled.

Non-goals: blocking interactive top-level sessions from asking the user questions, or modifying harness binaries.

## Plan

Decided 2026-12-29 (maintainer, transcript audit): ✅ enforce the non-interactive prompt ban mechanically in `quest hook` instead of relying on brief prose alone. Across 4 days of fleet transcripts, Codex workers called `request_user_input_async` 157 times despite being briefed that they cannot prompt, leaving 45 completed delegated threads stuck unsettled with stale `pending` runtime requests.

- Add a Codex `PreToolUse` guard in `packages/cli/src/quest/hooks/dispatch.ts` (via a helper in `packages/cli/src/quest/hooks/codex.ts`, where `CODEX_HOOKS` already matches `request_user_input|request_user_input_async`) instead of checking `attended(env)` (which only reads `CLAUDE_CODE_ENTRYPOINT` and is always false on Codex) or changing `broken(call, cwd, reached)`.
- Scope the guard to Codex question tools inside a Quest checkout (`questRoot(value.cwd) !== null`). Check actual parent and native child `PreToolUse` events for both routing and questions. If they share a session ID, use the child’s `agent_id` for both `codexRoute` writes and `readRouting` lookups. Never store child routing under the interactive parent’s ID.
- Deny either question tool when the caller has a saved routing record from `quest records route` or a verified native child `agent_id`. A role alone does not identify a delegate. Audit the 45 stuck threads for these signals before implementation and report any missing coverage. Keep the existing `broken(...)` recommendation check for interactive sessions.
- In `permissionDecisionReason`, direct workers to hand the question back to the caller or checkpoint a held PR with `quest pr hold --checkpoint`. Saved routing persists when someone takes over a delegated thread, so tell the worker to list numbered choices in its reply if a person is present.
- Test both question tools in `packages/cli/test/hooks-session.test.ts`. Cover each delegation signal separately, a person-started parent asking after its child recorded routing, role-only interactive sessions, and calls outside Quest checkouts with either signal.

## Related

- [T3 async questions upstream](/quest/m1/t3-async-questions-upstream.md) - tracks interactive async question plumbing
