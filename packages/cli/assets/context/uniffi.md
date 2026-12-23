# UniFFI & bindings

- Keep core logic in Rust and language wrappers thin, mirroring Rust names and semantics without parallel stacks.
- Never hand-edit generated bindings; regenerate from Rust exports and update handwritten wrappers, examples, and docs together.
- Gate conditional UniFFI exports at the module level (`#[cfg]` inside export `impl` blocks is ignored).
- For languages with exhaustive `switch` (Swift, Kotlin, Dart), use constructor-backed selectors for extensible inputs and include an `Unknown` variant for extensible outputs.
- Resolve default args in Rust (defaults don't reach Go); in null-free targets (Go structs, C), pair optional values with explicit booleans or zero-default semantics.
- In Python wrappers, keep `_uniffi`/`_ffi` private, expose async context managers and `async for`, extend with keyword-only defaulted args (`*, ...`), and ship `py.typed`.
- Test core behavior once in Rust; keep wrapper tests focused on mapping, cancellation, async adapters, and lifetimes.
