# [M] Split /quest-import out of /quest-run into its own loop

## Goal

Decouple GitHub issue triage from `/quest-run` and turn `/quest-import` into its own standalone orchestrated loop, so `/quest-run` focuses solely on quests, PRs, and waits without listing or triaging GitHub issues while `/quest-import` runs the full triage-to-merge loop independently.

Non-goals: broadening `/quest-run`'s non-import auto-merge rules or loosening `Ask first` exclusions from [kixel-ai/quest#1682](https://github.com/kixel-ai/quest/pull/1682), changing `/quest-import`'s tightened triage prompt format from [kixel-ai/quest#1721](https://github.com/kixel-ai/quest/pull/1721), or keeping `/quest-import` alive in a continuous daemon wait loop after current untagged issues settle.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan`), superseding the 2026-12-06 decision in [kixel-ai/quest#1458](https://github.com/kixel-ai/quest/pull/1458) to triage untagged issues inside `/quest-run` and amending the 2026-12-08 auto-merge rule in [kixel-ai/quest#1682](https://github.com/kixel-ai/quest/pull/1682) for `quest-import/*` PRs:

- ✅ **Standalone orchestrated `/quest-import` loop**: `/quest-import` runs in its own loop modeled on `/quest-run` — each round checks open untagged issues (excluding ones left open this run or in an open PR), delegates read-only triage via `delegate_task` on `quest models M --role advice` (falling back inline when unavailable/limited; keeping the delegated read-only early return so the triage child skips the loop and makes no edits or GitHub writes), settles clear internal issues and prompts the maintainer on open decisions and external/unconfirmed-author issues (preserving [kixel-ai/quest#1721](https://github.com/kixel-ai/quest/pull/1721)'s blank-line-spaced, options-carrying format), dispatches a worktree child (`quest models <size> --role advice`) to plan keepers into `quest-import/*` PRs and fix small `Fix` issues inline and run `/quest-review`, advances/merges its own PRs, re-checks for newly opened untagged issues, and stops when idle with all untagged issues and its own PRs settled or waiting (rejected: single-pass inline without delegation or re-check loop; continuous wait loop staying alive after settling current issues).
- ✅ **Merge rules inside `/quest-import` (single-source shared bar)**: share `/quest-run`'s full `Auto-merge` and `Ask first` rules — including `unless CONTRIBUTING.md opts out` — in `assets/AGENTS.md` so both loops load one source of truth via `guide:`. Clean inline `Fix` PRs follow that full shared `Auto-merge` rule (including the `CONTRIBUTING.md` opt-out, write access, passing counting review and checks, and zero `Ask first` exclusions); `import.md` adds only its delta to auto-merge maintainer-picked `quest-import/*` PRs with no open or `Agent:` decisions (matching `/quest-plan`, since the maintainer already picked them), while keeping the normal pick prompt for unpicked or `Agent:`-decision `quest-import/*` PRs and any `Fix` PR hitting a `CONTRIBUTING.md` opt-out or `Ask first` exclusion (rejected: auto-merging unpicked auto-triaged `quest-import/*` PRs; prompting on every `Fix` PR; duplicating the auto-merge bar in `import.md`).
- ✅ **Remove all inbox issue listing and triage from `/quest-run`**: delete `## Issues` and all untagged-issue listing/summary fetches from `/quest-run` (retaining `quest waiting --check` lookups for linked wait references), while continuing to advance and merge already-open `quest-import/*` PRs under `/quest-run`'s normal PR and `Ask first` rules (prompting before merging any `quest-import/*` PR in `/quest-run`, like standalone `quest-plan/*` PRs, since `/quest-run` no longer runs triage and cannot assume another session picked every keeper) (rejected: keeping an untagged-issue summary reminder in `/quest-run`; excluding already-open `quest-import/*` PRs from `/quest-run`).
- ✅ **Keep `#1682`'s non-import `/quest-run` auto-merge rules unchanged**: no loosening of `Ask first` exclusions (rejected: expanding auto-merge beyond `#1682`).

This quest explicitly authorizes editing `assets/AGENTS.md`, `assets/skills/` (`import.md`, `run.md`, `finish.md`, `afk.md`, `yolo.md`), and `quest/README.md`, and regenerating `.claude/skills/` and `.agents/skills/` stubs with `quest init`. Follow `quest guide prompting` — state each rule once and tighten prose rather than inflating skill sizes.

Implementation guidance:

- **`assets/AGENTS.md`**:
  - Extract the shared `Auto-merge` and `Ask first` rules (including `unless CONTRIBUTING.md opts out`) — and any shared loop/worktree cleanup mechanics that both `/quest-run` and `/quest-import` need — into a guide section loaded via `guide:` by both skills so the merge bar is defined once and cannot drift.
- **`assets/skills/import.md`**:
  - Update frontmatter `description` to describe the standalone issue-triage loop, load the shared `Auto-merge`/coordination guide sections via `guide:`, and set `skills: plan, merge`.
  - Move the orchestrated loop mechanics from `run.md`'s old `## Issues` into `import.md`, keeping the delegated read-only early return clear so a read-only triage child returns its report without running the loop or writing to GitHub, and preserving `#1721`'s prompt format.
  - Reference the shared `Auto-merge` / `Ask first` guide section (covering `CONTRIBUTING.md` opt-out for clean `Fix` PRs) and state only `import.md`'s delta: auto-merge maintainer-picked `quest-import/*` PRs with no open or `Agent:` decisions, and prompt on unpicked or `Agent:`-decision `quest-import/*` PRs (asking to close unpicked issues if a planning PR is deleted). Keep tracking-comment and `quest`-label timing accurate.
- **`assets/skills/run.md`**:
  - Update frontmatter `description` and opening paragraph to remove issue triage (`triaging new issues` / `triage issues`).
  - Delete the entire `## Issues` section and drop `## Issues` from the no-write-access skip list and `prs` filter wording.
  - Load the shared `Auto-merge` / `Ask first` guide section; prompt on any `quest-import/*` PR in `/quest-run` (alongside standalone `quest-plan/*` PRs) while continuing to advance already-open `quest-import/*` PRs normally.
  - Under `## Loop`, remove untagged-issue refreshes and untagged-issue / `quest-import/*` summary items while preserving `quest waiting --check` wait verification.
- **`assets/skills/finish.md`, `assets/skills/afk.md`, `assets/skills/yolo.md`**:
  - `finish.md`: remove issue-triage / `/quest-import` exemption and untagged-issue listing tied to `/quest-run`.
  - `afk.md`: keep `/quest-import` under `Wait for the user` and remove `/quest-run`'s issue-list summary reference (`assets/skills/afk.md:18`; the `quest-import/*` auto-merge carve-out is already in `run.md:15` and removed with `## Issues`).
  - `yolo.md`: drop `triage` from the local-only list since `/quest-run` no longer runs triage.
- **Docs, stubs, and records**:
  - Update `README.md`, `docs/getting-started.md` (including `quest-import/*` prompting in `/quest-run`), and `quest/README.md` (recording the 2026-12-10 amendment superseding `#1458` and updating the 2026-12-08 `#1682` `quest-import/*` note).
  - Run `bun run --silent quest init` so `.claude/skills/` and `.agents/skills/` stubs match the updated frontmatter descriptions.
- **Tests**:
  - Update `test/skills.test.ts` to assert `/quest-run` contains no issue-triage section or untagged-issue summary, `/quest-import` defines the standalone orchestrated loop with `#1721` prompt format and the shared `Auto-merge` / `CONTRIBUTING.md` opt-out bar, `finish.md`/`afk.md`/`yolo.md` match, and inline skill size limits pass. Run `just check` and `just test`.

## Related

- [Commit and push decision-blocked draft checkpoints before prompting](/quest/m1/decision-checkpoint-push.md) - sibling workflow quest planned together
- [Flag unasked consequential decisions in quest review to hold auto-merge](/quest/m1/review-decision-gate.md) - also edits the `Auto-merge` / `Ask first` rules moved into `assets/AGENTS.md` here
- [Clarify read-only follow-up scope and run-loop queued-plan wording](/quest/m1/instructions-followup-rules.md) - also updates `assets/skills/run.md` loop guidance
- [Audit agent instructions](/quest/m1/audit-instructions.md) - full recurring audit of shipped instructions
