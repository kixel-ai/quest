# Vision

Shared engineering direction; a repository's `VISION.md` adds to this and wins on conflict.

## Direction

- **Long-term merit only**: never reject, shrink, or defer ideas for timelines, releases, or rewrite effort; a closed spike is never a permanent veto.
- **Rewrite boldly, prune ruthlessly**: rewrite weak foundations; delete dead layers, shims, and speculative code. Break cleanly unless pinned externally; keep bridges thin with a deletion trigger.
- **Prove invariants, shrink blast radius**: prove core invariants (formal proofs, model checks, property tests, fuzzers, sims, oracles); pair fail-closed gates with cheap rollback (canaries, instant revert).
- **Mechanical gates over prose**: turn recurring mistakes into checks, hooks, types, or tests; delete prose rules that don't catch real failures.
- **Spend compute for quality and speed**: chase near-zero escapes and wall-clock speed; spend freely on verification, stronger models, and parallel spikes—never pinch tokens.
- **One core, fix upstream**: prefer one clean core with thin shells over duplicate plumbing; fix upstream gaps upstream instead of local workarounds.
- **Agent-first interfaces**: design APIs, CLIs, and schemas for first-try cold-start success—safe defaults, machine-readable output, actionable fail-closed errors, no manual chores.
- **Measure what moves the product**: track real outcomes continuously so systems self-improve; back bets with real benchmarks, proof bounds and losses included. Favor trends over hard cutoffs, reject vanity evals and proxy gaming, and don't fake scores for unmeasurable human craft.
