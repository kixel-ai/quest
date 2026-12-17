# [XS] Emit acceptedBy on findings-accepted review uploads after 0063 rollout

## Goal

Once `kixel.quest` is confirmed running migration `0063_advisor_acceptances.sql`, `quest review` emits `acceptedBy` (`"maintainer"` or `"advisor"`) on `findings accepted` review uploads (including carried acceptances) and removes `acceptedBy` from `packages/server/test/wire.ts` `Unsent`/`Unemitted`, leaving the server's order-based fallback in `packages/server/src/rows.ts` for a later post-fleet-rollout contraction.

## Plan

Auto-kept 2026-12-17 during `/quest-import` for [#2156](https://github.com/kixel-ai/quest/issues/2156) (expand-before-contract follow-up to [kixel-ai/quest#2151](https://github.com/kixel-ai/quest/pull/2151)).

Corrections to stale references in `#2156`:

- The server migration is `packages/server/migrations/0063_advisor_acceptances.sql` (not `0060_advisor_acceptances.sql`).
- The temporary server fallback in `packages/server/src/rows.ts` is order-based (`r.acceptedBy ?? (r.status !== undefined && r.order !== undefined ? "advisor" : "maintainer")`), not an `Advisor (` reason-prefix check.

Implementation guidance:

- Before emitting `acceptedBy`, verify migration `0063_advisor_acceptances.sql` is actually active on live `kixel.quest` (not merely bumped in `kixel-ai/dotfiles`), confirming `review_runs.accepted_by` and `finding_acceptances.accepted_by` exist and survive ingest read-back.
- Emit `acceptedBy: reviewed.acceptedBy` (`"maintainer"` or `"advisor"`) from `packages/cli/src/review-record.ts` on `findings accepted` runs, including `acceptedBy: "maintainer"` on moved carried acceptances (`moved` branch in `recordRounds`). Preserve the invariant that unresolved `Security pass:` findings cannot be auto-accepted.
- Remove `"acceptedBy"` from `Unsent.reviews` and `runs.acceptedBy=${string}` from `Unemitted.reviews` in `packages/server/test/wire.ts`, adding `acceptedBy` to `CANONICAL.reviews` and `ENUMS.reviews`, and verify `server-skew` passes.
- Keep the order-based fallback in `packages/server/src/rows.ts` intact until upgraded CLIs roll out and queued older records drain; file a separate contraction follow-up issue once fleet rollout completes.
- **Tests:** cover both `"maintainer"` and `"advisor"` values, a moved carried acceptance, and an older CLI omitting `acceptedBy`, verifying explicit `acceptedBy` wins over fallback inference.

## Waiting

- Host configuration: deploy `packages/server` with `packages/server/migrations/0063_advisor_acceptances.sql` on live `kixel.quest` (once deployed, an agent can verify `review_runs.accepted_by` and `finding_acceptances.accepted_by` via `quest query "DESCRIBE TABLE review_runs"` and `quest query "DESCRIBE TABLE finding_acceptances"`, plus an ingest read-back showing `acceptedBy` survives).

## Closes

- [#2156](https://github.com/kixel-ai/quest/issues/2156)
