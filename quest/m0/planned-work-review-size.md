# [S] Floor review size from total planned work in added or edited leaf quests

## Goal

When a PR adds or substantively edits leaf quest files under `quest/`, `quest review` floors the PR's review size at the total planned work those leaf quests represent (`max(PR size, plannedSize)`), computed by summing geometric weights over each leaf quest's `[Size]` header (`XS = 1`, `S = 2`, `M = 4`, `L = 8`, `XL = 16`, mapped back to `1 -> XS`, `2..3 -> S`, `4..7 -> M`, `8..15 -> L`, `16+ -> XL`). Existing `medium` risk flooring for `addedPlans` (`src/cli/review.ts:3131`) stays unchanged, and epic/milestone `README.md` files are ignored by the planned-work floor.

## Plan

Decided 2026-11-28 (maintainer, `/quest-plan`):

- Escalation mechanism: ✅ floor PR size from total planned work (geometric sum: `XS = 1`, `S = 2`, `M = 4`, `L = 8`, `XL = 16`, mapping `16+ -> XL`) and keep the risk floor at `medium` (rejected: also forcing the risk floor to `high` on all quest-adding PRs; raising risk to `high` without scaling by planned work). On the review ladder (`src/cli/models.ts`), `XL + medium` naturally seats all three vendors (`XL` level: Astra high, Opus high, Neon medium) for large plans while a single `XS` quest plan stays cheap at `XS`.
- Trigger scope: ✅ apply the planned-work floor to any PR that adds or substantively edits leaf quest files, taking `max(PR size, plannedSize)` (rejected: `quest/`-only PRs only; newly added quest files only). This prevents large follow-up plans from slipping through on an `XS`/`S` code PR as well as on `quest-plan/*` PRs.
- Epic and milestone `README.md` edits: ✅ ignore epic and milestone `README.md` edits and count only leaf quest files with `[Size]` headers (rejected: summing active children's weights for edited READMEs; fixing README edits at `L` or `high` risk).

Implementation guidance:

- Extend `reviewSize` (`src/cli/review.ts:464`) or compose beside it from the diff `mergeBase..head` (reusing `addedPlans`'s diff plumbing at `src/cli/review.ts:2636`):
  - Keep explicit `--size` as the highest-precedence override, as today.
  - Otherwise, scan added or substantively edited leaf quest files under `quest/` (excluding `README.md` and pure deletions). Exclude purely mechanical edits that only remove lines or touch link lists (`## Required`, `## Related`, `## Closes`, `## Waiting`) such as `quest check --fix` or unblocking cleanups; count newly added leaf quests and edits that add lines in the title, `## Goal`, or `## Plan`.
  - For each counted leaf quest file, read its `[Size]` header via `questSize(parse(...))`; for a modified file that already exists at `baseSha`, take `max(baseSize, headSize)` so a PR cannot downgrade a quest's size header to lower its own review.
  - Sum the geometric weights (`XS = 1`, `S = 2`, `M = 4`, `L = 8`, `XL = 16`) and map the total back to a `Size` floor (`1 -> XS`, `2..3 -> S`, `4..7 -> M`, `8..15 -> L`, `16+ -> XL`). Take `max(resolvedSize, plannedSize)` and report the lifted source in `sized.from` (e.g., `planned (N quests)`).
- Keep `src/cli/review.ts:3131`'s `medium` risk floor for `addedPlans` unchanged.
- Update `quest review --help` and `README.md` (`AGENTS.md` requires keeping `README.md` examples consistent with `--help`), and add unit tests covering: single `XS`/`S`/`M`/`L`/`XL` additions, multi-quest sums crossing `S`/`M`/`L`/`XL` thresholds (e.g., four `M` quests -> `XL`), substantive edits vs mechanical link-only cleanups and pure deletions, `max(baseSize, headSize)` anti-downgrade on edited quests, epic/milestone `README.md` edits ignored, code PRs adding follow-up quests, and explicit `--size` override.

## Related

- [Level-escalation A/B test on stalled PRs](/quest/m0/rung-escalation-ab.md) - uses the same review ladder and starting-level calculation
