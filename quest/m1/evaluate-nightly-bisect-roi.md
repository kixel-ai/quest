# [XS] Evaluate nightly bisect and draft revert ROI after 30 days

## Goal

After 30 days of live nightly operation since `#2989` merged, measure whether automated bisect and draft revert PRs (`packages/land/src/land-watch-red.ts`, `.github/workflows/bisect.yml`, `.github/scripts/bisect.sh`) actually isolated multi-commit red streaks faster than direct diagnosis—and put a clear keep-or-delete recommendation to the maintainer.

Non-goals: deleting `#2989` without maintainer agreement or expanding bisect onto non-release-gating suites.

## Plan

Decided 2026-12-30 (maintainer, `/quest-plan` after 24h PR audit of `#2989`):

- ✅ Schedule a 30-day empirical keep-or-delete audit of `#2989`'s ~1,058-LOC bisect/revert pipeline after hardening its structured contract (rejected: keeping `#2989` indefinitely without checking whether it pays for itself; reverting `#2989` before collecting live data).
- Pull 30 days of red-suite filings, dispatched `bisect.yml` runs, isolated culprits, draft revert PRs opened/merged/closed, false-positive flake comments, and time-to-green across managed repositories.
- Compare verified culprit isolations that saved real recovery time against maintenance drag (`## Caused by` fixes and workflow failures touching `land-watch-red.ts`, `bisect.yml`, or `bisect.sh`).
- Report findings and a concrete keep-vs-delete recommendation to the maintainer; if deleting, plan or open the deletion pass in a follow-up once picked.

## Role

- advice

## Scheduled

- 2027-01-30 - 30 days after `#2989` landed, enough nightly cycles to judge live bisect ROI

## Related

- [Harden nightly bisect PR lookup and replace stdout scraping with structured quest test results](/quest/m0/ci/harden-nightly-bisect-structured-results.md) - fixes `#2989` stdout scraping and PR lookup ahead of this readout
