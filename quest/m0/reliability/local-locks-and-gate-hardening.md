# [S] Harden local locks, atomic state writes, and gate supervision

## Goal

Eliminate permanent local lock deadlocks from corrupt lock owner files or stuck holders, eliminate concurrent `.new` temp-file races on session routing state, and prevent `quest gate` from splitting admission directories silently, oversubscribing memory on concurrent priority tickets, or hanging indefinitely in `systemctl --user stop`.

Non-goals: changing `quest gate <cmd>` CLI flags or extracting `quest admit` (owned by [Extract quest admit and split wait, setup, and hook into clean subcommands](/quest/m1/cli-redesign/subcommand-cleanup-admit-wait-setup-hook.md)), or changing macOS CPU backpressure heuristics (tracked in [#2493](https://github.com/kixel-ai/quest/issues/2493)).

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` reliability and error-DX audit): ✅ fix local lock self-healing, atomic temp-file writes, and `quest gate` admission/supervision hazards in `m0` (rejected: leaving corrupt lock files able to brick `quest loop`/`cache`/`flush` indefinitely).

Implementation:

- **Self-healing directory locks & clean atomic writes (`packages/cli/src/sys/state-io.ts`)**:
  - In `acquire()`, treat corrupt/unparseable or empty owner JSON older than a short grace window (2s) as stale and unlink+reclaim instead of throwing `SyntaxError` forever.
  - Add an optional `timeoutMs`, `signal`, and one-time stderr waiting notice to `waiting()` (defaulting to a bounded wait so stuck holders surface actionable lock diagnostics naming PID/path instead of hanging silently).
  - Wrap `writeFileSync`/`renameSync` in `saveText()` with cleanup of the UUID `.tmp` file on failure.
- **Race-free session routing state (`packages/cli/src/review/routing.ts`)**:
  - Replace fixed `${file}.new` in `writeStart()` with `saveText()` (UUID temp files), and guard `reachBranch()`'s read-modify-write with `waiting(() => acquire(...))` so concurrent hooks/commands never lose reached branches or hit `ENOENT`.
- **Gate atomicity, priority serialization, fallback visibility & bounded `stopScope` (`packages/cli/src/ci/gate.ts`, `packages/cli/src/ci/gate-directory.ts`, `packages/cli/src/sys/supervise.ts`)**:
  - Make `Line.admit()` replace ticket files via atomic rename (`saveText()` or UUID temp + `renameSync`) instead of truncating in place.
  - In `blocked()`, count earlier waiting `priority` tickets (or serialize concurrent priority tickets by ticket number) so simultaneous `QUEST_GATE_PRIORITY=1` callers do not ignore each other's pending memory and OOM the host.
  - Emit a visible warning when `gateDirectory()` falls back to `tmpdir()`, or only fall back on expected unwritable-home cases instead of silently splitting host-wide admission across two directories.
  - Pass `timeout: 10_000` (matching `SYSTEMD`) to `spawnSync("systemctl", ["--user", "stop", unit], ...)` in `stopScope()` so a wedged user D-Bus cannot hang `finally` or `Line.tickets()` forever.
- **Tests**: unit tests in `packages/cli/test/` covering corrupt lock owner reclamation, `waiting()` timeout/abort diagnostics, `saveText()` `.tmp` cleanup, concurrent `reachBranch()` updates, atomic `Line.admit()`, concurrent priority-ticket memory accounting, and `stopScope()` timeout handling.

## Related

- [Add telemetry fetch timeouts, corrupt-file quarantine, and non-destructive auth handling](/quest/m0/reliability/telemetry-flush-timeouts-and-quarantine.md) - applies `saveText()` to telemetry cursors
- [Extract quest admit and split wait, setup, and hook into clean subcommands](/quest/m1/cli-redesign/subcommand-cleanup-admit-wait-setup-hook.md) - CLI subcommand split for `quest admit`
