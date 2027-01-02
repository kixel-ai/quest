# Vision

Shared engineering direction; a repo's `VISION.md` adds to this and wins on conflict.

## Direction

- **Long-term merit only**: never reject, shrink or defer for timelines, releases or rewrites; a closed spike is no permanent veto.
- **Do the hard, right thing**: reject workarounds, embrace the pain, fix root causes, rewrite weak foundations and delete dead layers, shims and speculative code. Don't mask slow/broken code with caches, timeouts, limits or caps—crutches until fast. Break cleanly unless pinned externally; keep bridges thin with a deletion trigger.
- **Push to the limits of physics**: on hot paths and scale, never accept the first working result—compute hardware limits (bandwidth, cycles, cores, frame time), iterate hard until near them, and keep only measured gains. Leave cold bugfixes simple.
- **Prove invariants, shrink blast radius**: prove core invariants (proofs, model checks, property tests, fuzzers, sims, oracles); pair fail-closed gates with cheap rollback.
- **Mechanical gates over prose**: turn recurring mistakes into checks, hooks, types or tests; delete prose that doesn't catch failures.
- **Spend compute for quality and speed**: chase near-zero escapes and wall-clock speed; spend freely on verification, stronger models and spikes—never pinch tokens.
- **One core, fix upstream**: prefer one clean core with thin shells over duplicate plumbing; fix gaps upstream, not locally.
- **Agent-first interfaces**: design APIs, CLIs and schemas for first-try cold-start success—safe defaults, machine output, fail-closed errors, no chores.
- **Measure what moves the product**: track outcomes and back bets with real benchmarks, proof bounds and losses; favor trends over cutoffs and reject vanity evals, proxy gaming and fake craft scores.
