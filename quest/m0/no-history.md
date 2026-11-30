# [M] Compare only against periods with history

## Goal

A comparison with an earlier period that Kixel Quest holds no data for says "no history" in gray, never "new", a percent change, or a red culprit rate, on `/factory` and the overview alike.

## Plan

Found by the 2026-11-28 browser audit: every series on production started about six days earlier, so the 30-day view showed 1,509 merged PRs "new, before 0", breakages "+21250%", session wall time "before 0s", and every culprit rate red against "before: none merged". The page's own rule colors a culprit rate red when it has culprits with nothing merged to compare.

- Decide coverage from when each source began being read for the repository, not from its oldest row: an oldest row calls a fully indexed repository whose first PR merged this week uncovered, and a lone backfilled row calls the weeks after it covered. Record when the index began reading each source (closed PRs, runs, session records) and what a backfill covered, and treat a period as covered only if that span holds it whole. A period across several repositories is covered only if each is, or the comparison names how many it covers.
- A period that is not covered, or whose coverage is unknown, shows no delta and a gray "no history"; a covered one with nothing in it keeps today's behavior.
- [Backfill](/quest/m0/insight/backfill.md) will cover the weeks before go-live, but a newly installed repository always starts without history, so this stays needed.
- Tests: a fully covered week before a repository's first merged PR compares against zero; a week after a lone backfilled row, with no coverage recorded for it, shows no history.

## Related

- [Backfill everything still on disk and on GitHub](/quest/m0/insight/backfill.md) - fills the history these comparisons lack
