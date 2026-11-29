---
description: Use when stuck on a branch, such as review rounds that keep finding issues or fixes that do not converge, to ask a stronger model for a fresh approach. Not for routine work or broken environments.
guide: Questions
---

Run `quest advise "<what you tried, what failed, and what keeps recurring>"` from the branch's checkout (see `quest advise --help` for `--base`, `--branch`, `--limit`, `--force`).
Use only when stuck, not for routine work or environment failures. It runs once per PR (pass `--force` only if the user asks); if already advised or exit 3 (no advisor available), report that and hand back to the user on a review `next decide` stop.

- **Standalone**: summarize each approach with your take and stop without editing or posting to GitHub.
- **Inside a PR task** (`/quest-start`, `/quest-iterate`, `/quest-run`), follow the last line:
  - `next apply`: apply the recommended approach even past settled quest scope/architecture, refuting any bad step in a line and handing back any step outside the active user request (`--limit`). Post a PR comment starting with `Design change:`, update the quest and PR body, and run `quest review --new`.
  - `next decide`: change nothing and ask the user to pick (or put under PR `## Waiting` if unable to prompt).
