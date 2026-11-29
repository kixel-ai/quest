# [S] A review Kixel Quest refuses for now is resent, not rerun

## Goal

A finished `quest review` run always reaches Kixel Quest as a normal review,
without running its reviewers again. If `POST /reviews` gets a temporary
refusal (a 429, a 503, or a network failure), the run waits for the
`Retry-After` it was given and sends again once, in the same run. If that
send also fails, quest saves the whole run on the branch: its rounds with
their findings, the risk, and the outcomes it carried. The next `quest
review` on that head sends the saved run before any classifier or reviewer
runs, and sends nothing new when the saved run is all it has.

A resent run is the review the original run would have posted, judged by the
usual `quest review` logic. It counts toward merging the same way, and it
sets the head's `quest review` status the same way: success once a passing
run is stored, failure while findings are open. `quest status` reads its
`review-record` and the `next` line it prints works the same as for a run
whose first send succeeded. `/quest-review` and `/quest-iterate` see one
review, not two.

Today only the outcomes of a failed send are kept (`pending` in the branch's
review state). A round with open findings on an unchanged head gets to Kixel
Quest only through a new paid reviewer round, unless the maintainer accepts
its findings. This is the waste the quest removes.

Non-goals: sends that will never succeed. A 401 is `quest login`'s to fix, a
403 means the sender can't push, and a 400 or 409 means the body was refused.
These still fail at once and save nothing. Also out of scope are the GitHub
status writes, which keep their own retry.

## Plan

Decided 2026-11-29 (maintainer, from moq-dev/moq's `/quest-run`, where
parallel agents' reviews hit Kixel Quest's 429):

- ✅ Retry once in the run, then save the run for the next one (rejected: only
  save it, which leaves a review off Kixel Quest until something else runs;
  only an agent rule, which still pays a new round to send a round with open
  findings).
- ✅ The resent run goes through the usual review logic: the same record,
  status, `next` line and land-gate count as a first-try send (rejected: a
  separate "late" record kind).

Guidance, the implementer's to settle:

- Store the unsent upload next to `pending` in the branch's review state,
  keyed by head, base and merge base. Drop it when the head changes, because a
  run on a new head replaces it (its outcomes still carry over, as `pending`
  does today).
- Bound the in-run wait, for example at the 60 seconds a `Retry-After`
  usually names. When the server asks for a longer wait, skip the in-run
  retry and save the run, printing when the next run can send it.
- The `record` line and exit code stay as the README says for a send that
  fails. A saved run prints `record queued: <why>` and exits 1, and the run
  that later sends it prints `record <url>`.

Tests, with a mocked clock and fetch:

- A 429 followed by success sends once more after `Retry-After`.
- Two 429s save the run, and the next `quest review` on that head sends it
  with no reviewer spawned.
- A saved run with open findings sends those findings and leaves the status
  failing.
- A saved passing run sets the status to success once stored.
- A new head drops the saved run but keeps its outcomes.
- A 403 saves nothing.

## Related

- [The record sender posts each host's GitHub quota](/quest/m0/telemetry/quota.md) - the same queue-through-a-refusal design for a telemetry upload
- [Read GitHub on the caller's token while Kixel Quest's quota is spent](/quest/m0/forge-spent-reads.md) - leaves the person's own Kixel Quest 429 failing, which this quest handles for review posts
