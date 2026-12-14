# [S] Name the carrier of each carried finding on review posts

## Goal

`quest review` names, on each `superseded` outcome of a finding a later round carried forward, the finding that carries it (`FindingOutcome.carriedTo`), so `v_dispute_rulings` credits the maintainer's attested `--accept` of a handed-back dispute that a reviewer carried into a later round on the same diff, instead of leaving it `handed-back`.

Non-goals: the core parser, the `finding_supersessions` carrier columns, and the view (`packages/server/migrations/0052_dispute_rulings.sql`), which already take and follow `carriedTo`.

## Plan

Split 2026-12-13 from dispute ruling telemetry to keep `server-skew`'s expand-before-contract order: the server takes `carriedTo` first, and this sender follows once it is deployed.

- In `settledOutcomes` (`packages/cli/src/review.ts`), set `carriedTo` on each `open` disposition's supersession to the round's finding whose `carries` names that number, as `{ harness, session, round, finding }` of the round the same post stores.
- In the acceptance's outcomes, set `carriedTo` to the accepted copy (`own`) on a carried predecessor's supersession.
- Leave it off supersessions that drop a finding (a new session, or one `--new` resets).
- If review posts still reach the legacy `kixel.quest` Worker, strip `carriedTo` for it until its parser takes the field.
- Remove `carriedTo` from `Unsent` in `packages/server/test/wire.ts`, fill it on a superseded outcome in the canonical reviews payload, and verify `server-skew` passes.

Tests: a round carrying a finding, and an acceptance replacing a carried predecessor, post supersessions naming their carriers; a dropped finding's supersession names none.

## Waiting

- Host configuration: deploy `packages/server` with its migrations from a commit holding `finding_supersessions.carried_round`, and verify with `quest query "DESCRIBE TABLE finding_supersessions"` before releasing this sender.
