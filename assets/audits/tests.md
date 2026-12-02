# Test coverage audit

Goal: behavior that matters is tested and running in CI. (Test cost belongs to `cost`.)

Look for:
- **Gaps**: untested public functions and branches, ranked by failure impact (billing, auth, data loss) rather than percentage. Use CI coverage reports or measure once without committing tooling; note blind spots.
- **Unreachable tests**: test files/targets omitted from CI, skipped tests, env-gated suites, and CI steps masked by earlier failures.
- **Missing regression tests**: fixes merged since last run with no test changes.
- **Wall-clock tests**: sleeps or real-clock dependencies instead of mocked time.
- **Drifted mirrors**: handwritten mocks, fixtures, or models that diverged from what they mirror.

Add missing tests, fix wall-clock tests, and delete broken/redundant tests (noting what covers them) in this PR. Coverage needing new infrastructure is a follow-up issue. Record per-package coverage and measurement method as the next stub's baseline.
