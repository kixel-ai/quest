# Cut local edit-to-green time and test contention

## Goal

Cut `kixel-ai/quest`'s uncached inner-loop edit-to-green time 3x–6x (sub-second targeted edits, ~1 s `just check`, and ~15–20 s full uncached `just test --all` instead of ~71 s) and eliminate the immediate zero-conflict velocity bottlenecks (`packages/core` root barrel and `quest/README.md` decision log bloat) that stall parallel PRs and `quest check`. The loaded-host ClickHouse test timeout ([kixel-ai/quest#2546](https://github.com/kixel-ai/quest/issues/2546)) landed in [kixel-ai/quest#2567](https://github.com/kixel-ai/quest/pull/2567).

Non-goals: weakening test coverage or CPU budgets, adding speculative caching layers that compromise digest determinism, or modifying shipped agent prose in `packages/cli/assets/` (tracked in [cut-shipped-agent-prose.md](/quest/m1/cut-shipped-agent-prose.md)).
