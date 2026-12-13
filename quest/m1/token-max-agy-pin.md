# [S] Verify live Antigravity (agy) spend reconciles in quest usage

## Goal

Verify a real delegated (T3 Code) Antigravity (`agy`) session's spend reconciles completely (no `or more`) to its PR in `quest usage` and in the sender's records, then delete quest's own pricing of agy sessions so token-max is the only source of agy spend.

## Plan

- Done in [kixel-ai/quest#1977](https://github.com/kixel-ai/quest/pull/1977): the pinned `token-max` 0.1.2 lists native `quest agent --harness agy`, `quest advise`, and `quest review` agy sessions complete, and a native `quest agent --harness agy` session on a PR branch (`a92a2494-d4fe-4e5c-8f19-d3b47cf679cc`, $0.040356) reconciled to the cent in `token-max sessions` and `quest usage --pr 1977`, so no pin bump is needed.
- Check that session's sender record in `v_priced_sessions` (complete, on PR 1977, $0.040356) once this host's sender flushes again; it is queued behind the outside wait below.
- Run one T3-delegated agy session through a PR on a host whose installed `quest` includes [kixel-ai/quest#1878](https://github.com/kixel-ai/quest/pull/1878) and has rerun `quest setup` (so the T3 Antigravity profile's `config/hooks.json` exists), and check `quest usage --pr` and `v_priced_sessions` attribute it with complete spend; fix where the real records or hook inputs differ from the fixtures in `test/send.test.ts` and `test/hooks.test.ts`.
- Zero-token incomplete agy records: `v_priced_sessions` held 113 agy `advising` records in two days (86 on fedora, 21 on mini, 6 on this host) with zero tokens and `cost_complete` false, all sessions token-max lists none of. The six on this host have a `transcript.jsonl` holding only the user's input while the conversation database holds a generation, so check whether those runs spent anything (a usage-limited or aborted turn) and either record them complete at zero or file the missing spend on `kixel-ai/token-max`.
- Then delete the sender's and `quest usage`'s pricing of agy sessions from their reported tokens (the reported-token fields and the API list-price table across `packages/cli/src/advise.ts`, `agent.ts`, `review.ts`, `send.ts`, and `usage.ts`, with the README, `quest advise --help`, and test text that describe it), so token-max is the only source of agy spend; the `quest agent` session counts only while [slim-quest/delete-worktree-and-agent.md](/quest/m1/slim-quest/delete-worktree-and-agent.md) has not deleted `quest agent`; keep it if any required session is missing from token-max, and file the gap on `kixel-ai/token-max`. The deletion also drops spend from saved sessions token-max lists none of (`keptSessions` advise and tiebreak turns, which `quest usage` includes, and `savedAgySessions` agent runs), so keep the pricing until token-max lists every saved agy session in `quest usage`'s window, or the maintainer accepts that spend as lost. Decided 2026-12-11 (maintainer, `/quest-run`).
- `quest usage --since` over a window holding the Claude transcript [kixel-ai/token-max#456](https://github.com/kixel-ai/token-max/issues/456) describes fails outright; use a window after it or wait for that fix.
- Verification: `just check` and `just test` pass, and the live sessions reconcile.

## Waiting

- Maintainer (action): update the installed `quest` on a host that runs T3-delegated agy sessions to one including [kixel-ai/quest#1878](https://github.com/kixel-ai/quest/pull/1878) (this host's is `ddcf38a`, which predates it) and rerun `quest setup`; verify `~/.t3/userdata/providers/antigravity/*/config/hooks.json` names `quest hook --agy`.
- kixel-ai/token-max: [kixel-ai/token-max#456](https://github.com/kixel-ai/token-max/issues/456) makes `token-max sessions` exit 2 on one Claude transcript, so this host's sender has queued every repository's session records since 2026-12-12 and `quest usage --since` fails over that day; check `~/.local/state/quest/records/failure` is gone after a token-max release with the fix and a pin bump.

## Closes

- [#1655](https://github.com/kixel-ai/quest/issues/1655)
