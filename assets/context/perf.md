# Performance

Vet every reported speedup, regression, or perf choice against this checklist:

1. **Why not double?** Name the profiled limiter, never a source guess. For a CI or cost regression read only from forge history (timings and cache metrics without profiles), state that no limiter was profiled instead of naming one.
2. **Was it tuned?** Match production builds, flags, and cache state on both sides except the variable under test (such as cold vs warm cache when measuring caching).
3. **Did it break limits?** Sanity-check against Amdahl's law, core count, and disk or network bandwidth.
4. **Did it error?** Print error counts and verify output correctness.
5. **Does it reproduce?** For controlled benchmarks, run at least 5 alternating A/B trials through `quest gate` and report median and range (gaps inside noise are inconclusive). For CI and cost audits reading recorded forge history, compare historical runs instead of rerunning and mark insufficient samples or noisy spreads inconclusive.
6. **Does it matter?** Report microbenchmark impact as a share of the end-to-end path.
7. **Did it even happen?** Confirm lazy work, promises, or JIT dead-code elimination did not skip the timed region.

Apply performance mantras in cheapest-first order and stop once an earlier one meets the target: don't do it, don't do it again, do it less, do it later, do it when nobody is looking, do it concurrently, do it cheaper.

For sustained optimization, run a hillclimb loop: freeze a repeatable harness emitting the metric, error count, and work count; test one grounded hypothesis per iteration; keep only wins past noise with regression tests green (one commit per accepted win), reverting everything else in full.
