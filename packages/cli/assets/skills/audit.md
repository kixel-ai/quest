---
description: Audit PRs merged since the last audit and plan improvements.
skills: plan
---

1. **Scope**: run `quest audit --json` (pass `--since <ref|duration>` only when asked) to resolve the cutoff since the last audit and list every commit and PR landed on the base. If `commits` is empty, report that nothing new landed since the last audit and stop.
2. **Audit**: inspect the returned commits, PR bodies, and diffs (`<since.commit>..<head>` when `since.commit` is set, otherwise each commit in `commits`) against the repository's code, `quest/`, and vision. Group findings into:
   - **Positive**: changes that raised quality, cut complexity, or proved invariants.
   - **Negative**: regressions, bugs, shims, over-engineering, untested assumptions, or drift from long-term direction.
   - **Long-term changes**: concrete fixes, cuts, reverts, or rewrites worth doing, skipping work already tracked in `quest/` or open PRs.
3. **Plan or mark clean**:
   - Do not advance the shared watermark (`quest audit mark`) when `--since` narrowed the window instead of covering everything since the last watermark; if that narrowed audit opens a PR, use a non-audit `quest-plan/<slug>` branch name and omit `Audited-Through:`.
   - When nothing is worth changing, run `quest audit mark <head> --clean` (unless narrowed by `--since`) and report the summary.
   - Otherwise follow `/quest-plan` for the worthwhile changes on `quest-plan/audit-<YYYY-MM-DD>`, include `Audited-Through: <head>` in the PR body, and run `quest audit mark <head> --pr <pr-url>` once the PR is opened (or `--clean` if the user drops every proposal).
