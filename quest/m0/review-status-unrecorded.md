# [S] A passing review whose record is not stored says so in its status

## Goal

A `quest review` commit status's state and description never disagree: while a passing run's Kixel Quest post is unstored, its failing status says the record is missing (for example `Risk medium, risk file none: passed, unrecorded`), and `quest status` prints that the head passed review but awaits its record, which the next `quest review` on the reviewing host sends. The land gate still counts the head as unreviewed until the post is stored and the status turns to success.

## Plan

Found 2026-12-01 by moq-dev/kodecs' instructions audit ([moq-dev/kodecs#28](https://github.com/moq-dev/kodecs/pull/28)): [moq-dev/kodecs#16](https://github.com/moq-dev/kodecs/pull/16)'s head `3e039d175a6fede78b8cfadcb8ebcecb925baf32` carries state `failure` with description `Risk medium, risk file none: passed`. Coordinators read the state, so the passed review looked failed and the description looked wrong.

Cause, reproduced from the reviewing session's transcript: `recordRounds` (`packages/cli/src/review-record.ts`) sets the status first as a failure with the run's final description, posts to Kixel Quest, then lets `attestPass` turn it to success only once the post is stored. Kixel Quest's `/reviews` answered HTTP 503 ("GitHub could not confirm which of our organizations this token's holder belongs to") and its Retry-After passed the limit, so the run was saved for the next `quest review` and the interim failure stayed with the final description. Failure-first is right: it keeps a failed post from leaving an earlier pass or a pending status the land gate passes over. Only the interim description is wrong. [kixel-ai/quest#931](https://github.com/kixel-ai/quest/pull/931) introduced the interim failure with the final description; a fix PR lists it under `## Caused by`.

- Describe the interim failure as unrecorded: `attestation` in `packages/core/src/github/review-trust.ts` gains the unrecorded form, `ATTESTED` parses it alongside the four outcomes, and `attestPass` (and `resendRun`'s pass) writes the plain description with success. A run with findings open, or one with no post to make (a fork Kixel Quest does not serve, or a host not signed in), keeps the plain description since its status is final.
- `quest status` and the land gate's reason name the unrecorded state, so `/quest-merge` and `/quest-run` see "passed, awaiting its record on the reviewing host" rather than a failed review. The saved run lives in the reviewing checkout, so the fix is to rerun `quest review` there; say so in the status line.
- Older `quest` versions read the new description as naming no risk, which fails closed on a status that already fails; no shim (pre-production).
- Tests: a run whose post is refused for now leaves a failing unrecorded status; a later stored resend turns it to success with the plain description; `quest status` prints the unrecorded state.
- Separately, check Kixel Quest's logs for why `/reviews` answered 503 on membership for over an hour on 2026-12-01 (about 05:00 to 06:01 UTC). If it is the per-person membership backoff, it belongs to `/quest/m0/members-retry-per-account.md` on [kixel-ai/quest#1100](https://github.com/kixel-ai/quest/pull/1100); otherwise add a Worker quest for it in this PR.

## Waiting

- Maintainer: How should a passing `quest review` run's status read while its Kixel Quest post is unstored? Today it is state `failure` with the final description (`...: passed`), which coordinators read as a failed review. The status description is a format the land gate and `quest status` parse.
  - Failing status with an unrecorded description (Recommended) - keeps failure-first's land-gate safety and the run's supersede checks; only the text and its parser change
  - Pending state while the post is unstored - reads naturally, but a run saved for later or killed mid-post leaves a pending status the land gate passes over to an earlier status, and coordinators wait on it
  - Post to Kixel Quest first, then set the status once - no interim status at all, but a failed post leaves an earlier pass standing on the head and loses the failing status's id that stops a stale run from overturning a newer one

## Related

- [Forge review record](/quest/m0/forge-review-record.md) - the review record `quest status` reads through Kixel Quest
