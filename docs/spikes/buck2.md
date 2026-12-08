# Buck2 spike: reindeer, Nix dev shell, and `.rmeta` early cutoff

Does Buck2's action-level `.rmeta` early cutoff justify its maintenance and contributor cost against `quest run` (per-crate cached `cargo nextest`) plus mbx?
Measured 2026-12-05 for the `quest test` epic's Buck2 spike.

**Decision (maintainer, 2026-12-05):** [drop](https://github.com/kixel-ai/quest/pull/1416#issuecomment-7439893947) Buck2 for `quest test` and keep `quest test` plus mbx, with no Buck2 pilot and no mbx `.rmeta` cutoff work.

## Setup

- **Slice:** `moq-dev/moq` at `2a6256fba7`, trimmed to 10 crates: `kio` (the shared base), `kio-macros` (proc-macro), `moq-net`, `moq-json`, `moq-loc`, `moq-msf`, `moq-stats`, `kongest`, `test-env`, `bench-harness`. It has real features, a proc-macro, 148 third-party crates (20 with build scripts, one compiling C), 17 test binaries, and 2 examples. `workspace-hack` (cargo hakari) is dropped on both sides because it lists the whole workspace's dependency graph.
- **Cargo side:** `quest run --all --tier gate` with a `cargo = true` task running `cargo nextest run -p <crate>`. mbx starts from an empty cache with no remote, and the quest task cache starts empty.
- **Buck2 side:** buck2 2026-11-15 and reindeer 2026.10.05 from nixpkgs. rustc and cc come from moq's Nix dev shell on `PATH` (Rust 1.98.1, GCC 16). The prelude's `system_rust_toolchain` uses `-Cdebuginfo=line-tables-only` to match moq's dev profile.
- **Measurement:** each series runs inside one `quest gate`, so the buck2 daemon lives for the whole series and the gate's cgroup counts its CPU. Wall time is from the clock and CPU from the cgroup's `cpu.stat`. buck2 gets `-j 26`, matching mbx's `reserve_cpus = 6` on this 32-CPU host. Other agents shared the host, so expect about ±30% wall-time noise.
- **Scenario edits:** "Private edit (nested)" changes one line in the `Drop` impl nested in kio's generic `Polling::run`. "Private edit (plain)" changes one line in the private non-generic `Polling::hold`. "Public edit" appends one `pub fn` to `kio/src/lib.rs`. Each edit is reverted before the next.
- **Native code:** no slice crate links a Nix-provided system library. The only C path exercised is alloca's `cc` build compiled by the dev shell's GCC. moq-video's pkg-config `libvpx` was not prototyped within the time box.
- **Parity:** trybuild's UI test is excluded on both sides, since it runs Cargo itself. Buck2 targets carry one feature set per crate (the workspace union from `cargo metadata`), so Buck2 runs 5700 tests where per-crate Cargo runs 2571. `cargo nextest run --workspace` (`cargo-ws`) unifies features the same way, so it isolates build-system cost from that difference.

The reproduction kit (not kept in the tree) is [`setup.sh`](https://github.com/kixel-ai/quest/blob/7860704eff7a7db221ea597f68036a120d577770/docs/spikes/buck2/setup.sh), which builds the scratch checkout and regenerates the measured tree's manifests, lockfiles, and `BUCK` files exactly, and [`bench.sh`](https://github.com/kixel-ai/quest/blob/7860704eff7a7db221ea597f68036a120d577770/docs/spikes/buck2/bench.sh), which runs one series per invocation.

## Results

Wall seconds / CPU seconds. Ranges cover repeated series (three for `quest run`, the last from the committed `setup.sh` and `bench.sh`).
`buck2` runs `buck2 build //rs/...` then `buck2 test //rs/...`.
`buck2t` runs only `buck2 test //rs/...` plus the two examples, skipping the `check` and `diag` subtargets.

| Scenario                        | `quest run` + mbx  | `cargo-ws` + mbx | `buck2`             | `buck2t`  |
| ------------------------------- | ------------------ | ---------------- | ------------------- | --------- |
| 1. Cold build and test          | 115-200 / 290-446  | 97 / 651         | 82-142 / 865-1025   | 93 / 738  |
| 2. Warm no-op                   | 3-9 / 1-4          | 30 / 514         | 23-24 / 453-455     | 28 / 469  |
| 2b. No-op after daemon restart  | (no daemon)        | (no daemon)      | 78-91 / 837-925     | 77 / 733  |
| 3. Private edit (nested)        | 90-156 / 243-289   | 98 / 649         | 89-93 / 675-679     | 75 / 584  |
| 3. Private edit (plain)         | 37-65 / 166-202    | 58 / 582         | 95 / 688            | 65 / 555  |
| 4. Public edit                  | 36-79 / 162-179    | 58 / 563         | 68-72 / 619         | 70 / 571  |
| Revert an edit                  | 1-15 / 1           | 25-31 / 487-499  | 65-93 / 598-699     | 71-75 / 565-592 |

What ran:

- **Cargo per crate:** a no-op and a revert hit the task cache for all 10 crates. Each kio edit re-ran 7 crates (kio and its dependents), and each of those 7 `cargo nextest -p` invocations recompiled kio for its own feature set.
- **Buck2 cold:** 974 actions (728 for `buck2t`). Each library compiles up to three times: `metadata-fast`, `rlib`, and `check`. Its build phase alone took 476-553 CPU-s, against about 150 CPU-s for `cargo-ws`'s compile (651 CPU-s total minus about 500 of tests).
- **Buck2 tests:** OSS Buck2 caches no test results locally, so every run re-executes all 5700 tests, which costs about 450 CPU-s even on a no-op.
- **Buck2 edits:** every edit, private or public, ran the same 49 actions (31 for `buck2t`), with a build phase of 179-214 CPU-s.

## Early cutoff

Buck2's `.rmeta` cutoff works, but only one level down and only for library actions:

- A private body edit rebuilds kio, whose metadata still changes for both the nested and the plain function.
- `moq-net` (`metadata` and `rlib`) and `moq-json` (`rlib`) recompile. Their `rlib` actions compile against dependencies' full rlibs.
- `kongest`, `moq-loc`, and `moq-stats` skip their `metadata` and `rlib` actions: the cutoff.
- Every unit-test and integration-test binary that reaches kio rebuilds, because a Buck2 test target is a single compile-and-link action that recompiles its crate in test mode. Then every test runs again.
- The private-edit and public-edit action sets are identical. In this slice the cutoff saved three small library compiles and nothing measurable end to end.

Cargo has no cutoff: it recompiles every dependent. mbx does not look workspace crates up in its cache ("not looked up"); it relies on rustc incremental compilation for them, which keeps those recompiles cheap.

## Operational findings

- **Daemon vs `quest gate`.** The gate kills a command's descendants when it exits, so a buck2 daemon started inside a gate dies with it. One started outside a gate runs every later build action ungated, invisible to host admission. OSS Buck2 keeps no action cache across daemon restarts, so after a restart it re-ran all 974 actions. The same happened for `//rs/kio:kio` with `buck2.sqlite_materializer_state=true`, which re-ran all 160 actions. Without a remote cache, every gated buck2 invocation is a cold build.
- **Per-checkout state.** `buck-out` belongs to one checkout, so every new agent worktree starts cold unless a REAPI cache is set up. mbx shares compiled work across all checkouts on a host with no setup.
- **`Cargo.toml` to `BUCK` sync.**
  - reindeer's hybrid mode (`manifest_path` set to the workspace `Cargo.toml`) buckified only normal dependencies with default features. It missed dev-dependencies (proptest, trybuild, json-patch, cpu-time, stats_alloc) and optional dependencies behind features (futures).
  - The slice needed [`gen_buck.py`](https://github.com/kixel-ai/quest/blob/7860704eff7a7db221ea597f68036a120d577770/docs/spikes/buck2/gen_buck.py), which writes a pinned `third-party/Cargo.toml` from `cargo metadata`'s resolved features plus every first-party `BUCK` file. It has to rerun on every manifest or lock change, and would need a staleness check.
  - Fixups: 20 crates needed an explicit `buildscript.run`, and all 199 needed `cargo_env = true` (thiserror-impl, serde_derive, jsonptr, and criterion read `CARGO_PKG_*` at compile time).
  - alloca's `cc` build script fails because Buck runs build scripts in an empty working directory, so it needed a hand-written `cxx_library` fixup.
  - moq's `[profile.dev.package]` opt-levels have to be restated as fixups.
  - The full workspace adds heavier native build scripts (openh264-sys2, libvpx-native-sys via pkg-config, GStreamer) that need the same treatment.
- **Feature model.** Buck2 targets carry one feature set; Cargo resolves features per invocation. Using the union changes what runs (5700 tests against 2571). Matching Cargo means one library variant per feature set a dependent asks for.
- **Toolchain.** The prelude defaults to `RUSTC_BOOTSTRAP=1` (`nightly_features = true`) to use `-Z` flags on stable rustc. It looked for `clang++` until the C++ toolchain was set to the dev shell's GCC. Its rustc command lines differ from Cargo's, so Buck2 and mbx never share compiled artifacts, and a mixed setup pays for two caches.
- **rust-analyzer.** nixpkgs' buck2 ships `rust-project`. `rust-project develop //rs/...` wrote `rust-project.json` for 173 crates in 7.3 s, but it needs its own isolation dir, which means a second daemon and a second build of build-script outputs. Keeping `Cargo.toml` (which reindeer requires anyway) leaves rust-analyzer's Cargo mode working, so contributors face two sources of truth.
- **UniFFI and JS/TS.**
  - The prelude has no UniFFI rules, so moq-ffi's bindings would be a hand-written genrule running `uniffi-bindgen` on a `rust_library` cdylib.
  - The prelude's JS rules target Metro bundles with fbsource constraints. Bun workspaces would need custom rules or genrules.
  - Not prototyped, since the measured Rust-only case shows no gain to build on.
- **REAPI on Backblaze B2.** Buck2 speaks only REAPI (gRPC). B2 is S3-compatible blob storage, so a REAPI server with an S3 backend (bazel-remote, NativeLink, or BuildBuddy) would have to run in front of it. Actions also call `rustc` and `cc` by name from `PATH`, so a shared cache's keys would not capture the toolchain until toolchains are pinned by Nix store path. Not deployed.
- **OSS contributors and agents.** Buck2 adds two tools (buck2 and reindeer), a generated `BUCK` file per crate, about 200 fixup files, and daemon state on top of Cargo, which contributors and rust-analyzer still need. Agents would need gate integration for the daemon and a REAPI cache before their many worktrees stop building cold.

## Why drop

Buck2's one structural win, library `.rmeta` cutoff, saved three small compiles here, while test binaries still rebuild and every test re-runs.

- With the same 5700 tests, an edit costs about the same under lean Buck2 as under `cargo-ws` (555-584 against 563-649 CPU-s), and a cold build costs more (738 against 651).
- Against per-crate `quest run`, lean Buck2 (`buck2t`) costs 2-3.5× per edit and about 450 CPU-s per no-op against 1-4. That gap comes from per-crate feature sets (2571 tests against 5700) and pass caching. `quest test` keeps the pass caching but unifies features within each batch of missed crates, so it gives up part of the test-count saving.
- Its daemon conflicts with `quest gate`, so every gated run is cold without a REAPI server.
- Its sync and fixup burden grows with moq's native dependencies.

The parts worth keeping are already on the `quest test` plan: batched per-crate execution (`quest run` compiled kio once per crate) and per-unit pass caching. An mbx lookup keyed on dependencies' `.rmeta` digests would give Cargo the same cutoff without Buck2, but this slice suggests it would save little.
