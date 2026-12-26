# Performance

Vet every speedup, regression, or perf claim:

1. **Limiter**: name the profiled bottleneck (never guess from source; state when only forge timings were read).
2. **Apples-to-apples**: match production builds, flags, and cache state, except the variable under test; verify output correctness and error count; rule out lazy/JIT skipping.
3. **Reproducibility**: ≥ 5 alternating A/B trials via `quest gate` reporting median and range (gaps inside noise are inconclusive), or for CI history, compare the recorded runs; report impact as a share of the end-to-end path.
4. **Hillclimb**: freeze a repeatable harness emitting metric + errors + work count; test one grounded hypothesis per commit and revert non-wins in full.
