# [S] A review Kixel Quest refuses for now is resent, not rerun

## Goal

A finished `quest review` run always reaches Kixel Quest as a normal review,
without running its reviewers again. If `POST /reviews` gets a temporary
refusal (a 429, a 503, or a network failure), the run waits for the
`Retry-After` it was given and sends again once, in the same run. If that
send also fails, quest saves the whole run on the branch: its rounds with
their findings, the risk, and the outcomes it carried. The next `quest
review` on the branch sends the saved run before any classifier or reviewer
runs. When the head, base ref and merge base still match, that send is the
whole run and no reviewer runs again. When the diff changed, as after a
retarget, quest goes on to a normal review of the current diff.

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
  keyed by the PR it was meant for (repository and number), head, base and
  merge base. The next `quest review` on the branch sends it first, before it
  sends its own round, even on a newer head. This matters because the `next
  respond` an agent follows has it fix and push before reviewing again, and
  that must not lose the findings it is fixing.
- A successful re-send marks its sessions as posted (`posted`) in the saved
  state before the run's own round settles anything. That way a finding
  fixed or refuted in the same invocation records its outcome against the
  re-sent round.
- A saved run is sent only to the PR it was meant for. If the branch's open
  PR is now a different one, quest drops the run and keeps only its carried
  outcomes, under the PR each one was raised on, as `pending` does today.
- A retry can repeat a send the Worker already stored but never
  acknowledged, for example when the connection dropped after storage. Each
  upload carries a client-generated run ID, so the Worker can treat an exact
  replay as success without storing a second record (see Waiting).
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
- A run on a newer head sends the saved run first, then its own round, and
  that second upload settles the re-sent round's fixed finding.
- A saved run on the same head whose PR was retargeted to a different base
  is re-sent, and then the current diff is reviewed.
- A saved run whose PR was replaced is dropped, but its outcomes are kept.
- A response lost after storage, followed by a retry, leaves one record.
- A 403 saves nothing.

## Waiting

- kixel-ai/kixel.quest: `POST /reviews` accepts a client run ID and answers
  an exact replay of a stored run with success. It stores no second record
  and doesn't reorder the first. Check that a repeated upload with the same
  run ID leaves one run in `GET` for that PR.

## Related

- [The record sender posts each host's GitHub quota](/quest/m0/telemetry/quota.md) - the same queue-through-a-refusal design for a telemetry upload
- [Read GitHub on the caller's token while Kixel Quest's quota is spent](/quest/m0/forge-spent-reads.md) - leaves the person's own Kixel Quest 429 failing, which this quest handles for review posts
