# [M] Attribute T3-delegated Antigravity (agy) sessions to their PRs

## Goal

T3-delegated Antigravity (`agy`) sessions, whose spend `quest usage` now counts from `token-max sessions`, are attributed to their PRs and queued for the sender, so `l-neon-writer` and `xl-neon-writer` arm-B PRs written through T3 `delegate_task` report complete spend (no `or more`).

## Plan

Native `agy` conversations already keep their start, note their branch, and queue their record through Quest's `SessionStart` and `Stop` hooks, and `quest start` notes a lone `ANTIGRAVITY_CONVERSATION_ID` session's claim ([#1741](https://github.com/kixel-ai/quest/pull/1741)). T3's Antigravity provider runs `agy` with its own config directory (`~/.t3/userdata/providers/antigravity/<hash>/config/`), which links `mcp_config.json` and `skills` from `~/.gemini/config` but not `hooks.json`, so a T3-delegated session runs none of those hooks and lands under Unattributed.

## Waiting

- Maintainer: How should T3-delegated agy sessions, which run none of Quest's hooks because T3's Antigravity provider config links no `hooks.json`, be attributed to their PRs?
  - Install into T3's provider configs (Recommended) - `quest setup` also installs Quest's named hook into each T3 Antigravity provider config it finds, after verifying T3's `agy` reads hooks from that directory; fixes it from our side now
  - Ask T3 Code to link `hooks.json` - cleanest long term, like `mcp_config.json` and `skills`, but T3 Code is outside our orgs, so posting needs approval
  - Note branches from `quest` commands - `quest records route --harness agy` and later `quest` commands note the branch via `ANTIGRAVITY_CONVERSATION_ID`; needs no hooks, but quest knows no transcript path to keep the start by and sees branch changes only when a `quest` command runs
  - Leave them unattributed - spend counts, but per-PR arm-B cost stays a lower bound

## Related

- [Verify live Antigravity (agy) spend reconciles in quest usage](/quest/m1/token-max-agy-pin.md) - checks native and delegated sessions live
