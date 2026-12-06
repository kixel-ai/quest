# [XS] Move nix/ into quest.toml [repo] shell

## Goal

Move `"nix/"` from `[repo] invalidate_all` to `[repo] shell = ["nix/"]` in this repository's `quest.toml` (and update the comment above `[tests.package]` to match) once every host running `quest merge` is at or past [kixel-ai/quest#1433](https://github.com/kixel-ai/quest/pull/1433), so editing `nix/` re-runs only Nix-backed tests instead of every test.

Non-goals: changing `quest test` selection logic or other repositories' `quest.toml` manifests.

## Plan

Follow-up to [kixel-ai/quest#1433](https://github.com/kixel-ai/quest/pull/1433) (`3a1c589447`), which added `[repo] shell` to `quest.toml` but left `"nix/"` in `invalidate_all` so older installed CLIs running `quest merge` would not reject the manifest before upgrading.

Decided 2026-12-06 (maintainer, `/quest-import`):

- **Goal:** ✅ Move `"nix/"` from `[repo] invalidate_all` to `[repo] shell = ["nix/"]` in `quest.toml` and update the `[tests.package]` comment once merge hosts are past `#1433` (rejected: drop).
- **Readiness gate:** ✅ Gate on a `Maintainer (action)` `## Waiting` check confirming the land daemon host's installed `quest` is at or past `#1433` (`3a1c589447`); this host's `~/.nix-profile/bin/quest` (`005acfe`) is already past it (rejected: starting immediately without verifying the land daemon host).

Implementation guidance:

- Placed directly under `quest/m1/` rather than `quest/m1/quest-test/` because [kixel-ai/quest#1454](https://github.com/kixel-ai/quest/pull/1454) deletes `quest/m1/quest-test/` with its last child.
- Edit `quest.toml`: remove `"nix/"` from `[repo] invalidate_all`, add `shell = ["nix/"]` under `[repo]`, and update the `[repo]` and `[tests.package]` comments so they describe `[repo] shell` accurately.
- Verify `just check` and `just test` pass, and confirm `bun run --silent quest test --tier gate --query` selects only Nix-backed tests on a `nix/` change.

## Waiting

- Maintainer (action): confirm the land daemon host's installed `quest` is at or past [kixel-ai/quest#1433](https://github.com/kixel-ai/quest/pull/1433) (`3a1c589447`), e.g. by checking `quest --version` on the land daemon host and verifying `git merge-base --is-ancestor 3a1c589447 <rev>`. Delete this item once verified.

## Closes

- [#1437](https://github.com/kixel-ai/quest/issues/1437)
