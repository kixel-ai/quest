# Rust

- Default to kio, klaw, and swole in new crates or where adopted; elsewhere keep the existing async, proof, and benchmark (such as Criterion) stack.
- Avoid `async` when sync or poll-first suffices; prefer [kio](https://github.com/moq-dev/moq/tree/main/rs/kio) for waits, shared state, and simulated time, and `ready!` in `poll_*`.
- Apply `#[non_exhaustive]` deliberately to extensible public enums, `Config` structs, and returned events; append new fieldless enum variants for stable discriminants.
- Avoid private Cargo features (`_foo`), even for hidden hooks. Keep internals in one crate or expose a supported public API.
- Put unit tests in a separate `#[cfg(test)] mod test;` file to avoid downstream rebuilds. Keep heavy/system deps out of default features.
- Prove tricky state machines against the Rust code with [klaw](https://github.com/kixel-ai/klaw) (or Verus/Kani/Lean) and assert invariants under `cfg(debug_assertions)`.
- Write benchmarks with [swole](https://github.com/kixel-ai/swole) (`benches/`, `swole sim <base>` for iteration/gates, `swole bench <base>` for wall-clock/releases), never hand-rolled timing.
- Never commit `[patch]`/path overrides, mutate process-wide env (`set_var`), or bake checkout paths via `env!("CARGO_MANIFEST_DIR")` outside `include!`.
