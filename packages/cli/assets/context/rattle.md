# Rattle

- Load the `rattle` and `antt` skills before editing `.rt` or `.antt`. Keep crates `#![never_panics]` and `#![total]` with minimal `specs/Allows.antt` (`fallible_allocations` only on paths that allocate or drop).
- Never conflate verification tiers: Rattle proves 64-bit MIR (`core`/`alloc` + specs); `mir2rs`, `mir2llvm`, `snek js`, and FFI are tested. Mark `<!-- proven -->` claims **Proven** only when MIR proves that property, never panic-freedom or tests.
- `fallible_allocations` proves no abort, not OOM atomicity: allocate before mutating or roll back; never return truncated `Ok`.
- Never hand-edit generated outputs or hand-merge `mir/`. Regenerate MIR after `.rt`/`.antt`/`snek.toml` edits and commit `mir/` with sources.
- File language/compiler/stdlib/prover gaps on `kixel-ai/rattle`, and `snek`/translation/FFI/packaging gaps on `kixel-ai/snek`.
