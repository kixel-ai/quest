# [S] Trace a queue removal from the watcher to a fixer outcome

## Goal

After a conflict removal, an operator can tell whether the fixer is waiting, working, superseded, or finished with a fix or handback.

## Plan

On [PR 1180](https://github.com/kixel-ai/quest/pull/1180) the queue removed the head at 04:21:56 UTC on December 2. The watcher announced background work at 04:25:45. No fix or handback was posted before another writer pushed at 04:49:31. The incident alone cannot distinguish a full fixer slot, startup failure, collection failure or a competing push.

Correlate the removal, job and daemon log over that interval on the land host. In `land-watch-fix.ts`, `take` may wait for a slot and `collectAll` may set aside a job after failed collections. Exercise the evidenced path and restart with persisted state. Surface an actionable outcome once, including if posting the handback itself fails, and preserve a newer head.

## Waiting

- Maintainer: For issue [1228](https://github.com/kixel-ai/quest/issues/1228), should the unexplained conflict removal be reconstructed before changing watcher behavior?
  - Plan (Recommended) - The removal and missing handback are observable, but each plausible cause needs a different fix.
  - Close - Accept the existing daemon diagnostics and close the single incident.

## Closes

- [#1228](https://github.com/kixel-ai/quest/issues/1228)
