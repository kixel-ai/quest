# [S] Align workflow quest pins, truthful review policy, and branch preservation in bump PRs

## Goal

Automated quest bump PRs opened by `quest land watch` rewrite explicit `QUEST_TAG` + `QUEST_SHA256` pairs in `.github/workflows/` to the new release tag and exact matching asset digest, state their real `RISK.md`/`ALWAYS_HIGH` review requirement in the PR body instead of falsely promising review-free landing, fail `quest check` when a workflow pin disagrees with `flake.lock`, and never overwrite maintainer commits added to `quest-bump`.

Non-goals: bypassing `ALWAYS_HIGH` for `.github/workflows/` edits in `hold.ts`, or adding arbitrary per-repo bump hooks to `quest.toml`.

## Plan

All three gaps are verified in `packages/cli/src/land-bump.ts` (see [moq-dev/kodecs#139](https://github.com/moq-dev/kodecs/pull/139)): `bump()` updates only `flake.lock`, `quest init`, and `quest check --fix`; `bumpBody()` unconditionally claims the PR lands with no review even when `hold.ts` (`unreviewedHigh`) refuses it on high-risk paths (`test/land-bump.test.ts` mocked `hold.ts`, hiding this); and `bump()` replaces the `quest-bump` tree on the next release, discarding maintainer commits.

Decided 2026-12-06 (maintainer, `/quest-import` of [kixel-ai/quest#1466](https://github.com/kixel-ai/quest/issues/1466)): ✅ rewrite explicit `QUEST_TAG` + `QUEST_SHA256` pairs in workflows alongside the truthful PR body and maintainer-commit preservation, failing `quest check` on mismatch (rejected: keeping `land-bump` out of `.github/workflows/` and leaving Windows workflow pins manual).

- **Workflow quest pins:** in `land-bump.ts`, detect explicit `QUEST_TAG` + `QUEST_SHA256` pin pairs in `.github/workflows/*.yml`, fetch/verify the new release's exact matching asset digest from `SHA256SUMS`, and update both together (refusing unknown or partial pin shapes loudly instead of rewriting guesses). Make `quest check` fail rather than warn when a workflow `QUEST_TAG` disagrees with `flake.lock`.
- **Truthful review policy:** after generating the finished bump diff in `bump()`, evaluate its changed paths against `ALWAYS_HIGH` and the target repository's `RISK.md ## High` from the trusted base. Only state that the PR lands with no review when the diff actually requires none; otherwise state plainly that it touches high-risk paths and needs a `quest review` round, and stop attempting to land it unreviewed on `settle()`.
- **Preserve maintainer commits:** when an open `quest-bump` branch carries non-bot commits (or its head diverges from the watcher's recorded commit), do not replace its tree on a newer release; comment and hold for the maintainer instead.
- Tests: stop hiding `hold.ts` behind a blanket mock for the policy check; cover a high-risk bump diff, an explicit `QUEST_TAG`+`QUEST_SHA256` rewrite (and an unsupported shape refusal), `quest check` failing on pin mismatch, and a maintainer-amended `quest-bump` branch left intact on a newer release.

## Closes

- [#1466](https://github.com/kixel-ai/quest/issues/1466)
