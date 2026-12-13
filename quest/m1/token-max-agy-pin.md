# [S] Verify live Antigravity (agy) spend reconciles in sender records

## Goal

Verify a real native and a real delegated Antigravity (`agy`) session's spend reconciles completely to its PR in the sender's records, bumping the `token-max` pin in `flake.lock` only if the pinned one's records fall short.

## Plan

- `token-max` 0.1.1, already pinned, emits priced `harness: "antigravity"` records keyed by conversation ID, with subagents under `parent` ([kixel-ai/token-max#417](https://github.com/kixel-ai/token-max/issues/417) closed as shipped by [kixel-ai/token-max#294](https://github.com/kixel-ai/token-max/pull/294)); `quest` reads them as `agy`.
- Run one native `agy` session with `quest setup`'s hooks through a PR, and check with `quest query` that the sender attributes it with complete spend; fix where the real records or hook inputs differ from the fixtures in `test/send.test.ts` and `test/hooks.test.ts`.
- Once a live run confirms token-max lists a `quest review`, a `quest advise`, and a `quest agent --harness agy` agy session, delete the sender's pricing of agy sessions from their reported tokens (the reported-token fields and the API list-price table across `packages/cli/src/advise.ts`, `agent.ts`, `review.ts`, and `send.ts`, with the README, `quest advise --help`, and test text that describe it), so token-max is the only source of agy spend; the `quest agent` session counts only while [slim-quest/delete-worktree-and-agent.md](/quest/m1/slim-quest/delete-worktree-and-agent.md) has not deleted `quest agent`; keep it if any required session is missing from token-max, and file the gap on `kixel-ai/token-max`.
- Verification: `just check` and `just test` pass, and the live sessions reconcile.

## Closes

- [#1655](https://github.com/kixel-ai/quest/issues/1655)
