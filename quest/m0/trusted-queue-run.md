# [M] Trust a candidate's Queue check only from main's own run

## Goal

Kixel Quest's queue fast-forwards a base only on a `Queue` result that the base's own workflow produced for that candidate. A picked PR that edits its repository's queue workflow can no longer post a passing `Queue` on its candidate without building it.

## Plan

Decided 2026-12-01 (maintainer, `/quest-run`, [comment](https://github.com/kixel-ai/quest/pull/1119#issuecomment-7297758859)): ✅ accept the self-reported `Queue` gap in [Land Quest's own PRs through the Kixel Quest queue](/quest/m0/self-queue.md), as today's merge-group path already does, and close it here (rejected: building this before that PR lands; accepting the gap with no follow-up).

Today the queue matches a required check only by its name and app (`requiredChecks` in `packages/web/src/queue.ts`). GitHub loads a push workflow from the pushed commit's tree, so a candidate whose pick edits `.github/workflows/queue.yml` can post `Queue` as GitHub Actions without running the build.

Decided 2026-12-01 (maintainer, `/quest-run`, [comment](https://github.com/kixel-ai/quest/pull/1119#issuecomment-7298180203)): ✅ Kixel Quest ties the run it starts to the candidate commit, reads that run's own result, and posts the required check on the candidate itself (rejected: accepting the earlier plan, /quest-advice). A `workflow_dispatch` run's check suite belongs to the dispatched ref's commit, not the candidate's, so no check run of that run ever appears on the candidate, and a queue waiting for one would wait forever.

- After pushing a candidate, Kixel Quest dispatches the base's own `queue.yml` (`workflow_dispatch` at the base ref, passing the candidate's commit) and records the run id with the candidate's SHA. The dispatch API returns the run id with `return_run_details: true`. A dispatch that returns no run id fails the candidate. `queue.yml` drops its candidate `push` trigger, checks out the passed commit, and posts no `Queue` itself.
- It reads that run's own result by id: the run must be a `workflow_dispatch` run of the base's queue workflow `path` on the base ref, and its conclusion decides the candidate. No check on the candidate commit counts toward it, so a pick that edits the workflow cannot post a passing result.
- It then posts `Queue` on the candidate's commit as the Kixel Quest App, carrying the run's conclusion and linking the run. Main's ruleset requires `Queue` from the Kixel Quest App (`Integration` 5733688) instead of GitHub Actions, so `main` fast-forwards only to a commit holding Kixel Quest's own `Queue`. The queue stops waiting for a `Queue` check on the candidate and acts on the run's result instead. Giving up on the candidate cancels the recorded run by id.
- Keep it generic: any repository on the queue names its queue workflow the same way, so other repositories moving onto the queue get the same guarantee.
- Test the Worker against the fake GitHub: a passing `Queue` that GitHub Actions posts on the candidate, or a run of another workflow path, ref, or event, leaves the candidate waiting. The recorded run's success posts a passing `Queue` on the candidate, and its failure posts a failing one and drops the pick.

## Related

- [Land Quest's own PRs through the Kixel Quest queue](/quest/m0/self-queue.md) - adds the candidate push trigger this replaces
- [Kixel Quest CI runner](/quest/m1/ci/runner.md) - later dispatches queue builds to `quest host` machines directly
