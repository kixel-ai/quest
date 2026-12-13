# [S] Update contributor guidance for quest-land

## Goal

[The queue split](https://github.com/kixel-ai/quest/pull/1978) retired the model fixer. Update `CONTRIBUTING.md` to describe deterministic merges, regeneration, one unchanged retry for runner faults, and author handback via `/quest-iterate`. In the Contributors section of `assets/AGENTS.md`, name `quest-land` alongside `quest merge --land` and remove the retired fixer. Preserve the existing contributor clearance requirements. Check the rendered guide and run `just check`.

Update `/quest-run` dispatch in `assets/skills/run.md` to remove the retired fixer branch. Route `landing-stopped` handbacks for `merge_conflict`, `failed_checks` and `unanswered_signal` to `/quest-iterate`. Keep same-head `unreviewed` on `/quest-review` and preserve contributor clearance and maintainer decision stops. Verify the rendered skill against the watcher's handback markers.

## Waiting

- Maintainer: Update the protected contributor instructions and `/quest-run` dispatch for the new watcher?
  - Update both (Recommended) - agents receive actionable handbacks without waiting for a retired fixer.
  - Wait for the host switch - keep the instructions aligned with the current service until rollout.
