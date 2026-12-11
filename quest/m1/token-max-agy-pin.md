# [S] Verify live Antigravity (agy) spend reconciles in quest usage

## Goal

Verify a real native and a real delegated Antigravity (`agy`) session's spend reconciles completely (no `or more`) to its PR in `quest usage` and in the sender's records, bumping the `token-max` pin in `flake.lock` only if the pinned one's records fall short.

## Plan

- `token-max` 0.1.1, already pinned, emits priced `harness: "antigravity"` records keyed by conversation ID, with subagents under `parent` ([kixel-ai/token-max#417](https://github.com/kixel-ai/token-max/issues/417) closed as shipped by [kixel-ai/token-max#294](https://github.com/kixel-ai/token-max/pull/294)); `quest` reads them as `agy`.
- Run one native `agy` session with `quest setup`'s hooks through a PR, and check `quest usage --pr` and the sender's upload attribute it with complete spend; fix where the real records or hook inputs differ from the fixtures in `test/send.test.ts` and `test/hooks.test.ts`.
- Once a live run confirms token-max lists a `quest review`, a `quest advise`, and a `quest agent --harness agy` agy session, delete the sender's and `quest usage`'s pricing of agy sessions from their reported tokens (the reported-token fields and the API list-price table across `packages/cli/src/advise.ts`, `agent.ts`, `review.ts`, `send.ts`, and `usage.ts`, with the README, `quest advise --help`, and test text that describe it), so token-max is the only source of agy spend; the `quest agent` session counts only while [slim-quest/delete-worktree-and-agent.md](/quest/m1/slim-quest/delete-worktree-and-agent.md) has not deleted `quest agent`; keep it if any required session is missing from token-max, and file the gap on `kixel-ai/token-max`. The deletion also drops spend from saved sessions token-max lists none of (`keptSessions` advise and tiebreak turns, which `quest usage` includes, and `savedAgySessions` agent runs), so keep the pricing until token-max lists every saved agy session in `quest usage`'s window, or the maintainer accepts that spend as lost. Decided 2026-12-11 (maintainer, `/quest-run`).
- Verification: `just check` and `just test` pass, and the live sessions reconcile.

## Required

- [Attribute T3-delegated Antigravity (agy) sessions to their PRs](/quest/m1/agy-delegated-spend.md) - makes a delegated session's spend reachable on its PR

## Closes

- [#1655](https://github.com/kixel-ai/quest/issues/1655)
