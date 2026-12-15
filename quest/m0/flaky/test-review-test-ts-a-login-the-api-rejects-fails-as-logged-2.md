# [S] Fix the flaky test test-review-test-ts-a-login-the-api-rejects-fails-as-logged

## Goal

Fix `test/review.test.ts a login the API rejects fails as logged out, whatever the status check said (host CLAUDECODE, rejected in turn on codex)` so it passes reliably, or delete it, and remove its skip.
quest land watch disabled it after the land fixer judged it flaky in
more than one `merge_group` build.

Failing jobs:

- [Job 1](https://github.com/kixel-ai/quest/actions/runs/47721910653/job/146311255914)
- [Job 2](https://github.com/kixel-ai/quest/actions/runs/47721910653/job/146311637169)
- [Job 3](https://github.com/kixel-ai/quest/runs/146311878441)
- [Job 4](https://github.com/kixel-ai/quest/actions/runs/49470569114/job/152289567653)
- [Job 5](https://github.com/kixel-ai/quest/runs/152290386851)
