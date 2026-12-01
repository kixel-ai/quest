# [S] A review post sent again leaves one run on Kixel Quest

## Goal

`quest review` sends a post again after a temporary refusal (a 429, a 503,
or no answer), in the same run or from the run it saved for the next one. A
refusal can come after the Worker already stored the post, as when the
connection drops before the answer arrives. Today the Worker then stores the
same run twice: a second `review_records` row, newer than the first, beside
the same rounds. That doubles the run in metrics and can move its place among
the PR's runs.

Each run in an upload carries a client-generated run ID. `POST /reviews` answers an
exact replay of a stored run with success, stores no second record, and keeps
the first record's place.

The Worker also ranks a PR's runs by when each ran, not when its post
arrived, so a run posted late, after a Retry-After wait or from the run
saved for the next one, never ranks above a newer review of its head.

## Plan

- Maintainer decision (https://github.com/kixel-ai/quest/pull/1118#issuecomment-7297736547): ✅ each run
  in an upload carries an optional `id`, a random UUID, that the Worker
  de-duplicates on; a run without one keeps today's behavior for older
  senders (rejected: one `id` per upload, which replays all-or-nothing;
  matching replays by content, which would merge two honest identical runs).
  It changes the `POST /reviews` wire format
  (`packages/core/src/core/reviews.ts`).
- The Worker accepts the run ID first, so an older Worker never meets a
  field its `parseReviews` refuses. The CLI sends it only after that deploys.
  Both halves are independently deployable: expand, then send.
- The ID is generated once per run and saved with the run `quest review`
  keeps for the next one (`unsent` in the branch's review state), so a
  resend from a later run reuses it.
- Maintainer decision (https://github.com/kixel-ai/quest/pull/1118#issuecomment-7298179885): ✅ rank
  runs by when they ran, a wire change beside the run ID: each run carries
  when it ran, and the Worker's newest-run reads
  (`packages/web/src/rounds.ts`, read by the queue in
  `packages/web/src/queue.ts`) order by it instead of by arrival. Until
  then, the CLI re-reads the head's `quest review` status for the run's diff
  before every send, and the head's newest status for any diff before
  setting success, which leaves only one request's latency for a newer review
  to land first.
- Maintainer decision (https://github.com/kixel-ai/quest/pull/1118#issuecomment-7299771613): ✅ the CLI accepts that one-GitHub-request window between the status read and the success write, the same as a first-try send on `main`; ranking runs by when they ran closes it.
- Test: a response lost after storage, followed by a retry, leaves one run in
  `GET` for that PR.
- Test: a run that arrives after a newer run of the same head ranks below it.
