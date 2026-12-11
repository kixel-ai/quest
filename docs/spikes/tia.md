# Coverage-indexed Test Impact Analysis spike

Can a per-test coverage index cut `moq-dev/moq`'s test CPU by more than 80% while keeping more than 99% defect recall, the bar for rolling out coverage-indexed Test Impact Analysis in `quest test`?
Measured 2026-12-10 to 2026-12-11 for the `tia` epic's spike.

**Decision (maintainer, 2026-12-11):** [drop](https://github.com/kixel-ai/quest/pull/1806#issuecomment-7630163292) the TIA rollout and the `tia` epic. Sound selection saved 0.9% of test CPU over 236 PRs against the >80% bar, though recall held at 306 of 306 mutants (rejected: a local-only rollout, which saves the same ~1% for ~3,400 CPU-s of indexing per base; a re-spike with a symbol-reference index, which needs compiler-level tooling to beat the unsound 80.6% ceiling while staying sound).

**Result:** it can't. Recall holds: 0 misses in 306 mutation defects. Savings do not: sound selection saves **0.9%** of test CPU over 236 historical PRs, against moq's existing affected-crate selection. Even this prototype with no fallback at all, unsound because it ignores every change coverage cannot see, saves only 80.6%, at the bar's edge.

## Setup

- **Base:** `moq-dev/moq` at [`a23ea8cc17`](https://github.com/moq-dev/moq/commit/a23ea8cc17f4d3dc7b9ad5fe08c237c139824321) (2026-12-03 07:23 UTC), Rust 1.98.1, macOS arm64 (10 cores, shared with other agents). It has 12,550 tests in 60 nextest binaries across 32 default-member crates. Every run went through `quest gate`.
- **Baseline:** moq's own selector, `sh/rs/select.sh` at each PR's commit: the crates a diff touches plus their dependents (whole workspace for `Cargo.lock`, `Cargo.toml`, toolchain, and nextest config), running every test in them. TIA is measured against that, not against the full suite.
- **Cost model:** test CPU of each test process (user + system, including processes it spawns), measured once at base with a plain debug build, one test per process as nextest runs them (`-j 4`, `KIO_DENY_HOST_TIMERS=1`, `TOKIO_WORKER_THREADS=2`, as `just rs test` sets). The whole suite costs 543 CPU-s of test processes (389 s wall at `-j 4`). A PR's cost is the sum over the tests it selects, plus an estimate for tests it adds (5,568 `#[test]` attributes over the window, at the mean per-test cost). TIA saves no compile time: `cargo check` and test binaries still build for every affected crate. Wall time was not replayed, only CPU.
- **Index:** every workspace crate built with `-C instrument-coverage` (a `RUSTC_WORKSPACE_WRAPPER`, so dependencies stay uninstrumented). A cargo target runner gave each test process and everything it spawns (the `moq`, `moq-relay`, and other binaries integration tests launch) its own `LLVM_PROFILE_FILE` directory, merged into one sparse profile per test. `llvm-cov export` maps each instrumented function to its source extent. The index maps `file -> [line_start, line_end, [test ids]]` at function granularity, tied to `base_sha`.
- **Scope:** Rust only, default features (as `cargo nextest run` without `--features`). moq's JS packages and the optional Bun coverage of `kixel-ai/quest` were left out: the Rust result alone decides the bar, and the same definitions-not-bodies edit pattern would hit a TS index the same way.
- **One known failure:** `moq-rtmp receive::tests::receive_follows_the_limit_after_the_stream_is_open` fails at base on macOS (`left: 294080, right: 32768`) and is excluded from both sides ([moq-dev/moq#10526](https://github.com/moq-dev/moq/issues/10526), since fixed by [moq-dev/moq#10720](https://github.com/moq-dev/moq/pull/10720)).

Scripts (not kept in the tree): [`runner.py`](https://github.com/kixel-ai/quest/blob/db50b09af02578fe5f406a43dfe3551f30c4b1f1/docs/spikes/tia/runner.py) and [`cov-rustc.sh`](https://github.com/kixel-ai/quest/blob/db50b09af02578fe5f406a43dfe3551f30c4b1f1/docs/spikes/tia/cov-rustc.sh) collect coverage; [`funcmap.py`](https://github.com/kixel-ai/quest/blob/db50b09af02578fe5f406a43dfe3551f30c4b1f1/docs/spikes/tia/funcmap.py) and [`index.py`](https://github.com/kixel-ai/quest/blob/db50b09af02578fe5f406a43dfe3551f30c4b1f1/docs/spikes/tia/index.py) build the index; [`tia.py`](https://github.com/kixel-ai/quest/blob/db50b09af02578fe5f406a43dfe3551f30c4b1f1/docs/spikes/tia/tia.py) looks it up; [`replay.py`](https://github.com/kixel-ai/quest/blob/db50b09af02578fe5f406a43dfe3551f30c4b1f1/docs/spikes/tia/replay.py) replays PRs; [`mutate.py`](https://github.com/kixel-ai/quest/blob/db50b09af02578fe5f406a43dfe3551f30c4b1f1/docs/spikes/tia/mutate.py), [`shards.sh`](https://github.com/kixel-ai/quest/blob/db50b09af02578fe5f406a43dfe3551f30c4b1f1/docs/spikes/tia/shards.sh), and [`rest.py`](https://github.com/kixel-ai/quest/blob/db50b09af02578fe5f406a43dfe3551f30c4b1f1/docs/spikes/tia/rest.py) run the mutants; [`analyze.py`](https://github.com/kixel-ai/quest/blob/db50b09af02578fe5f406a43dfe3551f30c4b1f1/docs/spikes/tia/analyze.py) prints every number below.

## Index cost

| Step | CPU-s | Notes |
| --- | --- | --- |
| Instrumented build | ~765 | workspace crates recompiled with instrumentation, dependencies from mbx (570 hits) |
| Instrumented test run | 2,185 | 4.0x the 543 CPU-s of plain test processes, including the runner and merging each test's raw profiles (2-3 MB per process) into a sparse profile |
| Function map (`llvm-cov export`, 64 binaries) | 249 | 163,532 function instantiations |
| Index assembly (`llvm-profdata show --covered` per test) | ~190 | 127,003 functions executed by at least one test |
| **Total** | **~3,400** | about 6x one plain run of the whole suite |

- **Size:** the function-extent index is 59 MB of JSON, **1.24 MB** with zstd -19. A region-level (line-range) index is 477 MB raw, 2.9 MB zstd. Per-test sparse profiles total 2.6 GB and are not needed once the index exists.
- **Storage:** either fits a nightly CI artifact or a `packages/cache` blob. No dedicated endpoint is needed at this size.
- **Blind spots:** 850 executed functions have no coverage mapping (`static`/`thread_local!` initializer closures), and `const` items and other compile-time evaluation have no coverage at all.

## CPU savings: 236 PRs

All 407 first-parent commits (squash-merged PRs) from base to 2026-12-10 06:18 UTC, seven days. 236 select at least one Rust test under `select.sh`; their baseline costs 71,133 CPU-s (55% of rerunning the full suite for each).

| Selector | Test CPU-s | Savings vs `select.sh` | PRs with no saving |
| --- | --- | --- | --- |
| **Sound:** index, plus fallback to `select.sh`'s crates for anything the index cannot see | 70,479 | **0.9%** | 224 / 236 |
| File-level (unsound): a non-function line selects every test of its file's functions | 57,658 | 18.9% | 147 / 236 |
| Ideal (unsound): only tests of indexed functions the diff touches, no fallback | 13,798 | 80.6% (median 86.8%) | 0 / 236 |
| Stale coordinates: diff `base_sha..HEAD` with no line mapping | 128,304 | **-80.4%** | 236 / 236 |

- **Line coordinates:** the sound and ideal rows map each PR's own diff (`M^..M`) back to base lines through `base..M^`. A line the drift since base changed maps to the base lines that drift replaced. The spike's prescribed `base_sha..HEAD` diff is the last row. A PR merged 9 hours after base changes `Cargo.toml`, and every later PR's diff then selects the whole workspace (229 of 236), costing more than the baseline. Even before that, the drift pulls in 11,747 of 12,550 tests. The mapping is required, not optional.
- **Staleness:** with mapping, the sound selector saves 0.0-3.3% on each of days 1-7, so staleness is not what limits it.
- **Fallback:** 217 of the 236 PRs change a Rust line outside every indexed function, 84 add a Rust file, and 43 change a workspace-wide trigger (mostly `Cargo.lock`). The lines outside functions, by the share of PRs with at least one:

| Line kind | PRs |
| --- | --- |
| Blank, comment, or closing brace next to an insertion (a new item between existing ones) | 195 |
| Struct field, enum variant, or other item body | 173 |
| Attribute (`#[derive]`, `#[cfg]`, `#[test]`) | 125 |
| `use` | 100 |
| Type, `impl`, or trait header | 89 |
| `const` / `static` | 63 |
| `mod` | 63 |
| A function with no coverage record (another platform's `cfg`, benches) | 47 |

Only 12 PRs fall back for insertion neighbours alone, so treating new items as inert would barely help. moq's PRs are feature-sized (77 `fix`, 65 `feat`, 25 `test` of the 236). Almost every one touches a type, constant, import, or module declaration, and those changes reach every function that uses them, which coverage cannot say.

## Defect recall: 770 mutants

[cargo-mutants](https://mutants.rs) 27.1.0 listed 83,183 mutants; 78,365 are in crates with tests. A fixed-seed shuffle of those was processed in order, so the 770 measured are a uniform sample:

1. Apply the mutant; build the mutated crate and the crates owning its selected tests; run the selected tests, fail-fast.
2. If they all pass, run the rest of `select.sh`'s affected suite for the mutant's crate. A failure there is a miss. These runs are batched 12 mutants at a time in distinct files, and a failing batch is bisected until each failure is pinned to one mutant, confirmed to pass at base, and reproduced.

| Outcome | Mutants |
| --- | --- |
| Caught by the selected tests | 304 |
| Caught only by the rest of the affected suite | 2 (both `const` items outside every indexed function, where the sound selector's crate fallback runs those tests) |
| Survived the whole affected suite | 210 (not defects) |
| Unviable: the mutated crate fails to compile | 247 |
| Compiles alone but breaks a dependent's compile | 7 (caught by the build, which TIA still runs) |
| **Total** | **770** (shuffle positions 0-769) |

- **Recall (sound selector):** 306 of 306 defects caught (100%); one-sided 95% Clopper-Pearson upper bound on the miss rate **0.97%**.
- **Recall (ideal, no fallback):** 304 of 306 (99.35%), upper bound 2.04%. Both misses are constants: `rs/kuic/src/config/transport/mod.rs:19` (`const MAX_STREAM_BANDWIDTH: u32 = 12500 * 1000` with `+` for `*`) and `rs/moq-net/src/model/origin.rs:6288` (a field dropped from `const SNAPSHOT: Self`). Constants are evaluated at compile time and leave no coverage, so only the crate fallback catches such a change.
- **Population:** 88.6% of mutants sit in functions at least one test executes, 3.2% in functions none does, and 8.2% outside every instrumented function (another platform's `cfg`, `const` initializers).
- **Bias:** cargo-mutants mutates function bodies and constant expressions, not types, fields, or imports. That is the change class the sound selector already falls back on, so mutants measure the index's soundness, not the fallback's cost.
- **Coverage of the bar:** 306 defects clear the 300-defect bar, and zero misses put the 95% bound under 1%. Mutation runs took about 9 hours of gated wall time; selection-survivors cost most, since each needs the rest of its affected suite.

No real historical test failures were available: moq runs no CI on pull requests, and its land-gate failures are not kept on the forge, so the defect set is mutants only.

## Failure modes

- **Compile-time effects:** `const` items, `static` initializers, `#[derive]`, proc-macros (`kio-macros`), and build scripts change behaviour without any runtime coverage. They need the crate fallback.
- **Non-function edits:** type layouts, fields, variants, trait headers, and imports change every function using them. Function coverage cannot attribute them, which forces the fallback on 92% of PRs.
- **Drift:** without line mapping, every PR inherits all changes since the index's base, including `Cargo.lock`.
- **Executed-but-unmapped code:** 850 initializer closures run without a source mapping. A change inside them falls back like any non-function line.
- **Nondeterministic coverage:** no mutant was caught only by unselected tests because of timing-dependent coverage, and no rest-phase failure was a flake. The sample bounds that rate, together with every other miss cause, at the upper bound above.

## Why it misses the bar

`select.sh` already removes 45% of the full suite's CPU by crate. What remains is the code a PR actually touches, and moq's PRs touch definitions, not only function bodies. A sound coverage index can only refine edits inside function bodies, and 92% of PRs also edit something outside one. The unsound ideal, which skips every such edit, still only reaches 80.6%. Getting further would need a symbol-reference index (which functions name a changed type, field, or constant), which is a compiler-level analysis rather than coverage. It could drop some of this prototype's false matches, such as insertion neighbours, but it would have to beat the prototype's unsound 80.6% while staying sound.
