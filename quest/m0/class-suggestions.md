# [M] Suggest low paths from the taps they would save

## Goal

The factory page lists, for each repository, the groups of paths whose PRs the maintainer keeps tapping to merge, ranked by how many taps a `## Low` pattern covering them would have saved in the span, with each group's risk tiers and later-culprit count.
Each suggestion is a `## Low` item: a path pattern drawn from the group's paths.
A maintainer can open a PR from a suggestion that adds its item to the repository's `RISK.md` under `## Low`, and that PR lands through its own merge card like any other.
A suggestion is evidence for a person's decision: nothing merges on its own until that PR does.

## Plan

Decided 2026-11-23 (maintainer, `/quest-plan` of what to take from [Claude Ship](https://claude.com/resources/articles/introducing-claude-ship), whose Claude Approvals starts a policy in observe-only mode before it approves anything):

- **What to take from Claude Ship.** ✅ Its observe-first rollout of approval rules (rejected: drop, since the rest already has a counterpart here: `quest review` for Code Review, the [complete loop](/quest/m1/complete.md) for PR Steward, `RISK.md` classes for Approvals; natural-language classifiers, which would judge text the PR's author wrote; per-repository spend caps, which stay in each provider's console; a comment after each push saying how to revert, which the maintainer called niche, as when undo sections were dropped in f0f91c25).
- **Shape.** ✅ Kixel Quest finds the groups itself from merged PRs (rejected: an `## Observed` list in `RISK.md` of classes the maintainer writes and the factory measures, which the maintainer found unclear and which needs a class written before any evidence; an inbox prompt once a group passes a threshold, which would be an arbitrary number). Why: on 2026-11-23 no repository listed a class (moq-dev/moq's and kixel-ai/quest's `RISK.md` have no `## Merges on its own` section, and this repository has no `RISK.md`), so every merge is a tap, and the factory already holds each merged PR's paths, tier, landing, and whether it was a culprit (`src/forge.ts`, `src/factory.tsx`).

Decided 2026-11-24 (maintainer, `/quest-run` on the earlier change): ✅ a suggestion is an `## Automatic` class line with a path scope, which the queue lands under since the earlier change, so #133 is held until then and its `quest/m1/automatic-classes.md` is dropped (rejected: suggesting `## Merges on its own` path globs, which that quest retires; iterating #133 now into one bigger PR).

Decided 2026-11-25 (maintainer, `/quest-run`): ✅ classes are to go: a low head by a write-access author lands on its tier alone, with `RISK.md`'s low section naming the paths a low change may touch, so this quest is retargeted (rejected: deleting it and #133; leaving it as is).
A suggestion becomes a path pattern to add to that low-path list, with the same evidence: the taps it would have saved, the covered PRs' tiers, and their culprits. The `## Automatic` class line, its name, and its rule go, and so does the 2026-11-24 decision above where it conflicts.
The `## Low` format is planned in this repository (the Worker moved into kixel-ai/quest in #1057), which this quest requires.

Agent's recommendations, for the implementer to revisit:

- A tap saved is a merged PR landed by a tap, recorded low, by an author with write access, and linking no follow-ups, that the land gate's path check refuses against the repository's `## Low` list and built-in low paths but passes once the candidate is added to them: a PR changing `docs/` and `examples/demo.txt` where `docs/` is already low counts for `examples/`. The tap is what the pattern replaces. Show the other covered PRs, medium and high or with follow-ups, beside it, so a group that is mostly risky reads as one.
- A suggestion is an item `quest/core`'s `parseRiskFile` reads back as the pattern it suggests, and its covered PRs are those the same path check the land gate uses would cover.
- A candidate is a pattern in the `RISK.md` syntax, such as a directory prefix like `docs/` or an extension glob like `**/*.md`; a PR touching `RISK.md` or `.github/` is never covered, since those are never low. Suggest the narrowest pattern covering each cluster of PRs, and drop a candidate a broader one with the same PRs already shows.
- Rank by taps saved, colour by culprit count, and hide nothing for having a culprit: the reader weighs it. No minimum count.
- The PR mirrors the "return to a tap" PR in `src/repository.ts` (`#withoutClassTree`): the App opens it, creating `RISK.md` when the base has none, and the item's reason is left for the maintainer to edit on the card rather than invented. Only someone who can merge in the repository sees the button; the page itself stays as public as the repository.
- Put the section beside the low paths on `/factory` (where `#classes` in `src/factory.tsx` stands today), as a compact card with the top few per repository and the rest behind a drill-down, per the operator UI priorities.

Validation: on production data, the suggestions for moq-dev/moq match a hand count of the last week's tapped docs-only PRs; open one suggestion's PR on a repository the maintainer picks and confirm its card and, once merged, that a later covered PR lands on its own.

Tests: with seeded merged PRs, a group of tapped low PRs is suggested with its count; a covered PR that was high, linked a follow-up, or is already covered by a `## Low` pattern, even one a tap landed, saves no tap; a tapped PR touching `RISK.md` or `.github/` saves none, whatever its other paths; a culprit shows on its group; a narrower duplicate of a broader candidate is dropped; and the PR a suggestion opens adds exactly its item under `## Low`, creating the section or the file when absent.

## Required

- [Low paths](/quest/m0/low-paths.md) - the `## Low` list a suggestion adds a pattern to

## Related

- [Complete loop](/quest/m1/complete.md) - leaves merges to cards, unless its paths are low
