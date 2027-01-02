# Performance

Don't mask slow or broken code with caches, timeouts, limits, or caps—they are crutches until the underlying code is fast. Leave cold bugfixes simple.

## Vet every speedup, regression, or perf claim

1. **Limiter**: name the profiled bottleneck (never guess from source; state when only forge timings were read).
2. **Apples-to-apples**: match production builds, flags, and cache state, except the variable under test; verify output correctness and error count; rule out lazy/JIT skipping.
3. **Reproducibility**: ≥ 5 alternating A/B trials via `quest gate` reporting median and range (gaps inside noise are inconclusive), or for CI history, compare the recorded runs; report impact as a share of the end-to-end path.
4. **Hillclimb**: freeze a repeatable harness emitting metric + errors + work count; test one grounded hypothesis per commit and revert non-wins in full.

## Hot paths and scale

- **Hardware limits**: once the limiter is known, compute the machine's ceiling (bandwidth, cycles, cores, or frame time) and report how close current and proposed code get.
- **Don't stop early**: never accept the first working result while far from the hardware limit; iterate hard via hillclimb until near it, keeping only measured gains.
