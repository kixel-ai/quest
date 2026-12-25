# UniFFI & bindings

- Keep core logic in Rust and wrappers thin; never hand-edit generated bindings; test core behavior once in Rust and lifetimes/adapters in wrappers.
- Gate conditional UniFFI exports at the module level; include `Unknown` variants / constructor selectors for exhaustive-switch languages; resolve default args in Rust; keep Python `_uniffi`/`_ffi` private with async context managers and `py.typed`.
