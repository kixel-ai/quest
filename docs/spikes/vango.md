# Vango for local Rust tests

On this tiny library, MIR finished cold 85 ms ahead of native Vango and 270 ms ahead of nextest by median wall time. After editing one test, the Vango ranges overlapped. Measure your own crate before opting in. The optional check adds time if you always run both tiers.

| Runner | Target | Wall (s) | User + system (s) | Peak RSS (MiB) |
| --- | --- | --- | --- | --- |
| Vango MIR | Cold | 0.350 (0.34–0.37) | 0.335 (0.33–0.35) | 85.66 (85.61–85.75) |
| Vango native | Cold | 0.435 (0.42–0.54) | 0.460 (0.44–0.51) | 135.45 (135.38–135.80) |
| Nextest | Cold | 0.620 (0.61–0.71) | 0.660 (0.65–0.69) | 112.09 (112.06–112.20) |
| Vango MIR | Edit | 0.240 (0.24–0.27) | 0.230 (0.23–0.26) | 87.50 (87.44–87.61) |
| Vango native | Edit | 0.220 (0.21–0.30) | 0.220 (0.21–0.22) | 98.58 (98.53–98.62) |
| Nextest | Edit | 0.420 (0.41–0.57) | 0.470 (0.45–0.54) | 112.08 (112.02–112.22) |

[Run the fixture](vango.py) with `quest gate python3 docs/spikes/vango.py` on macOS with Cargo, rustc nightly 2026-11-12 (3ef0c22cd), [Vango](https://github.com/kixel-ai/rust2/commit/35c0f46d70a253cea0368f85b1db7f063bd01782) (flake output `vango`, including the VM wrapper) and cargo-nextest 0.9.151 on PATH.

Apple M5 Pro, six trials in all runner orders, median (range) from macOS `/usr/bin/time -lp` around each whole command. RSS is the reported high-water mark, not summed concurrent memory. Each pair starts with a fresh directory and reuses it after changing one assertion. Tools and OS caches stay warm. Both Vango paths disable the daemon cache and skip Clippy. No limiter was profiled. These numbers cover local feedback only and say nothing about full CI time.

All 36 timed runs passed both selected tests. Untimed controls caught the wrong answer on every runner. MIR reported a panic for the assertion and refused the thread spawn with a source span before running it. Both native runners passed the threaded test. A missing filter returned success with `tier=mir pass tests=0`, so check the count.
