# [L] Replace Automatic classes with a Low path list in RISK.md

## Goal

A low head by an author with write access lands on its tier alone when every path it changes, both sides of a rename, matches a pattern in the base's `RISK.md` `## Low` list or a built-in low path; any other head waits for the maintainer's pick.
`## Automatic` classes, their names and rules, the classifier's class answer, and the review record's and `quest status`'s `class` field are gone, in `packages/core`, `packages/cli`, `packages/web`, the README "Risk tiers" table and example, and this repository's own `RISK.md`, which moves its class scopes to `## Low` patterns.
A `RISK.md` still listing `## Automatic` fails `quest check` and `quest review` with a message naming `## Low`.

## Plan

Decided 2026-11-25 (maintainer, `/quest-run` in kixel-ai/kixel.quest, recorded in [class suggestions](/quest/m0/class-suggestions.md)): ✅ classes are to go; a low head by a write-access author lands on its tier alone, with `RISK.md`'s low section naming the paths a low change may touch. That decision said a follow-up would plan it in kixel-ai/quest; the Worker has since moved into this repository (#1057) and no quest held it, so this one does.

Agent's recommendations, for the implementer to revisit:

- `## Low` items mirror `## High`: a backticked pattern in the same syntax (`patternError`, `matches`), ` - `, and why a low change there needs no pick. A path held high (always-high or `## High`) is never low, whatever `## Low` says, so `RISK.md` and `.github/workflows/` stay picks.
- The built-in `quest` class becomes a built-in low path `quest/`, so finishing or cutting a quest still lands on its own; a change adding plan text stays at least medium, which already keeps it out.
- The classifier stops being offered classes and answers a tier and its reason only. The land gate and the factory's merge cards (`packages/web/src/risk.ts` `covering`, `src/cards.ts`) judge coverage from the head's paths against the base's `## Low` list, not from a name the record carries, so a record no longer needs one.
- Pre-production: change the record and `quest status` formats directly, with no reading of old `class` fields.

## Waiting

- Maintainer: this repository's `chore` class lets a CLI dependency or pin bump land at any tier and from any author; a path list keeps only the low, write-access part. What happens to those bumps?
  - Picks like any other change (Recommended) - one rule for every repository; dependency bumps are where a supply-chain change would enter, and Dependabot's own queue path in the README stays as it is
  - A built-in rule for lockfile-only bumps - keeps today's behaviour but brings back a non-path rule the decision retired
