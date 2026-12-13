# [S] Fix the flaky test test-timed-out-after-300000ms

## Goal

Fix `test/review-gateways.test.ts an abort stops the reviewers turn and records no round: test timed out after 300000ms` so it passes reliably, or delete it, and remove its skip.
quest land watch disabled it after the land fixer judged it flaky in
more than one `merge_group` build.

Failing jobs:

- [Job 1](https://github.com/kixel-ai/quest/actions/runs/49098438222/job/151030770384)
- [Job 2](https://github.com/kixel-ai/quest/runs/151048175367)
- [Job 3](https://github.com/kixel-ai/quest/actions/runs/49139634980/job/151161308009)
- [Job 4](https://github.com/kixel-ai/quest/runs/151180603323)
