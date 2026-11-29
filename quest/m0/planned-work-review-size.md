# [S] Floor review size from max planned leaf quest size and drop the inherent quest risk floor

## Goal

When a PR adds or substantively edits leaf quest files under `quest/`, both `quest review` and pre-review `quest advise` floor the PR's resolved size at the **maximum** size among those leaf quests (`max(PR size, maxPlannedSize)`), rather than summing sizes. Because review size now scales with the largest planned quest, drop the inherent `medium` risk floor for PRs that add lines under `quest/` (`src/cli/review.ts:3130-3131` and `classifyPrompt` at `src/cli/review.ts:2689-2694`), letting the risk classifier assign `low`, `medium`, or `high` normally while keeping `DEFAULT_CLASSES`'s built-in `quest` automatic class scoped to removing or cutting plans (`src/core/risk.ts:50-52`). Unsized epic/milestone `README.md` files (milestones and epics that still have children) remain excluded from the size floor.

## Plan

Decided 2026-11-28 (maintainer, `/quest-plan`, amended after PR #1028):

- Escalation mechanism: ✅ floor PR size at the **max** `[Size]` among added or substantively edited leaf quests, and drop the inherent `medium` risk floor for quest-adding PRs (rejected: geometric sum `XS=1..XL=16` over planned quests; keeping the `medium` risk floor for `addedPlans`; forcing `high` risk on quest PRs).
- Trigger scope: ✅ apply the planned-work floor to any PR that adds or substantively edits leaf quest files, taking `max(PR size, maxPlannedSize)` (rejected: `quest/`-only PRs only; newly added quest files only). This prevents large follow-up plans from slipping through on an `XS`/`S` code PR as well as on `quest-plan/*` PRs.
- Epic and milestone `README.md` edits: ✅ ignore unsized epic and milestone `README.md` edits and count only leaf quest files with `[Size]` headers (rejected: counting active children's sizes for edited READMEs; fixing README edits at `L` or `high` risk).

Implementation guidance:

- Apply the same max-planned-size floor via a shared helper called in `quest review` before the first lineup check (`src/cli/review.ts:3477`), guarded by `options.accept === undefined` (so an `S` PR adding an `XL` quest validates against `XL`'s lineup rather than being rejected prematurely when Sol and Opus are excluded, while `quest review --accept` still skips the `--attr-source` diff scan and preserves its saved-round sizing, seat checks, and Git 2.41 exemption), and in pre-review `quest advise` (`src/cli/advise.ts`), so both commands resolve the identical size for any PR head:
  - Keep explicit `--size` as the highest-precedence override, as today.
  - Otherwise, pass the pinned `mergeBase` and `head` into the helper and scan `mergeBase..head` with review's attribute-safe diff (matching `addedPlans` at `src/cli/review.ts:2636`, never diffing against `baseSha`, so concurrent `main` edits to unrelated quests cannot look like removals by the PR). Identify added or substantively edited leaf quest files under `quest/` using Quest's own leaf classification (so a non-permanent epic `README.md` that became a sized leaf quest once its last child merged still qualifies, while permanent milestones and epics with children stay excluded) and skip whole-file deletions. Exclude purely mechanical edits that only touch link/metadata sections (`## Required`, `## Related`, `## Closes`, `## Waiting`) such as `quest check --fix` or unblocking cleanups; count newly added leaf quests and any surviving leaf quest whose `mergeBase..head` diff adds or removes lines in the title, `## Goal`, or `## Plan`.
  - For each counted leaf quest file, read its `[Size]` header via `questSize(parse(...))`; for a modified file that already exists at `mergeBase`, take `max(mergeBaseSize, headSize)` so a PR cannot downgrade a quest's size header to lower its own review.
  - Take the maximum size across all counted leaf quests (`maxPlannedSize`), then take `max(resolvedSize, maxPlannedSize)` and report the lifted source in `sized.from` (e.g., `planned (quest/m4/verified/ml-dsa.md)` or `planned (N quests)`).
- Drop the inherent `medium` risk floor for quest additions:
  - Remove `const floor: Tier = planned.length > 0 ? "medium" : "low"` in `src/cli/review.ts:3130-3131` (always allowing `"low"` unless `heldHigh` or the classifier picks higher) and remove the `planned` prompt clause in `classifyPrompt` (`src/cli/review.ts:2689-2694`) and any now-unused `addedPlans` call if superseded by the leaf scan.
  - Keep `DEFAULT_CLASSES`'s built-in `quest` automatic class (`src/core/risk.ts:50-52`) scoped to removing or cutting plans, so a `low`-risk PR that adds new plans still gets `class: null` (requiring a maintainer pick) rather than auto-landing.
  - Update `src/core/risk.ts:40-44` (`PLANS` doc comment), `RISK.md:45-47`, `README.md`, `quest review --help`, and `quest advise --help` (`AGENTS.md` requires keeping `README.md` examples consistent with `--help`).
- Add unit tests covering: single `XS`/`S`/`M`/`L`/`XL` additions, multi-quest additions taking `max` rather than sum (e.g., four `M` quests stay `M`; one `S` + one `XL` -> `XL`), substantive additions and removals in `## Goal`/`## Plan` of a surviving leaf quest vs mechanical link-only cleanups and whole-file deletions, sized leaf `README.md` quests vs unsized epic/milestone `README.md` files, `max(mergeBaseSize, headSize)` anti-downgrade on edited quests, concurrent `main` edits past `mergeBase` not triggering false escalations, code PRs adding follow-up quests, parity between `quest review` and pre-review `quest advise`, `--accept` skipping the planned-work diff scan, explicit `--size` override, and classifier allowing `low` risk on quest-adding PRs without matching the built-in `quest` automatic class.

## Related

- [Level-escalation A/B test on stalled PRs](/quest/m0/rung-escalation-ab.md) - uses the same review ladder and starting-level calculation
