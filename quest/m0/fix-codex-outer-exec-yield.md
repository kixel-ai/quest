# [S] Fix Codex outer exec yield guidance, spike diagnosis, and review harness config

## Goal

Eliminate unnecessary 30-second Codex polling turns (4,613 outer `exec` yields in 24 hours on `azure-x64`) by correcting `CODEX_POLL_RULE` in `packages/cli/src/quest/hooks/codex.ts`, fixing the misdiagnosis in `docs/spikes/codex-write-stdin-polling.md`, and passing `features.code_mode.default_exec_yield_time_ms` in `quest review`'s Codex flags (`packages/cli/src/review/harnesses/codex.ts`) once bounded cancellation and session behavior are verified on a live Codex binary.

Non-goals: managing host-wide `~/.codex/config.toml` here (already deployed fleet-wide in `kixel-ai/dotfiles#2046`), modifying `packages/cli/assets/` prose rules, or disabling cancellation/timeouts on hung reviewer commands.

## Plan

Decided 2026-12-29 (maintainer, `/quest-plan` after 24h audit of `v0.39.43..HEAD` and [kixel-ai/quest#2955](https://github.com/kixel-ai/quest/issues/2955)):

- ✅ Correct `docs/spikes/codex-write-stdin-polling.md` and `CODEX_POLL_RULE`, and pass `features.code_mode.default_exec_yield_time_ms` in `quest review`'s Codex turns (beside `background_terminal_max_timeout=300000`) after empirically verifying the yield matrix and cancellation behavior (rejected: leaving `CODEX_POLL_RULE` recommending clamped `exec_command` yields; leaving unmanaged external `/quest-run` hosts without the outer yield flag in `quest review`).

### 1. Empirical matrix & spike correction (`docs/spikes/codex-write-stdin-polling.md`)

- Run a targeted live Codex matrix on a host with Codex installed (`0.177.4` or current): test default vs explicit `30s` / `60s` / `300s` outer yields (`features.code_mode.default_exec_yield_time_ms`), `exec_command` (confirming the 30s clamp) vs nested `write_stdin`, active vs completed child processes, fresh vs resumed sessions, and bounded cancellation / outer-yield expiration (confirming no lost output and clean termination on SIGINT/timeout).
- Update `docs/spikes/codex-write-stdin-polling.md` to correct the prior claim that `code_mode.default_exec_yield_time_ms` does not affect nested `write_stdin` waits, recording the `azure-x64` evidence (4,613 30s yields in 24h), the live 55s single-call result, and the verified matrix results while preserving the historical December 2026 measurement section.

### 2. Fix `CODEX_POLL_RULE` (`packages/cli/src/quest/hooks/codex.ts:40-41`)

- Replace the inaccurate recommendation to pass `yield_time_ms` of `60000`–`300000` to `exec_command` (which Codex clamps to `30000` ms) with accurate guidance: pass a long `yield_time_ms` (`60000`–`300000`) to `write_stdin` inside an `exec` script whose outer yield is at least as long (and loop `write_stdin` inside one `exec` script until the command outputs or exits; never burn separate model turns polling with `yield_time_ms: 1000`).
- Verify `packages/cli/test/hooks-session.test.ts:10, 74` and update any snapshot/exact-string assertions if needed.

### 3. Pass outer exec yield in `quest review` Codex turns (`packages/cli/src/review/harnesses/codex.ts:408-411`)

- Beside `"-c", "background_terminal_max_timeout=300000"` in `codexFlags()` (`packages/cli/src/review/harnesses/codex.ts:408-411`), pass `"-c", "features.code_mode.default_exec_yield_time_ms=300000"` (matching the 300s ceiling already set for `background_terminal_max_timeout` and keeping reviewer runs bounded by `quest review`'s existing seat timeouts and cancellation).
- Verify via `codex exec` that Codex accepts the flag cleanly under `--ignore-user-config`, preserves completed seats, and respects cancellation/timeouts without hanging; update `packages/cli/test/harness.test.ts` (or `codex` flag unit tests) to assert the new flag alongside `background_terminal_max_timeout=300000`.

### Verification

- Live Codex verification of the yield matrix, `--ignore-user-config` flag acceptance, and bounded cancellation.
- Unit tests in `packages/cli/test/hooks-session.test.ts` and `packages/cli/test/harness.test.ts` (and `scripts/docs.test.ts` for the updated spike).
- Run `just gate`.

## Closes

- [kixel-ai/quest#2955](https://github.com/kixel-ai/quest/issues/2955) - fixes Codex outer exec yield diagnosis, hook poll rule, and review harness config
