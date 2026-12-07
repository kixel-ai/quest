# [XS] Flag external issues and keep quest-import triage prompts brief

## Goal

Update `assets/skills/import.md` (and `test/skills.test.ts`) to surface repository-confirmed author status, triage non-maintainer or uncertain-author issues in dedicated visibly flagged single-issue question calls instead of batching them with internal follow-ups, and keep triage prompts compact (similar to merge-pick prompts, with no verbose `Verified:` walls, relying on `"Explain it first"` for detail).

Non-goals: re-adding `quest-import` bundling or removing per-issue self-contained questions (already fixed in `assets/skills/import.md:9, 13`), or changing non-import skills beyond syncing generated stubs if needed.

## Plan

This quest explicitly authorizes editing `assets/skills/import.md` (and updating `test/skills.test.ts` and any generated skill stubs via `quest init`).

Decided 2026-12-07 (maintainer, `/quest-import` of [kixel-ai/quest#1514](https://github.com/kixel-ai/quest/issues/1514)): ✅ combine non-maintainer flagging/isolation with concise, no-scroll triage prompts modeled on compact merge-pick prompts (rejected: non-maintainer flagging only).

Implementation notes:

- Rebase/coordinate with open PRs touching `assets/skills/import.md` ([kixel-ai/quest#1552](https://github.com/kixel-ai/quest/pull/1552), [kixel-ai/quest#1532](https://github.com/kixel-ai/quest/pull/1532)) so edits compose cleanly without clobbering their changes.
- In `assets/skills/import.md`:
  - Require checking repository-confirmed maintainer/write status (not just org/collaborator guess) and explicitly flagging any external or uncertain-author issue, asking each such issue in its own dedicated single-issue question call rather than batching it with maintainer/agent follow-ups (and keeping it separate even when it duplicates an internal report, linking the canonical issue).
  - Tighten prompt length guidance: each triage question should be a single compact paragraph (modeled on merge-pick style: full URL, one-line recommendation and Goal/close reason, key verified catch or conflict, no verbose `Verified:` wall or multi-paragraph padding) so the user never has to scroll and hits `"Explain it first"` when they want deeper evidence.
- Update `test/skills.test.ts` to assert both rules, and keep `assets/CONTEXT.md` under its 10,000-character limit.

## Closes

- [#1514](https://github.com/kixel-ai/quest/issues/1514)
