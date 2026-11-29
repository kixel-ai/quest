# [S] Floor review size from total planned work in added or edited leaf quests

## Goal

When a PR adds or substantively edits leaf quest files under `quest/`, both `quest review` and pre-review `quest advise` floor the PR's resolved size at the total planned work those leaf quests represent (`max(PR size, plannedSize)`), computed by summing geometric weights over each leaf quest's `[Size]` header (`XS = 1`, `S = 2`, `M = 4`, `L = 8`, `XL = 16`, mapped back to `1 -> XS`, `2..3 -> S`, `4..7 -> M`, `8..15 -> L`, `16+ -> XL`). Existing `medium` risk flooring for `addedPlans` (`src/cli/review.ts:3131`) stays unchanged, and unsized epic/milestone `README.md` files (milestones and epics that still have children) are excluded.

## Plan

Decided 2026-11-28 (maintainer, `/quest-plan`):

- Escalation mechanism: ✅ floor PR size from total planned work (geometric sum: `XS = 1`, `S = 2`, `M = 4`, `L = 8`, `XL = 16`, mapping `16+ -> XL`) and keep the risk floor at `medium` (rejected: also forcing the risk floor to `high` on all quest-adding PRs; raising risk to `high` without scaling by planned work). On the review ladder (`src/cli/models.ts`), `XL + medium` naturally seats all three vendors (`XL` level: Astra high, Opus high, Neon medium) for large plans while a single `XS` quest plan leaves the resolved PR size unchanged.
- Trigger scope: ✅ apply the planned-work floor to any PR that adds or substantively edits leaf quest files, taking `max(PR size, plannedSize)` (rejected: `quest/`-only PRs only; newly added quest files only). This prevents large follow-up plans from slipping through on an `XS`/`S` code PR as well as on `quest-plan/*` PRs.
- Epic and milestone `README.md` edits: ✅ ignore unsized epic and milestone `README.md` edits and count only leaf quest files with `[Size]` headers (rejected: summing active children's weights for edited READMEs; fixing README edits at `L` or `high` risk).

Implementation guidance:

- Apply the same planned-work size floor via a shared helper called in `quest review` before the first lineup check (`src/cli/review.ts:3477`), guarded by `options.accept === undefined` (so an `S` PR adding an `XL` quest validates against `XL`'s lineup rather than being rejected prematurely when Sol and Opus are excluded, while `quest review --accept` still skips the `--attr-source` diff scan and preserves its saved-round sizing, seat checks, and Git 2.41 exemption), and in pre-review `quest advise` (`src/cli/advise.ts`), so both commands resolve the identical size for any PR head:
  - Keep explicit `--size` as the highest-precedence override, as today.
  - Otherwise, pass the pinned `mergeBase` and `head` into the helper and scan `mergeBase..head` with review's attribute-safe diff (matching `addedPlans` at `src/cli/review.ts:2636`, never diffing against `baseSha`, so concurrent `main` edits to unrelated quests cannot look like removals by the PR). Identify added or substantively edited leaf quest files under `quest/` using Quest's own leaf classification (so a non-permanent epic `README.md` that became a sized leaf quest once its last child merged still qualifies, while permanent milestones and epics with children stay excluded) and skip whole-file deletions. Exclude purely mechanical edits that only touch link/metadata sections (`## Required`, `## Related`, `## Closes`, `## Waiting`) such as `quest check --fix` or unblocking cleanups; count newly added leaf quests and any surviving leaf quest whose `mergeBase..head` diff adds or removes lines in the title, `## Goal`, or `## Plan`.
  - For each counted leaf quest file, read its `[Size]` header via `questSize(parse(...))`; for a modified file that already exists at `mergeBase`, take `max(mergeBaseSize, headSize)` so a PR cannot downgrade a quest's size header to lower its own review.
  - Sum the geometric weights (`XS = 1`, `S = 2`, `M = 4`, `L = 8`, `XL = 16`) and map the total back to a `Size` floor (`1 -> XS`, `2..3 -> S`, `4..7 -> M`, `8..15 -> L`, `16+ -> XL`). Take `max(resolvedSize, plannedSize)` and report the lifted source in `sized.from` (e.g., `planned (N quests)`).
- Keep `src/cli/review.ts:3131`'s `medium` risk floor for `addedPlans` unchanged.
- Update `quest review --help`, `quest advise --help`, and `README.md` (`AGENTS.md` requires keeping `README.md` examples consistent with `--help`), and add unit tests covering: single `XS`/`S`/`M`/`L`/`XL` additions, multi-quest sums crossing `S`/`M`/`L`/`XL` thresholds (e.g., four `M` quests -> `XL`), substantive additions and removals in `## Goal`/`## Plan` of a surviving leaf quest vs mechanical link-only cleanups and whole-file deletions, sized leaf `README.md` quests vs unsized epic/milestone `README.md` files, `max(mergeBaseSize, headSize)` anti-downgrade on edited quests, concurrent `main` edits past `mergeBase` not triggering false escalations, code PRs adding follow-up quests, parity between `quest review` and pre-review `quest advise`, `--accept` skipping the planned-work diff scan, and explicit `--size` override.

## Related

- [Level-escalation A/B test on stalled PRs](/quest/m0/rung-escalation-ab.md) - uses the same review ladder and starting-level calculation
