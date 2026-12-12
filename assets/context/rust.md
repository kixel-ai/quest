# Rust

- Don't re-export third-party error types unless wrapping that crate.
- Prefer typed units (`Duration`, newtypes, enums) over bare numbers, borrowed slices/strings for read-only inputs, and consuming `self` + `Drop` over forgettable `close()` methods.
- Derive `Serialize`/`Deserialize` (with `serde_with`) instead of hand-writing duplicate wire shapes; keep internal modules private and re-export flat.
- Avoid `async` when sync or poll-first code suffices; prefer [kio](https://github.com/moq-dev/moq/tree/main/rs/kio) for waits, shared state, and simulated time, and in `poll_*` use `ready!` (with `?` for `Result`) over matching `Poll::Pending` to preserve wakeups.
- Apply `#[non_exhaustive]` deliberately to extensible public enums, `Config`-style structs, and returned event/item types (including struct variants); append new variants to public fieldless enums so discriminants stay stable.
- Use `{ workspace = true }` for workspace dependencies (except path-only internal dev-dependencies for publishing).
- Keep default features free of heavy builds or system libraries; gate the dependency, not the logic, so tests stay in the merge gate.
- Put unit tests in their own colocated file declared `#[cfg(test)] mod test;`, never inline in library files, so test-only edits rebuild no downstream crate (move existing inline tests only when editing those tests, and keep `#[cfg(any(test, ...))]` helpers that feature builds use where they are); use mocked time, and put session/transport tests in `tests/`. Run tests through the repository's own test command where it has one (such as `just test`), narrowed while iterating to the crate or test under edit (with the runner and flags it wraps where it takes no filter); treat a `SLOW` nextest test as a bug to fix, not a threshold to raise.
- Formally prove tricky logic against the Rust code where feasible: model-check state machines with [kla](https://github.com/kixel-ai/kla), or use Verus/Kani/Lean.
- Write benchmarks as [swole](https://github.com/kixel-ai/swole) `#[bench]` functions (`cargo add --dev swole`, a `harness = false` `[[bench]]` target under `benches/`, checked once each by `cargo test --benches`), never Criterion, CodSpeed, or hand-rolled timing; measure with `swole quick <base>` for local spot-checks, `swole sim <base>` as the merge gate, and `swole bench <base>` for releases.
- Mark a state terminal only after its fallible work succeeds, and keep each piece of shared state under one lock; where a lock-free atomic mirrors locked state, publish it with `Release` before dropping the write guard and read the same predicate in paired `poll_*` checks.
- Branch on typed errors or documented codes, never on error message text.
- Use no sentinel values. Enforce policy where objects are created rather than adding flags to bypass it, and prefer opinionated defaults over config.
- Comment every `unsafe` block with the invariant it relies on, and test that invariant where other code could break it.
- Suppress lints with `#[expect(..., reason = "...")]` rather than bare `#[allow(...)]`, and never use `#[doc(hidden)]` to hide undocumented public items (make them private, delete them, or document them).
- Never bake checkout paths at compile time with `env!("CARGO_MANIFEST_DIR")` outside `include!` (it busts shared build caches across worktrees; read `std::env::var_os` at runtime), and never mutate process-wide env (`set_var`/`remove_var`); pass values down or spawn a child process.
- Never commit `[patch]` or `.cargo/config.toml` `paths` overrides; test unpublished cross-repo changes with untracked `cargo --config`. Never put scratch files in `target/` (build output may live outside the checkout).
