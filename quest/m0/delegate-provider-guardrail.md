# [S] Guard delegate_task provider routing in PreToolUse hooks

## Goal

Prevent coordinators in Quest repositories from silently inheriting their own provider/model (notably Antigravity) onto delegated workers by denying `delegate_task` calls that omit `target.providerInstanceId` or `target.model` in `quest`'s `PreToolUse` hook.

Non-goals: changing non-Quest repositories' default `delegate_task` inheritance, modifying upstream `pingdotgg/t3code` (external repository), or blocking legitimate `--role advice` / quota-fallback Antigravity workers that specify `providerInstanceId` and `model` explicitly.

## Plan

Decided 2026-12-20 (maintainer, `/quest-plan`): ✅ Enforce explicit `delegate_task` provider/model in `quest` hooks alongside the skill/guide rules (rejected: prose-only). Note: `kixel-ai/code` already encodes `<harness>/<model>` in `claim/agent/<harness>/<model>`, so it cannot silently inherit a coordinator's provider; `pingdotgg/t3code` is an external upstream repo and is out of scope here.

1. **`PreToolUse` `delegate_task` guard (`packages/cli/src/hooks.ts`)**:
   - Inspect T3 `delegate_task` tool calls (verifying exact MCP tool names and whether each harness fires `PreToolUse` on MCP tools across `CLAUDE_HOOKS`, `AGY_HOOKS`, and `CODEX_HOOKS`; register only matchers that actually fire and document verified harness behavior).
   - Inside repositories containing `quest/README.md`, deny the call with a concise fix message when `target.providerInstanceId` or `target.model` is missing and either:
     - `target.environmentId` is set (remote delegation must never silently inherit the coordinator's provider/model onto another host), or
     - the caller is running in an Antigravity session (`ANTIGRAVITY_CONVERSATION_ID` set, preventing local Antigravity coordinators from accidentally spawning Antigravity code workers when omitting `target`).
   - Leave non-Quest repositories untouched so default T3 Code inheritance keeps working outside Quest repos.
   - Add unit tests in `test/hooks.test.ts` covering non-Quest passthrough, Quest-repo remote missing-provider denial, Quest-repo Antigravity missing-provider denial, and explicit `providerInstanceId` + `model` acceptance.
2. Note overlap with open PR `#2295` (`packages/cli/src/hooks.ts`): merge cleanly if it lands first.

## Related

- [Cut quest-import cost via routing, handoff, and batching](/quest/m0/quest-import-routing-and-batching.md) - sibling prose rules requiring explicit `delegate_task` provider/model
