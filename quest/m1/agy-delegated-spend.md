# [M] Attribute T3-delegated Antigravity (agy) sessions to their PRs

## Goal

T3-delegated Antigravity (`agy`) sessions, whose spend `quest usage` now counts from `token-max sessions`, are attributed to their PRs and queued for the sender, so delegated Antigravity sessions (advice quests, triage/import PRs, and Neon fallback writers) written through T3 `delegate_task` report complete spend (no `or more`).

## Plan

Native `agy` conversations already keep their start, note their branch, and queue their record through Quest's `SessionStart` and `Stop` hooks, and `quest start` notes a lone `ANTIGRAVITY_CONVERSATION_ID` session's claim ([#1741](https://github.com/kixel-ai/quest/pull/1741)). T3's Antigravity provider runs `agy` with its own config directory (`~/.t3/userdata/providers/antigravity/<hash>/config/`), which links `mcp_config.json` and `skills` from `~/.gemini/config` but not `hooks.json`, so a T3-delegated session runs none of those hooks and lands under Unattributed.

Remaining step (maintainer decision, [#1741](https://github.com/kixel-ai/quest/pull/1741#issuecomment-7596013209)): first verify T3's `agy` reads `hooks.json` from its provider config directory, then have `quest setup` also install Quest's named hook into each T3 Antigravity provider config directory it finds. Rejected: asking T3 Code to link `hooks.json`, noting branches only from `quest` commands, and leaving the sessions unattributed.

## Related

- [Verify live Antigravity (agy) spend reconciles in quest usage](/quest/m1/token-max-agy-pin.md) - checks native and delegated sessions live
