# [S] Show task cache hit rates and saved time on /factory

## Goal

`/factory` shows how much CI and dev time the task result cache saves: per repository and per task, the hit rate of `POST /tasks/lookup` and the estimated wall seconds its hits saved (each hit's recorded `seconds`), and it flags tasks whose hit rate stays poor across many lookups, such as one whose digest reads a file every run changes.

## Plan

Remainder of the task result cache quest, whose endpoints landed in `packages/web/src/tasks.ts`; split off so the endpoints landed whole first.

- Count at the Worker, not the client: every lookup already names each unit and whether it hit, and each hit carries the seconds its producing run took. Add daily rollup rows per repository, task, and system (lookups, hits, hit seconds) in D1, written once per lookup request, and read them on `/factory` without scanning raw logs. Take the next free migration number after checking open PRs, and keep it additive.
- Label saved time as an estimate from the producing run; it is wall time, not CPU.
- Show only repositories the viewer can read, as the rest of `/factory` does.
- Align with [Server views](/quest/m0/host-metrics/server-views.md), which plans opted-in client-side savings (`hit-local` vs `hit-remote`): keep these server-side counts as the remote cache's own view, and leave client-reported savings to that quest.

Tests: lookups with mixed hits and misses roll up per repository, task, and day; `/factory` renders the hit rate and estimated saved seconds and flags a task with many lookups and no hits; a viewer sees no repository they cannot read.

## Related

- [Share task results across hosts](/quest/m0/ci/task-cache-remote.md) - the client whose lookups these count
- [Server views](/quest/m0/host-metrics/server-views.md) - client-reported cache savings on the same page
