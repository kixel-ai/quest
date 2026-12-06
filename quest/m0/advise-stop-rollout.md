# [XS] Verify production ingest stores cross-host stall detection's review runs

## Goal

Production `kixel.quest` ingest stores and reads back the review-run fields [cross-host stall detection](/quest/m0/advise-stop.md) posts, so stall detection's cross-host score trajectory and dispute history are real before a release ships its sender.

## Plan

Split 2026-12-06 from [cross-host stall detection](/quest/m0/advise-stop.md) ([kixel-ai/quest#1483](https://github.com/kixel-ai/quest/issues/1483)): this check needs that quest's ingest and wire changes deployed, so it can't sit on the code quest without making it unclaimable. It stays in `m0` so a release can't ship the sender before production accepts what it posts; it moves with `advise-stop.md` if [m0-blocks-releases.md](/quest/m0/m0-blocks-releases.md) moves that quest to `m1`.

Once the wait clears, claim with `quest start --cleared` and verify against `POST /ingest/reviews` (with `QUEST_INGEST_TOKEN`) and `POST /api/query` (with `QUEST_QUERY_TOKEN`) that a review run carrying `level`, updated `disputes` (peer refutation + tiebreaker ruling/model), `rulesVersion`, finding `body`, and round `notes` is stored and read back cleanly, and that a same-upload `"refuted"` outcome for the sender's own finding succeeds without prior records. Record the result in the PR, which deletes this quest; file an issue for any field production drops.

## Waiting

- ClickHouse ingest rollout: production `https://kixel.quest` serves `POST /ingest/reviews` and `POST /api/query` from [the ClickHouse ingest server](https://github.com/kixel-ai/quest/pull/1258), deployed from a commit that includes cross-host stall detection's `PostedDispute` ingest change (the PR deleting `quest/m0/advise-stop.md`). Check the deployed server's revision in the host configuration.

## Required

- [Cross-host score-progress stall detection and verdict invariant](/quest/m0/advise-stop.md) - adds the `disputes` fields and ingest this verifies
