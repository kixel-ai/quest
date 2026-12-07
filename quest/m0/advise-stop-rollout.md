# [XS] Verify production ingest stores cross-host stall detection's review runs

## Goal

Production `kixel.quest` ingest stores and reads back the review-run fields [the cross-host stall detection sender](/quest/m0/advise-stop-sender.md) posts, so stall detection's cross-host score trajectory and dispute history are real before a release ships that sender.

## Plan

Split 2026-12-06 from cross-host stall detection ([kixel-ai/quest#1483](https://github.com/kixel-ai/quest/issues/1483)): this check needs the server [ingest and wire changes](https://github.com/kixel-ai/quest/pull/1507) deployed, so it can't sit on that code quest without making it unclaimable. The CLI sender quest `Required`s this rollout, so no release ships the sender before production accepts what it posts. It stays in `m0` and moves with the sender if [m0-blocks-releases.md](/quest/m0/m0-blocks-releases.md) moves them to `m1`.

Once the wait clears, claim with `quest start --cleared` and verify against `POST /ingest/reviews` (with `QUEST_INGEST_TOKEN`) and `POST /api/query` (with `QUEST_QUERY_TOKEN`) that a review run carrying `level`, updated `disputes` (peer refutation + tiebreaker ruling/model), `rulesVersion`, finding `body`, and round `notes` is stored and read back cleanly, and that a same-upload `"refuted"` outcome for the sender's own finding succeeds without prior records. Record the result in the PR. Delete this quest only when every check passes; if production drops or rejects a field, file an issue for it and keep this quest (with a `## Waiting` item on the fix), so the sender stays blocked.

## Waiting

- ClickHouse ingest rollout: production `https://kixel.quest` serves `POST /ingest/reviews` and `POST /api/query` from [the ClickHouse ingest server](https://github.com/kixel-ai/quest/pull/1258), deployed from a commit that includes [the `PostedDispute` ingest change](https://github.com/kixel-ai/quest/pull/1507). Check the deployed server's revision in the host configuration.
