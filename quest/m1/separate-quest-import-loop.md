# [M] Split /quest-import out of /quest-run into its own loop

## Goal

Decouple GitHub issue triage from `/quest-run` and turn `/quest-import` into its own standalone orchestrated loop, so `/quest-run` focuses solely on quests, PRs, and waits without fetching or triaging GitHub issues while `/quest-import` runs the full triage-to-merge loop independently.

Non-goals: broadening `/quest-run`'s existing auto-merge rules or `Ask first` exclusions from [kixel-ai/quest#1682](https://github.com/kixel-ai/quest/pull/1682), changing `/quest-import`'s tightened triage prompt format from [kixel-ai/quest#1721](https://github.com/kixel-ai/quest/pull/1721), or keeping `/quest-import` alive in a continuous daemon wait loop after current untagged issues settle.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan`), superseding the 2026-12-06 decision in [kixel-ai/quest#1458](https://github.com/kixel-ai/quest/pull/1458) to triage untagged issues inside `/quest-run`:

- ✅ **Standalone orchestrated `/quest-import` loop**: `/quest-import` runs in its own loop modeled on `/quest-run` — each round checks open untagged issues (excluding ones left open this run or in an open PR), delegates read-only triage via `delegate_task` on `quest models M --role advice` (falling back inline when unavailable/limited), settles clear internal issues and prompts the maintainer on open decisions and external/unconfirmed-author issues (preserving [kixel-ai/quest#1721](https://github.com/kixel-ai/quest/pull/1721)'s blank-line-spaced, options-carrying format), dispatches a worktree child (`quest models <size> --role advice`) to plan keepers into `quest-import/*` PRs and fix small `Fix` issues inline and run `/quest-review`, advances/merges its own PRs, re-checks for newly opened untagged issues, and stops when idle with all untagged issues and its own PRs settled or waiting (rejected: single-pass inline without delegation or re-check loop; continuous wait loop staying alive after settling current issues).
- ✅ **Merge rules inside `/quest-import`**: auto-merge maintainer-picked `quest-import/*` PRs (with no open or `Agent:` decisions) and clean inline `Fix` PRs (matching `/quest-run`'s write-access + passing review + zero `Ask first` exclusions bar) via `/quest-merge` once `/quest-review` passes; keep the normal pick prompt for unpicked or `Agent:`-decision `quest-import/*` PRs and any `Fix` PR hitting an `Ask first` exclusion (rejected: auto-merging unpicked auto-triaged `quest-import/*` PRs; prompting on every `Fix` PR).
- ✅ **Remove all issue fetching and triage from `/quest-run`**: delete `## Issues` and every untagged-issue fetch/summary check from `/quest-run`, while continuing to advance and merge already-open `quest-import/*` PRs under `/quest-run`'s normal PR and `Ask first` rules (prompting before merging `quest-import/*` PRs, like standalone `quest-plan/*` PRs, since `/quest-run` cannot know whether another session picked every keeper) (rejected: keeping an untagged-issue summary reminder in `/quest-run`; excluding already-open `quest-import/*` PRs from `/quest-run`).
- ✅ **Keep `#1682`'s `/quest-run` auto-merge rules unchanged**: no loosening of `Ask first` exclusions (rejected: expanding auto-merge beyond `#1682`).

This quest explicitly authorizes editing `assets/skills/` (`import.md`, `run.md`, `finish.md`, `afk.md`, `yolo.md`) and `quest/README.md`, and regenerating `.claude/skills/` and `.agents/skills/` stubs with `quest init`. Follow `quest guide prompting` — tighten prose rather than inflating skill sizes.

Implementation guidance:

- **`assets/skills/import.md`**:
  - Update frontmatter `description` to reflect the standalone issue-triage loop, add `Coordination` (and `Deletion` if needed for deleted planning PRs) to `guide`, and include `merge` in `skills` (`skills: plan, merge`).
  - Move the orchestrated loop mechanics from `run.md`'s old `## Issues` into `import.md`: fast-forward/refresh untagged open issues each round, dispatch one async read-only triage child via `delegate_task` on `quest models M --role advice` (`isolation: "worktree"` at fetched base, falling back inline), apply the existing internal auto-settle and external/decision prompt rules (keeping `#1721`'s blank-line-spaced, approaches-in-options format verbatim), dispatch a worktree child (`quest models <size> --role advice`) to write the `quest-import/<slug>` planning PR and any inline `Fix` PRs and run `/quest-review`, clean up finished worktrees per `Coordination`, and loop until idle with all untagged issues and its own PRs settled, skipped, or waiting.
  - Apply the settled merge rule: run `/quest-merge` inline without asking on maintainer-picked `quest-import/*` PRs with no open or `Agent:` decisions and on clean `Fix` PRs that meet `/quest-run`'s auto-merge bar (write access, passing counting review, passing checks, zero `Ask first` exclusions); use the normal pick prompt for unpicked or `Agent:`-decision `quest-import/*` PRs and any `Fix` PR hitting an `Ask first` exclusion (asking to close unpicked issues if a planning PR is deleted). Keep tracking-comment and `quest`-label timing accurate.
- **`assets/skills/run.md`**:
  - Update frontmatter `description` and opening paragraph to remove issue triage (`triaging new issues` / `triage issues`).
  - Delete the entire `## Issues` section and drop `## Issues` from the no-write-access skip list and from the `prs` filter description.
  - Under `## Pull requests` `Ask first`, keep `quest-import/*` PRs prompted (alongside standalone `quest-plan/*` PRs) since `/quest-run` no longer originates them and cannot assume every keeper was picked; continue advancing already-open `quest-import/*` PRs normally.
  - Under `## Loop`, remove untagged-issue refreshes and untagged-issue / `quest-import/*` summary items so `/quest-run` makes zero GitHub issue reads.
- **`assets/skills/finish.md`, `assets/skills/afk.md`, `assets/skills/yolo.md`**:
  - `finish.md`: remove issue-triage / `/quest-import` exemption and untagged-issue listing tied to `/quest-run`.
  - `afk.md`: keep `/quest-import` under `Wait for the user` and remove `/quest-run`'s issue-list summary reference.
  - `yolo.md`: drop `triage` from the local-only list since `/quest-run` no longer runs triage.
- **Docs, stubs, and records**:
  - Update `README.md` (skill table and `/quest-run` / `/quest-import` prose), `docs/getting-started.md`, and `quest/README.md` (recording the 2026-12-10 amendment superseding `#1458`).
  - Run `bun run --silent quest init` so `.claude/skills/` and `.agents/skills/` stubs match the updated frontmatter descriptions.
- **Tests**:
  - Update `test/skills.test.ts` to assert `/quest-run` contains no issue-triage section or issue-listing summary, `/quest-import` defines the standalone orchestrated loop with its settled merge rules and `#1721` prompt format, `finish.md`/`afk.md`/`yolo.md` match, and inline skill size limits pass. Run `just check` and `just test`.

## Related

- [Commit and push decision-blocked draft checkpoints before prompting](/quest/m1/decision-checkpoint-push.md) - sibling workflow quest planned together
- [Audit agent instructions](/quest/m1/audit-instructions.md) - also updates `assets/skills/run.md` loop guidance
