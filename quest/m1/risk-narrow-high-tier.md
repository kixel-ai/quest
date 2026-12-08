# [S] Narrow RISK.md high tier to hard-to-undo changes

## Goal

Narrow `quest`'s `RISK.md` `## High` path list and high-tier classifier criteria to genuinely hard-to-undo surfaces (credentials and the reviewer's sandbox, auth and visibility, deploys and migrations, the queue's push path, and changes to when agents may push, merge, post, or spend) so ordinary `assets/` wording edits classify as `medium`, while keeping `ALWAYS_HIGH` (`RISK.md`, `.github/workflows/`, `.github/actions/`) and the built-in `medium` floor for agent instructions intact.

Non-goals: weakening `ALWAYS_HIGH` in `packages/core/src/core/risk.ts`, letting `assets/` or instruction edits auto-land as `low`, or removing high-tier protection from credential, sandbox, deploy, or queue-push paths.

## Plan

Decided 2026-12-07 (maintainer, `/quest-import` of [kixel-ai/quest#1606](https://github.com/kixel-ai/quest/issues/1606)): ✅ plan in `m1`, with the exact `assets/` boundary and timing settled via `## Waiting` before editing `RISK.md`.

Verified on `main`:

- `RISK.md:74-108` holds all of `assets/`, `SETUP.md`, `packages/cli/src/rules.ts`, release/deploy scripts, `packages/cache/src/`, and legacy `packages/web/` security/deploy files under `## High`, and lines 30-44 instruct the classifier to rate any change to what `quest` injects into an agent's context as `high`.
- Across 555 merged PRs (Nov 20 to Dec 7), ~40% classified as `high` (43 of 92 pre-#990 high PRs by path rule alone), and below 600 changed lines `high` had no higher culprit rate than `medium` (1/93 vs 5/111), though tier measures blast radius rather than breakage rate and `## Caused by` severity is not yet recorded ([Caused by lines carry a severity](/quest/m1/caused-by-severity.md)).

Implementation notes:

- Apply the settled `## Waiting` choice to `RISK.md` (and any tests referencing `RISK.md`'s high paths), tightening the prose criteria so the classifier does not lift routine changes on generic "a revert cannot undo X" reasoning while preserving `high` for credentials, sandbox, auth/visibility, deploys/migrations, queue pushes, and agent remote-write/merge/post/spend authority.
- Keep `ALWAYS_HIGH` (`RISK.md`, `.github/workflows/`, `.github/actions/`) in `packages/core/src/core/risk.ts:31-35` untouched and preserve the built-in `medium` floor (`NEVER_LOW`) for agent-instruction changes from [Enforce a built-in medium review floor for agent-instruction changes](/quest/m1/risk-instruction-medium-floor.md).
- Verify with `quest check` and unit tests that routine `assets/` wording edits classify as `medium` (never `low`) while permission/sandbox/deploy/workflow paths remain `high`.

## Waiting

- Maintainer: How should `RISK.md` narrow `assets/` from `## High` to `medium`, and should it land now or wait for severity telemetry?
  - Move `assets/` out of `## High` now, relying on `RISK.md`'s high criteria for remote-write/merge/post/spend authority changes and keeping `packages/cli/src/rules.ts` high (Recommended) - cuts false-high wording PRs immediately while preserving the `medium` floor and high review for authority changes
  - Keep specific authority files (`assets/CONTEXT.md`, `assets/skills/merge.md`, `assets/skills/run.md`) in `## High` and move the rest of `assets/` to `medium` - keeps a static floor on key permission skills even if the classifier misses them
  - Wait until `quest/m1/caused-by-severity.md` collects blast-radius severity data before editing `RISK.md` - measures real severity separation first, at the cost of continuing ~40% `high` PRs meanwhile

## Closes

- [#1606](https://github.com/kixel-ai/quest/issues/1606)
