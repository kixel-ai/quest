# [XS] Update rust context pack to put unit tests in out-of-line files

## Goal

`assets/context/rust.md` instructs agents to place Rust unit tests in their own colocated file declared `#[cfg(test)] mod test;` rather than inline inside library `.rs` files (keeping mocked time, `tests/` integration tests, and `#[cfg(any(test, ...))]` helpers intact, with existing inline tests moved only when touched), so test-only edits avoid invalidating Cargo dep-info for the library crate and every crate downstream.

Non-goals: migrating existing inline test modules across repositories in bulk, or turning test filenames into a CI gate exemption.

## Plan

`assets/context/rust.md:10` currently says: `Put unit tests inline (#[cfg(test)] mod tests) with mocked time, and session/transport tests in tests/.` Because Cargo tracks every file `rustc` reads via dep-info, inline `#[cfg(test)] mod tests` blocks force Cargo to rebuild the library crate and every downstream crate on test-only edits. Measured in [moq-dev/moq#10872](https://github.com/moq-dev/moq/pull/10872), moving inline tests out of line (`#[cfg(test)] mod test;`) cut `cargo build -p moq-net` from 7.2 s to 0.4 s and downstream `cargo build -p moq-relay` from 33.4 s to 0.5 s.

- Update the testing bullet in `assets/context/rust.md` to instruct putting unit tests in their own colocated file declared `#[cfg(test)] mod test;`, never inline, so test-only edits rebuild no downstream crate; keep mocked time, session/transport tests in `tests/`, and `#[cfg(any(test, ...))]` (such as `feature = "fuzz"`) helpers where feature builds compile them; move existing inline tests only when touched (no mass migration).
- Note: `assets/context/rust.md` is high risk under `RISK.md` and requires maintainer agreement (settled via `/quest-import` of [kixel-ai/quest#1503](https://github.com/kixel-ai/quest/issues/1503)) and following `quest guide prompting`.
- Update any snapshot or test referencing the old wording in `assets/context/rust.md`, and run `just check` and `just test`.

## Closes

- [#1503](https://github.com/kixel-ai/quest/issues/1503)
