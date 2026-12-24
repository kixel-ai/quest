# [XS] Replace quest wait --decisions with T3's async question MCP tool

## Goal

Once [pingdotgg/t3code#41128](https://github.com/pingdotgg/t3code/discussions/41128) ships a provider-agnostic non-blocking (`message`-mode) question tool on T3 Code's MCP server, switch Quest's coordinator loops to use it directly and remove the `quest wait --decisions` workaround.

## Plan

Temporary workaround decisions settled 2026-12-23:
- ✅ `t3_background_wait({ taskIds, needsUserAction: true })` with `quest wait --decisions` (rejected: dedicated cheap `"decisions"` sub-agent, Codex coordinator, raw `tail -f /dev/null` sentinel).

Once T3 Code ships an async question MCP tool (and any `dismiss`/`cancel` action on `t3_pending_request` for `/quest-afk`):
1. Update `packages/cli/assets/AGENTS.md` (`## Questions`), `packages/cli/assets/skills/run.md`, and `packages/cli/assets/skills/afk.md` to prefer T3's async question tool alongside `request_user_input_async` and drop the `t3_background_wait` / `quest wait --decisions` workaround.
2. Add the T3 MCP question tool name to `packages/cli/src/quest/rules.ts` and `packages/cli/src/quest/hooks.ts` (`PreToolUse` recommendation checks), and verify `packages/cli/src/telemetry/decisions.ts` / `transcript-parse.ts` capture answers from it.
3. Remove `--decisions` from `packages/cli/src/commands/pr.ts`, `waitForDecisions` from `packages/cli/src/pr/wait.ts`, its exemption in `packages/cli/src/quest/rules.ts`, its tests, and its section in `docs/pull-requests.md`.

## Waiting

- pingdotgg/t3code: a provider-agnostic non-blocking (`message`-mode) question tool on T3 Code's MCP server ([pingdotgg/t3code#41128](https://github.com/pingdotgg/t3code/discussions/41128)). Check with `gh api graphql` on discussion #41128 and T3 Code's MCP toolkits (`apps/server/src/mcp/toolkits/`).
