# [XS] Add ## Role advice to mistake-audit and model-check quests

## Goal

Add `## Role` (`- advice`) to [Mistake audit](/quest/m1/mistake-audit.md) and [Model check](/quest/m1/model-check.md) once a `quest` release carrying [kixel-ai/quest#1526](https://github.com/kixel-ai/quest/pull/1526)'s `## Role` validator is installed on the merge host and pinned in `flake.lock`, so both repo-specific audits route to the `advice` ladder (`Neon -> Fable -> Astra`) like shipped `## Audit` stubs.

Non-goals: adding `## Role` to shipped `## Audit` stubs (which already default to `advice`) or landing this before the installed `quest` binary validates `## Role`.

## Plan

- Verify that both `flake.lock`'s `quest-pinned` revision and the merge host's installed `quest` binary (`quest --version`) include commit `333df6d60f` ([kixel-ai/quest#1526](https://github.com/kixel-ai/quest/pull/1526)).
- Add:

  ```markdown
  ## Role

  - advice
  ```

  to `quest/m1/mistake-audit.md` and `quest/m1/model-check.md`.
- Run `quest check` (with both the repo checkout and the installed binary) and verify `quest unblocked --json` / `quest models` resolves both quests to the `advice` role.

## Waiting

- Release rollout: a `quest` release carrying [kixel-ai/quest#1526](https://github.com/kixel-ai/quest/pull/1526) (`333df6d60f`) is published, installed on the merge/agent hosts, and pinned in `flake.lock`'s `quest-pinned` input (currently `v0.39.0` / `8781233f56` and `6e32bb223e`, both predating `#1526`). Check with `quest --version` and `flake.lock`.

## Closes

- [#1528](https://github.com/kixel-ai/quest/issues/1528)
