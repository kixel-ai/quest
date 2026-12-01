# [S] A review post sent again leaves one run on Kixel Quest

## Goal

`quest review` sends a post again after a temporary refusal (a 429, a 503,
or no answer), in the same run or from the run it saved for the next one. A
refusal can come after the Worker already stored the post, as when the
connection drops before the answer arrives. Today the Worker then stores the
same run twice: a second `review_records` row, newer than the first, beside
the same rounds. That doubles the run in metrics and can move its place among
the PR's runs.

Each upload carries a client-generated run ID. `POST /reviews` answers an
exact replay of a stored run with success, stores no second record, and keeps
the first record's place.

## Plan

- The Worker accepts the run ID first, so an older Worker never meets a
  field its `parseReviews` refuses. The CLI sends it only after that deploys.
  Both halves are independently deployable: expand, then send.
- The ID is generated once per run and saved with the run `quest review`
  keeps for the next one (`unsent` in the branch's review state), so a
  resend from a later run reuses it.
- Test: a response lost after storage, followed by a retry, leaves one run in
  `GET` for that PR.

## Waiting

- Maintainer: how should a review post name its run for replay detection?
  This is a wire-format change on `POST /reviews` (`packages/core/src/core/reviews.ts`).
  - Optional `id` on each run, a random UUID (Recommended) - per-run, matches how the Worker keys `review_records`, and an absent one keeps today's behavior for older senders
  - Optional `id` on the whole upload - one field, but a multi-run upload replays all-or-nothing
  - No ID; the Worker matches a replay by content - no wire change, but two honest identical runs would merge
