---
description: Use for adversarial advice on a PR decision, review checkpoint, or stuck branch (auto-invoked in quest-run/yolo/iterate/review or standalone by the user). Not for routine work or broken environments.
guide: Contributors, Questions
---

For another contributor's PR, follow Contributors before checkout. Unless both takeover and live clearance are confirmed, stay on a clean base, inspect only via Git object reads, and report that head-based advice needs both. Do not start a review round for advice.

For a PR decision, review checkpoint, or stuck branch eligible for checkout, run `quest advise "<question>"` from a checkout of the branch's committed head, the PR's head when it has one (detached if another worktree holds the branch), passing the PR's `--base <remote>/<base>` and, when detached, `--branch <head-branch>` (see `quest advise --help` for those, `--limit`, and `--json`). State the choices and constraints for a decision, or what was tried and where it is stuck. It asks the first runnable model on `ADVICE` (`Neon -> Fable`), is adversarial and biased toward `revise` for the best long-term architectural direction and simplicity, and may challenge settled maintainer decisions when reality clashes or a simpler alternative exists. Exit 3 (no advisor available) is an outage: report it.

- **Automated workflows (`/quest-run`, `/quest-yolo`, `/quest-iterate`, `/quest-review` on non-`quest-plan/*`, non-`quest-import/*` PRs):** follow the advisor's verdict automatically without prompting the user, recording `- Advisor: <recommendation> — <brief rationale>` in PR `## Decisions` and clearing settled `## Waiting` items:
  - `revise`: apply or dispatch `/quest-iterate` with its steps (posting a `Design change:` comment and running `quest review --new` if changing approach).
  - `keep`: retain the design and continue (`/quest-iterate` if open findings/work remain, else `/quest-review` or `/quest-merge`).
  - `accept`: retain the change as-is (inside `quest review`, an advisor `accept` on a non-plan/non-import writer PR attests `findings accepted` automatically; standalone `quest advise` never unlocks `--accept`, which stays maintainer-only with `QUEST_USER_ASKED=1`).
  - `drop`: stop and ask the user — only the user closes a PR.
- **Standalone user request (or `quest-plan/*`, `quest-import/*` PRs):** summarize each approach with your take and the recommendation, then stop whatever its verdict: no edits, nothing posted to GitHub. Return advice to the calling dialog and re-ask its choices (or ask the user to pick the next step). A user pick on a locked branch uses `QUEST_USER_ASKED=1`. An agent that cannot prompt returns the choices in its report and leaves any `## Waiting` entry to the calling workflow.
