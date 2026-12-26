# [M] Collapse HoldOwnerships GraphQL sweep into PullStates in packages/github

## Goal

Eliminate the redundant second `HoldOwnership` / `HoldOwnerships` GraphQL sweep during `pullRequestStatus()` and `pullRequestStatuses()` by selecting the few non-overlapping hold fields directly inside `PullStates` (`stateOf` / `STATUS`), cutting GraphQL round-trips and closing the cross-query head-drift race window between PR state and hold ownership reads.

Non-goals: changing write-side `readSnapshot()` used by CLI hold/ready/land mutations (which also needs repository label IDs and `viewerCanLabel`), modifying `readSignals()` / `readActivity()` or its `ChangedWhileReading` head-drift check, altering `Status` output semantics, or replacing the server-side PR snapshot cache ([server-pr-snapshot-cache.md](/quest/m1/scaling/server-pr-snapshot-cache.md)).

## Plan

- **Select non-overlapping hold fields once in `stateOf` (`packages/github/src/status.ts`, `packages/github/src/hold.ts`)**:
  - Today `pullRequestStatus()` and `pullRequestStatuses()` execute `PullStates` (`stateOf` / `STATUS`) and then immediately execute `HoldOwnership` / `HoldOwnerships` (`readSnapshot` / `readSnapshots` in `packages/github/src/hold.ts`), which re-fetches `number`, `isDraft`, `body`, `author`, `baseRepository`, `id`, `url`, `state`, `baseRefName`, `headRefName`, `headRefOid`, `mergeStateStatus`, `reviewDecision`, `mergeQueueEntry`, and `autoMergeRequest` solely to add `updatedAt`, `labels(first: 100)`, `${LABEL_EVENTS}`, and `claim: commits(first: 1)`.
  - Add `updatedAt`, `labels(first: 100) { nodes { name } }`, `${LABEL_EVENTS}`, and `claim: commits(first: 1) { nodes { commit { oid } } }` to `stateOf()` in `packages/github/src/status.ts`, verifying total requested connection nodes per query and adjusting `STATE_CHUNK` if necessary so batched `PullStates` queries remain safely within GitHub's GraphQL node/point limits.
  - Export a pure `readHoldFromNode` extractor in `packages/github/src/hold.ts` that reads hold facts, starter-hold metadata, and `HeldPull` directly from the `PullStates` PR node, still calling `readHoldEvents()` when pagination back past 100 label events is required and calling the REST `/issues/<N>/events` endpoint only when an open PR actually carries an active hold label needing its `eventUrl`.
- **Remove cross-query snapshot plumbing from `Known` (`packages/github/src/status.ts`)**:
  - Remove the `readSnapshots(github, pulls)` sweep from `pullRequestStatuses()`, derive `ended` (`abandoned(...)`) directly from the `PullStates` nodes, and delete the `known.snapshot` handoff and `known.snapshot.head !== head` reread branch in `pullRequestStatus()` (since state and hold labels now come from the exact same GraphQL PR node).
  - Keep `readSnapshot()` in `packages/github/src/hold.ts` focused on write-side callers that need `repositoryNode`, `labelIds`, `isMergeQueueEnabled`, and `viewerCanLabel`; delete `readSnapshots()` if no caller remains.
- **Verification**:
  - Add/update tests in `packages/github/test/` verifying `pullRequestStatus` and `pullRequestStatuses` issue zero `HoldOwnership` / `HoldOwnerships` GraphQL operations, preserve hold-event pagination beyond 100 timeline events, preserve `eventUrl` enrichment for active holds, and keep `starterHold`, `awaitingPick`, and `abandoned` hold behavior identical.
  - Run `just check` and `just test`.

## Related

- [Server-side PR snapshot cache](/quest/m1/scaling/server-pr-snapshot-cache.md) - calls `pullRequestStatuses` on refresh and directly benefits from dropping the duplicate `HoldOwnerships` sweep
- [Move CLI GitHub reads to App tokens and non-GraphQL writes to REST](/quest/m0/scaling/cli-app-reads-and-rest-writes.md) - reduces CLI GitHub quota pressure alongside this query consolidation
