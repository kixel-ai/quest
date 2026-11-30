# [L] Automated alert and nightly triage agents

## Goal

When an alert incident opens in Kixel Quest (from `POST /alerts`, a failed scheduled/nightly/release GitHub run, a coalesced `quest.toml` nightly failure, or a failed deploy/smoke check), Kixel Quest automatically dispatches an `alert-triage` job on an enrolled `quest host` for the target repository. The triage agent investigates read-only first and either opens a reviewed fix PR for a high-confidence, localized, verified bug, opens a planned quest PR or inbox decision prompt for uncertain/risky/broad failures, or resolves/links transient and duplicate alerts with evidence. Repeat alert hits never spawn duplicate triage jobs, and notifications switch to severity-gated delivery (`critical` pages immediately plus triage; `warning`/nightly alerts triage first and page the human only on escalation or failure).

Non-goals: bypassing `/quest-review`, CI, or merge-card approval (fix PRs follow normal landing and earned low-risk rules), mutating live hosts or production services outside git, or reviving noisy statistical metric/benchmark auto-filers.

## Plan

Decided 2026-11-30 (maintainer, `/quest-plan`, see [alerts epic](/quest/m0/alerts/README.md)):

- ✅ **High-confidence fix boundary:** Triage agent investigates read-only first, then picks one of three outcomes (rejected: forbidding code PRs for runtime/host alerts; auto-merging alert fixes past the merge card):
  1. **High-confidence localized fix:** clear root cause, reproduced locally or verified against the failing test/log, small scoped diff with no consequential API, schema, infra, or security decision -> implement directly, run local checks and `/quest-review`, and open a PR citing `https://kixel.quest/a/<id>` in `## Caused by` so it enters the normal [complete loop](/quest/m1/complete.md) merge-card / earned-low-risk landing flow.
  2. **Uncertain, broad, or consequential issue:** open a planned quest PR or emit a structured inbox `PromptCard` ([agent prompts](/quest/m1/prompts.md)) containing root-cause diagnosis, affected files, and a recommended plan/options instead of guessing a fix.
  3. **Transient, already fixed, or duplicate:** link the existing open PR or quest, or resolve the incident with concrete evidence and stop.
- ✅ **Deduplication & loop guard:** Deduplicate by `(repository, fingerprint)` into one open incident with at most one active triage job; once an incident is linked to an open fix PR, quest PR, or inbox prompt, repeat hits attach silently without spawning another triage job until resolved or manually re-triaged (rejected: re-running triage on a cooldown while a quest or prompt stays open).
- ✅ **Severity-gated notifications:** `critical` alerts notify immediately (Discord now, [Web Push](/quest/m1/web-push.md) once live) AND dispatch triage; `warning`/nightly alerts dispatch triage first and notify the human only if triage escalates (inbox prompt, quest, failure, or stall/timeout), keeping auto-fixes quiet in the inbox and [daily digest](/quest/m1/digest.md) (with an optional Discord visibility log during transition) (rejected: paging immediately on every alert forever; suppressing immediate pages for critical production alerts).

Implementation notes:

- **Dispatch & job contract:**
  - Add `alert-triage` as a job kind in [jobs](/quest/m1/jobs.md), running on the operator's enrolled `quest host` in a fresh worktree of the alert's repository with the alert's structured payload (`/a/<id>.json`), recent log samples, and source URL (including GitHub workflow job logs fetched through the [forwarder](/quest/m1/forwarder.md) when the alert came from CI).
  - Enforce one active triage job per open incident at the database/DO level (`UNIQUE` active job per `alert_id`), mirroring `jobs.md`'s one-job-per-quest/PR invariant.
  - Give the alert page (`/a/<id>`) an explicit `"Re-triage"` button for cases where the operator wants a fresh pass after new evidence arrives.
- **Triage brief & guardrails:**
  - Ship the `alert-triage` brief in `assets/` (read-only investigation first: check open PRs, open quests, recent commits on the default branch, and logs before touching code; reproduce before fixing; escalate instead of guessing on ambiguous root causes, multi-PR work, infra/secret changes, or design decisions).
  - Require every triage fix PR to pass local checks and `/quest-review` before handing off to [complete loop](/quest/m1/complete.md), and to cite `https://kixel.quest/a/<id>` in `## Caused by` (with finder `canary` or `check`) so landing closes the incident and feeds [factory insight](/quest/m0/insight/README.md)'s escaped-bug metrics.
  - When a triage job stalls, errors, or times out without producing a PR, quest, or resolution, escalate the alert to an inbox prompt and notify the operator immediately so silent drops never happen.
- **Priority & headroom:**
  - Schedule `alert-triage` jobs using the same host headroom and AI-account admission rules as [start loop](/quest/m1/start.md), prioritizing `critical` alerts ahead of routine quest starts while respecting host saturation limits.
- **Retirement of manual nightly crons:**
  - Once live across installed repositories, retire the single-repo manual nightly T3 cron and per-repo `alert.yml` workflows.

Tests: with a stub harness, fake GitHub, and local Worker, verify a high-confidence nightly failure dispatches one `alert-triage` job that opens a reviewed fix PR linking `/a/<id>` and leaves the human unpaged until the normal merge card appears; a repeat alert hit while triage runs or while the fix PR is open attaches to the same incident and starts no second job; an ambiguous operational alert ends with an inbox `PromptCard` and sends an escalation notification; a `critical` alert notifies immediately AND dispatches triage in parallel; a stalled or failed triage job escalates to the operator; and a duplicate alert matching an existing open PR links that PR and resolves without opening a second PR.

## Required

- [Incoming alert hub, nightly run alerts, and Discord forwarding](/quest/m0/alerts/README.md) - alert store, deduplication, and CI-run alert intake
- [Agent prompts](/quest/m1/prompts.md) - structured inbox prompts and warm session resumes for escalated alerts
- [Complete loop](/quest/m1/complete.md) - takes triage-opened PRs through review, merge cards, and queue-drop fixes

## Related

- [Dashboard Web Push (PWA) notifications](/quest/m1/web-push.md) - native push delivery for critical alerts and triage escalations
- [Daily digest](/quest/m1/digest.md) - summarizes auto-fixed and resolved alerts without per-alert pings
- [Coalesced nightly runs and release merge queue](/quest/m1/ci/nightly-release.md) - emits coalesced nightly failures into the same triage loop
- [Isolated release and deploy sandboxes](/quest/m1/ci/deploy.md) - emits deploy and smoke failures into the same triage loop
