# [M] Hold a release check only on reads that can change it

## Goal

A release head's required check goes in progress only while a read waits that could change the latest scheduled CI result: a read that can discover or ingest a default-branch scheduled run.
A feature branch's CI burst, or a run read retrying a failure on another branch, leaves every release check as last posted, so the release PR stays mergeable and the queue keeps its tested candidate.

## Plan

Found by re-reviewing the earlier change under the `v0.30.0` review ladder (Sol `xhigh` and Opus `high` both raised it); still present on `main` at `cc27a09`.

- Today `#releases` in `src/repository.ts` treats a release as unsettled whenever `runReads.pending()` in `src/runs.ts` counts any queued read, so each Actions burst posts an `in_progress` check run on every release head and a completed one again once the batch drains: two check-run POSTs per release head per burst, from the installation's REST quota.
- While the check reads in progress, `#land` in `src/queue.ts` sends a release entry back to waiting and abandons its candidate, so a busy repository reruns release CI over and over.
- The auto-filer removal makes `#releases` evaluate each default-branch scheduled workflow's latest completed run and keeps the existing run-read hold.
- Decided 2026-11-29 (maintainer, on the earlier change): ✅ the run's own branch and event decide relevance (rejected: excluding a commit the default branch no longer holds; accepting that gap). Then, since a lookup by commit alone would still hold on every feature-branch burst: ✅ the webhook's own branch and event count as known for the head read it queues (rejected: reword the Goal to allow a brief hold; accept the contradiction). Release evaluation reads only the default branch's scheduled runs, so hold only on reads that can discover or ingest one. A queued read leaves the hold only once the run's own metadata, its `head_branch` and `event` as the webhook or the read reports them, rules out a scheduled run on the default branch. Never judge by the branch that queued the read or by where the commit sits in the default branch's history now: a head read looks runs up by commit alone (`src/forge.ts`), and a nightly started on the default branch still counts after the branch advances or is reset past its commit. A `check_suite` or `workflow_run` webhook's own `head_branch` and `event` count as known for the head read it queues, so a feature branch's burst leaves the hold at once; a scheduled run on the default branch sharing that commit still queues its own run read from its `workflow_run` webhook, which holds, and a reconcile read covers a lost webhook. So a run read of another branch's or a non-scheduled run, and a head read queued by such a webhook, leave the hold; a reconcile read, or a head read with no webhook's branch and event, stays in it until the runs it finds are known, holding when it cannot tell. Otherwise keep the head's last posted check instead of posting `in_progress`. Do not add queue-side parking: narrowing the hold settles both symptoms.
- Open review findings to settle in this quest's own PR (accepted on the earlier change by the maintainer, Sol `high` and `xhigh`):
  - A completed `check_suite` payload has no workflow `event`, and its `head_branch` can be null for a fork, so its head read still falls under the unknown-metadata rule and can put a release check in progress during feature CI. Say when the branch alone suffices, or how to match a suite to its workflow run, or qualify the Goal for reads that stay ambiguous.
  - The shared-commit rule assumes a failed nightly's `workflow_run` webhook queues its own run read, but `src/webhook.ts` filters ordinary nightly deliveries and returns without queuing one. Add a step that queues the scheduled run by id and attempt, and cover both webhook deliveries on a shared commit.
  - A feature suite's webhook can arrive before a shared-commit nightly's, and its head read by SHA (`src/forge.ts`) can return both runs. Exempt by webhook metadata only a read scoped to that run and attempt, and keep SHA-wide reads in the hold until their results rule out an unread default-branch scheduled run.

## Related

- [Give up on a run read that never succeeds](/quest/m0/stuck-reads.md) - stops one unreadable attempt from holding every release forever, the other half of the same hold
