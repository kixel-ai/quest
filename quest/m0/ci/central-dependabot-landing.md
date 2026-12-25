# [M] Land safe Dependabot PRs from quest-land

## Goal

`quest-land` requests landing at most once per head for eligible Dependabot PRs on each base that opts in, re-classifying after each push, with no App key or caller workflow in the watched repository. The same PR deletes the reusable `.github/workflows/dependabot-land.yml` and the unused `quest pr classify-bot` subcommand.

Non-goals: landing other bots' PRs, loosening what `classifyBot` accepts, retrying a head that failed or was dequeued, or turning this on for any repository.

## Plan

Decided 2026-12-25 (maintainer, `/quest-import`):

- ✅ Plan central Dependabot landing in `quest-land` and delete `.github/workflows/dependabot-land.yml`, reversing `moq-dev/moq.pro#5726`'s choice of per-repo hourly `GITHUB_TOKEN` jobs (rejected: per-repo hourly `GITHUB_TOKEN` jobs; fixing `dependabot-land.yml` with copied App keys; closing and landing manually).
- ✅ Also delete the unused `quest pr classify-bot` subcommand and its docs, keeping the internal `classifyBot` function for `quest-land` (rejected: keeping the standalone subcommand).

Implementation:

- **Opt-in (`packages/land/src/options.ts`, `WatchOptions` in `land-watch.ts`)**: add `--dependabot`, off by default, and a repeatable `--deny <pattern>`. Reject an invalid pattern (`patternError`) and `--deny` without `--dependabot` as usage errors.
- **One landing step for both queues**: on each full pass, visit the base's open, non-draft Dependabot PRs from the repository itself.
  - Call `classifyBot` (`packages/cli/src/pr/bot.ts`), which already refuses a PR whose head or base changes while it reads. Then request landing through `land()` (`packages/cli/src/pr/hold.ts`) with `unpicked`, which keeps the hold, signal, failed-check, review, and `quest check` gates and picks the right request for GitHub's merge queue or Quest's own.
  - Run it before `resolveQueue` on the own queue, so a stale request is replaced before the queue ejects it as `head_moved` and comments. `pickOf` in `land-queue.ts` already treats an App arm as a new pick. Run it before `enqueueArmed` on GitHub's queue. `watchPermissions` already grants what both requests need.
  - A handoff, a refusal, or a PR that changed mid-read affects only that PR: log it once per head and reason, and continue with the rest. Reuse a handoff while the head, base, and rules are unchanged, so idle passes do not reread files and commits.
- **Bind to the classified base**: give `land()` the base `classifyBot` judged and refuse any other, both at its first read and in its reread just before the request, as `enqueueArmed` does. This closes the gap raised in [#2488's review](https://github.com/kixel-ai/quest/pull/2488#discussion_r5056206230).
- **At most once per head**: keep requested heads by PR in one state file that both queue modes share.
  - Save the head just before the landing mutation, after every gate passes. A crash between the two can lose a request, never repeat it. A refusal before that point records nothing, so a PR whose hold clears or whose failed check passes on a rerun is still requested once.
  - Also record a head anyone else queued or armed, checking the PR's timeline before the first request, so a pick a maintainer took back is never remade, even one made and withdrawn between passes.
  - Keep every head until its PR merges, so a restart, a reopen, or a push back to an earlier head does not request it again.
- **Re-classify after a push**: GitHub can keep auto-merge armed on an earlier head (`enabledHead`).
  - Turn off that stale request, rereading the PR first and touching only the request that was read. Turn it off even while the PR is held, since that only stops a landing.
  - If the new head is eligible, request it; if refused, leave it to a maintainer.
  - Never touch a request made on the current head, or a head the watcher itself pushed or re-enqueued (`requeuedHeads`). If GitHub cannot yet say which head was armed, wait for the next pass.
- **Deletions**:
  - Delete `.github/workflows/dependabot-land.yml`, which has no callers across `kixelated`, `kixel-ai`, and `moq-dev`, and its entries in `.github/actionlint.yaml`, `docs/github-actions.md`, and `scripts/release/release-plan.ts` with its test. `moq-dev/moq.pro`'s file of the same name is its own scheduled job.
  - Delete `classify-bot` from `packages/cli/src/commands/pr.ts` with its schema entry, `cli.test.ts` expectation, and `llms.txt` entry. Make `packages/cli/test/bot.test.ts` call `classifyBot` directly.
  - Replace "Land bot pull requests" in `docs/pull-requests.md` with the eligibility rules, and document the new options in `docs/merge-queue.md` and `quest-land --help`.
- **Rollout**: turning this on for a watched repository waits for a Quest release and belongs in host deployment configuration, not here. Leave out repositories whose dependency bumps deploy live services.
- **Tests (`packages/land/test/`)**: cover opt-in off and on; a deny-path handoff; both queue modes; a base change between classification and the request; one request per head across a failed check, a manual dequeue, and a restart, including a crash around the mutation; a held PR; and a push over a stale request, both eligible (requested again) and refused (turned off), leaving a maintainer's request on the current head alone.

## Closes

- [#2577](https://github.com/kixel-ai/quest/issues/2577)

## Related

- [Unify PR landability evaluation into one pure policy in core](/quest/m1/cli-redesign/pr-policy-evaluator.md) - moves the gates `land()` applies
- [Split packages/manifest from core and decouple packages/land from cli](/quest/m1/conflict-decoupling/split-core-and-decouple-land-from-cli.md) - `classifyBot` and `land()` join the helpers `quest-land` shares with the CLI
