# [S] Prepare review-sandbox for scheduled weekly and CLI-upgrade runs

## Goal

Make `just review-sandbox` (`test/live/review-sandbox.test.ts` + `test/live/agy-hooks.test.ts`) cleanly runnable from non-interactive host-configuration timers on signed-in Linux and macOS hosts (weekly and on Claude Code, Codex, or Antigravity CLI version changes): emit a concise summary naming each tested CLI's exact detected version and pass/fail status, exit non-zero cleanly when any required CLI control or sandbox confinement check fails (rather than silently skipping a broken or missing CLI on a signed-in host), cover macOS Seatbelt `agy` confinement, and note the automated cadence in [model-check.md](/quest/m1/model-check.md).

Non-goals: running `just review-sandbox` on GitHub-hosted runners or in `tier = "gate"` (it spends real CLI logins and usage); storing host timers, launchd/systemd units, or alerting config in this repository (tracked in host configuration).

## Plan

Decided 2026-12-07 (maintainer, `/quest-plan` of evals and pipeline confidence):

- **Execution home.** ✅ Drive automated weekly and CLI-upgrade runs from host-configuration timers on signed-in Linux and macOS hosts invoking `just review-sandbox`, while `quest` owns the non-interactive harness contract, CLI version reporting, and macOS Seatbelt coverage (rejected: recurring weekly `m1` quest burning agent sessions; `quest.toml` `weekly` task on self-hosted CI runners; keeping `review-sandbox` manual once per milestone). Why: signed-in workstations already hold the real Claude/Codex/Antigravity OAuth logins, host timers add zero agent-session overhead and page directly on failure, and catching sandbox regressions within a week (or immediately on CLI upgrade) closes the milestone-long blind spot.

Implementation notes:

- Inspect `test/live/review-sandbox.test.ts`, `test/live/agy-hooks.test.ts`, and `justfile`'s `review-sandbox` recipe:
  - Record and print each tested CLI's exact version (`claude --version`, `codex --version`, `agy --version`) and OS/arch in a concise summary (and optional JSON output path if helpful for host timers) so failure alerts immediately pinpoint which CLI upgrade regressed sandbox isolation.
  - Require an explicit mechanism for a host timer to declare its expected CLIs (e.g. `QUEST_SANDBOX_CLIS=claude,codex,agy` or `--clis ...`, defaulting to all three on scheduled runs unless narrowed by the host's timer config so a host intentionally omitting one CLI does not false-page) and fail loud (non-zero exit) whenever any expected CLI is missing/logged out or a control plant fails to fire, while still allowing interactive `-t <filter>` overrides when a developer tests one CLI locally.
  - Verify both Linux (`bwrap` / CLI flags + `agy-hooks.test.ts`) and macOS (Seatbelt confinement from `packages/cli/src/seatbelt.ts` plus Claude/Codex sandbox checks) pass cleanly under `just review-sandbox`.
- Update [model-check.md](/quest/m1/model-check.md) to note that `just review-sandbox` runs on the scheduled host cadence (keeping it as a check in `model-check.md` only when bumping pinned model IDs or verifying a new CLI).
- Host-side systemd/launchd timers and failure paging are tracked in host configuration (follow-up issue filed there).

Tests: unit tests (using fake CLIs) for version extraction and non-interactive failure reporting; live verification via `just review-sandbox` on Linux and macOS (SSHing to a macOS host for the macOS leg if started on Linux) confirming version summary output and clean exit code.

## Waiting

- Host configuration: the subscription proxy launcher starts but cannot find its client configuration under the live suite’s fresh `HOME` on macOS and Linux. Verify `claude auth status` with a fresh home and disposable profile, then run `QUEST_SANDBOX_CLIS=claude just review-sandbox` on both platforms without exposing host credentials to the fixture.
- Host configuration: verify `QUEST_SANDBOX_CLIS=codex just review-sandbox` on Linux after resolving the rejected login on the current test host.

## Related

- [Model check](/quest/m1/model-check.md) - previously the only place running `just review-sandbox`
