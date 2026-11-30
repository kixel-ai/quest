# [M] Suggest classes of change from the taps they would save

## Goal

The factory page lists, for each repository, the groups of paths whose PRs the maintainer keeps tapping to merge, ranked by how many taps a class covering them would have saved in the span, with each group's risk tiers and later-culprit count.
Each suggestion is an `## Automatic` class line: a commit-type name, a path scope drawn from the group's paths, and a rule.
A maintainer can open a PR from a suggestion that adds its line to the repository's `RISK.md` under `## Automatic`, and that PR lands through its own merge card like any other.
A suggestion is evidence for a person's decision: nothing merges on its own until that PR does.

## Plan

Decided 2026-11-23 (maintainer, `/quest-plan` of what to take from [Claude Ship](https://claude.com/resources/articles/introducing-claude-ship), whose Claude Approvals starts a policy in observe-only mode before it approves anything):

- **What to take from Claude Ship.** ✅ Its observe-first rollout of approval rules (rejected: drop, since the rest already has a counterpart here: `quest review` for Code Review, the [complete loop](/quest/m1/complete.md) for PR Steward, `RISK.md` classes for Approvals; natural-language classifiers, which would judge text the PR's author wrote; per-repository spend caps, which stay in each provider's console; a comment after each push saying how to revert, which the maintainer called niche, as when undo sections were dropped in f0f91c25).
- **Shape.** ✅ Kixel Quest finds the groups itself from merged PRs (rejected: an `## Observed` list in `RISK.md` of classes the maintainer writes and the factory measures, which the maintainer found unclear and which needs a class written before any evidence; an inbox prompt once a group passes a threshold, which would be an arbitrary number). Why: on 2026-11-23 no repository listed a class (moq-dev/moq's and kixel-ai/quest's `RISK.md` have no `## Merges on its own` section, and this repository has no `RISK.md`), so every merge is a tap, and the factory already holds each merged PR's paths, tier, landing, and whether it was a culprit (`src/forge.ts`, `src/factory.tsx`).

Decided 2026-11-24 (maintainer, `/quest-run` on the earlier change): ✅ a suggestion is an `## Automatic` class line with a path scope, which the queue lands under since the earlier change, so #133 is held until then and its `quest/m1/automatic-classes.md` is dropped (rejected: suggesting `## Merges on its own` path globs, which that quest retires; iterating #133 now into one bigger PR).

Decided 2026-11-25 (maintainer, `/quest-run`): ✅ classes are to go: a low head by a write-access author lands on its tier alone, with `RISK.md`'s low section naming the paths a low change may touch, so this quest is retargeted (rejected: deleting it and #133; leaving it as is).
A suggestion becomes a path pattern to add to that low-path list, with the same evidence: the taps it would have saved, the covered PRs' tiers, and their culprits. The `## Automatic` class line, its name, and its rule go, and so does the 2026-11-24 decision above where it conflicts.
Revisit the recommendations below against that format once kixel-ai/quest defines it, as Waiting tracks.

Agent's recommendations, for the implementer to revisit:

- A tap saved is a merged PR landed by a tap whose paths fit a candidate's scope, recorded low, linking no follow-ups, and in no class the repository already lists: what `unmergeable` would have let through, without its pick and hold tests, since the tap is what the class replaces. Show the other covered PRs, medium and high or with follow-ups, beside it, so a group that is mostly risky reads as one.
- A suggestion is a line `quest/core`'s `parseRiskFile` reads back as the class it suggests, `` - `name` (`scope/`, `**/*.md`) - rule ``, and its covered PRs are those `covering` in `src/risk.ts` would take if their records named it, which none can yet: so judge a candidate by its scope alone, and an existing class by the class each record names, as the factory's `classOfMerged` does.
- A candidate's scope is patterns in the `RISK.md` syntax, such as directory prefixes like `docs/` and extension globs like `**/*.md`, so a suggestion is the class line it would add; a PR touching `RISK.md` or `.github/` is never covered, since the queue refuses it whatever the class. Suggest the narrowest scope covering each cluster of PRs, and drop a candidate a broader one with the same PRs already shows. Name it after the commit type most of its PRs' titles carry, such as `docs` or `test`, for the maintainer to change on the card.
- Rank by taps saved, colour by culprit count, and hide nothing for having a culprit: the reader weighs it. No minimum count.
- The PR mirrors the "return to a tap" PR in `src/repository.ts` (`#withoutClassTree`): the App opens it, creating `RISK.md` when the base has none, and the line's reason is left for the maintainer to edit on the card rather than invented. Only someone who can merge in the repository sees the button; the page itself stays as public as the repository.
- Put the section beside the classes on `/factory` (`#classes` in `src/factory.tsx`), as a compact card with the top few per repository and the rest behind a drill-down, per the operator UI priorities.

Validation: on production data, the suggestions for moq-dev/moq match a hand count of the last week's tapped docs-only PRs; open one suggestion's PR on a repository the maintainer picks and confirm its card and, once merged, that a later covered PR lands on its own.

Tests: with seeded merged PRs, a group of tapped low PRs is suggested with its count; a covered PR that was high, linked a follow-up, or is covered by an existing class, even one a tap landed, saves no tap; a tapped PR touching `RISK.md` or `.github/` saves none, whatever its other paths; a culprit shows on its group; a narrower duplicate of a broader candidate is dropped; and the PR a suggestion opens adds exactly its line under `## Automatic`, creating the section or the file when absent.

## Related

- [Complete loop](/quest/m1/complete.md) - leaves merges to cards, unless a class merges on its own

## Waiting

- kixel-ai/quest: a release whose `RISK.md` parser reads a low section's path list and lands a low head on its tier alone within it, replacing `## Automatic` classes. This run's follow-up plans it there with `/quest-plan`. Check that kixel-ai/quest's README "Risk tiers" table no longer names `## Automatic` and that a release since then exists.
