# [S] Enforce regular-file checks on local quest trees and inspect out-of-repo hook targets

## Goal

Ensure local quest-tree scanning and rewriting (`quest check`, `quest check --fix`, `quest mv`, `quest rm`) match committed-tree semantics by ignoring symlinks under `quest/` and verifying regular files inside the repository root before writing, and extend `quest hook` (`PreToolUse`) to inspect `git -C`, `cd`, and `quest --root` target directories when `cwd` is outside a Quest repository — with zero extra syscalls or `git` subprocesses on the `PreToolUse` hot path.

Non-goals: building a full POSIX shell interpreter in `simpleCommands`, changing the settled `quest review accept --user-asked` contract in [review-subcommands-and-engine-split](/quest/m1/cli-redesign/review-subcommands-and-engine-split.md) (or breaking remote `/quest-back` acceptance flows), or changing `QUEST_USER_ASKED=1` for local hook guardrails (GitHub branch protection, sandbox confinement, and `quest-land` remain the hard enforcement boundaries).

## Plan

Culprit: [#2395](https://github.com/kixel-ai/quest/pull/2395) (`collect()` in `packages/cli/src/quest/tree.ts` accepting non-regular entries beside regular files while `fixQuests()` writes through `join(root, path)`).

Decided 2026-12-25 (maintainer, `/quest-plan`, narrowed after review): ✅ enforce regular-file checks in `collect()` and `fixQuests()`/`move()`/`rm()`, inspect `git -C`/`cd`/`quest --root` targets in `PreToolUse` when `cwd` is outside a Quest repository, and keep the settled `quest review accept --user-asked` contract in `m1` plus remote `/quest-back` dispatch intact (rejected: requiring local TTY + writer PR comment on `--accept`, which breaks remote `/quest-back` and conflicts with [PR #2628](https://github.com/kixel-ai/quest/pull/2628) without holding against a host-privileged session; dropping `quest review accept` completely).

Performance constraint:
- `collect()` already calls `readdirSync(..., { withFileTypes: true })`; checking `entry.isFile()` reads `d_type` with **zero extra syscalls**. Call `lstatSync(file).isFile()` and realpath containment checks only on the small set of files being written in `fixQuests()` / `move()` / `rm()`.
- Keep `PreToolUse` strictly filesystem-only (`existsSync` walking upward, zero `git` subprocess spawns on the hot path): when `questRoot(cwd)` is `null`, inspect `git -C` / `cd` / `quest --root` target paths only when the command references `git`, `gh`, or `quest`, then run `questRoot(target)` on those directories.

Implementation:

- **Symlink-safe quest scanning and writes (`packages/cli/src/quest/tree.ts`, `packages/cli/src/quest/move.ts`)**:
  - Change `collect()` (`packages/cli/src/quest/tree.ts`) from `else if (isQuest(path))` to `else if (entry.isFile() && isQuest(path))` so symlinks under `quest/` are never read as quest documents (matching `committedSources`, which already treats symlinks as non-quests).
  - Before calling `writeFileSync(join(root, path), text)` in `fixQuests()` and `move()`/`rm()` (`packages/cli/src/quest/move.ts`), verify the target is a regular file (`lstatSync(file).isFile()`) whose resolved real path stays inside `realpathSync(root)`.
- **Out-of-repo target inspection in `PreToolUse` (`packages/cli/src/quest/hooks/dispatch.ts`, `packages/cli/src/quest/hooks/agy.ts`, `packages/cli/src/quest/rules.ts`)**:
  - When `questRoot(value.cwd)` is `null`, extract any `cd <dir>`, `git -C <dir>`, or `quest --root <dir>` target directories from `simpleCommands()` (only when the command invokes `git`, `gh`, or `quest`) and run `broken()` whenever any resolved target directory lies inside a Quest repo (`questRoot(dir) !== null`).
  - Coordinate cleanly with [PR #2629](https://github.com/kixel-ai/quest/pull/2629) if it lands first.
- **Tests (`packages/cli/test/`)**:
  - Add unit tests verifying: symlinked `quest/*.md` files are ignored by `collect()` and refused by `fixQuests()`/`move()`/`rm()`; commands targeting a Quest repo via `git -C <repo>` or `cd <repo> && git ...` from an outside `cwd` (such as `/tmp`) are still checked by `PreToolUse` in both `dispatch.ts` and `agy.ts`; commands outside any Quest repo that target no Quest repo incur no false denials or `git` spawns.

## Related

- [Split quest review subcommands, fix exit codes, and decouple engine from recorder](/quest/m1/cli-redesign/review-subcommands-and-engine-split.md) - retains the settled `quest review accept --user-asked` contract
- [Extract quest admit and split wait, setup, and hook into clean subcommands](/quest/m1/cli-redesign/subcommand-cleanup-admit-wait-setup-hook.md) - touches `packages/cli/src/quest/hooks/`
