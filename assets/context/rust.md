# Rust

- Use `thiserror` in libraries and `anyhow` with `.context(...)` in binaries; don't re-export third-party error types unless wrapping that crate.
- Prefer typed units (`Duration`, newtypes, enums) over bare numbers, borrowed slices/strings for read-only inputs, and consuming `self` + `Drop` over forgettable `close()` methods.
- Derive `Serialize`/`Deserialize` (with `serde_with`) instead of hand-writing duplicate wire shapes; keep internal modules private and re-export flat.
- In `poll_*`, use `ready!` (with `?` for `Result`) instead of matching `Poll::Pending`, preserving wakeups and cancellation.
- Apply `#[non_exhaustive]` deliberately to extensible public enums and `Config`-style structs; append new variants to public fieldless enums so discriminants stay stable.
- Use `{ workspace = true }` for workspace dependencies (except path-only internal dev-dependencies for publishing).
- Keep default features free of heavy builds or system libraries; gate the dependency, not the logic, so tests stay in the merge gate.
- Put unit tests inline (`#[cfg(test)] mod tests`) with mocked time, and session/transport tests in `tests/`. Run tests through `just` (nextest when configured), not raw `cargo test`.
- Model each lifecycle as one enum whose variants carry their data, never flags or `Option`s beside it. Mark a state terminal only after its fallible work succeeds (consume `self`, as `finish(self)`), and guard each value with one lock, not two locks or split atomics.
- Branch on typed error variants, `std::io::ErrorKind`, or documented codes (`raw_os_error()` where an OS API requires errno), never on error message text or `Debug` output.
- Encode no special cases in values (no `u64::MAX` sentinel or reserved string; use a typed field or separate type). Enforce policy where objects are created instead of adding `allow-*` opt-out flags, and prefer opinionated defaults over config: each config key a consumer needs is a gap to close.
- Give every `unsafe` block a `// SAFETY:` comment stating the invariant it relies on and, when that invariant is an ordering or lifetime rule, a test exercising it.
