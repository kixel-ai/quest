# [S] Ship a reusable CI alert workflow targeting webhook receivers

## Goal

Provide one shared, reusable GitHub Actions workflow in `kixel-ai/quest` (`.github/workflows/ci-alert.yml`) that forwards scheduled, default-branch push, deploy, and release workflow failures to a webhook alert receiver (with optional Discord fallback), eliminating duplicated per-repository alert scripts and routing CI failures directly into automated remediation.

Non-goals: provisioning org secrets, runner tokens, or the alert receiver service itself (owned by host configuration).

## Plan

Decided 2026-12-22 (maintainer, `/quest-plan` factory audit): ✅ ship one reusable CI alert workflow in `kixel-ai/quest` targeting the unified `POST /alerts` contract, restricted to default-branch (`main`/`stable`) runs and allowing downstream receivers to auto-merge clean fixes once 2-seat `/quest-review` passes and no `Ask first` gate hits (rejected: keeping bespoke per-repo Discord alert scripts; forcing draft-only PRs on default-branch CI fixes).

Observed baseline (2026-12-22):
- Zero repositories currently forward GitHub Actions failures to the alert receiver; repositories either maintain custom Discord-only `alert.yml` scripts or let scheduled/push workflows fail silently (`Weekly`, `Smoke`, `Nightly`, `Valgrind`, `release-rs`, `Production smoke`).

Implementation:
1. **Reusable workflow (`.github/workflows/ci-alert.yml`):**
   - `on: workflow_call` accepting inputs (`run_id`, `alert_url`), reading the run's workflow, event, head repository, branch, and conclusion from the GitHub API rather than trusting the caller, and secrets (`ALERT_TOKEN`, optional `DISCORD_WEBHOOK`).
   - Run read-only (`permissions: { actions: read, contents: read }`) on a standard lightweight runner; fetch a bounded failure tail (`gh run view <run-id> --log-failed` truncated to 16 KiB) and POST `{source: "ci", key, title, repo, workflow, conclusion, ref, event, actor, url, body}` to `alert_url` with `Authorization: Bearer $ALERT_TOKEN` (never following redirects, 30s timeout).
   - Refuse any run whose event is `pull_request` or `pull_request_target`, or whose head repository is not the base repository, inside `ci-alert.yml` itself. A caller's `branches: [main]` filter matches the head branch name, so a fork's PR from a branch named `main` would otherwise forward attacker-written log text as a default-branch failure. This check is what lets a receiver treat these logs as coming from trusted code.
   - Key every alert `ci:<owner/repo, lowercase>:<workflow name>:<ref>`, the key the receiver already derives for CI alerts. `quest-land` sends the same key for a `red/` quest filed from a scheduled run ([its quest](/quest/m0/land-preflight-and-webhooks.md)), so one failed nightly opens one thread.
   - Require a `200`/`201` JSON `{action, threadId}` acknowledgement; on missing token or any non-ack response, fall back to posting a concise embed to `DISCORD_WEBHOOK` if provided so outages cannot silence alerts.
2. **Documentation:** Document the caller snippet and expected `workflow_run` trigger filter (`main`/`stable` schedules, pushes, releases, deploys; ignoring cancelled/skipped runs) in `docs/github-actions.md`.
3. **Verification:** Validate workflow YAML and unit-test the payload/fallback helper script in `test/`, including a refused fork run whose head branch is `main`. Run `just check` and `just test`.

## Related

- [Add quest-land preflight checks, failure attribution, and drop/red-quest alert webhooks](/quest/m0/land-preflight-and-webhooks.md) - emits queue-drop and red-suite alerts to the same receiver
- [Add /ingest/alerts telemetry and remediation funnel visibility on kixel.quest](/quest/m1/alert-telemetry-ingest.md) - tracks CI alert remediation outcomes
