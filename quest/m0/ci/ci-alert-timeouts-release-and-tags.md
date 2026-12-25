# [S] Handle timeout cancellations, protected release branches, and tag Discord alerts in ci-alert.yml

## Goal

Close the remaining gaps in `.github/workflows/ci-alert.yml` and `scripts/ci-alert.ts` so repositories with custom alert scripts (`moq-dev/moq`, `kixel-ai/rind`, `moq-dev/moq.dev`, `kixel-ai/rust2`) can delete their bespoke alert workflows and scripts and use `ci-alert.yml` as the single alert implementation: alert on job time-limit cancellations ([#2494](https://github.com/kixel-ai/quest/issues/2494)), accept protected `release` branches ([#2530](https://github.com/kixel-ai/quest/issues/2530)), and route failed tag-push runs directly to Discord without forwarding untrusted tag logs to the alert receiver.

Non-goals: forwarding tag-run logs to the alert receiver (which acts on logs as landed-branch output), admitting arbitrary caller-named unprotected branches, or editing downstream repositories in this PR.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` after cross-repo audit and brainstorm): ✅ close [#2494](https://github.com/kixel-ai/quest/issues/2494) and [#2530](https://github.com/kixel-ai/quest/issues/2530) AND allow verified tag-run failures to fall back to short Discord-only embeds without receiver log forwarding (rejected: fixing only `#2494`/`#2530` and leaving custom tag-release Discord scripts in `moq`; deferring both issues to `/quest-import`).

Implementation:

- **Job time-limit cancellations (`scripts/ci-alert.ts`, `.github/workflows/ci-alert.yml`, `.github/workflows/alert.yml`, [#2494](https://github.com/kixel-ai/quest/issues/2494))**:
  - Grant `checks: read` in `.github/workflows/ci-alert.yml`, update Quest's own in-repo caller `.github/workflows/alert.yml` in the same PR (grant `checks: read` and add `"cancelled"` to its `conclusion` filter so GitHub does not reject the workflow at startup for exceeding caller permissions), and document in `docs/github-actions.md` that every downstream caller must add `checks: read` in the same PR that bumps its `ci-alert.yml` pin.
  - When `run.conclusion === "cancelled"`, list the run's cancelled jobs (`GET actions/runs/${id}/jobs?per_page=100`, paginated) and inspect each cancelled job's check-run annotations (`GET check-runs/${job.id}/annotations?per_page=100`, paginated) for `"has exceeded the maximum execution time of "` (covering both `timeout-minutes` and GitHub's 360-minute hosted limit).
  - If any cancelled job matched that annotation, emit an alert with `conclusion: "timed_out"` (or when annotation lookup fails, fail-safe by still alerting so API errors never silence a hung nightly/release); if all cancelled jobs were checked cleanly with no timeout annotation (manual/concurrency cancel), return `null` and skip alerting.
- **Protected `release` branch (`scripts/ci-alert.ts`, [#2530](https://github.com/kixel-ai/quest/issues/2530))**:
  - Beside `main` and `stable`, allow `ref === "release"` when GitHub reports the `release` branch as protected (`GET branches/release` returns `protected === true`). Refuse an unprotected or missing `release` branch, keeping the receiver's landed-code trust boundary intact.
- **Tag-run Discord-only alerts (`scripts/ci-alert.ts`)**:
  - When `ref` is not `main`, `stable`, or protected `release`, check whether `GET git/ref/tags/${encodeURIComponent(ref)}` exists in `run.repository` and resolves (directly or via annotated tag dereference) to `run.head_sha` (still requiring `run.head_repository?.full_name === repo` and `EVENTS.includes(run.event)`).
  - Mark verified tag runs as Discord-only: never POST them (or their logs) to `ALERT_URL`; send only the short Discord embed (workflow, ref, conclusion, URL) via `DISCORD_WEBHOOK` (failing if `DISCORD_WEBHOOK` is unset, matching existing Discord fallback behavior).
  - Refuse any run whose `ref` is neither `main`, `stable`, protected `release`, nor a matching tag in `run.repository`.
- **Docs & tests (`docs/github-actions.md`, `scripts/ci-alert.test.ts`)**:
  - Update the documented caller workflow in `docs/github-actions.md` (`checks: read` permission, `cancelled` in the `conclusion` filter, and notes on `release` branches and tag-release workflows).
  - Expand `scripts/ci-alert.test.ts` covering: cancelled run with timeout annotation (alerts as `timed_out`), cancelled run without timeout annotation (returns `null`), cancelled run with annotation API failure (alerts fail-safe), protected `release` branch (forwards to receiver), unprotected `release` branch (refused), lightweight and annotated tag runs matching `head_sha` (Discord-only, zero calls to `ALERT_URL` and no log fetch), and tag mismatch / arbitrary branch (refused).
- **Verification**: `just check` and `just test` (including `scripts/ci-alert.test.ts`, `actionlint`, and `zizmor`).

## Closes

- [#2494](https://github.com/kixel-ai/quest/issues/2494)
- [#2530](https://github.com/kixel-ai/quest/issues/2530)

## Related

- [Unified Nix-backed CI runner, flake helper, and shared workflows](/quest/m0/ci/README.md)
