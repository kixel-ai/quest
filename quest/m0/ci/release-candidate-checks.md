# [M] Every release candidate runs its release checks

## Goal

Nothing ships until the repository's release checks pass on the exact commit that ships. The release checks are one reusable workflow each repository owns, `release-checks.yml`: its nightly suites less interop and the weekly ones, targeted at about 20 minutes on our runners with aggressive caching. Every release path runs it:

- **A pull request that is a release**, by source (release-plz's `release-plz-*` into `main`) or by target (a `main -> release` promotion, or a backport into `release`): when the merge queue picks it, the queue builds it alone, as its own candidate, on a release-candidate ref the repository's queue workflow builds with `release-checks.yml` beside its gate. `kixel.quest release` reports on that candidate commit, passing only when that run passed, so the queue lands it only then; "run the nightly after hitting the merge button".
- **A direct cut** (a cron, tag, or dispatch publish): the publish workflow calls `release-checks.yml` on the commit it publishes and publishes only when it passes.

A release no longer reads scheduled runs: batches ([nightly batch](/quest/m0/ci/nightly-batch.md)) are signal only. This repository adopts it: `release.yml`'s daily cut runs its release checks before it builds and publishes.

Non-goals: making the release checks fast in each repository, which each repository plans itself; a hard time limit on them.

## Plan

Decided 2026-11-30 (maintainer, `/quest-plan` of the cross-repo CI plan): ✅ a red nightly task blocks release until it is fixed, enforced now by requiring this check on every `release` branch (host configuration plans the rulesets), before the `release` queue in [nightly-release](/quest/m1/ci/nightly-release.md) replaces it.

Decided 2026-12-01 (maintainer, settling the per-repository plans, superseding the 2026-11-30 choice that releases publish only a commit whose scheduled nightly passed):

- ✅ Every release candidate runs the release checks itself, including a release-plz pull request in the `main` queue and a backport in the `release` queue (rejected: releasing only a commit a scheduled batch found green, which scoped batches carry across commits and which a release-plz bump commit or a backport tree never gets; running every backport's checks outside the queue).
- ✅ The release checks exclude interop and weekly suites, which stay signal (rejected: gating on interop, whose failures are often another implementation's).
- ✅ Aim the release checks at about 20 minutes on self-hosted runners with aggressive caching, without a hard limit; each repository plans its own cuts, sharding, and native hardware in place of emulation (rejected: a hard 20-minute gate; running the full nightly unchanged).

Implementation notes:

- `RISK.md`'s `## Releases` lists source-branch patterns today (`packages/web/src/release.ts`, `isRelease`), so a promotion or a backport gets the passing "not a release" result. Keep source matching and add a target selector to its grammar, so a pull request is a release when either its source or its target matches.
- The queue builds a release pick alone, never batched with other picks, so a red release check drops only the release, and pushes it to a release-candidate ref under `quest-queue/<base>/` that both queues share (the Worker's queue in `packages/web/src/queue.ts` and the CLI's own queue in `packages/cli/src/land-queue.ts`). The repository's queue workflow runs `release-checks.yml` on pushes to that ref. A release candidate's build timeout is the repository's own, longer than its gate's, set beside the release patterns.
- `kixel.quest release` reports on candidate commits, where both queues wait for required checks: a release candidate's check passes once `release-checks.yml`'s run on that commit passed, and fails when it failed or was cancelled; any other candidate's passes at once. On the pull request it keeps saying whether the pull request is a release and waits for the queue. The land watcher then needs no change, since it reads checks on the candidate commit.
- Delete what reading scheduled runs needed: `scheduled()` and `stillScheduled()` stay only for the [failure alerts](/quest/m0/alerts/ci-runs.md), and no production probe or cancelled batch can hold a release.
- Host configuration's Windows runner class admits queue candidates by ref (`quest-queue/release/*` today); record the release-candidate ref's shape in this quest's PR so that plan admits it too.
- Quest's own `release.yml`: the daily cut calls `windows.yml`'s suites and the gate tier through `release-checks.yml` on the cut commit before it builds; a dispatch does the same.

Tests: a release-plz pull request into `main` is built alone and lands only after `release-checks.yml` passes on its candidate; a promotion and a backport into `release` are both release picks; a red or cancelled release-checks run drops the pick for the land fixer; a non-release candidate's `kixel.quest release` passes without waiting; a release candidate past its timeout drops; Quest's daily cut publishes nothing when its release checks fail.

## Related

- [Nightly batch](/quest/m0/ci/nightly-batch.md) - the signal-only batches releases no longer read
- [Coalesced nightly runs and release merge queue](/quest/m1/ci/nightly-release.md) - moves this into Kixel Quest's scheduling
- [Full nightly in the merge queue](/quest/m2/nightly-in-queue.md) - the end state, where every `main` candidate runs the cached suite
