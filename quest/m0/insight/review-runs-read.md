# [M] Read a repository's posted review runs for a window of PRs

## Goal

One read answers a repository's posted review runs and finding outcomes for a window of PRs, so kixel-ai/quest's `quest usage`, breakage report, and session roles count reviews posted to Kixel Quest as they counted the PR body's old `## Review` record ([usage reviews](https://github.com/kixel-ai/quest/blob/main/quest/m0/telemetry/usage-reviews.md)).
Today only `/forge/status` reads posted runs, one head at a time.

## Plan

Decided 2026-11-28 (maintainer, `/quest-plan` closing kixel-ai/quest's `/quest-run` on its model ladders): ✅ plan Kixel Quest's side of the calibration posts as one quest per endpoint group under this epic, so each kixel-ai/quest quest unblocks as its piece lands (rejected: narrowing it; dropping it).

- Land the read's request and answer in `quest/core`'s `ForgeCalls` (`packages/core/src/core/forge.ts`) first, in a kixel-ai/quest PR that sends nothing, then pin it, as this epic does for posts.
- Bound the window and page the answer, so one call never reads a repository's whole history.
- Build on `postedRuns` in `src/rounds.ts`, which reads one PR's posted runs back exactly as `parseReviews` read each when it was accepted, from `review_records.run`, calibration fields included; widen it to the window and add each finding's current outcome beside it.
- Serve only exact historic runs. `postedRuns` throws on a run whose `run` is null, which only views derived by a Worker from before the earlier change hold. Every review run is in the posts log, since review posts began (2026-11-25) after the raw log (2026-11-23), so a rebuild fills them all.
- Automate that rebuild before this read ships rather than leave a manual `just rebuild`: version what the posts log derives, as `src/reread/` markers version the index, so the deploy that changes a derivation has each repository's object rebuild its posts views and swap them in. Version the repository log's derivation the same way, so a change to what it derives (as [kixel-ai/quest#1107](https://github.com/kixel-ai/quest/pull/1107)'s `failed` on `runs.jobs`) rebuilds each repository's views on deploy instead of waiting for a manual `just rebuild`.
- Check it two ways: the read answers 503 naming the runs not yet kept whole rather than serving part of one, and the deploy's smoke check (`scripts/deploy.ts`) fails while any repository's object still holds a `review_records` row with a null `run` once its rebuild finished.

Tests: a window returns each PR's runs and outcomes as posted, pages past its bound, and leaves out PRs outside it; a changed derivation's deploy rebuilds the views on its own; the read refuses a window holding a run no rebuild has kept whole.
