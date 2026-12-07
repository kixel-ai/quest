# [S] Fast-fail and alert on runner environment failures in quest land watch

## Goal

Handle `cause: "environment"` and trusted runner/infrastructure failures (`ENOSPC`, read-only cache/Nix mounts, runner pre-checkout failures) distinctly in `quest land watch` so it stops blindly re-queuing unchanged PRs three times and stops handing them back with `"run /quest-iterate before picking it again"`, backing off the affected pick (and pausing the queue only on a trusted runner-health signal, never on ambiguous job symptoms that an ordinary PR failure can trigger).

Non-goals: fixing host-specific runner configurations (tracked in the host-configuration repository) or changing how genuine flaky tests are tracked and disabled.

## Plan

Decided 2026-12-07 (maintainer, `/quest-plan` after observing a private runner's read-only Nix fetcher-locks mount and a public runner's `ENOSPC` cause `quest land watch` to re-queue an unchanged PR 3 times and then tell the maintainer to run `/quest-iterate`):

- ✅ Classify runner/environment failures separately in `packages/cli/src/land-watch-fix.ts` and `packages/cli/src/land-watch.ts`, halting blind requeues and misdirected `/quest-iterate` handbacks while avoiding false queue-wide pauses on ambiguous PR failures.

Implementation notes:

- In `packages/cli/src/land-watch-fix.ts`, distinguish `cause === "environment"` from `flaky` and `base`:
  - Never treat ambiguous symptoms alone (such as an empty log from a timed-out job, or a filesystem error inside a PR's own test step) as a queue-wide runner outage.
  - Detect trusted pre-checkout / runner-harness environment failures (e.g., runner setup/Nix-shell failures before repo code executes, runner diag/step-summary `No space left on device`, read-only `/var/cache/github-runner-home/...`) or fixer `cause === "environment"`: allow at most one retry in case another healthy runner picks up the job, then back off the affected pick without consuming its flaky-requeue budget and without telling the user to run `/quest-iterate`.
  - Pause the queue watcher (and emit an alert) only on a trusted runner-health signal, such as repeated pre-checkout runner-harness failures across two unrelated PRs on the same runner or an explicit runner-health check failure.
- Surface the fixer's stderr tail cleanly whenever the fixer process exits non-zero (instead of opaque `fixer crashed (exit 1)` handbacks).
- Add unit tests in `test/land-fixer.test.ts` covering `environment` cause backoff without `/quest-iterate` handbacks, ensuring timed-out empty logs and in-test filesystem errors do not pause unrelated picks, queue-wide pause only on trusted runner-health signals, and non-zero fixer crash diagnostics.
