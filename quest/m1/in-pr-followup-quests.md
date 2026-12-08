# [M] Route in-repo follow-ups to PR quests, gate quest value in REVIEW.md, and make quest-import decision-only

## Goal

Return in-repo follow-ups (including audits) to quests added in the PR that finds them—verified bug/chore follow-ups land ready without prompting, consequential API/UX/feature follow-ups land behind `Maintainer:` `## Waiting` decisions with Neon (`--role advice`) handling nontrivial feature planning, dual-seat `quest review` filters out speculative/unverified/duplicate quests via `assets/REVIEW.md`, and GitHub issues remain only for external reports and cross-repo work, triaged decision-only in `/quest-run` and `/quest-import`.

Non-goals: cross-repo quest planning into sibling checkouts, merge-pick keep/drop prompts per follow-up quest, bringing back `duplicates.ts` API polling, changing `land-watch-flaky.ts`, or relaxing `addsPlans` (`medium` risk floor and standing-pick exclusion).

## Plan

Decided 2026-12-07 (maintainer, `/quest-plan`, superseding [kixel-ai/quest#1168](https://github.com/kixel-ai/quest/pull/1168)'s in-repo GitHub-issue inbox after a 53-issue `moq` triage showed 36% immediate closes, 42% rubber-stamped internal bugs/chores, and only 22% real decisions, while [kixel-ai/quest#1480](https://github.com/kixel-ai/quest/pull/1480) `## Waiting` guards, [kixel-ai/quest#1499](https://github.com/kixel-ai/quest/pull/1499) dual review + tiebreaker, and [kixel-ai/quest#1526](https://github.com/kixel-ai/quest/pull/1526) `--role advice` now handle gating without merge-pick keep/drop walls):

- ✅ **In-repo follow-ups land as quests in the finding PR; GitHub issues stay for external reports and cross-repo work** (rejected: keeping GitHub issues as the in-repo follow-up inbox and only auto-triaging in `/quest-import`).
- ✅ **Feature/design follow-ups & Neon planning:** when a code PR (`Opus`/`Sol`) finds a worthwhile API, UX, architecture, or feature follow-up, add a thin quest in the PR with a `Maintainer:` `## Waiting` decision (including `"Drop"`), which merges safely because `quest unblocked` and `quest start` block `## Waiting` quests; `/quest-run` settles small decisions inline and delegates nontrivial feature scoping to a Neon (`--role advice`) worktree subagent that expands the quest Plan and leaves only true forks in `## Waiting` (rejected: spawning a separate top-level T3 thread for `/quest-plan`; banning code PRs from adding feature stubs altogether).
- ✅ **Keep `addsPlans` unchanged** (`medium` floor + no standing auto-pick) so PRs adding quests stay reviewed at `medium`+ and surface in normal PR picks without separate per-follow-up keep/drop questions (rejected: exempting follow-up bug quests from `addsPlans`).
- ✅ **Release blockers:** in-repo follow-ups live in the finding PR by default, keeping separate `quest-plan/<slug>` PRs only as an escape hatch when an urgent release blocker would be trapped in a stalled/blocked draft PR (rejected: mandatory separate PR for every release blocker; dropping the escape hatch completely).
- ✅ **Remaining GitHub issues (external + cross-repo):** keep `## Issues` in `/quest-run` using the same Neon (`--role advice`) decision-only flow—auto-plan verified internal/cross-repo bugs, flakes, chores, and mechanical folds into `quest-import/<slug>` (or inline `Fix`) and auto-close verified internal duplicates/refuted/already-fixed/speculative-junk issues without prompting; prompt only on external/unconfirmed-author issues (individually, flagged as today) and consequential internal feature/API/UX/design decisions (rejected: prompting per issue as-is; pulling `## Issues` back out of `/quest-run`).
- ✅ **Automatic milestone placement:** never prompt the user about milestone choice alone—pick the obvious/default milestone automatically (first milestone for urgent breakage/flakes, active working milestone or repo `quest/README.md` convention otherwise).

This decision authorizes editing `assets/CONTEXT.md`, `assets/AGENTS.md`, `assets/REVIEW.md`, `assets/audit.md`, `assets/audits/*`, `assets/skills/*`, `docs/context.md`, `README.md`, and `quest/m1/mistake-audit.md`. Follow `quest guide prompting` (brief generic principles; keep `assets/CONTEXT.md` under Claude Code's 10,000-character hook limit).

Changes:

- `assets/CONTEXT.md` (and regenerated `docs/context.md`):
  - Keep fixing in-layer bugs, cleanups, and stale docs in the same PR by default.
  - Route out-of-scope or high-risk in-repo follow-ups to quests added in the finding PR (never GitHub issues or session tasks); ban speculative "when a user asks" / unrequested parity / unverified nice-to-haves; require verifying claims against code, `quest/`, and open PRs before adding any follow-up (including from review notes).
  - Keep GitHub issues strictly for cross-repo follow-ups (and external reports).
- `assets/AGENTS.md`:
  - Update `Creation` / `Follow-ups`: in-repo bugs, flakes, and chores with no consequential decision land as ready quests in the finding PR (picking the default milestone automatically without asking). Worthwhile API, UX, architecture, or feature follow-ups add a thin quest with a `Maintainer:` `## Waiting` decision (including `"Drop"`), merging without blocking the PR and never triggering per-follow-up keep/drop prompts at merge pick; keep `quest-plan/<slug>` PRs only when an urgent release blocker would be trapped in a stalled/blocked draft. Cross-repo work files GitHub issues. User-facing launches add a `Maintainer (action):` quest in the PR rather than a GitHub issue.
  - Update `Questions`: omit milestone-only prompts and keep pick prompts free of per-follow-up keep/drop questions (the PR summary notes added quests for visibility).
  - Update the intro sentence describing GitHub issues (external reports and cross-repo follow-ups, not in-repo agent follow-ups).
- `assets/REVIEW.md`:
  - Add a quest-value rule under `## What holds a head` (for quest plans/additions): block new quests that lack a real user, UX, API, or correctness payoff, have no named consumer (such as speculative "when a user asks" or unrequested binding/language parity), rest on unverified claims, duplicate an existing quest or open PR, or invent machinery for implausible edge cases. Clarify `Quest drift` so valid in-PR follow-up quests added per Creation are vetted by this quest-value rule rather than flagged as unrelated code scope.
- `assets/skills/run.md`:
  - Under `## Issues`: keep Neon (`--role advice`) triage in `/quest-run` with the decision-only bar—auto-close verified internal duplicates/refuted/already-fixed/speculative issues and auto-plan verified internal/cross-repo bugs, chores, and mechanical folds into `quest-import/<slug>` (or inline `Fix`) without prompting; prompt individually on external/unconfirmed-author issues (flagged `External issue` / `Author unconfirmed`) and prompt only on consequential internal feature/API/UX/design decisions.
  - Under `## Waits`: when settling a thin feature/design `## Waiting` quest, apply small settled decisions in `quest-run/<slug>` as today; for nontrivial feature scoping (or when the user asks to plan it), delegate to a Neon (`--role advice`) worktree subagent to expand the quest Plan into a `quest-plan/<slug>` PR, leaving only genuine forks in `## Waiting`.
  - Under `## Pull requests`: keep the existing `addsPlans` standing-pick exclusion (no standing auto-pick when adding quests) and keep pick prompts focused on the PR without per-follow-up keep/drop questions.
- `assets/skills/import.md`:
  - Align with the decision-only bar: auto-close clear internal junk (verified duplicates, already fixed, refuted claims, speculative nice-to-haves) and auto-plan verified internal bugs, flakes, chores, and mechanical folds without prompting; prompt individually on external/unconfirmed-author issues and prompt on consequential feature/API/UX/design decisions; pick milestones automatically.
- `assets/skills/plan.md`, `assets/skills/start.md`, `assets/skills/iterate.md`, `assets/skills/review.md`, `assets/skills/afk.md`, `assets/skills/finish.md`, `assets/skills/merge.md`:
  - Remove stale wording saying PR work adds no quest files or files in-repo follow-ups as GitHub issues; clarify milestone choice is automatic in `/quest-plan`; under `/quest-afk`, internal bug follow-up quests may still land in PRs while consequential decisions stay in `## Waiting` and issue triage still waits for the user.
- `assets/audit.md`, `assets/audits/*`, and `quest/m1/mistake-audit.md`:
  - Switch in-repo audit findings back to follow-up quests in the audit PR (ready quests for verified bugs/chores; `## Waiting` quests for policy/API/design decisions), keeping GitHub issues for cross-repo items.
- `test/skills.test.ts` and `README.md`:
  - Update tests and docs to match the new follow-up, review, wait-scoping, and decision-only import rules.

Verification: run `just check` (including `docs/context.md` sync and the `assets/CONTEXT.md` 10,000-char limit) and `just test`.

## Required

- [Allow follow-up quests on quest/* branches](/quest/m1/allow-followup-quests.md) - CLI check and merge gate must accept added quests on `quest/*` branches before rules instruct agents to add them

## Related

- [Mistake audit](/quest/m1/mistake-audit.md) - weekly audit updated from filing in-repo GitHub issues back to in-PR follow-up quests
