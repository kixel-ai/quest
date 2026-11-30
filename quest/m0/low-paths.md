# [L] Replace Automatic classes with a Low path list in RISK.md

## Goal

A low head by an author with write access lands on its tier alone when every path it changes, both sides of a rename, falls under a pattern in the base's `RISK.md` `## Low` list or a built-in low path, and none is `RISK.md` or under `.github/`; any other head waits for the maintainer's pick.
`## Automatic` classes, their names and rules, the classifier's class answer, and the review record's and `quest status`'s `class` field are gone, in `packages/core`, `packages/cli`, `packages/web`, the `/quest-run` standing pick (`assets/skills/run.md`), the README "Risk tiers" table and example, and this repository's own `RISK.md`, which moves its class scopes to `## Low` patterns.
The factory keeps the maintainer's narrowing control: its "return to a tap" PR removes one `## Low` pattern instead of a class.
`quest check` rejects a `RISK.md` listing `## Automatic`, naming `## Low`.

## Plan

Decided 2026-11-25 (maintainer, `/quest-run` in kixel-ai/kixel.quest, recorded in the since-deleted class-suggestions quest): ✅ classes are to go; a low head by a write-access author lands on its tier alone, with `RISK.md`'s low section naming the paths a low change may touch. That decision said a follow-up would plan it in kixel-ai/quest; the Worker has since moved into this repository (#1057) and no quest held it, so this one does.

Decided 2026-11-30 (maintainer, `/quest-run`): ✅ dependency and pin bumps from other authors, such as Dependabot's, become ordinary picks (rejected: a built-in non-path rule for lockfile-only bumps). This repository's `chore` class and `/quest-run`'s standing pick for it go with the other classes; the release watcher's own pin-bump PRs keep their existing merge path.

Decided 2026-11-30 (maintainer, `/quest-run`): ✅ a workflow a repository commits to enqueue dependency bumps, such as moq-dev/moq's Dependabot enqueue, is that repository maintainer's standing pick and is out of this quest's scope (rejected: a cross-repo follow-up to remove or gate that workflow; accepting the finding unaddressed).

Agent's recommendations, for the implementer to revisit:

- `## Low` items read like `## High` ones: a backticked pattern in the same syntax (`patternError`), ` - `, and why a low change there needs no pick. Match them with the strict `names` that class scopes use today, never `matches`: a file pattern such as `**/*.md` must not cover `notes.md/run.ts`, and a directory is covered only through a pattern ending in `/` or `/**`.
- Keep the Worker's never-low list (`NEVER` in `packages/web/src/risk.ts`): `RISK.md` and all of `.github/`, not only the held-high `.github/workflows/` and `.github/actions/`, since `CODEOWNERS` and `dependabot.yml` decide what merges. A held-high path is never low either.
- The built-in `quest` class becomes a built-in low path `quest/`, so finishing or cutting a quest still lands on its own; a change adding plan text stays at least medium, which already keeps it out.
- The classifier stops being offered classes and answers a tier and its reason only. The land gate, the merge cards (`covering` in `packages/web/src/risk.ts`, `src/cards.ts`), and `/quest-run`'s standing pick judge coverage from the head's paths against the base's `## Low` list, not from a name the record carries.
- The cutover PR must stay reviewable: when reading the base's `RISK.md`, ignore a retired `## Automatic` section (granting nothing from it) rather than failing, so the PR converting a repository's file can be reviewed by the new `quest`; `quest check` and the proposed file still reject it.
- `quest usage`'s per-class rows become per-`## Low`-pattern rows, tallied from merged PRs' paths, so a PR widening the list still cites its PRs merged, culprits, and wait on a person, as this repository's `RISK.md` asks. Drop the recorded class from any `quest usage` plan still naming it.
- The factory's "return to a tap" PR (`#withoutClassTree` in `src/repository.ts`, `withoutClass` and `returning` in `src/risk.ts`) removes one `## Low` item, and its card names any other item, such as `docs/` beside `docs/reference/`, that would still cover the paths it returns, so the maintainer narrows that too.
- Pre-production: change the record and `quest status` formats directly, with no reading of old `class` fields.
