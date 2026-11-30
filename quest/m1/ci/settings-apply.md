# [S] Kixel Quest applies its GitHub settings standard on request

## Goal

The maintainer or an agent can fix a repository's settings drift with one
manual action in Kixel Quest, which rewrites the repository's rulesets and
settings to the standard [settings-check](/quest/m1/ci/settings-check.md)
holds. Nothing applies automatically.

Once this lands, host configuration' `bin/repo-settings` drops its ruleset and
settings tables and its `apply`, and every host configuration doc or quest that points
at them, such as the forge migration recipe, points here instead. Until then,
the host configuration procedure stays valid.

## Plan

Decided 2026-11-27 (maintainer, /quest-plan in a host configuration /quest-run):
✅ a manual apply action in Kixel Quest (rejected: keeping `apply` in
host configuration, which leaves two copies of the rules that can disagree; applying
automatically on drift, which lets a bad rule change rewrite every repository
unattended).

Recommendations:

- Apply one repository per action: show the repository's name and its diff,
  and write only after an explicit confirmation of that repository.
- Validation: drift a throwaway repository's ruleset, apply it, and see the
  next check report it clean.

## Required

- [settings-check](/quest/m1/ci/settings-check.md) - the rules and the drift
  report this applies
