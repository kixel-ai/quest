# [S] Send run_id or candidate_sha on quest-land queue alerts

## Goal

Include `run_id` or `candidate_sha` on `quest-land`'s `queue` alert payloads so the alert receiver (`t3-alerts`) can verify failed check runs against GitHub and deduplicate replayed drops from new ones across a 14-day window, and update the alert contract example in `docs/merge-queue.md`.

Non-goals: changing non-`queue` alert sources (`red_suite`, `landing_check`), altering alert threading keys (`queue:<repo>:<number>`), or changing `t3-alerts` itself (already updated in `kixel-ai/dotfiles#1647`).

## Plan

- **Alert schema (`packages/land/src/land-alerts.ts`)**:
  - Extend `Alert` with optional `run_id?: number` and `candidate_sha?: string` fields (serialized only when defined so non-queue alerts stay unchanged).
  - For `queue` alerts raised by `Alerts.drop(...)`:
    - When `reason` is `failed_checks` or `checks_timed_out`: include `run_id` (the candidate's failed workflow run ID from the failing check/job) when available, or otherwise `candidate_sha` (the commit SHA the queue actually built, which GitHub shows failed). Never send a constant or placeholder.
    - When `reason` is `caused_by`: include `candidate_sha` set to the ejected PR's head (`entry.head`, which `refuse()` at `packages/land/src/land-queue.ts:836-842` marks with a failed `quest land` check run) and omit `run_id` — `caused_by` ejects in `preflight`/`assemble` before any candidate commit or workflow run exists.
    - When `reason` is `merge_conflict` or `unanswered_signal`: include `candidate_sha` set to the PR's current head SHA, and omit `run_id`.
  - For `restore_refused` in `packages/land/src/land-queue.ts` (`quarantine`): include `candidate_sha` set to the PR's current head SHA (matching GitHub's `headRefOid`) and omit `run_id`.
- **Plumbing candidate SHA and failed run ID (`packages/land/src/land-recovery.ts`, `packages/land/src/land-watch.ts`, `packages/land/src/land-queue.ts`)**:
  - Carry the candidate build SHA and failed workflow run ID from the queue removal/check-failure record into `handBack` (`packages/land/src/land-recovery.ts`) and `Alerts.drop(...)`, ensuring persisted `alerts.json` entries keep the exact drop value across daemon restarts.
- **Docs (`docs/merge-queue.md`)**:
  - Document the optional `run_id` and `candidate_sha` fields and update the JSON payload example under the `--alert-url` section.
- **Tests (`packages/land/test/`)**:
  - Add unit tests covering each `queue` alert event (`failed_checks` with and without a workflow `run_id`, `checks_timed_out`, `caused_by`, `merge_conflict`, `unanswered_signal`, and `restore_refused`), asserting exact `run_id` / `candidate_sha` presence and absence and persistence across `alerts.json` reloads.
  - Run `just check` and `just test`.

## Closes

- [#2678](https://github.com/kixel-ai/quest/issues/2678)
