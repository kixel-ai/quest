# [S] Gate webhooks on admitted repositories and add server/cache rate limits

## Goal

Keep `kixel.quest` memory, disk, ClickHouse storage, B2 operations, and GitHub App rate limits strictly bounded to admitted repositories and reasonable request budgets by gating all webhook deliveries (including `installation`, `installation_repositories`, and `repository` lifecycle events) on allowlisted owners/admitted repositories with coalesced seeding, pre-checking `fetchTree` blob sizes via GitHub's Git Trees API plus concurrency/transfer caps, throttling `rejected` read-token evictions and `/ingest/pr-state` repo fan-out, binding `/ingest/ci` OIDC to immutable `repository_owner_id` with rate limits, and coordinating CLI + cache Worker bounds for anonymous `/tasks/lookup` requests — adding only O(1) in-memory checks on normal traffic.

Non-goals: altering the shared `mbx-public` R2 write trust tier across admitted public repositories (explicitly accepted as one shared public trust tier), or changing ClickHouse view schemas.

## Plan

Culprit: [#1412](https://github.com/kixel-ai/quest/pull/1412) (`handleWebhook` / `apply()` handling repository events and triggering `fetchTree()` without owner/admission gating) and [#2472](https://github.com/kixel-ai/quest/pull/2472) (unthrottled `rejected` token cache eviction on `readToken()`).

Decided 2026-12-25 (maintainer, `/quest-plan`, amended after review): ✅ gate all webhook events (including `installation`, `installation_repositories`, and `repository` deliveries, plus previous-owner transfers) on allowlisted owners / an O(1) in-memory admitted set and coalesce queued `seed()` runs in `tracker()`, inspect tree sizes via GitHub's Git Trees API instead of `git ls-tree -l` on blobless clones, add lightweight in-memory throttling on `rejected` evictions, `/ingest/pr-state` fan-out, and `/ingest/ci` OIDC (bound by `repository_owner_id`), and update the CLI (`task-cache-remote.ts`) alongside/before Worker enforcement so `429` degrades cleanly to a cache miss and anonymous batches stay within the Worker cap; ✅ accept shared `mbx-public` R2 cache across admitted public `main` branches (rejected: per-repo/per-org R2 prefix isolation for `mbx-public`; `git ls-tree -l` on blobless clones, which lazily fetches every blob one-by-one; enforcing Worker anonymous limits without updating CLI `429`/batch handling first).

Performance constraint:
- Maintain an in-memory `Set` of admitted `repository_id`s and allowlisted owners (populated at startup and refreshed on `seed()` / allowlisted lifecycle events) so webhook admission gating is an O(1) lookup with zero extra ClickHouse round trips per delivery.
- Coalesce concurrent/queued `seed()` triggers in `tracker()` (`packages/server/src/shared/repositories.ts`) so bursts execute at most one trailing seed instead of chaining unboundedly.
- Use GitHub's Git Trees API (`/repositories/{id}/git/trees/{sha}?recursive=1`) to verify blob counts and byte sizes in one REST call without downloading blob contents before running `fetchTree()`.
- Use lightweight in-memory token buckets / concurrency semaphores with bounded map sizes so normal host traffic incurs negligible overhead.

Implementation:

- **Admitted-only webhook gating & coalesced seeding (`packages/server/src/shared/webhook.ts`, `packages/server/src/refs.ts`, `packages/server/src/shared/repositories.ts`, `packages/server/src/main.ts`)**:
  - In `apply()`, gate repository-scoped events (`pull_request`, `pull_request_review`, `push`, `delete`, `release`, `workflow_job`, `workflow_run`, `issues`) on the in-memory admitted `repository_id` set (or `QUEST_INTERNAL_OWNERS`), returning `204` without writing or invoking `onRef` for unadmitted external installations.
  - Gate `installation`, `installation_repositories`, and `repository` deliveries on allowlisted account/owner logins (`QUEST_INTERNAL_OWNERS`, also admitting `repository` deliveries whose `repository.id` is already in the admitted set so transfers out of an internal owner still clean up admission state) before inserting `repository_names` or calling `config.seed()`.
  - Coalesce pending `seed()` calls in `tracker()` (`packages/server/src/shared/repositories.ts`) so at most one seed runs and at most one follow-up seed waits behind it.
- **Bounded `fetchTree()` (`packages/server/src/shared/github.ts`, `packages/server/src/shared/sync-tree.ts`)**:
  - Guard `fetchTree()` with a concurrency semaphore (e.g., max 4 concurrent checkouts) and a subprocess timeout.
  - Before cloning/checking out, read blob counts and sizes for `quest/` and `flake.lock` via GitHub's Git Trees API (rejecting truncated trees or trees exceeding generous caps such as 1 MiB per quest file / 32 MiB total), and enforce a hard transfer/disk cap on the `git fetch` subprocess.
- **Rate limits & fan-out bounds (`packages/server/src/shared/github.ts`, `packages/server/src/endpoints/pr-state.ts`, `packages/server/src/oidc.ts`, `packages/server/src/endpoints/ci.ts`)**:
  - `readToken()`: enforce a per-`(installation, repository)` cooldown (e.g., 30 s) on `rejected`-triggered cache evictions.
  - `answerPrState()`: bound distinct `repositoryId`s per request (e.g., max 25 distinct repos) and run `writerAccess` through a bounded concurrency pool (e.g., 8 in flight), reusing cached short-TTL `canPush` entries where safe.
  - `/ingest/ci` OIDC (`packages/server/src/oidc.ts`, `packages/server/src/endpoints/ci.ts`): authorize owners by immutable `repository_owner_id` (matching `packages/cache/src/auth.ts`), and add per-run / per-sender rate limits on CI posts.
- **Coordinated CLI + Worker anonymous `/tasks/lookup` bounds (`packages/cli/src/ci/task-cache-remote.ts`, `packages/cache/src/tasks.ts`, `packages/cache/src/index.ts`)**:
  - In `packages/cli/src/ci/task-cache-remote.ts` (shipped before or alongside Worker enforcement), treat HTTP `429` in `refused()` as `Unavailable` (gracefully degrading to local test execution instead of failing `quest test`), and use the smaller anonymous lookup batch cap when `auth === null`.
  - In `packages/cache/src/tasks.ts`, enforce the anonymous batch cap (returning `429` on rate-limit excess) and rate-limit or sample anonymous `reportLookup` writes to `task_cache_events`.
- **Tests (`packages/server/test/`, `packages/cache/test/`, `packages/cli/test/`)**:
  - Add tests verifying: unadmitted external webhook deliveries (including `installation` and `repository` bursts) return `204` without writing rows or chaining seeds; `tracker()` coalesces concurrent seeds; oversized `quest/` trees are rejected via the Git Trees API before running `git fetch`; repeated `rejected` calls hit cooldown; `/ingest/pr-state` enforces distinct-repo and concurrency bounds; `/ingest/ci` checks `repository_owner_id` and rate limits; CLI `task-cache-remote.ts` treats `429` as `Unavailable` and batches anonymous lookups within the Worker cap.

## Related

- [Split GitHub read-token broker auth and enforce writer checks across /ingest/*](/quest/m0/security/server-broker-split-and-ingest-auth.md) - enforces broker token separation and writer checks on the same server
