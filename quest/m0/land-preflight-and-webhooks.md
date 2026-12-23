# [XS] Verify production queue drops name their failed units

## Goal

A real failed queue build's `dropped` row in `queue_events` on kixel.quest names its failing jobs and units.

## Plan

`quest-land` posts `failures` on the `dropped` event of a `failed_checks` or `checks_timed_out` drop, from its own queue and GitHub's; tests cover both, but no deployed daemon had posted any when that landed.

- Compare a row with its build's logs, whose `quest: <unit> failed` lines name the units. A build whose logs hold no such line has jobs with empty `units`, which verifies nothing.
- Fix what a wrong or missing row shows, else delete this quest.

## Waiting

- kixel.quest: a deployed `quest-land` has dropped a failed queue build. Check that `quest query "SELECT repository, number, at, failures FROM queue_events WHERE state = 'dropped' AND arrayExists(f -> notEmpty(f.units), failures) ORDER BY at DESC LIMIT 5"` returns a row; if queue builds failed after the deploy and it returns none, the wait is over and the sender is broken.
