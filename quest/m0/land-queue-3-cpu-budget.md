# [S] Keep land-queue-3's 8-PR bisect cases under the 10 s CPU budget

## Goal

`test/land-queue-3.test.ts`'s batch-and-bisect cases (from https://github.com/kixel-ai/quest/pull/1773) each stay well under `test/budget.ts`'s 10 s Linux CPU budget in the merge queue, so they stop failing `merge_group` builds and dropping unrelated PRs from the queue.

Non-goals: raising or exempting `CPU_BUDGET_MS` (rejected on https://github.com/kixel-ai/quest/pull/1773), or changing the queue's bisect behavior.

## Plan

Decided 2026-12-11 (maintainer, `/quest-run`): ✅ speed up or split the cases, keeping the 10 s budget (rejected: raising the budget). Ranked first in m0: it drops unrelated PRs from the queue.

- Evidence: [job 150267247433](https://github.com/kixel-ai/quest/actions/runs/48865416531/job/150267247433) failed https://github.com/kixel-ai/quest/pull/1833's `merge_group` build with `test spent 11500 ms of CPU, over its 10000 ms budget` on `a batch of 8 bisects to its one culprit, #1, ...` (14.7 s wall). `test/budget.ts` sums the process's and reaped children's CPU from `/proc/self/stat`, so the 6 serial git/CLI queue builds in one 8-PR case land near the cliff on an idle host (6.2 s at best) and cross it under queue load. The same job's wall times show setup dominating, not builds alone: a clean batch of 8 in one build took 8.1 s and an 8-PR backlog at `--batch-size 8` (one build) 5.3 s, against 8.4 s for eight builds at `--batch-size 1`; the 8-PR backlog cases (5.3-9.3 s) sit near the cliff too.
- Measure each case's CPU with `test/budget.ts`'s `spent()` before and after, the 8-PR backlog and clean-batch cases included, and cut where it goes, starting with fixture setup and per-build git/CLI spawns. Split a case only as a fallback: `drain()` runs one stateful queue, so a split needs a way to seed the later builds' queue state while keeping every asserted build sequence.
