# [S] Seed newly admitted repositories automatically

## Goal

Every repository newly admitted to the App gets one full `syncTree` in the background, retried hourly until it completes, so no manual seed is needed. Non-goals are periodic re-sync of seeded repositories, re-syncing withdrawn/suspended then readmitted repositories (manual `kixel-quest-sync-tree` remains the remedy), and any schema change.

## Plan

Decided 2026-12-23 (maintainer, `/quest-import`): ✅ Plan `[S]` background full `syncTree` for newly admitted repositories with no `issue_seeds` row (rejected: issues-only background seed, close).

This fits [the visibility reset](/quest/m0/visibility/README.md)'s no-reconcile-cron rule: it runs one initial seed for repositories with no `issue_seeds` row and never re-syncs seeded repositories. Re-runs on partial failure are already safe (`version: 0` on seeded `claim_branches`, `pulls` ranked by `updated_at`), and required App permissions (`checks`, `statuses`, `contents`, `issues`, `pull_requests` read) are already granted.

Implementation:

1. **Inject dependencies into `syncTree` (`packages/server/src/shared/sync-tree.ts`):**
   - Refactor `syncTree` to accept `db` and `gh` instead of reading them from environment variables; keep the `import.meta.main` CLI entry point constructing them from env.
   - Allow background callers to pass `(repositoryId, installationId)` directly (or resolve via `owner/repo` from the CLI) so the worker reads `/repositories/<id>` without a name-lookup race.
2. **Commit `issue_seeds` at the end (`packages/server/src/shared/sync-tree.ts`):**
   - Record `began` *before* fetching open issues, then write `seedIssues(db, self.id, began, issues)` at the end of `syncTree` (and before the empty-repository early return).
   - Preserves `ui_open_issues` ordering (deliveries at or after `began` still win) while ensuring a mid-sync failure leaves no `issue_seeds` row and retries on the next sweep (avoiding the `#2292` partial-state bug).
3. **Background single-flight worker (`packages/server/src/shared/repositories.ts`, `packages/server/src/main.ts`):**
   - After each admission sweep (boot, hourly, and `repository` / `installation` / `installation_repositories` webhooks), schedule a background single-flight worker following the `schedule()` / `start()` pattern in `packages/server/src/culprits.ts`.
   - Query admitted repositories (`app_repositories FINAL WHERE admitted`) with no `issue_seeds` row and run `syncTree` sequentially (one repository at a time).
   - Never await the worker inside `/webhooks/github`. Log one repository's failure without blocking the rest; failed repositories retry on the next hourly sweep.
4. **Fresh installation tokens (`packages/server/src/shared/github.ts`, `packages/server/src/shared/sync-tree.ts`):**
   - Mint fresh installation tokens (`fresh = true` via `githubApp.token` in `packages/protocol/src/github-app.ts`) for `syncTree`, `openIssues`, `claimToken`, `queued`, and `tagCommit` (or pass freshly minted scoped tokens) so a token cached before an installation's repository scope changed cannot 404 on a newly admitted repository.
5. **Docs and comments (`docs/telemetry.md`, `packages/server/src/shared/github.ts`):**
   - Update the "once per repository before webhook cutover" paragraph in `docs/telemetry.md` to reflect automatic initial seeding on admission (with `kixel-quest-sync-tree` remaining for manual re-seeds).
   - Update the `"Only sync-tree…"` comments on `claimToken` and `openIssues` in `packages/server/src/shared/github.ts`.
6. **Tests (`packages/server/test/`):**
   - Reuse the tracker harness in `packages/server/test/identity.test.ts` and issue-delivery helpers in `packages/server/test/webhook.test.ts` to cover:
     1. an unseeded admitted repository syncs once;
     2. an already-seeded repository is skipped;
     3. a mid-sync failure leaves no `issue_seeds` row and retries on the next sweep;
     4. an empty repository is marked done with an `issue_seeds` row;
     5. admission webhooks return without awaiting `syncTree`;
     6. an issue changed during listing keeps the newer webhook state.

## Closes

- [#2366](https://github.com/kixel-ai/quest/issues/2366)

## Related

- [Pivot kixel.quest to a ClickHouse visibility and metrics layer](/quest/m0/visibility/README.md) - one-time initial seed of unseeded repositories without re-syncing seeded ones
