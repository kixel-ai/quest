# [M] Take over PR holds whose session has ended

## Goal

When the session holding a PR has provably ended, `/quest-run` takes the PR over and continues it without asking. When that cannot be proven, it asks as it does today.

Non-goals: expiring holds by age, or taking over a hold that belongs to a live session or another person.

## Plan

Decided 2026-12-21 (maintainer, `/quest-plan`): ✅ take over automatically only when the recorded session is confirmed ended (rejected: always asking; not tracking owners). This narrows the rule that taking over a stale hold is the user's choice.

- `quest start` and `quest iterate` save the hold locally with the session process's ID and `processStart` identity (`packages/cli/src/gate.ts`), which survives PID reuse and reboots, as agent admission does. They send the owner with their other telemetry, best effort: a failure leaves the owner unknown and never blocks the hold.
- `quest iterate <pr> <token>` makes the calling session the owner, so a hold handed to a worker outlives the coordinator that took it. A session that hands off a token records the hold as unknown until the worker does this.
- `quest records flush`, which already runs hourly and on hooks, reports a saved hold as gone when that process no longer exists. This covers crashes and reboots, which fire no SessionEnd hook. Releasing a hold drops its record.
- Record no process where one serves several sessions, as a shared Codex app server does. Those holds stay unknown and keep asking.
- `quest iterate --takeover-ended` takes a hold only when the server says its newest owner is gone, the sender is the same person, and the hold is still current: the label event is the latest, or for a starter hold, the PR is still a draft its starter holds on the same claim commit. Any other answer, including no query token on this host, refuses with the reason. The old token stops working, as on any takeover, so a session resumed later is refused.
- Report the previous session's host and session ID, so unpushed work in its checkout can be found. Never delete or touch that checkout.
- Split `idleReason: held` into `held` and `abandoned`.
- `assets/skills/run.md` and the guide's Coordination section: use `--takeover-ended` on `abandoned` PRs and keep asking about other stale holds.
- Verification: tests for a live, exited, rebooted, and PID-reused owner, a coordinator that exits after handing its token to a live worker, a starter hold, a shared process, another person's hold, and a re-held PR, plus one live takeover of a session killed on another host.

## Required

- [Accept PR hold owners on the ingest server](/quest/m0/idle-prs/hold-owner-ingest.md) - the server must accept the entry before a CLI sends it
- [Report how long and why a PR is idle](/quest/m0/idle-prs/show-idle-reason.md) - adds the field this splits
