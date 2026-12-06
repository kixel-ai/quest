# [S] Fix the flaky test test-gate-test-ts-a-foreground-nested-gate-interrupts-each

## Goal

Fix `test/gate.test.ts a foreground nested gate interrupts each descendant once` so it passes reliably, or delete it, and remove its skip.
quest land watch disabled it after the land fixer judged it flaky in
more than one `merge_group` build.

Failing jobs:

- [Job 1](https://github.com/kixel-ai/quest/actions/runs/47587082641/job/145884531355)
- [Job 2](https://github.com/kixel-ai/quest/actions/runs/47587082641/job/145885352769)
- [Job 3](https://github.com/kixel-ai/quest/runs/145885382785)
- [Job 4](https://github.com/kixel-ai/quest/actions/runs/47622414586/job/145996235337)
- [Job 5](https://github.com/kixel-ai/quest/actions/runs/47622414586/job/145996585296)
- [Job 6](https://github.com/kixel-ai/quest/runs/145996599116)
