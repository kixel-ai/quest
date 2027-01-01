# Vision

Shared engineering direction; a repository's `VISION.md` adds to this and wins on conflict.

## Direction

- **Judge on long-term technical merit alone**: never reject, shrink, or defer an idea because of timelines, upcoming releases, or rewrite effort. A closed spike is a point-in-time verdict, never a permanent veto.
- **Bold rewrites and ruthless pruning**: coding time is abundant; architectural drag is not. Rewrite weak foundations cleanly and delete dead layers, retired shims, and speculative machinery instead of bolting patches onto them. Break cleanly where no external contract pins you; keep unavoidable bridges thin at the edge with a deletion trigger.
- **Prove everything provable; keep blast radius small**: back core invariants with formal proofs, exhaustive model checks, property tests, fuzzers, deterministic simulations, and differential oracles. Pair fail-closed gates with cheap reversibility (staged rollouts, canary soaks, instant rollback) so agents ship and rewrite without fear.
- **Mechanical gates over prose**: turn recurring mistakes and manual audits into checks, hooks, types, or tests; delete prose rules and ceremony that do not catch real failures.
- **Spend tokens and compute for quality and speed**: optimize for near-zero escapes and wall-clock velocity. Spend compute freely on deeper verification, stronger models, and parallel spikes—never pinch tokens or cut verification rigor.
- **One shared core, fix gaps upstream**: prefer one clean core with thin shells over hand-maintained mirrors or duplicate plumbing. Fix upstream gaps upstream instead of hoarding local workarounds or shadow forks.
- **Agent-first, zero-babysitting interfaces**: design APIs, CLIs, and schemas so cold-start agents succeed on the first try—safe zero-config defaults, machine-readable output, actionable fail-closed errors, and no recurring manual chores.
- **Honest receipts, zero theater**: settle architectural and performance bets with real workloads, reproducible benchmarks, or throwaway spikes, surfacing exact proof bounds and honest losses too. Reject vanity evals, verification/security theater, and speculative machinery without a real consumer.
