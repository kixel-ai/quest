# [S] Fix the flaky test test-gate-test-ts-gate-accepts-a-deadline-before-the-command

## Goal

Fix `test/gate.test.ts gate accepts a deadline before the command and passes its own 124 through` so it passes reliably, or delete it, and remove its skip.
quest land watch disabled it after the land fixer judged it flaky in
more than one `merge_group` build.

Failing jobs:

- [Job 1](https://github.com/kixel-ai/quest/actions/runs/47697501082/job/146233733644)
- [Job 2](https://github.com/kixel-ai/quest/actions/runs/47697501082/job/146236024387)
- [Job 3](https://github.com/kixel-ai/quest/runs/146236099370)
- [Job 4](https://github.com/kixel-ai/quest/actions/runs/47840684674/job/146703209859)
- [Job 5](https://github.com/kixel-ai/quest/actions/runs/47840684674/job/146704443283)
- [Job 6](https://github.com/kixel-ai/quest/runs/146704487763)
