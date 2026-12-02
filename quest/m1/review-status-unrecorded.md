# [S] A passing review whose record is not stored says so in its status

## Goal

A `quest review` commit status's state and description never disagree: while the Kixel Quest post of a run with any outcome but `findings open` is unstored, its failing status says the record is missing (for example `Risk medium, risk file none: passed, unrecorded`), and `quest status` prints that the head's review awaits its record, which the next `quest review` on the reviewing host sends. The land gate still counts the head as unreviewed until the post is stored and the status turns to success.

## Plan

Decided 2026-12-01 (maintainer, /quest-run, [kixel-ai/quest#1161](https://github.com/kixel-ai/quest/pull/1161#issuecomment-7324544650)): ✅ keep the status `failure` while the record is unstored, with a description that says so, such as `Risk medium, risk file none: passed, unrecorded` (rejected: pending state; post first and set status once).

Found 2026-12-01 by moq-dev/kodecs' instructions audit ([moq-dev/kodecs#28](https://github.com/moq-dev/kodecs/pull/28)): [moq-dev/kodecs#16](https://github.com/moq-dev/kodecs/pull/16)'s head `3e039d175a6fede78b8cfadcb8ebcecb925baf32` carries state `failure` with description `Risk medium, risk file none: passed`. Coordinators read the state, so the passed review looked failed and the description looked wrong.

Cause, reproduced from the reviewing session's transcript: `recordRounds` (`packages/cli/src/review-record.ts`) sets the status first as a failure with the run's final description, posts to Kixel Quest, then lets `attestPass` turn it to success only once the post is stored. Kixel Quest's `/reviews` answered HTTP 503 ("GitHub could not confirm which of our organizations this token's holder belongs to") and its Retry-After passed the limit, so the run was saved for the next `quest review` and the interim failure stayed with the final description. Failure-first is right: it keeps a failed post from leaving an earlier pass or a pending status the land gate passes over. Only the interim description is wrong. [kixel-ai/quest#931](https://github.com/kixel-ai/quest/pull/931) introduced the interim failure with the final description; a fix PR lists it under `## Caused by`.

- Describe the interim failure as unrecorded: `attestation` in `packages/core/src/github/review-trust.ts` gains an `, unrecorded` suffix for every outcome but `findings open` (`passed`, `passed with no local reviewer`, `findings accepted`), `ATTESTED` parses it alongside the four outcomes, and `attestPass` (and `resendRun`'s pass) writes the plain description with success. A run with findings open, or one with no post to make (a fork Kixel Quest does not serve, or a host not signed in), keeps the plain description since its status is final.
- An acceptance whose post is refused for now is not saved for resending (`recordRounds` throws, since an acceptance counts only once stored), so its `findings accepted, unrecorded` status is fixed by rerunning the acceptance, not by the next plain `quest review`; the status line says which.
- If the post is stored but GitHub refuses the success write, the status still reads unrecorded though the record exists and nothing is saved to resend. `quest status` checks the stored record first and reports "recorded, success status not set" with a rerun of `quest review` as the fix, rather than "awaiting its record".
- `quest status` and the land gate's reason name the unrecorded state, so `/quest-merge` and `/quest-run` see "passed, awaiting its record on the reviewing host" rather than a failed review. The saved run lives in the reviewing checkout, so the fix is to rerun `quest review` there; say so in the status line.
- Older gates do not fail closed: their `ATTESTED` rejects the suffix, so `statusHigh` misses a head the review rated high and, with no path held high, `unreviewedHigh` lets it land. Land the parser (reading the suffix, counting its risk) in one PR and the writer in a later one once the merge queue's `quest` has the parser; no other shim (pre-production).
- Decided 2026-12-02 (maintainer, /quest-run, [kixel-ai/quest#1256](https://github.com/kixel-ai/quest/pull/1256#issuecomment-7350608217)): ✅ carry the exact interim GitHub status ID in the review post and expose the match in the forge status answer, deploying readers before writers emit the ID (rejected: matching on run metadata and posting time). The ID is the status's GitHub node ID, which the REST write returns as `node_id` and GraphQL reads as `StatusContext.id`.
- The parser phase is [kixel-ai/quest#1181](https://github.com/kixel-ai/quest/pull/1181). This quest stays open for the writer, the status and gate messages, and their tests once the queue runs the new parser.
- Also fix unreadable vs superseding review status in `packages/cli/src/review-record.ts` (introduced in [kixel-ai/quest#1118](https://github.com/kixel-ai/quest/pull/1118)): paginate `/commits/${sha}/statuses` in `reviewStatuses` instead of reading only the first `?per_page=100` page, and separate `null` (missing or not-yet-readable interim status) from a different status ID in `newerReview` and `attestPass`. Treat `null` as a transient unreadable error pointing the caller to rerun `quest review` (never dropping the saved unsent run in `resendRun`), while keeping the guard against overwriting a genuinely newer status ID.
- Tests: a run whose post is refused for now leaves a failing unrecorded status; a later stored resend turns it to success with the plain description; an unrecorded high status still holds the head at the land gate; `quest status` prints the unrecorded state and the stored-but-unset state; a paginated commit status list finds the interim `quest review` status past entry 100; a missing/unreadable interim status reports an unreadable-status error and preserves the saved unsent run rather than reporting a superseding review, while a different status ID still refuses to overwrite.
- The 2026-12-01 `/reviews` 503 on membership (about 05:00 to 06:01 UTC) came from the legacy Worker's GitHub membership check, which the [visibility pivot](/quest/m0/visibility/README.md) deletes in favor of static bearer tokens; [ingest](/quest/m0/visibility/ingest.md)'s `POST /ingest/reviews` can still fail transiently like any post, so the unrecorded status stays needed and needs no Worker quest here.

## Waiting

- Merge queue: The writer can land once the queue daemon runs a Quest build containing [the parser](https://github.com/kixel-ai/quest/pull/1181). Verify the daemon's running build contains that change.
- Maintainer: How should the Kixel Quest readers of the interim status ID deploy before `quest review` emits it? Kixel Quest's review post parser refuses unknown fields, so a writer posting the ID before the Worker reads it has every post refused.
  - Split the readers into their own PR (Recommended) - the post parser, the stored match in the status answer, and the `review-unrecorded` line land now; this PR keeps only the writer and lands once that Worker is deployed. It mirrors the parser and writer split.
  - Land together and hold the hosts' Quest pin - one PR; bump the pinned Quest on every reviewing host only after the Worker deploy containing it, which no check enforces, and a release or dev checkout run before that deploy has its posts refused.

## Closes

- [#1187](https://github.com/kixel-ai/quest/issues/1187)

## Related

- [Ingest](/quest/m0/visibility/ingest.md) - moves `review-record.ts`'s post to `POST /ingest/reviews`, which this status must track
