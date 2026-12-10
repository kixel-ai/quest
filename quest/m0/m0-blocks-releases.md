# [XS] Move quest's claimed m0 epics to m1

## Goal

kixel-ai/quest's `quest/m0/` holds real breakage, CI/merge-queue/cache/gate velocity quests (`ci/` included), the `kixel.quest` cutover (`visibility/`), and this quest. The remaining non-cutover, non-velocity epics still in m0 only because open PRs claimed quests in them move to `quest/m1/` with `quest mv`: `telemetry/`, `insight/`, plus [stall detection's sender](/quest/m0/advise-stop-sender.md), which telemetry's dispute rulings require and so moves with it.

## Plan

Decided 2026-12-02 (maintainer, `/quest-run` on [kixel-ai/quest#1176](https://github.com/kixel-ai/quest/pull/1176#issuecomment-7331857552)): ✅ m0 keeps only real breakage and everything else moves to m1, whose Goal leads with visibility, metrics, and CI (rejected: also keeping the `stable` rollout chain; also keeping the visibility epic). kixel-ai/quest#1176 shipped the guide's release-blocker rule and moved every unclaimed quest.

Amended 2026-12-06 (maintainer, `/quest-plan` prioritizing the `kixel.quest` cutover): ✅ keep [visibility](/quest/m0/visibility/README.md) and its cutover blockers in `m0` until `kixel.quest` switches to `packages/server` and retires the broken legacy Worker, and move unclaimed `host-metrics/` to `m1` now (rejected: creating a dedicated milestone ahead of `m0`; leaving `host-metrics/` in `m0`; demoting `visibility/` to `m1`).

Amended 2026-12-10 (maintainer, `/quest-plan` CI velocity overhaul): ✅ development velocity is priority #1, so keep [ci](/quest/m0/ci/README.md) and all CI, merge-queue, cache, and gate velocity quests in `m0`; only `telemetry/`, `insight/`, and [stall detection's sender](/quest/m0/advise-stop-sender.md) move to `m1` once their open PR claims clear.

`quest mv` refuses a quest with a claim branch or open PR, since claims are matched by branch name and a moved quest would read as unclaimed. Move each remaining epic once no quest under it is claimed (`quest unblocked --unclaimed` stderr lists the holds; as of 2026-12-06, kixel-ai/quest#1084, kixel-ai/quest#1189, kixel-ai/quest#1319, and kixel-ai/quest#1320 hold quests in `telemetry/`, and kixel-ai/quest#1512 holds `insight/unindexed-culprits.md`). An m0 quest can't require an m1 one, so move `telemetry/` and `advise-stop-sender.md` together (and check `quest check` after each move for links or plain-text mentions). One PR makes the remaining moves once the claims clear and deletes this quest.

## Waiting

- kixel-ai/quest: open PRs hold claims in `telemetry/` (kixel-ai/quest#1084, kixel-ai/quest#1189, kixel-ai/quest#1319, kixel-ai/quest#1320) and `insight/` (kixel-ai/quest#1512); `quest unblocked --unclaimed` stderr and `git ls-remote origin 'refs/heads/quest/m0/*'` show which remain
