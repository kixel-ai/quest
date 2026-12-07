# [S] Fast-fail and alert on runner environment failures in quest land watch

## Goal

Handle `cause: "environment"` and deterministic runner/infrastructure failures (`ENOSPC`, read-only cache/Nix mounts, runner startup failures) distinctly in `quest land watch` so it stops blindly re-queuing unchanged PRs three times and stops handing them back with `"run /quest-iterate before picking it again"`, instead pausing or alerting on the runner fault without blaming the PR.

Non-goals: fixing host-specific runner configurations (tracked in the host-configuration repository) or changing how genuine flaky tests are tracked and disabled.

## Plan

Decided 2026-12-07 (maintainer, `/quest-plan` after observing a private runner's read-only Nix fetcher-locks mount and a public runner's `ENOSPC` cause `quest land watch` to re-queue an unchanged PR 3 times and then tell the maintainer to run `/quest-iterate`):

- ✅ Classify runner/environment failures separately in `packages/cli/src/land-watch-fix.ts` and `packages/cli/src/land-watch.ts`, halting blind requeues and misdirected `/quest-iterate` handbacks.

Implementation notes:

- In `packages/cli/src/land-watch-fix.ts`, distinguish `cause === "environment"` from `flaky` and `base`:
  - Allow at most one quick retry when a different healthy runner might pick up the job, or detect deterministic runner-host errors (`No space left on device`, `Read-only file system`, missing/empty failed step logs from startup crashes) directly before spawning the LLM fixer.
  - When a failure repeats with `cause === "environment"`, do not consume the PR's flaky-requeue budget and do not tell the user to run `/quest-iterate`; instead surface a clear runner-environment diagnostic on the PR (and via the daemon's alert/log channel) and back off watching the queue until the runner recovers or a manual retry is triggered.
- Also log the fixer's stderr tail cleanly whenever the fixer process exits non-zero (instead of opaque `fixer crashed (exit 1)` handbacks).
- Add unit tests in `test/land-fixer.test.ts` covering `environment` cause handling, deterministic runner-error detection, and non-zero fixer crash diagnostics.
