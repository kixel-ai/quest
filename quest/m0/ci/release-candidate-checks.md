# [M] Every release candidate runs its release checks

## Goal

Nothing ships until the repository's release checks pass on the exact commit that ships. The release checks are one reusable workflow each repository owns, `release-checks.yml`: its nightly suites, excluding interop and weekly suites, targeted at about 20 minutes on our runners with aggressive caching. Every release path runs it:

- **A pull request that is a release**, by source (release-plz's `release-plz-*` into `main`) or by target (a `main -> release` promotion, or a backport into `release`): when the merge queue picks it, the queue builds it alone, as its own candidate, on a release-candidate ref the repository's queue workflow builds with `release-checks.yml` beside its gate. `kixel.quest release` reports on that candidate commit, passing only when that run passed, so the queue lands it only then, as that exact commit; "run the nightly after hitting the merge button".
- **A direct cut** (a cron, tag, or dispatch publish): the publish workflow calls `release-checks.yml` on the commit it publishes and publishes only when it passes. When that commit is a release candidate the queue already landed, such as release-plz publishing the commit its pull request landed as, the publish job instead verifies the evidence on that exact SHA and does not rerun the checks: a passing `kixel.quest release` whose output says it was a release pick and names the passing `Release checks` run it read. An ordinary candidate's or a pull request head's passing check says "not a release" and is no evidence, so a cut of any other commit runs `release-checks.yml`.

A release no longer reads scheduled runs: batches ([nightly batch](/quest/m0/ci/nightly-batch.md)) are signal only. This repository adopts it: `release.yml`'s daily cut runs its release checks before it builds and publishes.

Non-goals: making the release checks fast in each repository, which each repository plans itself; a hard time limit on them.

## Plan

Decided 2026-11-30 (maintainer, `/quest-plan` of the cross-repo CI plan): ✅ enforce now by requiring this check on every base a release lands on (host configuration plans the rulesets), before the `release` queue in [nightly-release](/quest/m1/ci/nightly-release.md) replaces it. That plan's "a red nightly task blocks release" is superseded below: a red release check blocks release, and a red batch, interop, or weekly suite does not.

Decided 2026-12-01 (maintainer, settling the per-repository plans, superseding the 2026-11-30 choice that releases publish only a commit whose scheduled nightly passed):

- ✅ Every release candidate runs the release checks itself, including a release-plz pull request in the `main` queue and a backport in the `release` queue (rejected: releasing only a commit a scheduled batch found green, which scoped batches carry across commits and which a release-plz bump commit or a backport tree never gets; running every backport's checks outside the queue).
- ✅ The release checks exclude interop and weekly suites, which stay signal (rejected: gating on interop, whose failures are often another implementation's).
- ✅ Aim the release checks at about 20 minutes on self-hosted runners with aggressive caching, without a hard limit; each repository plans its own cuts, sharding, and native hardware in place of emulation (rejected: a hard 20-minute gate; running the full nightly unchanged).

Implementation notes:

- `RISK.md`'s `## Releases` lists source-branch patterns today (`packages/web/src/release.ts`, `isRelease`), so a promotion or a backport gets the passing "not a release" result. Keep source matching and add a target selector to its grammar, so a pull request is a release when either its source or its target matches.
- The queue builds a release pick alone, never batched with other picks, so a red release check drops only the release, and pushes it to a release-candidate ref under a dedicated prefix, `quest-release/<base>/`, apart from ordinary candidates' `quest-queue/<base>/` so runner guards and the candidate-ref ruleset can tell them apart, that both queues share (the Worker's queue in `packages/web/src/queue.ts` and the CLI's own queue in `packages/cli/src/land-queue.ts`). The repository's queue workflow calls `release-checks.yml` as a reusable workflow on pushes to that ref, and one aggregate job after it, `Release checks`, succeeds only when every called job succeeded. A release candidate's build timeout is the repository's own, longer than its gate's, set beside the release patterns.
- A repository whose base still lands through GitHub's merge queue, which checks the pull request before admission, or through ordinary pull requests, moves that base to a Quest queue before it requires the check; host configuration requires it per base only then.
- A release candidate is built as the final commit, including the merge commit a `main -> release` promotion needs, and lands by fast-forwarding the base to that exact SHA under a lease, in both queues. The CLI queue's merge-API path, which makes a new commit with the same tree, is not used for release picks, so the shipped SHA is the tested one.
- `kixel.quest release` reports on candidate commits, where both queues wait for required checks: a release candidate's check passes only on an explicit `success` of the queue run's `Release checks` job on that commit, and fails when it failed, was cancelled, or was skipped; any other candidate's passes at once with output saying it is not a release. A release candidate's output names the `Release checks` run it read, which is the evidence a later publish verifies. On the pull request head it is informational: it passes with a summary saying whether the pull request is a release and that its checks run on the queue candidate, so a required check never holds a pick out of the queue or hides its merge card on the dashboard. Both queues and the dashboard enforce the candidate's verdict, not the head's.
- Delete what reading scheduled runs needed: `scheduled()` and `stillScheduled()` stay only for the [failure alerts](/quest/m0/alerts/ci-runs.md), and no production probe or cancelled batch can hold a release.
- Host configuration's Windows runner class admits queue candidates by ref (`quest-queue/release/*` today); record the release-candidate ref's shape in this quest's PR so that plan admits it too.
- Quest's own `release.yml`: the daily cut calls `release-checks.yml` on the cut commit before it builds, and a dispatch does the same. `release-checks.yml` calls `platform.yml` directly with the Windows nightly's inputs and runs the gate tier, never the `windows.yml` entry workflow, whose batch step would cancel a run on an already-tested commit.

Tests: a release-plz pull request into `main` is built alone and lands as exactly its tested SHA only after `Release checks` passes on its candidate; the release-plz publish that follows verifies that SHA's check without rerunning; a release pull request's head check passes as informational and its pick enters the queue; a promotion and a backport into `release` are both release picks; a red or cancelled release-checks run drops the pick for the land fixer; a non-release candidate's `kixel.quest release` passes without waiting; a release candidate past its timeout drops; Quest's daily cut publishes nothing when its release checks fail.

## Related

- [Nightly batch](/quest/m0/ci/nightly-batch.md) - the signal-only batches releases no longer read
- [Coalesced nightly runs and release merge queue](/quest/m1/ci/nightly-release.md) - moves this into Kixel Quest's scheduling
- [Full nightly in the merge queue](/quest/m2/nightly-in-queue.md) - the end state, where every `main` candidate runs the cached suite
