# [XS] Move quest's claimed m0 epics to m1

## Goal

kixel-ai/quest's `quest/m0/` holds only real breakage: this quest, [scheduled green](/quest/m0/scheduled-green/README.md), [shared forge read quota](/quest/m0/forge-read-quota.md), and [suite load timeouts](/quest/m0/suite-load-timeouts.md). The epics still in m0 only because open PRs claimed quests in them move to `quest/m1/` with `quest mv`: `ci/`, `visibility/`, `telemetry/`, `insight/`, `host-metrics/`, plus [stall detection](/quest/m0/advise-stop.md) and [review levels](/quest/m0/review-third-seat.md), which telemetry's dispute rulings require and so move with it.

## Plan

Decided 2026-12-02 (maintainer, `/quest-run` on [kixel-ai/quest#1176](https://github.com/kixel-ai/quest/pull/1176#issuecomment-7331857552)): ✅ m0 keeps only real breakage and everything else moves to m1, whose Goal leads with visibility, metrics, and CI (rejected: also keeping the `stable` rollout chain; also keeping the visibility epic). kixel-ai/quest#1176 shipped the guide's release-blocker rule and moved every unclaimed quest.

`quest mv` refuses a quest with a claim branch or open PR, since claims are matched by branch name and a moved quest would read as unclaimed. Move each epic once no quest under it is claimed (`quest unblocked --unclaimed` stderr lists the holds; as of 2026-12-02, kixel-ai/quest#1092 holds `ci/task-cache-remote.md`, kixel-ai/quest#1180 `visibility/cache-worker.md`, kixel-ai/quest#1084, kixel-ai/quest#1189, and kixel-ai/quest#1190 quests in `telemetry/`, and kixel-ai/quest#1140 `insight/cross-repo-culprits.md`; `host-metrics/` has no claim and can move at once, since an m1 quest may require an m0 one). An m0 quest can't require an m1 one, so order the moves: `telemetry/`, `advise-stop.md`, and `review-third-seat.md` move together, and `visibility/` moves last or in the same PR as every remaining epic, since quests in `ci/`, `host-metrics/`, `insight/`, and `telemetry/` require it. Run `quest check` after each move and fix the plain-text mentions it reports. One PR makes the remaining moves once the claims clear and deletes this quest.

## Waiting

- kixel-ai/quest: open PRs hold claims in `ci/` (kixel-ai/quest#1092), `visibility/` (kixel-ai/quest#1180), `telemetry/` (kixel-ai/quest#1084, kixel-ai/quest#1189, kixel-ai/quest#1190), and `insight/` (kixel-ai/quest#1140); `quest unblocked --unclaimed` stderr and `git ls-remote origin 'refs/heads/quest/m0/*'` show which remain

## Related

- [Hold every PR into stable while main's quest/m0/ holds a quest](/quest/m0/ci/m0-gate.md) - enforces the rule this applies
