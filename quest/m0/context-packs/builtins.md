# [M] Expand built-in rust and ts context packs, add nix pack, and strengthen deletion bias

## Goal

Universal Rust, TypeScript, API-design, and Nix/just best practices currently trapped in individual repositories (`moq`, `rust2`, `swole`, `crabx`, `kio`, `moq.pro`, `web-transport`) ship once in `quest`'s lazy built-in packs (`rust`, `ts`, `nix`), and `assets/CONTEXT.md` explicitly strengthens its bias toward deleting and simplifying over adding across code, documentation, workflows, CI, tests, and rules.

## Plan

Decided 2026-11-29 (maintainer, `/quest-plan`, see the [context-packs epic](/quest/m0/context-packs/README.md)):

- ✅ Expand built-in `rust` and `ts` packs and add a built-in `nix` pack (rejected: expand `rust` and `ts` only; also add a built-in `cloudflare` pack, since Cloudflare Workers/D1/DO belongs in user-level `~/.claude/rules/` rather than public `quest`).
- ✅ Strengthen the deletion/simplification instruction in `assets/CONTEXT.md` (explicitly requested by the maintainer on 2026-11-29): bias toward deleting and simplifying instead of adding across code, documentation, workflows, CI, dependencies, tests, and rules.

Rules to promote (keep each pack concise and non-overlapping with `assets/CONTEXT.md`, following `quest guide prompting`):

- **`assets/CONTEXT.md`**:
  - Strengthen line 13 ("When in doubt, delete...") so it clearly states a default bias toward deleting and simplifying over adding across code, documentation, workflows, CI, tests, and rules: before adding anything new, check what can be deleted, merged, or simplified instead, and prefer net-simpler diffs.
- **`assets/context/rust.md`**:
  - Lifecycle state modeling: one enum per lifecycle carrying its data; mark terminal only after fallible work (consuming `self`); one lock per value (currently only in `moq/AGENTS.md` and `moq/REVIEW.md`).
  - Never match on error message text or unstable error details (it is brittle); branch only on typed error variants, `std::io::ErrorKind`, or documented structured error codes (including platform errno constants via `raw_os_error()` where the OS API requires them) when a caller genuinely distinguishes them.
  - API hygiene: no sentinel values (`u64::MAX`, reserved strings); enforce policy where objects are created instead of `allow-*` opt-out flags; prefer configless opinionated defaults ("each config key a consumer needs is a gap to close", currently repeated in `rust2`, `swole`, `crabx`).
  - `unsafe` discipline: every `unsafe` block states its safety invariant inline and has tests exercising the ordering or lifetime rule it relies on (currently duplicated in `kio` and `moq/rs/kio`).
- **`assets/context/ts.md`**:
  - Model async and UI flow lifecycles as one discriminated union (failures included) rather than parallel flags/optionals.
  - Never match on error message text or unstable error strings; branch only on typed error classes or structured error codes.
  - Shared Bun workspace hygiene where relevant (never mix npm/pnpm/Yarn in a Bun workspace).
- **`assets/context/nix.md` (new pack)**:
  - Trigger on `.nix` files (`flake.nix`, `*.nix`), `justfile`, and `just` / `nix` commands in `Bash` (only once per session via `claimSessionPacks`).
  - Cover: outside the dev shell, run repo recipes via `nix develop --command just ...` so toolchain env vars match CI (currently copy-pasted across 8+ repos); get missing tools from Nix at the narrowest layer (repo dev shell, then `nix shell nixpkgs#<tool>`).
- Update `src/cli/context.ts` (`CONTEXT_PACKS`, `packsForPath`, `packsForToolCall`), `docs/context.md`, and `test/hooks.test.ts` / `test/rules.test.ts`.
