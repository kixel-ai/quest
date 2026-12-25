# [S] Archive historical quest/README.md decisions into per-decision files under docs/decisions

## Goal

Stop concurrent planning and feature PRs from colliding on the append-only 44.7 KB decision log inside `quest/README.md` (133 commits, 128 overlapping 24 h hunk pairs, and 11/96 real merge-queue `merge_conflict` drops in 90 days) and shave ~110 ms off every `quest check` run by moving historical `Decided`/`Amended` entries into immutable per-decision files under `docs/decisions/YYYY-MM-DD-<slug>.md` while keeping `quest/README.md` as a concise current-state root document.

Non-goals: altering the `quest` CLI's quest-tree contract or `quest/README.md`'s role as the tree root, rewriting historical decision records, or editing `packages/cli/assets/` rules/skills.

## Plan

Decided 2026-12-25 (maintainer authorization, conflict-magnet & inner-loop audit): ✅ move historical `quest/README.md` `## Plan` decision paragraphs into immutable per-decision files under `docs/decisions/YYYY-MM-DD-<slug>.md`, replacing the 44.7 KB append-only log in `quest/README.md` with a concise current-state architectural summary and a pointer to `docs/decisions/` (rejected: keeping the monolithic decision log in `quest/README.md`; deleting historical decision rationale outright).

Measured impact:
- `quest/README.md` alone takes 109.8 ms of `quest check`'s 334.8 ms `mdast` parse time (one-third of parsing the entire 39-file quest tree) and accounts for 11.5% of real merge-queue conflict drops because unrelated PRs append new `Decided`/`Amended` paragraphs to the bottom of the same `## Plan` section.
- Writing each new cross-cutting decision as its own `docs/decisions/YYYY-MM-DD-<slug>.md` file turns append-only edits into disjoint file additions that never collide in Git.

Implementation:

- **Create `docs/decisions/` archive**:
  - Extract each settled historical decision / amendment chain currently in `quest/README.md`'s `## Plan` into a dated, self-contained Markdown file `docs/decisions/YYYY-MM-DD-<slug>.md` preserving exact dates, PR/issue links, `✅` picks, rejected options, and superseding links (`Superseded by: ...`) with zero information loss.
  - Group tightly coupled amendments that supersede the same decision into one cohesive topic ADR (or cross-link dated files cleanly) so readers can find current policy immediately without wading through superseded history.
- **Slim `quest/README.md`**:
  - Keep `quest/README.md`'s `# Quest` heading and `## Goal` intact.
  - Replace the multi-page `## Plan` history wall with a crisp current-state summary pointing to `docs/decisions/` and stating the convention: record new cross-cutting architectural decisions as new files under `docs/decisions/YYYY-MM-DD-<slug>.md` (never by appending to `quest/README.md`).
  - Verify no broken relative or root-absolute links remain in `quest/` or `docs/` (`rg 'quest/README\.md#'` and `bun run --silent quest check`).
- **Verification**:
  - Run `bun run --silent quest check`, `bun run --silent quest --root examples/export check`, and `just check && just test`.
  - Measure `quest check` parse time before/after to confirm the ~100 ms reduction on `quest/README.md`.
