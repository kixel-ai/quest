# [S] Say when the period shown is only partly read

## Goal

`/factory` and the home page say when Kixel Quest read only part of the span a number covers, such as "6 of 30 days read", instead of presenting a total over a span it did not hold whole as though it had.

## Plan

Found while landing "no history" for comparisons: the 2026-11-28 audit's 30-day view showed 1,509 merged PRs for a span the index had read only six days of, and only the comparison beside it learnt to say so.

- Reuse the coverage spans in `packages/web/src/coverage.ts`: the days of the current span every repository in scope holds, per source the number reads.
- Say it once beside the span's label rather than on every number, unless a number's source differs.
