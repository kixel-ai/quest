# Rust

Defaults for new crates or adopters. Else keep existing stacks.

- kio for waits/shared state/simulated time
- klaw (or Verus/Kani/Lean) to prove tricky state machines against Rust code
- `benches/` with `swole sim <base>` for iteration/gates, `swole bench <base>` for wall time/releases

Prefer sync/poll-first over `async`. Use `ready!` in `poll_*`. No hand-rolled timing.

- Consider `#[non_exhaustive]` for extensible public enums, `Config` and returned events. Append fieldless variants for stable discriminants.
- Avoid private Cargo features even for hooks. Use one crate or a supported public API.
- Put unit tests in `#[cfg(test)] mod test;` files. Keep heavy/system deps non-default. Assert invariants under `cfg(debug_assertions)`.
- Never commit `[patch]`/path overrides, mutate process env or bake in `env!("CARGO_MANIFEST_DIR")` outside `include!`.
- When `release-plz` is configured, leave Cargo crate version bumps to it and say so.
