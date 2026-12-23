# [M] Retire Quest's Antigravity pricing after isolated-turn verification

## Goal

Remove Quest's reported-token Antigravity fallback once live isolated native and T3 turns are proven to export through token-max and deduplicate in `v_priced_sessions`.

## Plan

- Exercise native and T3 advice, tiebreak, and review turns on macOS with isolated `agySandbox` homes.
- Verify each isolated turn, including failed turns, is exported by token-max after cleanup and that the sender counts a conversation once when both the captured home and the normal source contain it.
- Investigate zero-token incomplete records separately and keep unknown spend incomplete unless zero is verified.
- Once that coverage is proven, remove Quest's reported-token pricing and rates from advise, review, and sender, updating help, `docs/`, and tests.

## Waiting

- Maintainer (action): run the live macOS native and T3 isolated-turn soak, then verify the resulting advice, tiebreak, and review records in `v_priced_sessions`, including one conversation present in both capture sources.

## Related

- [Own the model price catalog in Quest](/quest/m1/price-catalog.md) - moves the main price catalog into Quest; this quest removes the separate `RATES` fallback in `advise.ts`
