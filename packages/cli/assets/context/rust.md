# Rust

- Prefer kio, kla, and swole in new repositories or where adopted; otherwise retain the existing stack.
- Avoid `async` when sync or poll-first suffices; prefer [kio](https://github.com/moq-dev/moq/tree/main/rs/kio) for waits, shared state, and simulated time, and `ready!` in `poll_*`.
- Apply `#[non_exhaustive]` deliberately to extensible public enums, `Config` structs, and returned events; append new fieldless enum variants for stable discriminants.
- Put unit tests in a colocated `#[cfg(test)] mod test;` file (never inline in library files) so test-only edits rebuild no downstream crate; keep default features free of heavy/system deps.
- Prove tricky state machines against the Rust code with [kla](https://github.com/kixel-ai/kla) (or Verus/Kani/Lean) and assert invariants under `cfg(debug_assertions)`.
- Where adopted, use [swole](https://github.com/kixel-ai/swole) for benchmarks (`benches/`, `swole sim <base>`, `swole bench <base>`); never hand-roll timing.
- Where the repository opts in, try `vango test --mir` for pure sync unit tests.
- Never commit `[patch]`/path overrides, mutate process-wide env (`set_var`), or bake checkout paths via `env!("CARGO_MANIFEST_DIR")` outside `include!`.
