# [XS] Keep planning records out of milestone and epic READMEs

## Goal

`/quest-plan`, `/quest-import`, and `/quest-run` record a decision that spans several quests in the planning PR's `## Decisions` and in each affected quest's own Plan, never as a dated log appended to a milestone or epic README, so parallel quest PRs stop editing the same README line. A milestone or epic README records only decisions about its own Goal and Plan. Existing logs in this repository's milestone READMEs are trimmed to what still describes the milestone.

Non-goals: the merge driver change ([merge-driver-prose-links](/quest/m1/merge-driver-prose-links.md)); trimming other repositories' READMEs (each repository's next `/quest-plan` or an issue there does that).

## Plan

Decided 2026-12-04 (maintainer, `/quest-import` of [#1374](https://github.com/kixel-ai/quest/issues/1374)): ✅ a rule in the planning skills plus the merge driver (rejected: the merge driver alone, which lets the logs keep growing; one file per decision, a format redesign for every repository using quest).

- The convention began with `Decided <date> (maintainer, /quest-run): ...` in `assets/skills/run.md` ([#807](https://github.com/kixel-ai/quest/pull/807)), meant for a quest's own Plan; `assets/skills/plan.md` already says each quest's Plan. Agents extended it to milestone READMEs on their own: moq-dev/moq's `quest/m2/README.md` holds about ten such paragraphs, each linking quests that `quest check --fix` rewrites when they finish.
- Edit `assets/skills/plan.md` (and `run.md` / `import.md` only if their wording needs it) briefly, per `quest guide prompting`.

## Related

- [#1374](https://github.com/kixel-ai/quest/issues/1374) - closed by the merge driver quest
