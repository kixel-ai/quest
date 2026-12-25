# [M] Fix GitHub REST pagination ETag truncation, clock-skew drift, stale permission TTLs, and 100-item timeline windows

## Goal

Eliminate four silent forge-state accuracy bugs across `packages/github`, `packages/cli`, and `packages/land`: full-page ETag truncation on object-wrapped REST listings, host-vs-GitHub clock skew in `quest-land` and App read-token minting, stale `METADATA_TTL`/`RENAME_TTL` permission and rename reads, and unpaginated `last: 100` GraphQL timeline windows dropping manual dequeues and hold tokens.

Non-goals: replacing GitHub REST/GraphQL with a local mirror, or changing `quest next`'s auto-merge classification policy (owned by [next-auto-merge-and-signal-cache-truth.md](/quest/m0/reliability/next-auto-merge-and-signal-cache-truth.md)).

## Plan

- **Fix `settled()` for object-wrapped paginated REST endpoints (`packages/github/src/client.ts`)**:
  - Inspect paginated JSON object responses (`workflow_runs`, `jobs`, `check_runs`, `items`, or a single array-valued field paired with `total_count`) in `settled()`, comparing the extracted array length against `per_page` (and refusing to cache a full last page without `Link: rel="next"`), so `304 Not Modified` can never silently truncate >100 check runs, workflow runs, or jobs.
- **Use GitHub server time instead of raw host wall clock (`packages/github/src/client.ts`, `packages/land/src/land-watch.ts`, `packages/cli/src/pr/read-token.ts`, `packages/cli/src/pr/next/classify.ts`, `packages/github/src/idle.ts`)**:
  - Track the observed clock offset (`Date.parse(response.headers.get("date")) - deps.now()`) in `GitHubReader` (exposing a `serverNow()` helper) and use server-adjusted time for `watchPass`'s `since` cursor and `handle()`'s `UNLISTED` push grace in `land-watch.ts`, and for `minted.expiresAt <= serverNow` validation in `packages/cli/src/pr/read-token.ts`.
  - Anchor `landingStopped` clearance in `packages/cli/src/pr/next/classify.ts` to GitHub-assigned event timestamps (or a `headRefOid` change after `stopped.at`) rather than `idleSince`'s author-controlled `committedDate` capped at `updatedAt`.
- **Enforce fresh authorization reads and rename invalidation (`packages/cli/src/pr/claims.ts`, `packages/cli/src/pr/next/gather.ts`, `packages/github/src/client.ts`, `packages/cli/src/telemetry/send.ts`)**:
  - Honor `client.ts`'s documented invariant by revalidating `GET /repos/:owner/:repo` via ETag (`ttl: undefined`, zero quota cost on `304`) whenever callers act on `push` permissions (such as `upstream()` when called by `quest next` or write commands), keeping `METADATA_TTL` only for non-authorizing metadata lookups.
  - Bypass or invalidate `RENAME_TTL` cached entries when `send.ts` sees a `422` or unserved-repository mismatch so a renamed/transferred repository resolves immediately instead of dropping telemetry for up to 24 hours.
- **Prevent 100-item GraphQL timeline truncation (`packages/github/src/status.ts`, `packages/github/src/client.ts`, `packages/github/src/hold.ts`, `packages/github/src/files.ts`)**:
  - Split `REMOVED_FROM_MERGE_QUEUE_EVENT` and `AUTO_MERGE_DISABLED_EVENT` into their own `timelineItems(last: 100)` GraphQL alias separate from `ISSUE_COMMENT` in `LANDING_TIMELINE` (`status.ts`) so busy comment threads can never push a manual dequeue out of the window.
  - Paginate backwards (`before: pageInfo.startCursor`) on `LABEL_EVENTS` (`hold.ts`) and `ISSUE_COMMENT` ejections (`status.ts`) whenever `hasPreviousPage` is true and an active hold label or stop event was not found on the last page.
- **Verification**: add unit tests in `packages/github/test/`, `packages/cli/test/`, and `packages/land/test/` covering 100-item object-wrapped `304` handling, +/-15m and +2h host clock skew on `watchPass`/`UNLISTED`/`read-token`, stale permission revalidation, and >100 comment/label PRs retaining `landingStopped` and `heldPull`; run `just check` and `just test`.

## Related

- [Handle unknown auto-merge heads in quest next and invalidate signal caches on check arrivals](/quest/m0/reliability/next-auto-merge-and-signal-cache-truth.md) - sibling forge/queue-truth fixes in `next/classify.ts`, `signals.ts`, and `land-watch.ts`
- [Telemetry, experiment, and accounting accuracy](/quest/m0/accounting-accuracy/README.md) - sibling audit quests on telemetry and experiments
