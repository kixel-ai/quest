# [S] Bound list and drill-down work as visibility data grows

## Goal

Growing visibility data leaves page rendering and drill-down work bounded under each endpoint’s paging contract.

## Plan

After the [dashboard PR](https://github.com/kixel-ai/quest/pull/1260) lands, inventory list-backed routes against its HTTP and ClickHouse tests. Reuse coverage for capped snapshots, their truncation flag, per-panel aggregate reads and benchmark continuations. At two dataset sizes with the same requested page size, count rendered rows and inspect the underlying result and query work. For a capped snapshot, advance through its local pages without another fetch and surface truncation. For server-paged lists, follow the continuation and compare the ordered union against the fixture, including ties. A drill-down must avoid rebuilding the report. Add only missing cases.

## Waiting

- Maintainer: The dashboard draft tests aggregate budgets and truncation. Should the remaining list and drill-down paths get a common growth test after the UI lands? ([issue 1293](https://github.com/kixel-ai/quest/issues/1293))
  - Cover the remaining paths (Recommended) - reuse the existing tests for visible rows, bounded queries and complete page traversal under each paging contract.
  - Close as covered by the dashboard draft - avoids a second suite but would leave unverified paths unless its landed tests demonstrate the two-size comparison.

## Required

- [Visibility web UI](/quest/m0/visibility/ui.md) - defines the list routes and their paging contracts.

## Closes

- [#1293](https://github.com/kixel-ai/quest/issues/1293)
