# Correct PR state and routing coverage in ClickHouse

## Goal

An older open event cannot resurrect a merged PR, and cost reports can account for sessions that have no routing pick.

## Plan

The [ClickHouse schema and views](https://github.com/kixel-ai/quest/pull/1165) introduced two independent reporting gaps. Verify state on the webhook surface and session attribution on the query surface. This epic owns the issue until both outcomes are accounted for.

## Waiting

- Maintainer: Should the two ClickHouse regressions be imported together with independently landable fixes? ([issue 1235](https://github.com/kixel-ai/quest/issues/1235))
  - Import both (Recommended) - same-second PR ordering and missing session costs affect different views and can be validated independently.
  - Import only PR ordering - prevents false open claims but keeps unrouted spend and outcomes absent.
  - Drop the import - avoids changing query results but leaves both known reporting gaps.

## Closes

- [#1235](https://github.com/kixel-ai/quest/issues/1235)
