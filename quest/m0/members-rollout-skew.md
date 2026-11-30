# [S] Make the membership refresh safe across mixed Tokens object versions

## Goal

A deploy that changes how membership is read cannot deny valid members while a `Tokens` object still runs the previous code: the new Worker's membership refresh reaches an old object and populates `org_memberships` too, or the gate waits until it can.

## Plan

`scripts/rpc.ts:4` documents that after a deploy the Worker is new at once while each Durable Object restarts over about five minutes, so new code calls old objects. The internal-only PR's gate calls `Tokens.fresh`, which an old object serves by refreshing only the legacy `access_at`; a member with no `org_memberships` row is then sent to sign-in and their tokens get 503 until the object restarts.

- Put the membership read in the Worker or a new RPC name the old object lacks, so a call to an old object fails loudly and falls back to reading directly, instead of succeeding without writing rows. Keep `Tokens` the only writer of a person's rows (or serialize the Worker's write against it).
- Or stage it: ship the refresh one deploy before the gate enforces.
- Cover it with a test that runs the new Worker against an object typed as the previous class, and with `scripts/skew.ts`.
