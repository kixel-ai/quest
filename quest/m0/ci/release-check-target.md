# [M] The release check holds what targets a release branch

## Goal

The `kixel.quest release` check fails every pull request whose target is a branch `RISK.md` lists as a release while that repository's nightly is red, whatever its source branch, so both a `main -> release` promotion and a backport into `release` are held. It reads only nightly CI: a production probe's failure, a cancelled run, or a skipped batch run never holds a release. The land watcher's `release` queue waits for the check on the pull request's head, where the check reports, rather than on its build commit.

## Plan

Decided 2026-11-30 (maintainer, `/quest-plan` of the cross-repo CI plan): ✅ a red nightly task blocks release until it is fixed, enforced now by requiring this check on every `release` branch (host configuration plans the rulesets), before the `release` queue in [nightly-release](/quest/m1/ci/nightly-release.md) replaces it.

Found by that plan's review:

- `packages/web/src/repository.ts` matches `RISK.md`'s release patterns against the pull request's source branch, so a promotion or a backport such as moq's `backport/kt-maven-b2` gets the passing "not a release" result. Keep source matching, which holds release-plz's `release-plz-*` pull requests into `main` today, and add an explicit target selector to `RISK.md`'s grammar for protected release branches, so a pull request is held when either its source or its target matches.
- `packages/web/src/release.ts` takes the newest completed result of every scheduled workflow. hang.live's hourly probe checks the live site from `release`, so a production outage would hold the staging-green fix. Take only workflows that test the code under release: by default skip a workflow whose scheduled job checks out a ref other than the default branch, or let `RISK.md` name the nightly workflows. Pick whichever fits the existing `RISK.md` grammar.
- Treat a `cancelled` run as no verdict, so [nightly batch](/quest/m0/ci/nightly-batch.md)'s self-cancelled skips never pass the check.
- Judge an entry workflow's runs per suite (each called workflow's jobs), never by the run's conclusion: a suite's verdict is its newest tested run, whatever later batches skipped it, and a `weekly` suite's newest run counts until its next one. A batch that skipped a red suite then still holds a release, and a red weekly suite holds it between weekly runs.
- `packages/cli/src/land-queue.ts` waits for required checks on the synthetic build commit, but the App reports this check only on the pull request head. Have the watcher read App checks on the head, or the `release` queue in moq.pro would time out on every pick once the ruleset requires it.

Tests: a release-plz pull request into `main` is still held; a promotion and a backport into `release` both fail while the nightly is red and pass once it is green; a failing production probe holds nothing; a cancelled newest run falls back to the newest run with a verdict; a batch that skipped a red suite still holds; a red weekly suite holds between weekly runs; the land watcher lands a green pick whose head carries a passing check.

## Related

- [Nightly batch](/quest/m0/ci/nightly-batch.md) - produces the self-cancelled runs this ignores
