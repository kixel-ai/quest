# Rust

- Use `thiserror` in libraries and `anyhow` with `.context(...)` in binaries; don't re-export third-party error types unless wrapping that crate.
- Prefer typed units (`Duration`, newtypes, enums) over bare numbers, borrowed slices/strings for read-only inputs, and consuming `self` + `Drop` over forgettable `close()` methods.
- Derive `Serialize`/`Deserialize` (with `serde_with`) instead of hand-writing duplicate wire shapes; keep internal modules private and re-export flat.
- In `poll_*`, use `ready!` (with `?` for `Result`) instead of matching `Poll::Pending`, preserving wakeups and cancellation.
- Apply `#[non_exhaustive]` deliberately to extensible public enums and `Config`-style structs; append new variants to public fieldless enums so discriminants stay stable.
- Use `{ workspace = true }` for workspace dependencies (except path-only internal dev-dependencies for publishing).
- Keep default features free of heavy builds or system libraries; gate the dependency, not the logic, so tests stay in the merge gate.
- Put unit tests inline (`#[cfg(test)] mod tests`) with mocked time, and session/transport tests in `tests/`. Run tests through `just` (nextest when configured), not raw `cargo test`.
- Model each lifecycle as one enum whose variants carry their data, mark a state terminal only after its fallible work succeeds, and keep each piece of shared state under one lock.
- Branch on typed errors or documented codes, never on error message text.
- Use no sentinel values. Enforce policy where objects are created rather than adding flags to bypass it, and prefer opinionated defaults over config.
- Comment every `unsafe` block with the invariant it relies on, and test that invariant where other code could break it.
