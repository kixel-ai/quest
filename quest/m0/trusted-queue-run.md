# [M] Trust a candidate's Queue check only from main's own run

## Goal

Kixel Quest's queue fast-forwards a base only on a `Queue` result that the base's own workflow produced for that candidate. A picked PR that edits its repository's queue workflow can no longer post a passing `Queue` on its candidate without building it.

## Plan

Decided 2026-12-01 (maintainer, `/quest-run`, [comment](https://github.com/kixel-ai/quest/pull/1119#issuecomment-7297758859)): ✅ accept the self-reported `Queue` gap in [Land Quest's own PRs through the Kixel Quest queue](/quest/m0/self-queue.md), as today's merge-group path already does, and close it here (rejected: building this before that PR lands; accepting the gap with no follow-up).

Today the queue matches a required check only by its name and app (`requiredChecks` in `packages/web/src/queue.ts`). GitHub loads a push workflow from the pushed commit's tree, so a candidate whose pick edits `.github/workflows/queue.yml` can post `Queue` as GitHub Actions without running the build.

- After pushing a candidate, Kixel Quest dispatches the base's own `queue.yml` (`workflow_dispatch` at the base ref, passing the candidate's commit) and records the run's id with the candidate. `queue.yml` drops its candidate `push` trigger and checks out the passed commit.
- It accepts `Queue` on the candidate only from a check run whose workflow run is the recorded one (check run → `check_suite` → workflow run id and `path` on the base ref), and cancels that run by id when it gives up on the candidate.
- Keep it generic: any repository on the queue names its queue workflow the same way, so other repositories moving onto the queue get the same guarantee.
- Test the Worker against the fake GitHub: a `Queue` from an unrecorded run, or from a run of another workflow path or ref, leaves the candidate waiting.

## Related

- [Land Quest's own PRs through the Kixel Quest queue](/quest/m0/self-queue.md) - adds the candidate push trigger this replaces
- [Kixel Quest CI runner](/quest/m1/ci/runner.md) - later dispatches queue builds to `quest host` machines directly
