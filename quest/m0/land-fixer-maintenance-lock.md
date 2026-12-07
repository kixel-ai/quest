# [XS] Disable automatic Git maintenance in test/land-fixer.test.ts fixtures

## Goal

Initialize the fixture repositories in `test/land-fixer.test.ts` with `maintenance.auto=false` (via `initRepository()` / `GIT_SETTINGS`) so background `git maintenance run --auto` never races with the test's synthetic `.git/objects/maintenance.lock` symlink.

Non-goals: disabling Git maintenance globally outside fixture repositories, or deleting real lock files to hide a collision.

## Plan

Verified on `main`:

- `test/fixture.ts:111-116` sets `"maintenance.auto": "false"` in `GIT_SETTINGS` (applied by `initRepository()`), specifically to stop background `git maintenance run --auto`.
- `test/preload.ts:12` sets `GIT_CONFIG_GLOBAL = "/dev/null"`, which leaves Git's built-in `maintenance.auto = true` active unless configured on the repository.
- In `test/land-fixer.test.ts:305-342` (`"bounds a fixer's import by what it added, not the history fetched at launch or its submodules"`), lines `309` and `317` call raw `git(root, "init", "-q")` and `git(checkout, "init", "-q")` instead of the already-imported `initRepository()` (`line 36`). Line `318`'s `git fetch` then triggers background `git maintenance`, creating `.git/objects/maintenance.lock` right before line `338` runs `symlinkSync` on that path (`EEXIST`).
- `fixRepository()` (`test/land-fixer.test.ts:41-60`) likewise calls raw `git(dir, "init", "--quiet")` without `GIT_SETTINGS`.

Implementation notes:

- Use `initRepository()` (or apply `GIT_SETTINGS` including `maintenance.auto=false` on the initialized repositories and pass `-c maintenance.auto=false` if needed on the fetch) in `test/land-fixer.test.ts:309, 317` and `fixRepository()` (`line 41-60`).
- Preserve the synthetic dangling `.git/objects/maintenance.lock` symlink and all import-boundary assertions in `test/land-fixer.test.ts`.

## Closes

- [#1530](https://github.com/kixel-ai/quest/issues/1530)
