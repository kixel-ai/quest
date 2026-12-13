# [S] Add quest.toml opt-out stripping ambient CI from task execution and cache digests

## Goal

Add an explicit `quest.toml` opt-out (per task and/or `[repo]` default) that strips ambient `CI` from both task execution and cache digests—while keeping `CI` keyed by default (`#1001`) and preserving it for tasks that explicitly set or pass `CI`—so developer/agent hosts and CI runners share `quest test` passes across the same commit.

Non-goals: stripping ambient `CI` by default from all cached tasks (preserving `#1001`'s safety for `CI`-sensitive frameworks like `insta`), normalizing `CARGO_INCREMENTAL` / `CARGO_PROFILE_DEV_DEBUG` env vars against `~/.cargo/config.toml` inside Quest (handled by aligning host and runner Cargo config in `kixel-ai/dotfiles`), or relaxing `#1887`'s path-sensitive Cargo config isolation or `#1769`'s Cargo batch identity.

## Plan

Decided 2026-12-12 (maintainer, `/quest-import` of `#1924`): ✅ add a `quest.toml` opt-out stripping ambient `CI` from both execution and digest (preserving `#1001`'s default safety) and align Cargo env vs `~/.cargo/config.toml` in `kixel-ai/dotfiles` instead of normalizing Cargo precedence rules in Quest (rejected: stripping ambient `CI` by default across all tasks; normalizing Cargo env vars against Cargo config inside Quest).

Verified in code (`packages/cli/src/test.ts:390-412,632-650,873-913`, `packages/core/src/core/manifest.ts:105-235`): `KEYED_VARIABLES` includes `"CI"` so GitHub Actions (`CI=true`) and interactive hosts (`CI` unset) always hash different digests even on identical commits.

Implementation (`packages/core/src/core/manifest.ts`, `packages/cli/src/test.ts`, `test/test.test.ts`, `README.md`):
1. **Manifest schema (`packages/core/src/core/manifest.ts`):**
   - Add an explicit boolean opt-out (e.g., `ci = false` on `[tests.<name>]`, optionally inherited from a `[repo]` default with per-task override) allowing tasks that do not depend on ambient `CI` to opt out of inheriting it.
   - Fail loud at manifest load if a task contradicts itself (e.g. opting out of `CI` while also listing `CI` in `pass` or `environment`, unless per-task `ci = true` overrides a `[repo]` default).
2. **Execution and digest parity (`packages/cli/src/test.ts`):**
   - For opted-out tasks, strip ambient `CI` from both the scrubbed child execution environment and `shell.variables` hashed into `digestOf()` so the executed process never sees `CI=true` on CI while sharing a host pass.
   - For default tasks (`ci = true`) or tasks explicitly setting/passing `CI`, keep `#1001`'s exact behavior unchanged.
   - Preserve `#1887`'s path-sensitive Cargo config isolation and `#1769`'s Cargo batch identity.
3. **Verification (`test/test.test.ts`):**
   - An opted-out task produces identical digests and hits the cache across `CI=true` and `CI` unset, and actually observes `CI` unset when executed under `CI=true`.
   - A default (`CI`-sensitive) task still misses between `CI=true` and `CI` unset and observes `CI=true`.
   - Manifest validation rejects non-boolean values and contradictory `ci = false` + `CI` in `pass`/`environment`.
   - `just check` and `just test` pass.

## Closes

- [#1924](https://github.com/kixel-ai/quest/issues/1924)

## Related

- [Keep task-cache Cargo config digests portable across worktrees](/quest/m0/ci/cargo-config-portable-flags.md) - handles `~/.cargo/config.toml` ancestor provenance and portable `rustflags`
- [kixel-ai/dotfiles#1026](https://github.com/kixel-ai/dotfiles/issues/1026) - align CI runner Cargo incremental/debug settings with `~/.cargo/config.toml` so host and CI digests match without normalizing Cargo precedence in Quest
