# [XS] Move quest's claimed m0 telemetry epic to m1

## Goal

kixel-ai/quest's `quest/m0/` holds real breakage, CI/merge-queue/cache/gate velocity quests (`ci/` included), the `kixel.quest` cutover (`visibility/`), and this quest. Once the remaining open PR claims under `quest/m0/telemetry/` drain, move `quest/m0/telemetry/` to `quest/m1/telemetry/` with `quest mv` and delete this quest.

## Plan

Decided 2026-12-02 (maintainer, `/quest-run` on [kixel-ai/quest#1176](https://github.com/kixel-ai/quest/pull/1176#issuecomment-7331857552)): ✅ m0 keeps only real breakage and everything else moves to m1, whose Goal leads with visibility, metrics, and CI (rejected: also keeping the `stable` rollout chain; also keeping the visibility epic). kixel-ai/quest#1176 shipped the guide's release-blocker rule and moved every unclaimed quest.

Amended 2026-12-06 (maintainer, `/quest-plan` prioritizing the `kixel.quest` cutover): ✅ keep [visibility](/quest/m0/visibility/README.md) and its cutover blockers in `m0` until `kixel.quest` switches to `packages/server` and retires the broken legacy Worker, and move unclaimed `host-metrics/` to `m1` now (rejected: creating a dedicated milestone ahead of `m0`; leaving `host-metrics/` in `m0`; demoting `visibility/` to `m1`).

Amended 2026-12-10 (maintainer, `/quest-plan` CI velocity overhaul and backlog audit): ✅ keep [ci](/quest/m0/ci/README.md) and all CI, merge-queue, cache, and gate velocity quests in `m0`. `insight/` (zero open claims) and `cache-savings-digest/` moved to `m1`, `advise-stop-sender.md` split into [post-review-disputes.md](/quest/m0/telemetry/post-review-disputes.md) (inside `telemetry/`) and [review-cross-host-stalls.md](/quest/m1/review-cross-host-stalls.md), and already-shipped `telemetry/sender-cadence.md` (empty draft PR [kixel-ai/quest#1189](https://github.com/kixel-ai/quest/pull/1189)) was deleted. Only `telemetry/` remains to move once its open PR claims clear.

`quest mv` refuses a quest with a claim branch or open PR, since claims are matched by branch name and a moved quest would read as unclaimed. Move `quest/m0/telemetry` to `quest/m1/telemetry` in one PR once no quest under `telemetry/` is claimed (check `quest check` after the move for links or plain-text mentions) and delete this quest. Avoid starting new claims under `quest/m0/telemetry/` while existing claims drain so `telemetry/` does not stay pinned in `m0`.

## Waiting

- kixel-ai/quest: open PRs hold claims in `telemetry/` ([kixel-ai/quest#1730](https://github.com/kixel-ai/quest/pull/1730), [kixel-ai/quest#1731](https://github.com/kixel-ai/quest/pull/1731), [kixel-ai/quest#1732](https://github.com/kixel-ai/quest/pull/1732)); `quest unblocked --unclaimed` stderr and `git ls-remote origin 'refs/heads/quest/m0/telemetry/*'` show which remain
