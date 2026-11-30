# [S] Land a bump on an ungated base through its landed pre-push gate

## Goal

On a base that requires no check and has no merge queue, which covers every repository between dropping pull-request CI and its kixel.quest merge queue going live, `quest land watch` runs the target's landed pre-push gate (`.githooks/pre-push` on the default branch, which runs `just ci`) on the bump head. It lands the bump when the gate passes and comments that the bump waits for a maintainer when it fails. Today it waits forever for pull-request checks that never come (`src/cli/land-bump.ts`, `settle`, the `found.length === 0 ? "PENDING"` branch).

Non-goals: changing how a gated base lands a bump (`land` already hands it to the queue, which checks the candidate), and replacing any repository's merge queue.

## Plan

Decided 2026-11-29 (maintainer, `/quest-plan` from [kixel-ai/kixel.quest#230](https://github.com/kixel-ai/kixel.quest/pull/230)'s kept follow-up):

- ✅ Run the target's landed pre-push gate on the bump head and land when it passes. The rejected options were landing an ungated bump that reports no checks without any check, which lands a pin bump untested, and dropping this in favor of per-repository exceptions until each queue is live. kixel.quest#230 used such an exception: it runs `check.yml` on its own `quest-bump` pull requests only, and removes that once its queue is live.

Agent recommendations, for the implementer:

- Run the gate as the hook file from the base's default branch, never from the bump head, so the bump's own commit cannot change what checks it. The bump only edits version files, so this checks the same code a human push would.
- Run it the way the host already builds the bump's Nix inputs (`hostTools`): no GitHub token and no write credentials in its environment, through `quest gate`.
- If the base is ungated and the default branch has no `.githooks/pre-push`, keep today's wait on pull-request checks. If the head also reports no checks and no workflow runs, comment once that nothing gates this bump and stop, rather than wait forever.
- If pull-request checks or workflows do report, keep requiring them as today, in addition to the gate.
- Once kixel.quest folds into kixel-ai/quest ([kixel-ai/kixel.quest's monorepo merge](https://github.com/kixel-ai/kixel.quest/blob/main/quest/m0/monorepo-merge.md)), kixel.quest stops being a bump target. moq-dev/moq and the other targets still need this.
- When kixel.quest's own queue is live, remove kixel.quest#230's `quest-bump` exception from its `check.yml`. kixel.quest's `self-queue` quest already records that.

Tests: on an ungated fake target whose head reports nothing, a passing gate lands the bump and a failing gate comments and marks it failed. The gate runs the default branch's hook and not the head's. A target with no hook and no checks gets the one "nothing gates this bump" comment. A gated target's path is unchanged.

## Related

- [kixel-ai/kixel.quest#230](https://github.com/kixel-ai/kixel.quest/pull/230) - dropped pull-request CI and added the interim `quest-bump` exception
