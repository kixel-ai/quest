# [S] Make global-install hook non-Nix-aware and scope Kixel Rust pack recommendations

## Goal

Stop Quest's `PreToolUse` hook from giving Nix-only remediation in repositories without `flake.nix`, and scope Kixel-specific Rust crate rules (`kio`, `vango`, `kla`, `swole`) in `packages/cli/assets/context/rust.md` so language-specific rules stay in Quest without conflicting with external Rust repositories' existing stacks.

Non-goals: moving language-specific Rust rules out of `kixel-ai/quest` into `kixel-ai/dotfiles` or per-repo `AGENTS.md`, or duplicating the prose/skill overhaul in PR [#2454](https://github.com/kixel-ai/quest/pull/2454).

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan`): ✅ keep language-specific Rust rules inside `kixel-ai/quest` (`packages/cli/assets/context/rust.md`), scope Kixel-specific crate rules cleanly for external Rust repositories alongside making the `globalInstall` hook non-Nix-aware when no `flake.nix` exists, and sequence after [cut-shipped-agent-prose.md](/quest/m1/cut-shipped-agent-prose.md) (rejected: moving Rust crate rules to `kixel-ai/dotfiles`, per-repo `AGENTS.md`, or a separate opt-in pack; deferring without a quest).

Implementation:

- **Non-Nix-aware `globalInstall` hook (`packages/cli/src/quest/rules.ts`, `packages/cli/test/rules.test.ts`)**:
  - When `broken()` denies a global install (`apt`, `dnf`, `brew`, `npm -g`, `pip --user`, `nix profile`), inspect whether `checkoutRoot(cwd)` contains `flake.nix`: keep the existing Nix dev-shell / `nix shell nixpkgs#<tool>` wording when `flake.nix` exists, and emit generic repo-local wording ("Use the repository's local toolchain/environment, or ask the user before installing globally") when it does not.
  - Keep `CHECKED_CONTEXT` concise and accurate for both Nix and non-Nix repositories.
- **Scope Kixel Rust crate rules in `packages/cli/assets/context/rust.md`**:
  - Run the cross-host transcript audit required by root `AGENTS.md` before editing `packages/cli/assets/context/rust.md` and record the results in PR `## Validation`.
  - Keep `kio`, `vango`, `kla`, and `swole` inside `packages/cli/assets/context/rust.md` while scoping them so they don't unconditionally forbid a third-party repository's existing stack (matching line 11's `"Where the repository opts in, try vango..."` phrasing: recommend `kio`, `kla`, and `swole` as Quest's defaults for new crates/benchmarks or repos that adopt them, without instructing agents to rip out or refuse an external repository's existing Criterion/async setup).
  - Verify `packages/cli/test/skills.test.ts` (including Claude Code's 10,000-character language-pack hook budget) and `packages/cli/test/rules.test.ts` pass.

## Required

- [Cut shipped agent prose by about two thirds and encode its rules in the CLI](/quest/m1/cut-shipped-agent-prose.md) - rewrites `packages/cli/assets/context/rust.md` and hook files in PR [#2454](https://github.com/kixel-ai/quest/pull/2454)
