# [S] Record excluded draws for review experiments without hiding later real draws

## Goal

Record `EXCLUDED` (`"excluded"`) for `M` PRs deliberately kept out of `review-m-single-opus` (guarded, contributor, non-writer, or docs-only), matching [kixel-ai/quest#2651](https://github.com/kixel-ai/quest/pull/2651)'s writer-side behavior so excluded `M` PRs stop inflating `arm = 'unknown'` on the experiments panel — while ensuring a PR excluded on an earlier head (e.g. docs-only) that later draws a real arm (`A` or `B`) keeps its real draw.

Non-goals: enrolling guarded, contributor, non-writer, or docs-only PRs into single-seat review, or changing historical rows already stored in ClickHouse.

## Plan

- **Record `EXCLUDED` in `quest review` (`packages/cli/src/review/review.ts`)**:
  - Today `drawn(at)` returns `null` whenever `drawKey === undefined`, `!writerPR`, `both` (contributor or guarded), or `docsOnly`, causing `routing(entry)` to omit `REVIEW_M_SINGLE_OPUS.id` from `routing.experiments`.
  - When `REVIEW_M_SINGLE_OPUS.sizes` includes `level` (or for any active reviewer experiment covering `level`) and the PR is intentionally kept out (`!writerPR || both || docsOnly` when a PR is identified), record `{ [REVIEW_M_SINGLE_OPUS.id]: EXCLUDED }` in `routing.experiments` (keeping `drawn` / `single` logic unchanged so review seating is identical). Leave unassociated local branch reviews with no PR (`pull === undefined`) unrecorded or `EXCLUDED` as appropriate so they never confuse PR-level attribution.
- **Prefer real arms over `excluded` when aggregating draws (`packages/server/migrations/views/sessions.sql`, `packages/server/migrations/views/reviews.sql`, `packages/server/dashboards/routing.ts`)**:
  - `v_sessions` (`sessions.sql`), `ui_reviewer_pulls` (`reviews.sql`), and `reviewed` (`dashboards/routing.ts`) currently collapse per-experiment draws with `minMap` ordered by `(end, session, v)` / `(start, session, v)`.
  - If head 1 of an `M` PR is docs-only (`excluded`) and head 2 adds code (`A` or `B`), the earliest tuple is `excluded`, which would drop the real draw.
  - Update the `minMap` sort tuple for reviewer/session experiment draw aggregation to rank real arms ahead of `excluded` (e.g. `(v = 'excluded', timestamp, session, v)` -> taking element `.4` as the arm), so:
    1. A PR excluded on head 1 and drawn `A`/`B` on head 2 resolves to its earliest real draw (`A`/`B`).
    2. A PR drawn `A` on head 1 and later guarded (`excluded`) on head 2 still resolves to its earliest real draw (`A`).
    3. A PR excluded on every reviewed head resolves to `excluded`, which `experimentQueries` (`packages/server/dashboards/routing.ts`) already filters out of `unknown` via `EXCLUDED`.
- **Tests (`packages/cli/test/`, `packages/server/test/experiments.test.ts`)**:
  - CLI tests confirming guarded, contributor, and docs-only `M` reviews record `experiments["review-m-single-opus"] = "excluded"` while enrolled unguarded writer `M` PRs record `"A"` or `"B"`.
  - ClickHouse tests in `packages/server/test/experiments.test.ts` confirming:
    - an `M` PR with only `excluded` rounds is absent from `arm = 'unknown'` and from `A`/`B`;
    - an `M` PR with `excluded` on round 1 followed by `"A"` or `"B"` on round 2 counts under its real arm (never dropped as `excluded` or `unknown`);
    - an `M` PR with no recorded experiment entry at all (e.g. legacy CLI or broken routing) still surfaces under `arm = 'unknown'`.
  - Run `just check` and `just test`.

## Closes

- [#2659](https://github.com/kixel-ai/quest/issues/2659)

## Related

- [Read out the M single-seat Opus review experiment](/quest/m1/experiments/m-single-opus-readout.md) - reads out `review-m-single-opus` from ClickHouse
